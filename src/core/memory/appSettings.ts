import type { SqlDriver } from '../db/SqlDriver';

/** Key under which the active persona id is persisted. */
export const ACTIVE_PERSONA_KEY = 'active_persona_id';

/**
 * Tiny key/value store over `app_settings` (schema v3).
 *
 * Settings are single rows that must survive process death, not history, so
 * `set` writes with INSERT OR REPLACE instead of read-modify-write: one key
 * always maps to exactly one row, and two writers racing on the same key cannot
 * leave duplicates behind.
 */
export class AppSettingsStore {
  constructor(private db: SqlDriver, private now: () => number = Date.now) {}

  async get(key: string): Promise<string | null> {
    const { rows } = await this.db.execute('SELECT value FROM app_settings WHERE key = ?', [key]);
    return (rows[0]?.value as string) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    await this.db.execute(
      'INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?,?,?)',
      [key, value, this.now()],
    );
  }
}
