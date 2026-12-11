import { MODELS, TIERS, type DeviceTier, type TierProfile } from '../core/device/tiers';
import type { InferenceEngine, LoadOptions } from '../core/inference/InferenceEngine';
import { EMBEDDING_MODEL } from './modelManager';

export interface EngineModelPaths {
  foreground: string | null;
  background: string | null;
  embedding: string | null;
}

export interface EngineBindingOptions extends EngineModelPaths {
  gpu: boolean;
  tier: TierProfile;
  deviceTier: DeviceTier;
}

/**
 * Resolves which downloaded GGUF paths the real engine should use. Tier 1 shares
 * one model; other tiers use separate foreground/background paths when available.
 */
export function resolveEnginePaths(
  installedFileNames: string[],
  tier: TierProfile,
): EngineModelPaths {
  const has = (file: string) => installedFileNames.includes(file);
  const fg = has(tier.foreground.file) ? tier.foreground.file : null;
  const bg = tier.sharedModel
    ? fg
    : has(tier.background.file)
      ? tier.background.file
      : null;
  const embedding = has(EMBEDDING_MODEL.file) ? EMBEDDING_MODEL.file : null;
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
  await engine.load(buildLoadOptions(`${modelsDir}/${file}`, opts));
  return true;
}

export const TIER_PROFILE_FOR_TEST = TIERS;
