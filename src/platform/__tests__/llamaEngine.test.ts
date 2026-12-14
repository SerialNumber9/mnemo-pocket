import { initLlama } from 'llama.rn';
import { LlamaEngine } from '../llamaEngine';

jest.mock('llama.rn', () => ({ initLlama: jest.fn() }));

const snapshot = '/tmp/kv/kv_A.bin';

async function loadedEngine() {
  const ctx = {
    saveSession: jest.fn(),
    loadSession: jest.fn(),
    clearCache: jest.fn(),
    release: jest.fn(),
  };
  (initLlama as jest.Mock).mockResolvedValueOnce(ctx);
  const engine = new LlamaEngine();
  await engine.load({ modelPath: 'model.gguf', nCtx: 4096, cacheType: 'f16', gpu: false });
  return { engine, ctx };
}

describe('LlamaEngine KV snapshots', () => {
  it('rejects saveSession when the model is not loaded', async () => {
    const engine = new LlamaEngine();
    let p: Promise<number>;
    expect(() => {
      p = engine.saveSession('/x');
    }).not.toThrow();
    await expect(p!).rejects.toThrow('LlamaEngine: model not loaded');
  });

  it('routes the unloaded model error to .catch when saving a prefix', async () => {
    const engine = new LlamaEngine();
    const onError = jest.fn();
    await engine.saveSession(snapshot, 12).catch(onError);
    expect(onError).toHaveBeenCalledWith(new Error('LlamaEngine: model not loaded'));
  });

  it('rejects loadSession when the model is not loaded', async () => {
    const engine = new LlamaEngine();
    await expect(engine.loadSession(snapshot)).rejects.toThrow('LlamaEngine: model not loaded');
  });

  it('resolves clearCache without a loaded context', async () => {
    const engine = new LlamaEngine();
    await expect(engine.clearCache()).resolves.toBeUndefined();
  });

  it('passes the prefix length as tokenSize and returns the native saved count', async () => {
    const { engine, ctx } = await loadedEngine();
    ctx.saveSession.mockResolvedValueOnce(11);

    await expect(engine.saveSession(snapshot, 12)).resolves.toBe(11);
    expect(ctx.saveSession).toHaveBeenCalledWith(snapshot, { tokenSize: 12 });
  });

  it.each([undefined, 0])('uses native save defaults for tokenCount %p', async tokenCount => {
    const { engine, ctx } = await loadedEngine();
    ctx.saveSession.mockResolvedValueOnce(42);

    await engine.saveSession(snapshot, tokenCount);
    expect(ctx.saveSession).toHaveBeenCalledWith(snapshot, undefined);
  });

  it('propagates a native save rejection to the caller', async () => {
    const { engine, ctx } = await loadedEngine();
    const error = new Error('disk full');
    ctx.saveSession.mockRejectedValueOnce(error);

    await expect(engine.saveSession(snapshot, 12)).rejects.toBe(error);
  });

  it.each([0, 37])('maps tokens_loaded = %i to tokensLoaded', async count => {
    const { engine, ctx } = await loadedEngine();
    ctx.loadSession.mockResolvedValueOnce({ tokens_loaded: count });

    await expect(engine.loadSession(snapshot)).resolves.toEqual({ tokensLoaded: count });
    expect(ctx.loadSession).toHaveBeenCalledWith(snapshot);
  });

  it('clears with native defaults and never touches the released context', async () => {
    const { engine, ctx } = await loadedEngine();
    await engine.clearCache();
    expect(ctx.clearCache).toHaveBeenCalledWith();

    await engine.unload();
    await engine.clearCache();
    expect(ctx.clearCache).toHaveBeenCalledTimes(1);
  });
});
