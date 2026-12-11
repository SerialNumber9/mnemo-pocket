/**
 * Pre-download disk-space checks.
 *
 * The coordinator asks the bridge for free bytes on the models volume before
 * the native downloader starts. These tests pin the decision boundary
 * (size + safety margin), the failure state the model hub renders, the
 * "unknown → skip" degradation, and retry after freeing space.
 */
import { MODELS, modelsForTier } from '../../core/device/tiers';
import {
  DownloadEvent,
  DownloadRequest,
  InstalledModel,
  ModelDownloadCoordinator,
  NativeDownloadBridge,
  SAFETY_MARGIN_BYTES,
} from '../modelDownload';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';
const MB = 1024 ** 2;

const model = modelsForTier(1)[0];

class DiskBridge implements NativeDownloadBridge {
  installed: InstalledModel[] = [];
  downloads: DownloadRequest[] = [];
  free: number | null = model.approxBytes + SAFETY_MARGIN_BYTES;
  freeError: Error | null = null;
  probedPaths: string[] = [];
  listeners: Array<(event: DownloadEvent) => void> = [];

  prepareModelsDir = async () => MODELS_DIR;
  listModels = async () => [...this.installed];
  download = async (options: DownloadRequest): Promise<DownloadEvent> => {
    this.downloads.push(options);
    this.installed.push({
      fileName: options.fileName,
      modelId: options.modelId,
      size: options.expectedBytes,
      modifiedAt: 1,
    });
    return {
      downloadId: `native-${options.fileName}`,
      modelId: options.modelId,
      status: 'done',
      receivedBytes: options.expectedBytes,
      totalBytes: options.expectedBytes,
    };
  };
  cancel = async () => true;
  deleteModel = async (fileName: string) => {
    this.installed = this.installed.filter(m => m.fileName !== fileName);
    return true;
  };
  addListener = (_event: string, cb: (event: DownloadEvent) => void) => {
    this.listeners.push(cb);
    return { remove: () => {} };
  };
  getFreeDiskBytes = async (path: string): Promise<number | null> => {
    this.probedPaths.push(path);
    if (this.freeError) throw this.freeError;
    return this.free;
  };
}

function setup(bridge: DiskBridge) {
  return new ModelDownloadCoordinator({ bridge, modelsDir: MODELS_DIR, tier: 1 });
}

describe('ModelDownloadCoordinator disk precheck', () => {
  it('downloads normally when free space covers the model plus the safety margin', async () => {
    const bridge = new DiskBridge();
    bridge.free = model.approxBytes + SAFETY_MARGIN_BYTES;
    const coord = setup(bridge);

    await coord.start(model);

    expect(bridge.probedPaths).toEqual([MODELS_DIR]);
    expect(bridge.downloads).toHaveLength(1);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('fails immediately with a readable reason and never calls the bridge when short', async () => {
    const bridge = new DiskBridge();
    bridge.free = model.approxBytes + SAFETY_MARGIN_BYTES - 1;
    const coord = setup(bridge);

    await coord.start(model);

    const state = coord.statesById[model.id];
    expect(state.status).toBe('error');
    expect(state.error).toMatch(/磁盘空间不足/);
    const requiredMb = Math.ceil((model.approxBytes + SAFETY_MARGIN_BYTES) / MB);
    const freeMb = Math.floor((model.approxBytes + SAFETY_MARGIN_BYTES - 1) / MB);
    expect(state.error).toContain(`需要约 ${requiredMb} MB`);
    expect(state.error).toContain(`可用 ${freeMb} MB`);
    expect(bridge.downloads).toHaveLength(0);
    coord.dispose();
  });

  it('treats free space that exactly meets the requirement as sufficient', async () => {
    const bridge = new DiskBridge();
    bridge.free = model.approxBytes + SAFETY_MARGIN_BYTES;
    const coord = setup(bridge);

    await coord.start(model);

    expect(bridge.downloads).toHaveLength(1);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('skips the precheck when free space is unknown', async () => {
    const bridge = new DiskBridge();
    bridge.free = null;
    const coord = setup(bridge);

    await coord.start(model);

    expect(bridge.probedPaths).toEqual([MODELS_DIR]);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('skips the precheck when the probe throws, keeping the download alive', async () => {
    const bridge = new DiskBridge();
    bridge.freeError = new Error('StatFs unavailable');
    const coord = setup(bridge);

    await coord.start(model);

    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('skips the precheck when the bridge exposes no probe at all', async () => {
    const legacy = new DiskBridge();
    delete (legacy as Partial<DiskBridge>).getFreeDiskBytes;
    const coord = setup(legacy);

    await coord.start(model);

    expect(legacy.downloads).toHaveLength(1);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('allows a retry once space has been freed', async () => {
    const bridge = new DiskBridge();
    bridge.free = 10 * MB;
    const coord = setup(bridge);

    await coord.start(model);
    expect(coord.statesById[model.id].status).toBe('error');
    expect(bridge.downloads).toHaveLength(0);

    bridge.free = model.approxBytes + SAFETY_MARGIN_BYTES;
    await coord.start(model);

    expect(bridge.downloads).toHaveLength(1);
    expect(coord.statesById[model.id].status).toBe('done');
    expect(coord.statesById[model.id].error).toBeUndefined();
    coord.dispose();
  });

  it('checks the 4B model against its own larger size', async () => {
    const bridge = new DiskBridge();
    // Enough for the 0.8B model but not the 4B one.
    bridge.free = MODELS.q2b.approxBytes + SAFETY_MARGIN_BYTES;
    const q4b = modelsForTier(3)[2];
    const coord = new ModelDownloadCoordinator({
      bridge,
      modelsDir: MODELS_DIR,
      tier: 3,
    });

    await coord.start(q4b);

    expect(coord.statesById[q4b.id].status).toBe('error');
    expect(coord.statesById[q4b.id].error).toMatch(/磁盘空间不足/);
    expect(bridge.downloads).toHaveLength(0);
    coord.dispose();
  });
});
