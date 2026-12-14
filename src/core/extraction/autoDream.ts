import { BACKGROUND_GRACE_MS, ResourceMutex, type PowerState } from '../runtime/resourceMutex';
import type { DreamReport } from './dreamer';

/**
 * In-process automatic background dream scheduler.
 *
 * React Native cannot keep JS timers alive reliably once the process is frozen,
 * so this intentionally does not use a background task API. It only reacts to
 * AppState transitions while the process is alive: enter background, wait the
 * spec's 60s grace period, then ask the existing BackgroundDreamer for one
 * cycle. The dreamer's ResourceMutex remains the single authority for
 * foreground/background exclusion and the battery gate; this class only owns
 * the timer and the "yield when the user comes back" signal.
 *
 * A skipped tick (low battery, no persona yet, foreground still holding the
 * engine) is not final: the scheduler re-arms itself with exponential backoff
 * so a device that is plugged in later still gets its extraction. A completed
 * cycle that processed messages re-arms after `minIntervalMs` to drain the
 * backlog, up to `maxCycles` rounds per background session. While charging, a
 * skipped tick retries up to `chargingMaxRetryMs` and a productive session
 * keeps rotating after `chargingMinIntervalMs`, bounded by `maxChargingCycles`
 * rounds — charging is the main overnight extraction window, so it is relaxed
 * but still bounded. Every re-armed tick still goes through the same mutex
 * grace/power gate, and only one timer and one run can exist at a time.
 */
export type AutoDreamPhase = 'active' | 'background' | 'inactive';

export interface AutoDreamDreamer {
  run(personaId: string, power: PowerState, opts?: { force?: boolean }): Promise<DreamReport>;
}

export interface AutoDreamDeps {
  mutex: ResourceMutex;
  dreamer: AutoDreamDreamer;
  getPowerState: () => Promise<PowerState>;
  /** Persona to extract for; null when the app has not loaded one yet. */
  getPersonaId: () => string | null;
  /**
   * True while the demo/mock engine is the active inference target. The mock's
   * JSON branch emits keyword-guessed facts, so an automatic cycle must never
   * run under it: those guesses would be persisted as real memories and later
   * look "already known" to a real model's conflict resolution. Deciding this
   * here keeps `BackgroundDreamer` unaware of which engine is bound.
   */
  isMockEngine: () => boolean;
  /** Abort any in-flight generation so a returning user gets the engine back. */
  stopInFlight?: () => void;
  logError?: (message: string, error: unknown) => void;
  /** Overridable for tests; production always uses the spec's 60s. */
  graceMs?: number;
  /** First backoff delay after a skipped tick. Doubles up to `maxRetryMs`. */
  minRetryMs?: number;
  /** Backoff ceiling for skipped ticks. */
  maxRetryMs?: number;
  /** Delay between successive cycles while a backlog remains. */
  minIntervalMs?: number;
  /** Maximum cycles per background session (reset on each new background entry). */
  maxCycles?: number;
  /**
   * Retry ceiling for skipped ticks while the device is charging. Default 60s.
   * Charging is the main overnight extraction window, so a skipped tick (no
   * persona yet, engine still held, transient error) is retried sooner than the
   * non-charging 300s ceiling. Read at the moment the delay is computed.
   */
  chargingMaxRetryMs?: number;
  /**
   * Delay between successive cycles while charging and a backlog remains.
   * Default 30s. One dreamer.run is itself capped at 30 messages, so a 30s gap
   * does not turn the engine into a resident load; every round still re-passes
   * the mutex gate, so an unplugged low-battery device is stopped on the next
   * round.
   */
  chargingMinIntervalMs?: number;
  /**
   * Cycle ceiling per background session while charging. Default 60 rounds
   * (~30 minutes at 30s gaps plus dreamer time). Deliberately bounded so a
   * misbehaving dreamer cannot spin all night; the budget is renewed by the
   * next new background session or reset(), same as `maxCycles`.
   */
  maxChargingCycles?: number;
}

/** What one tick achieved, used to decide whether and when to re-arm. */
type TickOutcome = 'skipped' | 'completed' | 'aborted';

/**
 * Why the last automatic tick skipped. Diagnostic only: every skip re-arms with
 * the same exponential backoff, and none of these reach DreamReport because the
 * automatic path produces no report when it does not run the dreamer.
 */
export type TickSkipReason = 'mock_engine' | 'no_persona' | 'mutex_denied' | 'error';

export class AutoDreamScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private phase: AutoDreamPhase = 'active';
  private running = false;
  private disposed = false;
  private requestedForeground = false;
  private readonly graceMs: number;
  private readonly minRetryMs: number;
  private readonly maxRetryMs: number;
  private readonly minIntervalMs: number;
  private readonly maxCycles: number;
  private readonly chargingMaxRetryMs: number;
  private readonly chargingMinIntervalMs: number;
  private readonly maxChargingCycles: number;
  private readonly logError: (message: string, error: unknown) => void;
  /** Current backoff delay for skipped ticks; grows on each skip. */
  private retryDelayMs: number;
  /** Completed cycles in the current background session. */
  private cycleCount = 0;
  /** Why the most recent tick skipped, or null after a completed cycle. */
  private lastSkip: TickSkipReason | null = null;

  constructor(private deps: AutoDreamDeps) {
    this.graceMs = deps.graceMs ?? BACKGROUND_GRACE_MS;
    this.minRetryMs = deps.minRetryMs ?? 60_000;
    this.maxRetryMs = deps.maxRetryMs ?? 300_000;
    this.minIntervalMs = deps.minIntervalMs ?? 60_000;
    this.maxCycles = deps.maxCycles ?? 5;
    this.chargingMaxRetryMs = deps.chargingMaxRetryMs ?? 60_000;
    this.chargingMinIntervalMs = deps.chargingMinIntervalMs ?? 30_000;
    this.maxChargingCycles = deps.maxChargingCycles ?? 60;
    this.retryDelayMs = this.minRetryMs;
    this.logError =
      deps.logError ?? ((message, error) => console.warn(message, error));
  }

  /**
   * Diagnostic: why the most recent tick skipped, or null after a completed
   * cycle. Not part of the scheduling contract; exposed so tests and logs can
   * tell a mock-engine skip from a battery/persona one.
   */
  get lastSkipReason(): TickSkipReason | null {
    return this.lastSkip;
  }

  /** Feed this the same AppState events that drive ResourceMutex.setPhase. */
  handleAppState(state: string): void {
    if (this.disposed) return;
    const next: AutoDreamPhase =
      state === 'background' ? 'background' : state === 'active' ? 'active' : 'inactive';
    const prev = this.phase;
    this.phase = next;

    if (next === 'background') {
      // Repeated background events must not stack timers or runs.
      if (prev === 'background') return;
      // A fresh background session gets a fresh retry/cycle budget.
      this.retryDelayMs = this.minRetryMs;
      this.cycleCount = 0;
      this.scheduleIn(this.graceMs);
      return;
    }

    this.cancelTimer();
    if (next === 'active') this.yieldToForeground();
  }

  /** Android onTrimMemory: drop the timer and abort an in-flight dream. */
  onTrimMemory(): void {
    if (this.disposed) return;
    this.cancelTimer();
    this.yieldToForeground();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
    this.clearForegroundRequest();
  }

  /**
   * Clear the skipped-tick backoff and cycle budget. Called when the active
   * persona changes: the backlog of the new persona has not been attempted, so
   * the old persona's exhausted retries and cycle cap must not carry over. The
   * already-scheduled timer is left alone — a persona switch never cancels
   * pending background work.
   */
  reset(): void {
    this.retryDelayMs = this.minRetryMs;
    this.cycleCount = 0;
    this.lastSkip = null;
  }

  private scheduleIn(delayMs: number): void {
    if (this.disposed || this.phase !== 'background' || this.timer !== null || this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      // tick() catches its own errors; the extra catch is belt-and-braces so a
      // synchronous throw can never become an unhandled rejection.
      this.tick().catch(() => undefined);
    }, delayMs);
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.phase !== 'background' || this.running) return;
    this.running = true;
    let outcome: TickOutcome = 'aborted';
    let report: DreamReport | null = null;
    // Power read for this tick, passed to afterTick so charging only affects
    // the next computed delay. Null on paths that skip before reading it (mock
    // engine) or when the read itself throws.
    let power: PowerState | null = null;
    try {
      // Cheapest check first: under the demo/mock engine an automatic cycle
      // would persist heuristic keyword guesses as facts, so skip before
      // touching the battery or the mutex. The skipped-tick backoff below is
      // unchanged, so a real model downloaded later still gets its cycles.
      if (this.deps.isMockEngine()) {
        this.lastSkip = 'mock_engine';
        outcome = 'skipped';
        return;
      }
      power = await this.deps.getPowerState();
      // Re-check after the async read: the app may have returned to the
      // foreground while we were asking for the battery state.
      if (this.disposed || this.phase !== 'background') return;
      const personaId = this.deps.getPersonaId();
      if (!personaId) {
        this.lastSkip = 'no_persona';
        outcome = 'skipped';
        return;
      }
      // Reuse the dreamer's mutex gate (grace + charging/battery). Calling run
      // without `force` keeps the automatic path on the spec's background rules.
      if (!this.deps.mutex.canRunBackground(power)) {
        this.lastSkip = 'mutex_denied';
        outcome = 'skipped';
        return;
      }
      report = await this.deps.dreamer.run(personaId, power);
      this.lastSkip = null;
      outcome = 'completed';
    } catch (error) {
      // Never surface to React: background failures are best-effort. Treat the
      // failure like a skip so the next backoff tick can try again.
      this.logError('[autoDream] automatic background extraction failed', error);
      this.lastSkip = 'error';
      outcome = 'skipped';
    } finally {
      this.running = false;
      this.clearForegroundRequest();
      this.afterTick(outcome, report, power);
    }
  }

  /**
   * Decide whether another tick is worth scheduling. Called only after
   * `running` is cleared so `scheduleIn` is allowed to arm the timer.
   *
   * `power` is the state read by this tick. Charging only changes delays
   * computed here ("the next calculation"); it never shortens a timer already
   * armed, and plugging in produces no AppState event that would force a tick.
   */
  private afterTick(
    outcome: TickOutcome,
    report: DreamReport | null,
    power: PowerState | null,
  ): void {
    if (this.disposed || this.phase !== 'background') return;

    const charging = power?.charging === true;

    if (outcome === 'skipped') {
      if (charging) {
        // Backoff accrued before plugging in (possibly at the 300s ceiling)
        // must not keep doubling at that ceiling after plug-in: restart from
        // the floor and use the charging ceiling from here on.
        this.retryDelayMs = this.minRetryMs;
      }
      const cap = charging ? this.chargingMaxRetryMs : this.maxRetryMs;
      const delay = this.retryDelayMs;
      this.retryDelayMs = Math.min(this.retryDelayMs * 2, cap);
      this.scheduleIn(delay);
      return;
    }
    if (outcome !== 'completed') return;

    this.cycleCount += 1;
    // A report with processed messages and no skip reason means the dreamer
    // found work and finished it; more may remain behind the 30-message cap.
    const hasMoreWork = report !== null && report.processedMessages > 0 && !report.skippedReason;
    if (!hasMoreWork) return;
    // Charging keeps a productive session rotating, bounded by a larger cycle
    // ceiling; a non-charging device keeps the original maxCycles budget.
    const cap = charging ? this.maxChargingCycles : this.maxCycles;
    if (this.cycleCount >= cap) return;
    this.scheduleIn(charging ? this.chargingMinIntervalMs : this.minIntervalMs);
  }

  /** Ask the dreamer to stop between steps because the user is back (or memory is tight). */
  private yieldToForeground(): void {
    if (!this.running) return;
    this.requestedForeground = true;
    this.deps.mutex.requestForeground();
    this.deps.stopInFlight?.();
  }

  /**
   * Only clear the flag we set, so a concurrent chat request is left to its own
   * acquire timeout. Acquisition itself does not depend on this flag.
   */
  private clearForegroundRequest(): void {
    if (!this.requestedForeground) return;
    this.requestedForeground = false;
    this.deps.mutex.clearForegroundRequest();
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
