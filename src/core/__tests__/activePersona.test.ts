/**
 * Active persona: schema v3 (app_settings), AppSettingsStore, and the single
 * resolver that decides "which persona is current".
 *
 * The resolver must never invent an id of its own: the default persona's id is
 * owned by PersonaStore.ensureDefault(), so a record pointing at a deleted
 * persona falls back through that call rather than naming a constant here.
 */
import { migrate, MIGRATIONS } from '../db/schema';
import { ACTIVE_PERSONA_KEY, AppSettingsStore } from '../memory/appSettings';
import { resolveActivePersona } from '../memory/activePersona';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
import { createNodeDriver } from './helpers/nodeDriver';
import type { SqlDriver } from '../db/SqlDriver';

/** Builds a schema-v2 database the way the previous release left it. */
async function migrateToV2(db: SqlDriver): Promise<void> {
  await db.execute('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  for (const legacy of MIGRATIONS.filter(entry => entry.version <= 2)) {
    for (const s of legacy.statements) await db.execute(s);
    await db.execute('INSERT INTO schema_version (version) VALUES (?)', [legacy.version]);
  }
}

async function migrateThen(seed?: (db: SqlDriver) => Promise<void>) {
  const db = createNodeDriver();
  if (seed) await seed(db);
  await migrate(db, { vec: false });
  return db;
}

async function settingRows(db: SqlDriver) {
  const { rows } = await db.execute('SELECT key, value FROM app_settings ORDER BY key');
  return rows;
}

async function insertPersona(db: SqlDriver, id: string, name: string, updatedAt = 1) {
  await db.execute(
    `INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES (?,?,?,?)`,
    [id, name, 'prompt', updatedAt],
  );
}

describe('migration 3: app_settings', () => {
  it('exists and is empty on a fresh database (no persona to point at)', async () => {
    const db = await migrateThen();
    expect(await settingRows(db)).toEqual([]);

    // The table itself must exist even though it has no rows.
    await db.execute('INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?)', ['k', 'v', 1]);
    expect(await settingRows(db)).toEqual([{ key: 'k', value: 'v' }]);
    db.close();
  });

  it('points at the only persona when a v2 database already had exactly one', async () => {
    const db = await migrateThen(async d => {
      await migrateToV2(d);
      await insertPersona(d, 'solo', 'Solo');
    });
    expect(await settingRows(db)).toEqual([{ key: ACTIVE_PERSONA_KEY, value: 'solo' }]);
    db.close();
  });

  it('writes nothing when a legacy database had several personas', async () => {
    const db = await migrateThen(async d => {
      await migrateToV2(d);
      await insertPersona(d, 'p1', 'One', 10);
      await insertPersona(d, 'p2', 'Two', 99);
    });
    // updated_at says nothing about the active persona (extraction refreshes
    // it), so the migration deliberately does not pick one.
    expect(await settingRows(db)).toEqual([]);
    db.close();
  });

  it('is idempotent across repeated migrate calls', async () => {
    const db = await migrateThen(async d => {
      await migrateToV2(d);
      await insertPersona(d, 'solo', 'Solo');
    });
    const before = await settingRows(db);

    await migrate(db, { vec: false });
    await migrate(db, { vec: false });

    const versions = await db.execute('SELECT version FROM schema_version ORDER BY version');
    expect(versions.rows.map(r => r.version)).toEqual([1, 2, 3, 4]);
    expect(await settingRows(db)).toEqual(before);
    db.close();
  });
});

describe('AppSettingsStore', () => {
  it('set twice on the same key keeps exactly one row with the latest value', async () => {
    const db = await migrateThen();
    let t = 1_000;
    const settings = new AppSettingsStore(db, () => t);

    await settings.set(ACTIVE_PERSONA_KEY, 'p1');
    t = 2_000;
    await settings.set(ACTIVE_PERSONA_KEY, 'p2');

    expect(await settingRows(db)).toEqual([{ key: ACTIVE_PERSONA_KEY, value: 'p2' }]);
    expect(await settings.get(ACTIVE_PERSONA_KEY)).toBe('p2');
    db.close();
  });

  it('get returns null for a missing key', async () => {
    const db = await migrateThen();
    const settings = new AppSettingsStore(db);
    expect(await settings.get('nope')).toBeNull();
    db.close();
  });
});

describe('resolveActivePersona', () => {
  it('returns the recorded persona without writing', async () => {
    const db = await migrateThen();
    const personas = new PersonaStore(db);
    const created = await personas.create({ id: 'p1', name: 'One', baseSystemPrompt: 'x' });
    const settings = new AppSettingsStore(db);
    await settings.set(ACTIVE_PERSONA_KEY, created.id);

    // Count writes to the settings table; resolving a valid record must be a
    // pure read.
    let writes = 0;
    const spy: SqlDriver = {
      execute: (sql, params) => {
        if (/INSERT\s+OR\s+REPLACE\s+INTO\s+app_settings/i.test(sql)) writes++;
        return db.execute(sql, params);
      },
      transaction: fn => db.transaction(fn),
    };

    const active = await resolveActivePersona({
      personas,
      settings: new AppSettingsStore(spy),
    });
    expect(active.id).toBe('p1');
    expect(writes).toBe(0);
    db.close();
  });

  it('falls back to the default persona and rewrites a record pointing at a deleted persona', async () => {
    const db = await migrateThen();
    const personas = new PersonaStore(db);
    const settings = new AppSettingsStore(db);
    await settings.set(ACTIVE_PERSONA_KEY, 'gone');

    const active = await resolveActivePersona({ personas, settings });
    expect(active.id).toBe(DEFAULT_PERSONA_ID);
    expect(await settings.get(ACTIVE_PERSONA_KEY)).toBe(DEFAULT_PERSONA_ID);
    // The fallback actually created the default persona.
    expect((await personas.get(DEFAULT_PERSONA_ID))?.id).toBe(DEFAULT_PERSONA_ID);
    db.close();
  });

  it('falls back to the default persona and writes when no record exists', async () => {
    const db = await migrateThen();
    const personas = new PersonaStore(db);
    const settings = new AppSettingsStore(db);

    const active = await resolveActivePersona({ personas, settings });
    expect(active.id).toBe(DEFAULT_PERSONA_ID);
    expect(await settings.get(ACTIVE_PERSONA_KEY)).toBe(DEFAULT_PERSONA_ID);
    db.close();
  });

  it('does not switch to a second persona just because it exists', async () => {
    const db = await migrateThen();
    const personas = new PersonaStore(db);
    const settings = new AppSettingsStore(db);
    await personas.ensureDefault();
    await personas.create({ id: 'second', name: 'Two', baseSystemPrompt: 'y' });
    await settings.set(ACTIVE_PERSONA_KEY, DEFAULT_PERSONA_ID);

    const active = await resolveActivePersona({ personas, settings });
    expect(active.id).toBe(DEFAULT_PERSONA_ID);
    db.close();
  });
});
