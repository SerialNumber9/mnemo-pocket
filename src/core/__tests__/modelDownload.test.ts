import {
  allDownloadableModels,
  DownloadCoordinatorDeps,
  DownloadEvent,
  EMBEDDING_DOWNLOAD,
  InstalledModel,
  ModelDownloadCoordinator,
  NativeDownloadBridge,
  assertPrivateModelsDir,
  downloadRequestFor,
  isPrivateModelsDir,
  progressRatio,
  validateDownload,
} from '../../platform/modelDownload';
import {
  EMBEDDING_HF_REPO,
  HF_REPO,
  MODELS,
  TIERS,
  modelsForTier,
} from '../device/tiers';
import { EMBEDDING_MODEL, hfDownloadUrl } from '../../platform/modelManager';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';
const MB = 1024 ** 2;

type DownloadOptions = Parameters<NativeDownloadBridge['download']>[0];

class FakeBridge implements NativeDownloadBridge {
  installed: InstalledModel[] = [];
  downloads: DownloadOptions[] = [];
  canceled: string[] = [];
  deleted: string[] = [];
  listeners: Array<(e: DownloadEvent) => void> = [];
  failNext = false;
  progressEvents = false;
  pending: Array<{ id: string; resolve: (e: DownloadEvent) => void; reject: (e: Error) => void }> = [];
  private nextId = 1;

  async prepareModelsDir() { return MODELS_DIR; }
  async listModels() { return [...this.installed]; }
  async download(options: DownloadOptions) {
    this.downloads.push(options);
    const downloadId = `d${this.nextId++}`;
    if (this.failNext) {
      this.failNext = false;
      throw new Error('HTTP 500');
    }
    const event: DownloadEvent = {
      downloadId,
      modelId: options.modelId,
      status: 'done',
      receivedBytes: options.expectedBytes,
      totalBytes: options.expectedBytes,
    };
    if (this.progressEvents) {
      this.emit({ ...event, status: 'downloading', receivedBytes: 10 * MB });
    }
    this.installed.push({ fileName: options.fileName, modelId: options.modelId, size: options.expectedBytes, modifiedAt: Date.now() });
    return event;
  }
  enqueuePending(options: DownloadOptions) {
    this.downloads.push(options);
    const id = `d${this.nextId++}`;
    return new Promise<DownloadEvent>((resolve, reject) => {
      this.pending.push({ id, resolve, reject });
    });
  }
  completePending(index: number, overrides: Partial<DownloadEvent> = {}) {
    const item = this.pending[index];
    if (!item) throw new Error(`No pending download ${index}`);
    const options = this.downloads[index];
    item.resolve({
      downloadId: item.id,
      modelId: options.modelId,
      status: 'done',
      receivedBytes: options.expectedBytes,
      totalBytes: options.expectedBytes,
      ...overrides,
    });
  }
  async cancel(id: string) { this.canceled.push(id); return true; }
  async deleteModel(fileName: string) {
    this.deleted.push(fileName);
    this.installed = this.installed.filter(m => m.fileName !== fileName);
    return true;
  }
  addListener(_event: string, cb: (e: DownloadEvent) => void) {
    this.listeners.push(cb);
    return { remove: () => { this.listeners = this.listeners.filter(l => l !== cb); } };
  }
  emit(event: DownloadEvent) { this.listeners.forEach(cb => cb(event)); }
}

function setup(bridge: FakeBridge, tier: 1 | 2 | 3 = 1) {
  const deps: DownloadCoordinatorDeps = { bridge, modelsDir: MODELS_DIR, tier };
  return new ModelDownloadCoordinator(deps);
}

describe('download path and integrity', () => {
  it('rejects /data/local/tmp and accepts app-private files/models paths', () => {
    expect(isPrivateModelsDir('/data/local/tmp/mnemo/models')).toBe(false);
    expect(isPrivateModelsDir('/data/user/0/com.mnemopocket/files/models')).toBe(true);
    expect(isPrivateModelsDir('/data/data/com.mnemopocket/files/models/')).toBe(true);
    expect(() => assertPrivateModelsDir('/data/local/tmp/models')).toThrow(/私有/);
    expect(() => assertPrivateModelsDir('/sdcard/models')).toThrow(/私有/);
  });

  it('validates file size plus hash or ETag', () => {
    const expected = { size: 100, sha256: 'abc', etag: '"v1"' };
    expect(validateDownload({ size: 100, sha256: 'ABC' }, expected)).toBe(true);
    expect(validateDownload({ size: 99, sha256: 'abc' }, expected)).toBe(false);
    expect(validateDownload({ size: 100, sha256: 'def' }, expected)).toBe(false);
    expect(validateDownload({ size: 100 }, { size: 100, etag: 'W/"v1"' }, '"V1"')).toBe(true);
    expect(validateDownload({ size: 100 }, { size: 100, etag: 'v2' }, '"v1"')).toBe(false);
    expect(validateDownload({ size: 100 }, { size: 0 })).toBe(true);
    expect(validateDownload({ size: 0 }, { size: 0 })).toBe(false);
  });

  it('builds exact, encoded Hugging Face URLs and metadata for all models', () => {
    const expected = [
      {
        spec: MODELS.q08b,
        repo: HF_REPO,
        path: 'Qwen3.5-0.8B-Unredacted-MAX-GGUF/Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf',
        bytes: 811843584,
        sha256: 'f76bec025f5513ec1bf4485c1c60bda3ee37e642685b54e86631ca2db553bf59',
      },
      {
        spec: MODELS.q2b,
        repo: HF_REPO,
        path: 'Qwen3.5-2B-Unredacted-MAX-GGUF/Qwen3.5-2B-Unredacted-MAX.Q8_0.gguf',
        bytes: 2012012544,
        sha256: '96b8c31aa960dbc8c74334a1498d9cad7a7f9dbe769063a8b0867a62f7278944',
      },
      {
        spec: MODELS.q4b,
        repo: HF_REPO,
        path: 'Qwen3.5-4B-Unredacted-MAX-GGUF/Qwen3.5-4B-Unredacted-MAX.Q8_0.gguf',
        bytes: 4482402720,
        sha256: '1dbef110026cb6024c75aced1090fd1fb0ac6fab846139ac6b00a99e843f1398',
      },
      {
        spec: EMBEDDING_MODEL,
        repo: EMBEDDING_HF_REPO,
        path: 'bge-small-zh-v1.5-q8_0.gguf',
        bytes: 26472640,
        sha256: '5a88d266870fbd27c6f329df60de80e2d4cf3bbd5e6f080bd5c1b2e5abb12039',
      },
    ];

    for (const { spec, repo, path, bytes, sha256 } of expected) {
      expect(hfDownloadUrl(spec, repo)).toBe(
        `https://huggingface.co/${repo}/resolve/main/${path}`,
      );
      const req = downloadRequestFor(spec as typeof EMBEDDING_DOWNLOAD);
      expect(req).toMatchObject({
        modelId: spec.id,
        fileName: spec.file,
        url: `https://huggingface.co/${repo}/resolve/main/${path}`,
        expectedBytes: bytes,
        sha256,
        chunkBytes: 1024 * 1024,
      });
      expect(spec.approxBytes).toBe(bytes);
      expect(spec.sha256).toBe(sha256);
      expect(spec.file).not.toContain('/');
    }
    expect(downloadRequestFor(EMBEDDING_DOWNLOAD).chunkBytes).toBeLessThanOrEqual(8 * MB);
  });

  it('assigns authoritative metadata to every role and tier profile', () => {
    const expectedSpecs = [MODELS.q08b, MODELS.q2b, MODELS.q4b, EMBEDDING_MODEL];
    const roles = new Map(allDownloadableModels().map(m => [m.id, m.role]));

    for (const spec of expectedSpecs) {
      expect(roles.get(spec.id)).toBeDefined();
    }
    expect(roles.get(EMBEDDING_MODEL.id)).toBe('embedding');
    expect(roles.get(MODELS.q08b.id)).toBe('background');
    expect(roles.get(MODELS.q2b.id)).toBe('foreground');
    expect(roles.get(MODELS.q4b.id)).toBe('foreground');

    expect(TIERS[1]).toMatchObject({
      foreground: MODELS.q08b,
      background: MODELS.q08b,
      sharedModel: true,
    });
    expect(TIERS[2]).toMatchObject({
      foreground: MODELS.q2b,
      background: MODELS.q08b,
      sharedModel: false,
    });
    expect(TIERS[3]).toMatchObject({
      foreground: MODELS.q4b,
      background: MODELS.q2b,
      sharedModel: false,
    });
  });

  it('clamps progress ratio', () => {
    expect(progressRatio(5, 10)).toBe(0.5);
    expect(progressRatio(15, 10)).toBe(1);
    expect(progressRatio(1, 0)).toBe(0);
  });
});

describe('ModelDownloadCoordinator', () => {
  it('recommends models by device tier', () => {
    expect(modelsForTier(1).map(m => m.id)).toEqual([MODELS.q08b.id]);
    expect(modelsForTier(2).map(m => m.id)).toEqual([MODELS.q08b.id, MODELS.q2b.id]);
    expect(modelsForTier(3).map(m => m.id)).toEqual([MODELS.q08b.id, MODELS.q2b.id, MODELS.q4b.id]);
  });

  it('starts a manual download, marks done and lists installed files', async () => {
    const bridge = new FakeBridge();
    const coord = setup(bridge);
    const model = modelsForTier(1)[0];

    await coord.start(model);
    expect(bridge.downloads).toHaveLength(1);
    expect(coord.statesById[model.id].status).toBe('done');
    expect(coord.isInstalled(model.file)).toBe(true);
    expect(coord.pathFor(model.file)).toBe(`${MODELS_DIR}/${model.file}`);
    coord.dispose();
  });

  it('ignores duplicate requests and rejects models outside the tier', async () => {
    const bridge = new FakeBridge();
    const coord = setup(bridge, 1);
    const model = modelsForTier(1)[0];

    const original = bridge.download.bind(bridge);
    bridge.download = (options: DownloadOptions) =>
      original(options).then(event => new Promise<DownloadEvent>(resolve => setTimeout(() => resolve(event), 5)));
    await Promise.all([coord.start(model), coord.start(model)]);
    expect(bridge.downloads).toHaveLength(1);

    const tooLarge = { ...MODELS.q4b, role: 'foreground' as const, tiers: [3 as const], label: '4B' };
    await expect(coord.start(tooLarge)).rejects.toThrow(/档位/);
    coord.dispose();
  });

  it('applies native progress events and cancels via the native id', async () => {
    const bridge = new FakeBridge();
    bridge.progressEvents = true;
    const coord = setup(bridge, 2);
    const model = modelsForTier(2)[1];
    let releases = 0;
    coord.subscribe(() => { releases++; });

    await coord.start(model);
    expect(releases).toBeGreaterThan(1);
    expect(coord.statesById[model.id].status).toBe('done');

    const other = modelsForTier(2)[0];
    bridge.download = (options: DownloadOptions) => {
      const promise = bridge.enqueuePending(options) as Promise<DownloadEvent>;
      setTimeout(() => bridge.emit({
        downloadId: 'native-42',
        modelId: options.modelId,
        status: 'downloading',
        receivedBytes: 20 * MB,
        totalBytes: options.expectedBytes,
      }), 5);
      return promise;
    };
    const pending = coord.start(other);
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(coord.statesById[other.id].receivedBytes).toBe(20 * MB);
    await coord.cancel(other.id);
    bridge.completePending(0);
    await pending;
    expect(bridge.canceled).toEqual(['native-42']);
    expect(coord.statesById[other.id].status).toBe('cancelled');
    coord.dispose();
  });

  it('surfaces failures and supports delete plus redownload', async () => {
    const bridge = new FakeBridge();
    bridge.failNext = true;
    const coord = setup(bridge);
    const model = modelsForTier(1)[0];

    await coord.start(model);
    expect(coord.statesById[model.id].status).toBe('error');
    expect(coord.statesById[model.id].error).toContain('HTTP 500');

    await coord.start(model);
    expect(coord.statesById[model.id].status).toBe('done');
    await coord.delete(model);
    expect(bridge.deleted).toEqual([MODELS.q08b.file]);
    expect(coord.isInstalled(MODELS.q08b.file)).toBe(false);
    expect(coord.statesById[model.id]).toBeUndefined();
    coord.dispose();
  });

  it('retains cancelled state so the partial .part file can be resumed', async () => {
    const bridge = new FakeBridge();
    const coord = setup(bridge);
    const model = modelsForTier(1)[0];
    bridge.download = (options: DownloadOptions) => {
      const promise = bridge.enqueuePending(options) as Promise<DownloadEvent>;
      setTimeout(() => bridge.emit({
        downloadId: 'native-7',
        modelId: options.modelId,
        status: 'downloading',
        receivedBytes: 8 * MB,
        totalBytes: options.expectedBytes,
      }), 5);
      return promise;
    };
    const pending = coord.start(model);
    await new Promise(resolve => setTimeout(resolve, 15));
    await coord.cancel(model.id);
    bridge.completePending(0);
    await pending;
    expect(bridge.canceled).toEqual(['native-7']);
    expect(coord.statesById[model.id].status).toBe('cancelled');
    coord.dispose();
  });
});
