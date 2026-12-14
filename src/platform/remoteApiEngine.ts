import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from '../core/inference/InferenceEngine';
import { estimateTokens } from '../core/prompt/assembler';

export interface RemoteApiConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export const DEFAULT_REMOTE_API_CONFIG: RemoteApiConfig = {
  enabled: false,
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
};

export const REMOTE_API_PRESETS: { label: string; baseUrl: string; model: string }[] = [
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
];

export const REMOTE_API_SETTINGS_KEY = 'remote_api_config';

export function isRemoteApiReady(cfg: RemoteApiConfig | null | undefined): boolean {
  if (!cfg || !cfg.enabled) return false;
  return Boolean(cfg.baseUrl.trim() && cfg.model.trim());
}

export function parseRemoteApiConfig(raw: string | null): RemoteApiConfig {
  if (!raw) return DEFAULT_REMOTE_API_CONFIG;
  try {
    const o = JSON.parse(raw);
    return {
      enabled: Boolean(o?.enabled),
      baseUrl: typeof o?.baseUrl === 'string' ? o.baseUrl : DEFAULT_REMOTE_API_CONFIG.baseUrl,
      apiKey: typeof o?.apiKey === 'string' ? o.apiKey : '',
      model: typeof o?.model === 'string' ? o.model : DEFAULT_REMOTE_API_CONFIG.model,
    };
  } catch {
    return DEFAULT_REMOTE_API_CONFIG;
  }
}

/**
 * Parses ChatML prompts assembled by PromptAssembler back into OpenAI-style
 * `{ role, content }[]` messages. Falls back to a single user message if no
 * ChatML tags are present.
 */
export function parseChatMlToMessages(
  prompt: string,
): { role: 'system' | 'user' | 'assistant'; content: string }[] {
  const out: { role: 'system' | 'user' | 'assistant'; content: string }[] = [];
  const re = /<\|im_start\|>(system|user|assistant)\n([\s\S]*?)<\|im_end\|>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prompt)) !== null) {
    const role = m[1] as 'system' | 'user' | 'assistant';
    const content = m[2].replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim();
    if (content) out.push({ role, content });
  }
  if (out.length === 0 && prompt.trim()) {
    out.push({ role: 'user', content: prompt.trim() });
  }
  return out;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

/**
 * InferenceEngine implementation backed by any OpenAI-compatible
 * `/chat/completions` endpoint (OpenAI, DeepSeek, SiliconFlow, Ollama, vLLM).
 */
export class OpenAICompatibleEngine implements InferenceEngine {
  private config: RemoteApiConfig;
  private controller: AbortController | null = null;
  private fetchImpl: FetchLike;

  constructor(config: RemoteApiConfig = DEFAULT_REMOTE_API_CONFIG, fetchImpl?: FetchLike) {
    this.config = config;
    this.fetchImpl = fetchImpl ?? ((url, init) => fetch(url, init as RequestInit));
  }

  get loaded(): boolean {
    return isRemoteApiReady(this.config);
  }

  updateConfig(config: RemoteApiConfig): void {
    this.config = config;
  }

  async load(_opts: LoadOptions): Promise<void> {}

  async unload(): Promise<void> {
    await this.stop();
  }

  async tokenize(text: string): Promise<number[]> {
    return Array.from({ length: Math.max(1, estimateTokens(text)) }, (_, i) => i + 1);
  }

  async complete(opts: CompletionOptions): Promise<CompletionResult> {
    if (!isRemoteApiReady(this.config)) {
      throw new Error('外部 API 未启用或配置不完整（需要 Base URL 与模型名称）');
    }
    const base = this.config.baseUrl.trim().replace(/\/+$/, '');
    const url = `${base}/chat/completions`;
    const messages = parseChatMlToMessages(opts.prompt);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.config.apiKey.trim()) {
      headers.Authorization = `Bearer ${this.config.apiKey.trim()}`;
    }

    const body: Record<string, unknown> = {
      model: this.config.model.trim(),
      messages,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature ?? 0.8,
      stream: false,
      ...(opts.jsonSchema ? { response_format: { type: 'json_object' } } : {}),
    };

    const controller = new AbortController();
    this.controller = controller;
    const t0 = Date.now();
    try {
      const resp = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const raw = await resp.text();
      if (!resp.ok) {
        throw new Error(`外部 API 错误 (${resp.status}): ${raw.slice(0, 160)}`);
      }
      const data = JSON.parse(raw);
      const text: string =
        data?.choices?.[0]?.message?.content ??
        data?.choices?.[0]?.text ??
        '';
      const elapsedSec = Math.max(0.001, (Date.now() - t0) / 1000);
      if (text && opts.onToken) {
        opts.onToken(text);
      }
      const promptTokens = data?.usage?.prompt_tokens ?? estimateTokens(opts.prompt);
      const predictedTokens = data?.usage?.completion_tokens ?? estimateTokens(text);
      return {
        text,
        promptTokens,
        predictedTokens,
        prefillTps: Number((promptTokens / elapsedSec).toFixed(1)),
        decodeTps: Number((predictedTokens / elapsedSec).toFixed(1)),
      };
    } finally {
      if (this.controller === controller) {
        this.controller = null;
      }
    }
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    this.controller = null;
  }

  async saveSession(_path: string, _tokenCount?: number): Promise<number> {
    return 0;
  }

  async loadSession(_path: string): Promise<{ tokensLoaded: number }> {
    return { tokensLoaded: 0 };
  }
}
