import { HF_REPO, type ModelSpec } from '../core/device/tiers';
import type { InferenceEngine } from '../core/inference/InferenceEngine';

export interface BenchmarkResult {
  prefillTps: number;
  decodeTps: number;
  elapsedMs: number;
}

export interface DownloadProgress {
  modelId: string;
  receivedBytes: number;
  totalBytes: number;
  ratio: number;
}

export const EMBEDDING_MODEL: ModelSpec = {
  id: 'bge-small-zh-v1.5-q8_0',
  file: 'bge-small-zh-v1.5-q8_0.gguf',
  approxBytes: 98 * 1024 * 1024,
};

export function hfDownloadUrl(spec: ModelSpec, repo = HF_REPO): string {
  return `https://huggingface.co/${repo}/resolve/main/${spec.file}`;
}

export function localModelPath(modelsDir: string, spec: ModelSpec): string {
  return `${modelsDir}/${spec.file}`;
}

/**
 * One-click on-device benchmark (spec §7): runs a short fixed prompt and
 * reports prefill/decode tokens/s.
 */
export async function runBenchmark(engine: InferenceEngine): Promise<BenchmarkResult> {
  const t0 = Date.now();
  const res = await engine.complete({
    prompt: '<|im_start|>user\n请用三十个字左右介绍一下你自己。<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n',
    maxTokens: 48,
    temperature: 0.1,
  });
  return {
    prefillTps: Number(res.prefillTps.toFixed(1)),
    decodeTps: Number(res.decodeTps.toFixed(1)),
    elapsedMs: Date.now() - t0,
  };
}
