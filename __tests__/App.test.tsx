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
import { Text, TouchableOpacity } from 'react-native';
import App from '../App';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

// Native SafeAreaProvider withholds children until insets are measured, which
// never happens in Jest. Render through so the tab tree is observable.
jest.mock('react-native-safe-area-context', () => {
  const ReactActual = require('react');
  const { View } = require('react-native');
  return {
    SafeAreaProvider: ({ children }: { children: React.ReactNode }) =>
      ReactActual.createElement(View, null, children),
    SafeAreaView: ({ children, ...props }: { children: React.ReactNode }) =>
      ReactActual.createElement(View, props, children),
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
  };
});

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
  // Matches the startup snapshot so the foreground RSS sampler reports no change.
  getAndroidRssReading: jest.fn(async () => ({ bytes: 0.25 * 1024 ** 3, source: 'none' })),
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

type TestNode = ReactTestRenderer.ReactTestInstance;

function textOf(instance: TestNode): string {
  const render = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(render).join('');
    const node = value as TestNode;
    if (node && typeof node === 'object' && 'children' in node && 'type' in node) {
      return (node.children ?? []).map(render).join('');
    }
    return '';
  };
  return render(instance.children);
}

function allTexts(tree: ReactTestRenderer.ReactTestRenderer): string {
  return tree.root.findAllByType(Text).map(textOf).join('\n');
}

/** Screen names are stubbed to null, so screens are tracked by tab press. */
function pressTab(tree: ReactTestRenderer.ReactTestRenderer, label: string) {
  const tab = tree.root
    .findAll(n => {
      const type = n.type as any;
      return type === TouchableOpacity || type?.displayName === 'TouchableOpacity';
    })
    .find(node => textOf(node) === label);
  if (!tab) throw new Error(`tab not found: ${label}`);
  return tab;
}

test(
  'demo-mode banner sits on the chat tab only and clears once dismissed',
  async () => {
    let tree!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });

    // Fresh app: mock engine is bound, so the onboarding banner is on the chat tab.
    // The mocked 12 GiB device profiles to Tier-3 after the 0.5 GiB tolerance.
    expect(allTexts(tree)).toContain('演示模式：尚未加载本地模型');
    expect(allTexts(tree)).toContain('Tier-3');

    // Leaving the chat tab hides it; returning shows it again.
    await ReactTestRenderer.act(async () => {
      pressTab(tree, '模型').props.onPress();
    });
    expect(allTexts(tree)).not.toContain('演示模式：尚未加载本地模型');

    await ReactTestRenderer.act(async () => {
      pressTab(tree, '对话').props.onPress();
    });
    expect(allTexts(tree)).toContain('演示模式：尚未加载本地模型');

    // Dismissing is session-wide: it stays hidden after another tab round-trip.
    const dismiss = tree.root.findAll(
      n => n.props?.accessibilityLabel === '关闭演示模式提示',
    )[0];
    await ReactTestRenderer.act(async () => {
      dismiss.props.onPress();
    });
    expect(allTexts(tree)).not.toContain('演示模式：尚未加载本地模型');

    await ReactTestRenderer.act(async () => {
      pressTab(tree, '模型').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      pressTab(tree, '对话').props.onPress();
    });
    expect(allTexts(tree)).not.toContain('演示模式：尚未加载本地模型');

    await ReactTestRenderer.act(async () => {
      tree.unmount();
    });
  },
  15000,
);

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
