import type { Row, SqlDriver } from '../db/SqlDriver';

export type TriggerStatus = 'pending' | 'ready' | 'sent' | 'dismissed';

/**
 * How long a `ready` trigger may sit past its `trigger_at` before it is
 * auto-dismissed. Seven days: a weekly event is still worth surfacing, but a
 * trigger from ten days ago must not outrank today's in the queue.
 */
export const TRIGGER_EXPIRE_MS = 7 * 24 * 3600 * 1000;

export interface ProactiveTrigger {
  id: string;
  personaId: string;
  sourceFactId: string | null;
  eventSummary: string;
  triggerAt: number;
  precomputedMessage: string | null;
  precomputedKvPath: string | null;
  status: TriggerStatus;
}

function toTrigger(r: Row): ProactiveTrigger {
  return {
    id: r.id as string,
    personaId: r.persona_id as string,
    sourceFactId: (r.source_fact_id as string) ?? null,
    eventSummary: r.event_summary as string,
    triggerAt: r.trigger_at as number,
    precomputedMessage: (r.precomputed_message as string) ?? null,
    // Reserved (spec §4.1④ precomputed KV snapshot): never written or consumed
    // yet; see docs/proactive-triggers.md.
    precomputedKvPath: (r.precomputed_kv_path as string) ?? null,
    status: r.status as TriggerStatus,
  };
}

export class TriggerStore {
  constructor(private db: SqlDriver, private now: () => number = Date.now) {}

  async listPending(personaId: string): Promise<ProactiveTrigger[]> {
    const { rows } = await this.db.execute(
      `SELECT * FROM proactive_triggers WHERE persona_id = ? AND status = 'pending' ORDER BY trigger_at ASC`,
      [personaId],
    );
    return rows.map(toTrigger);
  }

  async listDueReady(personaId: string): Promise<ProactiveTrigger[]> {
    const { rows } = await this.db.execute(
      `SELECT * FROM proactive_triggers WHERE persona_id = ? AND status = 'ready' AND trigger_at <= ? ORDER BY trigger_at ASC`,
      [personaId, this.now()],
    );
    return rows.map(toTrigger);
  }

  /**
   * Dismisses ready triggers that became due more than `expireMs` ago.
   * Returns how many were dismissed.
   *
   * The bound is strictly `trigger_at < now - expireMs`: a trigger exactly
   * `expireMs` late is NOT expired (the spec reads "more than 7 days").
   * Idempotent — already dismissed/sent rows never match, and a second call
   * over the same data returns 0. Kept out of `listDueReady` so reads stay
   * pure; the screen runs it once per refresh, before the due read.
   */
  async dismissExpired(personaId: string, expireMs: number, now?: number): Promise<number> {
    const cutoff = (now ?? this.now()) - expireMs;
    const { rowsAffected } = await this.db.execute(
      `UPDATE proactive_triggers SET status = 'dismissed' WHERE persona_id = ? AND status = 'ready' AND trigger_at < ?`,
      [personaId, cutoff],
    );
    return rowsAffected;
  }

  async markReady(id: string, message: string, kvPath: string | null = null): Promise<void> {
    // Reserved (spec §4.1④ precomputed KV snapshot): never written or consumed
    // yet — callers still pass the default null; see docs/proactive-triggers.md.
    await this.db.execute(
      `UPDATE proactive_triggers SET precomputed_message = ?, precomputed_kv_path = ?, status = 'ready' WHERE id = ?`,
      [message, kvPath, id],
    );
  }

  async markStatus(id: string, status: 'sent' | 'dismissed'): Promise<void> {
    await this.db.execute(`UPDATE proactive_triggers SET status = ? WHERE id = ?`, [status, id]);
  }
}
