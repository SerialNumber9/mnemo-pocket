/**
 * Contracts for the JS wrappers around the native free-space and RSS probes.
 *
 * `NativeModules` is fixed by the RN Jest preset, so each test installs a fake
 * `MnemoDevice` in an isolated module registry and re-imports `androidDevice`.
 * Unavailable samples must be distinguishable from real measurements.
 */
import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_RSS_SAMPLE_INTERVAL_MS, RssSampler } from '../rssSampler';

const DEVICE_MODULE = path.join(
  __dirname,
  '../../../android/app/src/main/java/com/mnemopocket/MnemoDeviceModule.kt',
);

interface FakeDeviceModule {
  getDeviceInfo?: jest.Mock;
  getPowerState?: jest.Mock;
  getFreeSpace?: jest.Mock;
  getRssReading?: jest.Mock;
  getProcessRss?: jest.Mock;
  getRssBytes?: jest.Mock;
}

function loadDevice(native: FakeDeviceModule | undefined) {
  let isolated!: typeof import('../androidDevice');
  jest.isolateModules(() => {
    const rn = require('react-native') as typeof import('react-native');
    const NativeModules = rn.NativeModules as unknown as Record<string, unknown>;
    if (native) {
      NativeModules.MnemoDevice = native;
    } else {
      delete NativeModules.MnemoDevice;
    }
    isolated = require('../androidDevice') as typeof import('../androidDevice');
  });
  return isolated;
}

describe('getFreeDiskBytes', () => {
  const modelsDir = '/data/user/0/com.mnemopocket/files/models';

  it('returns the native byte count for the requested path', async () => {
    const getFreeSpace = jest.fn(async () => 3.5 * 1024 ** 3);
    const device = loadDevice({ getFreeSpace });

    await expect(device.getFreeDiskBytes(modelsDir)).resolves.toBe(3.5 * 1024 ** 3);
    expect(getFreeSpace).toHaveBeenCalledWith(modelsDir);
  });

  it('returns null when the native module is absent', async () => {
    const device = loadDevice(undefined);
    await expect(device.getFreeDiskBytes(modelsDir)).resolves.toBeNull();
  });

  it('returns null when an older native build lacks getFreeSpace', async () => {
    const device = loadDevice({ getDeviceInfo: jest.fn() });
    await expect(device.getFreeDiskBytes(modelsDir)).resolves.toBeNull();
  });

  it('returns null instead of rejecting when the native call fails', async () => {
    const device = loadDevice({
      getFreeSpace: jest.fn(async () => {
        throw new Error('FREE_SPACE_ERR');
      }),
    });
    await expect(device.getFreeDiskBytes(modelsDir)).resolves.toBeNull();
  });

  it.each([Number.NaN, Infinity, -1, '123' as unknown as number])(
    'returns null for a non-finite or negative value (%p)',
    async value => {
      const device = loadDevice({ getFreeSpace: jest.fn(async () => value) });
      await expect(device.getFreeDiskBytes(modelsDir)).resolves.toBeNull();
    },
  );

  it('accepts zero free bytes as a known value', async () => {
    const device = loadDevice({ getFreeSpace: jest.fn(async () => 0) });
    await expect(device.getFreeDiskBytes(modelsDir)).resolves.toBe(0);
  });
});

describe('RSS source', () => {
  it.each([
    ['activity_manager', 'activity_manager'],
    ['debug_pss', 'debug_pss'],
    ['none', 'none'],
    [undefined, 'none'],
    ['bogus', 'none'],
    [null, 'none'],
    ['', 'none'],
  ])('normalizes %p to %p', (input, expected) => {
    const { normalizeRssSource } = loadDevice(undefined);
    expect(normalizeRssSource(input)).toBe(expected);
  });

  it.each(['activity_manager', 'debug_pss', 'none'])(
    'preserves the native snapshot source %s from a single read',
    async rssSource => {
      const snapshot = { rssBytes: rssSource === 'none' ? 0 : 312 * 1024 ** 2, rssSource };
      const getDeviceInfo = jest.fn(async () => snapshot);
      const device = loadDevice({ getDeviceInfo });
      await expect(device.getAndroidDeviceInfo()).resolves.toEqual(snapshot);
      expect(getDeviceInfo).toHaveBeenCalledTimes(1);
    },
  );

  it('normalizes a malformed snapshot source without replacing a valid byte count', async () => {
    const device = loadDevice({
      getDeviceInfo: jest.fn(async () => ({ rssBytes: 2048, rssSource: 'bogus' })),
    });
    await expect(device.getAndroidDeviceInfo()).resolves.toEqual({ rssBytes: 2048, rssSource: 'none' });
  });
});

describe('getAndroidRssReading', () => {
  it.each([
    ['activity_manager', 'activity_manager'],
    ['debug_pss', 'debug_pss'],
    ['bogus', 'none'],
  ])('takes bytes and source from one %s reading', async (source, expected) => {
    const bytes = 312 * 1024 ** 2;
    const getRssReading = jest.fn(async () => ({ bytes, source }));
    const getProcessRss = jest.fn();
    const getRssBytes = jest.fn();
    const getDeviceInfo = jest.fn();
    const device = loadDevice({ getRssReading, getProcessRss, getRssBytes, getDeviceInfo });

    await expect(device.getAndroidRssReading()).resolves.toEqual({ bytes, source: expected });
    expect(getRssReading).toHaveBeenCalledTimes(1);
    expect(getProcessRss).not.toHaveBeenCalled();
    expect(getRssBytes).not.toHaveBeenCalled();
    expect(getDeviceInfo).not.toHaveBeenCalled();
  });

  it('never retries an unavailable or failed reading through a legacy method', async () => {
    const getRssReading = jest.fn()
      .mockResolvedValueOnce({ bytes: 0, source: 'none' })
      .mockRejectedValueOnce(new Error('RSS_ERR'))
      .mockResolvedValueOnce({ bytes: 1024, source: 'debug_pss' });
    const getProcessRss = jest.fn();
    const device = loadDevice({ getRssReading, getProcessRss });

    await expect(device.getAndroidRssReading()).resolves.toBeNull();
    await expect(device.getAndroidRssReading()).resolves.toBeNull();
    await expect(device.getAndroidRssBytes()).resolves.toBe(1024);
    expect(getRssReading).toHaveBeenCalledTimes(3);
    expect(getProcessRss).not.toHaveBeenCalled();
  });
});

describe('getAndroidRssBytes', () => {
  const MB = 1024 ** 2;

  it('prefers ActivityManager bytes, including samples larger than 2 GiB', async () => {
    const getProcessRss = jest.fn(async () => 3072 * MB);
    const getRssBytes = jest.fn();
    const getDeviceInfo = jest.fn();
    const device = loadDevice({ getProcessRss, getRssBytes, getDeviceInfo });

    await expect(device.getAndroidRssBytes()).resolves.toBe(3072 * MB);
    expect(getProcessRss).toHaveBeenCalledTimes(1);
    expect(getRssBytes).not.toHaveBeenCalled();
    expect(getDeviceInfo).not.toHaveBeenCalled();
  });

  it('keeps the last sample when both native probes fail, then recovers', async () => {
    // The legacy alias would just repeat the same failed probes.
    const getProcessRss = jest
      .fn()
      .mockResolvedValueOnce(512 * MB)
      .mockRejectedValueOnce(new Error('RSS_ERR'))
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(640 * MB);
    const getRssBytes = jest.fn();
    const getDeviceInfo = jest.fn();
    const device = loadDevice({ getProcessRss, getRssBytes, getDeviceInfo });
    const onSample = jest.fn();
    const logError = jest.fn();
    const sampler = new RssSampler({
      sample: device.getAndroidRssReading,
      onSample,
      logError,
    });
    jest.useFakeTimers();
    try {
      sampler.start();
      await jest.advanceTimersByTimeAsync(2 * DEFAULT_RSS_SAMPLE_INTERVAL_MS);
      expect(onSample.mock.calls).toEqual([[{ bytes: 512 * MB, source: 'none' }]]);
      expect(logError).toHaveBeenCalledTimes(2);
      expect(logError).toHaveBeenLastCalledWith(expect.any(String), null);
      expect(getRssBytes).not.toHaveBeenCalled();
      expect(getDeviceInfo).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(DEFAULT_RSS_SAMPLE_INTERVAL_MS);
      expect(onSample.mock.calls).toEqual([
        [{ bytes: 512 * MB, source: 'none' }],
        [{ bytes: 640 * MB, source: 'none' }],
      ]);
    } finally {
      sampler.dispose();
      jest.useRealTimers();
    }
  });

  it.each([0, -1, 512 * MB])(
    'preserves the native startup RSS (%p) but drops unknown periodic samples',
    async rssBytes => {
      const profile = { totalRamBytes: 4096 * MB, gpuAccel: false };
      const getDeviceInfo = jest.fn(async () => ({ ...profile, rssBytes }));
      const device = loadDevice({ getDeviceInfo });

      await expect(device.getAndroidDeviceInfo()).resolves.toEqual({
        ...profile,
        rssBytes,
        rssSource: 'none', // Legacy snapshots have no source.
      });
      await expect(device.getAndroidRssBytes()).resolves.toBe(rssBytes > 0 ? rssBytes : null);
    },
  );

  it('prefers the lightweight getRssBytes method on builds without getProcessRss', async () => {
    const getRssBytes = jest.fn(async () => 512 * MB);
    const getDeviceInfo = jest.fn(async () => ({ rssBytes: 1 * MB }));
    const device = loadDevice({ getRssBytes, getDeviceInfo });

    await expect(device.getAndroidRssBytes()).resolves.toBe(512 * MB);
    expect(getDeviceInfo).not.toHaveBeenCalled();
  });

  it('falls back to getDeviceInfo().rssBytes on older native builds', async () => {
    const getDeviceInfo = jest.fn(async () => ({ rssBytes: 384 * MB }));
    const device = loadDevice({ getDeviceInfo });

    await expect(device.getAndroidRssBytes()).resolves.toBe(384 * MB);
    expect(getDeviceInfo).toHaveBeenCalledTimes(1);
  });

  it('returns null when the native module is absent', async () => {
    const device = loadDevice(undefined);
    await expect(device.getAndroidDeviceInfo()).resolves.toMatchObject({ rssBytes: 0, rssSource: 'none' });
    await expect(device.getAndroidRssBytes()).resolves.toBeNull();
  });

  it('returns null when the module exposes no RSS path', async () => {
    const device = loadDevice({ getPowerState: jest.fn() });
    await expect(device.getAndroidRssBytes()).resolves.toBeNull();
  });

  it('returns null instead of rejecting when getRssBytes fails', async () => {
    const device = loadDevice({
      getRssBytes: jest.fn(async () => {
        throw new Error('RSS_ERR');
      }),
    });
    await expect(device.getAndroidRssBytes()).resolves.toBeNull();
  });

  it('returns null when the getDeviceInfo fallback fails', async () => {
    const device = loadDevice({
      getDeviceInfo: jest.fn(async () => {
        throw new Error('DEVICE_INFO_ERR');
      }),
    });
    await expect(device.getAndroidDeviceInfo()).resolves.toMatchObject({ rssBytes: 0, rssSource: 'none' });
    await expect(device.getAndroidRssBytes()).resolves.toBeNull();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '123' as unknown as number])(
    'returns null for a non-positive or non-finite getRssBytes value (%p)',
    async value => {
      const device = loadDevice({ getRssBytes: jest.fn(async () => value) });
      await expect(device.getAndroidRssBytes()).resolves.toBeNull();
    },
  );

  it('returns null when the getDeviceInfo fallback reports a non-positive rss', async () => {
    // Debug.getPss() is 0 on a non-debuggable process; that is "unknown", not 0 MB.
    const device = loadDevice({ getDeviceInfo: jest.fn(async () => ({ rssBytes: 0 })) });
    await expect(device.getAndroidRssBytes()).resolves.toBeNull();
  });
});

describe('MnemoDeviceModule RSS native contract', () => {
  const kt = fs.readFileSync(DEVICE_MODULE, 'utf8');
  const flat = kt.replace(/\s+/g, ' ');

  it('reads total PSS for this PID and converts KB to bytes with 64-bit arithmetic', () => {
    expect(flat).toContain('getProcessMemoryInfo(intArrayOf(Process.myPid()))');
    expect(flat).toContain('firstOrNull()?.totalPss');
    expect(flat).toContain('if (amKb > 0L) return RssReading(amKb * 1024L, "activity_manager")');
    expect(kt.match(/\.getProcessMemoryInfo\(/g)).toHaveLength(1);
  });

  it('uses Debug only after an invalid system sample in a debuggable app', () => {
    expect(flat).toContain('catch (_: Exception) { 0L } if (amKb > 0L)');
    expect(flat).toContain('ApplicationInfo.FLAG_DEBUGGABLE');
    expect(flat.indexOf('if (amKb > 0L)')).toBeLessThan(flat.indexOf('if (debuggable)'));
    expect(flat).toContain('if (debuggable) { val debugKb = try { Debug.getPss() } catch (_: Exception) { 0L }');
    expect(flat).toContain('if (debugKb > 0L) return RssReading(debugKb * 1024L, "debug_pss")');
    expect(flat).toContain('return RssReading(0L, "none")');
    expect(kt.match(/Debug\.getPss\(\)/g)).toHaveLength(1);
  });

  it('exports both fields from one reading at startup and on every foreground tick', () => {
    expect(flat).toContain('val rss = readProcessRss(am)');
    expect(flat).toContain('putDouble("rssBytes", rss.bytes.toDouble()) putString("rssSource", rss.source)');
    expect(flat).toContain('@ReactMethod fun getRssReading(promise: Promise) { try { val rss = readProcessRss()');
    expect(flat).toContain('putDouble("bytes", rss.bytes.toDouble()) putString("source", rss.source)');
  });

  it('preserves both numeric bridge methods using the same probe', () => {
    expect(flat).toContain('@ReactMethod fun getProcessRss(promise: Promise)');
    expect(flat).toContain('promise.resolve(readProcessRss().bytes.toDouble())');
    expect(flat).toContain('@ReactMethod fun getRssBytes(promise: Promise) = getProcessRss(promise)');
    expect(flat).toContain('promise.reject("RSS_ERR", e)');
  });
});

describe('MnemoDeviceModule free-space native contract', () => {
  const kt = fs.readFileSync(DEVICE_MODULE, 'utf8');
  const flat = kt.replace(/\s+/g, ' ');

  it('exposes getFreeSpace and reports StatFs available bytes', () => {
    expect(flat).toContain('fun getFreeSpace(path: String, promise: Promise)');
    expect(flat).toContain('StatFs(target.absolutePath)');
    expect(flat).toContain('stat.availableBytes.toDouble()');
    expect(flat).toContain('promise.reject("FREE_SPACE_ERR", e)');
  });

  it('walks up to the nearest existing ancestor for a not-yet-created models dir', () => {
    expect(flat).toContain('while (!target.exists())');
    expect(flat).toContain('target = target.parentFile');
  });
});
