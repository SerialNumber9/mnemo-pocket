import { migrate } from '../db/schema';
import { FactStore } from '../memory/factStore';
import { createNodeDriver } from './helpers/nodeDriver';

async function setup() {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  await db.execute(`INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES ('p1','Aki','你是Aki',0)`);
  let t = 1000;
  const store = new FactStore(db, () => t++);
  return { db, store };
}

describe('FactStore conflict resolution', () => {
  it('inserts when no prior fact exists', async () => {
    const { store } = await setup();
    const r = await store.upsert('p1', { entity: 'user', attribute: 'coffee_preference', value: '喜欢美式', confidence: 0.9 });
    expect(r.kind).toBe('inserted');
  });

  it('supersedes old preference when confidence ≥ 0.75', async () => {
    const { store } = await setup();
    await store.upsert('p1', { entity: 'user', attribute: 'coffee_preference', value: '喜欢美式', confidence: 0.9 });
    const r = await store.upsert('p1', {
      entity: 'user', attribute: 'coffee_preference', value: '戒咖啡，改喝乌龙茶', causal_context: '胃痛', confidence: 0.92,
    });
    expect(r.kind).toBe('superseded');
    const valid = await store.listValid('p1');
    expect(valid).toHaveLength(1);
    expect(valid[0].value).toBe('戒咖啡，改喝乌龙茶');
    const hist = await store.history('p1', 'user', 'coffee_preference');
    expect(hist.map(h => h.status)).toEqual(['deprecated', 'valid']);
    expect(hist[0].supersededBy).toBe(hist[1].id);
  });

  it('stores low-confidence contradiction as uncertain without overwriting', async () => {
    const { store } = await setup();
    await store.upsert('p1', { entity: 'user', attribute: 'city', value: '上海', confidence: 0.9 });
    const r = await store.upsert('p1', { entity: 'user', attribute: 'city', value: '北京', confidence: 0.5 });
    expect(r.kind).toBe('uncertain');
    expect((await store.getValid('p1', 'user', 'city'))?.value).toBe('上海');
  });

  it('reinforces identical value instead of duplicating', async () => {
    const { store } = await setup();
    await store.upsert('p1', { entity: 'user', attribute: 'pet', value: '橘猫', confidence: 0.8 });
    const r = await store.upsert('p1', { entity: 'user', attribute: 'pet', value: ' 橘猫 ', confidence: 0.95 });
    expect(r.kind).toBe('reinforced');
    const h = await store.history('p1', 'user', 'pet');
    expect(h).toHaveLength(1);
    expect(h[0].confidence).toBe(0.95);
    expect(h[0].accessCount).toBe(2);
  });

  it('never lets background extraction overwrite a user-edited (locked) fact', async () => {
    const { store } = await setup();
    await store.userEdit('p1', 'user', 'name', '小周');
    const r = await store.upsert('p1', { entity: 'user', attribute: 'name', value: '周先生', confidence: 0.99 });
    expect(r.kind).toBe('rejected_locked');
    expect((await store.getValid('p1', 'user', 'name'))?.value).toBe('小周');
  });

  it('user edit supersedes existing auto fact', async () => {
    const { store } = await setup();
    await store.upsert('p1', { entity: 'user', attribute: 'job', value: '设计师', confidence: 0.9 });
    const f = await store.userEdit('p1', 'user', 'job', '产品经理');
    expect(f.locked).toBe(true);
    const valid = await store.listValid('p1');
    expect(valid.map(v => v.value)).toEqual(['产品经理']);
  });
});
