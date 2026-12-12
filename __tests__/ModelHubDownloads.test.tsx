/**
 * Regression contract for the on-demand download UI (spec §7).
 *
 * At base 5bc6eb5 the hub is display-only. The full download feature replaces
 * it with a manual download list. These tests are written against that merged
 * shape and mock the app context, so they can be added now and run unchanged
 * once the core/engine/UI branches land. No production module is mocked here.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { TouchableOpacity } from 'react-native';
import { ModelHubScreen } from '../src/ui/screens/ModelHubScreen';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { ResourceMutex } from '../src/core/runtime/resourceMutex';

// RN renderer startup in a fresh worktree can exceed Jest's 5s default.
jest.setTimeout(15000);

const mockUseApp = jest.fn();
jest.mock('../src/ui/context/AppContext', () => ({
  useApp: (...args: unknown[]) => mockUseApp(...args),
}));

const mockedUseApp = mockUseApp as jest.MockedFunction<typeof useApp>;

const noop = () => undefined;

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
    engine: {
      loaded: false,
      load: async () => undefined,
      unload: async () => undefined,
      tokenize: async () => [],
      complete: async () => ({
        text: '',
        promptTokens: 0,
        predictedTokens: 0,
        prefillTps: 0,
        decodeTps: 0,
      }),
      stop: async () => undefined,
      saveSession: async () => 0,
      loadSession: async () => ({ tokensLoaded: 0 }),
    },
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

type JsonNode = ReactTestRenderer.ReactTestRendererJSON;
type TestNode = ReactTestRenderer.ReactTestInstance;

function rootJson(tree: ReactTestRenderer.ReactTestRenderer): JsonNode {
  const json = tree.toJSON();
  if (!json || Array.isArray(json)) throw new Error('Expected a single root JSON node');
  return json;
}

function findByType(root: JsonNode, typeName: string, found: JsonNode[] = []): JsonNode[] {
  if (root.type === typeName) found.push(root);
  (root.children ?? []).forEach(child => {
    if (child && typeof child !== 'string') findByType(child, typeName, found);
  });
  return found;
}

function findTexts(root: JsonNode): string[] {
  return findByType(root, 'Text').map(node =>
    (node.children ?? []).filter((child): child is string => typeof child === 'string').join(''),
  );
}

function findTouchables(tree: ReactTestRenderer.ReactTestRenderer): TestNode[] {
  return tree.root.findAll(
    node => {
      const type = node.type as any;
      return type === TouchableOpacity || type?.displayName === 'TouchableOpacity';
    },
    { deep: true },
  );
}

function labelsOn(instance: TestNode): string {
  const render = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(render).join(' ');
    const node = value as TestNode;
    if (node && typeof node === 'object' && 'children' in node && 'type' in node) {
      const type = node.type as any;
      const name = typeof type === 'string' ? type : type?.displayName ?? '';
      return [name, ...(node.children ?? []).map(render)].join(' ');
    }
    return '';
  };
  return render(instance.children);
}

async function renderHub(value: AppRuntime) {
  mockedUseApp.mockReturnValue(value);
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<ModelHubScreen />);
  });
  return tree;
}

describe('ModelHubScreen on-demand download contract', () => {
  beforeEach(() => mockedUseApp.mockReset());

  it('shows the existing tier and HF model manifest without native downloads', async () => {
    const tree = await renderHub(runtime());
    const texts = findTexts(rootJson(tree));
    expect(texts.some(t => t.includes('按需下载'))).toBe(true);
    expect(texts.join('\n')).toContain('Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf');
    expect(texts.join('\n')).toContain('huggingface.co');
    expect(texts).toContain('一键测速');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('renders manual download controls when the coordinator is available', async () => {
    const start = jest.fn().mockResolvedValue(undefined);
    const value = runtime({
      ...({
        downloads: {
          start,
          cancel: jest.fn().mockResolvedValue(undefined),
          delete: jest.fn().mockResolvedValue(undefined),
          subscribe: () => () => undefined,
          isInstalled: () => false,
          installed: [],
        },
        downloadStates: {},
      } as unknown as Partial<AppRuntime>),
    });
    const tree = await renderHub(value);
    const texts = findTexts(rootJson(tree));
    expect(texts.some(t => t.includes('按需下载'))).toBe(true);
    const buttons = findTouchables(tree);
    const downloadButton = buttons.find(b => labelsOn(b).includes('下载'));
    expect(downloadButton).toBeDefined();
    await ReactTestRenderer.act(async () => {
      downloadButton!.props.onPress();
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toMatchObject({ file: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf' });
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('displays download and error states supplied by the coordinator', async () => {
    const value = runtime({
      ...({
        downloads: {
          start: jest.fn(),
          cancel: jest.fn(),
          delete: jest.fn(),
          subscribe: () => () => undefined,
          isInstalled: () => false,
          installed: [],
        },
        downloadStates: {
          'qwen3.5-0.8b-q8_0': {
            modelId: 'qwen3.5-0.8b-q8_0',
            fileName: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
            status: 'downloading',
            receivedBytes: 40 * 1024 ** 2,
            totalBytes: 100 * 1024 ** 2,
          },
          'qwen3.5-2b-q8_0': {
            modelId: 'qwen3.5-2b-q8_0',
            fileName: 'Qwen3.5-2B-Unredacted-MAX.Q8_0.gguf',
            status: 'error',
            receivedBytes: 0,
            totalBytes: 100 * 1024 ** 2,
            error: 'HTTP 500',
          },
        },
      } as unknown as Partial<AppRuntime>),
    });
    const tree = await renderHub(value);
    const texts = findTexts(rootJson(tree)).join('\n');
    expect(texts).toContain('下载中 40%');
    expect(texts).toContain('HTTP 500');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('offers cancel while busy and remove for an installed model', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const remove = jest.fn().mockResolvedValue(undefined);
    const value = runtime({
      ...({
        downloads: {
          start: jest.fn(),
          cancel,
          delete: remove,
          subscribe: () => () => undefined,
          isInstalled: (file: string) => file === 'Qwen3.5-2B-Unredacted-MAX.Q8_0.gguf',
          installed: [{ fileName: 'Qwen3.5-2B-Unredacted-MAX.Q8_0.gguf', modelId: 'qwen3.5-2b-q8_0', size: 2012012544, modifiedAt: 0 }],
        },
        downloadStates: {
          'qwen3.5-0.8b-q8_0': {
            modelId: 'qwen3.5-0.8b-q8_0',
            fileName: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
            status: 'downloading',
            receivedBytes: 1,
            totalBytes: 2,
          },
        },
      } as unknown as Partial<AppRuntime>),
    });
    const tree = await renderHub(value);
    const buttons = findTouchables(tree);
    const cancelButton = buttons.find(b => labelsOn(b).includes('取消'));
    const removeButton = buttons.find(b => labelsOn(b).includes('删除'));
    expect(cancelButton).toBeDefined();
    expect(removeButton).toBeDefined();
    await ReactTestRenderer.act(async () => cancelButton!.props.onPress());
    await ReactTestRenderer.act(async () => removeButton!.props.onPress());
    expect(cancel).toHaveBeenCalledWith('qwen3.5-0.8b-q8_0');
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ file: 'Qwen3.5-2B-Unredacted-MAX.Q8_0.gguf' }));
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('does not repeat downloads when the same model is already busy', async () => {
    const start = jest.fn().mockResolvedValue(undefined);
    const value = runtime({
      ...({
        downloads: {
          start,
          cancel: jest.fn(),
          delete: jest.fn(),
          subscribe: () => () => undefined,
          isInstalled: () => false,
          installed: [],
        },
        downloadStates: {
          'qwen3.5-0.8b-q8_0': {
            modelId: 'qwen3.5-0.8b-q8_0',
            fileName: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
            status: 'downloading',
            receivedBytes: 1,
            totalBytes: 2,
          },
        },
      } as unknown as Partial<AppRuntime>),
    });
    const tree = await renderHub(value);
    const busy = findTouchables(tree).find(b => labelsOn(b).includes('下载中…'));
    expect(busy?.props.disabled).toBe(true);
    expect(start).not.toHaveBeenCalled();
    await ReactTestRenderer.act(async () => tree.unmount());
  });
});
