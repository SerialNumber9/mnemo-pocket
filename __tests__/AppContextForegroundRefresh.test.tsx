/**
 * AppContext foreground re-query (branch shou/trigger-lifecycle).
 *
 * Pins the wiring that fixes "a card that became due while the app was
 * backgrounded only shows up after the user sends a message":
 * - AppState `active` re-runs `refreshState`, and the assertions are on the
 *   real SQL issued to the driver (with the active persona id), not on a spy of
 *   `refreshState`. A stale first-render closure would pass a spy assertion but
 *   issue no queries — exactly the bug this guards.
 * - `background` / `inactive` do not re-query.
 * - The resulting `messages` state update makes ChatScreen re-check due
 *   triggers through its existing effect; no trigger-specific channel exists.
 *
 * A real better-sqlite3 driver backs the provider, so query params are real.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppState, Text } from 'react-native';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { BackgroundDreamer } from '../src/core/extraction/dreamer';
import { DEFAULT_PERSONA_ID } from '../src/core/memory/personaStore';
import { ChatScreen } from '../src/ui/screens/ChatScreen';
import { migrate } from '../src/core/db/schema';
import type { SqlDriver, SqlValue } from '../src/core/db/SqlDriver';

jest.setTimeout(20000);

const GB = 1024 ** 3;
const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

let db: SqlDriver & { close(): void };
let mockLoggedDb: SqlDriver;
const queryLog: Array<{ sql: string; params: SqlValue[] }> = [];

function openTestDb(): void {
  const { createNodeDriver } = jest.requireActual<
    typeof import('../src/core/__tests__/helpers/nodeDriver')
  >('../src/core/__tests__/helpers/nodeDriver');
  db = createNodeDriver();
  mockLoggedDb = {
    async execute(sql: string, params: SqlValue[] = []) {
      queryLog.push({ sql, params });
      return db.execute(sql, params);
    },
    transaction: fn => db.transaction(fn),
  };
}

jest.mock('../src/platform/androidDevice', () => ({
  getAndroidDeviceInfo: jest.fn(async () => ({
    totalRamBytes: 6.8 * GB,
    availRamBytes: 4 * GB,
    rssBytes: 0.25 * GB,
    gpuAccel: true,
    modelsDir: MODELS_DIR,
    snapshotsDir: `${MODELS_DIR}/kv_snapshots`,
  })),
  getAndroidRssReading: jest.fn(async () => ({ bytes: 0.25 * GB, source: 'none' })),
  getAndroidPowerState: jest.fn(async () => ({ charging: false, batteryLevel: 0.8 })),
  subscribeTrimMemory: jest.fn(() => jest.fn()),
}));

jest.mock('../src/platform/modelDownloadBridge', () => ({
  nativeDownloadBridge: {
    prepareModelsDir: jest.fn(async () => MODELS_DIR),
    listModels: jest.fn(async () => []),
    download: jest.fn(async () => {
      throw new Error('download must not start during startup');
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
    complete: jest.fn(async () => ({ text: '', promptTokens: 0, predictedTokens: 0, prefillTps: 0, decodeTps: 0 })),
    stop: jest.fn(async () => undefined),
    tokenize: jest.fn(async () => []),
    saveSession: jest.fn(async () => 0),
    loadSession: jest.fn(async () => ({ tokensLoaded: 0 })),
    clearCache: jest.fn(async () => undefined),
    embed: jest.fn(async () => new Float32Array(512)),
  })),
}));

jest.mock('../src/platform/opSqliteDriver', () => ({
  openMemoryCore: jest.fn(async () => mockLoggedDb),
}));

let runtime: AppRuntime | null = null;

function Probe() {
  runtime = useApp();
  return null;
}

function allText(tree: ReactTestRenderer.ReactTestRenderer): string {
  const flatten = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(flatten).join('');
    const node = value as ReactTestRenderer.ReactTestInstance;
    if (node && typeof node === 'object' && 'children' in node && 'type' in node) {
      return (node.children ?? []).map(flatten).join('');
    }
    return '';
  };
  return flatten(tree.toJSON());
}

async function settle(): Promise<void> {
  await ReactTestRenderer.act(async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  });
}

async function renderApp(children: React.ReactNode = <Probe />): Promise<ReactTestRenderer.ReactTestRenderer> {
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<AppProvider>{children}</AppProvider>);
  });
  await settle();
  await settle();
  return tree;
}

function emitAppState(state: string): void {
  const addEventListener = AppState.addEventListener as unknown as jest.Mock;
  // StrictMode removes the first subscription and installs a new one.
  const [, handler] = addEventListener.mock.lastCall!;
  ReactTestRenderer.act(() => {
    handler(state);
  });
}

/** Queries refreshState issues: the 50-message read, facts, and persona reads. */
function refreshQueries(pid: string): Array<{ sql: string; params: SqlValue[] }> {
  return queryLog.filter(
    q =>
      (q.sql.includes('FROM messages') && q.params[0] === pid && q.params[1] === 50) ||
      (q.sql.includes('FROM fact_nodes') && q.params[0] === pid) ||
      (q.sql.includes('FROM personas') && q.sql.includes('id = ?') && q.params[0] === pid),
  );
}

async function insertMessage(id: string, content: string): Promise<void> {
  await db.execute(
    `INSERT INTO messages (id, persona_id, role, content, extracted, created_at) VALUES (?,?,?,?,0,?)`,
    [id, DEFAULT_PERSONA_ID, 'user', content, 1],
  );
}

async function insertReadyTrigger(id: string, triggerAt: number, message: string): Promise<void> {
  await db.execute(
    `INSERT INTO proactive_triggers (id, persona_id, source_fact_id, event_summary, trigger_at,
       precomputed_message, precomputed_kv_path, status) VALUES (?,?,NULL,?,?,?,NULL,'ready')`,
    [id, DEFAULT_PERSONA_ID, `事件 ${id}`, triggerAt, message],
  );
}

beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  runtime = null;
  queryLog.length = 0;
  openTestDb();
  await migrate(db, { vec: false });
  jest.spyOn(BackgroundDreamer.prototype, 'run').mockResolvedValue({
    processedMessages: 0,
    facts: [],
    episodicId: null,
    triggerId: null,
    precomputedTriggers: 0,
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  db?.close();
});

describe('foreground re-query', () => {
  it('only refreshes from committed stores when a StrictMode render suspends', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();

    function Messages() {
      const { ready, messages } = useApp();
      // Suspend the update that first gives refreshState access to the stores.
      if (ready) React.use(promise);
      return <Text>{messages.map(m => m.content).join('') || '暂无消息'}</Text>;
    }

    let tree!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(
        <React.StrictMode>
          <React.Suspense fallback={<Text>等待提交</Text>}>
            <AppProvider>
              <Messages />
            </AppProvider>
          </React.Suspense>
        </React.StrictMode>,
      );
    });

    try {
      expect(allText(tree)).toBe('等待提交');
      queryLog.length = 0;
      emitAppState('active');
      await settle();
      expect(refreshQueries(DEFAULT_PERSONA_ID)).toHaveLength(0);

      await ReactTestRenderer.act(async () => resolve());
      expect(allText(tree)).toBe('暂无消息');

      await insertMessage('m-committed', '提交后的消息');
      queryLog.length = 0;
      emitAppState('active');
      await settle();
      expect(allText(tree)).toBe('提交后的消息');
      expect(refreshQueries(DEFAULT_PERSONA_ID).filter(q => q.sql.includes('FROM messages'))).toHaveLength(1);
    } finally {
      await ReactTestRenderer.act(async () => tree.unmount());
    }
  });

  it('re-reads the active persona, messages and facts on every return to foreground', async () => {
    const tree = await renderApp();
    expect(runtime!.ready).toBe(true);
    expect(runtime!.activePersonaId).toBe(DEFAULT_PERSONA_ID);

    // Drop startup's queries; only the foreground return's reads may follow.
    queryLog.length = 0;
    await insertMessage('m-foreground', '后台期间落下的消息');

    emitAppState('background');
    await settle();
    emitAppState('active');
    await settle();

    const reads = refreshQueries(DEFAULT_PERSONA_ID);
    expect(reads.some(q => q.sql.includes('FROM messages') && q.params[1] === 50)).toBe(true);
    expect(reads.some(q => q.sql.includes('FROM fact_nodes'))).toBe(true);
    expect(reads.some(q => q.sql.includes('FROM personas'))).toBe(true);
    // The refreshed state really changed, not just the call count.
    expect(runtime!.messages.map(m => m.id)).toContain('m-foreground');

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('does not re-read on background or inactive', async () => {
    const tree = await renderApp();
    queryLog.length = 0;

    emitAppState('background');
    await settle();
    emitAppState('inactive');
    await settle();

    expect(refreshQueries(DEFAULT_PERSONA_ID)).toHaveLength(0);

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('a second return refreshes again (the ref always points at the live callback)', async () => {
    const tree = await renderApp();
    queryLog.length = 0;

    emitAppState('background');
    await settle();
    emitAppState('active');
    await settle();
    const first = refreshQueries(DEFAULT_PERSONA_ID).length;
    expect(first).toBeGreaterThan(0);

    emitAppState('background');
    await settle();
    emitAppState('active');
    await settle();
    expect(refreshQueries(DEFAULT_PERSONA_ID).length).toBeGreaterThan(first);

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('shows a trigger that became due in the background on the next foreground return', async () => {
    // Full chain: provider state + ChatScreen's existing `[refreshTriggers,
    // messages]` effect. The trigger is inserted after mount, and nothing else
    // changes the messages state, so only the AppState path can reveal it.
    const tree = await renderApp(
      <>
        <Probe />
        <ChatScreen />
      </>,
    );
    const cardsNow = () => tree.root.findAll(n => n.props?.testID === 'proactive-trigger-card');
    expect(cardsNow()).toHaveLength(0);

    await insertReadyTrigger('bg-trigger', Date.now() - 60_000, '后台期间到期的关怀');
    await insertMessage('m-bg', '后台期间的对话');
    await settle();

    // Without a foreground return nothing re-queries: no card.
    expect(cardsNow()).toHaveLength(0);

    emitAppState('background');
    await settle();
    emitAppState('active');
    await settle();
    await settle();

    // testID matches both the composite and its host View, so assert presence
    // and read the rendered copy from the whole tree.
    expect(cardsNow().length).toBeGreaterThan(0);
    expect(allText(tree)).toContain('后台期间到期的关怀');

    await ReactTestRenderer.act(async () => tree.unmount());
  });
});
