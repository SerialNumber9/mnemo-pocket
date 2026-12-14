/**
 * Memory Inspector: episodic capsules and locked facts.
 *
 * The screen reaches episodic storage through the shared DB held by FactStore
 * (`facts.database`), so the app project mocks only `useApp` and the
 * EpisodicStore class. No AppProvider / native modules are involved.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, TouchableOpacity } from 'react-native';
import { MemoryInspectorScreen, formatOccurredAt } from '../src/ui/screens/MemoryInspectorScreen';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { ResourceMutex } from '../src/core/runtime/resourceMutex';
import type { EpisodicMemory } from '../src/core/memory/episodicStore';
import type { FactNode } from '../src/core/memory/factStore';
import { TIERS } from '../src/core/device/tiers';

jest.setTimeout(15000);

const mockList = jest.fn();
const mockRemove = jest.fn();
jest.mock('../src/core/memory/episodicStore', () => ({
  EpisodicStore: jest.fn().mockImplementation(() => ({ list: mockList, remove: mockRemove })),
}));
// The screen also reaches the shared DB through getMemoryDb(); op-sqlite is a
// native module with ESM output, so it must be mocked for the app project.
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
    id: 'f1',
    personaId: 'p1',
    entity: 'user',
    attribute: 'job',
    value: '产品经理',
    causalContext: null,
    confidence: 1,
    status: 'valid',
    supersededBy: null,
    locked: true,
    accessCount: 1,
    createdAt: 0,
    lastAccessedAt: 0,
    ...overrides,
  };
}

function memory(overrides: Partial<EpisodicMemory> = {}): EpisodicMemory {
  return {
    id: 'e1',
    capsule: '深夜加班胃痛，决定暂时戒掉咖啡。',
    rawSnippet: null,
    importance: 0.8,
    halfLifeDays: 60,
    accessCount: 2,
    occurredAt: new Date(2026, 0, 2, 9, 5).getTime(),
    ...overrides,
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
    device: null,
    tier: TIERS[1],
    recommendedTier: 1,
    memoryHealthy: true,
    orchestrator: null,
    facts: {
      database: {},
      listUncertain: jest.fn().mockResolvedValue([]),
      listLocked: jest.fn().mockResolvedValue([]),
      unlock: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn().mockResolvedValue(undefined),
      history: jest.fn().mockResolvedValue([]),
      userEdit: jest.fn(),
    } as unknown as AppRuntime['facts'],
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

/** Alert.alert is a native call: capture its buttons and press the destructive one. */
function alertButtons(spy: jest.SpyInstance) {
  const call = spy.mock.calls[spy.mock.calls.length - 1];
  return call[2] as { text?: string; style?: string; onPress?: () => void }[];
}

describe('MemoryInspectorScreen episodic capsules', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseApp.mockReset();
  });

  it('lists capsules newest first with date, importance and access count', async () => {
    const rows = [memory(), memory({ id: 'e2', capsule: '周末去看了猫咪展览。', importance: 0.3, accessCount: 0 })];
    mockList.mockResolvedValue(rows);
    const value = runtime();
    const tree = await renderScreen(value);

    await ReactTestRenderer.act(async () => {
      press(tree, '情景胶囊').props.onPress();
    });

    const texts = findTexts(tree);
    expect(texts).toContain('深夜加班胃痛，决定暂时戒掉咖啡。');
    expect(texts).toContain('周末去看了猫咪展览。');
    expect(texts).toContain(`${formatOccurredAt(rows[0].occurredAt)} · 重要度 80% · 召回 2 次`);
    expect(formatOccurredAt(new Date(2026, 0, 2, 9, 5).getTime())).toBe('2026-01-02 09:05');
    expect(mockList).toHaveBeenCalled();

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('deletes after confirmation and reloads the list', async () => {
    const first = [memory(), memory({ id: 'e2', capsule: '第二条记忆。' })];
    const second = [memory({ id: 'e2', capsule: '第二条记忆。' })];
    mockList.mockResolvedValueOnce(first).mockResolvedValue(second);
    mockRemove.mockResolvedValue(undefined);
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);

    const tree = await renderScreen(runtime());
    await ReactTestRenderer.act(async () => {
      press(tree, '情景胶囊').props.onPress();
    });

    // The first card's 删除 button (locked tab is not rendered, so only one match per card).
    const deleteButtons = findTouchables(tree).filter(b => labelsOn(b).includes('删除'));
    await ReactTestRenderer.act(async () => {
      deleteButtons[0].props.onPress();
    });
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][0]).toBe('删除情景胶囊');

    const destructive = alertButtons(alertSpy).find(b => b.style === 'destructive');
    await ReactTestRenderer.act(async () => {
      await destructive!.onPress!();
    });

    expect(mockRemove).toHaveBeenCalledWith('e1');
    const texts = findTexts(tree);
    expect(texts).not.toContain('深夜加班胃痛，决定暂时戒掉咖啡。');
    expect(texts).toContain('第二条记忆。');

    alertSpy.mockRestore();
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows a placeholder when there are no capsules', async () => {
    mockList.mockResolvedValue([]);
    const tree = await renderScreen(runtime());
    await ReactTestRenderer.act(async () => {
      press(tree, '情景胶囊').props.onPress();
    });
    expect(findTexts(tree)).toContain('暂无情景胶囊，聊天后点击「整理记忆」即可生成。');
    await ReactTestRenderer.act(async () => tree.unmount());
  });
});

describe('MemoryInspectorScreen locked facts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseApp.mockReset();
    mockList.mockResolvedValue([]);
  });

  it('lists locked facts with entity.attribute and value', async () => {
    const facts = {
      database: {},
      listLocked: jest.fn().mockResolvedValue([fact(), fact({ id: 'f2', entity: 'user', attribute: 'name', value: '小周' })]),
      unlock: jest.fn(),
      remove: jest.fn(),
      history: jest.fn(),
      userEdit: jest.fn(),
    } as unknown as AppRuntime['facts'];
    const tree = await renderScreen(runtime({ facts }));

    await ReactTestRenderer.act(async () => {
      press(tree, '已锁定').props.onPress();
    });

    const texts = findTexts(tree);
    expect(texts).toContain('user.job');
    expect(texts).toContain('产品经理');
    expect(texts).toContain('user.name');
    expect(texts).toContain('小周');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('unlocks a fact and removes it from the list', async () => {
    const unlock = jest.fn().mockResolvedValue(undefined);
    const listLocked = jest.fn().mockResolvedValueOnce([fact()]).mockResolvedValue([]);
    const facts = {
      database: {},
      listLocked,
      unlock,
      remove: jest.fn(),
      history: jest.fn(),
      userEdit: jest.fn(),
    } as unknown as AppRuntime['facts'];
    const tree = await renderScreen(runtime({ facts }));

    await ReactTestRenderer.act(async () => {
      press(tree, '已锁定').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      press(tree, '解锁').props.onPress();
    });

    expect(unlock).toHaveBeenCalledWith('f1');
    expect(findTexts(tree)).not.toContain('user.job');
    expect(findTexts(tree)).toContain('暂无锁定的事实。手动编辑一条事实后会自动锁定。');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows a placeholder when nothing is locked', async () => {
    const tree = await renderScreen(runtime());
    await ReactTestRenderer.act(async () => {
      press(tree, '已锁定').props.onPress();
    });
    expect(findTexts(tree)).toContain('暂无锁定的事实。手动编辑一条事实后会自动锁定。');
    await ReactTestRenderer.act(async () => tree.unmount());
  });
});
