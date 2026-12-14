import type { Row, SqlDriver } from '../db/SqlDriver';
import { newId } from '../util/id';

export type FactStatus = 'valid' | 'deprecated' | 'uncertain';

export interface FactNode {
  id: string;
  personaId: string;
  entity: string;
  attribute: string;
  value: string;
  causalContext: string | null;
  confidence: number;
  status: FactStatus;
  supersededBy: string | null;
  locked: boolean;
  accessCount: number;
  createdAt: number;
  lastAccessedAt: number;
}

export interface FactInput {
  entity: string;
  attribute: string;
  value: string;
  causal_context?: string | null;
  confidence: number;
}

/** Spec §5.2: minimum confidence for a new fact to supersede an existing valid one. */
export const SUPERSEDE_THRESHOLD = 0.75;

export type UpsertOutcome =
  | { kind: 'inserted'; fact: FactNode }
  | { kind: 'superseded'; fact: FactNode; previous: FactNode }
  | { kind: 'reinforced'; fact: FactNode }
  | { kind: 'uncertain'; fact: FactNode }
  | { kind: 'rejected_locked'; existing: FactNode };

function toFact(r: Row): FactNode {
  return {
    id: r.id as string,
    personaId: r.persona_id as string,
    entity: r.entity as string,
    attribute: r.attribute as string,
    value: r.value as string,
    causalContext: (r.causal_context as string) ?? null,
    confidence: r.confidence as number,
    status: r.status as FactStatus,
    supersededBy: (r.superseded_by as string) ?? null,
    locked: !!r.locked,
    accessCount: r.access_count as number,
    createdAt: r.created_at as number,
    lastAccessedAt: r.last_accessed_at as number,
  };
}

const norm = (s: string) => s.trim().toLowerCase();

export class FactStore {
  constructor(private db: SqlDriver, private now: () => number = Date.now) {}

  /**
   * The shared memory-core driver. Read-only exposure for UI screens that need
   * another store backed by the same DB (e.g. the Memory Inspector's episodic
   * list) without widening AppRuntime.
   */
  get database(): SqlDriver {
    return this.db;
  }

  async getValid(personaId: string, entity: string, attribute: string): Promise<FactNode | null> {
    const { rows } = await this.db.execute(
      `SELECT * FROM fact_nodes WHERE persona_id = ? AND entity = ? AND attribute = ? AND status = 'valid'
       ORDER BY created_at DESC LIMIT 1`,
      [personaId, entity, attribute],
    );
    return rows[0] ? toFact(rows[0]) : null;
  }

  async listValid(personaId: string): Promise<FactNode[]> {
    const { rows } = await this.db.execute(
      `SELECT * FROM fact_nodes WHERE persona_id = ? AND status = 'valid' ORDER BY entity, attribute`,
      [personaId],
    );
    return rows.map(toFact);
  }

  /** User-locked facts (Memory Inspector) — any status, since a lock outlives supersession. */
  async listLocked(personaId: string): Promise<FactNode[]> {
    const { rows } = await this.db.execute(
      `SELECT * FROM fact_nodes WHERE persona_id = ? AND locked = 1 ORDER BY entity, attribute`,
      [personaId],
    );
    return rows.map(toFact);
  }

  /** Low-confidence contradictions awaiting a user decision (Memory Inspector). */
  async listUncertain(personaId: string): Promise<FactNode[]> {
    const { rows } = await this.db.execute(
      `SELECT * FROM fact_nodes WHERE persona_id = ? AND status = 'uncertain' ORDER BY entity, attribute`,
      [personaId],
    );
    return rows.map(toFact);
  }

  /** Releases a user lock so background extraction may supersede the fact again. */
  async unlock(id: string): Promise<void> {
    await this.db.execute('UPDATE fact_nodes SET locked = 0 WHERE id = ?', [id]);
  }

  /**
   * User adopts an 'uncertain' fact: it becomes the valid value and any older
   * valid value for the same (entity, attribute) is deprecated, using the same
   * supersede semantics as `upsert`/`userEdit`.
   *
   * Re-confirming an already-valid fact is a no-op (idempotent). If the current
   * valid value is user-locked it is never overwritten — the call throws and the
   * transaction rolls back, leaving both rows untouched.
   */
  async confirmUncertain(id: string): Promise<FactNode> {
    return this.db.transaction(async tx => {
      const { rows } = await tx.execute('SELECT * FROM fact_nodes WHERE id = ?', [id]);
      if (!rows[0]) throw new Error(`fact not found: ${id}`);
      const fact = toFact(rows[0]);
      if (fact.status === 'valid') return fact;
      if (fact.status !== 'uncertain') throw new Error(`cannot confirm a ${fact.status} fact: ${id}`);

      const { rows: validRows } = await tx.execute(
        `SELECT * FROM fact_nodes WHERE persona_id = ? AND entity = ? AND attribute = ? AND status = 'valid' AND id != ?`,
        [fact.personaId, fact.entity, fact.attribute, id],
      );
      const lockedOld = validRows.map(toFact).find(f => f.locked);
      if (lockedOld) {
        throw new Error(`cannot confirm fact ${id}: current value ${lockedOld.id} is locked`);
      }

      await tx.execute(`UPDATE fact_nodes SET status = 'valid' WHERE id = ?`, [id]);
      await tx.execute(
        `UPDATE fact_nodes SET status = 'deprecated', superseded_by = ?
         WHERE persona_id = ? AND entity = ? AND attribute = ? AND status = 'valid' AND id != ?`,
        [id, fact.personaId, fact.entity, fact.attribute, id],
      );
      const r = await tx.execute('SELECT * FROM fact_nodes WHERE id = ?', [id]);
      return toFact(r.rows[0]);
    });
  }

  /**
   * User rejects an 'uncertain' fact. The row is kept as 'deprecated' with no
   * superseder: deleting it would erase the fact that the model once proposed
   * this value, whereas a deprecated row remains visible in `history()`.
   *
   * Discarding an already-deprecated fact is a no-op (idempotent). A locked
   * uncertain fact is never silently discarded.
   */
  async discardUncertain(id: string): Promise<void> {
    await this.db.transaction(async tx => {
      const { rows } = await tx.execute('SELECT * FROM fact_nodes WHERE id = ?', [id]);
      if (!rows[0]) throw new Error(`fact not found: ${id}`);
      const fact = toFact(rows[0]);
      if (fact.status === 'deprecated') return;
      if (fact.status !== 'uncertain') throw new Error(`cannot discard a ${fact.status} fact: ${id}`);
      if (fact.locked) throw new Error(`cannot discard locked fact: ${id}`);
      await tx.execute(`UPDATE fact_nodes SET status = 'deprecated', superseded_by = NULL WHERE id = ?`, [id]);
    });
  }

  /** Full supersede chain for one (entity, attribute), oldest first — feeds the history timeline UI. */
  async history(personaId: string, entity: string, attribute: string): Promise<FactNode[]> {
    const { rows } = await this.db.execute(
      `SELECT * FROM fact_nodes WHERE persona_id = ? AND entity = ? AND attribute = ? ORDER BY created_at ASC`,
      [personaId, entity, attribute],
    );
    return rows.map(toFact);
  }

  /**
   * Conflict-resolving write (spec §5.2), with proposed extensions:
   *  - same value as current  → reinforce (bump confidence/access) instead of duplicating
   *  - confidence < threshold → store as 'uncertain', keep old fact valid
   *  - user-locked facts are never auto-overwritten by background extraction
   */
  async upsert(personaId: string, input: FactInput, db: SqlDriver = this.db): Promise<UpsertOutcome> {
    return db.transaction(async tx => {
      const t = this.now();
      const { rows } = await tx.execute(
        `SELECT * FROM fact_nodes WHERE persona_id = ? AND entity = ? AND attribute = ? AND status = 'valid'
         ORDER BY created_at DESC LIMIT 1`,
        [personaId, input.entity, input.attribute],
      );
      const old = rows[0] ? toFact(rows[0]) : null;

      const insert = async (status: FactStatus): Promise<FactNode> => {
        const id = newId();
        await tx.execute(
          `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, causal_context, confidence, status,
             created_at, last_accessed_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [id, personaId, input.entity, input.attribute, input.value, input.causal_context ?? null,
            input.confidence, status, t, t],
        );
        const r = await tx.execute('SELECT * FROM fact_nodes WHERE id = ?', [id]);
        return toFact(r.rows[0]);
      };

      if (!old) return { kind: 'inserted', fact: await insert('valid') };

      if (norm(old.value) === norm(input.value)) {
        const conf = Math.max(old.confidence, input.confidence);
        await tx.execute(
          `UPDATE fact_nodes SET confidence = ?, access_count = access_count + 1, last_accessed_at = ? WHERE id = ?`,
          [conf, t, old.id],
        );
        return { kind: 'reinforced', fact: { ...old, confidence: conf, accessCount: old.accessCount + 1, lastAccessedAt: t } };
      }

      if (old.locked) return { kind: 'rejected_locked', existing: old };

      if (input.confidence < SUPERSEDE_THRESHOLD) {
        return { kind: 'uncertain', fact: await insert('uncertain') };
      }

      const fact = await insert('valid');
      await tx.execute(`UPDATE fact_nodes SET status = 'deprecated', superseded_by = ? WHERE id = ?`, [fact.id, old.id]);
      return { kind: 'superseded', fact, previous: { ...old, status: 'deprecated', supersededBy: fact.id } };
    });
  }

  /** Manual user edit from the Memory Inspector — always wins and locks the fact. */
  async userEdit(personaId: string, entity: string, attribute: string, value: string): Promise<FactNode> {
    return this.db.transaction(async tx => {
      const t = this.now();
      const id = newId();
      await tx.execute(
        `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, causal_context, confidence, status, locked,
           created_at, last_accessed_at) VALUES (?,?,?,?,?,'user_edit',1.0,'valid',1,?,?)`,
        [id, personaId, entity, attribute, value, t, t],
      );
      await tx.execute(
        `UPDATE fact_nodes SET status = 'deprecated', superseded_by = ?
         WHERE persona_id = ? AND entity = ? AND attribute = ? AND status IN ('valid','uncertain') AND id != ?`,
        [id, personaId, entity, attribute, id],
      );
      const r = await tx.execute('SELECT * FROM fact_nodes WHERE id = ?', [id]);
      return toFact(r.rows[0]);
    });
  }

  async remove(id: string): Promise<void> {
    await this.db.execute('DELETE FROM fact_nodes WHERE id = ?', [id]);
  }
}
