/**
 * Memory Inspector: the "待确认" (uncertain facts) section.
 *
 * Low-confidence contradictions are listed with entity.attribute, value and
 * confidence; the user can 采纳 (confirm → becomes valid) or 丢弃 (discard →
 * kept as deprecated). Both actions refresh the local list.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, TouchableOpacity } from 'react-native';
import { MemoryInspectorScreen } from '../src/ui/screens/MemoryInspectorScreen';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';
import type { FactNode } from '../src/core/memory/factStore';
import { ResourceMutex } from '../src/core/runtime/resourceMutex';
import { TIERS } from '../src/core/device/tiers';
import { ResourceMutex } from '../src/core/runtime/resourceMutex';

jest.setTimeout(15000);

jest.mock('../src/core/memory/episodicStore', () => ({
  EpisodicStore: jest.fn().mockImplementation(() => ({
    list: jest.fn().mockResolvedValue([]),
    remove: jest.fn(),
  })),
}));
jest.mock('@op-engineering/op-sqlite', () => ({
  open: jest.fn(() => {
    throw new Error('native op-sqlite unavailable in Jest');
  }),
}));

const mockUseApp = jest.fn();
jest.mock('../src/ui/context/AppContext', () => ({
  useApp: (...args: unknown[]) => mockUseApp(...args),
}));

const mockedUseApp = mockUseApp as jest.MockedFunction<typeof useApp>;
const noop = () => undefined;

function fact(overrides: Partial<FactNode> = {}): FactNode {
  return {
    id: 'u1',
    personaId: 'p1',
    entity: 'user',
    attribute: 'city',
    value: '北京',
    causalContext: '用户提到北京出差',
    confidence: 0.5,
    status: 'uncertain',
    supersededBy: null,
    locked: false,
    accessCount: 1,
    createdAt: 0,
    lastAccessedAt: 0,
    ...overrides,
  };
}

function runtime(overrides: Partial<AppRuntime> = {}): AppRuntime {
  return {
    ready: true,
    usingMockEngine: true,
    persona: null,
    messages: [],
    validFacts: [],
    device: null,
    tier: TIERS[1],
    recommendedTier: 1,
    memoryHealthy: true,
    orchestrator: null,
    facts: null,
    engine: {
      loaded: false,
      load: async () => undefined,
      unload: async () => undefined,
      tokenize: async () => [],
      complete: async () => ({ text: '', promptTokens: 0, predictedTokens: 0, prefillTps: 0, decodeTps: 0 }),
      stop: async () => undefined,
      saveSession: async () => 0,
      loadSession: async () => ({ tokensLoaded: 0 }),
    },
    setTierOverride: noop,
    refreshState: async () => undefined,
    runDreamNow: async () => null,
    downloads: null,
    // benchmark-mutex added the runtime-wide mutex; this screen test does not
    // exercise it but the runtime type requires a value.
    mutex: {
      acquireForeground: () => true,
      releaseForeground: () => undefined,
      requestForeground: () => undefined,
    } as unknown as ResourceMutex,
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

function findTexts(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return findByType(rootJson(tree), 'Text').map(node =>
    (node.children ?? []).filter((child): child is string => typeof child === 'string').join(''),
  );
}

function labelsOn(instance: TestNode): string {
  const render = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(render).join(' ');
    const node = value as TestNode;
    if (node && typeof node === 'object' && 'children' in node && 'type' in node) {
      return [String(node.type), ...(node.children ?? []).map(render)].join(' ');
    }
    return '';
  };
  return render(instance.children);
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

function press(tree: ReactTestRenderer.ReactTestRenderer, label: string): TestNode {
  const button = findTouchables(tree).find(b => labelsOn(b).includes(label));
  if (!button) throw new Error(`No touchable labelled ${label}`);
  return button;
}

async function renderScreen(value: AppRuntime) {
  mockedUseApp.mockReturnValue(value);
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<MemoryInspectorScreen />);
  });
  return tree;
}

function factsMock(overrides: Record<string, jest.Mock> = {}) {
  return {
    database: {},
    listUncertain: jest.fn().mockResolvedValue([]),
    confirmUncertain: jest.fn().mockResolvedValue(fact({ status: 'valid' })),
    discardUncertain: jest.fn().mockResolvedValue(undefined),
    listLocked: jest.fn().mockResolvedValue([]),
    unlock: jest.fn(),
    remove: jest.fn(),
    history: jest.fn().mockResolvedValue([]),
    userEdit: jest.fn(),
    ...overrides,
  } as unknown as AppRuntime['facts'];
}

describe('MemoryInspectorScreen uncertain facts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseApp.mockReset();
  });

  it('lists uncertain facts with entity.attribute, value and confidence', async () => {
    const facts = factsMock({
      listUncertain: jest.fn().mockResolvedValue([fact(), fact({ id: 'u2', attribute: 'job', value: '记者', confidence: 0.6 })]),
    });
    const tree = await renderScreen(runtime({ facts }));

    await ReactTestRenderer.act(async () => {
      press(tree, '待确认').props.onPress();
    });

    const texts = findTexts(tree);
    expect(texts).toContain('user.city');
    expect(texts).toContain('北京');
    expect(texts).toContain('user.job');
    expect(texts).toContain('记者');
    expect(texts.some(t => t.includes('置信度 50%'))).toBe(true);
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('confirms an uncertain fact and removes it from the list', async () => {
    const confirmUncertain = jest.fn().mockResolvedValue(fact({ status: 'valid' }));
    const listUncertain = jest.fn().mockResolvedValueOnce([fact()]).mockResolvedValue([]);
    const facts = factsMock({ confirmUncertain, listUncertain });
    const tree = await renderScreen(runtime({ facts }));

    await ReactTestRenderer.act(async () => {
      press(tree, '待确认').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      press(tree, '采纳').props.onPress();
    });

    expect(confirmUncertain).toHaveBeenCalledWith('u1');
    expect(findTexts(tree)).not.toContain('user.city');
    expect(findTexts(tree)).toContain('暂无待确认的事实。低置信度的冲突提议会出现在这里。');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('discards an uncertain fact and removes it from the list', async () => {
    const discardUncertain = jest.fn().mockResolvedValue(undefined);
    const listUncertain = jest.fn().mockResolvedValueOnce([fact()]).mockResolvedValue([]);
    const facts = factsMock({ discardUncertain, listUncertain });
    const tree = await renderScreen(runtime({ facts }));

    await ReactTestRenderer.act(async () => {
      press(tree, '待确认').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      press(tree, '丢弃').props.onPress();
    });

    expect(discardUncertain).toHaveBeenCalledWith('u1');
    expect(findTexts(tree)).not.toContain('user.city');
    expect(findTexts(tree)).toContain('暂无待确认的事实。低置信度的冲突提议会出现在这里。');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('surfaces a locked-conflict failure instead of silently removing the card', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const confirmUncertain = jest.fn().mockRejectedValue(new Error('cannot confirm fact u1: current value f1 is locked'));
    const listUncertain = jest.fn().mockResolvedValue([fact()]);
    const facts = factsMock({ confirmUncertain, listUncertain });
    const tree = await renderScreen(runtime({ facts }));

    await ReactTestRenderer.act(async () => {
      press(tree, '待确认').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      press(tree, '采纳').props.onPress();
    });

    expect(alertSpy).toHaveBeenCalledWith('无法采纳', 'cannot confirm fact u1: current value f1 is locked');
    expect(findTexts(tree)).toContain('user.city');
    alertSpy.mockRestore();
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows a placeholder when nothing is uncertain', async () => {
    const tree = await renderScreen(runtime({ facts: factsMock() }));
    await ReactTestRenderer.act(async () => {
      press(tree, '待确认').props.onPress();
    });
    expect(findTexts(tree)).toContain('暂无待确认的事实。低置信度的冲突提议会出现在这里。');
    await ReactTestRenderer.act(async () => tree.unmount());
  });
});
