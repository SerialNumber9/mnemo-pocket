export type DeviceTier = 1 | 2 | 3;

export interface DeviceInfo {
  totalRamBytes: number;
  gpuAccel: boolean; // Metal / Vulkan / OpenCL usable by llama.cpp
  flagshipSoc?: boolean;
}

export interface ModelSpec {
  id: string;
  file: string; // GGUF file name within the HF repo
  approxBytes: number;
}

export interface TierProfile {
  tier: DeviceTier;
  foreground: ModelSpec;
  background: ModelSpec;
  /** true → background reuses the foreground model under the time-sharing mutex */
  sharedModel: boolean;
  nCtx: number;
  cacheType: 'q8_0' | 'f16';
}

export const HF_REPO = 'prithivMLmods/Qwen3.5-abliterated-MAX-AIO-GGUF';
const GB = 1024 ** 3;

// TODO(M2): confirm exact GGUF filenames in the HF repo.
export const MODELS = {
  q08b: { id: 'qwen3.5-0.8b-q8_0', file: 'Qwen3.5-0.8B-Q8_0.gguf', approxBytes: 0.8 * GB },
  q2b: { id: 'qwen3.5-2b-q8_0', file: 'Qwen3.5-2B-Q8_0.gguf', approxBytes: 2.0 * GB },
  q4b: { id: 'qwen3.5-4b-q8_0', file: 'Qwen3.5-4B-Q8_0.gguf', approxBytes: 4.2 * GB },
} satisfies Record<string, ModelSpec>;

export const TIERS: Record<DeviceTier, TierProfile> = {
  1: { tier: 1, foreground: MODELS.q08b, background: MODELS.q08b, sharedModel: true, nCtx: 3072, cacheType: 'q8_0' },
  2: { tier: 2, foreground: MODELS.q2b, background: MODELS.q08b, sharedModel: false, nCtx: 4096, cacheType: 'q8_0' },
  3: { tier: 3, foreground: MODELS.q4b, background: MODELS.q2b, sharedModel: false, nCtx: 4096, cacheType: 'q8_0' },
};

/** Spec §1.2: peak RSS must stay below 55% of physical RAM. */
export const RSS_BUDGET_RATIO = 0.55;

/**
 * Spec §3.1. Note: OS-reported RAM is usually below the marketing number
 * (an "8GB" phone reports ~7.3–7.6 GiB), so thresholds use a 0.5 GiB tolerance.
 */
export function profileDevice(d: DeviceInfo): TierProfile {
  const ram = d.totalRamBytes + 0.5 * GB;
  if (ram <= 8 * GB || !d.gpuAccel) return TIERS[1];
  if (ram <= 12 * GB) return TIERS[2];
  return d.flagshipSoc === false ? TIERS[2] : TIERS[3];
}

export function rssBudgetBytes(d: DeviceInfo): number {
  return d.totalRamBytes * RSS_BUDGET_RATIO;
}
