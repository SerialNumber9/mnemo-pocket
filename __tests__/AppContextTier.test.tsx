/**
 * @format
 *
 * Regression contract: a device-tier change must be a state/path update only.
 * Switching tiers used to re-run AppProvider's initialization effect, which
 * reopened memory core and rebuilt every store, the orchestrator, the dreamer,
 * and the download coordinator. This test pins down the decoupled behavior:
 *
 *  - openMemoryCore is called exactly once across the whole lifetime, and
 *  - store/orchestrator/coordinator identity survives a tier switch.
 *
 * Every native/asynchronous startup dependency stays mocked and deterministic.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { ChatOrchestrator } from '../src/core/orchestrator/chatOrchestrator';
import type { DeviceTier } from '../src/core/device/tiers';
import type { Row, SqlDriver } from '../src/core/db/SqlDriver';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

// Overridable per test: a non-empty list makes the tier binding load the real
// (mocked) engine instead of falling back to the mock engine.
let mockInstalledModels: { fileName: string; modelId: string; size: number; modifiedAt: number }[] = [];

jest.mock('../src/platform/androidDevice', () => ({
  getAndroidDeviceInfo: jest.fn(async () => ({
    totalRamBytes: 12 * 1024 ** 3,
    availRamBytes: 6 * 1024 ** 3,
    rssBytes: 0.25 * 1024 ** 3,
    gpuAccel: true,
    modelsDir: MODELS_DIR,
    snapshotsDir: `${MODELS_DIR}/kv_snapshots`,
  })),
  getAndroidPowerState: jest.fn(async () => ({ charging: true, batteryLevel: 1 })),
  // Matches the startup snapshot so the foreground RSS sampler reports no change.
  getAndroidRssReading: jest.fn(async () => ({ bytes: 0.25 * 1024 ** 3, source: 'none' })),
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
    embed: jest.fn(async () => new Float32Array()),
  })),
}));


/** Minimal persona row so resolveActivePersona sees a valid active persona. */
function defaultPersonaRow(): Row {
  return {
    id: 'default_aki',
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

const mockOpenMemoryCore = jest.fn(async (): Promise<SqlDriver> => {
  const driver: SqlDriver = {
    async execute(sql: string) {
      // The init path resolves the active persona through app_settings +
      // PersonaStore; answer with one default persona row so resolution
      // succeeds without a real DB.
      if (/FROM app_settings/.test(sql)) return { rows: [], rowsAffected: 0 };
      if (/FROM personas/.test(sql)) return { rows: [defaultPersonaRow()], rowsAffected: 0 };
      return { rows: [], rowsAffected: 0 };
    },
    async transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T> {
      return fn(driver);
    },
  };
  return driver;
});

jest.mock('../src/platform/opSqliteDriver', () => ({
  openMemoryCore: () => mockOpenMemoryCore(),
}));

// Captures the live runtime so the test can flip tiers through the real setter.
let runtime: AppRuntime | null = null;

function Probe() {
  runtime = useApp();
  return null;
}

async function settle(): Promise<void> {
  await ReactTestRenderer.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  runtime = null;
  mockInstalledModels = [];
});

test('tier switches update tier state without reopening the DB or rebuilding stores', async () => {
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
  });
  await settle();

  expect(runtime).not.toBeNull();
  const initial = runtime!;
  expect(initial.ready).toBe(true);
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);
  expect(initial.tier.tier).toBe(3); // 12 GiB + GPU + 0.5 GiB tolerance => recommended tier 3

  const orchestrator = initial.orchestrator;
  const facts = initial.facts;
  const downloads = initial.downloads;
  expect(orchestrator).not.toBeNull();
  expect(facts).not.toBeNull();
  expect(downloads).not.toBeNull();

  await ReactTestRenderer.act(async () => {
    runtime!.setTierOverride(1 as DeviceTier);
  });
  await settle();

  const after = runtime!;
  expect(after.tier.tier).toBe(1);
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);
  expect(after.orchestrator).toBe(orchestrator);
  expect(after.facts).toBe(facts);
  expect(after.downloads).toBe(downloads);

  // Switching again is equally inert.
  await ReactTestRenderer.act(async () => {
    runtime!.setTierOverride(2 as DeviceTier);
  });
  await settle();
  expect(runtime!.tier.tier).toBe(2);
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);
  expect(runtime!.orchestrator).toBe(orchestrator);
  expect(runtime!.downloads).toBe(downloads);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('a tier switch that reloads the model invalidates the orchestrator KV-warm marker', async () => {
  const invalidateKvWarm = jest.spyOn(ChatOrchestrator.prototype, 'invalidateKvWarm');
  // Both the tier-3 (4B) and tier-1 (0.8B) foreground models are installed, so
  // each tier change resolves a path and actually reloads the engine.
  mockInstalledModels = [
    { fileName: 'Qwen3.5-4B-Unredacted-MAX.Q8_0.gguf', modelId: 'qwen3.5-4b-q8_0', size: 4482402720, modifiedAt: 0 },
    { fileName: 'Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf', modelId: 'qwen3.5-0.8b-q8_0', size: 811843584, modifiedAt: 0 },
  ];

  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
  });
  await settle();

  const orchestrator = runtime!.orchestrator;
  expect(orchestrator).not.toBeNull();
  // Startup binding happens before the orchestrator exists, so it cannot (and
  // need not) invalidate anything.
  expect(invalidateKvWarm).not.toHaveBeenCalled();

  await ReactTestRenderer.act(async () => {
    runtime!.setTierOverride(1 as DeviceTier);
  });
  await settle();

  expect(runtime!.orchestrator).toBe(orchestrator);
  expect(runtime!.usingMockEngine).toBe(false); // real (mocked) LlamaEngine is bound
  expect(invalidateKvWarm).toHaveBeenCalledTimes(1);

  invalidateKvWarm.mockRestore();
  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});
