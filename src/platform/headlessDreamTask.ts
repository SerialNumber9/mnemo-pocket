/**
 * Headless dream entry point, registered as the `MnemoDream` task in index.js.
 *
 * This module is imported at App startup (the registration is permanent), so
 * every heavy dependency — op-sqlite, llama.rn, the embedder, the download
 * bridge — is required *inside* the run function, after the kill switch. With
 * `HEADLESS_DREAM_ENABLED === false` a normal App launch never even loads them.
 *
 * The function must never reject: `AppRegistryImpl.startHeadlessTask` only
 * notifies native `notifyTaskFinished` when the task promise resolves (a
 * non-HeadlessJsTaskError rejection hits neither the success nor the retry
 * branch), which would leave the wake lock and the service alive forever.
 */
import { runHeadlessDream, type HeadlessDreamResult } from '../core/extraction/headlessDream';
import type { TierProfile } from '../core/device/tiers';
import type { PowerState } from '../core/runtime/resourceMutex';
import { beginHeadlessRuntime, getAppDreamRuntime } from './dreamRuntime';
import type { EngineBindingOptions, EngineModelPaths } from './engineBinding';

/**
 * JS-side kill switch. Must be flipped together with `DreamScheduler.ENABLED`
 * in Kotlin; there is no cross-language single source of truth (docs §6).
 */
export const HEADLESS_DREAM_ENABLED = false;

/** Database the read-only backlog probe opens; the same file AppProvider owns. */
const MEMORY_DB_NAME = 'memory_core.db';

/** Fields of the device snapshot the binding needs; kept minimal for tests. */
export interface HeadlessBindingDevice {
  gpuAccel: boolean;
}

/**
 * The one GGUF file a headless cycle loads: the background model, falling back
 * to the foreground one (Tier 1 shares a single file; and if only the
 * foreground file is installed, that is the only model there is).
 *
 * Single source of truth for both the model gate (`hasModel`) and the binding
 * below. Keeping the rule in one place is deliberate: when it lived in two,
 * the gate opened on the background file while the engine loaded the
 * foreground one on Tier 2/3.
 */
export function headlessModelFile(paths: EngineModelPaths): string | null {
  return paths.background ?? paths.foreground;
}

/**
 * Builds the engine binding for the headless cycle.
 *
 * `bindEngineModels` picks the file to load from its **2nd argument**
 * (`paths.foreground ?? paths.background`), not from the 4th. Headless has no
 * foreground model, so the binding passed as that 2nd argument must point
 * `foreground` at `headlessModelFile(paths)` — otherwise a Tier 2/3 device
 * with both files installed would load the heavier foreground GGUF. Passing
 * the same object as the 4th argument keeps `opts` in sync with what is
 * actually loaded.
 *
 * Pure and native-free so the selection rule is unit-testable.
 */
export function headlessBinding(
  paths: EngineModelPaths,
  device: HeadlessBindingDevice,
  tier: TierProfile,
): EngineBindingOptions {
  const file = headlessModelFile(paths);
  if (!file) throw new Error('no headless model file resolved');
  return {
    ...paths,
    foreground: file,
    background: file,
    gpu: device.gpuAccel,
    tier,
    deviceTier: tier.tier,
  };
}

/**
 * Read-only backlog probe: does any unextracted message exist for the default
 * persona?
 *
 * Opens its own short-lived read-only connection with `failOnCreate` so a
 * missing DB never gets created here, then closes it before the lock-holding
 * path opens the shared driver. Two connections must not race on the same
 * decision, hence the strict close-before-return below (including on error).
 *
 * A WAL database that needs recovery can refuse a read-only open; that is a
 * probe failure like any other and the caller treats it as "no backlog", with
 * a warning — silently skipping would hide a permanent no-op.
 */
async function probeBacklogReadOnly(): Promise<boolean> {
  // Lazy: only a headless run that passed the gate and the case-A check loads
  // op-sqlite (index.js imports this module at startup).
  const { open } = require('@op-engineering/op-sqlite') as typeof import('@op-engineering/op-sqlite');
  const { DEFAULT_PERSONA_ID } = require('../core/memory/personaStore') as typeof import('../core/memory/personaStore');

  const db = open({ name: MEMORY_DB_NAME, readOnly: true, failOnCreate: true });
  try {
    // idx_msg_persona (persona_id, created_at) serves this prefix.
    const res = await db.execute(
      'SELECT 1 FROM messages WHERE persona_id = ? AND extracted = 0 LIMIT 1',
      [DEFAULT_PERSONA_ID],
    );
    return res.rows.length > 0;
  } finally {
    db.close();
  }
}

/**
 * Power read for headless, fail-closed.
 *
 * Deliberately bypasses `getAndroidPowerState()`: that helper returns
 * "charging, 100%" on any error (androidDevice.ts), which is fine while a user
 * is watching but would disable the battery gate for exactly the unattended
 * case it exists for. Here an absent module or a throw propagates so the
 * decision layer records `low_battery`.
 */
async function readPowerFailClosed(): Promise<PowerState> {
  const { NativeModules } = require('react-native') as typeof import('react-native');
  const nativeMod = NativeModules.MnemoDevice as
    | { getPowerState?: () => Promise<PowerState> }
    | undefined;
  if (!nativeMod?.getPowerState) {
    throw new Error('MnemoDevice.getPowerState is unavailable');
  }
  return nativeMod.getPowerState();
}

/**
 * Runs one dream cycle with a runtime built from scratch: no React tree exists
 * in this process, so there is no AppContext store to reuse.
 */
async function runCycleFromScratch(power: PowerState) {
  // All heavy requires stay inside this function (see the module comment).
  const { openMemoryCore } = require('./opSqliteDriver') as typeof import('./opSqliteDriver');
  const { LlamaEngine } = require('./llamaEngine') as typeof import('./llamaEngine');
  const { getAndroidDeviceInfo } = require('./androidDevice') as typeof import('./androidDevice');
  const { resolveEnginePaths, bindEngineModels } = require('./engineBinding') as typeof import('./engineBinding');
  const { createEmbedderFn, disposeEmbedder, Embedder, loadEmbedderIfPresent } =
    require('./embedder') as typeof import('./embedder');
  const { nativeDownloadBridge } = require('./modelDownloadBridge') as typeof import('./modelDownloadBridge');
  const { profileDevice } = require('../core/device/tiers') as typeof import('../core/device/tiers');
  const { DEFAULT_PERSONA_ID } = require('../core/memory/personaStore') as typeof import('../core/memory/personaStore');
  const { MessageStore } = require('../core/memory/messageStore') as typeof import('../core/memory/messageStore');
  const { FactStore } = require('../core/memory/factStore') as typeof import('../core/memory/factStore');
  const { EpisodicStore } = require('../core/memory/episodicStore') as typeof import('../core/memory/episodicStore');
  const { TriggerStore } = require('../core/memory/triggerStore') as typeof import('../core/memory/triggerStore');
  const { BackgroundDreamer } = require('../core/extraction/dreamer') as typeof import('../core/extraction/dreamer');
  const { ResourceMutex } = require('../core/runtime/resourceMutex') as typeof import('../core/runtime/resourceMutex');

  const device = await getAndroidDeviceInfo();
  const modelsDir = device.modelsDir;
  const tier = profileDevice(device);

  const installed = await nativeDownloadBridge.listModels();
  const paths = resolveEnginePaths(installed.map(m => m.fileName), tier);
  // Headless only ever loads the background GGUF; throws when neither path
  // exists (the model gate upstream already rejected that case).
  const binding = headlessBinding(paths, device, tier);

  const engine = new LlamaEngine();
  const embedder = await loadEmbedderIfPresent(
    modelsDir,
    installed.map(m => m.fileName),
    tier,
    () => new Embedder(),
  );
  if (!embedder) {
    console.warn('[headlessDream] no embedding GGUF; vector recall disabled (pure FTS)');
  }

  try {
    // The shared memory driver: AppProvider may have opened it already and will
    // own it again when the user launches the App in this same process, so this
    // path must never close it.
    const db = await openMemoryCore();
    // No embedder: behave exactly like `vec: false` (pure FTS) rather than
    // constructing a vec-capable store with no provider.
    const episodic = new EpisodicStore(db, { vec: !!embedder });
    if (embedder) {
      const vecReady = await episodic.setEmbedder(createEmbedderFn(embedder));
      if (!vecReady) {
        episodic.disableVectors();
        console.warn('[headlessDream] vector index unusable; pure FTS');
      }
    }

    const mutex = new ResourceMutex();
    mutex.setPhase('background');

    // The same object is both the path source (2nd arg — this is what selects
    // the loaded file) and the load options (4th arg). Passing the original
    // `paths` as the 2nd arg would load the foreground GGUF on Tier 2/3.
    await bindEngineModels(engine, binding, modelsDir, binding);

    const dreamer = new BackgroundDreamer({
      db,
      messages: new MessageStore(db),
      facts: new FactStore(db),
      episodic,
      triggers: new TriggerStore(db),
      engine,
      mutex,
    });
    // force: a fresh mutex's backgroundSince is "now", so the 60s grace would
    // reject every run. There is no foreground competitor here, and the
    // battery gate was already applied in the decision layer.
    return await dreamer.run(DEFAULT_PERSONA_ID, power, { force: true });
  } finally {
    // Awaited before returning: the caller's own `finally` releases the
    // headless gate, and App init waits on that gate before loading its own
    // engine. Releasing it while the native context is still being freed would
    // allow two models in RAM on the very device tier this exists to protect.
    try {
      await engine.unload();
    } catch {
      // Ignore: the cycle's own result (or error) already stands.
    }
    if (embedder) await disposeEmbedder(embedder);
  }
}

/**
 * The registered headless task body. Resolves (never rejects) in every case;
 * failures are warnings so the native side always receives its finish.
 */
export async function runHeadlessDreamTask(): Promise<void> {
  try {
    if (!HEADLESS_DREAM_ENABLED) return;

    const result: HeadlessDreamResult = await runHeadlessDream({
      enabled: HEADLESS_DREAM_ENABLED,
      beginHeadlessRuntime,
      isAppRuntimePresent: () => getAppDreamRuntime() !== null,
      probeBacklog: probeBacklogReadOnly,
      hasModel: async () => {
        const { nativeDownloadBridge } = require('./modelDownloadBridge') as typeof import('./modelDownloadBridge');
        const { resolveEnginePaths } = require('./engineBinding') as typeof import('./engineBinding');
        const { getAndroidDeviceInfo } = require('./androidDevice') as typeof import('./androidDevice');
        const { profileDevice } = require('../core/device/tiers') as typeof import('../core/device/tiers');
        const device = await getAndroidDeviceInfo();
        const installed = await nativeDownloadBridge.listModels();
        const paths = resolveEnginePaths(installed.map(m => m.fileName), profileDevice(device));
        // Same rule the cycle binds with — never re-implement it inline.
        return headlessModelFile(paths) !== null;
      },
      readPower: readPowerFailClosed,
      runCycle: runCycleFromScratch,
      log: (message, error) => console.warn(message, error),
    });

    console.info(`[headlessDream] ${result.reason}`);
  } catch (e) {
    // Never reject: see the module comment (native would never get `finish`).
    console.warn('[headlessDream] task failed', e);
  }
}
