import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import type { AndroidDeviceSnapshot } from './androidDevice';
import type {
  DownloadEvent,
  DownloadRequest,
  InstalledModel,
  NativeDownloadBridge,
} from './modelDownload';

interface NativeDownloadModule {
  prepareModelsDir(): Promise<string>;
  listModels(): Promise<InstalledModel[]>;
  download(options: DownloadRequest): Promise<DownloadEvent>;
  cancel(downloadId: string): Promise<boolean>;
  deleteModel(fileName: string): Promise<boolean>;
}

const native = NativeModules.MnemoDownload as NativeDownloadModule | undefined;
const emitter = native ? new NativeEventEmitter(native as any) : null;

/** Native bridge used by the download coordinator; throws if the module is absent. */
export const nativeDownloadBridge: NativeDownloadBridge = {
  prepareModelsDir: async () => {
    if (!native) throw new Error('当前设备不支持原生模型下载');
    return native.prepareModelsDir();
  },
  listModels: async () => {
    if (!native) return [];
    return native.listModels();
  },
  download: async (options: DownloadRequest) => {
    if (!native) throw new Error('当前设备不支持原生模型下载');
    return native.download(options);
  },
  cancel: async (downloadId: string) => {
    if (!native) return false;
    return native.cancel(downloadId);
  },
  deleteModel: async (fileName: string) => {
    if (!native) throw new Error('当前设备不支持原生模型下载');
    return native.deleteModel(fileName);
  },
  addListener: (event: string, cb: (event: DownloadEvent) => void) => {
    const sub = emitter?.addListener(event, (value: unknown) => cb(value as DownloadEvent)) ?? { remove: () => {} };
    return { remove: () => sub.remove() };
  },
};

/** Private app directory hint for platforms without the native module. */
export function fallbackModelsDir(device: AndroidDeviceSnapshot | null): string | null {
  if (Platform.OS !== 'android' || device?.modelsDir) return device?.modelsDir ?? null;
  return null;
}
