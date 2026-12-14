/**
 * Front/back model resource mutex — spec §3.2.
 * Pure state machine; platform glue (AppState, battery, BG task APIs) feeds it events.
 */
export type AppPhase = 'active' | 'background' | 'inactive';

export interface PowerState {
  charging: boolean;
  batteryLevel: number; // 0..1
}

export const BACKGROUND_GRACE_MS = 60_000;
export const MIN_BATTERY = 0.3;

export type Holder = 'none' | 'foreground' | 'background';

export class ResourceMutex {
  private holder: Holder = 'none';
  private phase: AppPhase = 'active';
  private backgroundSince: number | null = null;
  private foregroundRequested = false;
  private engineReloads = 0;
  private reloadWaiters: Array<() => void> = [];

  constructor(private now: () => number = Date.now) {}

  get current(): Holder {
    return this.holder;
  }

  /**
   * True while a foreground request is waiting for background work to yield.
   */
  get foregroundPending(): boolean {
    return this.foregroundRequested;
  }

  /** True while the background holder is reloading the engine (Tier 2/3 swap). */
  get backgroundModelSwapPending(): boolean {
    return this.engineReloads > 0;
  }

  /**
   * Declares that the engine is about to be reloaded (unload/load a GGUF) and
   * returns a callback to invoke once it has finished, successfully or not.
   *
   * llama.rn cannot safely `stopCompletion()` on a context that is being
   * released, so `acquireForeground` waits for every declared reload to settle
   * before calling `engine.stop()`, and does not count reload time against its
   * wait budget. Declarations are refcounted: prepare and release each declare
   * their own window. Tier 1 never calls this, so chat's fast path is unchanged.
   */
  beginEngineReload(): () => void {
    this.engineReloads++;
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      this.engineReloads--;
      if (this.engineReloads === 0) {
        const waiters = this.reloadWaiters;
        this.reloadWaiters = [];
        for (const wake of waiters) wake();
      }
    };
  }

  /** Resolves once no background engine reload is in flight. */
  waitForBackgroundModelSwap(): Promise<void> {
    if (this.engineReloads === 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      this.reloadWaiters.push(resolve);
    });
  }

  /**
   * Bounded variant: resolves true once no reload is in flight, or false after
   * `withinMs` if a reload is still stuck (e.g. a hung native load). The caller
   * must treat false as "background work is still occupying the engine" and
   * fail fast rather than wait forever. The waiter is removed on timeout so a
   * later settle does not resolve an already-abandoned promise.
   */
  waitForBackgroundModelSwapWithin(withinMs: number): Promise<boolean> {
    if (this.engineReloads === 0) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const waiter = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(true);
      };
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        const i = this.reloadWaiters.indexOf(waiter);
        if (i >= 0) this.reloadWaiters.splice(i, 1);
        resolve(false);
      }, withinMs);
      this.reloadWaiters.push(waiter);
    });
  }

  setPhase(phase: AppPhase): void {
    this.phase = phase;
    if (phase === 'background') this.backgroundSince ??= this.now();
    else this.backgroundSince = null;
  }

  /**
   * Signals that chat needs the model. Background work checks this between
   * steps and aborts, so a manual/forced dream cannot block a chat message.
   */
  requestForeground(): void {
    this.foregroundRequested = true;
  }

  /** Gives up a foreground request that timed out, re-enabling background work. */
  clearForegroundRequest(): void {
    this.foregroundRequested = false;
  }

  acquireForeground(): boolean {
    if (this.holder === 'background') return false; // caller must await releaseBackground / cancel
    this.holder = 'foreground';
    this.foregroundRequested = false;
    return true;
  }

  releaseForeground(): void {
    if (this.holder === 'foreground') this.holder = 'none';
  }

  /** Whether background extraction may start right now. */
  canRunBackground(power: PowerState): boolean {
    if (this.phase === 'active') return false;
    if (this.backgroundSince === null || this.now() - this.backgroundSince < BACKGROUND_GRACE_MS) return false;
    return power.charging || power.batteryLevel > MIN_BATTERY;
  }

  /**
   * Caller contract when true: save foreground KV snapshot → unload foreground
   * model → load background model. Returns false if not allowed.
   */
  acquireBackground(power: PowerState): boolean {
    if (!this.canRunBackground(power) || this.holder === 'background') return false;
    this.holder = 'background';
    return true;
  }

  /**
   * Manual debug trigger: skips background grace period & battery gate,
   * but still enforces strict mutual exclusion with foreground/background holders.
   */
  acquireBackgroundForced(): boolean {
    if (this.holder !== 'none') return false;
    this.holder = 'background';
    return true;
  }

  releaseBackground(): void {
    if (this.holder === 'background') this.holder = 'none';
  }

  /** Android onTrimMemory: background work must abort immediately. */
  onMemoryWarning(): Holder {
    const prev = this.holder;
    if (prev === 'background') this.holder = 'none';
    return prev;
  }
}
