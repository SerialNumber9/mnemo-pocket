export type DeviceTier = 1 | 2 | 3;

export interface DeviceInfo {
  totalRamBytes: number;
  gpuAccel: boolean; // Vulkan / OpenCL usable by llama.cpp
  flagshipSoc?: boolean;
}

export interface ModelSpec {
  id: string;
  /** Repo-relative Hugging Face path; may contain subdirectories. */
  remotePath: string;
  /** Flat app-private filename used by the native downloader and engine. */
  file: string;
  /** Exact remote file size in bytes. */
  approxBytes: number;
  sha256?: string;
}

export type ModelRole = 'foreground' | 'background' | 'embedding';

export interface DownloadableModel extends ModelSpec {
  role: ModelRole;
  /** Device tiers for which this model is recommended; all models remain manual. */
  tiers: DeviceTier[];
  label: string;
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
export const EMBEDDING_HF_REPO = 'CompendiumLabs/bge-small-zh-v1.5-gguf';

export const MODELS = {
  q08b: {
    id: 'qwen3.5-0.8b-q8_0',
    remotePath: 'Qwen3.5-0.8B-Unredacted-MAX-GGUF/Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
    file: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
    approxBytes: 811843584,
    sha256: 'f76bec025f5513ec1bf4485c1c60bda3ee37e642685b54e86631ca2db553bf59',
  },
  q2b: {
    id: 'qwen3.5-2b-q8_0',
    remotePath: 'Qwen3.5-2B-Unredacted-MAX-GGUF/Qwen3.5-2B-Unredacted-MAX.Q8_0.gguf',
    file: 'Qwen3.5-2B-Unredacted-MAX.Q8_0.gguf',
    approxBytes: 2012012544,
    sha256: '96b8c31aa960dbc8c74334a1498d9cad7a7f9dbe769063a8b0867a62f7278944',
  },
  q4b: {
    id: 'qwen3.5-4b-q8_0',
    remotePath: 'Qwen3.5-4B-Unredacted-MAX-GGUF/Qwen3.5-4B-Unredacted-MAX.Q8_0.gguf',
    file: 'Qwen3.5-4B-Unredacted-MAX.Q8_0.gguf',
    approxBytes: 4482402720,
    sha256: '1dbef110026cb6024c75aced1090fd1fb0ac6fab846139ac6b00a99e843f1398',
  },
} satisfies Record<string, ModelSpec>;

export const EMBEDDING_MODEL: ModelSpec = {
  id: 'bge-small-zh-v1.5-q8_0',
  remotePath: 'bge-small-zh-v1.5-q8_0.gguf',
  file: 'bge-small-zh-v1.5-q8_0.gguf',
  approxBytes: 26472640,
  sha256: '5a88d266870fbd27c6f329df60de80e2d4cf3bbd5e6f080bd5c1b2e5abb12039',
};

export const DOWNLOADABLE_MODELS: DownloadableModel[] = [
  { ...MODELS.q08b, role: 'background', tiers: [1, 2, 3], label: 'Qwen3.5 0.8B Unredacted-MAX Q8_0（后台/轻量）' },
  { ...MODELS.q2b, role: 'foreground', tiers: [2, 3], label: 'Qwen3.5 2B Unredacted-MAX Q8_0（前台）' },
  { ...MODELS.q4b, role: 'foreground', tiers: [3], label: 'Qwen3.5 4B Unredacted-MAX Q8_0（高性能可选）' },
];

export function modelsForTier(tier: DeviceTier): DownloadableModel[] {
  return DOWNLOADABLE_MODELS.filter(m => m.tiers.includes(tier));
}

export function modelRepo(model: DownloadableModel | ModelSpec): string {
  return model.id === EMBEDDING_MODEL.id ? EMBEDDING_HF_REPO : HF_REPO;
}

const GB = 1024 ** 3;

export const TIERS: Record<DeviceTier, TierProfile> = {
  1: { tier: 1, foreground: MODELS.q08b, background: MODELS.q08b, sharedModel: true, nCtx: 3072, cacheType: 'q8_0' },
  2: { tier: 2, foreground: MODELS.q2b, background: MODELS.q08b, sharedModel: false, nCtx: 4096, cacheType: 'q8_0' },
  3: { tier: 3, foreground: MODELS.q4b, background: MODELS.q2b, sharedModel: false, nCtx: 4096, cacheType: 'q8_0' },
};

/** Spec §1.2: peak RSS must stay below 55% of physical RAM. */
export const RSS_BUDGET_RATIO = 0.55;

/** Manual context window presets exposed in Model Hub (null = tier default). */
export const N_CTX_PRESETS = [3072, 4096, 8192, 16384] as const;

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

/**
 * Resident footprint of the standalone bge-small-zh embedder: the q8_0 GGUF is
 * ~26 MB, but llama.cpp keeps the mmap'd weights plus the context/KV buffers
 * resident, so budget ~100 MB for the process.
 */
export const EMBEDDER_RSS_BYTES = 100 * 1024 * 1024;

/**
 * Spec §1.2 peak-RSS check. `embedderRssBytes` is added only while the
 * embedding engine is actually loaded; Tier 1 (8 GB) still has ~4.4 GB of
 * budget, so the ~100 MB embedder never by itself marks memory unhealthy.
 */
export function isMemoryHealthy(
  d: DeviceInfo,
  rssBytes: number,
  embedderRssBytes = 0,
): boolean {
  return rssBytes + embedderRssBytes < rssBudgetBytes(d);
}
