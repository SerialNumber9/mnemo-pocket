import { TIERS } from '../../core/device/tiers';
import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from '../../core/inference/InferenceEngine';
import {
  backgroundSwapModel,
  buildLoadOptions,
  createBackgroundModelHooks,
  resolveEnginePaths,
  type EngineBindingOptions,
  type EngineModelPaths,
} from '../engineBinding';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

/** Records every GGUF load so tests can assert what the engine swapped to. */
class RecordingEngine implements InferenceEngine {
  loaded = true;
  loads: string[] = [];
  modelPath: string | null = null;

  async load(opts: LoadOptions): Promise<void> {
    this.loads.push(opts.modelPath);
    this.modelPath = opts.modelPath;
    this.loaded = true;
  }
  async unload(): Promise<void> {
    this.loaded = false;
    this.modelPath = null;
  }
  async tokenize(text: string): Promise<number[]> {
    return Array.from(text, ch => ch.codePointAt(0) ?? 0);
  }
  async complete(_opts: CompletionOptions): Promise<CompletionResult> {
    return { text: '{}', promptTokens: 1, predictedTokens: 1, prefillTps: 1, decodeTps: 1 };
  }
  async stop(): Promise<void> {}
  async saveSession(_path: string, tokenCount = 0): Promise<number> {
    return tokenCount;
  }
  async loadSession(_path: string): Promise<{ tokensLoaded: number }> {
    return { tokensLoaded: 1 };
  }
}

function optsFor(tier: 1 | 2 | 3, paths: EngineModelPaths): EngineBindingOptions {
  return { ...paths, gpu: true, tier: TIERS[tier], deviceTier: tier };
}

const tier1Files = [TIERS[1].foreground.file];
const tier2Files = [TIERS[2].foreground.file, TIERS[2].background.file];
const tier3Files = [TIERS[3].foreground.file, TIERS[3].background.file];

describe('resolveEnginePaths', () => {
  it('points Tier 1 background at the shared foreground file', () => {
    const paths = resolveEnginePaths(tier1Files, TIERS[1]);
    expect(paths.foreground).toBe(TIERS[1].foreground.file);
    expect(paths.background).toBe(paths.foreground);
    expect(backgroundSwapModel(paths)).toBeNull();
  });

  it('resolves distinct Tier 2 and Tier 3 foreground/background files', () => {
    const t2 = resolveEnginePaths(tier2Files, TIERS[2]);
    expect(t2.foreground).toBe(TIERS[2].foreground.file);
    expect(t2.background).toBe(TIERS[2].background.file);
    expect(backgroundSwapModel(t2)).toBe(TIERS[2].background.file);

    const t3 = resolveEnginePaths(tier3Files, TIERS[3]);
    expect(t3.foreground).toBe(TIERS[3].foreground.file);
    expect(t3.background).toBe(TIERS[3].background.file);
    expect(backgroundSwapModel(t3)).toBe(TIERS[3].background.file);
  });

  it('leaves background unusable when only the foreground file is installed', () => {
    const paths = resolveEnginePaths([TIERS[2].foreground.file], TIERS[2]);
    expect(paths.foreground).toBe(TIERS[2].foreground.file);
    expect(paths.background).toBeNull();
    expect(backgroundSwapModel(paths)).toBeNull();
  });
});

describe('createBackgroundModelHooks', () => {
  it('returns no hooks for Tier 1 (shared model)', () => {
    const paths = resolveEnginePaths(tier1Files, TIERS[1]);
    expect(createBackgroundModelHooks(new RecordingEngine(), paths, MODELS_DIR, optsFor(1, paths))).toBeUndefined();
  });

  it('returns no hooks when the background file is missing', async () => {
    const paths = resolveEnginePaths([TIERS[2].foreground.file], TIERS[2]);
    expect(createBackgroundModelHooks(new RecordingEngine(), paths, MODELS_DIR, optsFor(2, paths))).toBeUndefined();
  });

  it('loads the background GGUF on prepare and restores foreground on release', async () => {
    const paths = resolveEnginePaths(tier2Files, TIERS[2]);
    const engine = new RecordingEngine();
    const reloads: string[] = [];
    await engine.load(buildLoadOptions(`${MODELS_DIR}/${paths.foreground}`, optsFor(2, paths)));

    const hooks = createBackgroundModelHooks(
      engine,
      paths,
      MODELS_DIR,
      optsFor(2, paths),
      () => reloads.push(engine.modelPath ?? ''),
    );
    expect(hooks).toBeDefined();

    await hooks!.prepare();
    expect(engine.modelPath).toBe(`${MODELS_DIR}/${TIERS[2].background.file}`);

    await hooks!.release();
    expect(engine.modelPath).toBe(`${MODELS_DIR}/${TIERS[2].foreground.file}`);
    expect(engine.loads).toEqual([
      `${MODELS_DIR}/${TIERS[2].foreground.file}`,
      `${MODELS_DIR}/${TIERS[2].background.file}`,
      `${MODELS_DIR}/${TIERS[2].foreground.file}`,
    ]);
    // Fires after each reload so cached KV state is dropped.
    expect(reloads).toEqual([
      `${MODELS_DIR}/${TIERS[2].background.file}`,
      `${MODELS_DIR}/${TIERS[2].foreground.file}`,
    ]);
  });

  it('does not reload the foreground when no swap happened', async () => {
    const paths = resolveEnginePaths(tier3Files, TIERS[3]);
    const engine = new RecordingEngine();
    const hooks = createBackgroundModelHooks(engine, paths, MODELS_DIR, optsFor(3, paths));
    expect(hooks).toBeDefined();

    await hooks!.release();
    expect(engine.loads).toEqual([]);
  });

  it('restores the foreground model and rethrows if the background load fails', async () => {
    const paths = resolveEnginePaths(tier2Files, TIERS[2]);
    const engine = new RecordingEngine();
    const original = engine.load.bind(engine);
    engine.load = async opts => {
      if (opts.modelPath.endsWith(TIERS[2].background.file)) throw new Error('corrupt gguf');
      return original(opts);
    };
    const hooks = createBackgroundModelHooks(engine, paths, MODELS_DIR, optsFor(2, paths));

    await expect(hooks!.prepare()).rejects.toThrow('corrupt gguf');
    // Foreground was restored, so the engine is not left empty.
    expect(engine.modelPath).toBe(`${MODELS_DIR}/${TIERS[2].foreground.file}`);

    // A later release is a no-op: the engine already runs the foreground.
    engine.loads.length = 0;
    await hooks!.release();
    expect(engine.loads).toEqual([]);
  });
});
