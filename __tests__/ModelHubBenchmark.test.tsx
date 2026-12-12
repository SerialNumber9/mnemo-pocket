/**
 * Benchmark must take the shared engine under the foreground mutex: otherwise a
 * one-click speed test can be stopped mid-run by a background dream, or can
 * itself interrupt an in-flight chat. These tests drive the real ResourceMutex
 * and the real runBenchmark against a mock engine.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import { ModelHubScreen } from '../src/ui/screens/ModelHubScreen';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { ResourceMutex } from '../src/core/runtime/resourceMutex';

jest.setTimeout(15000);

const mockUseApp = jest.fn();
jest.mock('../src/ui/context/AppContext', () => ({
  useApp: (...args: unknown[]) => mockUseApp(...args),
}));

const mockedUseApp = mockUseApp as jest.MockedFunction<typeof useApp>;

const noop = () => undefined;

function engineWith(complete: AppRuntime['engine']['complete']): AppRuntime['engine'] {
  return {
    loaded: false,
    load: async () => undefined,
    unload: async () => undefined,
    tokenize: async () => [],
    complete,
    stop: async () => undefined,
    saveSession: async () => 0,
    loadSession: async () => ({ tokensLoaded: 0 }),
  };
}

function runtime(overrides: Partial<AppRuntime> = {}): AppRuntime {
  return {
    ready: true,
    usingMockEngine: true,
    persona: null,
    activePersonaId: 'default_aki',
    personas: [],
    messages: [],
    validFacts: [],
    device: {
      totalRamBytes: 12 * 1024 ** 3,
      availRamBytes: 6 * 1024 ** 3,
      rssBytes: 0.25 * 1024 ** 3,
      gpuAccel: true,
      modelsDir: '/data/user/0/com.mnemopocket/files/models',
      snapshotsDir: '/data/user/0/com.mnemopocket/files/kv_snapshots',
    },
    tier: {
      tier: 1,
      foreground: {
        id: 'qwen3.5-0.8b-q8_0',
        remotePath: 'Qwen3.5-0.8B-Unredacted-MAX-GGUF/Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
        file: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
        approxBytes: 811843584,
      },
      background: {
        id: 'qwen3.5-0.8b-q8_0',
        remotePath: 'Qwen3.5-0.8B-Unredacted-MAX-GGUF/Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
        file: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
        approxBytes: 811843584,
      },
      sharedModel: true,
      nCtx: 3072,
      cacheType: 'q8_0',
    },
    recommendedTier: 1,
    memoryHealthy: true,
    orchestrator: null,
    facts: null,
    engine: engineWith(async () => ({
      text: '',
      promptTokens: 0,
      predictedTokens: 0,
      prefillTps: 0,
      decodeTps: 0,
    })),
    setTierOverride: noop,
    refreshState: async () => undefined,
    runDreamNow: async () => null,
    switchPersona: async () => ({ ok: false as const, reason: 'not_ready' as const }),
    downloads: null,
    downloadStates: {},
    mutex: new ResourceMutex(),
    ...overrides,
  };
}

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

function texts(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return tree.root.findAllByType(Text).map(textOf);
}

function benchmarkButton(tree: ReactTestRenderer.ReactTestRenderer): TestNode | undefined {
  return tree.root.findAll(
    n => {
      const type = n.type as any;
      return type === TouchableOpacity || type?.displayName === 'TouchableOpacity';
    },
    { deep: true },
  ).find(n => textOf(n).includes('测速'));
}

async function renderHub(value: AppRuntime) {
  mockedUseApp.mockReturnValue(value);
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<ModelHubScreen />);
  });
  return tree;
}

describe('ModelHubScreen benchmark under the resource mutex', () => {
  beforeEach(() => mockedUseApp.mockReset());

  it('takes the mutex, runs the benchmark, and releases it', async () => {
    const complete = jest.fn().mockResolvedValue({
      text: 'hi',
      promptTokens: 10,
      predictedTokens: 20,
      prefillTps: 123.4,
      decodeTps: 45.6,
    });
    const mutex = new ResourceMutex();
    const tree = await renderHub(runtime({ engine: engineWith(complete), mutex }));

    const button = benchmarkButton(tree);
    expect(button).toBeDefined();
    await ReactTestRenderer.act(async () => {
      await button!.props.onPress();
    });

    expect(complete).toHaveBeenCalledTimes(1);
    expect(mutex.current).toBe('none');
    expect(texts(tree).join('\n')).toContain('123.4');
    expect(texts(tree).join('\n')).toContain('45.6');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('skips the engine and tells the user when background work holds the mutex', async () => {
    const complete = jest.fn();
    const mutex = new ResourceMutex();
    expect(mutex.acquireBackgroundForced()).toBe(true);
    const tree = await renderHub(runtime({ engine: engineWith(complete), mutex }));

    const button = benchmarkButton(tree);
    await ReactTestRenderer.act(async () => {
      await button!.props.onPress();
    });

    expect(complete).not.toHaveBeenCalled();
    expect(texts(tree).join('\n')).toContain('正在使用模型，稍后再试');
    // The dream's claim is untouched: we never stole it.
    expect(mutex.current).toBe('background');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('releases the mutex and surfaces the error when the benchmark throws', async () => {
    const complete = jest.fn().mockRejectedValue(new Error('n_ctx overflow'));
    const mutex = new ResourceMutex();
    const tree = await renderHub(runtime({ engine: engineWith(complete), mutex }));

    const button = benchmarkButton(tree);
    await ReactTestRenderer.act(async () => {
      await button!.props.onPress();
    });

    expect(complete).toHaveBeenCalledTimes(1);
    expect(mutex.current).toBe('none');
    expect(texts(tree).join('\n')).toContain('测速失败：n_ctx overflow');
    await ReactTestRenderer.act(async () => tree.unmount());
  });
});
