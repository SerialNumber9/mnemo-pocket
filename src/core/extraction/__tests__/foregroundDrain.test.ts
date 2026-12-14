/**
 * Foreground catch-up drain (branch shou/foreground-drain).
 *
 * The background scheduler only gets a tick when the process survives the 60s
 * grace period; a user alt-tabbing in and out never drains the backlog. These
 * tests pin down one forced cycle per return-to-foreground transition, gated by
 * backlog + foreground busy + a rate gate that only a successful drain resets.
 */
import {
  ForegroundDrain,
  FOREGROUND_DRAIN_MIN_INTERVAL_MS,
  RETRY_COOLDOWN_MS,
} from '../foregroundDrain';
import type { DreamReport } from '../dreamer';
import type { PowerState } from '../../runtime/resourceMutex';

const PERSONA = 'default_aki';
const POWER: PowerState = { charging: false, batteryLevel: 0.8 };

const REPORT: DreamReport = {
  processedMessages: 3,
  facts: [],
  episodicId: null,
  triggerId: null,
  precomputedTriggers: 0,
};

type RunArgs = [string, PowerState, { force?: boolean }?];

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup(
  opts: {
    personaId?: string | null;
    hasBacklog?: boolean;
    busy?: boolean;
    mockEngine?: boolean;
    report?: DreamReport;
    run?: jest.Mock<Promise<DreamReport>, RunArgs>;
    minIntervalMs?: number;
    retryCooldownMs?: number;
  } = {},
) {
  let now = 1_000_000;
  let hasBacklog = opts.hasBacklog ?? true;
  let busy = opts.busy ?? false;
  let mockEngine = opts.mockEngine ?? false;
  const run =
    opts.run ??
    jest.fn<Promise<DreamReport>, RunArgs>(async () => opts.report ?? REPORT);
  const getPowerState = jest.fn(async () => POWER);
  const logError = jest.fn();

  const drain = new ForegroundDrain({
    dreamer: { run },
    getPersonaId: () => (opts.personaId === undefined ? PERSONA : opts.personaId),
    isMockEngine: () => mockEngine,
    hasBacklog: async () => hasBacklog,
    isForegroundBusy: () => busy,
    getPowerState,
    logError,
    minIntervalMs: opts.minIntervalMs,
    retryCooldownMs: opts.retryCooldownMs,
    now: () => now,
  });

  // Mirrors AppContext: one listener forwards every AppState event.
  return {
    drain,
    run,
    getPowerState,
    logError,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setBacklog: (v: boolean) => {
      hasBacklog = v;
    },
    setBusy: (v: boolean) => {
      busy = v;
    },
    setMockEngine: (v: boolean) => {
      mockEngine = v;
    },
    /** background → active */
    returnToForeground: async () => {
      drain.handleAppState('background');
      drain.handleAppState('active');
      await flush();
    },
  };
}

describe('ForegroundDrain', () => {
  it('runs one forced cycle when returning from background to active', async () => {
    const ctx = setup();

    await ctx.returnToForeground();

    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(ctx.run.mock.calls[0]).toEqual([PERSONA, POWER, { force: true }]);
  });

  it('does not trigger on active → active', async () => {
    const ctx = setup();

    ctx.drain.handleAppState('active');
    ctx.drain.handleAppState('active');
    await flush();

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('does not trigger on background → background', async () => {
    const ctx = setup();

    ctx.drain.handleAppState('background');
    ctx.drain.handleAppState('background');
    await flush();

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('triggers on inactive → active', async () => {
    const ctx = setup();

    ctx.drain.handleAppState('inactive');
    ctx.drain.handleAppState('active');
    await flush();

    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(ctx.run.mock.calls[0][2]).toEqual({ force: true });
  });

  it('skips without consuming the rate gate when there is no backlog', async () => {
    const ctx = setup({ hasBacklog: false });

    await ctx.returnToForeground();
    expect(ctx.run).not.toHaveBeenCalled();

    // Backlog appears; an immediate return to the foreground must still drain
    // because the skipped attempt never updated lastDrainAt.
    ctx.setBacklog(true);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });

  it('skips while a foreground reply is generating, without consuming the gate', async () => {
    const ctx = setup({ busy: true });

    await ctx.returnToForeground();
    expect(ctx.run).not.toHaveBeenCalled();
    expect(ctx.getPowerState).not.toHaveBeenCalled();

    ctx.setBusy(false);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });

  it('skips when no persona is available', async () => {
    const ctx = setup({ personaId: null });

    await ctx.returnToForeground();

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('throttles a second drain within the interval and allows one after it', async () => {
    const ctx = setup();

    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.advance(FOREGROUND_DRAIN_MIN_INTERVAL_MS - 1);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.advance(1);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(2);
  });

  it('honours a custom minIntervalMs', async () => {
    const ctx = setup({ minIntervalMs: 1_000 });

    await ctx.returnToForeground();
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.advance(1_000);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(2);
  });

  it('logs a throwing run, does not rethrow, and retries on the next return', async () => {
    const run = jest.fn<Promise<DreamReport>, RunArgs>(async () => {
      throw new Error('inference failed');
    });
    const ctx = setup({ run });

    await expect(ctx.returnToForeground()).resolves.toBeUndefined();
    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(ctx.logError).toHaveBeenCalledWith(
      '[foregroundDrain] catch-up extraction failed',
      expect.any(Error),
    );

    // lastDrainAt was not updated, so an immediate second return retries.
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(2);
  });

  it.each(['mutex_denied', 'preempted'] as const)(
    'treats a "%s" report as a denial: 30s cooldown, then retry',
    async reason => {
      const ctx = setup({ report: { ...REPORT, skippedReason: reason } });

      await ctx.returnToForeground();
      expect(ctx.run).toHaveBeenCalledTimes(1);

      // Inside the short cooldown the next return does not re-ask the engine.
      ctx.advance(RETRY_COOLDOWN_MS - 1);
      await ctx.returnToForeground();
      expect(ctx.run).toHaveBeenCalledTimes(1);

      // Past the cooldown it retries immediately — crucially not after the full
      // 5-minute interval, so a busy engine is retried while it may still free.
      ctx.advance(1);
      await ctx.returnToForeground();
      expect(ctx.run).toHaveBeenCalledTimes(2);
    },
  );

  it('treats a "no_messages" report as a normal drain that arms the full interval', async () => {
    const ctx = setup({ report: { ...REPORT, skippedReason: 'no_messages' } });

    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    // Well past the denial cooldown but inside the main interval: still gated.
    ctx.advance(RETRY_COOLDOWN_MS + 1);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.advance(FOREGROUND_DRAIN_MIN_INTERVAL_MS);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(2);
  });

  it('lets a denial retry even when the main interval has not elapsed', async () => {
    // First attempt denied, then a real cycle: the denial must not have armed
    // the 5-minute gate, so the retry succeeds shortly after the cooldown.
    const run = jest
      .fn<Promise<DreamReport>, RunArgs>()
      .mockResolvedValueOnce({ ...REPORT, skippedReason: 'mutex_denied' })
      .mockResolvedValueOnce(REPORT);
    const ctx = setup({ run });

    await ctx.returnToForeground();
    ctx.advance(RETRY_COOLDOWN_MS);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(2);

    // The successful second run arms the full interval.
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(2);
  });

  it('honours a custom retryCooldownMs', async () => {
    const ctx = setup({
      report: { ...REPORT, skippedReason: 'mutex_denied' },
      retryCooldownMs: 1_000,
    });

    await ctx.returnToForeground();
    ctx.advance(999);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.advance(1);
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(2);
  });

  it('silently skips when the power state cannot be read', async () => {
    const ctx = setup();
    ctx.getPowerState.mockRejectedValueOnce(new Error('battery unavailable'));

    await ctx.returnToForeground();

    expect(ctx.run).not.toHaveBeenCalled();
    expect(ctx.logError).not.toHaveBeenCalled();

    // Not a successful drain, so the gate stayed open.
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });

  it('does not start a second run while the first is still in flight', async () => {
    const gate = deferred<DreamReport>();
    let active = 0;
    let maxActive = 0;
    const run = jest.fn<Promise<DreamReport>, RunArgs>(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        return await gate.promise;
      } finally {
        active--;
      }
    });
    const ctx = setup({ run });

    // First return: run is parked on the gate.
    ctx.drain.handleAppState('background');
    ctx.drain.handleAppState('active');
    await flush();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    // Return again while the first drain has not settled.
    ctx.drain.handleAppState('background');
    ctx.drain.handleAppState('active');
    await flush();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    gate.resolve(REPORT);
    await flush();
    expect(maxActive).toBe(1);
  });

  it('blocks re-entry while hasBacklog() is still resolving', async () => {
    // hasBacklog is async and can still be in flight when the next AppState
    // event lands; the running flag must already be set before that await.
    const backlogGate = deferred<boolean>();
    const run = jest.fn<Promise<DreamReport>, RunArgs>(async () => REPORT);
    const drain = new ForegroundDrain({
      dreamer: { run },
      getPersonaId: () => PERSONA,
      isMockEngine: () => false,
      hasBacklog: () => backlogGate.promise,
      isForegroundBusy: () => false,
      getPowerState: async () => POWER,
      now: () => 0,
    });

    drain.handleAppState('background');
    drain.handleAppState('active');
    await flush();
    expect(run).not.toHaveBeenCalled();

    // Second foreground return while the first backlog check is unresolved.
    drain.handleAppState('inactive');
    drain.handleAppState('active');
    await flush();

    backlogGate.resolve(true);
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not trigger after dispose', async () => {
    const ctx = setup();
    ctx.drain.dispose();

    await ctx.returnToForeground();

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('drops the result of a run that settles after dispose', async () => {
    const gate = deferred<DreamReport>();
    const ctx = setup({
      run: jest.fn<Promise<DreamReport>, RunArgs>(async () => gate.promise),
    });

    ctx.drain.handleAppState('background');
    ctx.drain.handleAppState('active');
    await flush();
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.drain.dispose();
    gate.resolve(REPORT);
    await flush();

    // Disposed drain must not claim a successful drain (its clock is moot) and
    // must never re-enter.
    await ctx.returnToForeground();
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });

  describe('demo/mock engine', () => {
    it('does not run the dreamer and consumes no gate while the mock is bound', async () => {
      const ctx = setup({ mockEngine: true });

      await ctx.returnToForeground();
      expect(ctx.run).not.toHaveBeenCalled();
      // Cheap checks before the run are skipped too: the drain bails before
      // touching the battery or the backlog query.
      expect(ctx.getPowerState).not.toHaveBeenCalled();

      // Backlog still accumulates under the mock; it is simply left untouched.
      ctx.setBacklog(true);
      await ctx.returnToForeground();
      expect(ctx.run).not.toHaveBeenCalled();
    });

    it('drains the backlog on the next foreground return once a real model is bound', async () => {
      const ctx = setup({ mockEngine: true });

      // Two foreground returns under the mock leave every gate untouched.
      await ctx.returnToForeground();
      await ctx.returnToForeground();
      expect(ctx.run).not.toHaveBeenCalled();

      // Bind a real model: the very next return drains immediately, proving the
      // mock skips did not arm lastDrainAt or lastDeniedAt.
      ctx.setMockEngine(false);
      await ctx.returnToForeground();
      expect(ctx.run).toHaveBeenCalledTimes(1);
      expect(ctx.run.mock.calls[0]).toEqual([PERSONA, POWER, { force: true }]);
    });
  });

  describe('reset', () => {
    it('clears the rate gate so the next foreground return drains immediately', async () => {
      const ctx = setup();

      await ctx.returnToForeground();
      expect(ctx.run).toHaveBeenCalledTimes(1);

      // Inside the 5-minute gate: skipped.
      ctx.advance(1_000);
      await ctx.returnToForeground();
      expect(ctx.run).toHaveBeenCalledTimes(1);

      // A persona switch forgets the gate: the new persona's backlog is not the
      // old persona's work.
      ctx.drain.reset();
      await ctx.returnToForeground();
      expect(ctx.run).toHaveBeenCalledTimes(2);
    });

    it('does not interrupt an in-flight run', async () => {
      const gate = deferred<DreamReport>();
      const run = jest.fn<Promise<DreamReport>, RunArgs>(() => gate.promise);
      const ctx = setup({ run });

      const first = ctx.returnToForeground();
      await flush();
      expect(run).toHaveBeenCalledTimes(1);

      ctx.drain.reset();
      // A reset mid-run must not let a second run start (running is untouched).
      await ctx.returnToForeground();
      expect(run).toHaveBeenCalledTimes(1);

      gate.resolve(REPORT);
      await first;
      expect(run).toHaveBeenCalledTimes(1);
    });
  });
});
