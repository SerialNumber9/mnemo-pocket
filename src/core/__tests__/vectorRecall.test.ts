import type { Row, SqlDriver, SqlValue } from '../db/SqlDriver';
import { migrate } from '../db/schema';
import { ensureEmbeddingSource, EpisodicStore } from '../memory/episodicStore';
import { createNodeDriver } from './helpers/nodeDriver';

/**
 * Node tests run on better-sqlite3, which has no sqlite-vec. This wrapper keeps
 * a plain `episodic_vec` table for real inserts/deletes and fakes only the vec0
 * KNN query (`embedding MATCH ? AND k = N`) with a brute-force L2 scan, so the
 * store's real SQL/fusion path is exercised without the native extension.
 */
function createFakeVecDriver(): SqlDriver & { close(): void } {
  const base = createNodeDriver();

  const driver: SqlDriver & { close(): void } = {
    async execute(sql: string, params: SqlValue[] = []) {
      if (/embedding MATCH \?/i.test(sql)) {
        const q = JSON.parse(params[0] as string) as number[];
        const k = Number(/k\s*=\s*(\d+)/i.exec(sql)?.[1] ?? 30);
        const personaId = params[1] as string;
        const all = await base.execute(
          'SELECT v.id, v.embedding, e.capsule_text, e.occurred_at, e.decay_half_life_days, e.access_count, e.persona_id ' +
            'FROM episodic_vec v JOIN episodic_memories e ON e.id = v.id',
        );
        const rows: Row[] = all.rows
          .map((r): Row => {
            const v = JSON.parse(r.embedding as string) as number[];
            return {
              ...r,
              distance: Math.sqrt(v.reduce((s, x, i) => s + (x - q[i]) ** 2, 0)),
            };
          })
          .filter(r => r.persona_id === personaId)
          .sort((a, b) => (a.distance as number) - (b.distance as number))
          .slice(0, k);
        return { rows, rowsAffected: 0 };
      }
      return base.execute(sql, params);
    },
    transaction: fn => base.transaction(fn),
    close: () => base.close(),
  };

  return driver;
}

async function setupWithVecTable() {
  const db = createFakeVecDriver();
  await migrate(db, { vec: false });
  await db.execute(
    "CREATE TABLE episodic_vec (id TEXT PRIMARY KEY, embedding TEXT NOT NULL, distance REAL)",
  );
  await db.execute(
    `INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p1','A','x',0), ('p2','B','y',0)`,
  );
  return db;
}

const VEC = {
  coffee: Float32Array.from([1, 0, 0, 0]),
  cats: Float32Array.from([0, 1, 0, 0]),
};

async function fakeEmbed(text: string): Promise<Float32Array | null> {
  if (text.includes('咖啡') || text.includes('戒掉')) return VEC.coffee;
  if (text.includes('猫')) return VEC.cats;
  return Float32Array.from([0, 0, 1, 0]);
}

describe('EpisodicStore vector recall (vec: true)', () => {
  it('writes vectors and recalls over KNN, filtering cross-persona hits', async () => {
    const db = await setupWithVecTable();
    const store = new EpisodicStore(db, { vec: true, embed: fakeEmbed });
    await store.initVectorIndex();

    await store.add('p1', { capsule: '决定戒掉咖啡', importance: 0.8, halfLifeDays: 60, occurredAt: 1 });
    await store.add('p1', { capsule: '去看了猫咪展览', importance: 0.3, halfLifeDays: 7, occurredAt: 1 });
    // Same vector as the coffee capsule, different persona: must not leak.
    await store.add('p2', { capsule: '另一个人的咖啡故事', importance: 0.9, halfLifeDays: 60, occurredAt: 1 });

    const vecRows = await db.execute('SELECT COUNT(*) AS n FROM episodic_vec');
    expect(Number(vecRows.rows[0].n)).toBe(3);

    // '好' yields no trigram FTS terms, so this recall is driven by the KNN leg.
    const res = await store.recall('p1', '好');
    expect(res.length).toBeGreaterThan(0);
    expect(res[0].text).toContain('咖啡');
    expect(res.some(r => r.text.includes('另一个人的咖啡故事'))).toBe(false);
    db.close();
  });

  it('records the embedding source and clears stale vectors on model change', async () => {
    const db = await setupWithVecTable();
    const store = new EpisodicStore(db, { vec: true, embed: fakeEmbed, embeddingModel: 'bge-small-zh-v1.5' });
    await store.initVectorIndex();
    await store.add('p1', { capsule: '决定戒掉咖啡', importance: 0.8, halfLifeDays: 60, occurredAt: 1 });

    const meta = await db.execute('SELECT model, dim FROM embedding_meta WHERE id = 1');
    expect(meta.rows[0]).toMatchObject({ model: 'bge-small-zh-v1.5', dim: 512 });

    const reset = await ensureEmbeddingSource(db, 'other-model', 512);
    expect(reset.action).toBe('reset');
    expect(Number((await db.execute('SELECT COUNT(*) AS n FROM episodic_vec')).rows[0].n)).toBe(0);
    const after = await db.execute('SELECT model FROM embedding_meta WHERE id = 1');
    expect(after.rows[0].model).toBe('other-model');
    db.close();
  });

  it('degrades to FTS when the vec table is missing, without throwing', async () => {
    const db = createNodeDriver();
    await migrate(db, { vec: false }); // no sqlite-vec available
    await db.execute(`INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p1','A','x',0)`);

    const store = new EpisodicStore(db, { vec: true, embed: fakeEmbed });
    expect(await store.initVectorIndex()).toBe(false);

    await expect(
      store.add('p1', { capsule: '深夜加班胃痛，决定暂时戒掉咖啡。', importance: 0.8, halfLifeDays: 60, occurredAt: 1 }),
    ).resolves.toEqual(expect.any(String));
    const res = await store.recall('p1', '我最近还在戒掉咖啡呢');
    expect(res[0].text).toContain('咖啡');
    db.close();
  });

  it('keeps FTS results when the embedder throws at recall time', async () => {
    const db = await setupWithVecTable();
    let mode: 'ok' | 'throw' = 'ok';
    const embed = async (t: string) => {
      if (mode === 'throw') throw new Error('native embedding failed');
      return fakeEmbed(t);
    };
    const store = new EpisodicStore(db, { vec: true, embed, log: () => {} });
    await store.initVectorIndex();
    await store.add('p1', { capsule: '深夜加班胃痛，决定暂时戒掉咖啡。', importance: 0.8, halfLifeDays: 60, occurredAt: 1 });

    mode = 'throw';
    const res = await store.recall('p1', '我最近还在戒掉咖啡呢');
    expect(res[0].text).toContain('咖啡');
    db.close();
  });

  it('behaves like vec: false when the embedder yields no vector (load/dim failure)', async () => {
    // createEmbedderFn returns null for a failed load or a rejected dimension;
    // the store must still add and recall, just without the vector leg.
    const db = await setupWithVecTable();
    const store = new EpisodicStore(db, { vec: true, embed: async () => null });
    await store.initVectorIndex();

    await expect(
      store.add('p1', { capsule: '深夜加班胃痛，决定暂时戒掉咖啡。', importance: 0.8, halfLifeDays: 60, occurredAt: 1 }),
    ).resolves.toEqual(expect.any(String));
    expect(Number((await db.execute('SELECT COUNT(*) AS n FROM episodic_vec')).rows[0].n)).toBe(0);
    const res = await store.recall('p1', '我最近还在戒掉咖啡呢');
    expect(res[0].text).toContain('咖啡');
    db.close();
  });
});
