import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from './InferenceEngine';

/**
 * Stable engine facade. Orchestrator and dreamer keep this object for their whole
 * lifetime; switching the target from the mock to llama.rn must not force the
 * AppProvider initialization effect to re-run.
 */
export class SwitchingInferenceEngine implements InferenceEngine {
  private target: InferenceEngine;

  constructor(initial: InferenceEngine) {
    this.target = initial;
  }

  get loaded(): boolean {
    return this.target.loaded;
  }

  get current(): InferenceEngine {
    return this.target;
  }

  setTarget(next: InferenceEngine): void {
    this.target = next;
  }

  async load(opts: LoadOptions): Promise<void> {
    await this.target.load(opts);
  }

  async unload(): Promise<void> {
    await this.target.unload();
  }

  async tokenize(text: string): Promise<number[]> {
    return this.target.tokenize(text);
  }

  async complete(opts: CompletionOptions): Promise<CompletionResult> {
    return this.target.complete(opts);
  }

  async stop(): Promise<void> {
    await this.target.stop();
  }

  async saveSession(path: string, tokenCount?: number): Promise<number> {
    return this.target.saveSession(path, tokenCount);
  }

  async loadSession(path: string): Promise<{ tokensLoaded: number }> {
    return this.target.loadSession(path);
  }

  async clearCache(): Promise<void> {
    await this.target.clearCache?.();
  }

  async embed(text: string): Promise<Float32Array> {
    if (!this.target.embed) throw new Error('SwitchingInferenceEngine: target does not support embeddings');
    return this.target.embed(text);
  }
}
