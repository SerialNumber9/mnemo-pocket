/**
 * AppContext vector-recall wiring.
 *
 * Pins the startup contract: a standalone embedder is only created when the
 * embedding GGUF is installed and loads; its ~100 MB resident budget then feeds
 * memoryHealthy; unmount releases it. When it is absent or fails to load, the
 * app behaves exactly as before (pure FTS) and no budget is charged.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { EMBEDDER_RSS_BYTES, EMBEDDING_MODEL } from '../src/core/device/tiers';
import type { Row, SqlDriver } from '../src/core/db/SqlDriver';

const GB = 1024 ** 3;
const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

let mockRamBytes = 6.8 * GB;
let mockRssBytes = 0.25 * GB;
let mockInstalledModels: { fileName: string; modelId: string; size: number; modifiedAt: number }[] = [];

jest.mock('../src/platform/androidDevice', () => ({
  getAndroidDeviceInfo: jest.fn(async () => ({
    totalRamBytes: mockRamBytes,
    availRamBytes: 4 * GB,
    rssBytes: mockRssBytes,
    gpuAccel: true,
    modelsDir: MODELS_DIR,
    snapshotsDir: `${MODELS_DIR}/kv_snapshots`,
  })),
  getAndroidPowerState: jest.fn(async () => ({ charging: true, batteryLevel: 1 })),
  // Matches the startup snapshot so the foreground RSS sampler reports no change.
  getAndroidRssReading: jest.fn(async () => ({ bytes: mockRssBytes, source: 'none' })),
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
    complete: jest.fn(async () => ({ text: '', promptTokens: 0, predictedTokens: 0, prefillTps: 0, decodeTps: 0 })),
    stop: jest.fn(async () => undefined),
    tokenize: jest.fn(async () => []),
    saveSession: jest.fn(async () => 0),
    loadSession: jest.fn(async () => ({ tokensLoaded: 0 })),
    embed: jest.fn(async () => new Float32Array(512)),
  })),
}));

// Controllable embedder: records lifecycle, can be made to fail its load.
let mockEmbedderLoads = 0;
let mockEmbedderUnloads = 0;
let mockEmbedderLoadResult = true;
let mockEmbedderDimensionRejected = false;
jest.mock('../src/platform/embedder', () => {
  const actual = jest.requireActual('../src/platform/embedder');
  class FakeEmbedder {
    dimensionRejected = false;
    async load() {
      mockEmbedderLoads++;
      return mockEmbedderLoadResult;
    }
    async embed() {
      if (mockEmbedderDimensionRejected) {
        // Mirrors the real Embedder: wrong-dimension probe rejects once and
        // leaves the embedder permanently unusable.
        this.dimensionRejected = true;
        throw new Error('dimension mismatch');
      }
      return new Float32Array(512);
    }
    async unload() {
      mockEmbedderUnloads++;
    }
  }
  return { ...actual, Embedder: FakeEmbedder };
});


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
      // EpisodicStore.initVectorIndex probes sqlite_master for episodic_vec;
      // answer "present" so the embedder is kept.
      if (/sqlite_master/.test(sql)) return { rows: [{ name: 'episodic_vec' }], rowsAffected: 0 };
      if (/FROM embedding_meta/.test(sql)) return { rows: [], rowsAffected: 0 };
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

let runtime: AppRuntime | null = null;

function Probe() {
  runtime = useApp();
  return null;
}

async function settle(): Promise<void> {
  await ReactTestRenderer.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const embeddingInstalled = {
  fileName: EMBEDDING_MODEL.file,
  modelId: EMBEDDING_MODEL.id,
  size: EMBEDDING_MODEL.approxBytes,
  modifiedAt: 0,
};

beforeEach(() => {
  jest.clearAllMocks();
  runtime = null;
  mockEmbedderLoads = 0;
  mockEmbedderUnloads = 0;
  mockEmbedderLoadResult = true;
  mockEmbedderDimensionRejected = false;
  mockRamBytes = 6.8 * GB;
  mockRssBytes = 0.25 * GB;
  mockInstalledModels = [];
});

async function renderApp() {
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
  });
  await settle();
  return tree;
}

test('loads the embedder when installed and charges its budget to memoryHealthy', async () => {
  mockInstalledModels = [embeddingInstalled];
  // Tier 1 device; RSS close enough to the budget that +100 MB crosses it.
  const tier1Budget = mockRamBytes * 0.55;
  mockRssBytes = tier1Budget - EMBEDDER_RSS_BYTES / 2;

  const tree = await renderApp();
  expect(runtime!.ready).toBe(true);
  expect(runtime!.tier.tier).toBe(1);
  expect(mockEmbedderLoads).toBe(1);
  expect(runtime!.memoryHealthy).toBe(false); // rss + embedder budget > tier-1 budget

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
  expect(mockEmbedderUnloads).toBeGreaterThanOrEqual(1);
});

test('a typical tier-1 device stays memory-healthy with the embedder loaded', async () => {
  mockInstalledModels = [embeddingInstalled];
  mockRssBytes = 2.5 * GB; // chat model + runtime

  const tree = await renderApp();
  expect(runtime!.tier.tier).toBe(1);
  expect(runtime!.memoryHealthy).toBe(true);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('no embedder (GGUF missing) leaves startup unchanged with no budget charge', async () => {
  // No models installed at all.
  const tier1Budget = mockRamBytes * 0.55;
  mockRssBytes = tier1Budget - EMBEDDER_RSS_BYTES / 2;
  const tree = await renderApp();

  expect(runtime!.ready).toBe(true);
  expect(mockEmbedderLoads).toBe(0);
  expect(runtime!.memoryHealthy).toBe(true); // legacy check, no embedder budget

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('a failed embedder load falls back to FTS without charging memory', async () => {
  mockInstalledModels = [embeddingInstalled];
  mockEmbedderLoadResult = false;
  const tier1Budget = mockRamBytes * 0.55;
  mockRssBytes = tier1Budget - EMBEDDER_RSS_BYTES / 2;

  const tree = await renderApp();
  expect(runtime!.ready).toBe(true);
  expect(mockEmbedderLoads).toBe(1);
  expect(runtime!.memoryHealthy).toBe(true);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('a dimension-mismatched model is dropped at startup without charging memory', async () => {
  mockInstalledModels = [embeddingInstalled];
  mockEmbedderDimensionRejected = true;
  const tier1Budget = mockRamBytes * 0.55;
  mockRssBytes = tier1Budget - EMBEDDER_RSS_BYTES / 2;

  const tree = await renderApp();
  expect(runtime!.ready).toBe(true);
  // The startup probe rejected the vector size, so the embedder was released
  // and vec recall is off (pure FTS), matching the no-embedder budget.
  expect(mockEmbedderUnloads).toBeGreaterThanOrEqual(1);
  expect(runtime!.memoryHealthy).toBe(true);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});
