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
  /** Abort any in-flight generation so a returning user gets the engine back. */
  stopInFlight?: () => void;
  logError?: (message: string, error: unknown) => void;
  /** Overridable for tests; production always uses the spec's 60s. */
  graceMs?: number;
}

export class AutoDreamScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private phase: AutoDreamPhase = 'active';
  private running = false;
  private disposed = false;
  private requestedForeground = false;
  private readonly graceMs: number;
  private readonly logError: (message: string, error: unknown) => void;

  constructor(private deps: AutoDreamDeps) {
    this.graceMs = deps.graceMs ?? BACKGROUND_GRACE_MS;
    this.logError =
      deps.logError ?? ((message, error) => console.warn(message, error));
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
      this.schedule();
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

  private schedule(): void {
    if (this.disposed || this.phase !== 'background' || this.timer !== null || this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      // tick() catches its own errors; the extra catch is belt-and-braces so a
      // synchronous throw can never become an unhandled rejection.
      this.tick().catch(() => undefined);
    }, this.graceMs);
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.phase !== 'background' || this.running) return;
    this.running = true;
    try {
      const power = await this.deps.getPowerState();
      // Re-check after the async read: the app may have returned to the
      // foreground while we were asking for the battery state.
      if (this.disposed || this.phase !== 'background') return;
      const personaId = this.deps.getPersonaId();
      if (!personaId) return;
      // Reuse the dreamer's mutex gate (grace + charging/battery). Calling run
      // without `force` keeps the automatic path on the spec's background rules.
      if (!this.deps.mutex.canRunBackground(power)) return;
      await this.deps.dreamer.run(personaId, power);
    } catch (error) {
      // Never surface to React: background failures are best-effort.
      this.logError('[autoDream] automatic background extraction failed', error);
    } finally {
      this.running = false;
      this.clearForegroundRequest();
    }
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
