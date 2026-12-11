import type { SqlDriver } from '../db/SqlDriver';
import { newId } from '../util/id';
import { Candidate, Scored, scoreCandidates } from './scoring';

export interface Capsule {
  id: string;
  text: string;
  score: number;
}

/** Embedding provider — implemented by the inference layer (bge-small-zh via llama.rn). */
export type Embedder = (text: string) => Promise<Float32Array>;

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
  constructor(
    private db: SqlDriver,
    private opts: { vec: boolean; embed?: Embedder; now?: () => number } = { vec: false },
  ) {}

  private get now() {
    return this.opts.now ?? Date.now;
  }

  async add(personaId: string, m: EpisodicInput): Promise<string> {
    const id = newId();
    const embedding = this.opts.vec && this.opts.embed ? await this.opts.embed(m.capsule) : null;
    await this.db.transaction(async tx => {
      await tx.execute(
        `INSERT INTO episodic_memories (id, persona_id, capsule_text, raw_snippet, importance, decay_half_life_days, occurred_at)
         VALUES (?,?,?,?,?,?,?)`,
        [id, personaId, m.capsule, m.rawSnippet ?? null, m.importance, m.halfLifeDays, m.occurredAt ?? this.now()],
      );
      await tx.execute('INSERT INTO episodic_fts (id, persona_id, capsule_text) VALUES (?,?,?)', [id, personaId, m.capsule]);
      if (embedding) {
        await tx.execute('INSERT INTO episodic_vec (id, embedding) VALUES (?, ?)', [id, JSON.stringify(Array.from(embedding))]);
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

    if (this.opts.vec && this.opts.embed) {
      const qv = await this.opts.embed(query);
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
