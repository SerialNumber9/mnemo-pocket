/**
 * AppContext embedder rebind contract.
 *
 * Downloading or deleting the bge GGUF must rebind hybrid recall without
 * reopening memory core or replacing the EpisodicStore instance (orchestrator
 * and dreamer hold it): startup picks the vector leg up from the install list,
 * a download swaps it in place, a deletion disables vectors before the ~100 MB
 * native context is released, and memoryHealthy recovers.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { EMBEDDER_RSS_BYTES, EMBEDDING_MODEL, MODELS, type DeviceTier } from '../src/core/device/tiers';
import { EpisodicStore } from '../src/core/memory/episodicStore';
import type { InstalledModel } from '../src/platform/modelDownload';
import type { Row, SqlDriver } from '../src/core/db/SqlDriver';

jest.setTimeout(15000);

const GB = 1024 ** 3;
const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';
const BGE = EMBEDDING_MODEL.file;
const Q08B = MODELS.q08b.file;

let mockInstalledModels: InstalledModel[] = [];
let mockRssBytes = 0.25 * GB;
// Recording embedder lifecycle through the *real* platform module: every
// Embedder the app creates loads through the (faked native) LlamaEngine.
const mockEmbedderLoads = jest.fn();
const mockEmbedderUnloads = jest.fn();
let mockDeleteCount = 0;

jest.mock('../src/platform/androidDevice', () => ({
  getAndroidDeviceInfo: jest.fn(async () => ({
    totalRamBytes: 6.8 * GB,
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
    download: jest.fn(async (options: { modelId: string; fileName: string; expectedBytes: number }) => ({
      downloadId: `download-${options.modelId}`,
      modelId: options.modelId,
      status: 'done' as const,
      receivedBytes: options.expectedBytes,
      totalBytes: options.expectedBytes,
    })),
    cancel: jest.fn(async () => false),
    deleteModel: jest.fn(async (fileName: string) => {
      mockInstalledModels = mockInstalledModels.filter(m => m.fileName !== fileName);
      mockDeleteCount++;
      return true;
    }),
    addListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

jest.mock('../src/platform/llamaEngine', () => ({
  // One mock factory serves both the chat engine and the embedder's private
  // engine; only embedding: true loads count as embedder lifecycle.
  LlamaEngine: jest.fn().mockImplementation(() => ({
    loaded: false,
    loadedForEmbedding: false,
    load: async function (this: { loadedForEmbedding?: boolean }, opts: { embedding?: boolean }) {
      if (opts.embedding) {
        mockEmbedderLoads();
        this.loadedForEmbedding = true;
      }
      return undefined;
    },
    unload: async function (this: { loadedForEmbedding?: boolean }) {
      if (this.loadedForEmbedding) mockEmbedderUnloads();
      return undefined;
    },
    complete: jest.fn(async () => ({ text: '', promptTokens: 0, predictedTokens: 0, prefillTps: 0, decodeTps: 0 })),
    stop: jest.fn(async () => undefined),
    tokenize: jest.fn(async () => []),
    saveSession: jest.fn(async () => 0),
    loadSession: jest.fn(async () => ({ tokensLoaded: 0 })),
    embed: jest.fn(async () => new Float32Array(512)),
  })),
}));

/** The DownloadableModel shape the hub passes to downloads.start/delete. */
function embeddingDownload() {
  return { ...EMBEDDING_MODEL, role: 'embedding' as const, tiers: [1, 2, 3] as DeviceTier[], label: 'bge' };
}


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
      // answer "present" so the store's vector leg is allowed.
      if (/sqlite_master/.test(sql)) return { rows: [{ name: 'episodic_vec' }], rowsAffected: 0 };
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

// Real EpisodicStore: spy on the prototype so the init-created instance is
// covered without reaching into AppContext internals.
let runtime: AppRuntime | null = null;
let setEmbedderSpy: jest.SpiedFunction<EpisodicStore['setEmbedder']> | null = null;
let disableVectorsSpy: jest.SpiedFunction<EpisodicStore['disableVectors']> | null = null;

function Probe() {
  runtime = useApp();
  return null;
}

async function settle(): Promise<void> {
  await ReactTestRenderer.act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });
}

function installedModel(fileName: string): InstalledModel {
  return { fileName, modelId: fileName, size: 1024, modifiedAt: 0 };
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
  mockRssBytes = 0.25 * GB;
  mockDeleteCount = 0;
  // Spying on the prototype covers the store instance init created.
  setEmbedderSpy = jest.spyOn(EpisodicStore.prototype, 'setEmbedder');
  disableVectorsSpy = jest.spyOn(EpisodicStore.prototype, 'disableVectors');
});

afterEach(() => {
  setEmbedderSpy?.mockRestore();
  disableVectorsSpy?.mockRestore();
  setEmbedderSpy = null;
  disableVectorsSpy = null;
});

test('downloading bge binds vectors in place: same store instance, no memory-core reopen', async () => {
  const tree = await renderApp();
  expect(runtime!.ready).toBe(true);
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);
  expect(mockEmbedderLoads).toHaveBeenCalledTimes(0);
  expect(runtime!.memoryHealthy).toBe(true);
  // Startup without bge: the store was constructed but never given a provider.
  expect(setEmbedderSpy).not.toHaveBeenCalled();

  // The native download settles, then refresh() lists the new file.
  mockInstalledModels = [installedModel(Q08B), installedModel(BGE)];
  await ReactTestRenderer.act(async () => {
    await runtime!.downloads!.start(embeddingDownload());
  });
  await settle();

  expect(mockEmbedderLoads).toHaveBeenCalledTimes(1);
  expect(setEmbedderSpy).toHaveBeenCalledTimes(1);
  expect(setEmbedderSpy).toHaveBeenCalledWith(expect.any(Function));
  // setEmbedder resolves true once the source check passed.
  await expect(setEmbedderSpy!.mock.results[0]!.value).resolves.toBe(true);
  // The rebind disabled the (never-enabled) vector leg once before loading,
  // and did not replace the store: only one `this` across both calls.
  expect(disableVectorsSpy).toHaveBeenCalledTimes(1);
  expect(setEmbedderSpy!.mock.contexts[0]).toBe(disableVectorsSpy!.mock.contexts[0]);
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);
  expect(runtime!.memoryHealthy).toBe(true);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
  expect(mockEmbedderUnloads).toHaveBeenCalledTimes(1);
});

test('deleting a loaded bge disables vectors before unloading and recovers memoryHealthy', async () => {
  // A tier-1 device right at the edge so the embedder budget flips the flag.
  mockInstalledModels = [installedModel(BGE)];
  const tier1Budget = 6.8 * GB * 0.55;
  mockRssBytes = tier1Budget - EMBEDDER_RSS_BYTES / 2;

  const tree = await renderApp();
  expect(mockEmbedderLoads).toHaveBeenCalledTimes(1);
  expect(runtime!.memoryHealthy).toBe(false); // rss + embedder budget over budget
  expect(setEmbedderSpy).toHaveBeenCalledTimes(1);

  const loadsBefore = mockEmbedderLoads.mock.calls.length;
  const deletesBefore = mockDeleteCount;
  await ReactTestRenderer.act(async () => {
    await runtime!.downloads!.delete(embeddingDownload());
  });
  await settle();

  // disableVectors happened (once) and no reload followed the deletion.
  expect(disableVectorsSpy).toHaveBeenCalledTimes(1);
  expect(mockEmbedderLoads.mock.calls.length).toBe(loadsBefore);
  expect(mockEmbedderUnloads).toHaveBeenCalledTimes(1);
  expect(mockDeleteCount).toBe(deletesBefore + 1);
  expect(runtime!.memoryHealthy).toBe(true); // embedderRssBytes back to 0
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);
  // A deletion never re-invokes setEmbedder; the store stays disabled.
  expect(setEmbedderSpy).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('without an embedding model installed no embedder is created (unchanged behaviour)', async () => {
  const tree = await renderApp();
  expect(runtime!.ready).toBe(true);
  expect(mockEmbedderLoads).toHaveBeenCalledTimes(0);
  expect(setEmbedderSpy).not.toHaveBeenCalled();
  expect(disableVectorsSpy).not.toHaveBeenCalled();
  expect(runtime!.memoryHealthy).toBe(true);
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
  // No embedder was ever created, so no embedding-engine unload can fire.
  expect(mockEmbedderUnloads.mock.calls.length).toBe(0);
});
