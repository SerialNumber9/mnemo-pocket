import { ResourceMutex } from '../runtime/resourceMutex';

describe('ResourceMutex background engine reload barrier', () => {
  it('reports no swap until a reload is declared, and resolves when it settles', async () => {
    const mutex = new ResourceMutex();
    expect(mutex.backgroundModelSwapPending).toBe(false);
    await expect(mutex.waitForBackgroundModelSwap()).resolves.toBeUndefined();

    const settle = mutex.beginEngineReload();
    expect(mutex.backgroundModelSwapPending).toBe(true);

    let resolved = false;
    mutex.waitForBackgroundModelSwap().then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    settle();
    expect(mutex.backgroundModelSwapPending).toBe(false);
    await expect(mutex.waitForBackgroundModelSwap()).resolves.toBeUndefined();
    expect(resolved).toBe(true);
  });

  it('is refcounted across prepare and release windows', async () => {
    const mutex = new ResourceMutex();
    const settlePrepare = mutex.beginEngineReload();
    const settleRelease = mutex.beginEngineReload();
    expect(mutex.backgroundModelSwapPending).toBe(true);

    settlePrepare();
    // One window still open: still pending.
    expect(mutex.backgroundModelSwapPending).toBe(true);

    settleRelease();
    expect(mutex.backgroundModelSwapPending).toBe(false);
  });

  it('ignores a double settle of the same reload', () => {
    const mutex = new ResourceMutex();
    const settle = mutex.beginEngineReload();
    settle();
    settle();
    expect(mutex.backgroundModelSwapPending).toBe(false);
  });

  it('leaves no swap registered for a Tier 1 style caller', () => {
    const mutex = new ResourceMutex();
    mutex.acquireBackgroundForced();
    // A shared-model dream never declares a reload, so chat can stop() at once.
    expect(mutex.backgroundModelSwapPending).toBe(false);
    mutex.releaseBackground();
    expect(mutex.current).toBe('none');
  });
});
