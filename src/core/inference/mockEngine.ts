import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from './InferenceEngine';

/**
 * Lightweight local mock engine used in unit tests and as a fallback before
 * GGUF weights are downloaded on device. Supports both streaming chat and
 * JSON-schema extraction responses.
 */
export class MockInferenceEngine implements InferenceEngine {
  private _loaded = true;
  private stopped = false;

  get loaded() {
    return this._loaded;
  }

  async load(_opts: LoadOptions): Promise<void> {
    this._loaded = true;
  }

  async unload(): Promise<void> {
    this._loaded = false;
  }

  async tokenize(text: string): Promise<number[]> {
    return Array.from({ length: Math.max(1, Math.ceil(text.length / 2)) }, (_, i) => i + 1);
  }

  async complete(opts: CompletionOptions): Promise<CompletionResult> {
    this.stopped = false;
    if (opts.jsonSchema) {
      const json = JSON.stringify({
        mood_delta: { intimacy: 1, trust: 1, valence: 0.1, unresolved_thought: '记得关心一下对方近况' },
        facts: extractHeuristicFacts(opts.prompt),
        episodic_capsule: '刚刚聊了近况，已记录关键细节。',
        importance: 0.7,
        half_life_days: 45,
        open_loop: { has_future_event: false, event_summary: null, suggested_trigger_offset_hours: null },
      });
      return { text: json, promptTokens: 64, predictedTokens: 48, prefillTps: 120, decodeTps: 35 };
    }

    const reply = '（演示模式：尚未加载本地 GGUF 模型，请前往「模型」页下载后启用端侧推理。）我记下你说的话啦，随时可以继续聊。';
    let out = '';
    for (const ch of reply) {
      if (this.stopped) break;
      out += ch;
      opts.onToken?.(ch);
    }
    return {
      text: out,
      promptTokens: Math.ceil(opts.prompt.length / 3),
      predictedTokens: out.length,
      prefillTps: 180,
      decodeTps: 42,
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  async saveSession(_path: string, tokenCount = 64): Promise<number> {
    return tokenCount;
  }

  async loadSession(_path: string): Promise<{ tokensLoaded: number }> {
    return { tokensLoaded: 64 };
  }

  async clearCache(): Promise<void> {
    // No KV state to drop in the demo engine; tests can still assert the call.
  }
}

function extractHeuristicFacts(prompt: string) {
  const facts: { entity: string; attribute: string; value: string; causal_context: string | null; confidence: number }[] = [];
  if (prompt.includes('戒咖啡') || prompt.includes('乌龙茶')) {
    facts.push({
      entity: 'user',
      attribute: 'coffee_preference',
      value: '戒咖啡，改喝无糖乌龙茶',
      causal_context: '近期胃部不适',
      confidence: 0.9,
    });
  } else if (prompt.includes('咖啡')) {
    facts.push({
      entity: 'user',
      attribute: 'coffee_preference',
      value: '喜欢喝咖啡',
      causal_context: null,
      confidence: 0.85,
    });
  }
  return facts;
}
