import { NativeEventEmitter, NativeModules } from 'react-native';
import type { DeviceInfo } from '../core/device/tiers';
import type { PowerState } from '../core/runtime/resourceMutex';

export interface AndroidDeviceSnapshot extends DeviceInfo {
  availRamBytes: number;
  rssBytes: number;
  modelsDir: string;
  snapshotsDir: string;
}

const GB = 1024 ** 3;

/** Documented app-private models directory (`Context.filesDir/models`). */
export const DEFAULT_ANDROID_MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

const FALLBACK: AndroidDeviceSnapshot = {
  totalRamBytes: 12 * GB,
  availRamBytes: 6 * GB,
  rssBytes: 0.25 * GB,
  gpuAccel: true,
  modelsDir: DEFAULT_ANDROID_MODELS_DIR,
  snapshotsDir: '/data/user/0/com.mnemopocket/files/kv_snapshots',
};

const nativeMod = NativeModules.MnemoDevice as
  | {
      getDeviceInfo(): Promise<AndroidDeviceSnapshot>;
      getPowerState(): Promise<PowerState>;
      getFreeSpace?(path: string): Promise<number>;
      getProcessRss?(): Promise<number>;
      getRssBytes?(): Promise<number>;
    }
  | undefined;

function validRssBytes(bytes: unknown): number | null {
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

export async function getAndroidDeviceInfo(): Promise<AndroidDeviceSnapshot> {
  if (!nativeMod?.getDeviceInfo) return FALLBACK;
  try {
    const snapshot = await nativeMod.getDeviceInfo();
    // Only startup lacks a previous sample. Keep the rest of the real device profile.
    return validRssBytes(snapshot.rssBytes) === null
      ? { ...snapshot, rssBytes: FALLBACK.rssBytes }
      : snapshot;
  } catch {
    return FALLBACK;
  }
}

export async function getAndroidPowerState(): Promise<PowerState> {
  if (!nativeMod?.getPowerState) return { charging: true, batteryLevel: 1.0 };
  try {
    return await nativeMod.getPowerState();
  } catch {
    return { charging: true, batteryLevel: 1.0 };
  }
}

/**
 * Free bytes on the volume holding `path` (e.g. the models directory).
 *
 * Returns `null` when the native module or `getFreeSpace` is unavailable (non-
 * Android runtimes, older builds, mocks) or when the call fails. Callers must
 * treat `null` as "unknown" and skip the check rather than fail the download.
 */
export async function getFreeDiskBytes(path: string): Promise<number | null> {
  if (!nativeMod?.getFreeSpace) return null;
  try {
    const bytes = await nativeMod.getFreeSpace(path);
    return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0
      ? bytes
      : null;
  } catch {
    return null;
  }
}

/**
 * Current process RSS in bytes, for the periodic foreground sampler.
 *
 * Native code already handles the Debug fallback. Try older entry points only
 * when the newer one is missing, so a failed sample stays unknown and the
 * sampler keeps its previous value.
 */
export async function getAndroidRssBytes(): Promise<number | null> {
  try {
    if (nativeMod?.getProcessRss) return validRssBytes(await nativeMod.getProcessRss());
    if (nativeMod?.getRssBytes) return validRssBytes(await nativeMod.getRssBytes());
    const snapshot = await nativeMod?.getDeviceInfo?.();
    return validRssBytes(snapshot?.rssBytes);
  } catch {
    return null;
  }
}

export function subscribeTrimMemory(cb: (level: number) => void): () => void {
  if (!nativeMod) return () => {};
  const emitter = new NativeEventEmitter(nativeMod as any);
  const sub = emitter.addListener('MnemoTrimMemory', (level: unknown) => cb(Number(level)));
  return () => sub.remove();
}
