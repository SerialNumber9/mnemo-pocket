/**
 * AppContext active-persona switching (branch shou/persona-consistency).
 *
 * Pins down that `switchPersona` is the authority — not the UI's disabled prop:
 * it refuses while generating or while background extraction holds the engine,
 * persists the new id only after the target persona is confirmed to exist,
 * rebuilds the orchestrator (disposing the old one), and makes refreshState,
 * the drain's backlog probe and runDreamNow all follow the new id.
 *
 * A real better-sqlite3 driver backs the provider, so the assertions are on
 * actual SQL effects (app_settings rows, which persona rows are read) rather
 * than mock call shapes.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppState } from 'react-native';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { BackgroundDreamer } from '../src/core/extraction/dreamer';
import { ChatOrchestrator } from '../src/core/orchestrator/chatOrchestrator';
import { ACTIVE_PERSONA_KEY } from '../src/core/memory/appSettings';
import { DEFAULT_PERSONA_ID } from '../src/core/memory/personaStore';
import { migrate } from '../src/core/db/schema';
import type { SqlDriver, SqlValue } from '../src/core/db/SqlDriver';

jest.setTimeout(20000);

const GB = 1024 ** 3;
const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

// Real in-memory DB per test; the driver the provider sees is wrapped so the
// tests can assert which persona every read was filtered by.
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
    listModels: jest.fn(async () => [
      {
        fileName: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
        modelId: 'qwen3.5-0.8b-q8_0',
        size: 811843584,
        modifiedAt: 0,
      },
    ]),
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

async function settle(): Promise<void> {
  await ReactTestRenderer.act(async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  });
}

async function renderApp(): Promise<ReactTestRenderer.ReactTestRenderer> {
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
  });
  await settle();
  await settle();
  return tree;
}

async function seedPersona(id: string, name: string) {
  await db.execute(
    `INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES (?,?,?,?)`,
    [id, name, `你是${name}。`, 1],
  );
}

async function activeSetting(): Promise<string | null> {
  const { rows } = await db.execute('SELECT value FROM app_settings WHERE key = ?', [ACTIVE_PERSONA_KEY]);
  return (rows[0]?.value as string) ?? null;
}

function emitAppState(state: string): void {
  const addEventListener = AppState.addEventListener as unknown as jest.Mock;
  const [, handler] = addEventListener.mock.calls[0];
  ReactTestRenderer.act(() => {
    handler(state);
  });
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

describe('switchPersona', () => {
  it('persists the new id and moves persona / messages / validFacts to it', async () => {
    const tree = await renderApp();
    expect(runtime!.ready).toBe(true);
    expect(runtime!.activePersonaId).toBe(DEFAULT_PERSONA_ID);

    await seedPersona('bella', 'Bella');
    await db.execute(
      `INSERT INTO messages (id, persona_id, role, content, extracted, created_at) VALUES (?,?,?,?,0,?)`,
      ['m-bella', 'bella', 'user', 'Bella 的对话', 1],
    );
    await db.execute(
      `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, confidence, status, created_at, last_accessed_at)
       VALUES (?,?,?,?,?,1,'valid',?,?)`,
      ['f-bella', 'bella', 'user', 'city', '杭州', 1, 1],
    );
    await runtime!.refreshState();

    const result = await runtime!.switchPersona('bella');
    expect(result).toEqual({ ok: true, persona: expect.objectContaining({ id: 'bella', name: 'Bella' }) });
    await settle();

    expect(await activeSetting()).toBe('bella');
    expect(runtime!.activePersonaId).toBe('bella');
    expect(runtime!.persona?.id).toBe('bella');
    expect(runtime!.messages.map(m => m.personaId)).toEqual(['bella']);
    expect(runtime!.validFacts.map(f => f.personaId)).toEqual(['bella']);
    expect(runtime!.personas.map(p => p.id).sort()).toEqual([DEFAULT_PERSONA_ID, 'bella'].sort());

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('hasBacklog probes the new persona, and the drain runs with the new id', async () => {
    const tree = await renderApp();
    await seedPersona('bella', 'Bella');
    // Backlog only for the new persona.
    await db.execute(
      `INSERT INTO messages (id, persona_id, role, content, extracted, created_at) VALUES (?,?,?,?,0,?)`,
      ['m-bella', 'bella', 'user', '待提炼', 1],
    );

    await runtime!.switchPersona('bella');
    await settle();

    const run = jest.spyOn(BackgroundDreamer.prototype, 'run');
    emitAppState('background');
    await settle();
    emitAppState('active');
    await settle();

    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe('bella');
    expect(run.mock.calls[0][2]).toEqual({ force: true });

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('runDreamNow uses the new id', async () => {
    const tree = await renderApp();
    await seedPersona('bella', 'Bella');
    await runtime!.switchPersona('bella');
    await settle();

    const run = jest.spyOn(BackgroundDreamer.prototype, 'run');
    await runtime!.runDreamNow();
    expect(run.mock.calls[0][0]).toBe('bella');

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('refuses while generating and does not write', async () => {
    const tree = await renderApp();
    await seedPersona('bella', 'Bella');
    jest.spyOn(ChatOrchestrator.prototype, 'isGenerating', 'get').mockReturnValue(true);

    const result = await runtime!.switchPersona('bella');
    expect(result).toEqual({ ok: false, reason: 'generating' });
    expect(await activeSetting()).toBe(DEFAULT_PERSONA_ID);

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('refuses while background extraction holds the engine and does not write', async () => {
    const tree = await renderApp();
    await seedPersona('bella', 'Bella');
    expect(runtime!.mutex.acquireBackgroundForced()).toBe(true);

    const result = await runtime!.switchPersona('bella');
    expect(result).toEqual({ ok: false, reason: 'background_busy' });
    expect(await activeSetting()).toBe(DEFAULT_PERSONA_ID);

    runtime!.mutex.releaseBackground();
    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('same id is a no-op that keeps the orchestrator instance', async () => {
    const tree = await renderApp();
    const before = runtime!.orchestrator;

    const result = await runtime!.switchPersona(DEFAULT_PERSONA_ID);
    expect(result).toEqual({ ok: false, reason: 'same_persona' });
    await settle();
    expect(runtime!.orchestrator).toBe(before);

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('rejects an unknown id without writing', async () => {
    const tree = await renderApp();
    const result = await runtime!.switchPersona('nobody');
    expect(result).toEqual({ ok: false, reason: 'unknown_persona' });
    expect(await activeSetting()).toBe(DEFAULT_PERSONA_ID);

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('rebuilds the orchestrator and disposes the old instance', async () => {
    const tree = await renderApp();
    await seedPersona('bella', 'Bella');
    const dispose = jest.spyOn(ChatOrchestrator.prototype, 'dispose');
    const before = runtime!.orchestrator;

    await runtime!.switchPersona('bella');
    await settle();

    expect(runtime!.orchestrator).not.toBe(before);
    expect(dispose).toHaveBeenCalled();

    await ReactTestRenderer.act(async () => tree.unmount());
  });

  it('refreshState reads the new persona after a switch', async () => {
    const tree = await renderApp();
    await seedPersona('bella', 'Bella');
    await runtime!.switchPersona('bella');
    await settle();
    queryLog.length = 0;

    await runtime!.refreshState();
    const messageQueries = queryLog.filter(q => /FROM messages/.test(q.sql));
    expect(messageQueries.length).toBeGreaterThan(0);
    for (const q of messageQueries) expect(q.params[0]).toBe('bella');

    const factQueries = queryLog.filter(q => /FROM fact_nodes/.test(q.sql));
    for (const q of factQueries) expect(q.params[0]).toBe('bella');

    await ReactTestRenderer.act(async () => tree.unmount());
  });
});
