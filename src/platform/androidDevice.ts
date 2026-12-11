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
      getRssBytes?(): Promise<number>;
    }
  | undefined;

export async function getAndroidDeviceInfo(): Promise<AndroidDeviceSnapshot> {
  if (!nativeMod?.getDeviceInfo) return FALLBACK;
  try {
    return await nativeMod.getDeviceInfo();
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
 * Prefers the lightweight `getRssBytes` method. Older native builds only expose
 * `getDeviceInfo`, so this falls back to that snapshot's `rssBytes` (a full
 * device-info read, but the same number). Returns `null` when neither path
 * yields a finite, strictly-positive byte count — non-Android runtimes, mocks,
 * failures, or `Debug.getPss()` reporting 0 for a non-debuggable process.
 * Callers must treat `null` as "unknown" and keep their previous value.
 */
export async function getAndroidRssBytes(): Promise<number | null> {
  const valid = (bytes: unknown): bytes is number =>
    typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0;

  if (nativeMod?.getRssBytes) {
    try {
      const bytes = await nativeMod.getRssBytes();
      return valid(bytes) ? bytes : null;
    } catch {
      return null;
    }
  }

  // Backward compatibility: an older native module without `getRssBytes`.
  if (nativeMod?.getDeviceInfo) {
    try {
      const snapshot = await nativeMod.getDeviceInfo();
      return valid(snapshot?.rssBytes) ? snapshot.rssBytes : null;
    } catch {
      return null;
    }
  }

  return null;
}

export function subscribeTrimMemory(cb: (level: number) => void): () => void {
  if (!nativeMod) return () => {};
  const emitter = new NativeEventEmitter(nativeMod as any);
  const sub = emitter.addListener('MnemoTrimMemory', (level: unknown) => cb(Number(level)));
  return () => sub.remove();
}
