import { ResourceMutex, type PowerState } from '../../runtime/resourceMutex';
import { AutoDreamScheduler } from '../autoDream';
import type { DreamReport } from '../dreamer';

const PERSONA = 'default_aki';
const ACCEPTABLE: PowerState = { charging: false, batteryLevel: 0.8 };
const LOW_BATTERY: PowerState = { charging: false, batteryLevel: 0.1 };

const REPORT: DreamReport = {
  processedMessages: 0,
  facts: [],
  episodicId: null,
  triggerId: null,
  precomputedTriggers: 0,
};

type RunArgs = [string, PowerState, { force?: boolean }?];

/**
 * Drain pending microtasks. `setImmediate` is itself faked by Jest's modern fake
 * timers, so awaiting it here would hang; only the promise chain needs to settle.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function setup(opts: { power?: PowerState; personaId?: string | null } = {}) {
  // A manual clock keeps the mutex grace check independent of Jest's Date mock.
  let now = 0;
  const mutex = new ResourceMutex(() => now);
  const run = jest.fn<Promise<DreamReport>, RunArgs>(async () => REPORT);
  const stopInFlight = jest.fn();
  const logError = jest.fn();
  const getPowerState = jest.fn(async () => opts.power ?? ACCEPTABLE);
  const scheduler = new AutoDreamScheduler({
    mutex,
    dreamer: { run },
    getPowerState,
    getPersonaId: () => (opts.personaId === undefined ? PERSONA : opts.personaId),
    stopInFlight,
    logError,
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

  return { scheduler, mutex, run, stopInFlight, logError, getPowerState, background, active, advance };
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

    // Staying in the background does not trigger a second automatic cycle.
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

  it('cancels a pending timer when the app returns to active', async () => {
    const ctx = setup();
    ctx.background();
    await ctx.advance(30_000);

    ctx.active();
    await ctx.advance(60_000);

    expect(ctx.run).not.toHaveBeenCalled();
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
});
