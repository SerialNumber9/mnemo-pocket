import type { SqlDriver } from '../db/SqlDriver';
import { FactStore, UpsertOutcome } from '../memory/factStore';
import { EpisodicStore } from '../memory/episodicStore';
import { newId } from '../util/id';
import type { ExtractionResult } from './schema';

const HOUR = 3_600_000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Pass the caller's transaction through to both stores. On op-sqlite only
 * the inner driver flattens nested transactions into the current one.
 */
export async function applyExtraction(
  db: SqlDriver,
  deps: { facts: FactStore; episodic: EpisodicStore; now?: () => number },
  personaId: string,
  r: ExtractionResult,
): Promise<{ facts: UpsertOutcome[]; episodicId: string | null; triggerId: string | null }> {
  const now = deps.now?.() ?? Date.now();
  const md = r.mood_delta;

  await db.execute(
    `UPDATE personas SET
       intimacy = MIN(100, MAX(0, intimacy + ?)),
       trust = MIN(100, MAX(0, trust + ?)),
       mood_valence = MIN(1.0, MAX(-1.0, mood_valence + ?)),
       unresolved_thought = COALESCE(?, unresolved_thought),
       updated_at = ?
     WHERE id = ?`,
    [md.intimacy, md.trust, md.valence, md.unresolved_thought, now, personaId],
  );

  const facts: UpsertOutcome[] = [];
  for (const f of r.facts) facts.push(await deps.facts.upsert(personaId, f, db));

  const episodicId = r.episodic_capsule
    ? await deps.episodic.add(personaId, {
        capsule: r.episodic_capsule,
        importance: r.importance,
        halfLifeDays: clamp(r.half_life_days, 1, 365),
        occurredAt: now,
      }, db)
    : null;

  let triggerId: string | null = null;
  if (r.open_loop.has_future_event && r.open_loop.event_summary) {
    triggerId = newId();
    await db.execute(
      `INSERT INTO proactive_triggers (id, persona_id, event_summary, trigger_at, status) VALUES (?,?,?,?, 'pending')`,
      [triggerId, personaId, r.open_loop.event_summary, now + (r.open_loop.suggested_trigger_offset_hours ?? 24) * HOUR],
    );
  }
  return { facts, episodicId, triggerId };
}
