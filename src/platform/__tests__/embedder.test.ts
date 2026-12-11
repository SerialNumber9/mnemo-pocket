import { EMBEDDING_MODEL } from '../../core/device/tiers';
import type { SqlDriver } from '../../core/db/SqlDriver';
import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from '../../core/inference/InferenceEngine';
import { EpisodicStore } from '../../core/memory/episodicStore';
import {
  buildEmbedderLoadOptions,
  createEmbedderFn,
  EMBEDDER_N_CTX,
  Embedder,
  isEmbeddingDimValid,
} from '../embedder';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

/** Fake embedding engine that records load options and returns canned vectors. */
class FakeEmbeddingEngine implements InferenceEngine {
  loaded = false;
  loadOpts: LoadOptions | null = null;
  unloaded = false;
  constructor(private vector: Float32Array | Error = new Float32Array(512).fill(1)) {}

  async load(opts: LoadOptions): Promise<void> {
    if (this.vector instanceof Error) throw new Error('load failed');
    this.loadOpts = opts;
    this.loaded = true;
  }
  async unload(): Promise<void> {
    this.loaded = false;
    this.unloaded = true;
  }
  async tokenize(): Promise<number[]> {
    return [];
  }
  async complete(_o: CompletionOptions): Promise<CompletionResult> {
    return { text: '', promptTokens: 0, predictedTokens: 0, prefillTps: 0, decodeTps: 0 };
  }
  async stop(): Promise<void> {}
  async saveSession(): Promise<number> {
    return 0;
  }
  async loadSession(): Promise<{ tokensLoaded: number }> {
    return { tokensLoaded: 0 };
  }
  async embed(): Promise<Float32Array> {
    if (this.vector instanceof Error) throw this.vector;
    return this.vector;
  }
}

describe('buildEmbedderLoadOptions', () => {
  it('joins the path with localModelPath and never emits //', () => {
    for (const dir of [MODELS_DIR, `${MODELS_DIR}/`]) {
      const opts = buildEmbedderLoadOptions(dir);
      expect(opts.modelPath).toBe(`${MODELS_DIR}/${EMBEDDING_MODEL.file}`);
      expect(opts.modelPath).not.toContain('//');
    }
  });

  it('loads a dedicated CPU embedding context with the fixed 512-token window', () => {
    expect(buildEmbedderLoadOptions(MODELS_DIR)).toEqual({
      modelPath: `${MODELS_DIR}/${EMBEDDING_MODEL.file}`,
      nCtx: EMBEDDER_N_CTX,
      gpu: false,
      embedding: true,
      cacheType: 'q8_0',
    });
  });
});

describe('Embedder', () => {
  it('loads a separate engine with embedding: true', async () => {
    const engine = new FakeEmbeddingEngine();
    const embedder = new Embedder({ engine, log: () => {} });
    expect(await embedder.load(MODELS_DIR)).toBe(true);
    expect(engine.loadOpts?.embedding).toBe(true);
    expect(engine.loadOpts?.gpu).toBe(false);
    expect(engine.loadOpts?.nCtx).toBe(EMBEDDER_N_CTX);
    expect(await embedder.embed('hi')).toHaveLength(512);
  });

  it('reports load failure instead of throwing', async () => {
    const engine = new FakeEmbeddingEngine(new Error('load failed'));
    const logs: string[] = [];
    const embedder = new Embedder({ engine, log: m => logs.push(m) });
    expect(await embedder.load(MODELS_DIR)).toBe(false);
    expect(embedder.isLoaded).toBe(false);
    expect(logs.join(' ')).toContain('falling back to FTS');
  });

  it('rejects wrong-dimension vectors and stops embedding', async () => {
    const engine = new FakeEmbeddingEngine(Float32Array.from([1, 2, 3])); // 3-d, not 512
    const logs: string[] = [];
    const embedder = new Embedder({ engine, log: m => logs.push(m) });
    await embedder.load(MODELS_DIR);
    await expect(embedder.embed('hi')).rejects.toThrow(/dimension mismatch/);
    expect(embedder.dimensionRejected).toBe(true);
    expect(logs.join(' ')).toContain('disabling vector recall');
    // Subsequent calls fail fast without hitting the engine again.
    await expect(embedder.embed('again')).rejects.toThrow(/dimension mismatch/);
  });

  it('createEmbedderFn swallows errors so recall degrades to FTS', async () => {
    const engine = new FakeEmbeddingEngine(new Error('boom'));
    const embedder = new Embedder({ engine, log: () => {} });
    await embedder.load(MODELS_DIR);
    const fn = createEmbedderFn(embedder);
    await expect(fn('hi')).resolves.toBeNull();
  });

  it('a dimension-mismatched embedder leaves add/recall on FTS without throwing', async () => {
    // 3-d vector vs the vec0 table's 512-d column.
    const engine = new FakeEmbeddingEngine(Float32Array.from([1, 2, 3]));
    const embedder = new Embedder({ engine, log: () => {} });
    await embedder.load(MODELS_DIR);

    // Minimal driver: enough for EpisodicStore to run its non-vec path.
    const executed: string[] = [];
    const db: SqlDriver = {
      async execute(sql: string) {
        executed.push(sql);
        return { rows: [], rowsAffected: 0 };
      },
      async transaction<T>(fn: (tx: SqlDriver) => Promise<T>) {
        return fn(db);
      },
    };
    const store = new EpisodicStore(db, { vec: true, embed: createEmbedderFn(embedder) });

    await expect(
      store.add('p1', { capsule: '戒掉咖啡', importance: 0.5, halfLifeDays: 7, occurredAt: 0 }),
    ).resolves.toEqual(expect.any(String));
    await expect(store.recall('p1', '戒掉咖啡')).resolves.toEqual([]);
    expect(executed.some(sql => /INSERT INTO episodic_vec/.test(sql))).toBe(false);
  });

  it('isEmbeddingDimValid pins the vec0 table dimension', () => {
    expect(isEmbeddingDimValid(new Float32Array(512))).toBe(true);
    expect(isEmbeddingDimValid(new Float32Array(768))).toBe(false);
  });
});
