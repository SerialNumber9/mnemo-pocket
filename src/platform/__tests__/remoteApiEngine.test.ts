import {
  OpenAICompatibleEngine,
  parseChatMlToMessages,
  parseRemoteApiConfig,
  type FetchLike,
} from '../remoteApiEngine';

describe('OpenAICompatibleEngine', () => {
  it('parses ChatML prompts into OpenAI messages and strips empty think blocks', () => {
    const prompt =
      '<|im_start|>system\n你是Aki<|im_end|>\n' +
      '<|im_start|>user\n你好<|im_end|>\n' +
      '<|im_start|>assistant\n<think>\n\n</think>\n\n嗨！<|im_end|>\n' +
      '<|im_start|>user\n今天天气不错<|im_end|>\n' +
      '<|im_start|>assistant\n<think>\n\n</think>\n\n';
    expect(parseChatMlToMessages(prompt)).toEqual([
      { role: 'system', content: '你是Aki' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '嗨！' },
      { role: 'user', content: '今天天气不错' },
    ]);
  });

  it('sends OpenAI-compatible POST requests and forwards json_object mode', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: any = null;
    const fakeFetch: FetchLike = async (url, init) => {
      capturedUrl = url;
      capturedAuth = init.headers.Authorization ?? '';
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          }),
      };
    };

    const engine = new OpenAICompatibleEngine(
      { enabled: true, baseUrl: 'https://api.deepseek.com/v1/', apiKey: 'sk-test', model: 'deepseek-chat' },
      fakeFetch,
    );
    expect(engine.loaded).toBe(true);

    let streamed = '';
    const res = await engine.complete({
      prompt: '<|im_start|>user\n提取记忆<|im_end|>\n',
      maxTokens: 128,
      jsonSchema: { type: 'object' },
      onToken: t => {
        streamed += t;
      },
    });

    expect(capturedUrl).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(capturedAuth).toBe('Bearer sk-test');
    expect(capturedBody.model).toBe('deepseek-chat');
    expect(capturedBody.response_format).toEqual({ type: 'json_object' });
    expect(res.text).toBe('{"ok":true}');
    expect(streamed).toBe('{"ok":true}');
  });

  it('surfaces HTTP errors cleanly and parses persisted configs safely', async () => {
    const fakeFetch: FetchLike = async () => ({
      ok: false,
      status: 401,
      text: async () => 'Invalid API key',
    });
    const engine = new OpenAICompatibleEngine(
      { enabled: true, baseUrl: 'https://api.openai.com/v1', apiKey: 'bad', model: 'gpt-4o-mini' },
      fakeFetch,
    );
    await expect(engine.complete({ prompt: 'hi', maxTokens: 16 })).rejects.toThrow('外部 API 错误 (401)');

    expect(parseRemoteApiConfig('not-json').enabled).toBe(false);
    expect(parseRemoteApiConfig('{"enabled":true,"baseUrl":"http://x","model":"m"}')).toMatchObject({
      enabled: true,
      baseUrl: 'http://x',
      model: 'm',
    });
  });
});
