import type { SqlDriver } from './SqlDriver';

/** Embedding dimension of bge-small-zh-v1.5. */
export const EMBEDDING_DIM = 512;

export const PRAGMAS = [
  'PRAGMA journal_mode = WAL',
  'PRAGMA mmap_size = 67108864',
  'PRAGMA foreign_keys = ON',
];

/**
 * Versioned migrations. Append only — never edit a released migration.
 * `vec` statements are skipped when sqlite-vec is unavailable (e.g. Node tests).
 */
export interface Migration {
  version: number;
  statements: string[];
  vecStatements?: string[];
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE personas (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_system_prompt TEXT NOT NULL,
        lora_path TEXT,
        kv_snapshot_path TEXT,
        intimacy INTEGER DEFAULT 10,
        trust INTEGER DEFAULT 10,
        mood_valence REAL DEFAULT 0.0,
        energy_level INTEGER DEFAULT 80,
        unresolved_thought TEXT,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE fact_nodes (
        id TEXT PRIMARY KEY,
        persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
        entity TEXT NOT NULL,
        attribute TEXT NOT NULL,
        value TEXT NOT NULL,
        causal_context TEXT,
        confidence REAL DEFAULT 0.85,
        status TEXT DEFAULT 'valid',
        superseded_by TEXT,
        locked INTEGER DEFAULT 0,
        access_count INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL
      )`,
      'CREATE INDEX idx_fact_lookup ON fact_nodes(persona_id, entity, attribute, status)',
      // [Proposal] Raw dialogue log — spec §5.2 reads "unprocessed dialogue" but defines no table for it.
      `CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        extracted INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX idx_msg_persona ON messages(persona_id, created_at)',
      `CREATE TABLE episodic_memories (
        id TEXT PRIMARY KEY,
        persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
        capsule_text TEXT NOT NULL,
        raw_snippet TEXT,
        importance REAL DEFAULT 0.5,
        decay_half_life_days REAL DEFAULT 30.0,
        access_count INTEGER DEFAULT 0,
        occurred_at INTEGER NOT NULL
      )`,
      // [Proposal] trigram tokenizer: unicode61 does not segment CJK text, making BM25 near-useless for Chinese.
      `CREATE VIRTUAL TABLE episodic_fts USING fts5(
        id UNINDEXED,
        persona_id UNINDEXED,
        capsule_text,
        tokenize='trigram'
      )`,
      `CREATE TABLE proactive_triggers (
        id TEXT PRIMARY KEY,
        persona_id TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
        source_fact_id TEXT,
        event_summary TEXT NOT NULL,
        trigger_at INTEGER NOT NULL,
        precomputed_message TEXT,
        precomputed_kv_path TEXT,
        status TEXT DEFAULT 'pending'
      )`,
      'CREATE INDEX idx_trigger_due ON proactive_triggers(status, trigger_at)',
    ],
    vecStatements: [
      `CREATE VIRTUAL TABLE episodic_vec USING vec0(
        id TEXT PRIMARY KEY,
        embedding float[${EMBEDDING_DIM}]
      )`,
    ],
  },
  {
    // Records which model/dimension produced the vectors currently in
    // episodic_vec. Vectors from a different embedding model live in a
    // different space, so distances against the new model's queries are
    // meaningless; the writer clears the index instead of mixing them.
    version: 2,
    statements: [
      `CREATE TABLE IF NOT EXISTS embedding_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        model TEXT NOT NULL,
        dim INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    // Key/value app settings. The first key is the active persona id, so the
    // "current persona" becomes a persisted fact instead of a constant.
    //
    // Upgrade path: a database with exactly one persona points at it. Picking
    // "the most recently updated" would be wrong — extraction refreshes
    // personas.updated_at on every cycle, so that column says nothing about
    // which persona the user was chatting with. A fresh database has no
    // personas yet (0 rows), so nothing is written here; the resolver writes
    // the row after it ensures the default persona exists. A legacy database
    // with several personas also gets no row and falls back the same way,
    // which matches the old behavior of always using the default persona.
    version: 3,
    statements: [
      `CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `INSERT OR IGNORE INTO app_settings (key, value, updated_at)
       SELECT 'active_persona_id', id, CAST(strftime('%s','now') AS INTEGER) * 1000
       FROM personas
       WHERE (SELECT COUNT(*) FROM personas) = 1`,
    ],
  },
  {
    // Structured persona card JSON (personality, hobbies, custom traits, freeform).
    version: 4,
    statements: ['ALTER TABLE personas ADD COLUMN card_json TEXT'],
  },
];

export async function migrate(db: SqlDriver, opts: { vec: boolean }): Promise<number> {
  for (const p of PRAGMAS) {
    await db.execute(p).catch(() => undefined); // some pragmas unsupported in-memory
  }
  await db.execute('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const { rows } = await db.execute('SELECT MAX(version) AS v FROM schema_version');
  const current = (rows[0]?.v as number | null) ?? 0;
  for (const m of MIGRATIONS.filter(x => x.version > current)) {
    await db.transaction(async tx => {
      for (const s of m.statements) await tx.execute(s);
      if (opts.vec) for (const s of m.vecStatements ?? []) await tx.execute(s);
      await tx.execute('INSERT INTO schema_version (version) VALUES (?)', [m.version]);
    });
  }
  return MIGRATIONS[MIGRATIONS.length - 1].version;
}
