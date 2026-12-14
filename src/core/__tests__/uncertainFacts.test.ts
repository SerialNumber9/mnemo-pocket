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

/** Creates a low-confidence contradiction (uncertain) against a valid fact. */
async function seedUncertain(store: FactStore) {
  await store.upsert('p1', { entity: 'user', attribute: 'city', value: '上海', confidence: 0.9 });
  const r = await store.upsert('p1', { entity: 'user', attribute: 'city', value: '北京', confidence: 0.5 });
  if (r.kind !== 'uncertain') throw new Error(`expected uncertain, got ${r.kind}`);
  return r.fact;
}

async function insertUncertain(
  db: ReturnType<typeof createNodeDriver>,
  overrides: { entity?: string; attribute?: string; value?: string; locked?: number } = {},
) {
  const id = `u-${Math.random().toString(36).slice(2)}`;
  await db.execute(
    `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, confidence, status, locked, access_count,
       created_at, last_accessed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      id, 'p1', overrides.entity ?? 'user', overrides.attribute ?? 'city', overrides.value ?? '北京',
      0.5, 'uncertain', overrides.locked ?? 0, 1, 2000, 2000,
    ],
  );
  return id;
}

describe('listUncertain', () => {
  it('returns only uncertain facts for the persona', async () => {
    const { store } = await setup();
    await seedUncertain(store);
    await store.upsert('p1', { entity: 'user', attribute: 'pet', value: '橘猫', confidence: 0.9 });

    const list = await store.listUncertain('p1');
    expect(list).toHaveLength(1);
    expect(list[0].value).toBe('北京');
    expect(list[0].status).toBe('uncertain');
  });

  it('returns an empty list when nothing is uncertain', async () => {
    const { store } = await setup();
    expect(await store.listUncertain('p1')).toEqual([]);
  });
});

describe('confirmUncertain', () => {
  it('promotes the uncertain fact to valid and deprecates the old valid value', async () => {
    const { store } = await setup();
    const uncertain = await seedUncertain(store);

    const confirmed = await store.confirmUncertain(uncertain.id);
    expect(confirmed.status).toBe('valid');
    expect(confirmed.value).toBe('北京');

    const valid = await store.listValid('p1');
    expect(valid).toHaveLength(1);
    expect(valid[0].value).toBe('北京');

    const hist = await store.history('p1', 'user', 'city');
    expect(hist.map(h => h.status)).toEqual(['deprecated', 'valid']);
    expect(hist[0].value).toBe('上海');
    expect(hist[0].supersededBy).toBe(uncertain.id);
    expect(hist[1].id).toBe(uncertain.id);
  });

  it('leaves no uncertain rows once confirmed', async () => {
    const { store } = await setup();
    const uncertain = await seedUncertain(store);
    await store.confirmUncertain(uncertain.id);
    expect(await store.listUncertain('p1')).toEqual([]);
  });

  it('is idempotent: confirming an already-valid fact does not change the chain', async () => {
    const { store } = await setup();
    const uncertain = await seedUncertain(store);
    await store.confirmUncertain(uncertain.id);
    const again = await store.confirmUncertain(uncertain.id);
    expect(again.status).toBe('valid');
    const hist = await store.history('p1', 'user', 'city');
    expect(hist.map(h => h.status)).toEqual(['deprecated', 'valid']);
  });

  it('fails explicitly when the current valid value is locked, leaving state untouched', async () => {
    const { db, store } = await setup();
    await store.userEdit('p1', 'user', 'city', '上海');
    const uncertainId = await insertUncertain(db);

    await expect(store.confirmUncertain(uncertainId)).rejects.toThrow(/locked/);

    // Transaction rolled back: the locked fact is still the only valid one.
    expect((await store.getValid('p1', 'user', 'city'))?.value).toBe('上海');
    expect((await store.getValid('p1', 'user', 'city'))?.locked).toBe(true);
    expect(await store.listUncertain('p1')).toHaveLength(1);
  });

  it('throws for an unknown id', async () => {
    const { store } = await setup();
    await expect(store.confirmUncertain('missing')).rejects.toThrow(/not found/);
  });
});

describe('discardUncertain', () => {
  it('keeps the row as deprecated with a null superseder', async () => {
    const { store } = await setup();
    const uncertain = await seedUncertain(store);

    await store.discardUncertain(uncertain.id);

    const hist = await store.history('p1', 'user', 'city');
    const row = hist.find(h => h.id === uncertain.id);
    expect(row).toBeDefined();
    expect(row?.status).toBe('deprecated');
    expect(row?.supersededBy).toBeNull();
    // The old valid fact is untouched.
    expect((await store.getValid('p1', 'user', 'city'))?.value).toBe('上海');
  });

  it('removes the fact from the uncertain list but keeps it in history', async () => {
    const { store } = await setup();
    const uncertain = await seedUncertain(store);
    await store.discardUncertain(uncertain.id);
    expect(await store.listUncertain('p1')).toEqual([]);
    expect((await store.history('p1', 'user', 'city')).map(h => h.value)).toEqual(['上海', '北京']);
  });

  it('is idempotent: discarding twice does not throw', async () => {
    const { store } = await setup();
    const uncertain = await seedUncertain(store);
    await store.discardUncertain(uncertain.id);
    await expect(store.discardUncertain(uncertain.id)).resolves.toBeUndefined();
  });

  it('refuses to discard a locked uncertain fact', async () => {
    const { db, store } = await setup();
    const id = await insertUncertain(db, { locked: 1 });
    await expect(store.discardUncertain(id)).rejects.toThrow(/locked/);
    expect(await store.listUncertain('p1')).toHaveLength(1);
  });

  it('throws for an unknown id', async () => {
    const { store } = await setup();
    await expect(store.discardUncertain('missing')).rejects.toThrow(/not found/);
  });
});
