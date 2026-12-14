import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import {
  DEFAULT_ANDROID_MODELS_DIR,
  getFreeDiskBytes,
  type AndroidDeviceSnapshot,
} from './androidDevice';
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
  importLocalGguf?(): Promise<InstalledModel | null>;
  pickTextDocument?(): Promise<{ fileName: string; content: string } | null>;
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
  getFreeDiskBytes: async (path: string) => getFreeDiskBytes(path),
  importLocalGguf: async () => {
    if (!native?.importLocalGguf) throw new Error('当前设备不支持导入本地 GGUF 模型');
    return native.importLocalGguf();
  },
};

/**
 * Private app directory hint used when the native module cannot report it.
 *
 * Android always resolves to a non-empty app-private path: the snapshot value
 * when it is present and non-blank, otherwise the documented default
 * (`filesDir/models`). Other platforms have no Android app-private directory,
 * so they resolve to `null` and the caller must fail closed.
 *
 * `platform` is injectable (defaulting to `Platform.OS`) so the fallback is
 * deterministic and unit-testable without swapping the RN runtime.
 */
export async function pickPersonaDocument(): Promise<{ fileName: string; content: string } | null> {
  if (!native?.pickTextDocument) {
    throw new Error('当前设备不支持本地文档选择');
  }
  return native.pickTextDocument();
}

export function fallbackModelsDir(
  device: AndroidDeviceSnapshot | null,
  platform: string = Platform.OS,
): string | null {
  if (platform !== 'android') return null;
  const modelsDir = device?.modelsDir?.trim();
  return modelsDir ? modelsDir : DEFAULT_ANDROID_MODELS_DIR;
}
