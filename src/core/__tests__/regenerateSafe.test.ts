/**
 * Regenerate must never lose the original reply (branch shou/regenerate-safe):
 * - The old assistant row is only replaced once the new text exists, so a
 *   failure (inference error, background busy, no user turn, stop) leaves it
 *   intact with its id and created_at unchanged.
 * - The regenerated prompt sees the same context as the original turn: the old
 *   reply is filtered out of history, the target user turn is still present.
 * - send/regenerate are single-flight: a second entry fails readably, and the
 *   gate reopens once the first finishes.
 */
import { migrate } from '../db/schema';
import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from '../inference/InferenceEngine';
import { MockInferenceEngine } from '../inference/mockEngine';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
import {
  ChatOrchestrator,
  SendStoppedError,
} from '../orchestrator/chatOrchestrator';
import { ResourceMutex } from '../runtime/resourceMutex';
import { createNodeDriver } from './helpers/nodeDriver';

/**
 * Scriptable engine: returns a configurable text, records prompts, and can be
 * parked mid-completion (to test stop and single-flight) or made to throw.
 */
class ScriptEngine implements InferenceEngine {
  loaded = true;
  stopped = false;
  /** Text returned when not failing. */
  reply = '新回复';
  /** Number of tokens to stream before parking for stop(). 0 = park before any. */
  tokensBeforeStop = 0;
  /** When true, complete() throws instead of returning. */
  failing = false;
  /** When true, complete() parks until stop() (or the test releases it). */
  park = false;
  prompts: string[] = [];
  /** Resolves once complete() is parked. */
  held: Promise<void>;
  private releaseHeld!: () => void;
  private holdArmed = false;

  constructor(opts: { reply?: string; failing?: boolean; park?: boolean } = {}) {
    if (opts.reply !== undefined) this.reply = opts.reply;
    if (opts.failing !== undefined) this.failing = opts.failing;
    if (opts.park !== undefined) this.park = opts.park;
    this.held = new Promise<void>(resolve => {
      this.releaseHeld = resolve;
    });
  }

  async load(_opts: LoadOptions): Promise<void> {}
  async unload(): Promise<void> {}
  async tokenize(text: string): Promise<number[]> {
    return Array.from(text, ch => ch.codePointAt(0) ?? 0);
  }
  async complete(opts: CompletionOptions): Promise<CompletionResult> {
    this.stopped = false;
    this.prompts.push(opts.prompt);
    if (this.failing) throw new Error('temporary inference error');

    const tokens = Array.from(this.reply);
    if (this.park && this.tokensBeforeStop === 0) {
      this.holdArmed = true;
      await this.held;
      if (this.stopped) throw new Error('aborted by stopCompletion');
    }
    for (let i = 0; i < tokens.length; i++) {
      if (this.stopped) break;
      opts.onToken?.(tokens[i]);
      if (this.park && i === this.tokensBeforeStop - 1) {
        this.holdArmed = true;
        await this.held;
      }
    }
    if (this.stopped) throw new Error('aborted by stopCompletion');
    return {
      text: this.reply,
      promptTokens: 1,
      predictedTokens: tokens.length,
      prefillTps: 1,
      decodeTps: 1,
    };
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.releaseHeld();
  }
  async saveSession(_path: string, tokenCount = 0): Promise<number> {
    return tokenCount;
  }
  async loadSession(): Promise<{ tokensLoaded: number }> {
    return { tokensLoaded: 1 };
  }
  async waitHeld(): Promise<void> {
    while (!this.holdArmed) await new Promise(r => setTimeout(r, 0));
  }
}

async function setup(engine: InferenceEngine = new MockInferenceEngine(), now: () => number = Date.now) {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  const personas = new PersonaStore(db);
  await personas.ensureDefault();
  const messages = new MessageStore(db, now);
  const facts = new FactStore(db);
  const episodic = new EpisodicStore(db, { vec: false });
  let t = 0;
  const mutex = new ResourceMutex(() => t);
  const orchestrator = new ChatOrchestrator({
    personaId: DEFAULT_PERSONA_ID,
    personas,
    messages,
    facts,
    episodic,
    engine,
    mutex,
    nCtx: 4096,
    snapshotDir: '/tmp/mnemo-regenerate-tests',
  });
  return { db, orchestrator, messages, mutex };
}

describe('ChatOrchestrator regenerate safety', () => {
  it('keeps the old reply row byte-for-byte when the completion fails', async () => {
    const engine = new ScriptEngine();
    const { orchestrator, messages } = await setup(engine);
    const first = await orchestrator.send('你好');
    const oldId = first.assistantMessage.id;
    // Whole-row snapshot: guards future schema columns (extracted, personaId…).
    const before = await messages.get(oldId);

    engine.failing = true;
    await expect(orchestrator.regenerate(oldId)).rejects.toThrow('temporary inference error');

    const recent = await messages.recent(DEFAULT_PERSONA_ID, 10);
    expect(recent.filter(m => m.role === 'assistant')).toHaveLength(1);
    expect(recent.filter(m => m.role === 'user')).toHaveLength(1);
    expect(await messages.get(oldId)).toEqual(before);
  });

  it('replaces the reply in place on success: same id, new content, one row', async () => {
    const engine = new ScriptEngine({ reply: '旧回复' });
    const { orchestrator, messages } = await setup(engine);
    const first = await orchestrator.send('你好');
    const oldId = first.assistantMessage.id;

    engine.reply = '全新的回复';
    const second = await orchestrator.regenerate(oldId);

    expect(second.assistantMessage.id).toBe(oldId);
    expect(second.assistantMessage.content).toBe('全新的回复');
    const recent = await messages.recent(DEFAULT_PERSONA_ID, 10);
    expect(recent.filter(m => m.role === 'assistant')).toHaveLength(1);
    expect(recent.filter(m => m.role === 'user')).toHaveLength(1);
    expect(recent[1].id).toBe(oldId);
    expect(recent[1].content).toBe('全新的回复');
    expect(recent[0].role).toBe('user');
  });

  it('excludes the old reply from the prompt but keeps the last user turn', async () => {
    const engine = new ScriptEngine({ reply: '旧回复文本' });
    const { orchestrator } = await setup(engine);
    const first = await orchestrator.send('请记住这句话');

    // The send prompt contains the user message; it cannot contain the reply it
    // is generating. The regenerate prompt must mirror that: user turn in, old
    // reply out.
    engine.reply = '新回复';
    await orchestrator.regenerate(first.assistantMessage.id);

    const regenPrompt = engine.prompts[engine.prompts.length - 1];
    expect(regenPrompt).not.toContain('旧回复文本');
    expect(regenPrompt).toContain('请记住这句话');
  });

  it('keeps the assistant message when there is no user turn to regenerate from', async () => {
    const { orchestrator, messages } = await setup(new ScriptEngine());
    const orphan = await messages.append(DEFAULT_PERSONA_ID, 'assistant', '孤立的回复');

    await expect(orchestrator.regenerate(orphan.id)).rejects.toThrow(
      'No user message to regenerate from',
    );
    const recent = await messages.recent(DEFAULT_PERSONA_ID, 10);
    expect(recent).toHaveLength(1);
    expect(recent[0].id).toBe(orphan.id);
    expect(recent[0].content).toBe('孤立的回复');
  });

  it('keeps the old reply row byte-for-byte when stopped before any new token', async () => {
    const engine = new ScriptEngine({ reply: '旧回复' });
    const { orchestrator, messages } = await setup(engine);
    const first = await orchestrator.send('你好');
    const oldId = first.assistantMessage.id;
    const before = await messages.get(oldId);

    engine.park = true;
    engine.tokensBeforeStop = 0;
    const promise = orchestrator.regenerate(oldId);
    await engine.waitHeld();
    await orchestrator.stop();

    await expect(promise).rejects.toBeInstanceOf(SendStoppedError);
    const recent = await messages.recent(DEFAULT_PERSONA_ID, 10);
    expect(recent.filter(m => m.role === 'assistant')).toHaveLength(1);
    expect(await messages.get(oldId)).toEqual(before);
  });

  it('discards the streamed partial and keeps the old reply when stopped mid-reply', async () => {
    const engine = new ScriptEngine({ reply: '旧回复' });
    const { orchestrator, messages } = await setup(engine);
    const first = await orchestrator.send('你好');
    const oldId = first.assistantMessage.id;
    const before = await messages.get(oldId);

    engine.reply = '新回复内容';
    engine.park = true;
    engine.tokensBeforeStop = 2; // stream two chars, then park

    let streamed = '';
    const promise = orchestrator.regenerate(oldId, { onToken: p => (streamed = p) });
    await engine.waitHeld();

    // The UI still sees the in-progress text, but nothing is persisted.
    expect(streamed).toBe('新回');
    await orchestrator.stop();

    // A stop during regenerate is a full discard, not a partial replacement.
    await expect(promise).rejects.toBeInstanceOf(SendStoppedError);
    const recent = await messages.recent(DEFAULT_PERSONA_ID, 10);
    expect(recent.filter(m => m.role === 'assistant')).toHaveLength(1);
    expect(await messages.get(oldId)).toEqual(before);
  });

  it('resets extracted when a reply is regenerated successfully', async () => {
    const engine = new ScriptEngine({ reply: '旧回复' });
    const { orchestrator, messages } = await setup(engine);
    const first = await orchestrator.send('你好');
    const oldId = first.assistantMessage.id;
    await messages.markExtracted([oldId]);
    expect((await messages.get(oldId))!.extracted).toBe(true);

    engine.reply = '全新的回复';
    const second = await orchestrator.regenerate(oldId);

    expect(second.assistantMessage.extracted).toBe(false);
    const kept = await messages.get(oldId);
    expect(kept!.content).toBe('全新的回复');
    expect(kept!.extracted).toBe(false);
  });

  it('leaves extracted untouched when a regenerate fails or is stopped', async () => {
    const engine = new ScriptEngine({ reply: '旧回复' });
    const { orchestrator, messages } = await setup(engine);
    const first = await orchestrator.send('你好');
    const oldId = first.assistantMessage.id;
    await messages.markExtracted([oldId]);

    engine.failing = true;
    await expect(orchestrator.regenerate(oldId)).rejects.toThrow('temporary inference error');
    expect((await messages.get(oldId))!.extracted).toBe(true);

    engine.failing = false;
    engine.park = true;
    engine.tokensBeforeStop = 0;
    const promise = orchestrator.regenerate(oldId);
    await engine.waitHeld();
    await orchestrator.stop();
    await expect(promise).rejects.toBeInstanceOf(SendStoppedError);
    expect((await messages.get(oldId))!.extracted).toBe(true);
    expect((await messages.get(oldId))!.content).toBe('旧回复');
  });

  it('rejects a regenerate while a send is in flight, and allows it after', async () => {
    const engine = new ScriptEngine({ reply: '回复' });
    const { orchestrator, messages } = await setup(engine);

    engine.park = true;
    engine.tokensBeforeStop = 0;
    const sendPromise = orchestrator.send('你好');
    await engine.waitHeld();

    // No assistant turn exists yet; any id will do — the guard fires first.
    await expect(orchestrator.regenerate('whatever')).rejects.toThrow('Already generating a reply');

    await orchestrator.stop();
    await expect(sendPromise).rejects.toBeInstanceOf(SendStoppedError);

    // The gate reopens: a normal send now works.
    engine.park = false;
    const result = await orchestrator.send('再来');
    expect(result.assistantMessage.content).toBe('回复');
    expect((await messages.recent(DEFAULT_PERSONA_ID, 10)).filter(m => m.role === 'user')).toHaveLength(1);
  });

  it('exposes isGenerating: true while a send is in flight, false once settled', async () => {
    const engine = new ScriptEngine({ reply: '回复' });
    const { orchestrator } = await setup(engine);
    expect(orchestrator.isGenerating).toBe(false);

    engine.park = true;
    engine.tokensBeforeStop = 0;
    const sendPromise = orchestrator.send('你好');
    await engine.waitHeld();
    // The foreground drain uses this to avoid interrupting an in-flight reply.
    expect(orchestrator.isGenerating).toBe(true);

    await orchestrator.stop();
    await expect(sendPromise).rejects.toBeInstanceOf(SendStoppedError);
    expect(orchestrator.isGenerating).toBe(false);

    engine.park = false;
    await orchestrator.send('再来');
    expect(orchestrator.isGenerating).toBe(false);
  });

  it('reports isGenerating while send is only waiting for the background engine', async () => {
    // The single-flight flag is set before acquireForeground, so a send parked
    // in the wait loop must already read as generating. This is what keeps the
    // foreground drain from starting a second engine user.
    const engine = new ScriptEngine({ reply: '回复' });
    const { orchestrator, mutex } = await setup(engine);

    // Park the engine under the background holder, as an in-flight dream would.
    mutex.setPhase('background');
    expect(mutex.acquireBackgroundForced()).toBe(true);

    const sendPromise = orchestrator.send('你好');
    // Let the send reach and spin in acquireForeground's wait loop.
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(mutex.current).toBe('background');
    expect(orchestrator.isGenerating).toBe(true);

    // Release the engine; the waiting send now acquires it and finishes.
    mutex.releaseBackground();
    const result = await sendPromise;
    expect(result.assistantMessage.content).toBe('回复');
    expect(orchestrator.isGenerating).toBe(false);
  });

  it('rejects a second regenerate while one is in flight', async () => {
    const engine = new ScriptEngine({ reply: '旧回复' });
    const { orchestrator } = await setup(engine);
    const first = await orchestrator.send('你好');
    const oldId = first.assistantMessage.id;

    engine.park = true;
    engine.tokensBeforeStop = 0;
    const regenPromise = orchestrator.regenerate(oldId);
    await engine.waitHeld();

    await expect(orchestrator.regenerate(oldId)).rejects.toThrow('Already generating a reply');

    await orchestrator.stop();
    await expect(regenPromise).rejects.toBeInstanceOf(SendStoppedError);

    // The gate reopens: the same regenerate now runs to completion.
    engine.park = false;
    engine.reply = '重试成功';
    const result = await orchestrator.regenerate(oldId);
    expect(result.assistantMessage.id).toBe(oldId);
    expect(result.assistantMessage.content).toBe('重试成功');
  });

  it('locates a reply far outside the newest 20 rows by DB position, not a JS window', async () => {
    // 14 turns = 28 messages, well past the old recent(20) window. Regenerating
    // the very first reply must still pair it with U-0, not the latest user turn.
    const engine = new ScriptEngine({ reply: '回复' });
    let now = 1000;
    const { orchestrator, messages } = await setup(engine, () => now);
    const turns: { user: string; assistant: string; id: string }[] = [];
    for (let i = 0; i < 14; i++) {
      engine.reply = `回复-${i}`;
      const r = await orchestrator.send(`U-${i}`);
      turns.push({ user: `U-${i}`, assistant: `回复-${i}`, id: r.assistantMessage.id });
      now += 10; // distinct timestamps, ordered like a real conversation
    }
    expect(await messages.recent(DEFAULT_PERSONA_ID, 100)).toHaveLength(28);
    const targetId = turns[0].id;
    const before = await messages.get(targetId);

    engine.reply = '重写的第一轮';
    const result = await orchestrator.regenerate(targetId);

    // Paired with U-0: the prompt carries the first user turn but none of the
    // later turns.
    const prompt = engine.prompts[engine.prompts.length - 1];
    expect(prompt).toContain('U-0');
    expect(prompt).not.toContain('U-13');
    for (let i = 1; i < 14; i++) expect(prompt).not.toContain(`U-${i}<|im_end|>`);
    expect(prompt).not.toContain('回复-13');

    // The target row itself is replaced in place, nothing added or removed.
    expect(result.assistantMessage.id).toBe(targetId);
    expect(result.assistantMessage.content).toBe('重写的第一轮');
    const all = await messages.recent(DEFAULT_PERSONA_ID, 100);
    expect(all).toHaveLength(28);
    expect(all.filter(m => m.role === 'assistant')).toHaveLength(14);
    const kept = await messages.get(targetId);
    expect(kept!.content).toBe('重写的第一轮');
    expect(kept!.createdAt).toBe(before!.createdAt);
    expect(kept!.id).toBe(before!.id);
    expect(kept!.extracted).toBe(false);
    // The other replies are untouched.
    expect((await messages.get(turns[13].id))!.content).toBe('回复-13');
  });

  it('regenerates the newest reply with the same history as before', async () => {
    const engine = new ScriptEngine({ reply: '回复' });
    let now = 2000;
    const { orchestrator, messages } = await setup(engine, () => now);
    for (let i = 0; i < 3; i++) {
      engine.reply = `回复-${i}`;
      await orchestrator.send(`U-${i}`);
      now += 10;
    }
    const newest = (await messages.recent(DEFAULT_PERSONA_ID, 10))
      .filter(m => m.role === 'assistant')
      .pop()!;

    engine.reply = '重写的最新一轮';
    const result = await orchestrator.regenerate(newest.id);

    const prompt = engine.prompts[engine.prompts.length - 1];
    // History ends at U-2 (the pending turn); earlier turns — including their
    // replies — are present, but the reply being replaced never leaks in.
    expect(prompt).toContain('U-0');
    expect(prompt).toContain('U-1');
    expect(prompt).toContain('回复-0');
    expect(prompt).toContain('回复-1');
    expect(prompt).not.toContain('回复-2');
    expect(result.assistantMessage.id).toBe(newest.id);
    expect(result.assistantMessage.content).toBe('重写的最新一轮');
    expect((await messages.get(newest.id))!.createdAt).toBe(newest.createdAt);
  });

  it('breaks same-millisecond ties by id so the boundary is deterministic', async () => {
    // Insert rows directly with chosen ids: two turns sharing one timestamp.
    // The boundary key is (created_at, id), so ids order the tie deterministically.
    const { messages, db } = await setup(new ScriptEngine());
    const row = (id: string, role: 'user' | 'assistant', content: string) =>
      db.execute(
        'INSERT INTO messages (id, persona_id, role, content, extracted, created_at) VALUES (?,?,?,?,0,?)',
        [id, DEFAULT_PERSONA_ID, role, content, 5000],
      );
    await row('a1', 'user', '第一句');
    await row('a2', 'assistant', '回复一');
    await row('b1', 'user', '第二句');
    await row('b2', 'assistant', '回复二');

    // Before b2: the latest user is b1, not a later row, and b2 itself is out.
    expect((await messages.lastUserBefore(DEFAULT_PERSONA_ID, 5000, 'b2'))!.id).toBe('b1');
    // Before a2: only a1 qualifies (b1's id is above the boundary).
    expect((await messages.lastUserBefore(DEFAULT_PERSONA_ID, 5000, 'a2'))!.id).toBe('a1');
    // The history window ends just before b2, oldest first.
    expect((await messages.before(DEFAULT_PERSONA_ID, 5000, 10, 'b2')).map(m => m.id)).toEqual([
      'a1',
      'a2',
      'b1',
    ]);
  });
});
