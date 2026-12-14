/**
 * RssSampler lifecycle contract.
 *
 * The sampler is the only thing keeping `device.rssBytes` fresh after startup,
 * so it must be strictly foreground-only, must never stack timers or concurrent
 * samples, and must survive native failures (including the 0 that
 * `Debug.getPss()` returns on non-debuggable processes) without throwing.
 */
import type { RssReading } from '../androidDevice';
import { RssSampler } from '../rssSampler';

const INTERVAL = 60_000;

function reading(bytes: number): RssReading {
  return { bytes, source: 'activity_manager' };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSampler(overrides: Partial<ConstructorParameters<typeof RssSampler>[0]> = {}) {
  const sample = jest.fn(async () => reading(100 * 1024 * 1024));
  const onSample = jest.fn();
  const logError = jest.fn();
  const sampler = new RssSampler({
    intervalMs: INTERVAL,
    sample,
    onSample,
    logError,
    ...overrides,
  });
  return { sampler, sample, onSample, logError };
}

/** Let already-resolved sample promises settle inside fake-timer time. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

it('samples immediately on start, then once per interval', async () => {
  const { sampler, sample, onSample } = makeSampler();
  sampler.start();
  expect(sample).toHaveBeenCalledTimes(1);
  await flush();
  expect(onSample).toHaveBeenCalledWith(reading(100 * 1024 * 1024));

  await jest.advanceTimersByTimeAsync(INTERVAL);
  expect(sample).toHaveBeenCalledTimes(2);
  await jest.advanceTimersByTimeAsync(INTERVAL);
  expect(sample).toHaveBeenCalledTimes(3);
  sampler.dispose();
});

it('is idempotent: a second start does not sample twice or stack timers', async () => {
  const { sampler, sample } = makeSampler();
  sampler.start();
  await flush();
  sampler.start();
  sampler.start();
  expect(sample).toHaveBeenCalledTimes(1);

  await jest.advanceTimersByTimeAsync(INTERVAL);
  expect(sample).toHaveBeenCalledTimes(2);
  sampler.dispose();
});

it('does not sample while paused', async () => {
  const { sampler, sample } = makeSampler();
  sampler.start();
  await flush();
  sampler.pause();
  await jest.advanceTimersByTimeAsync(INTERVAL * 3);
  expect(sample).toHaveBeenCalledTimes(1);
  sampler.dispose();
});

it('pauses on every non-active AppState, including inactive', async () => {
  const { sampler, sample } = makeSampler();
  sampler.start();
  await flush();

  sampler.handleAppState('background');
  await jest.advanceTimersByTimeAsync(INTERVAL * 2);
  expect(sample).toHaveBeenCalledTimes(1);

  sampler.handleAppState('inactive');
  await jest.advanceTimersByTimeAsync(INTERVAL * 2);
  expect(sample).toHaveBeenCalledTimes(1);
  sampler.dispose();
});

it('samples immediately and resumes the period when back to active', async () => {
  const { sampler, sample } = makeSampler();
  sampler.start();
  await flush();

  sampler.handleAppState('inactive');
  sampler.handleAppState('active');
  expect(sample).toHaveBeenCalledTimes(2);

  await jest.advanceTimersByTimeAsync(INTERVAL);
  expect(sample).toHaveBeenCalledTimes(3);
  sampler.dispose();
});

it('logs a rejected sample, keeps the timer, and succeeds on the next tick', async () => {
  const sample = jest
    .fn<Promise<RssReading | null>, []>()
    .mockRejectedValueOnce(new Error('RSS_ERR'))
    .mockResolvedValue(reading(200 * 1024 * 1024));
  const { sampler, onSample, logError } = makeSampler({ sample });

  sampler.start();
  await flush();
  expect(onSample).not.toHaveBeenCalled();
  expect(logError).toHaveBeenCalledTimes(1);

  await jest.advanceTimersByTimeAsync(INTERVAL);
  expect(onSample).toHaveBeenCalledWith(reading(200 * 1024 * 1024));
  sampler.dispose();
});

it('treats a null sample as unknown and keeps sampling', async () => {
  const sample = jest
    .fn<Promise<RssReading | null>, []>()
    .mockResolvedValueOnce(null)
    .mockResolvedValue(reading(300 * 1024 * 1024));
  const { sampler, onSample, logError } = makeSampler({ sample });

  sampler.start();
  await flush();
  expect(onSample).not.toHaveBeenCalled();
  expect(logError).toHaveBeenCalledTimes(1);

  await jest.advanceTimersByTimeAsync(INTERVAL);
  expect(onSample).toHaveBeenCalledWith(reading(300 * 1024 * 1024));
  sampler.dispose();
});

it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
  'treats a non-positive or non-finite result (%p) as a failure',
  async value => {
    const { sampler, onSample, logError } = makeSampler({ sample: jest.fn(async () => reading(value)) });
    sampler.start();
    await flush();
    expect(onSample).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledTimes(1);
    sampler.dispose();
  },
);

it('skips ticks while a sample is still in flight (no queueing)', async () => {
  const pending = deferred<RssReading | null>();
  const sample = jest.fn(() => pending.promise);
  const { sampler, onSample } = makeSampler({ sample });

  sampler.start();
  expect(sample).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(INTERVAL * 4);
  expect(sample).toHaveBeenCalledTimes(1);

  pending.resolve(reading(400 * 1024 * 1024));
  await flush();
  expect(onSample).toHaveBeenCalledWith(reading(400 * 1024 * 1024));

  // The timer kept running, so the next interval samples again.
  await jest.advanceTimersByTimeAsync(INTERVAL);
  expect(sample).toHaveBeenCalledTimes(2);
  sampler.dispose();
});

it('stops sampling after dispose', async () => {
  const { sampler, sample } = makeSampler();
  sampler.start();
  await flush();
  sampler.dispose();
  await jest.advanceTimersByTimeAsync(INTERVAL * 3);
  expect(sample).toHaveBeenCalledTimes(1);
});

it('drops a sample that resolves after dispose', async () => {
  const pending = deferred<RssReading | null>();
  const { sampler, onSample } = makeSampler({ sample: jest.fn(() => pending.promise) });
  sampler.start();
  await flush();

  sampler.dispose();
  pending.resolve(reading(500 * 1024 * 1024));
  await flush();
  expect(onSample).not.toHaveBeenCalled();
});
