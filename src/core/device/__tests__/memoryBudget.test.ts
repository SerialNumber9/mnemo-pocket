import {
  EMBEDDER_RSS_BYTES,
  isMemoryHealthy,
  profileDevice,
  rssBudgetBytes,
  TIERS,
} from '../tiers';

const GB = 1024 ** 3;

describe('EMBEDDER_RSS_BYTES', () => {
  it('is a 100 MB resident budget', () => {
    expect(EMBEDDER_RSS_BYTES).toBe(100 * 1024 * 1024);
  });
});

describe('isMemoryHealthy', () => {
  const tier1 = { totalRamBytes: 6.8 * GB, gpuAccel: true }; // ~8 GB device → Tier 1

  it('adds the embedder budget to the current RSS', () => {
    const budget = rssBudgetBytes(tier1);
    // Just under budget without the embedder, over it with it.
    const rss = budget - EMBEDDER_RSS_BYTES / 2;
    expect(isMemoryHealthy(tier1, rss)).toBe(true);
    expect(isMemoryHealthy(tier1, rss, EMBEDDER_RSS_BYTES)).toBe(false);
  });

  it('keeps a typical Tier 1 device healthy with the embedder loaded', () => {
    expect(profileDevice(tier1).tier).toBe(1);
    // e.g. a 0.9B chat model + runtime ~2.5 GB RSS on an 8 GB phone.
    expect(isMemoryHealthy(tier1, 2.5 * GB, EMBEDDER_RSS_BYTES)).toBe(true);
  });

  it('matches the legacy check when no embedder budget is passed', () => {
    for (const rss of [0, GB, rssBudgetBytes(tier1) - 1, rssBudgetBytes(tier1)]) {
      expect(isMemoryHealthy(tier1, rss)).toBe(rss < rssBudgetBytes(tier1));
    }
  });

  it('budgets by tier when the device is larger', () => {
    const tier3 = { totalRamBytes: 15.7 * GB, gpuAccel: true };
    expect(TIERS[profileDevice(tier3).tier].tier).toBe(3);
    expect(rssBudgetBytes(tier3)).toBeGreaterThan(rssBudgetBytes(tier1));
  });
});
