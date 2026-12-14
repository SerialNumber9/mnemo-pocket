import { migrate } from '../db/schema';
import { BackgroundDreamer } from '../extraction/dreamer';
import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from '../inference/InferenceEngine';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
import { TriggerStore } from '../memory/triggerStore';
import { ChatOrchestrator } from '../orchestrator/chatOrchestrator';
import { ResourceMutex } from '../runtime/resourceMutex';
import { createNodeDriver } from './helpers/nodeDriver';

class FakeEngine implements InferenceEngine {
  loaded = true;
  completions: CompletionOptions[] = [];
  stopped = false;
  private failNext = false;
  private loadFailure = false;

  failCompletion() {
    this.failNext = true;
  }

  failSessionLoad() {
    this.loadFailure = true;
  }

  async load(_opts: LoadOptions): Promise<void> {}
  async unload(): Promise<void> {}
  async tokenize(text: string): Promise<number[]> {
    return Array.from(text, ch => ch.codePointAt(0) ?? 0);
  }
  async complete(opts: CompletionOptions): Promise<CompletionResult> {
    this.completions.push(opts);
    if (this.failNext) {
      this.failNext = false;
      throw new Error('temporary inference error');
    }
    if (opts.jsonSchema) {
      const extraction = JSON.stringify({
        mood_delta: {},
        facts: [],
        episodic_capsule: null,
        importance: 0.5,
        half_life_days: 30,
        open_loop: { has_future_event: false },
      });
      return { text: extraction, promptTokens: 1, predictedTokens: 1, prefillTps: 1, decodeTps: 1 };
    }
    const text = '测试回复';
    if (opts.onToken) {
      opts.onToken('测试');
      opts.onToken('回复');
    }
    return { text, promptTokens: 1, predictedTokens: 1, prefillTps: 1, decodeTps: 1 };
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  async saveSession(_path: string, tokenCount = 0): Promise<number> {
    return tokenCount;
  }
  async loadSession(_path: string): Promise<{ tokensLoaded: number }> {
    if (this.loadFailure) throw new Error('missing snapshot');
    return { tokensLoaded: 1 };
  }
}

async function setup(engine: InferenceEngine = new FakeEngine()) {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  const personas = new PersonaStore(db);
  await personas.ensureDefault();
  const messages = new MessageStore(db);
  const facts = new FactStore(db);
  const episodic = new EpisodicStore(db, { vec: false });
  const triggers = new TriggerStore(db);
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
    snapshotDir: '/tmp/mnemo-kv-tests',
  });
  const dreamer = new BackgroundDreamer({
    db,
    messages,
    facts,
    episodic,
    triggers,
    engine,
    mutex,
    now: () => t,
  });
  return {
    db,
    personas,
    messages,
    triggers,
    orchestrator,
    dreamer,
    mutex,
    setTime: (v: number) => {
      t = v;
    },
  };
}

describe('M2-M4 bug regressions', () => {
  it('releases the foreground mutex when a chat send fails', async () => {
    const { orchestrator, mutex } = await setup();
    const engine = (orchestrator as any).deps.engine as FakeEngine;
    engine.failCompletion();

    await expect(orchestrator.send('hello')).rejects.toThrow('temporary inference error');
    expect(mutex.current).toBe('none');
    await expect(orchestrator.send('retry')).resolves.toMatchObject({
      userMessage: { content: 'retry' },
    });
  });

  it('releases the foreground mutex when regenerate fails and keeps the user turn', async () => {
    const { orchestrator, messages, mutex } = await setup();
    const engine = (orchestrator as any).deps.engine as FakeEngine;
    const first = await orchestrator.send('first');
    await messages.append(DEFAULT_PERSONA_ID, 'assistant', 'old reply');
    engine.failCompletion();

    await expect(orchestrator.regenerate(first.assistantMessage.id)).rejects.toThrow(
      'temporary inference error',
    );
    expect(mutex.current).toBe('none');
    expect((await messages.recent(DEFAULT_PERSONA_ID, 10)).filter(m => m.role === 'user')).toHaveLength(1);
  });

  it('never lets forced extraction overlap a foreground chat request', async () => {
    const { orchestrator, dreamer, mutex } = await setup();
    mutex.acquireForeground();

    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    expect(report.skippedReason).toBe('mutex_denied');
    mutex.releaseForeground();
    await expect(orchestrator.send('hello')).resolves.toMatchObject({
      userMessage: { content: 'hello' },
    });
  });

  it('keeps unprocessed messages when extraction fails and updates persona mood once on retry', async () => {
    const engine = new FakeEngine();
    const { dreamer, messages, personas, mutex, setTime } = await setup(engine);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    mutex.releaseForeground();
    mutex.setPhase('background');
    setTime(61_000);
    engine.failCompletion();

    await expect(dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 0.9 })).rejects.toThrow(
      'temporary inference error',
    );
    expect(mutex.current).toBe('none');
    expect((await messages.listUnextracted(DEFAULT_PERSONA_ID)).map(m => m.content)).toEqual([
      '我改喝无糖乌龙茶了',
    ]);
    expect((await personas.get(DEFAULT_PERSONA_ID))?.moodValence).toBe(0);

    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 0.9 });
    expect(report.processedMessages).toBe(1);
    expect(await messages.listUnextracted(DEFAULT_PERSONA_ID)).toEqual([]);
    expect((await personas.get(DEFAULT_PERSONA_ID))?.moodValence).toBe(0);
  });

  it('retries loading a saved KV session after the first load attempt fails', async () => {
    const { orchestrator, personas } = await setup();
    const engine = (orchestrator as any).deps.engine as FakeEngine;
    engine.failSessionLoad();

    await orchestrator.send('第一轮');
    expect((await personas.get(DEFAULT_PERSONA_ID))?.kvSnapshotPath).toMatch(/kv_.*\.bin$/);

    engine.failSessionLoad();
    await orchestrator.send('第二轮');
    expect((orchestrator as any).kvWarmPersonaId).toBe(DEFAULT_PERSONA_ID);
  });

  it('makes a due pending trigger ready instead of waiting forever for a second dream', async () => {
    const { dreamer, db, triggers, messages, mutex, setTime } = await setup();
    await messages.append(DEFAULT_PERSONA_ID, 'user', '明天要去面试');
    await db.execute(
      `INSERT INTO proactive_triggers (id, persona_id, event_summary, trigger_at, status)
       VALUES ('t1', ?, '明天的面试', 1000, 'pending')`,
      [DEFAULT_PERSONA_ID],
    );
    mutex.releaseForeground();
    mutex.setPhase('background');
    setTime(61_000);

    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 0.9 });
    expect(report.precomputedTriggers).toBe(1);
    expect((await triggers.listDueReady(DEFAULT_PERSONA_ID)).map(t => t.id)).toEqual(['t1']);
    expect((await triggers.listPending(DEFAULT_PERSONA_ID)).map(t => t.id)).toEqual([]);
  });

  it('allows forced dream when idle in foreground, but blocks while foreground holds mutex', async () => {
    const { dreamer, messages, mutex } = await setup();
    await messages.append(DEFAULT_PERSONA_ID, 'user', '测试手动整理记忆');

    // Foreground busy → forced dream still denied
    mutex.acquireForeground();
    const blocked = await dreamer.run(DEFAULT_PERSONA_ID, { charging: false, batteryLevel: 0.1 }, { force: true });
    expect(blocked.skippedReason).toBe('mutex_denied');

    // Foreground idle (still active phase) → forced dream succeeds and releases mutex
    mutex.releaseForeground();
    const ok = await dreamer.run(DEFAULT_PERSONA_ID, { charging: false, batteryLevel: 0.1 }, { force: true });
    expect(ok.processedMessages).toBe(1);
    expect(mutex.current).toBe('none');
  });
});
