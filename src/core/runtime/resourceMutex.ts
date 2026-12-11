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

  constructor(private now: () => number = Date.now) {}

  get current(): Holder {
    return this.holder;
  }

  /** True while a foreground request is waiting for background work to yield. */
  get foregroundPending(): boolean {
    return this.foregroundRequested;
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
