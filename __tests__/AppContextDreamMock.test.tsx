/**
 * AppContext manual dream trigger under the demo/mock engine
 * (branch shou/mock-engine-guard).
 *
 * The mock engine's JSON branch returns keyword-guessed facts, so a manual
 * "整理记忆" must not run the dreamer at all while no real model is bound. It
 * instead returns a report with `skippedReason: 'mock_engine'` so the UI can
 * tell demo mode apart from "no messages". Once a real model is bound the
 * trigger runs the dreamer exactly as before.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { BackgroundDreamer } from '../src/core/extraction/dreamer';
import { DEFAULT_PERSONA_ID } from '../src/core/memory/personaStore';
import type { Row, SqlDriver } from '../src/core/db/SqlDriver';

jest.setTimeout(15000);

const GB = 1024 ** 3;
const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

// Overridable per test: a non-empty list lets startup bind the real (mocked)
// LlamaEngine instead of staying on the mock engine.
let mockInstalledModels: { fileName: string; modelId: string; size: number; modifiedAt: number }[] = [];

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
    listModels: jest.fn(async () => mockInstalledModels),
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
    embed: jest.fn(async () => new Float32Array(512)),
  })),
}));

/** Minimal persona row so `personaIdRef` is populated after startup. */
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

beforeEach(() => {
  jest.clearAllMocks();
  runtime = null;
  mockInstalledModels = [];
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('returns mock_engine and never runs the dreamer while the demo engine is bound', async () => {
  const run = jest.spyOn(BackgroundDreamer.prototype, 'run');

  const tree = await renderApp();
  expect(runtime!.ready).toBe(true);
  expect(runtime!.usingMockEngine).toBe(true);

  const report = await runtime!.runDreamNow();

  expect(run).not.toHaveBeenCalled();
  expect(report).not.toBeNull();
  expect(report!.skippedReason).toBe('mock_engine');
  expect(report!.processedMessages).toBe(0);
  expect(report!.facts).toEqual([]);
  expect(report!.episodicId).toBeNull();
  expect(report!.triggerId).toBeNull();
  expect(report!.precomputedTriggers).toBe(0);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

it('runs the dreamer normally once a real model is bound', async () => {
  mockInstalledModels = [
    { fileName: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf', modelId: 'qwen3.5-0.8b-q8_0', size: 811843584, modifiedAt: 0 },
  ];
  const run = jest.spyOn(BackgroundDreamer.prototype, 'run').mockResolvedValue({
    processedMessages: 2,
    facts: [],
    episodicId: null,
    triggerId: null,
    precomputedTriggers: 0,
  });

  const tree = await renderApp();
  expect(runtime!.ready).toBe(true);
  expect(runtime!.usingMockEngine).toBe(false);

  const report = await runtime!.runDreamNow();

  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).toBe(DEFAULT_PERSONA_ID);
  expect(run.mock.calls[0][2]).toEqual({ force: true });
  expect(report!.skippedReason).toBeUndefined();
  expect(report!.processedMessages).toBe(2);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});
