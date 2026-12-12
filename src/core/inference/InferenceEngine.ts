/**
 * Inference engine port. The orchestrator talks only to this interface;
 * src/platform/llamaEngine.ts implements it with llama.rn.
 */
export interface LoadOptions {
  modelPath: string;
  nCtx: number;
  cacheType: 'q8_0' | 'f16';
  gpu: boolean;
  loraPath?: string | null;
  embedding?: boolean;
}

export interface CompletionOptions {
  prompt: string;
  maxTokens: number;
  temperature?: number;
  stop?: string[];
  jsonSchema?: object;
  onToken?: (token: string) => void;
}

export interface CompletionResult {
  text: string;
  promptTokens: number;
  predictedTokens: number;
  prefillTps: number;
  decodeTps: number;
}

export interface InferenceEngine {
  load(opts: LoadOptions): Promise<void>;
  unload(): Promise<void>;
  readonly loaded: boolean;
  tokenize(text: string): Promise<number[]>;
  complete(opts: CompletionOptions): Promise<CompletionResult>;
  stop(): Promise<void>;
  /** Persist current KV state (first `tokenCount` tokens) — spec §6 KV snapshot. */
  saveSession(path: string, tokenCount?: number): Promise<number>;
  loadSession(path: string): Promise<{ tokensLoaded: number }>;
  /**
   * Drops the cached KV state without touching the loaded model. Called when
   * the active persona changes: the next persona may have no snapshot, and the
   * previous persona's KV must not leak into its replies. Optional so existing
   * test doubles do not all need to grow a method.
   */
  clearCache?(): Promise<void>;
  embed?(text: string): Promise<Float32Array>;
}

export const QWEN_STOP = ['<|im_end|>', '<|endoftext|>'];
