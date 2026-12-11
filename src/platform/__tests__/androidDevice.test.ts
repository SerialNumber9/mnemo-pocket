/**
 * Contract for the JS wrapper around the native free-space probe.
 *
 * `NativeModules` is fixed by the RN Jest preset, so each test installs a fake
 * `MnemoDevice` in an isolated module registry and re-imports `androidDevice`.
 * The wrapper must degrade to `null` (skip precheck) on every unknown, never
 * reject and never fabricate a number.
 */
import * as fs from 'fs';
import * as path from 'path';

const DEVICE_MODULE = path.join(
  __dirname,
  '../../../android/app/src/main/java/com/mnemopocket/MnemoDeviceModule.kt',
);

interface FakeDeviceModule {
  getDeviceInfo?: jest.Mock;
  getPowerState?: jest.Mock;
  getFreeSpace?: jest.Mock;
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

describe('getAndroidRssBytes', () => {
  const MB = 1024 ** 2;

  it('prefers the lightweight getRssBytes method', async () => {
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
    await expect(device.getAndroidRssBytes()).resolves.toBeNull();
  });

  it('returns null when the module exposes neither RSS path', async () => {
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

  it('exposes a lightweight getRssBytes that reuses getDeviceInfo’s PSS expression', () => {
    expect(flat).toContain('fun getRssBytes(promise: Promise)');
    expect(flat).toContain('(Debug.getPss() * 1024L).toDouble()');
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
