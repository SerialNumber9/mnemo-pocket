/**
 * AppContext foreground-drain wiring (branch shou/foreground-drain).
 *
 * Pins down that the provider forwards the single AppState listener to a
 * ForegroundDrain, that returning from background with a backlog runs exactly
 * one forced dream cycle, and that an immediate second return is rate-gated.
 * The dreamer itself is spied on so these tests do not need a real engine.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppState } from 'react-native';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { BackgroundDreamer } from '../src/core/extraction/dreamer';
import { DEFAULT_PERSONA_ID } from '../src/core/memory/personaStore';
import type { Row, SqlDriver } from '../src/core/db/SqlDriver';

jest.setTimeout(15000);

const GB = 1024 ** 3;
const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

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
    // A downloaded foreground model keeps startup on the real (mocked) engine:
    // the drain deliberately runs nothing under the demo/mock engine, so these
    // wiring tests must bind a real one.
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
    embed: jest.fn(async () => new Float32Array(512)),
  })),
}));

/** Whether the mock DB reports an unextracted row for `listUnextracted`. */
let hasBacklog = false;

function backlogRow(): Row {
  return {
    id: 'm1',
    persona_id: DEFAULT_PERSONA_ID,
    role: 'user',
    content: '待提炼',
    extracted: 0,
    created_at: 1,
  };
}

/** Minimal persona row so `personaIdRef` is populated before the drain fires. */
function personaRow(): Row {
  return {
    id: DEFAULT_PERSONA_ID,
    name: 'Aki',
    base_system_prompt: 'prompt',
    lora_path: null,
    kv_snapshot_path: null,
    intimacy: 0,
    trust: 0,
    mood_valence: 0,
    energy_level: 1,
    unresolved_thought: null,
    updated_at: 1,
  };
}

const mockDriver: SqlDriver = {
  async execute(sql: string) {
    if (sql.includes('FROM messages') && sql.includes('extracted = 0')) {
      return { rows: hasBacklog ? [backlogRow()] : [], rowsAffected: 0 };
    }
    if (sql.includes('FROM personas')) {
      return { rows: [personaRow()], rowsAffected: 0 };
    }
    return { rows: [], rowsAffected: 0 };
  },
  async transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T> {
    return fn(mockDriver);
  },
};

jest.mock('../src/platform/opSqliteDriver', () => ({
  openMemoryCore: jest.fn(async () => mockDriver),
}));

let runtime: AppRuntime | null = null;

function Probe() {
  runtime = useApp();
  return null;
}

async function settle(): Promise<void> {
  await ReactTestRenderer.act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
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

function emitAppState(state: string): void {
  const addEventListener = AppState.addEventListener as unknown as jest.Mock;
  expect(addEventListener).toHaveBeenCalled();
  const [, handler] = addEventListener.mock.calls[0];
  ReactTestRenderer.act(() => {
    handler(state);
  });
}

async function returnToForeground(): Promise<void> {
  emitAppState('background');
  await settle();
  emitAppState('active');
  await settle();
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  runtime = null;
  hasBacklog = false;
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('runs one forced dream cycle per foreground return when a backlog exists', async () => {
  const run = jest
    .spyOn(BackgroundDreamer.prototype, 'run')
    .mockResolvedValue({
      processedMessages: 1,
      facts: [],
      episodicId: null,
      triggerId: null,
      precomputedTriggers: 0,
    });

  const tree = await renderApp();
  expect(runtime!.ready).toBe(true);

  hasBacklog = true;
  await returnToForeground();

  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).toBe(DEFAULT_PERSONA_ID);
  expect(run.mock.calls[0][1]).toEqual({ charging: false, batteryLevel: 0.8 });
  expect(run.mock.calls[0][2]).toEqual({ force: true });

  // The 5-minute rate gate holds off an immediate second return.
  await returnToForeground();
  expect(run).toHaveBeenCalledTimes(1);

  // Past the gate, the next return drains again.
  await ReactTestRenderer.act(async () => {
    await jest.advanceTimersByTimeAsync(5 * 60_000);
  });
  await returnToForeground();
  expect(run).toHaveBeenCalledTimes(2);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

it('does not run when there is no backlog', async () => {
  const run = jest.spyOn(BackgroundDreamer.prototype, 'run');

  const tree = await renderApp();
  hasBacklog = false;
  await returnToForeground();

  expect(run).not.toHaveBeenCalled();

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});
