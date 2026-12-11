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

// The single on-device memory connection, cached so non-context callers (the
// Memory Inspector's backup actions) can reach it without threading a new
// store through AppContext. `openMemoryCore` is idempotent for this reason:
// AppProvider still owns the first open.
let memoryDriver: SqlDriver | null = null;
let opening: Promise<SqlDriver> | null = null;

export async function openMemoryCore(): Promise<SqlDriver> {
  if (memoryDriver) return memoryDriver;
  if (opening) return opening;
  opening = (async () => {
    const db = open({ name: 'memory_core.db' });
    const driver = createOpSqliteDriver(db);
    await migrate(driver, { vec: true });
    memoryDriver = driver;
    return driver;
  })();
  try {
    return await opening;
  } finally {
    opening = null;
  }
}

/**
 * Returns the already-open memory driver, or null before startup has opened it.
 * Never opens a connection on its own, so a screenshot test / early render
 * cannot race AppProvider's migration. Callers must handle null.
 */
export function getMemoryDb(): SqlDriver | null {
  return memoryDriver;
}
