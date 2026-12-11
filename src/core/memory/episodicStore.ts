import type { SqlDriver } from '../db/SqlDriver';
import { EMBEDDING_DIM } from '../db/schema';
import { EMBEDDING_MODEL } from '../device/tiers';
import { newId } from '../util/id';
import { Candidate, Scored, scoreCandidates } from './scoring';

export interface Capsule {
  id: string;
  text: string;
  score: number;
}

/**
 * Embedding provider — implemented by the inference layer (bge-small-zh via llama.rn).
 * Returns null when the vector leg is unavailable for this call (embedder not
 * loaded, dimension mismatch, or a transient engine error); the store then
 * degrades to FTS only.
 */
export type Embedder = (text: string) => Promise<Float32Array | null>;

export interface EmbeddingSourceResult {
  /** 'no_vec_table': sqlite-vec is unavailable (Node tests); nothing recorded. */
  action: 'recorded' | 'unchanged' | 'reset' | 'no_vec_table';
}

/**
 * Records which model/dimension produced the vectors in `episodic_vec`.
 *
 * Vectors from a different embedding model live in a different space, so a
 * cosine/L2 comparison across models is meaningless. When the stored source
 * differs from the active one, the derived vectors are cleared instead of being
 * mixed — they are rebuilt lazily as new memories are added, and recall keeps
 * working through FTS in the meantime.
 */
export async function ensureEmbeddingSource(
  db: SqlDriver,
  model: string,
  dim: number,
  now: () => number = Date.now,
): Promise<EmbeddingSourceResult> {
  const tables = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'episodic_vec'",
  );
  if (tables.rows.length === 0) return { action: 'no_vec_table' };

  const existing = await db.execute('SELECT model, dim FROM embedding_meta WHERE id = 1');
  const row = existing.rows[0];
  if (row && row.model === model && row.dim === dim) return { action: 'unchanged' };

  if (row) {
    await db.execute('DELETE FROM episodic_vec');
    await db.execute('UPDATE embedding_meta SET model = ?, dim = ?, updated_at = ? WHERE id = 1', [
      model,
      dim,
      now(),
    ]);
    return { action: 'reset' };
  }

  await db.execute('INSERT INTO embedding_meta (id, model, dim, updated_at) VALUES (1, ?, ?, ?)', [
    model,
    dim,
    now(),
  ]);
  return { action: 'recorded' };
}

export interface EpisodicInput {
  capsule: string;
  rawSnippet?: string;
  importance: number;
  halfLifeDays: number;
  occurredAt?: number;
}

/** Read model for the Memory Inspector's episodic list. */
export interface EpisodicMemory {
  id: string;
  capsule: string;
  rawSnippet: string | null;
  importance: number;
  halfLifeDays: number;
  accessCount: number;
  occurredAt: number;
}

const DEFAULT_LIST_LIMIT = 100;

export class EpisodicStore {
  private vecUsable: boolean;
  private sourceChecked = false;

  constructor(
    private db: SqlDriver,
    private opts: {
      vec: boolean;
      embed?: Embedder;
      now?: () => number;
      /** Embedding model id recorded as the source of the vec index. */
      embeddingModel?: string;
      /** Dimension the vec table was created with. */
      embeddingDim?: number;
      log?: (message: string, error?: unknown) => void;
    } = { vec: false },
  ) {
    this.vecUsable = opts.vec && !!opts.embed;
  }

  private get now() {
    return this.opts.now ?? Date.now;
  }

  private get log() {
    return this.opts.log ?? ((m: string, e?: unknown) => console.warn(m, e));
  }

  private get vectorEnabled(): boolean {
    return this.vecUsable && !!this.opts.embed;
  }

  /**
   * Verifies the vec index is usable and records its embedding source. Safe to
   * call once after construction; `add`/`recall` also check lazily so a missed
   * call cannot silently write into a missing or mismatched vec table.
   */
  async initVectorIndex(): Promise<boolean> {
    if (!this.opts.vec) return false;
    try {
      const res = await ensureEmbeddingSource(
        this.db,
        this.opts.embeddingModel ?? EMBEDDING_MODEL.id,
        this.opts.embeddingDim ?? EMBEDDING_DIM,
        this.now,
      );
      this.sourceChecked = true;
      if (res.action === 'no_vec_table') {
        // sqlite-vec is unavailable (Node tests / unsupported build): behave
        // exactly like vec: false rather than writing into a missing table.
        this.vecUsable = false;
        return false;
      }
      this.vecUsable = !!this.opts.embed;
      return this.vecUsable;
    } catch (e) {
      this.log('EpisodicStore: vector index unavailable; using FTS only', e);
      this.vecUsable = false;
      this.sourceChecked = true;
      return false;
    }
  }

  async add(personaId: string, m: EpisodicInput): Promise<string> {
    if (this.opts.vec && !this.sourceChecked) await this.initVectorIndex();
    const id = newId();
    const embedding = this.vectorEnabled && this.opts.embed ? await this.opts.embed(m.capsule) : null;
    await this.db.transaction(async tx => {
      await tx.execute(
        `INSERT INTO episodic_memories (id, persona_id, capsule_text, raw_snippet, importance, decay_half_life_days, occurred_at)
         VALUES (?,?,?,?,?,?,?)`,
        [id, personaId, m.capsule, m.rawSnippet ?? null, m.importance, m.halfLifeDays, m.occurredAt ?? this.now()],
      );
      await tx.execute('INSERT INTO episodic_fts (id, persona_id, capsule_text) VALUES (?,?,?)', [id, personaId, m.capsule]);
      if (embedding && embedding.length > 0) {
        // A bad vector (missing vec table, dimension drift) must never lose the
        // memory itself: keep the row, skip the vector, report once.
        try {
          await tx.execute('INSERT INTO episodic_vec (id, embedding) VALUES (?, ?)', [
            id,
            JSON.stringify(Array.from(embedding)),
          ]);
        } catch (e) {
          this.vecUsable = false;
          this.log('EpisodicStore: vector insert failed; degrading to FTS only', e);
        }
      }
    });
    return id;
  }

  /** Spec §7: "mark as important" pins the half-life to 365 days. */
  async pin(id: string): Promise<void> {
    await this.db.execute('UPDATE episodic_memories SET decay_half_life_days = 365 WHERE id = ?', [id]);
  }

  /** Newest first — feeds the Memory Inspector's episodic list. */
  async list(personaId: string, limit = DEFAULT_LIST_LIMIT): Promise<EpisodicMemory[]> {
    const { rows } = await this.db.execute(
      `SELECT id, capsule_text, raw_snippet, importance, decay_half_life_days, access_count, occurred_at
       FROM episodic_memories WHERE persona_id = ? ORDER BY occurred_at DESC LIMIT ?`,
      [personaId, limit],
    );
    return rows.map(r => ({
      id: r.id as string,
      capsule: r.capsule_text as string,
      rawSnippet: (r.raw_snippet as string) ?? null,
      importance: r.importance as number,
      halfLifeDays: r.decay_half_life_days as number,
      accessCount: r.access_count as number,
      occurredAt: r.occurred_at as number,
    }));
  }

  /**
   * Deletes one capsule and its index rows. The schema defines no trigger to
   * keep FTS in sync (adds write it explicitly), so remove does too. The vec
   * table only exists when sqlite-vec is available; tolerate its absence.
   */
  async remove(id: string): Promise<void> {
    await this.db.transaction(async tx => {
      await tx.execute('DELETE FROM episodic_memories WHERE id = ?', [id]);
      await tx.execute('DELETE FROM episodic_fts WHERE id = ?', [id]);
      try {
        await tx.execute('DELETE FROM episodic_vec WHERE id = ?', [id]);
      } catch {
        // vec table not created (Node tests / builds without sqlite-vec)
      }
    });
  }

  /** Hybrid FTS5 + vec retrieval, Top-10 each, fused via spec §5.1 scoring → Top-K. */
  async recall(personaId: string, query: string, topK = 3): Promise<Capsule[]> {
    const map = new Map<string, Candidate & { text: string }>();
    const q = toFtsQuery(query);

    if (q) {
      const fts = await this.db.execute(
        `SELECT e.id, e.capsule_text, e.occurred_at, e.decay_half_life_days, e.access_count, bm25(episodic_fts) AS bm
         FROM episodic_fts f JOIN episodic_memories e ON e.id = f.id
         WHERE episodic_fts MATCH ? AND f.persona_id = ? ORDER BY bm LIMIT 10`,
        [q, personaId],
      );
      for (const r of fts.rows) {
        map.set(r.id as string, {
          id: r.id as string,
          text: r.capsule_text as string,
          bm25: r.bm as number,
          occurredAt: r.occurred_at as number,
          halfLifeDays: r.decay_half_life_days as number,
          accessCount: r.access_count as number,
        });
      }
    }

    if (this.opts.vec && !this.sourceChecked) await this.initVectorIndex();

    if (this.vectorEnabled && this.opts.embed) {
      try {
        const qv = await this.opts.embed(query);
        if (qv && qv.length > 0) {
          // vec0 KNN cannot pre-filter by persona; over-fetch and filter in the join.
          const vec = await this.db.execute(
            `SELECT e.id, e.capsule_text, e.occurred_at, e.decay_half_life_days, e.access_count, v.distance
             FROM (SELECT id, distance FROM episodic_vec WHERE embedding MATCH ? AND k = 30) v
             JOIN episodic_memories e ON e.id = v.id WHERE e.persona_id = ? ORDER BY v.distance LIMIT 10`,
            [JSON.stringify(Array.from(qv)), personaId],
          );
          for (const r of vec.rows) {
            const id = r.id as string;
            // L2 distance on unit vectors → cosine: 1 − d²/2
            const cos = 1 - Math.pow(r.distance as number, 2) / 2;
            const prev = map.get(id);
            map.set(id, {
              ...(prev ?? {
                id,
                text: r.capsule_text as string,
                occurredAt: r.occurred_at as number,
                halfLifeDays: r.decay_half_life_days as number,
                accessCount: r.access_count as number,
              }),
              vecSim: cos,
            });
          }
        }
      } catch (e) {
        // The vector leg failing (embed or KNN) must never take down recall:
        // keep the FTS results and stop attempting vectors.
        this.vecUsable = false;
        this.log('EpisodicStore: vector recall failed; using FTS only', e);
      }
    }

    const top = scoreCandidates([...map.values()], this.now(), topK) as (Scored & { text: string })[];
    if (top.length) {
      const ids = top.map(t => t.id);
      await this.db.execute(
        `UPDATE episodic_memories SET access_count = access_count + 1 WHERE id IN (${ids.map(() => '?').join(',')})`,
        ids,
      );
    }
    return top.map(t => ({ id: t.id, text: t.text, score: t.score }));
  }
}

/**
 * Builds a safe FTS5 query. With the trigram tokenizer every term needs ≥3 chars;
 * shorter CJK runs are dropped (vector search covers them).
 */
export function toFtsQuery(input: string, maxTerms = 24): string {
  const grams = new Set<string>();
  for (const t of input.split(/[\s\p{P}\p{S}]+/u)) {
    const ch = [...t];
    if (ch.length < 3) continue;
    // Sliding trigram windows so a natural-language sentence matches any shared 3-char substring.
    for (let i = 0; i + 3 <= ch.length; i++) grams.add(ch.slice(i, i + 3).join(''));
  }
  return [...grams]
    .slice(0, maxTerms)
    .map(g => `"${g.replace(/"/g, '""')}"`)
    .join(' OR ');
}
