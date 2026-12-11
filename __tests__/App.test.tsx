/**
 * @format
 *
 * App startup render regression for the on-demand model feature.
 *
 * Keep every native/asynchronous startup dependency mocked and deterministic:
 * device info, download bridge, LLM engine, and SQLite. A real native module or
 * a pending download during this test can make the render exceed Jest's default
 * 5s timeout even though app startup itself is healthy.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

jest.mock('../src/platform/androidDevice', () => ({
  getAndroidDeviceInfo: jest.fn(async () => ({
    totalRamBytes: 12 * 1024 ** 3,
    availRamBytes: 6 * 1024 ** 3,
    rssBytes: 0.25 * 1024 ** 3,
    gpuAccel: true,
    modelsDir: MODELS_DIR,
    snapshotsDir: `${MODELS_DIR}/kv_snapshots`,
  })),
  getAndroidPowerState: jest.fn(async () => ({ charging: true, batteryLevel: 1 })),
  subscribeTrimMemory: jest.fn(() => jest.fn()),
}));

jest.mock('../src/platform/modelDownloadBridge', () => ({
  nativeDownloadBridge: {
    prepareModelsDir: jest.fn(async () => MODELS_DIR),
    listModels: jest.fn(async () => []),
    download: jest.fn(async () => {
      throw new Error('download must not start during App render');
    }),
    cancel: jest.fn(async () => false),
    deleteModel: jest.fn(async () => false),
    addListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

jest.mock('../src/platform/llamaEngine', () => ({
  LlamaEngine: jest.fn().mockImplementation(() => ({
    loaded: false,
    load: jest.fn(async () => undefined),
    unload: jest.fn(async () => undefined),
    complete: jest.fn(async () => ({
      text: '',
      promptTokens: 0,
      predictedTokens: 0,
      prefillTps: 0,
      decodeTps: 0,
    })),
    stop: jest.fn(async () => undefined),
    tokenize: jest.fn(async () => []),
    saveSession: jest.fn(async () => 0),
    loadSession: jest.fn(async () => ({ tokensLoaded: 0 })),
    embed: jest.fn(async () => new Float32Array()),
  })),
}));

jest.mock('../src/ui/screens/MemoryInspectorScreen', () => ({ MemoryInspectorScreen: () => null }));
jest.mock('../src/ui/screens/ChatScreen', () => ({ ChatScreen: () => null }));
jest.mock('../src/ui/screens/ModelHubScreen', () => ({ ModelHubScreen: () => null }));

jest.mock('@op-engineering/op-sqlite', () => ({
  open: jest.fn(() => {
    throw new Error('native op-sqlite unavailable in Jest');
  }),
}));

const { getAndroidDeviceInfo } = jest.requireMock('../src/platform/androidDevice') as {
  getAndroidDeviceInfo: jest.Mock;
};
const { nativeDownloadBridge } = jest.requireMock('../src/platform/modelDownloadBridge') as {
  nativeDownloadBridge: { listModels: jest.Mock; addListener: jest.Mock };
};

beforeEach(() => {
  jest.clearAllMocks();
});

test(
  'renders correctly without looping or waiting on native model initialization',
  async () => {
    let tree!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });

    expect(tree.toJSON()).toBeTruthy();
    // Let the first startup effect settle before asserting finite initialization.
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });
    expect(getAndroidDeviceInfo.mock.calls.length).toBeLessThanOrEqual(1);
    expect(nativeDownloadBridge.listModels.mock.calls.length).toBeLessThanOrEqual(1);
    expect(nativeDownloadBridge.addListener.mock.calls.length).toBeLessThanOrEqual(1);
    if (getAndroidDeviceInfo.mock.calls.length > 0) {
      expect(nativeDownloadBridge.listModels).toHaveBeenCalledTimes(1);
      expect(nativeDownloadBridge.addListener).toHaveBeenCalledTimes(1);
    }

    await ReactTestRenderer.act(async () => {
      tree.unmount();
    });
  },
  15000,
);
