import { EMBEDDING_MODEL, type TierProfile } from '../core/device/tiers';
import { EMBEDDING_DIM } from '../core/db/schema';
import type { InferenceEngine } from '../core/inference/InferenceEngine';
import { resolveEnginePaths } from './engineBinding';
import { LlamaEngine } from './llamaEngine';
import { localModelPath } from './modelManager';

/** Context window for the embedder. bge-small-zh caps at 512 tokens anyway. */
export const EMBEDDER_N_CTX = 512;

/** Load options for the standalone embedding engine — never shared with chat. */
export interface EmbedderLoadOptions {
  modelPath: string;
  nCtx: number;
  gpu: boolean;
  embedding: true;
  cacheType: 'q8_0' | 'f16';
}

/**
 * Builds the load options for the embedder. Paths go through
 * `localModelPath`, which strips trailing separators so a modelsDir ending in
 * `/` does not produce `//`. The embedding model is tiny, so it is bound to the
 * CPU with a fixed 512-token context; it must never touch the chat engine.
 */
export function buildEmbedderLoadOptions(modelsDir: string): EmbedderLoadOptions {
  return {
    modelPath: localModelPath(modelsDir, EMBEDDING_MODEL),
    nCtx: EMBEDDER_N_CTX,
    gpu: false,
    embedding: true,
    // Fixed to the q8_0 KV type of every tier profile; kept explicit so the
    // embedder's load shape does not follow a tier switch.
    cacheType: 'q8_0',
  };
}

/**
 * Dimension guard shared by the embedder and the EpisodicStore wrapper: the vec0
 * table was created with `float[EMBEDDING_DIM]`, so a different-sized vector
 * would make sqlite-vec throw on insert. Report the mismatch instead.
 */
export function isEmbeddingDimValid(v: Float32Array): boolean {
  return v.length === EMBEDDING_DIM;
}

export interface EmbedderOptions {
  /** Defaults to a fresh LlamaEngine; tests inject a fake. */
  engine?: InferenceEngine;
  /** Optional logger; defaults to console.warn. */
  log?: (message: string, error?: unknown) => void;
}

/**
 * Standalone bge-small-zh embedder. Owns a dedicated LlamaEngine instance so a
 * background/chip swap of the chat model never invalidates the embedder (and
 * vice versa). `load()` resolves false when the GGUF is missing or the native
 * load fails; callers then fall back to pure FTS recall.
 */
export class Embedder {
  private readonly engine: InferenceEngine;
  private loaded = false;
  private readonly log: (message: string, error?: unknown) => void;
  /** Set once a produced vector has the wrong dimension; stops all embed work. */
  private dimRejected = false;

  constructor(opts: EmbedderOptions = {}) {
    this.engine = opts.engine ?? new LlamaEngine();
    this.log = opts.log ?? ((m, e) => console.warn(m, e));
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** True after a vector of the wrong dimension was seen (vec index unusable). */
  get dimensionRejected(): boolean {
    return this.dimRejected;
  }

  async load(modelsDir: string): Promise<boolean> {
    if (this.loaded) return true;
    if (!this.engine.embed) {
      this.log('Embedder: engine does not support embeddings; falling back to FTS');
      return false;
    }
    try {
      await this.engine.load(buildEmbedderLoadOptions(modelsDir));
      this.loaded = true;
      return true;
    } catch (e) {
      this.loaded = false;
      this.log('Embedder: failed to load embedding model; falling back to FTS', e);
      return false;
    }
  }

  /**
   * Embeds `text`. Throws on engine failure (the EpisodicStore wrapper catches
   * and degrades to FTS) and on a dimension mismatch, after marking the
   * embedder unusable so no further bad vectors reach the index.
   */
  async embed(text: string): Promise<Float32Array> {
    if (!this.loaded || !this.engine.embed) {
      throw new Error('Embedder: not loaded');
    }
    if (this.dimRejected) {
      throw new Error('Embedder: embedding dimension mismatch');
    }
    const v = await this.engine.embed(text);
    if (!isEmbeddingDimValid(v)) {
      this.dimRejected = true;
      this.log(
        `Embedder: model returned ${v.length}-d vector, expected ${EMBEDDING_DIM}; disabling vector recall`,
      );
      throw new Error(`Embedder: embedding dimension mismatch (${v.length} != ${EMBEDDING_DIM})`);
    }
    return v;
  }

  async unload(): Promise<void> {
    this.loaded = false;
    await this.engine.unload();
  }
}

/**
 * Wraps an embedder as the EpisodicStore `Embedder` callback with a single
 * failure policy: any load/engine/dimension error degrades *that call* to FTS
 * rather than throwing into the UI. Returning null tells the store to skip the
 * vector leg; `add` stores no vector and `recall` still returns FTS hits.
 */
export function createEmbedderFn(embedder: Embedder): (text: string) => Promise<Float32Array | null> {
  return async (text: string) => {
    try {
      return await embedder.embed(text);
    } catch {
      // Failure already logged at the source (load / dimension); engine errors
      // are transient and simply mean this query has no vector leg.
      return null;
    }
  };
}

/**
 * Loads the embedding GGUF only when the active tier resolves it as installed.
 *
 * Shared by startup and by the download/delete rebind path so both apply the
 * same policy: no file → null without touching native code; a load failure
 * logs once and also resolves null (the caller keeps pure FTS). The caller owns
 * the returned embedder and must release it with `disposeEmbedder`.
 *
 * `create` lets the AppContext inject its imported Embedder constructor so a
 * test double at the module boundary is honoured instead of the class captured
 * here (this function's own module reference would bypass a jest mock).
 */
export async function loadEmbedderIfPresent(
  modelsDir: string,
  installedFileNames: string[],
  tier: TierProfile,
  create: () => Embedder = () => new Embedder(),
): Promise<Embedder | null> {
  const file = resolveEnginePaths(installedFileNames, tier).embedding;
  if (!file) return null;
  const candidate = create();
  if (await candidate.load(modelsDir)) return candidate;
  await disposeEmbedder(candidate);
  return null;
}

/** Releases an embedder's native context, swallowing teardown errors. */
export async function disposeEmbedder(embedder: Embedder): Promise<void> {
  await embedder.unload().catch(() => undefined);
}
