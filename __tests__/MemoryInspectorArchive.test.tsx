/**
 * Contract for the Memory Inspector backup actions: export writes an archive
 * and shows its full path; import reads a path, imports, shows counts, and
 * refreshes app state. All side effects are injected, so no native FS or DB.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { TextInput, TouchableOpacity } from 'react-native';
import {
  MemoryInspectorScreen,
  type MemoryArchiveDeps,
} from '../src/ui/screens/MemoryInspectorScreen';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { ResourceMutex } from '../src/core/runtime/resourceMutex';
import type { MemoryArchive } from '../src/core/memory/memoryArchive';
import type { SqlDriver } from '../src/core/db/SqlDriver';

jest.setTimeout(15000);

const mockUseApp = jest.fn();
jest.mock('../src/ui/context/AppContext', () => ({
  useApp: (...args: unknown[]) => mockUseApp(...args),
}));
// The screen imports the driver for its default getMemoryDb; the native module
// must not load in a render test (it ships ESM and needs the native binary).
jest.mock('@op-engineering/op-sqlite', () => ({
  open: jest.fn(() => {
    throw new Error('native op-sqlite unavailable in Jest');
  }),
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
        id: 'm',
        remotePath: 'r',
        file: 'm.gguf',
        approxBytes: 1,
      },
      background: { id: 'm', remotePath: 'r', file: 'm.gguf', approxBytes: 1 },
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

function emptyArchive(): MemoryArchive {
  return {
    version: 1,
    exportedAt: 0,
    app: 'mnemo-pocket',
    personaId: 'default_aki',
    data: { personas: [], facts: [], episodic: [], triggers: [] },
  };
}

type TestNode = ReactTestRenderer.ReactTestInstance;

/** Renders an instance subtree to plain text (avoids props' circular refs). */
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

function findTouchable(tree: ReactTestRenderer.ReactTestRenderer, label: string): TestNode {
  const hit = tree.root.findAll(
    node => {
      const type = node.type as any;
      return type === TouchableOpacity || type?.displayName === 'TouchableOpacity';
    },
    { deep: true },
  ).find(b => labelsOn(b).includes(label));
  if (!hit) throw new Error(`touchable with label ${label} not found`);
  return hit;
}

function texts(tree: ReactTestRenderer.ReactTestRenderer): string {
  const json = tree.toJSON();
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node === 'string') {
      if (typeof node === 'string') out.push(node);
      return;
    }
    if (Array.isArray(node)) return node.forEach(walk);
    const n = node as { children?: unknown[] };
    (n.children ?? []).forEach(walk);
  };
  walk(json);
  return out.join('\n');
}

async function render(deps: Partial<MemoryArchiveDeps>, value: AppRuntime) {
  mockedUseApp.mockReturnValue(value);
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<MemoryInspectorScreen deps={deps} />);
  });
  return tree;
}

const fakeDb = {} as SqlDriver;

describe('MemoryInspectorScreen backup actions', () => {
  beforeEach(() => mockedUseApp.mockReset());

  it('exports via the injected function and shows the written path', async () => {
    const archive = emptyArchive();
    const exportMemory = jest.fn(async () => archive);
    const writeArchive = jest.fn(async () => '/files/exports/mnemo-export-x.json');
    const tree = await render(
      { getDb: () => fakeDb, exportMemory, writeArchive },
      runtime(),
    );

    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导出记忆').props.onPress();
    });

    expect(exportMemory).toHaveBeenCalledWith(fakeDb, 'default_aki');
    expect(writeArchive).toHaveBeenCalledWith(archive);
    expect(texts(tree)).toContain('/files/exports/mnemo-export-x.json');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  async function importTypedPath(supersededLinksDropped: number, triggerSourceLinksDropped: number) {
    const refreshState = jest.fn(async () => undefined);
    const readArchive = jest.fn(async () => emptyArchive());
    const importMemory = jest.fn(async () => ({
      personasAdded: 0,
      personasSkipped: 1,
      factsAdded: 2,
      factsSkipped: 1,
      supersededLinksDropped,
      episodicAdded: 3,
      episodicSkipped: 0,
      triggersAdded: 0,
      triggersSkipped: 0,
      triggerSourceLinksDropped,
    }));
    const tree = await render(
      { getDb: () => fakeDb, readArchive, importMemory },
      runtime({ refreshState }),
    );

    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导入记忆').props.onPress();
    });
    const input = tree.root.findAllByType(TextInput).find(n => n.props.autoCapitalize === 'none');
    expect(input).toBeDefined();
    await ReactTestRenderer.act(async () => {
      input!.props.onChangeText('/files/exports/mnemo-export-x.json');
    });
    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '开始导入').props.onPress();
    });

    expect(readArchive).toHaveBeenCalledWith('/files/exports/mnemo-export-x.json');
    expect(importMemory).toHaveBeenCalledWith(fakeDb, expect.objectContaining({ version: 1 }));
    expect(refreshState).toHaveBeenCalledTimes(1);
    const body = texts(tree);
    await ReactTestRenderer.act(async () => tree.unmount());
    return body;
  }

  it('imports a typed path, shows the summary, and refreshes state', async () => {
    const body = await importTypedPath(0, 0);
    expect(body).toContain('事实 新增 2 / 跳过 1');
    expect(body).toContain('情景 新增 3 / 跳过 0');
    expect(body).not.toContain('未能恢复');
  });

  it('appends both dropped link counts to the import summary', async () => {
    const body = await importTypedPath(2, 1);
    expect(body).toContain('事实 新增 2 / 跳过 1');
    expect(body).toContain(
      '人设 新增 0 / 跳过 1。\n归档中缺少对应记录，未能恢复 2 条事实取代关系、1 条触发器对来源事实的引用。',
    );
  });

  it('mentions only trigger sources when no supersession links were dropped', async () => {
    const body = await importTypedPath(0, 4);
    expect(body).toContain('归档中缺少对应记录，未能恢复 4 条触发器对来源事实的引用。');
    expect(body).not.toContain('事实取代关系');
  });

  it('mentions only supersession links when no trigger sources were dropped', async () => {
    const body = await importTypedPath(3, 0);
    expect(body).toContain('归档中缺少对应记录，未能恢复 3 条事实取代关系。');
    expect(body).not.toContain('触发器对来源事实的引用');
  });

  it('shows a readable error when the DB is not ready', async () => {
    const tree = await render({ getDb: () => null }, runtime());
    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导出记忆').props.onPress();
    });
    expect(texts(tree)).toContain('记忆库尚未就绪');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows an import failure without refreshing state', async () => {
    const refreshState = jest.fn(async () => undefined);
    const tree = await render(
      {
        getDb: () => fakeDb,
        readArchive: async () => {
          throw new Error('归档版本不兼容');
        },
      },
      runtime({ refreshState }),
    );

    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导入记忆').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '开始导入').props.onPress();
    });
    expect(texts(tree)).toContain('导入失败：归档版本不兼容');
    expect(refreshState).not.toHaveBeenCalled();
    await ReactTestRenderer.act(async () => tree.unmount());
  });
});

const EXPORTS_DIR = '/data/user/0/com.mnemopocket/files/exports';

function exportEntry(name: string, mtimeMs: number) {
  return { name, path: `${EXPORTS_DIR}/${name}`, size: 42, mtimeMs };
}

describe('MemoryInspectorScreen export listing', () => {
  beforeEach(() => mockedUseApp.mockReset());

  it('lists injected exports newest first when the import modal opens', async () => {
    const listExports = jest.fn(async () => [
      exportEntry('mnemo-export-new.json', Date.UTC(2026, 11, 12, 10, 0)),
      exportEntry('mnemo-export-old.json', Date.UTC(2026, 11, 11, 10, 0)),
    ]);
    const tree = await render({ getDb: () => fakeDb, listExports }, runtime());

    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导入记忆').props.onPress();
    });

    expect(listExports).toHaveBeenCalledWith('/data/user/0/com.mnemopocket/files/models');
    const body = texts(tree);
    const newest = body.indexOf('mnemo-export-new.json');
    const older = body.indexOf('mnemo-export-old.json');
    expect(newest).toBeGreaterThanOrEqual(0);
    expect(older).toBeGreaterThan(newest);
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('fills the typed path from a tapped row, then imports that path', async () => {
    const readArchive = jest.fn(async () => emptyArchive());
    const importMemory = jest.fn(async () => ({
      personasAdded: 0,
      personasSkipped: 0,
      factsAdded: 0,
      factsSkipped: 0,
      supersededLinksDropped: 0,
      episodicAdded: 0,
      episodicSkipped: 0,
      triggersAdded: 0,
      triggersSkipped: 0,
      triggerSourceLinksDropped: 0,
    }));
    const tree = await render(
      {
        getDb: () => fakeDb,
        readArchive,
        importMemory,
        listExports: async () => [
          exportEntry('mnemo-export-new.json', 2000),
          exportEntry('mnemo-export-old.json', 1000),
        ],
      },
      runtime(),
    );

    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导入记忆').props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      findTouchable(tree, 'mnemo-export-old.json').props.onPress();
    });
    const input = tree.root.findAllByType(TextInput).find(n => n.props.autoCapitalize === 'none');
    expect(input!.props.value).toBe(`${EXPORTS_DIR}/mnemo-export-old.json`);
    expect(readArchive).not.toHaveBeenCalled();

    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '开始导入').props.onPress();
    });
    expect(readArchive).toHaveBeenCalledWith(`${EXPORTS_DIR}/mnemo-export-old.json`);
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('explains an empty exports directory', async () => {
    const tree = await render(
      { getDb: () => fakeDb, listExports: async () => [] },
      runtime(),
    );
    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导入记忆').props.onPress();
    });
    expect(texts(tree)).toContain('exports 目录里还没有导出文件，先导出一份吧。');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows the listing error and still imports a typed path', async () => {
    const readArchive = jest.fn(async () => emptyArchive());
    const tree = await render(
      {
        getDb: () => fakeDb,
        readArchive,
        importMemory: async () => ({
          personasAdded: 0,
          personasSkipped: 0,
          factsAdded: 0,
          factsSkipped: 0,
          supersededLinksDropped: 0,
          episodicAdded: 0,
          episodicSkipped: 0,
          triggersAdded: 0,
          triggersSkipped: 0,
          triggerSourceLinksDropped: 0,
        }),
        listExports: async () => {
          throw new Error('路径必须位于应用私有目录内');
        },
      },
      runtime(),
    );

    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导入记忆').props.onPress();
    });
    const body = texts(tree);
    expect(body).toContain('无法读取导出目录：');
    expect(body).toContain('路径必须位于应用私有目录内');

    const input = tree.root.findAllByType(TextInput).find(n => n.props.autoCapitalize === 'none');
    await ReactTestRenderer.act(async () => {
      input!.props.onChangeText('/files/exports/manual.json');
    });
    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '开始导入').props.onPress();
    });
    expect(readArchive).toHaveBeenCalledWith('/files/exports/manual.json');
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows a loading line while the listing is pending', async () => {
    let release!: (entries: ReturnType<typeof exportEntry>[]) => void;
    const pending = new Promise<ReturnType<typeof exportEntry>[]>(resolve => {
      release = resolve;
    });
    const tree = await render(
      { getDb: () => fakeDb, listExports: () => pending },
      runtime(),
    );
    await ReactTestRenderer.act(async () => {
      findTouchable(tree, '导入记忆').props.onPress();
    });
    expect(texts(tree)).toContain('正在读取…');

    await ReactTestRenderer.act(async () => {
      release([exportEntry('mnemo-export-a.json', 1)]);
      await pending;
    });
    expect(texts(tree)).not.toContain('正在读取…');
    await ReactTestRenderer.act(async () => tree.unmount());
  });
});
