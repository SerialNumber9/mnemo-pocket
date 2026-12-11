/**
 * Foreground-only periodic process-RSS sampler.
 *
 * `getAndroidDeviceInfo()` snapshots RSS once at startup, so the memory-health
 * indicator and the Model Hub's RSS row go stale as models load or unload
 * during a long session. This sampler refreshes just the RSS number while the
 * app is in the foreground; it never touches models, the mutex, or the dreamer.
 *
 * Everything is injected (clock via Jest fake timers, `sample`, `onSample`,
 * `logError`) so the lifecycle is unit-testable without React Native.
 *
 * Failure policy: a failed or unavailable sample is logged and dropped, the
 * caller keeps its previous value, and the timer stays armed for the next
 * interval. Nothing is ever thrown into React.
 */
export interface RssSamplerDeps {
  /** Sampling period; production uses the 60s default. */
  intervalMs?: number;
  /** Reads process RSS in bytes, or `null` when the platform cannot tell. */
  sample: () => Promise<number | null>;
  /** Receives validated, finite, strictly-positive byte counts. */
  onSample: (bytes: number) => void;
  logError?: (message: string, error: unknown) => void;
}

export const DEFAULT_RSS_SAMPLE_INTERVAL_MS = 60_000;

export class RssSampler {
  private readonly intervalMs: number;
  private readonly sample: () => Promise<number | null>;
  private readonly onSample: (bytes: number) => void;
  private readonly logError: (message: string, error: unknown) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** True while the app is in the foreground and the periodic timer is armed. */
  private running = false;
  /** True while a sample is unresolved; ticks during that window are skipped. */
  private inFlight = false;
  private disposed = false;

  constructor(deps: RssSamplerDeps) {
    this.intervalMs = deps.intervalMs ?? DEFAULT_RSS_SAMPLE_INTERVAL_MS;
    this.sample = deps.sample;
    this.onSample = deps.onSample;
    this.logError =
      deps.logError ?? ((message, error) => console.warn(message, error));
  }

  /**
   * Sample immediately, then once per interval. Idempotent: a second call while
   * already running neither samples again nor stacks a second timer.
   */
  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    // tick() handles its own failures; the catch is belt-and-braces so a
    // synchronous throw can never become an unhandled rejection.
    this.tick().catch(() => undefined);
    this.timer = setInterval(() => {
      this.tick().catch(() => undefined);
    }, this.intervalMs);
  }

  /** Stop the periodic timer (background/inactive). Does not sample. */
  pause(): void {
    this.running = false;
    this.clearTimer();
  }

  /**
   * Feed this the same AppState events that drive ResourceMutex.setPhase.
   * Anything other than `'active'` (including `'inactive'`) pauses; a
   * transition back to `'active'` samples immediately and re-arms the timer.
   */
  handleAppState(state: string): void {
    if (this.disposed) return;
    if (state === 'active') this.start();
    else this.pause();
  }

  /** Permanent teardown (provider unmount): clears the timer and drops results. */
  dispose(): void {
    this.disposed = true;
    this.running = false;
    this.clearTimer();
  }

  private async tick(): Promise<void> {
    if (this.disposed || !this.running || this.inFlight) return;
    this.inFlight = true;
    let bytes: number | null;
    try {
      bytes = await this.sample();
    } catch (error) {
      this.inFlight = false;
      // A sample that lands after dispose is discarded without logging: the
      // provider is gone and there is no reader left for the value.
      if (!this.disposed) {
        this.logError('[rssSampler] RSS sample failed', error);
      }
      return;
    }
    this.inFlight = false;
    if (this.disposed) return;
    if (
      bytes === null ||
      typeof bytes !== 'number' ||
      !Number.isFinite(bytes) ||
      bytes <= 0
    ) {
      // Includes Debug.getPss()'s 0 on non-debuggable processes: report unknown
      // and keep the caller's previous value rather than showing 0 MB.
      this.logError('[rssSampler] RSS sample unavailable', bytes);
      return;
    }
    try {
      this.onSample(bytes);
    } catch (error) {
      this.logError('[rssSampler] RSS sample handler failed', error);
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
