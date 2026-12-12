/**
 * Headless dream gate order (docs/background-extraction-scheduling.md §6).
 *
 * The invariant under test is the *order* and the *cost* of every early
 * return: a disabled tick must not touch the shared gate, an already-running
 * tick must not release someone else's gate, and no early return may load a
 * model / write the DB. All dependencies are injected fakes.
 */
import {
  runHeadlessDream,
  parsePowerState,
  type HeadlessDreamDeps,
  type HeadlessDreamResult,
} from '../headlessDream';
import type { DreamReport } from '../dreamer';
import { DEFAULT_PERSONA_ID } from '../../memory/personaStore';

const REPORT: DreamReport = {
  processedMessages: 4,
  facts: [],
  episodicId: null,
  triggerId: null,
  precomputedTriggers: 0,
};

/** One call record per dependency, in call order. */
function makeDeps(overrides: Partial<HeadlessDreamDeps> = {}) {
  const calls: string[] = [];
  const finish = jest.fn();
  const log = jest.fn();
  const base = {
    enabled: true,
    beginHeadlessRuntime: jest.fn(() => finish),
    isAppRuntimePresent: jest.fn(() => false),
    probeBacklog: jest.fn(async () => true),
    hasModel: jest.fn(async () => true),
    readPower: jest.fn(async () => ({ charging: false, batteryLevel: 0.8 })),
    runCycle: jest.fn(async () => REPORT),
    log,
    ...overrides,
  };
  // Re-wrap the discriminating steps on the *final* (possibly overridden)
  // functions so ordering reflects what actually runs.
  const rawProbe = base.probeBacklog;
  const rawModel = base.hasModel;
  const rawPower = base.readPower;
  const rawRun = base.runCycle;
  const deps: HeadlessDreamDeps = {
    ...base,
    probeBacklog: jest.fn(async () => {
      calls.push('probe');
      return rawProbe();
    }),
    hasModel: jest.fn(async () => {
      calls.push('model');
      return rawModel();
    }),
    readPower: jest.fn(async () => {
      calls.push('power');
      return rawPower();
    }),
    runCycle: jest.fn(async (power: any) => {
      calls.push('run');
      return rawRun(power);
    }),
  };

  return {
    deps,
    beginHeadlessRuntime: base.beginHeadlessRuntime,
    isAppRuntimePresent: base.isAppRuntimePresent,
    probeBacklog: rawProbe,
    hasModel: rawModel,
    readPower: rawPower,
    runCycle: rawRun,
    finish,
    log,
    calls,
  };
}

describe('runHeadlessDream gate order', () => {
  it('1. disabled returns disabled and never touches the gate, DB, or cycle', async () => {
    const t = makeDeps({ enabled: false });
    const r = await runHeadlessDream(t.deps);
    expect(r).toEqual({ reason: 'disabled' });
    expect(t.beginHeadlessRuntime).not.toHaveBeenCalled();
    expect(t.probeBacklog).not.toHaveBeenCalled();
    expect(t.runCycle).not.toHaveBeenCalled();
  });

  it('2. already_running returns early without probing or releasing the foreign gate', async () => {
    const t = makeDeps({ beginHeadlessRuntime: jest.fn(() => null) });
    const r = await runHeadlessDream(t.deps);
    expect(r).toEqual({ reason: 'already_running' });
    expect(t.probeBacklog).not.toHaveBeenCalled();
    expect(t.runCycle).not.toHaveBeenCalled();
    expect(t.finish).not.toHaveBeenCalled();
  });

  it('3. app_runtime_present does not probe, and releases the gate it took', async () => {
    const t = makeDeps({ isAppRuntimePresent: jest.fn(() => true) });
    const r = await runHeadlessDream(t.deps);
    expect(r).toEqual({ reason: 'app_runtime_present' });
    expect(t.probeBacklog).not.toHaveBeenCalled();
    expect(t.runCycle).not.toHaveBeenCalled();
    expect(t.finish).toHaveBeenCalledTimes(1);
  });

  it('4. no backlog returns without loading a model', async () => {
    const t = makeDeps({ probeBacklog: jest.fn(async () => false) });
    const r = await runHeadlessDream(t.deps);
    expect(r).toEqual({ reason: 'no_backlog' });
    expect(t.hasModel).not.toHaveBeenCalled();
    expect(t.runCycle).not.toHaveBeenCalled();
    expect(t.finish).toHaveBeenCalledTimes(1);
  });

  it('5. a throwing probe is treated as no backlog and logged', async () => {
    const err = new Error('failOnCreate rejected');
    const t = makeDeps({ probeBacklog: jest.fn(async () => Promise.reject(err)) });
    const r = await runHeadlessDream(t.deps);
    expect(r).toEqual({ reason: 'no_backlog' });
    expect(t.log).toHaveBeenCalled();
    expect(JSON.stringify(t.log.mock.calls)).toContain('failOnCreate rejected');
    expect(t.runCycle).not.toHaveBeenCalled();
  });

  it('6. no_model stops before reading power or running', async () => {
    const t = makeDeps({ hasModel: jest.fn(async () => false) });
    const r = await runHeadlessDream(t.deps);
    expect(r).toEqual({ reason: 'no_model' });
    expect(t.readPower).not.toHaveBeenCalled();
    expect(t.runCycle).not.toHaveBeenCalled();
    expect(t.finish).toHaveBeenCalledTimes(1);
  });

  it('7. low battery (not charging, <= 0.3) is low_battery', async () => {
    const t = makeDeps({ readPower: jest.fn(async () => ({ charging: false, batteryLevel: 0.3 })) });
    const r = await runHeadlessDream(t.deps);
    expect(r).toEqual({ reason: 'low_battery' });
    expect(t.runCycle).not.toHaveBeenCalled();
    expect(t.finish).toHaveBeenCalledTimes(1);
  });

  it('8. fail-closed: throw / missing module / invalid shape all mean low_battery', async () => {
    const cases: Array<{ name: string; readPower: () => Promise<unknown> }> = [
      { name: 'throws', readPower: async () => Promise.reject(new Error('no native module')) },
      { name: 'batteryLevel > 1', readPower: async () => ({ charging: false, batteryLevel: 1.4 }) },
      { name: 'batteryLevel < 0', readPower: async () => ({ charging: false, batteryLevel: -0.1 }) },
      { name: 'charging not boolean', readPower: async () => ({ charging: 'yes', batteryLevel: 0.9 }) },
      { name: 'batteryLevel not a number', readPower: async () => ({ charging: false, batteryLevel: '0.9' }) },
      { name: 'null', readPower: async () => null },
    ];
    for (const c of cases) {
      const t = makeDeps({ readPower: jest.fn(c.readPower) });
      const r = await runHeadlessDream(t.deps);
      expect([c.name, r]).toEqual([c.name, { reason: 'low_battery' }]);
      expect(t.runCycle).not.toHaveBeenCalled();
      expect(t.log).toHaveBeenCalled();
    }
  });

  it('9. backlog + model + power runs exactly one cycle and returns its report', async () => {
    const t = makeDeps();
    const r: HeadlessDreamResult = await runHeadlessDream(t.deps);
    expect(r).toEqual({ reason: 'ran', report: REPORT });
    expect(t.runCycle).toHaveBeenCalledTimes(1);
    expect(t.runCycle).toHaveBeenCalledWith({ charging: false, batteryLevel: 0.8 });
    expect(t.finish).toHaveBeenCalledTimes(1);
  });

  it('10. the backlog is probed before the cycle runs', async () => {
    const t = makeDeps();
    await runHeadlessDream(t.deps);
    expect(t.calls).toEqual(['probe', 'model', 'power', 'run']);
  });

  it('11. every gate-taking path releases the gate; disabled/already_running never take it', async () => {
    // ran
    {
      const t = makeDeps();
      expect(await runHeadlessDream(t.deps)).toMatchObject({ reason: 'ran' });
      expect(t.finish).toHaveBeenCalledTimes(1);
    }
    for (const overrides of [
      { isAppRuntimePresent: jest.fn(() => true) },
      { probeBacklog: jest.fn(async () => false) },
      { hasModel: jest.fn(async () => false) },
      { readPower: jest.fn(async () => ({ charging: false, batteryLevel: 0.1 })) },
    ] as Array<Partial<HeadlessDreamDeps>>) {
      const t = makeDeps(overrides);
      await runHeadlessDream(t.deps);
      expect(t.finish).toHaveBeenCalledTimes(1);
    }
    // disabled: gate never taken
    {
      const t = makeDeps({ enabled: false });
      await runHeadlessDream(t.deps);
      expect(t.beginHeadlessRuntime).not.toHaveBeenCalled();
    }
    // already_running: gate held by someone else, not released
    {
      const t = makeDeps({ beginHeadlessRuntime: jest.fn(() => null) });
      await runHeadlessDream(t.deps);
      expect(t.finish).not.toHaveBeenCalled();
    }
  });

  it('uses the default persona id constant (no magic string)', () => {
    // The probe path itself lives in the platform layer; here we pin the value
    // the headless cycle is documented to use so a rename breaks loudly.
    expect(DEFAULT_PERSONA_ID).toBe('default_aki');
  });
});

describe('parsePowerState', () => {
  it('accepts a well-formed reading', () => {
    expect(parsePowerState({ charging: true, batteryLevel: 0 })).toEqual({ charging: true, batteryLevel: 0 });
    expect(parsePowerState({ charging: false, batteryLevel: 1 })).toEqual({ charging: false, batteryLevel: 1 });
  });

  it('rejects malformed readings', () => {
    for (const bad of [null, undefined, 1, 'x', {}, { charging: true }, { batteryLevel: 0.5 }]) {
      expect(parsePowerState(bad)).toBeNull();
    }
    expect(parsePowerState({ charging: true, batteryLevel: Number.NaN })).toBeNull();
    expect(parsePowerState({ charging: true, batteryLevel: 1.0001 })).toBeNull();
  });
});
