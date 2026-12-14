import { initLlama, type LlamaContext } from 'llama.rn';
import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from '../core/inference/InferenceEngine';
import { QWEN_STOP } from '../core/inference/InferenceEngine';

/** llama.rn implementation of InferenceEngine. Validated on-device in Milestone 2. */
export class LlamaEngine implements InferenceEngine {
  private ctx: LlamaContext | null = null;

  get loaded() {
    return this.ctx !== null;
  }

  async load(o: LoadOptions): Promise<void> {
    await this.unload();
    this.ctx = await initLlama({
      model: o.modelPath,
      n_ctx: o.nCtx,
      n_gpu_layers: o.gpu ? 99 : 0,
      cache_type_k: o.cacheType,
      cache_type_v: o.cacheType,
      use_mlock: false,
      embedding: o.embedding ?? false,
      ...(o.loraPath ? { lora: o.loraPath } : {}),
    } as any);
  }

  async unload(): Promise<void> {
    if (this.ctx) {
      await this.ctx.release();
      this.ctx = null;
    }
  }

  private need(): LlamaContext {
    if (!this.ctx) throw new Error('LlamaEngine: model not loaded');
    return this.ctx;
  }

  async tokenize(text: string): Promise<number[]> {
    const r: any = await this.need().tokenize(text);
    return r.tokens;
  }

  async complete(o: CompletionOptions): Promise<CompletionResult> {
    const r: any = await this.need().completion(
      {
        prompt: o.prompt,
        n_predict: o.maxTokens,
        temperature: o.temperature ?? 0.8,
        stop: o.stop ?? QWEN_STOP,
        ...(o.jsonSchema
          ? { response_format: { type: 'json_schema', json_schema: { strict: true, schema: o.jsonSchema } } }
          : {}),
      } as any,
      o.onToken ? d => o.onToken!(d.token) : undefined,
    );
    return {
      text: r.text,
      promptTokens: r.tokens_evaluated,
      predictedTokens: r.tokens_predicted,
      prefillTps: r.timings?.prompt_per_second ?? 0,
      decodeTps: r.timings?.predicted_per_second ?? 0,
    };
  }

  async stop(): Promise<void> {
    await this.ctx?.stopCompletion();
  }

  // Keep async so synchronous throws from need() reach the caller's .catch().
  async saveSession(path: string, tokenCount?: number): Promise<number> {
    return this.need().saveSession(path, tokenCount ? { tokenSize: tokenCount } : undefined);
  }

  async loadSession(path: string) {
    const r: any = await this.need().loadSession(path);
    return { tokensLoaded: r.tokens_loaded };
  }

  /**
   * Clear the KV cache between conversations (llama.rn documents this as the
   * way to prevent cache contamination). Default arguments keep the data
   * buffers, which is faster and enough to isolate personas.
   */
  async clearCache(): Promise<void> {
    await this.ctx?.clearCache();
  }

  async embed(text: string): Promise<Float32Array> {
    const r: any = await this.need().embedding(text);
    return Float32Array.from(r.embedding);
  }
}
