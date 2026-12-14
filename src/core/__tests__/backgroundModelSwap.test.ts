import { TIERS } from '../../core/device/tiers';
import { migrate } from '../../core/db/schema';
import { BackgroundDreamer } from '../../core/extraction/dreamer';
import type {
  CompletionOptions,
  CompletionResult,
  LoadOptions,
} from '../../core/inference/InferenceEngine';
import { MockInferenceEngine } from '../../core/inference/mockEngine';
import { EpisodicStore } from '../../core/memory/episodicStore';
import { FactStore } from '../../core/memory/factStore';
import { MessageStore } from '../../core/memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../../core/memory/personaStore';
import { TriggerStore } from '../../core/memory/triggerStore';
import { ChatOrchestrator, DEFAULT_SWAP_WAIT_CAP_MS } from '../../core/orchestrator/chatOrchestrator';
import { ResourceMutex } from '../../core/runtime/resourceMutex';
import {
  buildLoadOptions,
  createBackgroundModelHooks,
  resolveEnginePaths,
  type EngineBindingOptions,
} from '../../platform/engineBinding';
import { createNodeDriver } from './helpers/nodeDriver';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';
const FG = `${MODELS_DIR}/${TIERS[2].foreground.file}`;
const BG = `${MODELS_DIR}/${TIERS[2].background.file}`;

class Deferred {
  resolve!: () => void;
  readonly promise = new Promise<void>(resolve => {
    this.resolve = resolve;
  });
}

/**
 * Mock engine that tracks which GGUF is loaded, can hold a reload open, and can
 * hold a completion open so a chat request can preempt it. `stop()` releases a
 * held completion the way llama.rn's stopCompletion() aborts a generation.
 */
class SwappingEngine extends MockInferenceEngine {
  readonly loads: string[] = [];
  modelPath: string | null = null;
  private heldCompletion: Deferred | null = null;
  private heldLoad: Deferred | null = null;
  blockNextLoad = false;
  blockNextCompletion = false;
  stopCalls = 0;

  override async load(opts: LoadOptions): Promise<void> {
    this.loads.push(opts.modelPath);
    if (this.blockNextLoad) {
      this.blockNextLoad = false;
      const gate = new Deferred();
      this.heldLoad = gate;
      await gate.promise;
    }
    this.modelPath = opts.modelPath;
  }

  override async complete(opts: CompletionOptions): Promise<CompletionResult> {
    if (this.blockNextCompletion) {
      this.blockNextCompletion = false;
      const gate = new Deferred();
      this.heldCompletion = gate;
      await gate.promise;
    }
    return super.complete(opts);
  }

  override async stop(): Promise<void> {
    this.stopCalls++;
    const held = this.heldCompletion;
    this.heldCompletion = null;
    this.blockNextCompletion = false;
    held?.resolve();
  }

  releaseLoad(): void {
    const held = this.heldLoad;
    this.heldLoad = null;
    held?.resolve();
  }
}

function optsFor(tier: 1 | 2 | 3, paths: ReturnType<typeof resolveEnginePaths>): EngineBindingOptions {
  return { ...paths, gpu: true, tier: TIERS[tier], deviceTier: tier };
}

async function setup(
  tier: 1 | 2 | 3 = 2,
  installed: string[] = [TIERS[2].foreground.file, TIERS[2].background.file],
  config: { swapWaitCapMs?: number } = {},
) {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  const personas = new PersonaStore(db);
  await personas.ensureDefault();
  const messages = new MessageStore(db);
  const facts = new FactStore(db);
  const episodic = new EpisodicStore(db, { vec: false });
  const triggers = new TriggerStore(db);
  const engine = new SwappingEngine();
  const mutex = new ResourceMutex();

  const paths = resolveEnginePaths(installed, TIERS[tier]);
  if (paths.foreground) {
    await engine.load(buildLoadOptions(`${MODELS_DIR}/${paths.foreground}`, optsFor(tier, paths)));
    engine.loads.length = 0; // ignore the startup bind for assertions
  }

  let hooks: ReturnType<typeof createBackgroundModelHooks>;
  const orchestrator = new ChatOrchestrator({
    personaId: DEFAULT_PERSONA_ID,
    personas,
    messages,
    facts,
    episodic,
    engine,
    mutex,
    nCtx: TIERS[tier].nCtx,
    snapshotDir: '/tmp/mnemo-kv-swap-tests',
    ensureForegroundModel: async () => (await hooks?.ensureForeground()) ?? false,
    swapWaitCapMs: config.swapWaitCapMs,
  });
  hooks = createBackgroundModelHooks(
    engine,
    paths,
    MODELS_DIR,
    optsFor(tier, paths),
    () => orchestrator.invalidateKvWarm(),
  );
  const dreamer = new BackgroundDreamer({
    db,
    messages,
    facts,
    episodic,
    triggers,
    engine,
    mutex,
    onPrepareBackgroundModel: hooks?.prepare,
    onReleaseBackgroundModel: hooks?.release,
  });
  return { engine, orchestrator, dreamer, messages, mutex, personas, paths };
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (check()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('Tier 2/3 background model swap', () => {
  it('Tier 1 never swaps: the shared model stays loaded through a dream', async () => {
    const { engine, dreamer, messages } = await setup(1, [TIERS[1].foreground.file]);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');

    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });

    expect(report.processedMessages).toBe(1);
    expect(engine.loads).toEqual([]);
    expect(engine.modelPath).toBe(`${MODELS_DIR}/${TIERS[1].foreground.file}`);
  });

  it('Tier 2 swaps to the background GGUF for the dream and restores foreground after', async () => {
    const { engine, dreamer, messages, mutex } = await setup(2);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');

    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });

    expect(report.processedMessages).toBe(1);
    expect(engine.loads).toEqual([BG, FG]);
    expect(engine.modelPath).toBe(FG);
    expect(mutex.current).toBe('none');
  });

  it('Tier 3 swaps to its dedicated background GGUF and restores foreground', async () => {
    const { engine, dreamer, messages } = await setup(3, [TIERS[3].foreground.file, TIERS[3].background.file]);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '明天要去面试');

    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });

    expect(report.processedMessages).toBe(1);
    expect(engine.loads[0]).toBe(`${MODELS_DIR}/${TIERS[3].background.file}`);
    expect(engine.modelPath).toBe(`${MODELS_DIR}/${TIERS[3].foreground.file}`);
  });

  it('a missing background file keeps the current foreground model and does not crash', async () => {
    const { engine, dreamer, messages, mutex } = await setup(2, [TIERS[2].foreground.file]);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我最近戒咖啡了');

    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });

    expect(report.processedMessages).toBe(1);
    expect(engine.loads).toEqual([]);
    expect(engine.modelPath).toBe(FG);
    expect(mutex.current).toBe('none');
  });

  it('chat preemption during a dream ends with the foreground model active', async () => {
    const { engine, orchestrator, dreamer, messages, mutex } = await setup(2);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    engine.blockNextCompletion = true;

    const dreamPromise = dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    // Wait until the dream has swapped in the background model and is running.
    await waitFor(() => engine.modelPath === BG, 'background model loaded');
    expect(mutex.current).toBe('background');

    const chat = await orchestrator.send('你好');
    const report = await dreamPromise;

    expect(chat.assistantMessage.content.length).toBeGreaterThan(0);
    expect(report.skippedReason).toBe('preempted');
    // The dream restored the foreground model before chat reloaded nothing else.
    expect(engine.modelPath).toBe(FG);
    expect(mutex.current).toBe('none');
    // Messages stay queued because the extraction was aborted.
    expect((await messages.listUnextracted(DEFAULT_PERSONA_ID)).map(m => m.content)).toContain('我改喝无糖乌龙茶了');
  });

  it('chat does not call stop() on the engine while a background reload is in flight', async () => {
    const { engine, orchestrator, dreamer, messages } = await setup(2);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    engine.blockNextLoad = true; // hold the swap to the background model open

    const dreamPromise = dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    await waitFor(() => engine.loads.length === 1, 'background reload started');

    const sendPromise = orchestrator.send('你好', { waitForBackgroundMs: 500 });
    // While the reload is pending the orchestrator must not abort the engine.
    await tick();
    await tick();
    expect(engine.stopCalls).toBe(0);

    engine.releaseLoad(); // reload settles; foreground request then proceeds
    const [chat, report] = await Promise.all([sendPromise, dreamPromise]);

    expect(chat.assistantMessage.content.length).toBeGreaterThan(0);
    // Chat arrived before the dream finished: it preempted before any inference.
    expect(report.skippedReason).toBe('preempted');
    expect(engine.modelPath).toBe(FG);
    expect(engine.stopCalls).toBe(1); // stop() ran after the swap settled
  });

  it('a slow model reload does not make chat fail within its 2s window', async () => {
    const { engine, orchestrator, dreamer, messages } = await setup(2);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    engine.blockNextLoad = true;

    const dreamPromise = dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    await waitFor(() => engine.loads.length === 1, 'background reload started');

    // Default wait is 2s; hold the reload well past it, then let it finish.
    const sendPromise = orchestrator.send('你好');
    setTimeout(() => engine.releaseLoad(), 2500);
    await expect(sendPromise).resolves.toMatchObject({ userMessage: { content: '你好' } });
    await dreamPromise;
    expect(engine.modelPath).toBe(FG);
  }, 10000);

  it('invalidation makes the next chat re-load the persona KV snapshot after a swap', async () => {
    const { engine, orchestrator, dreamer, messages, personas } = await setup(2);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');

    // First chat saves a KV snapshot and marks the persona warm.
    await orchestrator.send('第一轮');
    const persona = await personas.get(DEFAULT_PERSONA_ID);
    expect(persona?.kvSnapshotPath).toBeTruthy();
    expect((orchestrator as any).kvWarmPersonaId).toBe(DEFAULT_PERSONA_ID);

    // A dream swaps the model, which drops the in-memory KV cache.
    await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    expect((orchestrator as any).kvWarmPersonaId).toBeNull();

    // The next chat loads the snapshot again.
    const loadsBefore = engine.loads.length;
    const loadSession = jest.spyOn(engine, 'loadSession');
    await orchestrator.send('第二轮');
    expect(loadSession).toHaveBeenCalledTimes(1);
    expect(loadSession).toHaveBeenCalledWith(persona!.kvSnapshotPath);
    expect(engine.loads.length).toBe(loadsBefore); // no extra model reload for chat itself
  });

  it('rejects instead of hanging when the background load never settles', async () => {
    const { engine, orchestrator, dreamer, messages, mutex } = await setup(2, undefined, { swapWaitCapMs: 50 });
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    engine.blockNextLoad = true; // the load gate is never released: a hung native load

    dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true }).catch(() => undefined);
    await waitFor(() => engine.loads.length === 1, 'background reload started');

    await expect(orchestrator.send('你好')).rejects.toThrow(
      'Background extraction is active; retry shortly',
    );
    // The foreground request is cleared so a later send is not wedged by it.
    expect(mutex.foregroundPending).toBe(false);
  });

  it('uses the default 15s cap when no cap is injected', async () => {
    expect(DEFAULT_SWAP_WAIT_CAP_MS).toBe(15000);
    const { engine, orchestrator, dreamer, messages } = await setup(2);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    engine.blockNextLoad = true;

    dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true }).catch(() => undefined);
    await waitFor(() => engine.loads.length === 1, 'background reload started');

    // Fake timers so the 15s default is observed without a real wait.
    jest.useFakeTimers();
    try {
      const sendPromise = orchestrator.send('你好');
      const outcome = sendPromise.then(
        () => 'resolved',
        e => (e as Error).message,
      );
      await Promise.resolve(); // let acquireForeground register its bounded wait

      // Not yet past the cap: still waiting.
      await jest.advanceTimersByTimeAsync(14999);
      await expect(
        Promise.race([outcome, Promise.resolve('pending')]),
      ).resolves.toBe('pending');

      // At the cap: fails fast with the retry error.
      await jest.advanceTimersByTimeAsync(1);
      await expect(outcome).resolves.toBe('Background extraction is active; retry shortly');
    } finally {
      jest.useRealTimers();
    }
  });

  it('normalises a modelsDir with a trailing slash in the swap paths', async () => {
    const db = createNodeDriver();
    await migrate(db, { vec: false });
    const personas = new PersonaStore(db);
    await personas.ensureDefault();
    const messages = new MessageStore(db);
    const facts = new FactStore(db);
    const episodic = new EpisodicStore(db, { vec: false });
    const triggers = new TriggerStore(db);
    const engine = new SwappingEngine();
    const mutex = new ResourceMutex();
    const paths = resolveEnginePaths(
      [TIERS[2].foreground.file, TIERS[2].background.file],
      TIERS[2],
    );
    const hooks = createBackgroundModelHooks(engine, paths, `${MODELS_DIR}/`, optsFor(2, paths));
    const dreamer = new BackgroundDreamer({
      db,
      messages,
      facts,
      episodic,
      triggers,
      engine,
      mutex,
      onPrepareBackgroundModel: hooks?.prepare,
      onReleaseBackgroundModel: hooks?.release,
    });
    await messages.append(DEFAULT_PERSONA_ID, 'user', '明天要去面试');

    await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });

    // No doubled slash even though modelsDir ended with one.
    expect(engine.loads).toEqual([BG, FG]);
  });

  it('ignores a KV snapshot that fails to load after a swap and still replies', async () => {
    const { engine, orchestrator, dreamer, messages, personas } = await setup(2);
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝无糖乌龙茶了');
    await orchestrator.send('第一轮');
    expect((await personas.get(DEFAULT_PERSONA_ID))?.kvSnapshotPath).toBeTruthy();

    await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });

    jest.spyOn(engine, 'loadSession').mockRejectedValueOnce(new Error('incompatible snapshot'));
    await expect(orchestrator.send('第二轮')).resolves.toMatchObject({ userMessage: { content: '第二轮' } });
  });
});
