import type { PowerState } from '../runtime/resourceMutex';
import type { AutoDreamDreamer } from './autoDream';

/**
 * Foreground catch-up drain for the extraction backlog.
 *
 * `AutoDreamScheduler` only runs while the process stays alive in the background
 * for the spec's 60s grace period. A device where the user keeps switching in and
 * out of the app can therefore accumulate `messages.extracted = 0` rows forever,
 * because a background tick never gets the chance to fire. This class closes that
 * gap: every time the app *transitions* back into the foreground it asks the same
 * BackgroundDreamer for one forced cycle, provided there is actually a backlog.
 *
 * It deliberately owns no timer and does not subscribe to AppState events —
 * AppContext forwards them from its single existing listener. The dreamer's
 * ResourceMutex stays the single authority for foreground/background exclusion:
 * `force` only skips the grace period and battery gate, never the mutual
 * exclusion. A foreground reply in flight is never interrupted; the drain simply
 * waits for the next return to the foreground.
 *
 * A rate gate keeps a user who alt-tabs repeatedly from hammering the engine:
 * only a *successful* drain updates `lastDrainAt`. Skips (no backlog, foreground
 * busy, gate not yet elapsed) leave the clock untouched, so "came back, found a
 * backlog, but the engine was busy" retries on the next foreground return after
 * the interval instead of waiting for a full new cycle.
 *
 * A *denied* run is different from a skip: the dreamer accepted the request but
 * the mutex or a preemption refused it, which usually means the engine is busy
 * and may free up shortly. Treating that as a full 5-minute success would lock
 * the drain out exactly when a retry is most likely to succeed, so a denial
 * instead arms a short `RETRY_COOLDOWN_MS` cooldown: the next foreground return
 * inside the cooldown is skipped, one after it retries. `no_messages` is only a
 * race fallback (hasBacklog already passed) and does count as a normal drain.
 */

/** Minimum spacing between successful foreground drains. */
export const FOREGROUND_DRAIN_MIN_INTERVAL_MS = 5 * 60_000;

/**
 * Cooldown after a denied/preempted run before another foreground retry is
 * allowed. Short on purpose: a busy engine may free up within seconds.
 */
export const RETRY_COOLDOWN_MS = 30_000;

export interface ForegroundDrainDeps {
  /** Same dreamer instance the background scheduler uses. */
  dreamer: AutoDreamDreamer;
  /** Persona to extract for; null when the app has not loaded one yet. */
  getPersonaId: () => string | null;
  /**
   * True while the demo/mock engine is the active inference target. Under it a
   * drain would persist heuristic keyword guesses as real memories, so it is
   * skipped entirely. Mock-mode conversations still accumulate as unextracted
   * rows; that is intended — a later real model consumes them, and nothing is
   * ever lost. Deciding this here keeps `BackgroundDreamer` engine-agnostic.
   */
  isMockEngine: () => boolean;
  /** True when at least one unextracted message exists for the persona. */
  hasBacklog: () => Promise<boolean>;
  /** True while a foreground reply is generating; a drain must not start then. */
  isForegroundBusy: () => boolean;
  getPowerState: () => Promise<PowerState>;
  logError?: (message: string, error: unknown) => void;
  /** Overridable for tests; production uses FOREGROUND_DRAIN_MIN_INTERVAL_MS. */
  minIntervalMs?: number;
  /** Overridable for tests; production uses RETRY_COOLDOWN_MS. */
  retryCooldownMs?: number;
  /** Overridable clock for tests. */
  now?: () => number;
}

type Phase = 'active' | 'background' | 'inactive';

export class ForegroundDrain {
  private phase: Phase = 'active';
  private running = false;
  private disposed = false;
  /** Timestamp of the last successful drain, or null before the first one. */
  private lastDrainAt: number | null = null;
  /** Timestamp of the last denied/preempted run, or null before the first one. */
  private lastDeniedAt: number | null = null;
  private readonly minIntervalMs: number;
  private readonly retryCooldownMs: number;
  private readonly now: () => number;
  private readonly logError: (message: string, error: unknown) => void;

  constructor(private deps: ForegroundDrainDeps) {
    this.minIntervalMs = deps.minIntervalMs ?? FOREGROUND_DRAIN_MIN_INTERVAL_MS;
    this.retryCooldownMs = deps.retryCooldownMs ?? RETRY_COOLDOWN_MS;
    this.now = deps.now ?? Date.now;
    this.logError = deps.logError ?? (() => undefined);
  }

  /**
   * Feed the same AppState events that drive ResourceMutex.setPhase. Only a
   * transition from a non-active phase into `active` triggers a drain; repeated
   * `active` events (and any non-active event) do nothing here.
   */
  handleAppState(state: string): void {
    if (this.disposed) return;
    const next: Phase =
      state === 'background' ? 'background' : state === 'active' ? 'active' : 'inactive';
    const prev = this.phase;
    this.phase = next;
    if (next !== 'active' || prev === 'active') return;
    this.maybeDrain().catch(() => undefined);
  }

  /**
   * One catch-up attempt. Every early exit is silent: a skipped drain is not an
   * error, it just waits for another foreground return. Re-entry is dropped
   * rather than queued so two quick AppState events cannot start two runs.
   */
  async maybeDrain(): Promise<void> {
    if (this.disposed || this.running) return;

    // Rate gates, checked before `running` is set because a gated call is a
    // no-op. A successful drain buys `minIntervalMs` of quiet; a denial buys a
    // much shorter cooldown so a busy engine is retried promptly.
    const now = this.now();
    if (this.lastDrainAt !== null && now - this.lastDrainAt < this.minIntervalMs) {
      return;
    }
    if (this.lastDeniedAt !== null && now - this.lastDeniedAt < this.retryCooldownMs) {
      return;
    }

    const personaId = this.deps.getPersonaId();
    if (!personaId) return;
    // Demo/mock engine: extract nothing. No gate is touched, so the moment a
    // real model is bound the next foreground return drains the backlog that
    // piled up (still unextracted) during the mock session.
    if (this.deps.isMockEngine()) return;
    if (this.deps.isForegroundBusy()) return;

    // Set before the first await: another AppState event can arrive while
    // `hasBacklog()` is in flight, and it must see `running` already set.
    this.running = true;
    try {
      const backlog = await this.deps.hasBacklog();
      if (this.disposed || !backlog) return;

      let power: PowerState;
      try {
        power = await this.deps.getPowerState();
      } catch {
        // Battery state unavailable: treat it as a skip, not a failure.
        return;
      }
      if (this.disposed) return;

      // Force skips the background grace/battery gate but still honours the
      // mutex: a denied or preempted report means the engine was busy, not that
      // the drain succeeded. Those arm the short retry cooldown; everything
      // else (a real cycle, or `no_messages` as a hasBacklog race fallback)
      // counts as a normal drain and arms the full interval.
      const report = await this.deps.dreamer.run(personaId, power, { force: true });
      if (this.disposed) return;

      // Timestamp the gate from when the run actually settled, so a slow cycle
      // is not immediately followed by another one.
      const settledAt = this.now();
      if (report.skippedReason === 'mutex_denied' || report.skippedReason === 'preempted') {
        this.lastDeniedAt = settledAt;
      } else {
        this.lastDrainAt = settledAt;
      }
    } catch (error) {
      // Backlog/read/run failure: leave lastDrainAt untouched so the next
      // foreground return retries, and never surface to React.
      this.logError('[foregroundDrain] catch-up extraction failed', error);
    } finally {
      this.running = false;
    }
  }

  /** Stop responding to AppState; any in-flight run's result is discarded. */
  dispose(): void {
    this.disposed = true;
  }

  /**
   * Forget the rate gates. Called when the active persona changes: a backlog
   * belongs to a persona, so the new persona's first return to the foreground
   * must not inherit the old persona's 5-minute interval. Does not cancel the
   * current run or touch `disposed`/`phase`.
   */
  reset(): void {
    this.lastDrainAt = null;
    this.lastDeniedAt = null;
  }
}
