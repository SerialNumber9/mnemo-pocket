import { migrate } from '../db/schema';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { DAY_MS } from '../memory/scoring';
import { createNodeDriver } from './helpers/nodeDriver';

async function setup() {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  await db.execute(`INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p1','Aki','你是Aki',0)`);
  const now = 100 * DAY_MS;
  const store = new EpisodicStore(db, { vec: false, now: () => now });
  return { db, store, now };
}

describe('EpisodicStore.list', () => {
  it('returns newest first with the inspector fields', async () => {
    const { store, now } = await setup();
    const oldId = await store.add('p1', {
      capsule: '上周去看了猫咪展览。',
      rawSnippet: '原话片段 A',
      importance: 0.3,
      halfLifeDays: 7,
      occurredAt: now - 10 * DAY_MS,
    });
    const newId = await store.add('p1', {
      capsule: '今天面试拿到了 offer。',
      importance: 0.9,
      halfLifeDays: 365,
      occurredAt: now - DAY_MS,
    });

    const list = await store.list('p1');
    expect(list.map(m => m.id)).toEqual([newId, oldId]);
    expect(list[0]).toMatchObject({
      capsule: '今天面试拿到了 offer。',
      rawSnippet: null,
      importance: 0.9,
      halfLifeDays: 365,
      accessCount: 0,
      occurredAt: now - DAY_MS,
    });
    expect(list[1].rawSnippet).toBe('原话片段 A');
  });

  it('honours the limit and filters by persona', async () => {
    const { db, store, now } = await setup();
    await db.execute(`INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p2','B','x',0)`);
    for (let i = 0; i < 5; i++) {
      await store.add('p1', { capsule: `记忆 ${i} 号`, importance: 0.5, halfLifeDays: 30, occurredAt: now - i * DAY_MS });
    }
    await store.add('p2', { capsule: '别人的记忆内容', importance: 0.5, halfLifeDays: 30, occurredAt: now });

    const limited = await store.list('p1', 2);
    expect(limited).toHaveLength(2);
    expect(limited.map(m => m.capsule)).toEqual(['记忆 0 号', '记忆 1 号']);
    expect((await store.list('p1')).every(m => m.capsule !== '别人的记忆内容')).toBe(true);
  });
});

describe('EpisodicStore.remove', () => {
  it('removes the row and its FTS entry so recall no longer returns it', async () => {
    const { db, store } = await setup();
    const id = await store.add('p1', {
      capsule: '深夜加班胃痛，决定暂时戒掉咖啡。',
      importance: 0.8,
      halfLifeDays: 60,
      occurredAt: 99 * DAY_MS,
    });

    const before = await store.recall('p1', '我最近还在戒掉咖啡呢');
    expect(before.map(c => c.id)).toContain(id);

    await store.remove(id);

    const after = await store.recall('p1', '我最近还在戒掉咖啡呢');
    expect(after.map(c => c.id)).not.toContain(id);
    const { rows } = await db.execute('SELECT id FROM episodic_memories WHERE id = ?', [id]);
    expect(rows).toHaveLength(0);
    const fts = await db.execute('SELECT id FROM episodic_fts WHERE id = ?', [id]);
    expect(fts.rows).toHaveLength(0);
  });

  it('works without a vec table and drops the vector row when one exists', async () => {
    const { db, store } = await setup();
    const id = await store.add('p1', { capsule: '没有向量表也能删除。', importance: 0.4, halfLifeDays: 30, occurredAt: 1000 });
    await expect(store.remove(id)).resolves.toBeUndefined();

    // Simulate a sqlite-vec build: the vec DELETE must be attempted and tolerated.
    await db.execute('CREATE TABLE episodic_vec (id TEXT PRIMARY KEY, embedding TEXT)');
    const id2 = await store.add('p1', { capsule: '有向量表的条目。', importance: 0.4, halfLifeDays: 30, occurredAt: 2000 });
    await db.execute('INSERT INTO episodic_vec (id, embedding) VALUES (?, ?)', [id2, '[0]']);
    await store.remove(id2);
    expect((await db.execute('SELECT id FROM episodic_vec WHERE id = ?', [id2])).rows).toHaveLength(0);
  });
});

describe('FactStore locked facts', () => {
  async function factSetup() {
    const db = createNodeDriver();
    await migrate(db, { vec: false });
    await db.execute(`INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p1','Aki','你是Aki',0)`);
    let t = 1000;
    const store = new FactStore(db, () => t++);
    return { store };
  }

  it('listLocked returns only locked facts', async () => {
    const { store } = await factSetup();
    await store.upsert('p1', { entity: 'user', attribute: 'city', value: '上海', confidence: 0.9 });
    await store.userEdit('p1', 'user', 'name', '小周');

    const locked = await store.listLocked('p1');
    expect(locked).toHaveLength(1);
    expect(locked[0]).toMatchObject({ entity: 'user', attribute: 'name', value: '小周', locked: true });
  });

  it('unlock releases the lock without touching status', async () => {
    const { store } = await factSetup();
    const f = await store.userEdit('p1', 'user', 'job', '产品经理');
    expect((await store.listLocked('p1')).map(n => n.id)).toEqual([f.id]);

    await store.unlock(f.id);

    expect(await store.listLocked('p1')).toHaveLength(0);
    const valid = await store.listValid('p1');
    expect(valid.map(n => n.id)).toContain(f.id);
    const [node] = valid.filter(n => n.id === f.id);
    expect(node.status).toBe('valid');
    expect(node.locked).toBe(false);

    // The fact is now supersedable by background extraction again.
    const r = await store.upsert('p1', { entity: 'user', attribute: 'job', value: '设计师', confidence: 0.9 });
    expect(r.kind).toBe('superseded');
  });
});
