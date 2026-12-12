import { NativeEventEmitter, NativeModules } from 'react-native';
import type { DeviceInfo } from '../core/device/tiers';
import type { PowerState } from '../core/runtime/resourceMutex';

export type RssSource = 'activity_manager' | 'debug_pss' | 'none';

export interface RssReading {
  bytes: number;
  source: RssSource;
}

export const RSS_SOURCE_LABELS: Record<RssSource, string> = {
  activity_manager: '系统统计',
  debug_pss: '调试接口',
  none: '未知',
};

export function normalizeRssSource(v: unknown): RssSource {
  return v === 'activity_manager' || v === 'debug_pss' ? v : 'none';
}

export interface AndroidDeviceSnapshot extends DeviceInfo {
  availRamBytes: number;
  rssBytes: number;
  rssSource?: RssSource;
  modelsDir: string;
  snapshotsDir: string;
}

const GB = 1024 ** 3;

/** Documented app-private models directory (`Context.filesDir/models`). */
export const DEFAULT_ANDROID_MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';

const FALLBACK: AndroidDeviceSnapshot = {
  totalRamBytes: 12 * GB,
  availRamBytes: 6 * GB,
  rssBytes: 0, // Without a native reading the UI must show unknown.
  gpuAccel: true,
  modelsDir: DEFAULT_ANDROID_MODELS_DIR,
  snapshotsDir: '/data/user/0/com.mnemopocket/files/kv_snapshots',
};

const nativeMod = NativeModules.MnemoDevice as
  | {
      getDeviceInfo(): Promise<AndroidDeviceSnapshot>;
      getPowerState(): Promise<PowerState>;
      getFreeSpace?(path: string): Promise<number>;
      getRssReading?(): Promise<RssReading>;
      getProcessRss?(): Promise<number>;
      getRssBytes?(): Promise<number>;
    }
  | undefined;

export async function getAndroidDeviceInfo(): Promise<AndroidDeviceSnapshot> {
  let snapshot: AndroidDeviceSnapshot;
  try {
    snapshot = (await nativeMod?.getDeviceInfo?.()) ?? FALLBACK;
  } catch {
    snapshot = FALLBACK;
  }
  return { ...snapshot, rssSource: normalizeRssSource(snapshot.rssSource) };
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

function validRssReading(bytes: unknown, source?: unknown): RssReading | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  return { bytes, source: normalizeRssSource(source) };
}

/**
 * Read bytes and source from a single probe for the foreground sampler.
 *
 * Native code already handles the Debug fallback. Try older entry points only
 * when the newer one is missing, so a failed sample stays unknown and the
 * sampler keeps its previous value.
 */
export async function getAndroidRssReading(): Promise<RssReading | null> {
  try {
    if (nativeMod?.getRssReading) {
      const { bytes, source } = await nativeMod.getRssReading();
      return validRssReading(bytes, source);
    }
    if (nativeMod?.getProcessRss) return validRssReading(await nativeMod.getProcessRss());
    if (nativeMod?.getRssBytes) return validRssReading(await nativeMod.getRssBytes());
    const snapshot = await nativeMod?.getDeviceInfo?.();
    return validRssReading(snapshot?.rssBytes, snapshot?.rssSource);
  } catch {
    return null;
  }
}

export async function getAndroidRssBytes(): Promise<number | null> {
  return (await getAndroidRssReading())?.bytes ?? null;
}

export function subscribeTrimMemory(cb: (level: number) => void): () => void {
  if (!nativeMod) return () => {};
  const emitter = new NativeEventEmitter(nativeMod as any);
  const sub = emitter.addListener('MnemoTrimMemory', (level: unknown) => cb(Number(level)));
  return () => sub.remove();
}
