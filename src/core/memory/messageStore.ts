import type { Row, SqlDriver, SqlValue } from '../db/SqlDriver';
import { newId } from '../util/id';

export interface Message {
  id: string;
  personaId: string;
  role: 'user' | 'assistant';
  content: string;
  extracted: boolean;
  createdAt: number;
}

function toMessage(r: Row): Message {
  return {
    id: r.id as string,
    personaId: r.persona_id as string,
    role: r.role as 'user' | 'assistant',
    content: r.content as string,
    extracted: !!r.extracted,
    createdAt: r.created_at as number,
  };
}

/**
 * "Strictly before this message key" predicate. Without `beforeId` it is a
 * plain created_at bound; with it, the id breaks same-millisecond ties so the
 * target row itself is excluded even when another row shares its timestamp.
 */
function boundaryClause(beforeCreatedAt: number, beforeId?: string): { clause: string; params: SqlValue[] } {
  if (beforeId === undefined) {
    return { clause: 'created_at < ?', params: [beforeCreatedAt] };
  }
  return {
    clause: '(created_at < ? OR (created_at = ? AND id < ?))',
    params: [beforeCreatedAt, beforeCreatedAt, beforeId],
  };
}

export class MessageStore {
  constructor(private db: SqlDriver, private now: () => number = Date.now) {}

  async append(personaId: string, role: 'user' | 'assistant', content: string): Promise<Message> {
    const id = newId();
    const t = this.now();
    await this.db.execute(
      'INSERT INTO messages (id, persona_id, role, content, extracted, created_at) VALUES (?,?,?,?,0,?)',
      [id, personaId, role, content, t],
    );
    return { id, personaId, role, content, extracted: false, createdAt: t };
  }

  async get(id: string): Promise<Message | null> {
    const { rows } = await this.db.execute('SELECT * FROM messages WHERE id = ?', [id]);
    return rows.length ? toMessage(rows[0]) : null;
  }

  /**
   * Replaces an existing message's content in place, keeping its id and
   * created_at so its position in the conversation is unchanged. The row is
   * marked unextracted: any facts extracted from the old text may no longer
   * hold, so the next dream must re-read this turn. Returns the updated row, or
   * null when the message no longer exists. The read and write share one
   * transaction so a concurrent delete cannot leave a partial update.
   */
  async replaceContent(id: string, content: string): Promise<Message | null> {
    return this.db.transaction(async tx => {
      const { rows } = await tx.execute('SELECT * FROM messages WHERE id = ?', [id]);
      if (!rows.length) return null;
      await tx.execute('UPDATE messages SET content = ?, extracted = 0 WHERE id = ?', [content, id]);
      return { ...toMessage(rows[0]), content, extracted: false };
    });
  }

  async recent(personaId: string, limit = 20): Promise<Message[]> {
    const { rows } = await this.db.execute(
      'SELECT * FROM messages WHERE persona_id = ? ORDER BY created_at DESC LIMIT ?',
      [personaId, limit],
    );
    return rows.map(toMessage).reverse();
  }

  /**
   * The latest user message strictly before a message key. `beforeId` breaks
   * same-millisecond ties deterministically (ids are random but stable), so two
   * turns written in one millisecond still resolve to the earlier one.
   */
  async lastUserBefore(
    personaId: string,
    beforeCreatedAt: number,
    beforeId?: string,
  ): Promise<Message | null> {
    const { clause, params } = boundaryClause(beforeCreatedAt, beforeId);
    const { rows } = await this.db.execute(
      `SELECT * FROM messages WHERE persona_id = ? AND role = 'user' AND ${clause} ` +
        'ORDER BY created_at DESC, id DESC LIMIT 1',
      [personaId, ...params],
    );
    return rows.length ? toMessage(rows[0]) : null;
  }

  /**
   * Up to `limit` messages strictly before a message key, oldest first. Used as
   * the chat history window so a reply anywhere in the conversation sees
   * exactly the turns that preceded it — no fixed-window search in JS.
   */
  async before(
    personaId: string,
    beforeCreatedAt: number,
    limit: number,
    beforeId?: string,
  ): Promise<Message[]> {
    const { clause, params } = boundaryClause(beforeCreatedAt, beforeId);
    const { rows } = await this.db.execute(
      `SELECT * FROM messages WHERE persona_id = ? AND ${clause} ` +
        'ORDER BY created_at DESC, id DESC LIMIT ?',
      [personaId, ...params, limit],
    );
    return rows.map(toMessage).reverse();
  }

  async listUnextracted(personaId: string, limit = 30): Promise<Message[]> {
    const { rows } = await this.db.execute(
      'SELECT * FROM messages WHERE persona_id = ? AND extracted = 0 ORDER BY created_at ASC LIMIT ?',
      [personaId, limit],
    );
    return rows.map(toMessage);
  }

  async markExtracted(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.db.execute(
      `UPDATE messages SET extracted = 1 WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
  }

  async updateContent(id: string, content: string): Promise<void> {
    await this.db.execute('UPDATE messages SET content = ? WHERE id = ?', [content, id]);
  }

  async remove(id: string): Promise<void> {
    await this.db.execute('DELETE FROM messages WHERE id = ?', [id]);
  }
}
