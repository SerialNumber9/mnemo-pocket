import { ResourceMutex, type PowerState } from '../../runtime/resourceMutex';
import { AutoDreamScheduler, type AutoDreamDeps } from '../autoDream';
import type { DreamReport } from '../dreamer';

const PERSONA = 'default_aki';
const ACCEPTABLE: PowerState = { charging: false, batteryLevel: 0.8 };
const CHARGING: PowerState = { charging: true, batteryLevel: 0.1 };
const LOW_BATTERY: PowerState = { charging: false, batteryLevel: 0.1 };

const REPORT: DreamReport = {
  processedMessages: 0,
  facts: [],
  episodicId: null,
  triggerId: null,
  precomputedTriggers: 0,
};

const FULL_REPORT: DreamReport = { ...REPORT, processedMessages: 30 };

type RunArgs = [string, PowerState, { force?: boolean }?];

/**
 * Drain pending microtasks. `setImmediate` is itself faked by Jest's modern fake
 * timers, so awaiting it here would hang; only the promise chain needs to settle.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function setup(
  opts: {
    power?: PowerState;
    personaId?: string | null;
    mockEngine?: boolean;
    scheduler?: Partial<Pick<AutoDreamDeps, 'graceMs' | 'minRetryMs' | 'maxRetryMs' | 'minIntervalMs' | 'maxCycles'>>;
  } = {},
) {
  // A manual clock keeps the mutex grace check independent of Jest's Date mock.
  let now = 0;
  let power: PowerState = opts.power ?? ACCEPTABLE;
  const mutex = new ResourceMutex(() => now);
  const run = jest.fn<Promise<DreamReport>, RunArgs>(async () => REPORT);
  const stopInFlight = jest.fn();
  const logError = jest.fn();
  const getPowerState = jest.fn(async () => power);
  let mockEngine = opts.mockEngine ?? false;
  const scheduler = new AutoDreamScheduler({
    mutex,
    dreamer: { run },
    getPowerState,
    getPersonaId: () => (opts.personaId === undefined ? PERSONA : opts.personaId),
    isMockEngine: () => mockEngine,
    stopInFlight,
    logError,
    ...opts.scheduler,
  });

  // Mirrors AppProvider: the mutex phase is updated before the scheduler sees
  // the same AppState event.
  const background = () => {
    mutex.setPhase('background');
    scheduler.handleAppState('background');
  };
  const active = () => {
    mutex.setPhase('active');
    scheduler.handleAppState('active');
  };
  // Advance both clocks together so the timer and the mutex agree on elapsed time.
  const advance = async (ms: number) => {
    now += ms;
    await jest.advanceTimersByTimeAsync(ms);
    await flush();
  };

  return {
    scheduler,
    mutex,
    run,
    stopInFlight,
    logError,
    getPowerState,
    now: () => now,
    get power(): PowerState {
      return power;
    },
    setPower: (next: PowerState) => {
      power = next;
    },
    setMockEngine: (v: boolean) => {
      mockEngine = v;
    },
    background,
    active,
    advance,
  };
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('AutoDreamScheduler', () => {
  it('does not run when backgrounded for less than the 60s grace period', async () => {
    const ctx = setup();
    ctx.background();

    await ctx.advance(60_000 - 1);

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('runs exactly once after the grace period when power conditions allow', async () => {
    const ctx = setup();
    ctx.background();

    await ctx.advance(60_000);

    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(ctx.run.mock.calls[0]).toEqual([PERSONA, ACCEPTABLE]);

    // With nothing left to extract, staying in the background does not trigger
    // a second automatic cycle.
    await ctx.advance(60_000 * 5);
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });

  it('does not run when the battery is low and the device is not charging', async () => {
    const ctx = setup({ power: LOW_BATTERY });
    ctx.background();

    await ctx.advance(60_000);

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('does not run when no persona is available yet', async () => {
    const ctx = setup({ personaId: null });
    ctx.background();

    await ctx.advance(60_000);

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('backs off while power is low, then runs when the device starts charging', async () => {
    const ctx = setup({ power: LOW_BATTERY });
    const attempts: number[] = [];
    ctx.getPowerState.mockImplementation(async () => {
      attempts.push(ctx.now());
      return ctx.power;
    });
    ctx.background();

    await ctx.advance(60_000); // t=60s: first attempt, skipped -> retry in 60s
    await ctx.advance(60_000); // t=120s: retry 60s, skipped -> next in 120s
    await ctx.advance(120_000); // t=240s: retry 120s, skipped -> next in 240s
    await ctx.advance(240_000); // t=480s: retry 240s, skipped -> next in 300s (capped)
    await ctx.advance(300_000); // t=780s: retry 300s (capped), still skipped

    expect(ctx.run).not.toHaveBeenCalled();
    // 60s grace, then exponential retry delays 60 -> 120 -> 240 -> 300 (cap).
    expect(attempts).toEqual([60_000, 120_000, 240_000, 480_000, 780_000]);

    ctx.setPower(CHARGING);
    await ctx.advance(299_999); // t=1,079,999: still inside the capped delay
    expect(ctx.run).not.toHaveBeenCalled();

    await ctx.advance(1); // t=1,080,000
    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(ctx.run.mock.calls[0]).toEqual([PERSONA, CHARGING]);
  });

  it('runs another cycle after minIntervalMs while messages remain, up to maxCycles', async () => {
    const ctx = setup();
    ctx.run.mockResolvedValue(FULL_REPORT);

    ctx.background();
    await ctx.advance(60_000);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    // The next round waits the full minIntervalMs.
    await ctx.advance(59_999);
    expect(ctx.run).toHaveBeenCalledTimes(1);
    await ctx.advance(1);
    expect(ctx.run).toHaveBeenCalledTimes(2);

    // Rounds 3, 4 and 5 at 60s intervals, then the cycle budget is spent.
    await ctx.advance(60_000 * 3);
    expect(ctx.run).toHaveBeenCalledTimes(5);

    // Staying in the background does not exceed maxCycles (default 5).
    await ctx.advance(60_000 * 10);
    expect(ctx.run).toHaveBeenCalledTimes(5);
  });

  it('stops after one cycle when nothing is left to extract', async () => {
    const ctx = setup();
    ctx.run.mockResolvedValue({ ...REPORT, skippedReason: 'no_messages' });

    ctx.background();
    await ctx.advance(60_000);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    await ctx.advance(60_000 * 5);
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });

  it('honours custom minIntervalMs and maxCycles', async () => {
    const ctx = setup({ scheduler: { minIntervalMs: 1_000, maxCycles: 2 } });
    ctx.run.mockResolvedValue(FULL_REPORT);

    ctx.background();
    await ctx.advance(60_000);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    await ctx.advance(999);
    expect(ctx.run).toHaveBeenCalledTimes(1);
    await ctx.advance(1);
    expect(ctx.run).toHaveBeenCalledTimes(2);

    await ctx.advance(60_000 * 5);
    expect(ctx.run).toHaveBeenCalledTimes(2);
  });

  it('honours custom retry backoff bounds', async () => {
    const ctx = setup({
      power: LOW_BATTERY,
      scheduler: { minRetryMs: 1_000, maxRetryMs: 2_000 },
    });
    const attempts: number[] = [];
    ctx.getPowerState.mockImplementation(async () => {
      attempts.push(ctx.now());
      return ctx.power;
    });
    ctx.background();

    await ctx.advance(60_000); // grace tick, skipped
    await ctx.advance(1_000); // retry 1s
    await ctx.advance(2_000); // retry 2s (max)
    await ctx.advance(2_000); // still 2s

    expect(attempts).toEqual([60_000, 61_000, 63_000, 65_000]);
    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('cancels a pending timer when the app returns to active', async () => {
    const ctx = setup();
    ctx.background();
    await ctx.advance(30_000);

    ctx.active();
    await ctx.advance(60_000);

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('cancels a re-armed retry timer when the app returns to active', async () => {
    const ctx = setup({ power: LOW_BATTERY });
    ctx.background();
    await ctx.advance(60_000); // skipped, timer re-armed

    ctx.active();
    await ctx.advance(60_000 * 5);

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('cancels a pending next-round timer when the app returns to active', async () => {
    const ctx = setup();
    ctx.run.mockResolvedValue(FULL_REPORT);

    ctx.background();
    await ctx.advance(60_000);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.active();
    await ctx.advance(60_000 * 5);
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });

  it('does not start concurrent runs when background events repeat', async () => {
    const ctx = setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let active = 0;
    let maxActive = 0;
    ctx.run.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await gate;
        return REPORT;
      } finally {
        active--;
      }
    });

    ctx.background();
    await ctx.advance(60_000);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    // Repeated background events while the first run is still in flight.
    ctx.scheduler.handleAppState('background');
    ctx.scheduler.handleAppState('background');
    await ctx.advance(60_000 * 3);

    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(maxActive).toBe(1);

    release();
    await flush();
  });

  it('never runs two cycles at once across rounds and repeated background events', async () => {
    const ctx = setup();
    const releases: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    ctx.run.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise<void>(resolve => releases.push(resolve));
        return FULL_REPORT;
      } finally {
        active--;
      }
    });

    ctx.background();
    await ctx.advance(60_000);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    // Repeated background events while round 1 is in flight must not stack.
    ctx.scheduler.handleAppState('background');
    ctx.scheduler.handleAppState('background');
    await ctx.advance(60_000 * 3);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    releases[0]();
    await flush();
    await ctx.advance(60_000); // round 2 starts after minIntervalMs
    expect(ctx.run).toHaveBeenCalledTimes(2);

    // Same again during round 2.
    ctx.scheduler.handleAppState('background');
    await ctx.advance(60_000 * 2);
    expect(ctx.run).toHaveBeenCalledTimes(2);

    releases[1]();
    await flush();
    expect(maxActive).toBe(1);
  });

  it('yields the engine when the user returns to active mid-run', async () => {
    const ctx = setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    ctx.run.mockImplementation(async () => {
      await gate;
      return REPORT;
    });

    ctx.background();
    await ctx.advance(60_000);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.active();

    expect(ctx.stopInFlight).toHaveBeenCalledTimes(1);
    expect(ctx.mutex.foregroundPending).toBe(true);

    release();
    await flush();

    // The scheduler clears its own yield request once the run has settled.
    expect(ctx.mutex.foregroundPending).toBe(false);
  });

  it('logs dreamer errors instead of throwing them', async () => {
    const ctx = setup();
    ctx.run.mockRejectedValueOnce(new Error('inference failed'));

    ctx.background();
    await expect(ctx.advance(60_000)).resolves.toBeUndefined();

    expect(ctx.run).toHaveBeenCalledTimes(1);
    expect(ctx.logError).toHaveBeenCalledWith(
      '[autoDream] automatic background extraction failed',
      expect.any(Error),
    );
  });

  it('cancels a pending timer on trim memory', async () => {
    const ctx = setup();
    ctx.background();
    await ctx.advance(30_000);

    ctx.scheduler.onTrimMemory();
    await ctx.advance(60_000);

    expect(ctx.run).not.toHaveBeenCalled();
  });

  it('cancels a pending next-round timer on trim memory', async () => {
    const ctx = setup();
    ctx.run.mockResolvedValue(FULL_REPORT);

    ctx.background();
    await ctx.advance(60_000);
    expect(ctx.run).toHaveBeenCalledTimes(1);

    ctx.scheduler.onTrimMemory();
    await ctx.advance(60_000 * 5);
    expect(ctx.run).toHaveBeenCalledTimes(1);
  });

  describe('demo/mock engine', () => {
    it('skips before reading power or touching the mutex, without running the dreamer', async () => {
      const ctx = setup({ mockEngine: true });

      ctx.background();
      await ctx.advance(60_000);

      expect(ctx.run).not.toHaveBeenCalled();
      // The check sits ahead of getPowerState, so even the (cheap) battery read
      // is skipped: under the mock there is nothing the battery could unlock.
      expect(ctx.getPowerState).not.toHaveBeenCalled();
      expect(ctx.mutex.foregroundPending).toBe(false);
      expect(ctx.scheduler.lastSkipReason).toBe('mock_engine');
    });

    it('keeps the skipped-tick backoff, so a real model later still gets its cycle', async () => {
      const ctx = setup({ mockEngine: true });
      ctx.background();

      // Each skip re-arms with the same 60 -> 120 -> ... backoff; nothing runs
      // and the battery is never even read.
      await ctx.advance(60_000);
      await ctx.advance(60_000);
      await ctx.advance(120_000);
      expect(ctx.run).not.toHaveBeenCalled();
      expect(ctx.getPowerState).not.toHaveBeenCalled();
      expect(ctx.scheduler.lastSkipReason).toBe('mock_engine');
    });

    it('runs normally once the engine is no longer the mock', async () => {
      const ctx = setup({ mockEngine: true });
      ctx.background();

      // First grace tick skips under the mock and re-arms the standard 60s
      // retry, proving the skipped-tick backoff is unchanged.
      await ctx.advance(60_000);
      expect(ctx.run).not.toHaveBeenCalled();

      // A real model binds before the retry fires; the pending timer is kept
      // and fires at its original delay, then takes the normal power + mutex
      // path.
      ctx.setMockEngine(false);
      await ctx.advance(59_999);
      expect(ctx.run).not.toHaveBeenCalled();
      await ctx.advance(1);
      expect(ctx.run).toHaveBeenCalledTimes(1);
      expect(ctx.run.mock.calls[0]).toEqual([PERSONA, ACCEPTABLE]);
      expect(ctx.getPowerState).toHaveBeenCalledTimes(1);
      expect(ctx.scheduler.lastSkipReason).toBeNull();
    });
  });

  describe('reset', () => {
    it('restores the backoff floor without cancelling the pending timer', async () => {
      const attempts: number[] = [];
      const ctx = setup({ power: LOW_BATTERY, scheduler: { minRetryMs: 1_000, maxRetryMs: 2_000 } });
      ctx.getPowerState.mockImplementation(async () => {
        attempts.push(ctx.now());
        return ctx.power;
      });

      // Grace tick at 60s, then one retry at 1s and one at 2s: the backoff has
      // grown to the 2s ceiling and a retry is pending for 2s from the last tick.
      ctx.background();
      await ctx.advance(60_000);
      await ctx.advance(1_000);
      await ctx.advance(2_000);
      expect(attempts).toEqual([60_000, 61_000, 63_000]);
      expect(ctx.scheduler.lastSkipReason).toBe('mutex_denied');

      // Reset must not touch the timer already armed for 2s: the tick still
      // fires at exactly 65_000. It then backs off from the 1s floor again, so
      // the following tick lands at 66_000 rather than 67_000.
      ctx.scheduler.reset();
      expect(ctx.scheduler.lastSkipReason).toBeNull();
      await ctx.advance(2_000);
      await ctx.advance(1_000);
      expect(attempts).toEqual([60_000, 61_000, 63_000, 65_000, 66_000]);
    });

    it('resets the backoff, cycle budget and skip reason', async () => {
      const ctx = setup({ scheduler: { maxCycles: 2, minIntervalMs: 5_000 } });
      ctx.run.mockResolvedValue(FULL_REPORT);

      ctx.background();
      await ctx.advance(60_000);
      await ctx.advance(5_000);
      expect(ctx.run).toHaveBeenCalledTimes(2);

      // Internals after two completed rounds: the budget is spent.
      const internals = ctx.scheduler as unknown as {
        retryDelayMs: number;
        cycleCount: number;
        lastSkip: string | null;
      };
      expect(internals.cycleCount).toBe(2);

      ctx.scheduler.reset();
      expect(internals.retryDelayMs).toBe(60_000);
      expect(internals.cycleCount).toBe(0);
      expect(internals.lastSkip).toBeNull();
      expect(ctx.scheduler.lastSkipReason).toBeNull();
    });
  });
});
