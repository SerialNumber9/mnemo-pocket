import { Prefetcher } from '../prefetcher';

describe('Prefetcher', () => {
  beforeEach(() => {
    // Let Node report unhandled rejections to Jest before the test finishes.
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('handles a rejected prefetch even when the user never sends', async () => {
    const fetcher = jest.fn(async () => {
      throw new Error('FTS read failed');
    });
    const prefetcher = new Prefetcher(fetcher);

    prefetcher.onInput('hello');
    jest.advanceTimersByTime(300);
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(fetcher).toHaveBeenCalledWith('hello');
  });

  it('returns the original rejection to the sender for matching text', async () => {
    const fetcher = jest.fn(() => Promise.reject(new Error('recall failed')));
    const prefetcher = new Prefetcher(fetcher);

    prefetcher.onInput('hello');
    jest.advanceTimersByTime(300);
    const result = prefetcher.resolve('hello');

    await expect(result).rejects.toThrow('recall failed');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result).toBe(fetcher.mock.results[0].value);
  });

  it('handles a late rejection after another input replaces the cache', async () => {
    const first = Promise.withResolvers<string>();
    const fetcher = jest.fn((q: string) =>
      q === 'first' ? first.promise : Promise.resolve(q),
    );
    const prefetcher = new Prefetcher(fetcher);

    prefetcher.onInput('first');
    jest.advanceTimersByTime(300);
    prefetcher.onInput('second');
    jest.advanceTimersByTime(300);
    expect(fetcher.mock.calls).toEqual([['first'], ['second']]);

    first.reject(new Error('late first rejection'));
    await new Promise<void>(resolve => setImmediate(resolve));

    await expect(prefetcher.resolve('second')).resolves.toBe('second');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('fetches again when the sent text differs from the cached query', async () => {
    const fetcher = jest.fn(async (q: string) => q);
    const prefetcher = new Prefetcher(fetcher);

    prefetcher.onInput('draft');
    jest.advanceTimersByTime(300);

    await expect(prefetcher.resolve('edited')).resolves.toBe('edited');
    expect(fetcher.mock.calls).toEqual([['draft'], ['edited']]);
  });
});
