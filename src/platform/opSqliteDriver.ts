import { open, type DB } from '@op-engineering/op-sqlite';
import type { Row, SqlDriver, SqlValue } from '../core/db/SqlDriver';
import { migrate } from '../core/db/schema';

/**
 * op-sqlite implementation of SqlDriver.
 * FTS5 + sqlite-vec are enabled via the "op-sqlite" block in package.json.
 */
function wrap(exec: (sql: string, params?: SqlValue[]) => Promise<{ rows?: unknown[]; rowsAffected?: number }>): Pick<SqlDriver, 'execute'> {
  return {
    async execute(sql, params = []) {
      const r = await exec(sql, params);
      return { rows: (r.rows ?? []) as Row[], rowsAffected: r.rowsAffected ?? 0 };
    },
  };
}

export function createOpSqliteDriver(db: DB): SqlDriver {
  const base = wrap((s, p) => db.execute(s, p));
  return {
    ...base,
    async transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T> {
      let out!: T;
      await db.transaction(async tx => {
        const inner: SqlDriver = {
          ...wrap((s, p) => tx.execute(s, p)),
          transaction: f => f(inner), // flatten nested transactions
        };
        out = await fn(inner);
      });
      return out;
    },
  };
}

export async function openMemoryCore(): Promise<SqlDriver> {
  const db = open({ name: 'memory_core.db' });
  const driver = createOpSqliteDriver(db);
  await migrate(driver, { vec: true });
  return driver;
}
