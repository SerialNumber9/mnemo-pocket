/**
 * Headless extraction decision layer (docs/background-extraction-scheduling.md
 * §6). Pure orchestration with injected dependencies: no React Native, no DB,
 * no model imports, so the whole gate order is unit-testable.
 *
 * It answers one question — should this WorkManager tick run a dream cycle —
 * with a fixed, cheapest-first order. Every early return must guarantee: no
 * model loaded, no DB written, no runtime built.
 */
import type { PowerState } from '../runtime/resourceMutex';
import type { DreamReport } from './dreamer';

export type HeadlessDreamResult =
  | {
      reason:
        | 'disabled'
        | 'already_running'
        | 'app_runtime_present'
        | 'no_backlog'
        | 'no_model'
        | 'low_battery';
    }
  | { reason: 'ran'; report: DreamReport };

export interface HeadlessDreamDeps {
  /**
   * The JS-side kill switch. Checked before anything else so a disabled build
   * never even touches the shared headless gate.
   */
  enabled: boolean;
  /**
   * Takes the process-wide headless gate. Returns a finish callback, or null
   * when another headless run already holds it.
   */
  beginHeadlessRuntime: () => (() => void) | null;
  /** True while the App UI is mounted in this process (case A). */
  isAppRuntimePresent: () => boolean;
  /**
   * Read-only backlog probe. Resolves true when at least one unextracted
   * message exists; must close its own connection before resolving. Throws are
   * treated as "no backlog" (logged), never as "run anyway".
   */
  probeBacklog: () => Promise<boolean>;
  /** True when a usable GGUF is installed on disk. */
  hasModel: () => Promise<boolean>;
  /**
   * Raw power reading. Deliberately untyped/unknown: this layer validates it
   * fail-closed, because headless has nobody watching the device.
   */
  readPower: () => Promise<unknown>;
  /** Runs one dream cycle. Only reached after every gate passed. */
  runCycle: (power: PowerState) => Promise<DreamReport>;
  log?: (message: string, error?: unknown) => void;
}

/** Charging is always enough; otherwise require a comfortable battery. */
export const MIN_HEADLESS_BATTERY = 0.3;

/**
 * Validates a native power reading. Returns null for anything that is not a
 * well-formed `{ charging: boolean, batteryLevel: 0..1 }`.
 *
 * headless is unattended, so an unreadable battery must mean "do not run":
 * `getAndroidPowerState()` is deliberately not used here, since it reports
 * "charging, 100%" on any error.
 */
export function parsePowerState(raw: unknown): PowerState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { charging, batteryLevel } = raw as { charging?: unknown; batteryLevel?: unknown };
  if (typeof charging !== 'boolean') return null;
  if (typeof batteryLevel !== 'number' || !Number.isFinite(batteryLevel)) return null;
  if (batteryLevel < 0 || batteryLevel > 1) return null;
  return { charging, batteryLevel };
}

function powerAllows(power: PowerState): boolean {
  return power.charging || power.batteryLevel > MIN_HEADLESS_BATTERY;
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/**
 * Runs the headless gate sequence. Never rejects for a gate mismatch; only an
 * unexpected throw from `runCycle` propagates (the caller's top-level catch
 * turns it into a logged no-op so the native task is always finished).
 */
export async function runHeadlessDream(deps: HeadlessDreamDeps): Promise<HeadlessDreamResult> {
  const log = deps.log ?? ((m, e) => console.warn(m, e));

  // 1. Kill switch: a tick that can never work must not occupy the shared gate.
  if (!deps.enabled) return { reason: 'disabled' };

  // 2. Gate. A null means a previous cycle is still running; do not touch,
  //    probe, or release anything that belongs to it.
  const finish = deps.beginHeadlessRuntime();
  if (!finish) return { reason: 'already_running' };

  try {
    // 3. Case A: the App UI owns the engine and the memory driver. Its own
    //    schedulers already do this work; a second chain would only contend.
    if (deps.isAppRuntimePresent()) return { reason: 'app_runtime_present' };

    // 4. Read-only backlog probe. Any failure is a logged "nothing to do":
    //    the next tick retries, and a broken probe must never be read as
    //    "there is work".
    let backlog: boolean;
    try {
      backlog = await deps.probeBacklog();
    } catch (e) {
      log(`[headlessDream] backlog probe failed; treating as no backlog: ${errorText(e)}`, e);
      backlog = false;
    }
    if (!backlog) return { reason: 'no_backlog' };

    // 5. Model gate: headless has no AppContext `isMockEngine`, so "is there a
    //    GGUF on disk" is the equivalent question.
    if (!(await deps.hasModel())) return { reason: 'no_model' };

    // 6. Battery gate, fail-closed.
    let power: PowerState | null;
    try {
      power = parsePowerState(await deps.readPower());
    } catch (e) {
      log(`[headlessDream] power read failed; treating as low battery: ${errorText(e)}`, e);
      power = null;
    }
    if (!power) {
      log('[headlessDream] power state unavailable or invalid; skipping (fail-closed)');
      return { reason: 'low_battery' };
    }
    if (!powerAllows(power)) return { reason: 'low_battery' };

    // 7. Everything passed: run exactly one cycle.
    const report = await deps.runCycle(power);
    return { reason: 'ran', report };
  } finally {
    // Reached by every path that took the gate (not `disabled`, not
    // `already_running`). Missing this would wedge every later tick.
    finish();
  }
}
