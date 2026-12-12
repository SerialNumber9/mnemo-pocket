/**
 * App-runtime registry and headless gate (docs §6, cases A/B).
 *
 * The two pieces of module state are process-wide, so each test re-imports the
 * module in an isolated registry to start from a clean slate.
 */
type DreamRuntime = typeof import('../dreamRuntime');

function fresh(): DreamRuntime {
  let mod!: DreamRuntime;
  jest.isolateModules(() => {
    mod = require('../dreamRuntime') as DreamRuntime;
  });
  return mod;
}

describe('App runtime registry', () => {
  it('returns the registered object and null after unregistering', () => {
    const rt = fresh();
    const obj = { kind: 'app' as const };
    const off = rt.registerAppDreamRuntime(obj);
    expect(rt.getAppDreamRuntime()).toBe(obj);
    off();
    expect(rt.getAppDreamRuntime()).toBeNull();
  });

  it('a stale unregister does not clear a newer registration', () => {
    const rt = fresh();
    const first = { kind: 'app' as const };
    const second = { kind: 'app' as const };
    const offFirst = rt.registerAppDreamRuntime(first);
    rt.registerAppDreamRuntime(second);
    offFirst();
    expect(rt.getAppDreamRuntime()).toBe(second);
  });
});

describe('headless gate', () => {
  it('is active between begin and finish', () => {
    const rt = fresh();
    expect(rt.isHeadlessRuntimeActive()).toBe(false);
    const finish = rt.beginHeadlessRuntime();
    expect(finish).not.toBeNull();
    expect(rt.isHeadlessRuntimeActive()).toBe(true);
    finish!();
    expect(rt.isHeadlessRuntimeActive()).toBe(false);
  });

  it('waitForHeadlessRuntimeIdle resolves only after finish', async () => {
    const rt = fresh();
    const finish = rt.beginHeadlessRuntime()!;
    let resolved = false;
    const waiting = rt.waitForHeadlessRuntimeIdle(10_000).then(() => {
      resolved = true;
    });
    // Give the promise chain a turn; it must still be pending.
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(false);
    finish();
    await waiting;
    expect(resolved).toBe(true);
  });

  it('is re-entrant-safe: a second begin returns null and does not extend the first', () => {
    const rt = fresh();
    const finish = rt.beginHeadlessRuntime()!;
    expect(rt.beginHeadlessRuntime()).toBeNull();
    // Finishing the original still clears the gate; the rejected second begin
    // owns nothing and cannot keep it open.
    finish();
    expect(rt.isHeadlessRuntimeActive()).toBe(false);
    // A later begin succeeds again.
    const again = rt.beginHeadlessRuntime();
    expect(again).not.toBeNull();
    again!();
  });

  it('finish is idempotent', () => {
    const rt = fresh();
    const finish = rt.beginHeadlessRuntime()!;
    const other = rt.beginHeadlessRuntime();
    expect(other).toBeNull();
    finish();
    finish();
    expect(rt.isHeadlessRuntimeActive()).toBe(false);
  });

  it('times out (and warns) instead of hanging when finish never comes', async () => {
    const rt = fresh();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    rt.beginHeadlessRuntime();
    expect(rt.isHeadlessRuntimeActive()).toBe(true);
    // A short timeout: must resolve on its own.
    await rt.waitForHeadlessRuntimeIdle(50);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    // The gate is still active — the timeout does not force-release it.
    expect(rt.isHeadlessRuntimeActive()).toBe(true);
  });

  it('resolves immediately when idle', async () => {
    const rt = fresh();
    await expect(rt.waitForHeadlessRuntimeIdle(1_000)).resolves.toBeUndefined();
  });
});
