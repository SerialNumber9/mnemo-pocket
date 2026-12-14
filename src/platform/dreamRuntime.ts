/**
 * Process-wide registry of the live App runtime, plus the gate that keeps a
 * headless dream and the App's own engine binding from overlapping.
 *
 * Two questions this module answers, both with module-level state only:
 *
 *  - `getAppDreamRuntime()`: is the React UI (AppContext) alive in this
 *    process? The UI owns the memory driver and the one real engine, so a
 *    headless tick when it is alive must be a no-op (docs §6, case A).
 *  - `beginHeadlessRuntime()`: is a headless dream already running? A cycle can
 *    outlive the 15-minute WorkManager period, and the next tick would start a
 *    second JS task on the same ReactHost. The gate makes those ticks cheap
 *    no-ops instead of two competing extraction runs.
 *
 * Deliberately pure memory: no DB, no native modules, no React Native import.
 * AppContext registers after its stores are ready and unregisters on unmount.
 */

/** Opaque marker meaning "the live App UI is mounted in this process". */
export interface AppDreamRuntime {
  readonly kind: 'app';
}

let appRuntime: AppDreamRuntime | null = null;

/**
 * Registers the live App runtime and returns an unregister callback.
 *
 * The callback only clears the registry when *this* registration is still the
 * current one: a stale cleanup (e.g. a remount that already registered a new
 * runtime) must not erase the newer object.
 */
export function registerAppDreamRuntime(runtime: AppDreamRuntime): () => void {
  appRuntime = runtime;
  return () => {
    if (appRuntime === runtime) appRuntime = null;
  };
}

/**
 * The registered App runtime, or null. Pure read (no side effects) so the
 * headless path can call it before deciding whether to take the gate.
 */
export function getAppDreamRuntime(): AppDreamRuntime | null {
  return appRuntime;
}

let headlessActive = false;
let idleWaiters: Array<() => void> = [];

/**
 * Takes the headless gate. Returns a finish callback, or null when another
 * headless run already holds it (that caller must not release someone else's
 * gate). The returned callback is idempotent.
 */
export function beginHeadlessRuntime(): (() => void) | null {
  if (headlessActive) return null;
  headlessActive = true;
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    headlessActive = false;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const wake of waiters) wake();
  };
}

/** True while a headless dream holds the gate. */
export function isHeadlessRuntimeActive(): boolean {
  return headlessActive;
}

/**
 * Resolves once no headless dream is running, or after `timeoutMs` when one is
 * still stuck. The timeout is mandatory in spirit: the headless task has crash
 * points and can hang, and the App must open anyway — a briefly overlapping
 * engine beats an App that never initializes. Logs a warning on timeout.
 */
export function waitForHeadlessRuntimeIdle(timeoutMs = 30_000): Promise<void> {
  if (!headlessActive) return Promise.resolve();
  return new Promise<void>(resolve => {
    let done = false;
    let timer: ReturnType<typeof setTimeout>;
    const waiter = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      const i = idleWaiters.indexOf(waiter);
      if (i >= 0) idleWaiters.splice(i, 1);
      console.warn(
        `[dreamRuntime] headless dream still running after ${timeoutMs}ms; App init continues`,
      );
      resolve();
    }, timeoutMs);
    idleWaiters.push(waiter);
  });
}
