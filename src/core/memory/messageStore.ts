import type { Row, SqlDriver } from '../db/SqlDriver';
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

  async recent(personaId: string, limit = 20): Promise<Message[]> {
    const { rows } = await this.db.execute(
      'SELECT * FROM messages WHERE persona_id = ? ORDER BY created_at DESC LIMIT ?',
      [personaId, limit],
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
