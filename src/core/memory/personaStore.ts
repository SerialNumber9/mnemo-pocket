import type { Row, SqlDriver } from '../db/SqlDriver';
import {
  compilePersonaPrompt,
  serializePersonaCard,
  type PersonaCard,
} from '../persona/personaCard';
import { newId } from '../util/id';

export interface Persona {
  id: string;
  name: string;
  baseSystemPrompt: string;
  cardJson?: string | null;
  loraPath: string | null;
  kvSnapshotPath: string | null;
  intimacy: number;
  trust: number;
  moodValence: number;
  energyLevel: number;
  unresolvedThought: string | null;
  updatedAt: number;
}

export function moodLabelFromValence(v: number): string {
  if (v >= 0.5) return '开心';
  if (v >= 0.15) return '愉悦';
  if (v > -0.15) return '平静';
  if (v > -0.5) return '低落';
  return '难过';
}

function toPersona(r: Row): Persona {
  return {
    id: r.id as string,
    name: r.name as string,
    baseSystemPrompt: r.base_system_prompt as string,
    cardJson: (r.card_json as string) ?? null,
    loraPath: (r.lora_path as string) ?? null,
    kvSnapshotPath: (r.kv_snapshot_path as string) ?? null,
    intimacy: r.intimacy as number,
    trust: r.trust as number,
    moodValence: r.mood_valence as number,
    energyLevel: r.energy_level as number,
    unresolvedThought: (r.unresolved_thought as string) ?? null,
    updatedAt: r.updated_at as number,
  };
}

export const DEFAULT_PERSONA_ID = 'default_aki';
export const DEFAULT_PERSONA_PROMPT =
  '你是 Aki，一位温柔、敏锐、真诚的端侧 AI 伙伴。你会记住用户的日常细节、偏好与心事，用自然简短的口语陪伴聊天。';

export class PersonaStore {
  constructor(private db: SqlDriver, private now: () => number = Date.now) {}

  async ensureDefault(): Promise<Persona> {
    const existing = await this.get(DEFAULT_PERSONA_ID);
    if (existing) return existing;
    return this.create({
      id: DEFAULT_PERSONA_ID,
      name: 'Aki',
      baseSystemPrompt: DEFAULT_PERSONA_PROMPT,
    });
  }

  async get(id: string): Promise<Persona | null> {
    const { rows } = await this.db.execute('SELECT * FROM personas WHERE id = ?', [id]);
    return rows[0] ? toPersona(rows[0]) : null;
  }

  async list(): Promise<Persona[]> {
    const { rows } = await this.db.execute('SELECT * FROM personas ORDER BY updated_at DESC');
    return rows.map(toPersona);
  }

  async create(input: {
    id?: string;
    name: string;
    baseSystemPrompt: string;
    cardJson?: string | null;
    loraPath?: string | null;
  }): Promise<Persona> {
    const id = input.id ?? newId();
    const t = this.now();
    await this.db.execute(
      `INSERT INTO personas (id, name, base_system_prompt, card_json, lora_path, updated_at) VALUES (?,?,?,?,?,?)`,
      [id, input.name, input.baseSystemPrompt, input.cardJson ?? null, input.loraPath ?? null, t],
    );
    return (await this.get(id))!;
  }

  async createFromCard(card: PersonaCard, id?: string): Promise<Persona> {
    return this.create({
      id,
      name: card.name.trim() || '未命名人设',
      baseSystemPrompt: compilePersonaPrompt(card),
      cardJson: serializePersonaCard(card),
    });
  }

  /**
   * Saves edited structured card, recompiles base_system_prompt, and invalidates
   * the old KV snapshot so the updated persona takes effect immediately.
   */
  async updateCard(id: string, card: PersonaCard): Promise<Persona | null> {
    const t = this.now();
    await this.db.execute(
      `UPDATE personas SET name = ?, base_system_prompt = ?, card_json = ?, kv_snapshot_path = NULL, updated_at = ?
       WHERE id = ?`,
      [card.name.trim() || '未命名人设', compilePersonaPrompt(card), serializePersonaCard(card), t, id],
    );
    return this.get(id);
  }

  async setKvSnapshotPath(id: string, path: string | null): Promise<void> {
    await this.db.execute('UPDATE personas SET kv_snapshot_path = ?, updated_at = ? WHERE id = ?', [path, this.now(), id]);
  }

  /**
   * Clears all isolated memories, messages, triggers, and resets mood for one persona
   * while keeping the persona card itself intact.
   */
  async clearMemories(id: string): Promise<void> {
    const t = this.now();
    await this.db.transaction(async tx => {
      await tx.execute('DELETE FROM messages WHERE persona_id = ?', [id]);
      await tx.execute('DELETE FROM fact_nodes WHERE persona_id = ?', [id]);
      await tx.execute('DELETE FROM episodic_fts WHERE persona_id = ?', [id]);
      await tx.execute('DELETE FROM episodic_memories WHERE persona_id = ?', [id]);
      await tx.execute('DELETE FROM proactive_triggers WHERE persona_id = ?', [id]);
      await tx.execute(
        `UPDATE personas SET intimacy = 10, trust = 10, mood_valence = 0.0, energy_level = 80,
         unresolved_thought = NULL, kv_snapshot_path = NULL, updated_at = ? WHERE id = ?`,
        [t, id],
      );
    });
  }

  /**
   * Deletes a persona and all of its isolated memories. Refuses to delete the
   * last remaining persona so the app always has an active companion.
   */
  async remove(id: string): Promise<boolean> {
    const all = await this.list();
    if (all.length <= 1) return false;
    await this.db.transaction(async tx => {
      await tx.execute('DELETE FROM episodic_fts WHERE persona_id = ?', [id]);
      await tx.execute('DELETE FROM personas WHERE id = ?', [id]);
    });
    return true;
  }
}
