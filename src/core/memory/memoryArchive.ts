import type { SqlDriver } from '../db/SqlDriver';
import { newId } from '../util/id';

/**
 * Versioned, portable snapshot of a persona's memory (backup / device transfer).
 *
 * Design notes:
 *  - Import keeps persona ids and assigns fresh local ids to new child rows.
 *    Archived fact ids let us restore references to new or existing facts.
 *    Deterministic keys still decide which rows to skip.
 *  - Conflict policy: "later import never overwrites local edits" — when a row
 *    with the same deterministic key already exists locally it is skipped. A
 *    backup restored after the user edited a fact must not clobber that edit.
 *  - Import validates the whole archive first, then writes everything in one
 *    transaction; a single bad row rolls the entire import back.
 */

export const MEMORY_ARCHIVE_VERSION = 1;
export const MEMORY_ARCHIVE_APP = 'mnemo-pocket';

export type FactStatusValue = 'valid' | 'deprecated' | 'uncertain';
export type TriggerStatusValue = 'pending' | 'ready' | 'sent' | 'dismissed';

export interface ArchivedPersona {
  /** Original persona id; used to route the persona-level rows of the archive. */
  id: string;
  name: string;
  baseSystemPrompt: string;
  intimacy: number;
  trust: number;
  moodValence: number;
  energyLevel: number;
  unresolvedThought: string | null;
  updatedAt: number;
}

export interface ArchivedFact {
  /** Always exported. Earlier version 1 archives omitted fact ids. */
  id?: string;
  personaId: string;
  entity: string;
  attribute: string;
  value: string;
  causalContext: string | null;
  confidence: number;
  status: FactStatusValue;
  supersededBy: string | null;
  locked: boolean;
  accessCount: number;
  createdAt: number;
  lastAccessedAt: number;
}

export interface ArchivedEpisodic {
  personaId: string;
  capsuleText: string;
  rawSnippet: string | null;
  importance: number;
  decayHalfLifeDays: number;
  accessCount: number;
  occurredAt: number;
}

export interface ArchivedTrigger {
  personaId: string;
  sourceFactId: string | null;
  eventSummary: string;
  triggerAt: number;
  precomputedMessage: string | null;
  precomputedKvPath: string | null;
  status: TriggerStatusValue;
}

export interface MemoryArchive {
  version: typeof MEMORY_ARCHIVE_VERSION;
  exportedAt: number;
  app: typeof MEMORY_ARCHIVE_APP;
  /** Persona the archive was taken from (the export entry point's persona). */
  personaId: string;
  data: {
    personas: ArchivedPersona[];
    facts: ArchivedFact[];
    episodic: ArchivedEpisodic[];
    triggers: ArchivedTrigger[];
  };
}

export interface ImportSummary {
  /** Archived personas that did not exist locally (created). */
  personasAdded: number;
  /** Archived personas already present locally (left untouched). */
  personasSkipped: number;
  factsAdded: number;
  factsSkipped: number;
  /** New facts whose non-null supersededBy could not be resolved and was left NULL. */
  supersededLinksDropped: number;
  episodicAdded: number;
  episodicSkipped: number;
  triggersAdded: number;
  triggersSkipped: number;
  /** New triggers whose non-null sourceFactId could not be resolved and was left NULL. */
  triggerSourceLinksDropped: number;
}

/** Raised for any invalid archive; carries a user-readable Chinese message. */
export class MemoryArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryArchiveError';
  }
}

const FACT_STATUSES: FactStatusValue[] = ['valid', 'deprecated', 'uncertain'];
const TRIGGER_STATUSES: TriggerStatusValue[] = ['pending', 'ready', 'sent', 'dismissed'];

// ---------------------------------------------------------------------------
// Deterministic keys. Two rows are "the same memory" when their key matches,
// regardless of the random ids they happened to get in either database.
// ---------------------------------------------------------------------------

function factKey(f: Pick<ArchivedFact, 'personaId' | 'entity' | 'attribute' | 'createdAt'>): string {
  return [f.personaId, f.entity, f.attribute, f.createdAt].join('|');
}

function episodicKey(e: Pick<ArchivedEpisodic, 'personaId' | 'capsuleText' | 'occurredAt'>): string {
  return [e.personaId, e.capsuleText, e.occurredAt].join('|');
}

function triggerKey(t: Pick<ArchivedTrigger, 'personaId' | 'eventSummary' | 'triggerAt'>): string {
  return [t.personaId, t.eventSummary, t.triggerAt].join('|');
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Reads every memory row for `personaId` into a versioned archive object. */
export async function exportMemory(db: SqlDriver, personaId: string, now: number = Date.now()): Promise<MemoryArchive> {
  const personasRes = await db.execute(
    `SELECT id, name, base_system_prompt, intimacy, trust, mood_valence, energy_level,
            unresolved_thought, updated_at FROM personas WHERE id = ?`,
    [personaId],
  );
  const factsRes = await db.execute(
    `SELECT id, persona_id, entity, attribute, value, causal_context, confidence, status,
            superseded_by, locked, access_count, created_at, last_accessed_at
     FROM fact_nodes WHERE persona_id = ? ORDER BY created_at ASC`,
    [personaId],
  );
  const episodicRes = await db.execute(
    `SELECT persona_id, capsule_text, raw_snippet, importance, decay_half_life_days,
            access_count, occurred_at
     FROM episodic_memories WHERE persona_id = ? ORDER BY occurred_at ASC`,
    [personaId],
  );
  const triggersRes = await db.execute(
    `SELECT persona_id, source_fact_id, event_summary, trigger_at, precomputed_message,
            precomputed_kv_path, status
     FROM proactive_triggers WHERE persona_id = ? ORDER BY trigger_at ASC`,
    [personaId],
  );

  const personas: ArchivedPersona[] = personasRes.rows.map(r => ({
    id: r.id as string,
    name: r.name as string,
    baseSystemPrompt: r.base_system_prompt as string,
    intimacy: num(r.intimacy, 10),
    trust: num(r.trust, 10),
    moodValence: num(r.mood_valence, 0),
    energyLevel: num(r.energy_level, 80),
    unresolvedThought: str(r.unresolved_thought),
    updatedAt: num(r.updated_at, 0),
  }));

  const facts: ArchivedFact[] = factsRes.rows.map(r => ({
    id: r.id as string,
    personaId: r.persona_id as string,
    entity: r.entity as string,
    attribute: r.attribute as string,
    value: r.value as string,
    causalContext: str(r.causal_context),
    confidence: num(r.confidence, 0.85),
    status: (r.status as FactStatusValue) ?? 'valid',
    supersededBy: str(r.superseded_by),
    locked: !!r.locked,
    accessCount: num(r.access_count, 1),
    createdAt: num(r.created_at, 0),
    lastAccessedAt: num(r.last_accessed_at, 0),
  }));

  const episodic: ArchivedEpisodic[] = episodicRes.rows.map(r => ({
    personaId: r.persona_id as string,
    capsuleText: r.capsule_text as string,
    rawSnippet: str(r.raw_snippet),
    importance: num(r.importance, 0.5),
    decayHalfLifeDays: num(r.decay_half_life_days, 30),
    accessCount: num(r.access_count, 0),
    occurredAt: num(r.occurred_at, 0),
  }));

  const triggers: ArchivedTrigger[] = triggersRes.rows.map(r => ({
    personaId: r.persona_id as string,
    sourceFactId: str(r.source_fact_id),
    eventSummary: r.event_summary as string,
    triggerAt: num(r.trigger_at, 0),
    precomputedMessage: str(r.precomputed_message),
    precomputedKvPath: str(r.precomputed_kv_path),
    status: (r.status as TriggerStatusValue) ?? 'pending',
  }));

  return {
    version: MEMORY_ARCHIVE_VERSION,
    exportedAt: now,
    app: MEMORY_ARCHIVE_APP,
    personaId,
    data: { personas, facts, episodic, triggers },
  };
}

// ---------------------------------------------------------------------------
// Validation. Runs fully before any write; throws MemoryArchiveError.
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requireString(v: unknown, path: string): string {
  if (typeof v !== 'string' || v.length === 0) {
    throw new MemoryArchiveError(`${path} 必须是非空字符串`);
  }
  return v;
}

function requireNumber(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new MemoryArchiveError(`${path} 必须是有限数字`);
  }
  return v;
}

function optionalString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function requireArray(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) throw new MemoryArchiveError(`${path} 必须是数组`);
  return v;
}

/** Validates a parsed archive and returns it typed; throws on any structural problem. */
export function validateArchive(input: unknown): MemoryArchive {
  if (!isRecord(input)) throw new MemoryArchiveError('导入文件不是有效的记忆归档对象');
  if (input.app !== MEMORY_ARCHIVE_APP) {
    throw new MemoryArchiveError(`不是 Mnemo Pocket 的记忆归档（app=${String(input.app)}）`);
  }
  if (input.version !== MEMORY_ARCHIVE_VERSION) {
    throw new MemoryArchiveError(
      `归档版本不兼容：需要 ${MEMORY_ARCHIVE_VERSION}，实际 ${String(input.version)}`,
    );
  }
  requireNumber(input.exportedAt, 'exportedAt');
  const personaId = requireString(input.personaId, 'personaId');
  if (!isRecord(input.data)) throw new MemoryArchiveError('data 字段缺失或不是对象');
  const data = input.data;

  const personasRaw = requireArray(data.personas, 'data.personas');
  const factsRaw = requireArray(data.facts, 'data.facts');
  const episodicRaw = requireArray(data.episodic, 'data.episodic');
  const triggersRaw = requireArray(data.triggers, 'data.triggers');

  const personas: ArchivedPersona[] = personasRaw.map((p, i) => {
    const at = `data.personas[${i}]`;
    if (!isRecord(p)) throw new MemoryArchiveError(`${at} 不是对象`);
    return {
      id: requireString(p.id, `${at}.id`),
      name: requireString(p.name, `${at}.name`),
      baseSystemPrompt: requireString(p.baseSystemPrompt, `${at}.baseSystemPrompt`),
      intimacy: requireNumber(p.intimacy, `${at}.intimacy`),
      trust: requireNumber(p.trust, `${at}.trust`),
      moodValence: requireNumber(p.moodValence, `${at}.moodValence`),
      energyLevel: requireNumber(p.energyLevel, `${at}.energyLevel`),
      unresolvedThought: optionalString(p.unresolvedThought),
      updatedAt: requireNumber(p.updatedAt, `${at}.updatedAt`),
    };
  });

  // Every child row must belong to a persona included in the archive, or the
  // foreign key would fail mid-transaction (we still keep the explicit check
  // so the error message is readable).
  const knownPersonas = new Set(personas.map(p => p.id));

  const facts: ArchivedFact[] = factsRaw.map((f, i) => {
    const at = `data.facts[${i}]`;
    if (!isRecord(f)) throw new MemoryArchiveError(`${at} 不是对象`);
    const pid = requireString(f.personaId, `${at}.personaId`);
    if (!knownPersonas.has(pid)) throw new MemoryArchiveError(`${at}.personaId 指向归档中不存在的 persona`);
    const status = f.status;
    if (typeof status !== 'string' || !FACT_STATUSES.includes(status as FactStatusValue)) {
      throw new MemoryArchiveError(`${at}.status 非法：${String(status)}`);
    }
    return {
      id: f.id === undefined ? undefined : requireString(f.id, `${at}.id`),
      personaId: pid,
      entity: requireString(f.entity, `${at}.entity`),
      attribute: requireString(f.attribute, `${at}.attribute`),
      value: requireString(f.value, `${at}.value`),
      causalContext: optionalString(f.causalContext),
      confidence: requireNumber(f.confidence, `${at}.confidence`),
      status: status as FactStatusValue,
      supersededBy: optionalString(f.supersededBy),
      locked: f.locked === true,
      accessCount: requireNumber(f.accessCount, `${at}.accessCount`),
      createdAt: requireNumber(f.createdAt, `${at}.createdAt`),
      lastAccessedAt: requireNumber(f.lastAccessedAt, `${at}.lastAccessedAt`),
    };
  });

  const episodic: ArchivedEpisodic[] = episodicRaw.map((e, i) => {
    const at = `data.episodic[${i}]`;
    if (!isRecord(e)) throw new MemoryArchiveError(`${at} 不是对象`);
    const pid = requireString(e.personaId, `${at}.personaId`);
    if (!knownPersonas.has(pid)) throw new MemoryArchiveError(`${at}.personaId 指向归档中不存在的 persona`);
    return {
      personaId: pid,
      capsuleText: requireString(e.capsuleText, `${at}.capsuleText`),
      rawSnippet: optionalString(e.rawSnippet),
      importance: requireNumber(e.importance, `${at}.importance`),
      decayHalfLifeDays: requireNumber(e.decayHalfLifeDays, `${at}.decayHalfLifeDays`),
      accessCount: requireNumber(e.accessCount, `${at}.accessCount`),
      occurredAt: requireNumber(e.occurredAt, `${at}.occurredAt`),
    };
  });

  const triggers: ArchivedTrigger[] = triggersRaw.map((t, i) => {
    const at = `data.triggers[${i}]`;
    if (!isRecord(t)) throw new MemoryArchiveError(`${at} 不是对象`);
    const pid = requireString(t.personaId, `${at}.personaId`);
    if (!knownPersonas.has(pid)) throw new MemoryArchiveError(`${at}.personaId 指向归档中不存在的 persona`);
    const status = t.status;
    if (typeof status !== 'string' || !TRIGGER_STATUSES.includes(status as TriggerStatusValue)) {
      throw new MemoryArchiveError(`${at}.status 非法：${String(status)}`);
    }
    return {
      personaId: pid,
      sourceFactId: optionalString(t.sourceFactId),
      eventSummary: requireString(t.eventSummary, `${at}.eventSummary`),
      triggerAt: requireNumber(t.triggerAt, `${at}.triggerAt`),
      precomputedMessage: optionalString(t.precomputedMessage),
      precomputedKvPath: optionalString(t.precomputedKvPath),
      status: status as TriggerStatusValue,
    };
  });

  return {
    version: MEMORY_ARCHIVE_VERSION,
    exportedAt: input.exportedAt as number,
    app: MEMORY_ARCHIVE_APP,
    personaId,
    data: { personas, facts, episodic, triggers },
  };
}

export function serializeArchive(archive: MemoryArchive): string {
  return JSON.stringify(archive, null, 2);
}

export function parseArchive(text: string): MemoryArchive {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MemoryArchiveError('导入文件不是合法 JSON');
  }
  return validateArchive(parsed);
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/**
 * Writes a validated archive into `db`. All-or-nothing: validation happens up
 * front, then all inserts and link updates run inside one `SqlDriver.transaction`.
 *
 * Existing rows are matched by deterministic key and left untouched, so a
 * re-import is a no-op and a restored backup never overwrites later local edits.
 * Only fact ids present in the archive can resolve references. Missing targets
 * (including those in older v1 backups without ids) leave a counted NULL link.
 */
export async function importMemory(db: SqlDriver, archive: MemoryArchive): Promise<ImportSummary> {
  // Re-validate in case a caller hand-built the object instead of parsing text.
  const a = validateArchive(archive);

  return db.transaction(async tx => {
    const summary: ImportSummary = {
      personasAdded: 0,
      personasSkipped: 0,
      factsAdded: 0,
      factsSkipped: 0,
      supersededLinksDropped: 0,
      episodicAdded: 0,
      episodicSkipped: 0,
      triggersAdded: 0,
      triggersSkipped: 0,
      triggerSourceLinksDropped: 0,
    };

    for (const p of a.data.personas) {
      const existing = await tx.execute('SELECT id FROM personas WHERE id = ?', [p.id]);
      if (existing.rows.length > 0) {
        summary.personasSkipped++;
        continue;
      }
      // Keep the original persona id: children reference it, and it is the
      // natural identity of a persona. Only facts/episodic/triggers get fresh
      // ids. Import never changes which persona is active.
      await tx.execute(
        `INSERT INTO personas (id, name, base_system_prompt, intimacy, trust, mood_valence,
           energy_level, unresolved_thought, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        [p.id, p.name, p.baseSystemPrompt, p.intimacy, p.trust, p.moodValence,
          p.energyLevel, p.unresolvedThought, p.updatedAt],
      );
      summary.personasAdded++;
    }

    // --- facts ---
    const existingFacts = await tx.execute(
      'SELECT id, persona_id, entity, attribute, created_at FROM fact_nodes',
    );
    const factIdsByKey = new Map(
      existingFacts.rows.map(r => [
        factKey({
          personaId: r.persona_id as string,
          entity: r.entity as string,
          attribute: r.attribute as string,
          createdAt: r.created_at as number,
        }),
        r.id as string,
      ]),
    );
    const localFactIds = new Map<string, string>();
    const pendingLinks: { localId: string; supersededBy: string }[] = [];
    for (const f of a.data.facts) {
      const key = factKey(f);
      const existingId = factIdsByKey.get(key);
      const localId = existingId ?? newId();
      if (f.id !== undefined) localFactIds.set(f.id, localId);
      if (existingId !== undefined) {
        summary.factsSkipped++;
        continue;
      }
      await tx.execute(
        `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, causal_context, confidence,
           status, superseded_by, locked, access_count, created_at, last_accessed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [localId, f.personaId, f.entity, f.attribute, f.value, f.causalContext, f.confidence,
          f.status, null, f.locked ? 1 : 0, f.accessCount, f.createdAt, f.lastAccessedAt],
      );
      factIdsByKey.set(key, localId);
      if (f.supersededBy !== null) pendingLinks.push({ localId, supersededBy: f.supersededBy });
      summary.factsAdded++;
    }

    // A superseder can appear later in the archive. Only update newly inserted rows.
    for (const { localId, supersededBy } of pendingLinks) {
      const targetId = localFactIds.get(supersededBy);
      if (targetId === undefined) {
        summary.supersededLinksDropped++;
        continue;
      }
      await tx.execute('UPDATE fact_nodes SET superseded_by = ? WHERE id = ?', [targetId, localId]);
    }

    // --- episodic (+ FTS mirror) ---
    const existingEpisodic = await tx.execute(
      'SELECT persona_id, capsule_text, occurred_at FROM episodic_memories',
    );
    const episodicKeys = new Set(
      existingEpisodic.rows.map(r =>
        episodicKey({
          personaId: r.persona_id as string,
          capsuleText: r.capsule_text as string,
          occurredAt: r.occurred_at as number,
        }),
      ),
    );
    for (const e of a.data.episodic) {
      const key = episodicKey(e);
      if (episodicKeys.has(key)) {
        summary.episodicSkipped++;
        continue;
      }
      const id = newId();
      await tx.execute(
        `INSERT INTO episodic_memories (id, persona_id, capsule_text, raw_snippet, importance,
           decay_half_life_days, access_count, occurred_at) VALUES (?,?,?,?,?,?,?,?)`,
        [id, e.personaId, e.capsuleText, e.rawSnippet, e.importance, e.decayHalfLifeDays,
          e.accessCount, e.occurredAt],
      );
      await tx.execute(
        'INSERT INTO episodic_fts (id, persona_id, capsule_text) VALUES (?,?,?)',
        [id, e.personaId, e.capsuleText],
      );
      episodicKeys.add(key);
      summary.episodicAdded++;
    }

    // --- triggers ---
    const existingTriggers = await tx.execute(
      'SELECT persona_id, event_summary, trigger_at FROM proactive_triggers',
    );
    const triggerKeys = new Set(
      existingTriggers.rows.map(r =>
        triggerKey({
          personaId: r.persona_id as string,
          eventSummary: r.event_summary as string,
          triggerAt: r.trigger_at as number,
        }),
      ),
    );
    for (const t of a.data.triggers) {
      const key = triggerKey(t);
      if (triggerKeys.has(key)) {
        summary.triggersSkipped++;
        continue;
      }
      const sourceFactId = t.sourceFactId === null ? null : localFactIds.get(t.sourceFactId) ?? null;
      if (t.sourceFactId !== null && sourceFactId === null) summary.triggerSourceLinksDropped++;
      await tx.execute(
        `INSERT INTO proactive_triggers (id, persona_id, source_fact_id, event_summary, trigger_at,
           precomputed_message, precomputed_kv_path, status) VALUES (?,?,?,?,?,?,?,?)`,
        [newId(), t.personaId, sourceFactId, t.eventSummary, t.triggerAt,
          t.precomputedMessage, t.precomputedKvPath, t.status],
      );
      triggerKeys.add(key);
      summary.triggersAdded++;
    }

    return summary;
  });
}
