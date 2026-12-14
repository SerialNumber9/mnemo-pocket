import {
  modelRepo,
  TIERS,
  type DeviceTier,
  type DownloadableModel,
  modelsForTier,
} from '../core/device/tiers';
import {
  DEFAULT_DOWNLOAD_MIRROR,
  EMBEDDING_MODEL,
  hfDownloadUrl,
  localModelPath,
  type DownloadMirrorId,
} from './modelManager';

export type { DownloadableModel } from '../core/device/tiers';

export type DownloadStatus = 'idle' | 'downloading' | 'done' | 'error' | 'cancelled';

export interface DownloadState {
  modelId: string;
  fileName: string;
  status: DownloadStatus;
  receivedBytes: number;
  totalBytes: number;
  error?: string;
}

export interface InstalledModel {
  fileName: string;
  modelId: string;
  size: number;
  modifiedAt: number;
}

export interface DownloadRequest {
  modelId: string;
  fileName: string;
  url: string;
  expectedBytes: number;
  sha256?: string;
  etag?: string;
  chunkBytes?: number;
}

export interface DownloadEvent {
  downloadId: string;
  modelId: string;
  status: 'downloading' | 'done';
  receivedBytes: number;
  totalBytes: number;
}

export interface NativeDownloadBridge {
  prepareModelsDir(): Promise<string>;
  listModels(): Promise<InstalledModel[]>;
  download(options: DownloadRequest): Promise<DownloadEvent>;
  cancel(downloadId: string): Promise<boolean>;
  deleteModel(fileName: string): Promise<boolean>;
  addListener(event: string, cb: (event: DownloadEvent) => void): { remove(): void };
  /** Free bytes for `path`, or null when unknown (skips the pre-download check). */
  getFreeDiskBytes?(path: string): Promise<number | null>;
  /** Opens system picker on Android and copies a user-selected .gguf into files/models. */
  importLocalGguf?(): Promise<InstalledModel | null>;
}

export interface DownloadCoordinatorDeps {
  bridge: NativeDownloadBridge;
  modelsDir: string;
  downloadableModels?: DownloadableModel[];
  tier?: DeviceTier;
}

/**
 * Headroom kept free beyond the model's own size: the downloader writes
 * `<file>.part` before renaming, and the OS/other apps need breathing room.
 */
export const SAFETY_MARGIN_BYTES = 512 * 1024 * 1024;

const MB = 1024 ** 2;

/** Human-readable shortfall message shown in the model hub. */
export function insufficientSpaceMessage(requiredBytes: number, freeBytes: number): string {
  return `磁盘空间不足：需要约 ${Math.ceil(requiredBytes / MB)} MB，可用 ${Math.floor(
    freeBytes / MB,
  )} MB`;
}

/** Only app-private /data/<pkg>/files/models is accepted (never /data/local/tmp). */
export function isPrivateModelsDir(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized.startsWith('/data/')) return false;
  if (normalized.startsWith('/data/local/tmp')) return false;
  return /(?:^|\/)files\/models$/.test(normalized);
}

export function assertPrivateModelsDir(path: string): string {
  if (!isPrivateModelsDir(path)) {
    throw new Error('模型目录必须是应用私有 files/models 目录');
  }
  return path;
}

export function progressRatio(received: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(1, received / total));
}

function normalizedEtag(value: string | undefined): string {
  return value?.trim().replace(/^W\//, '').replace(/^"/, '').replace(/"$/, '').toLowerCase() ?? '';
}

/** Pure integrity check mirroring the native bridge, also used in unit tests. */
export function validateDownload(
  file: { size: number; sha256?: string },
  expected: { size: number; sha256?: string; etag?: string },
  responseEtag?: string,
): boolean {
  if (file.size <= 0) return false;
  if (expected.size > 0 && file.size !== expected.size) return false;
  if (expected.sha256) return file.sha256?.toLowerCase() === expected.sha256.toLowerCase();
  if (expected.etag && responseEtag) {
    return normalizedEtag(expected.etag) === normalizedEtag(responseEtag);
  }
  return true;
}

export function downloadRequestFor(
  model: DownloadableModel,
  etag?: string,
  mirror: DownloadMirrorId = DEFAULT_DOWNLOAD_MIRROR,
): DownloadRequest {
  return {
    modelId: model.id,
    fileName: model.file,
    url: hfDownloadUrl(model, modelRepo(model), mirror),
    expectedBytes: model.approxBytes,
    sha256: model.sha256,
    etag,
    chunkBytes: 1024 * 1024,
  };
}

/** Required models for a device tier: foreground + background (if distinct) + embedding. */
export function requiredModelsForTier(tier: DeviceTier): DownloadableModel[] {
  const profile = TIERS[tier];
  const ids = new Set<string>([
    profile.foreground.id,
    profile.background.id,
    EMBEDDING_MODEL.id,
  ]);
  return allDownloadableModels().filter(m => ids.has(m.id));
}

export class CancelRequestedError extends Error {
  constructor() {
    super('Download cancelled');
    this.name = 'CancelRequestedError';
  }
}

interface DownloadAttempt {
  // The disk probe runs before the new state is visible to subscribers.
  precheckState?: DownloadState;
  nativeId?: string;
  nativePromise?: Promise<DownloadEvent>;
  cancelled?: boolean;
}

/**
 * UI-agnostic, injectable coordinator. No network request starts unless a caller
 * invokes `start` in response to a user action.
 */
export class ModelDownloadCoordinator {
  private states = new Map<string, DownloadState>();
  private active = new Map<string, DownloadAttempt>();
  private retiredNativeIds = new Set<string>();
  private subscription: { remove(): void } | null = null;
  private listeners = new Set<() => void>();
  private mirror: DownloadMirrorId = DEFAULT_DOWNLOAD_MIRROR;

  constructor(private deps: DownloadCoordinatorDeps) {
    assertPrivateModelsDir(deps.modelsDir);
    this.subscription = deps.bridge.addListener('MnemoDownloadProgress', event => {
      if (!this.registerNativeId(event.modelId, event.downloadId)) return;
      const current = this.states.get(event.modelId);
      if (!current || current.status !== 'downloading') return;
      this.set({
        ...current,
        status: event.status,
        receivedBytes: event.receivedBytes,
        totalBytes: event.totalBytes,
      });
      if (event.status === 'done') {
        this.afterDownload(event.modelId, {
          ...current,
          status: 'done',
          receivedBytes: event.receivedBytes,
          totalBytes: event.totalBytes,
        });
      }
    });
  }

  get models(): DownloadableModel[] {
    return this.deps.downloadableModels ?? modelsForTier(this.deps.tier ?? 1);
  }

  get statesById(): Record<string, DownloadState> {
    return Object.fromEntries(this.states);
  }

  installed: InstalledModel[] = [];

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  getMirror(): DownloadMirrorId {
    return this.mirror;
  }

  setMirror(mirror: DownloadMirrorId): void {
    if (this.mirror === mirror) return;
    this.mirror = mirror;
    this.emit();
  }

  async downloadTierBundle(
    tier: DeviceTier,
  ): Promise<{ started: string[]; skipped: string[]; failed: string[] }> {
    const required = requiredModelsForTier(tier);
    const started: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];
    for (const model of required) {
      if (this.isInstalled(model.file)) {
        skipped.push(model.id);
        continue;
      }
      started.push(model.id);
      await this.start(model);
      const st = this.states.get(model.id);
      if (st?.status === 'error' || st?.status === 'cancelled') {
        failed.push(model.id);
      }
    }
    return { started, skipped, failed };
  }

  async importLocalGguf(): Promise<InstalledModel | null> {
    if (!this.deps.bridge.importLocalGguf) {
      throw new Error('当前环境不支持导入本地 GGUF 模型');
    }
    const imported = await this.deps.bridge.importLocalGguf();
    if (imported) {
      await this.refresh();
    }
    return imported;
  }

  async refresh(): Promise<void> {
    this.installed = await this.deps.bridge.listModels();
    this.emit();
  }

  isInstalled(fileName: string): boolean {
    return this.installed.some(m => m.fileName === fileName && m.size > 0);
  }

  pathFor(fileName: string): string {
    return localModelPath(this.deps.modelsDir, {
      id: fileName,
      remotePath: fileName,
      file: fileName,
      approxBytes: 0,
    });
  }

  async start(model: DownloadableModel): Promise<void> {
    if (!this.models.some(m => m.id === model.id)) {
      throw new Error('该模型不适合当前档位，无法下载');
    }
    const existing = this.states.get(model.id);
    const previous = this.active.get(model.id);
    if (existing?.status === 'downloading' || (previous && !previous.cancelled)) return;
    if (existing?.status === 'done' && this.isInstalled(model.file)) return;

    const initialState: DownloadState = {
      modelId: model.id,
      fileName: model.file,
      status: 'downloading',
      receivedBytes: 0,
      totalBytes: model.approxBytes,
    };
    const attempt: DownloadAttempt = { precheckState: initialState };
    this.active.set(model.id, attempt);

    // Fail fast before the native layer starts a multi-GB transfer that would
    // otherwise die mid-write with an opaque I/O error. The probe only exists
    // when the platform can report free space; without it (non-Android, mocks,
    // older builds) we stay fully synchronous and keep the historical behavior.
    // No download has started yet, so nothing can emit progress during the wait.
    const probe = this.deps.bridge.getFreeDiskBytes;
    if (probe) {
      const freeBytes = await probe
        .call(this.deps.bridge, this.deps.modelsDir)
        .catch(() => null);
      if (this.active.get(model.id) !== attempt) return;
      if (typeof freeBytes === 'number' && Number.isFinite(freeBytes)) {
        const requiredBytes = model.approxBytes + SAFETY_MARGIN_BYTES;
        if (freeBytes < requiredBytes) {
          this.set({
            modelId: model.id,
            fileName: model.file,
            status: 'error',
            receivedBytes: 0,
            totalBytes: model.approxBytes,
            error: insufficientSpaceMessage(requiredBytes, freeBytes),
          });
          this.active.delete(model.id);
          return;
        }
      }
    }

    attempt.precheckState = undefined;
    this.set(initialState);
    try {
      const event = await this.downloadNative(
        downloadRequestFor(model, undefined, this.mirror),
        attempt,
        previous,
      );
      // Even after a retry, the original promise can supply its own missing id.
      this.sendPendingCancel(attempt, event.downloadId);
      if (event.status !== 'downloading' && event.downloadId) {
        this.retiredNativeIds.add(event.downloadId);
      }
      if (this.active.get(model.id) !== attempt) return;
      if (event.status === 'downloading') {
        if (this.retiredNativeIds.has(event.downloadId)) throw new CancelRequestedError();
        this.registerNativeId(model.id, event.downloadId);
        return;
      }
      this.afterDownload(model.id, {
        modelId: model.id,
        fileName: model.file,
        status: 'done',
        receivedBytes: event.receivedBytes || model.approxBytes,
        totalBytes: event.totalBytes || model.approxBytes,
      });
    } catch (e) {
      if (this.active.get(model.id) !== attempt) return;
      this.retireAttempt(model.id);
      if (this.states.get(model.id)?.status === 'cancelled') return;
      const isCancelled =
        e instanceof CancelRequestedError || (e instanceof Error && /cancel/i.test(e.message));
      this.set({
        modelId: model.id,
        fileName: model.file,
        status: isCancelled ? 'cancelled' : 'error',
        receivedBytes: 0,
        totalBytes: model.approxBytes,
        error: isCancelled ? undefined : e instanceof Error ? e.message : String(e),
      });
    }
  }

  private async downloadNative(
    request: DownloadRequest,
    attempt: DownloadAttempt,
    previous?: DownloadAttempt,
  ): Promise<DownloadEvent> {
    attempt.nativePromise = this.deps.bridge.download(request);
    const event = await attempt.nativePromise;
    if (event.status !== 'downloading') return event;

    // Android returns the existing writer's id when the file is still busy.
    // A cancelled writer may expose its id for the first time here.
    if (previous?.cancelled) this.sendPendingCancel(previous, event.downloadId);
    if (!this.retiredNativeIds.has(event.downloadId)) return event;

    // Retry once after the writer exits, unless this retry was itself cancelled.
    await previous?.nativePromise?.catch(() => undefined);
    if (this.active.get(request.modelId) !== attempt || attempt.cancelled) {
      throw new CancelRequestedError();
    }
    attempt.nativePromise = this.deps.bridge.download(request);
    return attempt.nativePromise;
  }

  /** Only the first live id may bind to an attempt and report progress for it. */
  registerNativeId(modelId: string, downloadId: string): boolean {
    const attempt = this.active.get(modelId);
    if (!attempt || attempt.precheckState || !downloadId || this.retiredNativeIds.has(downloadId)) {
      return false;
    }
    if (attempt.cancelled) {
      this.sendPendingCancel(attempt, downloadId);
      return false;
    }
    const bound = this.liveNativeId(attempt);
    if (bound && bound !== downloadId) return false;
    attempt.nativeId = downloadId;
    return true;
  }

  // An older promise can identify a previously unrecognised progress id as its own.
  private liveNativeId(attempt: DownloadAttempt): string | undefined {
    const id = attempt.nativeId;
    return id && !this.retiredNativeIds.has(id) ? id : undefined;
  }

  private sendPendingCancel(attempt: DownloadAttempt, downloadId: string): void {
    if (!attempt.cancelled || attempt.nativeId || !downloadId || this.retiredNativeIds.has(downloadId)) {
      return;
    }
    attempt.nativeId = downloadId;
    this.retiredNativeIds.add(downloadId);
    this.deps.bridge.cancel(downloadId).catch(() => undefined);
  }

  async cancel(modelId: string): Promise<void> {
    const attempt = this.active.get(modelId);
    const current = attempt?.precheckState ?? this.states.get(modelId);
    if (!attempt || current?.status !== 'downloading') return;

    const id = this.liveNativeId(attempt);
    attempt.nativeId = id;
    attempt.cancelled = true;
    if (attempt.precheckState) {
      // No native call exists yet. Invalidate this probe so it cannot start one.
      this.active.delete(modelId);
    }
    if (id) this.retiredNativeIds.add(id);
    this.set({ ...current, status: 'cancelled', error: undefined });
    if (id) await this.deps.bridge.cancel(id);
  }

  async delete(model: DownloadableModel): Promise<void> {
    if (this.active.has(model.id)) await this.cancel(model.id);
    await this.deps.bridge.deleteModel(model.file);
    this.active.delete(model.id);
    this.states.delete(model.id);
    this.emit();
    await this.refresh();
  }

  dispose(): void {
    this.subscription?.remove();
    this.subscription = null;
    this.listeners.clear();
  }

  private retireAttempt(modelId: string): void {
    const id = this.active.get(modelId)?.nativeId;
    if (id) this.retiredNativeIds.add(id);
    this.active.delete(modelId);
  }

  private afterDownload(modelId: string, finalState: DownloadState): void {
    this.retireAttempt(modelId);
    // A cancelled download can still settle its native promise; keep the cancelled state.
    if (this.states.get(modelId)?.status === 'cancelled') return;
    this.set(finalState);
    this.refresh().catch(() => undefined);
  }

  private set(state: DownloadState): void {
    this.states.set(state.modelId, state);
    this.emit();
  }

  private emit(): void {
    this.listeners.forEach(cb => cb());
  }
}

export const EMBEDDING_DOWNLOAD: DownloadableModel = {
  ...EMBEDDING_MODEL,
  role: 'embedding',
  tiers: [1, 2, 3],
  label: 'bge-small-zh-v1.5 Q8_0（向量）',
};

export function allDownloadableModels(): DownloadableModel[] {
  return [...modelsForTier(1), ...modelsForTier(2), ...modelsForTier(3), EMBEDDING_DOWNLOAD].filter(
    (m, i, arr) => arr.findIndex(other => other.id === m.id) === i,
  );
}
