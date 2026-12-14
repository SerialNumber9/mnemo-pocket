import { MODELS, TIERS, type DeviceTier, type TierProfile } from '../core/device/tiers';
import type { InferenceEngine, LoadOptions } from '../core/inference/InferenceEngine';
import { EMBEDDING_MODEL, localModelPath } from './modelManager';

/** Resolves a GGUF file name under the models dir, normalising trailing separators. */
function resolveModelPath(modelsDir: string, file: string): string {
  return localModelPath(modelsDir, { id: file, remotePath: file, file, approxBytes: 0 });
}

export interface EngineModelPaths {
  foreground: string | null;
  background: string | null;
  embedding: string | null;
}

export interface CustomModelOverrides {
  foreground?: string | null;
  background?: string | null;
  embedding?: string | null;
}

export interface EngineBindingOptions extends EngineModelPaths {
  gpu: boolean;
  tier: TierProfile;
  deviceTier: DeviceTier;
}

/**
 * Resolves which downloaded GGUF paths the real engine should use. Tier 1 shares
 * one model; other tiers use separate foreground/background paths when available.
 * User-imported/selected custom overrides take precedence when present on disk.
 */
export function resolveEnginePaths(
  installedFileNames: string[],
  tier: TierProfile,
  overrides?: CustomModelOverrides,
): EngineModelPaths {
  const has = (file: string | null | undefined): file is string =>
    Boolean(file && installedFileNames.includes(file));
  const fg = has(overrides?.foreground)
    ? overrides!.foreground!
    : has(tier.foreground.file)
      ? tier.foreground.file
      : null;
  const bg = has(overrides?.background)
    ? overrides!.background!
    : tier.sharedModel
      ? fg
      : has(tier.background.file)
        ? tier.background.file
        : null;
  const embedding = has(overrides?.embedding)
    ? overrides!.embedding!
    : has(EMBEDDING_MODEL.file)
      ? EMBEDDING_MODEL.file
      : null;
  return {
    foreground: fg,
    background: bg,
    embedding,
  };
}

/** Fallback chain keeps a usable model active if the preferred tier file is absent. */
export function chooseForegroundModel(installedFileNames: string[], deviceTier: DeviceTier) {
  const order = deviceTier === 3
    ? [MODELS.q4b, MODELS.q2b, MODELS.q08b]
    : deviceTier === 2
      ? [MODELS.q2b, MODELS.q08b]
      : [MODELS.q08b];
  return order.find(m => installedFileNames.includes(m.file)) ?? null;
}

export function buildLoadOptions(
  modelPath: string,
  opts: EngineBindingOptions,
): LoadOptions {
  return {
    modelPath,
    nCtx: opts.tier.nCtx,
    cacheType: opts.tier.cacheType,
    gpu: opts.gpu,
  };
}

/**
 * Applies downloaded model paths to a real engine under the existing mutex:
 * the caller must hold the foreground resource before swapping.
 */
export async function bindEngineModels(
  engine: InferenceEngine,
  paths: EngineModelPaths,
  modelsDir: string,
  opts: EngineBindingOptions,
): Promise<boolean> {
  const file = paths.foreground ?? paths.background;
  if (!file) return false;
  await engine.load(buildLoadOptions(resolveModelPath(modelsDir, file), opts));
  return true;
}

/**
 * The background GGUF the dreamer may swap to, or null when no swap is
 * warranted: Tier 1 shares one model, and a background file that is missing or
 * identical to the foreground file must keep the current foreground model.
 */
export function backgroundSwapModel(paths: EngineModelPaths): string | null {
  if (!paths.foreground || !paths.background) return null;
  return paths.background === paths.foreground ? null : paths.background;
}

export interface BackgroundModelHooks {
  /** Load the background GGUF; the engine mutex is already held. */
  prepare: () => Promise<void>;
  /** Reload the foreground GGUF before the mutex is released. */
  release: () => Promise<void>;
  /**
   * Reload the foreground GGUF if the background one is loaded (or its load is
   * unclear). Chat calls this after taking the mutex when a dream yielded
   * before restoring. Returns true when the model was reloaded.
   */
  ensureForeground: () => Promise<boolean>;
}

/**
 * Builds the dreamer's model-swap hooks for Tier 2/3. Returns undefined when
 * the tier shares one model or the background GGUF is not installed, so the
 * dreamer runs on the already-loaded foreground model as before.
 *
 * `onReload` fires after each successful engine reload so the caller can drop
 * cached KV state: the previous KV cache belongs to a model that is no longer
 * loaded and must be re-read from its snapshot on the next chat.
 */
export function createBackgroundModelHooks(
  engine: InferenceEngine,
  paths: EngineModelPaths,
  modelsDir: string,
  opts: EngineBindingOptions,
  onReload?: () => void,
): BackgroundModelHooks | undefined {
  const background = backgroundSwapModel(paths);
  if (!background || !paths.foreground) return undefined;
  const foreground = paths.foreground;

  // True while the background GGUF is the one loaded on the engine.
  let swappedIn = false;
  const loadForeground = async () => {
    await engine.load(buildLoadOptions(resolveModelPath(modelsDir, foreground), opts));
    swappedIn = false;
    onReload?.();
  };
  return {
    prepare: async () => {
      // LlamaEngine.load() unloads the foreground context before initialising the new
      // one, so a failed background load would leave the engine empty. Mark it
      // swapped first and restore the foreground inline on failure, preserving
      // the original error for the caller.
      swappedIn = true;
      try {
        await engine.load(buildLoadOptions(resolveModelPath(modelsDir, background), opts));
      } catch (e) {
        await loadForeground().catch(() => undefined);
        throw e;
      }
      onReload?.();
    },
    release: async () => {
      if (!swappedIn) return;
      await loadForeground();
    },
    ensureForeground: async () => {
      if (!swappedIn) return false;
      await loadForeground();
      return true;
    },
  };
}

export const TIER_PROFILE_FOR_TEST = TIERS;
