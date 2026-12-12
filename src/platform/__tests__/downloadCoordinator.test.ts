/**
 * Edge-case coverage for the UI-agnostic download coordinator, complementing
 * the core suite. Focus areas: private-path enforcement at construction,
 * resume/cancel semantics visible to JS, error classification, delete/redownload
 * and listener lifecycle.
 *
 * Range offsets live in the native module (it derives them from the `.part`
 * file); these tests pin the JS contract that makes that possible — every retry
 * sends the identical request, and cancellation never deletes the partial file.
 */
import { MODELS, modelsForTier } from '../../core/device/tiers';
import {
  CancelRequestedError,
  DownloadEvent,
  DownloadRequest,
  ModelDownloadCoordinator,
  NativeDownloadBridge,
  InstalledModel,
  allDownloadableModels,
  downloadRequestFor,
} from '../modelDownload';

const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';
const MB = 1024 ** 2;

function doneEvent(
  request: DownloadRequest,
  overrides: Partial<DownloadEvent> = {},
): DownloadEvent {
  return {
    downloadId: `native-${request.fileName}`,
    modelId: request.modelId,
    status: 'done',
    receivedBytes: request.expectedBytes,
    totalBytes: request.expectedBytes,
    ...overrides,
  };
}

class ControlledBridge implements NativeDownloadBridge {
  installed: InstalledModel[] = [];
  downloads: DownloadRequest[] = [];
  canceled: string[] = [];
  deleted: string[] = [];
  listeners: Array<(event: DownloadEvent) => void> = [];
  remaining: Array<() => Promise<DownloadEvent>> = [];

  prepareModelsDir = jest.fn(async () => MODELS_DIR);
  listModels = jest.fn(async () => [...this.installed]);
  download = jest.fn(
    async (options: DownloadRequest): Promise<DownloadEvent> => {
      this.downloads.push(options);
      const queued = this.remaining.shift();
      if (queued) return queued();
      this.installed = [
        ...this.installed.filter(m => m.fileName !== options.fileName),
        {
          fileName: options.fileName,
          modelId: options.modelId,
          size: options.expectedBytes,
          modifiedAt: 1,
        },
      ];
      return doneEvent(options);
    },
  );
  cancel = jest.fn(async (downloadId: string) => {
    this.canceled.push(downloadId);
    return true;
  });
  deleteModel = jest.fn(async (fileName: string) => {
    this.deleted.push(fileName);
    this.installed = this.installed.filter(m => m.fileName !== fileName);
    return true;
  });
  addListener = jest.fn(
    (_event: string, cb: (event: DownloadEvent) => void) => {
      this.listeners.push(cb);
      return {
        remove: () => {
          this.listeners = this.listeners.filter(listener => listener !== cb);
        },
      };
    },
  );

  emit(event: DownloadEvent): void {
    this.listeners.slice().forEach(listener => listener(event));
  }

  /** Queue a download that stays pending until the returned controls are used. */
  queuePending(): {
    resolve: (event: DownloadEvent) => void;
    reject: (error: Error) => void;
  } {
    let resolve!: (event: DownloadEvent) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<DownloadEvent>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.remaining.push(() => pending);
    return { resolve, reject };
  }
}

function setup(bridge: ControlledBridge, tier: 1 | 2 | 3 = 1) {
  const coord = new ModelDownloadCoordinator({
    bridge,
    modelsDir: MODELS_DIR,
    tier,
  });
  return coord;
}

const model = modelsForTier(1)[0];

describe('request shape', () => {
  it('includes an optional ETag but never a byte offset (native owns Range)', () => {
    const withEtag = downloadRequestFor(model, 'W/"abc123"');
    expect(withEtag.etag).toBe('W/"abc123"');
    expect(withEtag).not.toHaveProperty('offset');
    expect(withEtag).not.toHaveProperty('range');
    expect(withEtag).not.toHaveProperty('startByte');

    const withoutEtag = downloadRequestFor(model);
    expect(withoutEtag.etag).toBeUndefined();
    expect(withoutEtag.url).toContain('/resolve/main/');
  });

  it('keeps the flat file name and bounded chunk size used by the native writer', () => {
    for (const candidate of allDownloadableModels()) {
      const request = downloadRequestFor(candidate);
      expect(candidate.file).not.toContain('/');
      expect(request.fileName).toBe(candidate.file);
      expect(request.chunkBytes).toBeGreaterThanOrEqual(64 * 1024);
      expect(request.chunkBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    }
  });

  it('deduplicates the downloadable catalog and keeps the embedding model', () => {
    const ids = allDownloadableModels().map(m => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining([MODELS.q08b.id, MODELS.q2b.id, MODELS.q4b.id]),
    );
    expect(ids).toContain('bge-small-zh-v1.5-q8_0');
  });
});

describe('ModelDownloadCoordinator path enforcement', () => {
  it.each([
    '/data/local/tmp/models',
    '/data/local/tmp/com.mnemopocket/files/models',
    '/sdcard/models',
    '/storage/emulated/0/files/models',
    '/data/user/0/com.mnemopocket/cache',
  ])('refuses to construct against %s', modelsDir => {
    const bridge = new ControlledBridge();
    expect(
      () => new ModelDownloadCoordinator({ bridge, modelsDir, tier: 1 }),
    ).toThrow(/私有/);
    // It must fail before wiring native listeners.
    expect(bridge.addListener).not.toHaveBeenCalled();
  });

  it('accepts the app-private directory /data/user/0/com.mnemopocket/files/models', () => {
    const modelsDir = '/data/user/0/com.mnemopocket/files/models';
    const bridge = new ControlledBridge();
    const coord = new ModelDownloadCoordinator({ bridge, modelsDir, tier: 1 });
    expect(bridge.addListener).toHaveBeenCalledTimes(1);
    expect(coord.pathFor(model.file)).toBe(`${modelsDir}/${model.file}`);
    coord.dispose();
  });

  it('normalises trailing separators so pathFor never joins with a double slash', () => {
    for (const modelsDir of [
      '/data/data/com.mnemopocket/files/models/',
      '/data/data/com.mnemopocket/files/models//',
      '/data/data/com.mnemopocket/files/models\\',
    ]) {
      const bridge = new ControlledBridge();
      const coord = new ModelDownloadCoordinator({ bridge, modelsDir, tier: 1 });
      const joined = coord.pathFor(model.file);
      expect(joined).toBe(`/data/data/com.mnemopocket/files/models/${model.file}`);
      expect(joined).not.toContain('//');
      coord.dispose();
    }
  });

  it('is idempotent for an already-normalised directory', () => {
    const coord = setup(new ControlledBridge());
    expect(coord.pathFor(model.file)).toBe(`${MODELS_DIR}/${model.file}`);
    coord.dispose();
  });

  it('produces exactly one separator between directory and file', () => {
    const bridge = new ControlledBridge();
    // A trailing slash survives construction validation but must not reach pathFor.
    const coord = new ModelDownloadCoordinator({
      bridge,
      modelsDir: `${MODELS_DIR}/`,
      tier: 1,
    });
    const joined = coord.pathFor(model.file);
    expect(joined).toBe(`${MODELS_DIR}/${model.file}`);
    // 7 slash-separated components + leading slash, no empty segments.
    expect(joined.split('/').filter(Boolean)).toHaveLength(7);
    coord.dispose();
  });

  it('builds paths from the flat file name, never the nested remote path', () => {
    const coord = setup(new ControlledBridge());
    expect(coord.pathFor(MODELS.q2b.file)).toBe(
      `${MODELS_DIR}/${MODELS.q2b.file}`,
    );
    expect(coord.pathFor(MODELS.q2b.file)).not.toContain(MODELS.q2b.remotePath);
    expect(coord.pathFor(MODELS.q2b.file)).not.toContain(
      '/Qwen3.5-2B-Unredacted-MAX-GGUF/',
    );
    coord.dispose();
  });
});

describe('ModelDownloadCoordinator cancellation and resume', () => {
  it('cancels the active native id without deleting the partial file', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const running = coord.start(model);
    bridge.emit({
      downloadId: 'native-resume-1',
      modelId: model.id,
      status: 'downloading',
      receivedBytes: 12 * MB,
      totalBytes: model.approxBytes,
    });
    expect(coord.statesById[model.id].receivedBytes).toBe(12 * MB);

    await coord.cancel(model.id);
    expect(bridge.canceled).toEqual(['native-resume-1']);
    expect(bridge.deleted).toEqual([]);
    expect(coord.statesById[model.id].status).toBe('cancelled');

    // The native promise settles after cancellation; the cancelled state wins.
    pending.reject(new CancelRequestedError());
    await running;
    expect(coord.statesById[model.id].status).toBe('cancelled');
    expect(bridge.deleted).toEqual([]);
    coord.dispose();
  });

  it('retries with an identical request so the native layer resumes from .part', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const first = coord.start(model);
    await Promise.resolve();
    await coord.cancel(model.id);
    pending.reject(new CancelRequestedError());
    await first;

    await coord.start(model);
    expect(bridge.downloads).toHaveLength(2);
    expect(bridge.downloads[1]).toEqual(bridge.downloads[0]);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('can retry when the native download resolves after cancellation', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const first = coord.start(model);
    const event = doneEvent(bridge.downloads[0]);
    coord.registerNativeId(model.id, event.downloadId);
    await coord.cancel(model.id);
    pending.resolve(event);
    await first;

    expect(bridge.canceled).toEqual([event.downloadId]);
    expect(coord.statesById[model.id].status).toBe('cancelled');
    expect(bridge.listModels).not.toHaveBeenCalled();

    await coord.start(model);
    expect(bridge.downloads).toHaveLength(2);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('starts a retry before the cancelled native download settles', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const retry = bridge.queuePending();
    const coord = setup(bridge);

    const first = coord.start(model);
    coord.registerNativeId(model.id, 'A');
    await coord.cancel(model.id);
    const second = coord.start(model);
    expect(bridge.downloads).toHaveLength(2);
    expect(coord.statesById[model.id].status).toBe('downloading');

    const oldEvent = doneEvent(bridge.downloads[0], { downloadId: 'A' });
    bridge.emit(oldEvent);
    expect(coord.statesById[model.id].status).toBe('downloading');
    pending.resolve(oldEvent);
    await first;
    expect(coord.statesById[model.id].status).toBe('downloading');
    retry.resolve(doneEvent(bridge.downloads[1], { downloadId: 'B' }));
    await second;
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('ignores late progress from a cancelled id and cancels the retry by its own id', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const retry = bridge.queuePending();
    const coord = setup(bridge);

    const first = coord.start(model);
    coord.registerNativeId(model.id, 'A');
    await coord.cancel(model.id);
    const oldEvent = doneEvent(bridge.downloads[0], { downloadId: 'A' });
    pending.resolve(oldEvent);
    await first;

    const second = coord.start(model);
    bridge.emit({ ...oldEvent, status: 'downloading', receivedBytes: 5 });
    expect(coord.statesById[model.id].receivedBytes).toBe(0);
    await coord.cancel(model.id);
    expect(bridge.canceled).toEqual(['A']);

    retry.resolve(doneEvent(bridge.downloads[1], { downloadId: 'B' }));
    await second;
    expect(bridge.canceled).toEqual(['A', 'B']);
    expect(coord.statesById[model.id].status).toBe('cancelled');
    expect(coord.isInstalled(model.file)).toBe(false);
    expect(bridge.installed).toEqual([]);
    expect(bridge.listModels).not.toHaveBeenCalled();
    coord.dispose();
  });

  it('keeps the first progress id of a retry while the old id is still unknown', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const retry = bridge.queuePending();
    const coord = setup(bridge);

    const first = coord.start(model);
    await coord.cancel(model.id);
    const second = coord.start(model);
    const current = doneEvent(bridge.downloads[1], { downloadId: 'B' });
    bridge.emit({ ...current, status: 'downloading', receivedBytes: 7 });
    expect(coord.statesById[model.id].receivedBytes).toBe(7);

    const old = doneEvent(bridge.downloads[0], { downloadId: 'A' });
    coord.registerNativeId(model.id, 'A');
    bridge.emit(old);
    expect(coord.statesById[model.id].status).toBe('downloading');
    expect(coord.statesById[model.id].receivedBytes).toBe(7);
    pending.resolve(old);
    await first;
    expect(bridge.canceled).toEqual(['A']);

    await coord.cancel(model.id);
    expect(bridge.canceled).toEqual(['A', 'B']);
    retry.reject(new CancelRequestedError());
    await second;
    coord.dispose();
  });

  it('retries after Android reports that the cancelled job still owns the file', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const duplicate = bridge.queuePending();
    const coord = setup(bridge);

    const first = coord.start(model);
    coord.registerNativeId(model.id, 'A');
    await coord.cancel(model.id);
    const second = coord.start(model);
    duplicate.resolve(
      doneEvent(bridge.downloads[1], {
        downloadId: 'A',
        status: 'downloading',
        receivedBytes: 0,
      }),
    );
    pending.reject(new CancelRequestedError());
    await Promise.all([first, second]);

    expect(bridge.downloads).toHaveLength(3);
    expect(bridge.downloads[2]).toEqual(bridge.downloads[1]);
    expect(bridge.canceled).toEqual(['A']);
    expect(coord.statesById[model.id].status).toBe('done');
    expect(coord.isInstalled(model.file)).toBe(true);
    expect(bridge.listModels).toHaveBeenCalledTimes(1);
    coord.dispose();
  });

  it('can redownload immediately after deleting an active download', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const retry = bridge.queuePending();
    const coord = setup(bridge);

    const first = coord.start(model);
    await coord.delete(model);
    const second = coord.start(model);
    expect(bridge.downloads).toHaveLength(2);
    expect(coord.statesById[model.id].status).toBe('downloading');

    // The deleted request must not finish the new download.
    pending.resolve(doneEvent(bridge.downloads[0], { downloadId: 'deleted' }));
    await first;
    expect(bridge.canceled).toEqual(['deleted']);
    expect(coord.statesById[model.id].status).toBe('downloading');

    retry.resolve(doneEvent(bridge.downloads[1]));
    await second;
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('does not restore a deleted model or refresh when its download resolves late', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const running = coord.start(model);
    await coord.delete(model);
    const listCallsAfterDelete = bridge.listModels.mock.calls.length;
    expect(coord.statesById[model.id]).toBeUndefined();

    pending.resolve(doneEvent(bridge.downloads[0]));
    await running;
    expect(coord.statesById[model.id]).toBeUndefined();
    expect(bridge.listModels).toHaveBeenCalledTimes(listCallsAfterDelete);
    coord.dispose();
  });

  it('cancels immediately and forwards the id when the native promise resolves', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const running = coord.start(model);
    const cancelling = coord.cancel(model.id);
    expect(coord.statesById[model.id].status).toBe('cancelled');
    await cancelling;
    expect(bridge.canceled).toEqual([]);

    pending.resolve(doneEvent(bridge.downloads[0], { downloadId: 'late' }));
    await running;
    expect(bridge.canceled).toEqual(['late']);
    expect(coord.statesById[model.id].status).toBe('cancelled');
    coord.dispose();
  });

  it('forwards cancellation only once when progress supplies the id first', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const running = coord.start(model);
    await coord.cancel(model.id);
    const event = doneEvent(bridge.downloads[0]);
    bridge.emit({ ...event, status: 'downloading', receivedBytes: 1 });
    expect(bridge.canceled).toEqual([event.downloadId]);
    expect(coord.statesById[model.id].receivedBytes).toBe(0);

    coord.registerNativeId(model.id, event.downloadId);
    await coord.cancel(model.id);
    pending.resolve(event);
    await running;
    expect(bridge.canceled).toEqual([event.downloadId]);
    expect(coord.statesById[model.id].status).toBe('cancelled');
    coord.dispose();
  });

  it('can cancel during the disk probe and retry without starting the old request', async () => {
    const bridge = Object.assign(new ControlledBridge(), {
      getFreeDiskBytes: async () => null,
    });
    const coord = setup(bridge);

    const first = coord.start(model);
    await coord.cancel(model.id);
    expect(coord.statesById[model.id].status).toBe('cancelled');
    await first;
    expect(bridge.downloads).toHaveLength(0);

    await coord.start(model);
    expect(bridge.downloads).toHaveLength(1);
    expect(bridge.canceled).toEqual([]);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('ignores cancel for an idle model and tolerates an unknown native id', async () => {
    const bridge = new ControlledBridge();
    const coord = setup(bridge);

    await coord.cancel(model.id);
    expect(bridge.canceled).toEqual([]);

    coord.registerNativeId(model.id, 'ghost');
    await coord.cancel(model.id);
    expect(bridge.canceled).toEqual([]);
    coord.dispose();
  });

  it('accepts a native id registered while a download is active', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const running = coord.start(model);
    coord.registerNativeId(model.id, 'native-early');
    await coord.cancel(model.id);
    expect(bridge.canceled).toEqual(['native-early']);

    pending.reject(new CancelRequestedError());
    await running;
    coord.dispose();
  });
});

describe('ModelDownloadCoordinator error classification', () => {
  it.each([
    ['CancelRequestedError instance', new CancelRequestedError(), 'cancelled'],
    [
      'an error mentioning cancel',
      new Error('native cancel acknowledged'),
      'cancelled',
    ],
    ['a plain Error', new Error('HTTP 403'), 'error'],
    ['a non-Error rejection', 'socket closed', 'error'],
  ] as const)('maps %s to %s', async (_label, rejection, expected) => {
    const bridge = new ControlledBridge();
    bridge.remaining.push(async () => {
      throw rejection;
    });
    const coord = setup(bridge);

    await coord.start(model);
    const state = coord.statesById[model.id];
    expect(state.status).toBe(expected);
    if (expected === 'cancelled') {
      expect(state.error).toBeUndefined();
    } else {
      expect(state.error).toBe(
        rejection instanceof Error ? rejection.message : String(rejection),
      );
    }
    coord.dispose();
  });

  it('clears the active native id after a failure so a retry can proceed', async () => {
    const bridge = new ControlledBridge();
    bridge.remaining.push(async () => {
      throw new Error('HTTP 500');
    });
    const coord = setup(bridge);

    const first = coord.start(model);
    bridge.emit({
      downloadId: 'native-fail',
      modelId: model.id,
      status: 'downloading',
      receivedBytes: 1,
      totalBytes: model.approxBytes,
    });
    await first;
    expect(coord.statesById[model.id].status).toBe('error');

    await coord.start(model);
    expect(bridge.downloads).toHaveLength(2);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });
});

describe('ModelDownloadCoordinator progress events', () => {
  it('completes from a terminal progress event before the promise settles', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    let renders = 0;
    coord.subscribe(() => {
      renders++;
    });

    const running = coord.start(model);
    bridge.emit({
      downloadId: 'native-done',
      modelId: model.id,
      status: 'done',
      receivedBytes: model.approxBytes,
      totalBytes: model.approxBytes,
    });
    expect(coord.statesById[model.id].status).toBe('done');
    expect(renders).toBeGreaterThan(0);

    pending.resolve(doneEvent(downloadRequestFor(model)));
    await running;
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });

  it('ignores late progress after a terminal state', async () => {
    const bridge = new ControlledBridge();
    const coord = setup(bridge);
    await coord.start(model);

    bridge.emit({
      downloadId: 'native-late',
      modelId: model.id,
      status: 'downloading',
      receivedBytes: 1,
      totalBytes: model.approxBytes,
    });
    expect(coord.statesById[model.id].status).toBe('done');
    expect(coord.statesById[model.id].receivedBytes).toBe(model.approxBytes);
    coord.dispose();
  });

  it('keeps a cancelled state even if a terminal done event arrives afterwards', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const running = coord.start(model);
    bridge.emit({
      downloadId: 'native-c',
      modelId: model.id,
      status: 'downloading',
      receivedBytes: 5,
      totalBytes: model.approxBytes,
    });
    await coord.cancel(model.id);

    bridge.emit({
      downloadId: 'native-c',
      modelId: model.id,
      status: 'done',
      receivedBytes: model.approxBytes,
      totalBytes: model.approxBytes,
    });
    expect(coord.statesById[model.id].status).toBe('cancelled');

    pending.reject(new CancelRequestedError());
    await running;
    coord.dispose();
  });
});

describe('ModelDownloadCoordinator delete and redownload', () => {
  it('cancels an active download before deleting its files', async () => {
    const bridge = new ControlledBridge();
    const pending = bridge.queuePending();
    const coord = setup(bridge);

    const running = coord.start(model);
    bridge.emit({
      downloadId: 'native-delete',
      modelId: model.id,
      status: 'downloading',
      receivedBytes: 3,
      totalBytes: model.approxBytes,
    });

    await coord.delete(model);
    expect(bridge.canceled).toEqual(['native-delete']);
    expect(bridge.deleted).toEqual([model.file]);

    // Settle the in-flight native call with the cancellation it would report.
    pending.reject(new CancelRequestedError());
    await running;
    coord.dispose();
  });

  it('redownloads after delete instead of trusting the stale done state', async () => {
    const bridge = new ControlledBridge();
    const coord = setup(bridge);

    await coord.start(model);
    expect(coord.isInstalled(model.file)).toBe(true);
    await coord.delete(model);
    expect(bridge.deleted).toEqual([model.file]);
    expect(coord.isInstalled(model.file)).toBe(false);
    expect(coord.statesById[model.id]).toBeUndefined();

    await coord.start(model);
    expect(bridge.downloads).toHaveLength(2);
    expect(coord.isInstalled(model.file)).toBe(true);
    coord.dispose();
  });

  it('redownloads when the recorded state says done but the file is gone', async () => {
    const bridge = new ControlledBridge();
    const coord = setup(bridge);

    await coord.start(model);
    bridge.installed = [];
    await coord.refresh();
    expect(coord.statesById[model.id].status).toBe('done');

    await coord.start(model);
    expect(bridge.downloads).toHaveLength(2);
    coord.dispose();
  });

  it('does not treat a zero-byte listed file as installed', async () => {
    const bridge = new ControlledBridge();
    bridge.installed = [
      { fileName: model.file, modelId: model.id, size: 0, modifiedAt: 0 },
    ];
    const coord = setup(bridge);

    await coord.refresh();
    expect(coord.isInstalled(model.file)).toBe(false);
    coord.dispose();
  });
});

describe('ModelDownloadCoordinator lifecycle', () => {
  it('stops receiving native events and drops subscribers after dispose', async () => {
    const bridge = new ControlledBridge();
    const coord = setup(bridge);
    const listener = jest.fn();
    coord.subscribe(listener);
    expect(bridge.listeners).toHaveLength(1);

    coord.dispose();
    expect(bridge.listeners).toHaveLength(0);

    bridge.emit({
      downloadId: 'native-after',
      modelId: model.id,
      status: 'downloading',
      receivedBytes: 1,
      totalBytes: 2,
    });
    expect(listener).not.toHaveBeenCalled();
    expect(coord.statesById[model.id]).toBeUndefined();
  });

  it('returns a fresh states object on each read', async () => {
    const coord = setup(new ControlledBridge());
    await coord.start(model);
    const first = coord.statesById;
    first.extra = { ...first[model.id], modelId: 'extra' };
    expect(coord.statesById.extra).toBeUndefined();
    expect(coord.statesById).not.toBe(first);
    expect(coord.statesById[model.id].status).toBe('done');
    coord.dispose();
  });
});
