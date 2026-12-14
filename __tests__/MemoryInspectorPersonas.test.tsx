/**
 * Memory Inspector "人设" sub-page and active-persona wiring (branch
 * shou/persona-consistency).
 *
 * The screen must list every persona, mark the active one, call switchPersona
 * for the others, surface the backend's refusal reason as Chinese copy, and use
 * `activePersonaId` (never a constant) for every persona-filtered query.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, TouchableOpacity } from 'react-native';
import { MemoryInspectorScreen, type MemoryArchiveDeps } from '../src/ui/screens/MemoryInspectorScreen';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { ResourceMutex } from '../src/core/runtime/resourceMutex';
import { TIERS } from '../src/core/device/tiers';
import type { Persona } from '../src/core/memory/personaStore';

jest.setTimeout(15000);

const mockList = jest.fn();
jest.mock('../src/core/memory/episodicStore', () => ({
  EpisodicStore: jest.fn().mockImplementation(() => ({ list: mockList, remove: jest.fn() })),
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

const ACTIVE = 'active-one';
const OTHER = 'other-two';

function persona(id: string, name: string): Persona {
  return {
    id,
    name,
    baseSystemPrompt: 'prompt',
    loraPath: null,
    kvSnapshotPath: null,
    intimacy: 1,
    trust: 1,
    moodValence: 0,
    energyLevel: 50,
    unresolvedThought: null,
    updatedAt: 1,
  };
}

function engineStub(): AppRuntime['engine'] {
  return {
    loaded: false,
    load: async () => undefined,
    unload: async () => undefined,
    tokenize: async () => [],
    complete: async () => ({ text: '', promptTokens: 0, predictedTokens: 0, prefillTps: 0, decodeTps: 0 }),
    stop: async () => undefined,
    saveSession: async () => 0,
    loadSession: async () => ({ tokensLoaded: 0 }),
  };
}

function runtime(overrides: Partial<AppRuntime> = {}): AppRuntime {
  return {
    ready: true,
    usingMockEngine: true,
    persona: persona(ACTIVE, 'Active'),
    activePersonaId: ACTIVE,
    personas: [persona(ACTIVE, 'Active'), persona(OTHER, 'Other')],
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
    engine: engineStub(),
    setTierOverride: () => undefined,
    refreshState: async () => undefined,
    runDreamNow: async () => null,
    switchPersona: jest.fn(async () => ({ ok: true as const, persona: persona(OTHER, 'Other') })),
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

function findTexts(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  const out: string[] = [];
  const walk = (node: JsonNode) => {
    if (node.type === 'Text') {
      out.push((node.children ?? []).filter((c): c is string => typeof c === 'string').join(''));
    }
    (node.children ?? []).forEach(c => {
      if (c && typeof c !== 'string') walk(c);
    });
  };
  walk(rootJson(tree));
  return out;
}

function labelsOn(instance: TestNode): string {
  const renderValue = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(renderValue).join(' ');
    if (value && typeof value === 'object' && 'children' in value && 'type' in value) {
      const node = value as TestNode;
      return (node.children ?? []).map(renderValue).join(' ');
    }
    return '';
  };
  return renderValue(instance.children);
}

function touchables(tree: ReactTestRenderer.ReactTestRenderer): TestNode[] {
  return tree.root.findAll(
    node => {
      const type = node.type as any;
      return type === TouchableOpacity || type?.displayName === 'TouchableOpacity';
    },
    { deep: true },
  );
}

function press(tree: ReactTestRenderer.ReactTestRenderer, label: string): TestNode {
  const hit = touchables(tree).find(b => labelsOn(b).includes(label));
  if (!hit) throw new Error(`No touchable labelled ${label}`);
  return hit;
}

/** Exact label match, for labels that are prefixes of another (演变 / 演变时间线). */
function pressExact(tree: ReactTestRenderer.ReactTestRenderer, label: string): TestNode {
  const hit = touchables(tree).find(b => labelsOn(b).trim() === label);
  if (!hit) throw new Error(`No touchable exactly labelled ${label}`);
  return hit;
}

async function renderScreen(value: AppRuntime, deps?: Partial<MemoryArchiveDeps>) {
  mockedUseApp.mockReturnValue(value);
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<MemoryInspectorScreen deps={deps} />);
  });
  return tree;
}

async function openPersonas(tree: ReactTestRenderer.ReactTestRenderer) {
  await ReactTestRenderer.act(async () => {
    press(tree, '人设').props.onPress();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUseApp.mockReset();
  mockList.mockResolvedValue([]);
});

describe('persona switch page', () => {
  it('lists every persona, marks the active one, and switches on tap', async () => {
    const switchPersona = jest.fn(async () => ({ ok: true as const, persona: persona(OTHER, 'Other') }));
    const tree = await renderScreen(runtime({ switchPersona }));
    await openPersonas(tree);

    const texts = findTexts(tree);
    expect(texts).toContain('Active · 当前');
    expect(texts).toContain('Other');
    expect(texts).toContain(ACTIVE);
    expect(texts).toContain(OTHER);
    // The active persona has no switch affordance; the other does.
    expect(touchables(tree).filter(b => labelsOn(b).includes('切换'))).toHaveLength(1);

    await ReactTestRenderer.act(async () => {
      await press(tree, '切换').props.onPress();
    });
    expect(switchPersona).toHaveBeenCalledWith(OTHER);

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows the Chinese reason when the switch is refused', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const switchPersona = jest.fn(async () => ({ ok: false as const, reason: 'generating' as const }));
    const tree = await renderScreen(runtime({ switchPersona }));
    await openPersonas(tree);

    await ReactTestRenderer.act(async () => {
      await press(tree, '切换').props.onPress();
    });

    expect(alertSpy).toHaveBeenCalledWith('无法切换人设', '正在生成回复，生成结束后再切换。');
    alertSpy.mockRestore();
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows the background-busy reason when extraction holds the engine', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const switchPersona = jest.fn(async () => ({ ok: false as const, reason: 'background_busy' as const }));
    const tree = await renderScreen(runtime({ switchPersona }));
    await openPersonas(tree);

    await ReactTestRenderer.act(async () => {
      await press(tree, '切换').props.onPress();
    });

    expect(alertSpy).toHaveBeenCalledWith('无法切换人设', '后台整理记忆中，稍后再切换。');
    alertSpy.mockRestore();
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('disables the switch button while the mutex is held', async () => {
    const mutex = new ResourceMutex();
    mutex.acquireBackgroundForced();
    const tree = await renderScreen(runtime({ mutex }));
    await openPersonas(tree);

    const button = press(tree, '切换');
    expect(button.props.disabled).toBe(true);

    await ReactTestRenderer.act(async () => tree.unmount());
  });
});

describe('persona-filtered queries', () => {
  it('uses activePersonaId for episodic / uncertain / locked / history / userEdit / export', async () => {
    const history = jest.fn().mockResolvedValue([]);
    const userEdit = jest.fn().mockResolvedValue(undefined);
    const listUncertain = jest.fn().mockResolvedValue([]);
    const listLocked = jest.fn().mockResolvedValue([]);
    const exportMemory = jest.fn(async () => ({
      version: 1 as const,
      exportedAt: 0,
      app: 'mnemo-pocket' as const,
      personaId: ACTIVE,
      data: { personas: [], facts: [], episodic: [], triggers: [] },
    }));
    const db = {
      execute: async () => ({ rows: [], rowsAffected: 0 }),
      transaction: async <T,>(fn: (tx: never) => Promise<T>) => fn({} as never),
    };
    const fact = {
      id: 'f1',
      personaId: ACTIVE,
      entity: 'user',
      attribute: 'city',
      value: '杭州',
      causalContext: null,
      confidence: 1,
      status: 'valid' as const,
      supersededBy: null,
      locked: false,
      accessCount: 1,
      createdAt: 0,
      lastAccessedAt: 0,
    };
    const tree = await renderScreen(
      runtime({
        validFacts: [fact],
        facts: {
          database: {},
          listUncertain,
          listLocked,
          unlock: jest.fn(),
          remove: jest.fn(),
          history,
          userEdit,
        } as unknown as AppRuntime['facts'],
      }),
      {
        getDb: () => db as never,
        exportMemory,
        importMemory: jest.fn(),
        writeArchive: jest.fn(async () => '/exports/x.json'),
        readArchive: jest.fn(),
      },
    );

    expect(mockList).toHaveBeenCalledWith(ACTIVE);
    expect(listUncertain).toHaveBeenCalledWith(ACTIVE);
    expect(listLocked).toHaveBeenCalledWith(ACTIVE);

    // Switch to 有效画像 (人设 is now the default first tab), then open history via "演变 →".
    await ReactTestRenderer.act(async () => {
      press(tree, '有效画像').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      await pressExact(tree, '演变 →').props.onPress();
    });
    expect(history).toHaveBeenCalledWith(ACTIVE, 'user', 'city');

    // User edit: open the fact modal, change the value, save → userEdit locks it.
    await ReactTestRenderer.act(async () => {
      press(tree, '有效画像').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      press(tree, '杭州').props.onPress();
    });
    const input = tree.root.findAllByType('TextInput' as never)[0] as TestNode;
    await ReactTestRenderer.act(async () => {
      (input.props as { onChangeText: (v: string) => void }).onChangeText('上海');
    });
    await ReactTestRenderer.act(async () => {
      await press(tree, '保存').props.onPress();
    });
    expect(userEdit).toHaveBeenCalledWith(ACTIVE, 'user', 'city', '上海');

    // Export.
    await ReactTestRenderer.act(async () => {
      await press(tree, '导出记忆').props.onPress();
    });
    expect(exportMemory).toHaveBeenCalledWith(db, ACTIVE);

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('does not query when activePersonaId is null, and export says not ready', async () => {
    const history = jest.fn().mockResolvedValue([]);
    const listUncertain = jest.fn().mockResolvedValue([]);
    const listLocked = jest.fn().mockResolvedValue([]);
    const exportMemory = jest.fn();
    const tree = await renderScreen(
      runtime({
        activePersonaId: null,
        persona: null,
        facts: {
          database: {},
          listUncertain,
          listLocked,
          unlock: jest.fn(),
          remove: jest.fn(),
          history,
          userEdit: jest.fn(),
        } as unknown as AppRuntime['facts'],
      }),
      {
        getDb: () => ({ execute: async () => ({ rows: [], rowsAffected: 0 }), transaction: fn => fn({} as never) }),
        exportMemory,
        importMemory: jest.fn(),
        writeArchive: jest.fn(),
        readArchive: jest.fn(),
      },
    );

    expect(mockList).not.toHaveBeenCalled();
    expect(listUncertain).not.toHaveBeenCalled();
    expect(listLocked).not.toHaveBeenCalled();

    await ReactTestRenderer.act(async () => {
      await press(tree, '导出记忆').props.onPress();
    });
    expect(exportMemory).not.toHaveBeenCalled();
    expect(findTexts(tree)).toContain('记忆库尚未就绪');

    await ReactTestRenderer.act(async () => tree.unmount());
  });
});
