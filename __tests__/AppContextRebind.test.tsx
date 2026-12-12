/**
 * @format
 *
 * Contract: finishing a download or deleting a model must re-evaluate the
 * engine binding without restarting the app or reopening memory core.
 *
 * - A download that adds this tier's foreground/background/embedding GGUF
 *   hot-binds the real engine under the mutex.
 * - Deleting the currently loaded foreground drops back to the mock, unloads
 *   the native context, and disables the dreamer's swap hooks.
 * - Deleting an unrelated file leaves the current binding untouched.
 * - A successful rebind rebuilds the dreamer's background hooks for the new
 *   paths (the dreamer dereferences them through a ref).
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { MODELS, modelsForTier } from '../src/core/device/tiers';
import * as engineBinding from '../src/platform/engineBinding';
import type { InstalledModel } from '../src/platform/modelDownload';
import type { Row, SqlDriver } from '../src/core/db/SqlDriver';

jest.setTimeout(15000);

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';
const Q4B = MODELS.q4b.file;
const Q2B = MODELS.q2b.file;
const Q08B = MODELS.q08b.file;

let mockInstalledModels: InstalledModel[] = [];
let mockDownloadError: Error | null = null;

const mockLoad = jest.fn(async (_opts: { modelPath: string }) => undefined);
const mockUnload = jest.fn(async () => undefined);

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
    download: jest.fn(async (options: { modelId: string; fileName: string; expectedBytes: number }) => {
      if (mockDownloadError) throw mockDownloadError;
      return {
        downloadId: `download-${options.modelId}`,
        modelId: options.modelId,
        status: 'done' as const,
        receivedBytes: options.expectedBytes,
        totalBytes: options.expectedBytes,
      };
    }),
    cancel: jest.fn(async () => false),
    deleteModel: jest.fn(async (fileName: string) => {
      mockInstalledModels = mockInstalledModels.filter(m => m.fileName !== fileName);
      return true;
    }),
    addListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

jest.mock('../src/platform/llamaEngine', () => ({
  LlamaEngine: jest.fn().mockImplementation(() => ({
    loaded: false,
    load: mockLoad,
    unload: mockUnload,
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

let runtime: AppRuntime | null = null;

function Probe() {
  runtime = useApp();
  return null;
}

async function flush(ticks = 30): Promise<void> {
  await ReactTestRenderer.act(async () => {
    for (let i = 0; i < ticks; i++) await Promise.resolve();
  });
}

function installed(fileName: string): InstalledModel {
  return { fileName, modelId: fileName, size: 1024, modifiedAt: 0 };
}

function downloadable(fileName: string) {
  const found = modelsForTier(3).find(m => m.file === fileName);
  if (!found) throw new Error(`No downloadable model for ${fileName}`);
  return found;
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
  await flush();
  await flush();
  return tree;
}

beforeEach(() => {
  jest.clearAllMocks();
  runtime = null;
  mockInstalledModels = [];
  mockDownloadError = null;
});

test('a completed download hot-binds the real engine without reopening memory core', async () => {
  const tree = await renderApp();
  expect(runtime).not.toBeNull();
  expect(runtime!.usingMockEngine).toBe(true);
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);
  expect(mockLoad).not.toHaveBeenCalled();

  // The native download completes, then refresh() lists the new file.
  mockInstalledModels = [installed(Q4B), installed(Q2B)];
  await ReactTestRenderer.act(async () => {
    await runtime!.downloads!.start(downloadable(Q4B));
  });
  await flush();

  expect(runtime!.usingMockEngine).toBe(false);
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);
  expect(mockLoad).toHaveBeenCalledTimes(1);
  expect(mockLoad.mock.calls[0]?.[0].modelPath).toBe(`${MODELS_DIR}/${Q4B}`);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('deleting the loaded foreground falls back to the mock and unloads the native context', async () => {
  mockInstalledModels = [installed(Q4B), installed(Q2B)];
  const tree = await renderApp();
  expect(runtime!.usingMockEngine).toBe(false);
  expect(mockLoad).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    await runtime!.downloads!.delete(downloadable(Q4B));
  });
  await flush();

  // The facade already points at the mock, so even if the unload below is
  // deferred the deleted file can never be used again.
  expect(runtime!.usingMockEngine).toBe(true);
  expect(mockUnload).toHaveBeenCalled();
  // Memory core was opened once at startup and never reopened by the deletion.
  expect(mockOpenMemoryCore).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('deleting a model outside the active tier leaves the current binding untouched', async () => {
  mockInstalledModels = [installed(Q4B), installed(Q2B), installed(Q08B)];
  const tree = await renderApp();
  expect(runtime!.usingMockEngine).toBe(false);
  expect(mockLoad).toHaveBeenCalledTimes(1);

  // Tier 3's foreground is Q4B and its background is Q2B, so Q08B does not
  // participate in this tier's binding.
  await ReactTestRenderer.act(async () => {
    await runtime!.downloads!.delete(downloadable(Q08B));
  });
  await flush();

  expect(runtime!.usingMockEngine).toBe(false);
  expect(mockLoad).toHaveBeenCalledTimes(1);
  expect(mockUnload).not.toHaveBeenCalled();

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('a background or embedding download rebuilds hooks without reloading the foreground', async () => {
  const hooksSpy = jest.spyOn(engineBinding, 'createBackgroundModelHooks');

  // Tier 3 foreground bound; no background GGUF yet, so no swap hooks exist.
  mockInstalledModels = [installed(Q4B)];
  const tree = await renderApp();
  expect(runtime!.usingMockEngine).toBe(false);
  expect(mockLoad).toHaveBeenCalledTimes(1);
  // Startup still consults the factory, but with no background file it binds
  // no hooks (undefined).
  const baselineCalls = hooksSpy.mock.calls.length;
  expect(hooksSpy.mock.results.every(r => r.value === undefined)).toBe(true);

  mockInstalledModels = [installed(Q4B), installed(Q2B)];
  await ReactTestRenderer.act(async () => {
    await runtime!.downloads!.start(downloadable(Q2B));
  });
  await flush();

  expect(runtime!.usingMockEngine).toBe(false);
  // Foreground stayed loaded; only the hooks were rebuilt for the new background.
  expect(mockLoad).toHaveBeenCalledTimes(1);
  expect(hooksSpy).toHaveBeenCalledTimes(baselineCalls + 1);
  const rebuilt = hooksSpy.mock.calls[baselineCalls]!;
  expect(rebuilt[1].background).toBe(Q2B);
  expect(hooksSpy.mock.results[baselineCalls]?.value).toBeDefined();

  hooksSpy.mockRestore();
  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

test('rebinding rebuilds the background hooks against the newly bound paths', async () => {
  const hooksSpy = jest.spyOn(engineBinding, 'createBackgroundModelHooks');

  // Only a background GGUF exists, so startup stays on the mock.
  mockInstalledModels = [installed(Q2B)];
  const tree = await renderApp();
  expect(runtime!.usingMockEngine).toBe(true);
  expect(hooksSpy).not.toHaveBeenCalled();

  mockInstalledModels = [installed(Q2B), installed(Q4B)];
  await ReactTestRenderer.act(async () => {
    await runtime!.downloads!.start(downloadable(Q4B));
  });
  await flush();

  expect(runtime!.usingMockEngine).toBe(false);
  expect(hooksSpy).toHaveBeenCalledTimes(1);
  const [engineArg, pathsArg] = hooksSpy.mock.calls[0]!;
  // The hooks were rebuilt against the real (mock-backed) engine, not the mock engine.
  expect((engineArg as { load: unknown }).load).toBe(mockLoad);
  expect(pathsArg.foreground).toBe(Q4B);
  expect(pathsArg.background).toBe(Q2B);

  // The rebuilt hooks themselves point at the new background path.
  const hooks = hooksSpy.mock.results[0]?.value;
  expect(hooks).toBeDefined();
  await ReactTestRenderer.act(async () => {
    await hooks!.prepare();
    await hooks!.release();
  });
  const prepared = mockLoad.mock.calls.map(c => c[0].modelPath as string);
  expect(prepared).toContain(`${MODELS_DIR}/${Q2B}`);
  expect(prepared[prepared.length - 1]).toBe(`${MODELS_DIR}/${Q4B}`);

  hooksSpy.mockRestore();
  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});
