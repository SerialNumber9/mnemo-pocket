import type { Row, SqlDriver } from '../db/SqlDriver';

export type TriggerStatus = 'pending' | 'ready' | 'sent' | 'dismissed';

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

  async markReady(id: string, message: string, kvPath: string | null = null): Promise<void> {
    await this.db.execute(
      `UPDATE proactive_triggers SET precomputed_message = ?, precomputed_kv_path = ?, status = 'ready' WHERE id = ?`,
      [message, kvPath, id],
    );
  }

  async markStatus(id: string, status: 'sent' | 'dismissed'): Promise<void> {
    await this.db.execute(`UPDATE proactive_triggers SET status = ? WHERE id = ?`, [status, id]);
  }
}
