import { MODELS, TIERS } from '../../core/device/tiers';
import { resolveEnginePaths } from '../engineBinding';
import {
  allDownloadableModels,
  ModelDownloadCoordinator,
  requiredModelsForTier,
  type DownloadEvent,
  type DownloadRequest,
  type InstalledModel,
  type NativeDownloadBridge,
} from '../modelDownload';
import { EMBEDDING_MODEL, hfDownloadUrl } from '../modelManager';

function createFakeBridge(initial: InstalledModel[] = []) {
  const requests: DownloadRequest[] = [];
  let installed = [...initial];
  const bridge: NativeDownloadBridge = {
    prepareModelsDir: async () => '/data/user/0/com.mnemopocket/files/models',
    listModels: async () => [...installed],
    download: async req => {
      requests.push(req);
      installed = [
        ...installed.filter(m => m.fileName !== req.fileName),
        { fileName: req.fileName, modelId: req.modelId, size: req.expectedBytes, modifiedAt: Date.now() },
      ];
      return {
        downloadId: `dl-${req.modelId}`,
        modelId: req.modelId,
        status: 'done',
        receivedBytes: req.expectedBytes,
        totalBytes: req.expectedBytes,
      } satisfies DownloadEvent;
    },
    cancel: async () => true,
    deleteModel: async fileName => {
      installed = installed.filter(m => m.fileName !== fileName);
      return true;
    },
    addListener: () => ({ remove: () => {} }),
    importLocalGguf: async () => {
      const custom: InstalledModel = {
        fileName: 'my-custom-q4.gguf',
        modelId: 'my-custom-q4',
        size: 1_500_000_000,
        modifiedAt: Date.now(),
      };
      installed = [...installed, custom];
      return custom;
    },
  };
  return { bridge, requests };
}

describe('mirror channels, one-click tier bundle, and custom GGUF overrides', () => {
  it('switches URL host between Hugging Face official and HF-Mirror', () => {
    const official = hfDownloadUrl(MODELS.q2b, undefined, 'hf-official');
    const mirror = hfDownloadUrl(MODELS.q2b, undefined, 'hf-mirror');
    expect(official.startsWith('https://huggingface.co/')).toBe(true);
    expect(mirror.startsWith('https://hf-mirror.com/')).toBe(true);
    expect(mirror.replace('https://hf-mirror.com', '')).toBe(
      official.replace('https://huggingface.co', ''),
    );
  });

  it('computes deduplicated required models per tier', () => {
    expect(requiredModelsForTier(1).map(m => m.id)).toEqual([MODELS.q08b.id, EMBEDDING_MODEL.id]);
    expect(requiredModelsForTier(2).map(m => m.id)).toEqual(
      expect.arrayContaining([MODELS.q2b.id, MODELS.q08b.id, EMBEDDING_MODEL.id]),
    );
    expect(requiredModelsForTier(2)).toHaveLength(3);
  });

  it('downloads only missing tier models using the selected China mirror', async () => {
    const { bridge, requests } = createFakeBridge([
      { fileName: EMBEDDING_MODEL.file, modelId: EMBEDDING_MODEL.id, size: EMBEDDING_MODEL.approxBytes, modifiedAt: 1 },
    ]);
    const coord = new ModelDownloadCoordinator({
      bridge,
      modelsDir: '/data/user/0/com.mnemopocket/files/models',
      downloadableModels: allDownloadableModels(),
    });
    await coord.refresh();
    coord.setMirror('hf-mirror');

    const res = await coord.downloadTierBundle(2);
    expect(res.skipped).toEqual([EMBEDDING_MODEL.id]);
    expect(res.started).toHaveLength(2);
    expect(res.failed).toEqual([]);
    expect(requests).toHaveLength(2);
    expect(requests.every(r => r.url.startsWith('https://hf-mirror.com/'))).toBe(true);
  });

  it('imports a local GGUF and allows overriding foreground/background/embedding slots', async () => {
    const { bridge } = createFakeBridge([
      { fileName: MODELS.q2b.file, modelId: MODELS.q2b.id, size: MODELS.q2b.approxBytes, modifiedAt: 1 },
    ]);
    const coord = new ModelDownloadCoordinator({
      bridge,
      modelsDir: '/data/user/0/com.mnemopocket/files/models',
      downloadableModels: allDownloadableModels(),
    });
    await coord.refresh();

    const imported = await coord.importLocalGguf();
    expect(imported?.fileName).toBe('my-custom-q4.gguf');
    expect(coord.isInstalled('my-custom-q4.gguf')).toBe(true);

    const installedFiles = coord.installed.map(m => m.fileName);
    const paths = resolveEnginePaths(installedFiles, TIERS[2], {
      foreground: 'my-custom-q4.gguf',
      background: 'missing.gguf',
    });
    expect(paths.foreground).toBe('my-custom-q4.gguf');
    expect(paths.background).toBeNull();
  });
});
