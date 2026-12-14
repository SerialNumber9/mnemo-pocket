import { migrate } from '../db/schema';
import { EpisodicStore, toFtsQuery } from '../memory/episodicStore';
import { accessFactor, DAY_MS, decay, scoreCandidates } from '../memory/scoring';
import { createNodeDriver } from './helpers/nodeDriver';

describe('scoring (spec §5.1)', () => {
  it('halves after one half-life', () => {
    expect(decay(7, 7)).toBeCloseTo(0.5);
    expect(decay(0, 7)).toBe(1);
  });

  it('access boost grows logarithmically', () => {
    expect(accessFactor(0)).toBe(1);
    expect(accessFactor(Math.E - 1)).toBeCloseTo(1.15);
  });

  it('long half-life life events outlast chit-chat', () => {
    const now = 100 * DAY_MS;
    const top = scoreCandidates(
      [
        { id: 'old', vecSim: 0.9, bm25: -5, occurredAt: now - 30 * DAY_MS, halfLifeDays: 7, accessCount: 0 },
        { id: 'new', vecSim: 0.9, bm25: -5, occurredAt: now - 1 * DAY_MS, halfLifeDays: 7, accessCount: 0 },
        { id: 'core', vecSim: 0.9, bm25: -5, occurredAt: now - 30 * DAY_MS, halfLifeDays: 365, accessCount: 0 },
      ],
      now,
    );
    // core: 2^(-30/365)=0.945 > new: 2^(-1/7)=0.906 >> old: 2^(-30/7)=0.051
    expect(top.map(t => t.id)).toEqual(['core', 'new', 'old']);
  });
});

describe('EpisodicStore FTS recall', () => {
  it('builds trigram OR queries from Chinese sentences', () => {
    expect(toFtsQuery('戒掉咖啡')).toBe('"戒掉咖" OR "掉咖啡"');
    expect(toFtsQuery('好')).toBe('');
  });

  it('recalls capsules by keyword and bumps access_count', async () => {
    const db = createNodeDriver();
    await migrate(db, { vec: false });
    await db.execute(`INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p1','A','x',0)`);
    const now = 50 * DAY_MS;
    const store = new EpisodicStore(db, { vec: false, now: () => now });
    await store.add('p1', { capsule: '深夜加班胃痛，决定暂时戒掉咖啡。', importance: 0.8, halfLifeDays: 60, occurredAt: now - DAY_MS });
    await store.add('p1', { capsule: '周末和朋友去看了猫咪展览。', importance: 0.3, halfLifeDays: 7, occurredAt: now - DAY_MS });

    const res = await store.recall('p1', '我最近还在戒掉咖啡呢');
    expect(res[0].text).toContain('咖啡');
    const { rows } = await db.execute('SELECT access_count FROM episodic_memories WHERE id = ?', [res[0].id]);
    expect(rows[0].access_count).toBe(1);
  });
});
