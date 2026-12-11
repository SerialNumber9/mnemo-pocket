/**
 * Contract tests for the JS side of the native download module.
 *
 * The RN Jest preset replaces `NativeModules` with a fixed object that has no
 * `MnemoDownload` entry. Each test installs a controllable fake module before
 * importing the bridge (the bridge reads `NativeModules.MnemoDownload` once at
 * module load), then drives it through the real `NativeEventEmitter` so the
 * event wiring is exercised rather than mocked.
 *
 * Everything — the RN module graph, the fake module, the bridge and the emitter
 * used to fire events — is loaded inside one `jest.isolateModules` registry.
 * RN's `NativeModules`, `Platform` and `RCTDeviceEventEmitter` are per-registry
 * singletons, so mixing registries yields a bridge whose emitter is not the one
 * the test holds.
 */
import type { NativeEventEmitter } from 'react-native';
import type { DownloadEvent, DownloadRequest } from '../modelDownload';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

interface FakeNativeModule {
  prepareModelsDir: jest.Mock;
  listModels: jest.Mock;
  download: jest.Mock;
  cancel: jest.Mock;
  deleteModel: jest.Mock;
  addListener: jest.Mock;
  removeListeners: jest.Mock;
}

function fakeNativeModule(): FakeNativeModule {
  return {
    prepareModelsDir: jest.fn(async () => MODELS_DIR),
    listModels: jest.fn(async () => []),
    download: jest.fn(),
    cancel: jest.fn(async () => true),
    deleteModel: jest.fn(async () => true),
    // NativeEventEmitter asks the module to track listener counts.
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  };
}

function request(overrides: Partial<DownloadRequest> = {}): DownloadRequest {
  return {
    modelId: 'qwen3.5-0.8b-q8_0',
    fileName: 'Qwen3.5-0.8B-Q8_0.gguf',
    url: 'https://huggingface.co/prithivMLmods/Qwen3.5-abliterated-MAX-AIO-GGUF/resolve/main/Qwen3.5-0.8B-Q8_0.gguf',
    expectedBytes: 800 * 1024 ** 2,
    chunkBytes: 1024 * 1024,
    ...overrides,
  };
}

function doneEvent(overrides: Partial<DownloadEvent> = {}): DownloadEvent {
  return {
    downloadId: 'native-1',
    modelId: 'qwen3.5-0.8b-q8_0',
    status: 'done',
    receivedBytes: 800 * 1024 ** 2,
    totalBytes: 800 * 1024 ** 2,
    ...overrides,
  };
}

interface IsolatedRN {
  bridge: typeof import('../modelDownloadBridge').nativeDownloadBridge;
  fallbackModelsDir: typeof import('../modelDownloadBridge').fallbackModelsDir;
  DEFAULT_ANDROID_MODELS_DIR: string;
  NativeEventEmitter: typeof NativeEventEmitter;
  NativeModules: Record<string, unknown>;
}

/**
 * Import a fresh copy of the bridge (and the RN runtime it binds to) with
 * `NativeModules.MnemoDownload` set to `native`.
 */
function loadBridge(native: FakeNativeModule | undefined): IsolatedRN {
  let isolated!: IsolatedRN;
  jest.isolateModules(() => {
    const rn = require('react-native') as typeof import('react-native');
    const NativeModules = rn.NativeModules as unknown as Record<
      string,
      unknown
    >;
    if (native) {
      NativeModules.MnemoDownload = native;
    } else {
      delete NativeModules.MnemoDownload;
    }
    const mod =
      require('../modelDownloadBridge') as typeof import('../modelDownloadBridge');
    const device =
      require('../androidDevice') as typeof import('../androidDevice');
    isolated = {
      bridge: mod.nativeDownloadBridge,
      fallbackModelsDir: mod.fallbackModelsDir,
      DEFAULT_ANDROID_MODELS_DIR: device.DEFAULT_ANDROID_MODELS_DIR,
      NativeEventEmitter: rn.NativeEventEmitter,
      NativeModules,
    };
  });
  return isolated;
}

/** Emit an event on the registry's shared JS emitter (what the native side hits). */
function emitProgress(env: IsolatedRN, event: DownloadEvent): void {
  const emitter = new env.NativeEventEmitter(
    env.NativeModules.MnemoDownload as never,
  );
  emitter.emit('MnemoDownloadProgress', event);
}

describe('nativeDownloadBridge with the native module present', () => {
  it('forwards prepare/list/download/cancel/delete to the native module', async () => {
    const native = fakeNativeModule();
    const event = doneEvent();
    native.download.mockResolvedValue(event);
    const { bridge } = loadBridge(native);
    const req = request();

    await expect(bridge.prepareModelsDir()).resolves.toBe(MODELS_DIR);
    await expect(bridge.listModels()).resolves.toEqual([]);
    await expect(bridge.download(req)).resolves.toEqual(event);
    await expect(bridge.cancel('native-1')).resolves.toBe(true);
    await expect(bridge.deleteModel(req.fileName)).resolves.toBe(true);

    expect(native.prepareModelsDir).toHaveBeenCalledTimes(1);
    expect(native.listModels).toHaveBeenCalledTimes(1);
    expect(native.download).toHaveBeenCalledWith(req);
    expect(native.cancel).toHaveBeenCalledWith('native-1');
    expect(native.deleteModel).toHaveBeenCalledWith(req.fileName);
  });

  it('delivers progress events through NativeEventEmitter and honours remove()', () => {
    const native = fakeNativeModule();
    const env = loadBridge(native);
    const received: DownloadEvent[] = [];
    const sub = env.bridge.addListener('MnemoDownloadProgress', e =>
      received.push(e),
    );

    emitProgress(env, doneEvent({ status: 'downloading', receivedBytes: 10 }));
    expect(received).toEqual([
      expect.objectContaining({ status: 'downloading', receivedBytes: 10 }),
    ]);
    expect(native.addListener).toHaveBeenCalledWith('MnemoDownloadProgress');

    sub.remove();
    emitProgress(env, doneEvent({ downloadId: 'native-2' }));
    expect(received).toHaveLength(1);
  });

  it('propagates native rejection instead of swallowing download failures', async () => {
    const native = fakeNativeModule();
    native.download.mockRejectedValue(new Error('HTTP 403'));
    const { bridge } = loadBridge(native);
    await expect(bridge.download(request())).rejects.toThrow('HTTP 403');
  });
});

describe('nativeDownloadBridge without the native module', () => {
  it('fails closed for downloads and deletes but tolerates optional calls', async () => {
    const { bridge } = loadBridge(undefined);

    await expect(bridge.download(request())).rejects.toThrow(
      /不支持原生模型下载/,
    );
    await expect(bridge.deleteModel('x.gguf')).rejects.toThrow(
      /不支持原生模型下载/,
    );
    await expect(bridge.prepareModelsDir()).rejects.toThrow(
      /不支持原生模型下载/,
    );
    // Reads are safe no-ops so App startup never fails on a device without the module.
    await expect(bridge.listModels()).resolves.toEqual([]);
    await expect(bridge.cancel('missing')).resolves.toBe(false);

    const listener = jest.fn();
    const sub = bridge.addListener('MnemoDownloadProgress', listener);
    expect(() => sub.remove()).not.toThrow();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('fallbackModelsDir', () => {
  const device = {
    totalRamBytes: 8 * 1024 ** 3,
    gpuAccel: true,
    availRamBytes: 4 * 1024 ** 3,
    rssBytes: 0,
    modelsDir: MODELS_DIR,
    snapshotsDir: `${MODELS_DIR}/kv_snapshots`,
  };

  it('returns the snapshot models dir on Android when it is present', () => {
    const env = loadBridge(undefined);
    expect(env.fallbackModelsDir(device, 'android')).toBe(MODELS_DIR);
  });

  it('falls back to the documented app-private dir on Android, never an empty path', () => {
    const env = loadBridge(undefined);

    expect(env.fallbackModelsDir(null, 'android')).toBe(
      env.DEFAULT_ANDROID_MODELS_DIR,
    );
    expect(env.fallbackModelsDir({ ...device, modelsDir: '' }, 'android')).toBe(
      env.DEFAULT_ANDROID_MODELS_DIR,
    );
    expect(
      env.fallbackModelsDir({ ...device, modelsDir: '   ' }, 'android'),
    ).toBe(env.DEFAULT_ANDROID_MODELS_DIR);
    expect(env.DEFAULT_ANDROID_MODELS_DIR).toBe(
      '/data/user/0/com.mnemopocket/files/models',
    );
  });

  it('defaults to the runtime Platform.OS when no platform is passed', () => {
    const env = loadBridge(undefined);
    // The RN Jest preset runs as iOS; a non-Android platform must not invent an
    // Android path.
    expect(env.fallbackModelsDir(device)).toBeNull();
    expect(env.fallbackModelsDir(null)).toBeNull();
  });

  it('returns null on non-Android platforms even when a snapshot is supplied', () => {
    const env = loadBridge(undefined);

    expect(env.fallbackModelsDir(device, 'ios')).toBeNull();
    expect(env.fallbackModelsDir(null, 'ios')).toBeNull();
  });

  it('never returns an empty string on any platform', () => {
    const env = loadBridge(undefined);
    for (const platform of ['android', 'ios'] as const) {
      for (const snapshot of [null, device, { ...device, modelsDir: '' }]) {
        expect(env.fallbackModelsDir(snapshot, platform)).not.toBe('');
      }
    }
  });
});
