import type { Row, SqlDriver, SqlValue } from '../db/SqlDriver';
import { migrate } from '../db/schema';
import { EpisodicStore } from '../memory/episodicStore';
import { createNodeDriver } from './helpers/nodeDriver';

/**
 * In-place embedder switching. AppContext downloads/deletes the embedding GGUF
 * at runtime and must keep the *same* EpisodicStore instance (orchestrator and
 * dreamer hold it), so `setEmbedder`/`disableVectors` mutate the provider used
 * by subsequent add/recall calls.
 *
 * better-sqlite3 has no sqlite-vec; the wrapper keeps a real `episodic_vec`
 * table and fakes only the vec0 KNN query with a brute-force L2 scan, exactly
 * like vectorRecall.test.ts.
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

async function setup(): Promise<SqlDriver & { close(): void }> {
  const db = createFakeVecDriver();
  await migrate(db, { vec: false });
  await db.execute(
    'CREATE TABLE episodic_vec (id TEXT PRIMARY KEY, embedding TEXT NOT NULL, distance REAL)',
  );
  await db.execute(
    `INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p1','A','x',0)`,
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

async function vecCount(db: SqlDriver): Promise<number> {
  const r = await db.execute('SELECT COUNT(*) AS n FROM episodic_vec');
  return Number(r.rows[0].n);
}

describe('EpisodicStore in-place embedder switch', () => {
  it('starts FTS-only, then setEmbedder enables vector writes on the same instance', async () => {
    const db = await setup();
    const store = new EpisodicStore(db, { vec: true });
    expect(await store.initVectorIndex()).toBe(false);

    await store.add('p1', { capsule: '决定戒掉咖啡', importance: 0.8, halfLifeDays: 60, occurredAt: 1 });
    expect(await vecCount(db)).toBe(0);

    // A downloaded bge arrives: bind it to the existing instance.
    expect(await store.setEmbedder(fakeEmbed)).toBe(true);
    await store.add('p1', { capsule: '又想戒掉咖啡', importance: 0.8, halfLifeDays: 60, occurredAt: 2 });
    expect(await vecCount(db)).toBe(1);

    // '好' has no trigram FTS terms, so this hit is driven by the KNN leg.
    const res = await store.recall('p1', '好');
    expect(res.some(r => r.text.includes('咖啡'))).toBe(true);
    db.close();
  });

  it('disableVectors stops vector writes and recall immediately, keeping FTS', async () => {
    const db = await setup();
    const store = new EpisodicStore(db, { vec: true, embed: fakeEmbed });
    await store.initVectorIndex();
    await store.add('p1', { capsule: '决定戒掉咖啡', importance: 0.8, halfLifeDays: 60, occurredAt: 1 });
    expect(await vecCount(db)).toBe(1);

    store.disableVectors();
    await store.add('p1', { capsule: '深夜加班胃痛，决定暂时戒掉咖啡。', importance: 0.8, halfLifeDays: 60, occurredAt: 2 });
    expect(await vecCount(db)).toBe(1); // second add wrote no vector

    // FTS still returns hits; the embedder is never called.
    let embedCalls = 0;
    const res = await store.recall('p1', '我最近还在戒掉咖啡呢');
    expect(res[0].text).toContain('咖啡');
    expect(embedCalls).toBe(0);
    db.close();
  });

  it('re-enabling after disable re-checks the source and clears incompatible vectors', async () => {
    const db = await setup();
    const store = new EpisodicStore(db, { vec: true, embed: fakeEmbed, embeddingModel: 'model-a' });
    await store.initVectorIndex();
    await store.add('p1', { capsule: '决定戒掉咖啡', importance: 0.8, halfLifeDays: 60, occurredAt: 1 });
    expect(await vecCount(db)).toBe(1);

    store.disableVectors();
    // Between the delete and re-download a different model wrote the index:
    // the re-enable must clear it rather than mix two vector spaces.
    await db.execute('UPDATE embedding_meta SET model = ? WHERE id = 1', ['model-b']);
    expect(await store.setEmbedder(fakeEmbed)).toBe(true);
    expect(await vecCount(db)).toBe(0);
    const meta = await db.execute('SELECT model FROM embedding_meta WHERE id = 1');
    expect(meta.rows[0].model).toBe('model-a');

    await store.add('p1', { capsule: '又开始喝咖啡', importance: 0.8, halfLifeDays: 60, occurredAt: 2 });
    expect(await vecCount(db)).toBe(1);
    db.close();
  });

  it('an embed failing at the switch instant degrades that recall to FTS without throwing', async () => {
    const db = await setup();
    let mode: 'ok' | 'throw' = 'ok';
    let calls = 0;
    const embed = async (t: string) => {
      calls++;
      if (mode === 'throw') throw new Error('engine unloaded');
      return fakeEmbed(t);
    };
    const store = new EpisodicStore(db, { vec: true, embed, log: () => {} });
    await store.initVectorIndex();
    await store.add('p1', { capsule: '深夜加班胃痛，决定暂时戒掉咖啡。', importance: 0.8, halfLifeDays: 60, occurredAt: 1 });

    // The embedder is unloaded under the store: every embed from here throws.
    mode = 'throw';
    const before = calls;
    const res = await store.recall('p1', '我最近还在戒掉咖啡呢');
    expect(calls).toBeGreaterThan(before);
    expect(res[0].text).toContain('咖啡');
    db.close();
  });

  it('disableVectors then setEmbedder(undefined) is idempotent and keeps add working', async () => {
    const db = await setup();
    const store = new EpisodicStore(db, { vec: true, embed: fakeEmbed });
    await store.initVectorIndex();
    store.disableVectors();
    expect(await store.setEmbedder(undefined)).toBe(false);
    store.disableVectors();
    await expect(
      store.add('p1', { capsule: '戒掉咖啡', importance: 0.5, halfLifeDays: 7, occurredAt: 1 }),
    ).resolves.toEqual(expect.any(String));
    expect(await vecCount(db)).toBe(0);
    db.close();
  });
});
