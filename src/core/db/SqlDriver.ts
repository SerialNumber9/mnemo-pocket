/**
 * Minimal SQL driver abstraction.
 *
 * The memory kernel only depends on this interface, so the same logic runs on
 * device (op-sqlite, see src/platform/opSqliteDriver.ts) and in Node unit
 * tests (better-sqlite3, see src/core/__tests__/helpers/nodeDriver.ts).
 */
export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

export interface SqlDriver {
  execute(sql: string, params?: SqlValue[]): Promise<{ rows: Row[]; rowsAffected: number }>;
  /** Runs `fn` inside a single transaction; rolls back on throw. */
  transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T>;
}
