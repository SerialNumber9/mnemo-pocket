import Database from 'better-sqlite3';
import type { Row, SqlDriver, SqlValue } from '../../db/SqlDriver';

/** better-sqlite3 implementation of SqlDriver for Node unit tests (FTS5 incl. trigram is built in). */
export function createNodeDriver(): SqlDriver & { close(): void } {
  const db = new Database(':memory:');
  let depth = 0;
  const driver: SqlDriver & { close(): void } = {
    async execute(sql: string, params: SqlValue[] = []) {
      const stmt = db.prepare(sql);
      if (stmt.reader) return { rows: stmt.all(...params) as Row[], rowsAffected: 0 };
      const r = stmt.run(...params);
      return { rows: [], rowsAffected: r.changes };
    },
    async transaction(fn) {
      const sp = `sp${depth++}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const out = await fn(driver);
        db.exec(`RELEASE ${sp}`);
        return out;
      } catch (e) {
        db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw e;
      } finally {
        depth--;
      }
    },
    close: () => db.close(),
  };
  return driver;
}
