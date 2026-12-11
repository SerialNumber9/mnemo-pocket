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

export function subscribeTrimMemory(cb: (level: number) => void): () => void {
  if (!nativeMod) return () => {};
  const emitter = new NativeEventEmitter(nativeMod as any);
  const sub = emitter.addListener('MnemoTrimMemory', (level: unknown) => cb(Number(level)));
  return () => sub.remove();
}
