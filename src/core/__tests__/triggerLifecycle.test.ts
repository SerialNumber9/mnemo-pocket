/**
 * Proactive trigger lifecycle: expiry and the due-read contract.
 *
 * A trigger is auto-dismissed only when it is more than `expireMs` late — the
 * bound is strict (`trigger_at < now - expireMs`), so a trigger exactly seven
 * days late still surfaces. `listDueReady` stays a pure read; the sweep is
 * explicit and idempotent, and once it runs the next trigger immediately takes
 * the queue's head without the user touching anything.
 */
import type { SqlDriver } from '../db/SqlDriver';
import { migrate } from '../db/schema';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
import { TriggerStore, TRIGGER_EXPIRE_MS, type TriggerStatus } from '../memory/triggerStore';
import { createNodeDriver } from './helpers/nodeDriver';

jest.setTimeout(15000);

const DAY = 24 * 3600 * 1000;
const NOW = 1_800_000_000_000;

async function setup(): Promise<{ db: SqlDriver; store: TriggerStore; close: () => void }> {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  await new PersonaStore(db).ensureDefault();
  const store = new TriggerStore(db, () => NOW);
  return { db, store, close: () => db.close() };
}

async function insert(
  db: SqlDriver,
  opts: { id: string; triggerAt: number; status?: TriggerStatus; personaId?: string },
): Promise<void> {
  await db.execute(
    `INSERT INTO proactive_triggers (id, persona_id, source_fact_id, event_summary, trigger_at,
       precomputed_message, precomputed_kv_path, status) VALUES (?,?,NULL,?,?,?,NULL,?)`,
    [
      opts.id,
      opts.personaId ?? DEFAULT_PERSONA_ID,
      `事件 ${opts.id}`,
      opts.triggerAt,
      `关怀 ${opts.id}`,
      opts.status ?? 'ready',
    ],
  );
}

async function statusOf(db: SqlDriver, id: string): Promise<string> {
  const { rows } = await db.execute('SELECT status FROM proactive_triggers WHERE id = ?', [id]);
  return rows[0].status as string;
}

describe('TRIGGER_EXPIRE_MS', () => {
  it('is seven days in milliseconds', () => {
    expect(TRIGGER_EXPIRE_MS).toBe(7 * 24 * 3600 * 1000);
  });
});

describe('dismissExpired', () => {
  it('dismisses only ready triggers older than the window and reports the count', async () => {
    const { db, store, close } = await setup();
    // Older than 7 days: dismissed.
    await insert(db, { id: 'stale-1', triggerAt: NOW - 8 * DAY });
    await insert(db, { id: 'stale-2', triggerAt: NOW - 10 * DAY });
    // Inside the window: untouched.
    await insert(db, { id: 'fresh', triggerAt: NOW - 2 * DAY });
    // Not ready yet, however old: untouched.
    await insert(db, { id: 'pending', triggerAt: NOW - 30 * DAY, status: 'pending' });
    // Already resolved: untouched.
    await insert(db, { id: 'sent', triggerAt: NOW - 30 * DAY, status: 'sent' });
    await insert(db, { id: 'dismissed', triggerAt: NOW - 30 * DAY, status: 'dismissed' });

    const dismissed = await store.dismissExpired(DEFAULT_PERSONA_ID, TRIGGER_EXPIRE_MS);

    expect(dismissed).toBe(2);
    expect(await statusOf(db, 'stale-1')).toBe('dismissed');
    expect(await statusOf(db, 'stale-2')).toBe('dismissed');
    expect(await statusOf(db, 'fresh')).toBe('ready');
    expect(await statusOf(db, 'pending')).toBe('pending');
    expect(await statusOf(db, 'sent')).toBe('sent');
    expect(await statusOf(db, 'dismissed')).toBe('dismissed');

    close();
  });

  it('is idempotent: a second sweep dismisses nothing and changes no rows', async () => {
    const { db, store, close } = await setup();
    await insert(db, { id: 'stale', triggerAt: NOW - 9 * DAY });

    expect(await store.dismissExpired(DEFAULT_PERSONA_ID, TRIGGER_EXPIRE_MS)).toBe(1);
    expect(await store.dismissExpired(DEFAULT_PERSONA_ID, TRIGGER_EXPIRE_MS)).toBe(0);

    const { rows } = await db.execute('SELECT COUNT(*) AS n FROM proactive_triggers');
    expect(rows[0].n).toBe(1);

    close();
  });

  it('a trigger exactly seven days late is NOT expired; one millisecond more is', async () => {
    // Strict `<` bound: the spec expires triggers due "more than" 7 days ago.
    const { db, store, close } = await setup();
    await insert(db, { id: 'exactly-7d', triggerAt: NOW - 7 * DAY });
    await insert(db, { id: 'just-over', triggerAt: NOW - 7 * DAY - 1 });

    const dismissed = await store.dismissExpired(DEFAULT_PERSONA_ID, TRIGGER_EXPIRE_MS);

    expect(dismissed).toBe(1);
    expect(await statusOf(db, 'exactly-7d')).toBe('ready');
    expect(await statusOf(db, 'just-over')).toBe('dismissed');

    close();
  });

  it('does not touch another persona’s triggers', async () => {
    const { db, store, close } = await setup();
    await new PersonaStore(db).create({ id: 'bella', name: 'Bella', baseSystemPrompt: '你是 Bella。' });
    await insert(db, { id: 'mine', triggerAt: NOW - 10 * DAY });
    await insert(db, { id: 'theirs', triggerAt: NOW - 10 * DAY, personaId: 'bella' });

    const dismissed = await store.dismissExpired(DEFAULT_PERSONA_ID, TRIGGER_EXPIRE_MS);

    expect(dismissed).toBe(1);
    expect(await statusOf(db, 'mine')).toBe('dismissed');
    expect(await statusOf(db, 'theirs')).toBe('ready');

    close();
  });

  it('moves the queue head to the next trigger after the sweep, with no user action', async () => {
    const { db, store, close } = await setup();
    await insert(db, { id: 'oldest', triggerAt: NOW - 9 * DAY });
    await insert(db, { id: 'today', triggerAt: NOW - 1 * DAY });

    // Before the sweep the stale card would win the queue.
    expect((await store.listDueReady(DEFAULT_PERSONA_ID)).map(t => t.id)).toEqual(['oldest', 'today']);

    await store.dismissExpired(DEFAULT_PERSONA_ID, TRIGGER_EXPIRE_MS);

    expect((await store.listDueReady(DEFAULT_PERSONA_ID)).map(t => t.id)).toEqual(['today']);

    close();
  });
});

describe('listDueReady', () => {
  it('stays a pure read: no UPDATE or INSERT is issued', async () => {
    const { db, store, close } = await setup();
    await insert(db, { id: 'stale', triggerAt: NOW - 10 * DAY });
    await insert(db, { id: 'fresh', triggerAt: NOW - DAY });

    const seen: string[] = [];
    const original = db.execute.bind(db);
    const spy = jest.spyOn(db, 'execute').mockImplementation((sql, params) => {
      seen.push(sql.trim().split(/\s+/)[0].toUpperCase());
      return original(sql, params);
    });

    const due = await store.listDueReady(DEFAULT_PERSONA_ID);

    expect(seen.every(op => op === 'SELECT')).toBe(true);
    expect(seen).toHaveLength(1);
    // The stale row is still `ready` — listing it does not implicitly expire it.
    expect(due.map(t => t.id)).toEqual(['stale', 'fresh']);
    expect(await statusOf(db, 'stale')).toBe('ready');

    spy.mockRestore();
    close();
  });
});
