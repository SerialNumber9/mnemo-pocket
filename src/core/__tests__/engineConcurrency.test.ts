import { migrate } from '../db/schema';
import { BackgroundDreamer } from '../extraction/dreamer';
import {
  type CompletionOptions,
  type CompletionResult,
} from '../inference/InferenceEngine';
import { MockInferenceEngine } from '../inference/mockEngine';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
import { TriggerStore } from '../memory/triggerStore';
import { ChatOrchestrator } from '../orchestrator/chatOrchestrator';
import { ResourceMutex } from '../runtime/resourceMutex';
import { createNodeDriver } from './helpers/nodeDriver';

class Deferred {
  resolve!: () => void;
  readonly promise = new Promise<void>(resolve => {
    this.resolve = resolve;
  });
}

/**
 * Mock engine that can hold an extraction completion open. `stop()` releases the
 * held completion the way llama.rn's stopCompletion() aborts a generation early;
 * the dreamer then discards the (possibly truncated) result because a foreground
 * request is pending.
 */
class GatedMockEngine extends MockInferenceEngine {
  readonly starts: string[] = [];
  private held: Deferred | null = null;
  private active = 0;
  maxActive = 0;
  blockNext = false;

  override async complete(opts: CompletionOptions): Promise<CompletionResult> {
    this.starts.push(opts.jsonSchema ? 'extraction' : 'chat');
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.blockNext) {
        this.blockNext = false;
        const gate = new Deferred();
        this.held = gate;
        await gate.promise;
      }
      return await super.complete(opts);
    } finally {
      this.active--;
    }
  }

  override async stop(): Promise<void> {
    const held = this.held;
    this.held = null;
    this.blockNext = false;
    held?.resolve();
  }
}

async function setup() {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  const personas = new PersonaStore(db);
  await personas.ensureDefault();
  const messages = new MessageStore(db);
  const facts = new FactStore(db);
  const episodic = new EpisodicStore(db, { vec: false });
  const triggers = new TriggerStore(db);
  const engine = new GatedMockEngine();
  const mutex = new ResourceMutex();
  const orchestrator = new ChatOrchestrator({
    personaId: DEFAULT_PERSONA_ID,
    personas,
    messages,
    facts,
    episodic,
    engine,
    mutex,
    nCtx: 4096,
  });
  const dreamer = new BackgroundDreamer({ db, messages, facts, episodic, triggers, engine, mutex });
  return { engine, orchestrator, dreamer, messages, facts, mutex };
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('Tier 1 shared-engine foreground priority', () => {
  it('mutex exposes a foreground request for background work to observe', () => {
    const mutex = new ResourceMutex();
    expect(mutex.foregroundPending).toBe(false);
    mutex.requestForeground();
    expect(mutex.foregroundPending).toBe(true);
    expect(mutex.acquireForeground()).toBe(true);
    expect(mutex.foregroundPending).toBe(false);
  });

  it('chat preempts a forced dream instead of failing while it holds the engine', async () => {
    const { engine, orchestrator, dreamer, messages, facts, mutex } = await setup();
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    engine.blockNext = true;

    const dreamPromise = dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    while (engine.starts.length === 0) await tick();
    expect(mutex.current).toBe('background');

    const chatResult = await orchestrator.send('你好');
    const report = await dreamPromise;

    expect(chatResult.assistantMessage.content.length).toBeGreaterThan(0);
    expect(engine.maxActive).toBe(1);
    expect(mutex.current).toBe('none');
    // The aborted extraction is not applied; messages stay queued for retry.
    expect(report.skippedReason).toBe('preempted');
    expect(report.processedMessages).toBe(0);
    expect(report.facts).toHaveLength(0);
    const unextracted = (await messages.listUnextracted(DEFAULT_PERSONA_ID)).map(m => m.content);
    expect(unextracted).toContain('我改喝无糖乌龙茶了');
    expect(await facts.listValid(DEFAULT_PERSONA_ID)).toHaveLength(0);
  });

  it('extraction completes normally when chat does not preempt it', async () => {
    const { orchestrator, dreamer, facts } = await setup();
    await orchestrator.send('我最近戒咖啡了，改喝无糖乌龙茶');
    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    expect(report.processedMessages).toBe(2);
    expect(report.facts).toHaveLength(1);
    expect(await facts.listValid(DEFAULT_PERSONA_ID)).toHaveLength(1);
  });

  it('stops before swapping the background model when chat is already waiting', async () => {
    const { engine, dreamer, messages, mutex } = await setup();
    await messages.append(DEFAULT_PERSONA_ID, 'user', '明天要去面试');

    mutex.requestForeground();
    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    expect(engine.starts).toHaveLength(0);
    expect(report.skippedReason).toBe('mutex_denied');
    expect(mutex.current).toBe('none');
  });

  it('still propagates genuine inference errors even though chat can cancel a dream', async () => {
    const { engine, dreamer, messages } = await setup();
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    const original = engine.complete.bind(engine);
    engine.complete = async () => {
      throw new Error('temporary inference error');
    };

    await expect(
      dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true }),
    ).rejects.toThrow('temporary inference error');
    engine.complete = original;
  });
});
