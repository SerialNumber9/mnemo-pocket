import { migrate } from '../db/schema';
import type { SqlDriver } from '../db/SqlDriver';
import {
  exportMemory,
  importMemory,
  MemoryArchiveError,
  MEMORY_ARCHIVE_VERSION,
  parseArchive,
  serializeArchive,
  type MemoryArchive,
} from '../memory/memoryArchive';
import { createNodeDriver } from './helpers/nodeDriver';

const P = 'p1';

async function setup(): Promise<SqlDriver> {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  await db.execute(
    `INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES (?,?,?,?)`,
    [P, 'Aki', '你是Aki', 1000],
  );
  return db;
}

async function seed(db: SqlDriver) {
  await db.execute(
    `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, causal_context, confidence, status,
       locked, access_count, created_at, last_accessed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['f1', P, 'user', 'coffee', '喜欢美式', '加班', 0.9, 'valid', 0, 3, 100, 200],
  );
  await db.execute(
    `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, causal_context, confidence, status,
       locked, access_count, created_at, last_accessed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['f2', P, 'user', 'city', '上海', null, 0.8, 'deprecated', 1, 1, 101, 201],
  );
  await db.execute(
    `INSERT INTO episodic_memories (id, persona_id, capsule_text, raw_snippet, importance,
       decay_half_life_days, access_count, occurred_at) VALUES (?,?,?,?,?,?,?,?)`,
    ['e1', P, '用户聊到周末去爬山', '原文片段', 0.7, 30, 2, 150],
  );
  await db.execute(
    `INSERT INTO episodic_fts (id, persona_id, capsule_text) VALUES (?,?,?)`,
    ['e1', P, '用户聊到周末去爬山'],
  );
  await db.execute(
    `INSERT INTO proactive_triggers (id, persona_id, source_fact_id, event_summary, trigger_at,
       precomputed_message, precomputed_kv_path, status) VALUES (?,?,?,?,?,?,?,?)`,
    ['t1', P, 'f1', '周末爬山提醒', 900, '明天记得带水', null, 'pending'],
  );
}

async function linkedArchive(): Promise<MemoryArchive> {
  const src = await setup();
  await src.execute(
    `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, status,
       superseded_by, created_at, last_accessed_at) VALUES
       ('a', ?, 'user', 'city', '上海', 'deprecated', 'b', 100, 100),
       ('b', ?, 'user', 'city', '杭州', 'valid', NULL, 200, 200)`,
    [P, P],
  );
  await src.execute(
    `INSERT INTO proactive_triggers (id, persona_id, source_fact_id, event_summary, trigger_at)
     VALUES ('t', ?, 'a', '上海天气提醒', 300)`,
    [P],
  );
  return exportMemory(src, P);
}

async function counts(db: SqlDriver) {
  const one = async (table: string) =>
    ((await db.execute(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n as number);
  return {
    personas: await one('personas'),
    facts: await one('fact_nodes'),
    episodic: await one('episodic_memories'),
    fts: await one('episodic_fts'),
    triggers: await one('proactive_triggers'),
  };
}

describe('memoryArchive export/import round trip', () => {
  it('exports, serializes, parses, and imports into an empty DB with equal data', async () => {
    const src = await setup();
    await seed(src);
    const archive = await exportMemory(src, P, 12345);
    const text = serializeArchive(archive);

    expect(archive.version).toBe(MEMORY_ARCHIVE_VERSION);
    expect(archive.app).toBe('mnemo-pocket');
    expect(archive.exportedAt).toBe(12345);
    expect(archive.personaId).toBe(P);
    expect(archive.data.facts).toHaveLength(2);
    expect(archive.data.episodic).toHaveLength(1);
    expect(archive.data.triggers).toHaveLength(1);

    const dst = createNodeDriver();
    await migrate(dst, { vec: false });
    const parsed = parseArchive(text);
    const summary = await importMemory(dst, parsed);

    expect(summary).toMatchObject({
      personasAdded: 1,
      factsAdded: 2,
      episodicAdded: 1,
      triggersAdded: 1,
      factsSkipped: 0,
      episodicSkipped: 0,
      triggersSkipped: 0,
    });

    const srcCounts = await counts(src);
    const dstCounts = await counts(dst);
    expect(dstCounts).toEqual(srcCounts);
    expect(dstCounts).toEqual({ personas: 1, facts: 2, episodic: 1, fts: 1, triggers: 1 });

    const fact = (
      await dst.execute(`SELECT * FROM fact_nodes WHERE entity='user' AND attribute='coffee'`)
    ).rows[0];
    expect(fact.value).toBe('喜欢美式');
    expect(fact.causal_context).toBe('加班');
    expect(fact.confidence).toBe(0.9);
    expect(fact.access_count).toBe(3);
    expect(fact.created_at).toBe(100);
    // Fresh id, not the archived one.
    expect(fact.id).not.toBe('f1');

    // The FTS mirror must be searchable after import.
    const fts = await dst.execute(
      `SELECT id FROM episodic_fts WHERE episodic_fts MATCH '"去爬山"'`,
    );
    expect(fts.rows).toHaveLength(1);
  });

  it('restores supersession and trigger links using fresh local fact ids', async () => {
    const archive = parseArchive(serializeArchive(await linkedArchive()));
    expect(archive.version).toBe(1);
    expect(archive.data.facts.map(f => f.id)).toEqual(['a', 'b']);

    const dst = createNodeDriver();
    await migrate(dst, { vec: false });
    const summary = await importMemory(dst, archive);
    expect(summary).toMatchObject({ supersededLinksDropped: 0, triggerSourceLinksDropped: 0 });

    const { rows: [a, b] } = await dst.execute(
      'SELECT id, status, superseded_by FROM fact_nodes ORDER BY created_at',
    );
    expect(a.id).toEqual(expect.any(String));
    expect(b.id).toEqual(expect.any(String));
    expect(a.id).not.toBe(archive.data.facts[0].id);
    expect(b.id).not.toBe(archive.data.facts[1].id);
    expect(a.status).toBe('deprecated');
    expect(a.superseded_by).toBe(b.id);
    const triggers = await dst.execute('SELECT source_fact_id FROM proactive_triggers');
    expect(triggers.rows).toEqual([{ source_fact_id: a.id }]);
  });

  it('imports legacy v1 facts without ids and counts both kinds of unresolved links', async () => {
    const archive = await linkedArchive();
    for (const fact of archive.data.facts) delete fact.id;

    const dst = await setup();
    const summary = await importMemory(dst, parseArchive(serializeArchive(archive)));
    expect(summary).toMatchObject({
      factsAdded: 2,
      triggersAdded: 1,
      supersededLinksDropped: 1,
      triggerSourceLinksDropped: 1,
    });
    const facts = await dst.execute(`SELECT superseded_by FROM fact_nodes WHERE status = 'deprecated'`);
    expect(facts.rows).toEqual([{ superseded_by: null }]);
    const triggers = await dst.execute('SELECT source_fact_id FROM proactive_triggers');
    expect(triggers.rows).toEqual([{ source_fact_id: null }]);
  });

  it('drops references outside the archive even if the same id exists locally', async () => {
    const archive = await linkedArchive();
    const dst = await setup();
    await seed(dst);
    archive.data.facts[0].supersededBy = 'f1';
    archive.data.triggers[0].sourceFactId = null;

    const summary = await importMemory(dst, archive);
    expect(summary).toMatchObject({ supersededLinksDropped: 1, triggerSourceLinksDropped: 0 });
    const facts = await dst.execute(
      `SELECT superseded_by FROM fact_nodes WHERE created_at = 100 AND attribute = 'city'`,
    );
    expect(facts.rows).toEqual([{ superseded_by: null }]);
  });

  it('maps new links to skipped facts on re-import without overwriting local edits', async () => {
    const archive = await linkedArchive();
    const dst = await setup();
    await importMemory(dst, archive);
    const { rows: [a, b] } = await dst.execute('SELECT id FROM fact_nodes ORDER BY created_at');
    await dst.execute('UPDATE fact_nodes SET superseded_by = NULL WHERE id = ?', [a.id]);
    const before = await counts(dst);

    const repeat = await importMemory(dst, archive);
    expect(repeat).toMatchObject({
      personasSkipped: 1,
      factsSkipped: 2,
      triggersSkipped: 1,
      factsAdded: 0,
      triggersAdded: 0,
      supersededLinksDropped: 0,
      triggerSourceLinksDropped: 0,
    });
    expect(await counts(dst)).toEqual(before);

    archive.data.facts.unshift({
      ...archive.data.facts[0], id: 'older', value: '苏州', createdAt: 50, supersededBy: 'a',
    });
    archive.data.triggers.push({ ...archive.data.triggers[0], triggerAt: 400, sourceFactId: 'b' });
    const partial = await importMemory(dst, archive);
    expect(partial).toMatchObject({
      factsAdded: 1,
      factsSkipped: 2,
      triggersAdded: 1,
      triggersSkipped: 1,
      supersededLinksDropped: 0,
      triggerSourceLinksDropped: 0,
    });
    const facts = await dst.execute('SELECT superseded_by FROM fact_nodes ORDER BY created_at');
    expect(facts.rows).toEqual([{ superseded_by: a.id }, { superseded_by: null }, { superseded_by: null }]);
    const triggers = await dst.execute('SELECT source_fact_id FROM proactive_triggers ORDER BY trigger_at');
    expect(triggers.rows).toEqual([{ source_fact_id: a.id }, { source_fact_id: b.id }]);
  });

  it('rolls back inserts if updating a supersession link fails', async () => {
    const archive = await linkedArchive();
    const dst = createNodeDriver();
    await migrate(dst, { vec: false });
    await dst.execute(
      `CREATE TRIGGER fail_link BEFORE UPDATE OF superseded_by ON fact_nodes
       BEGIN SELECT RAISE(ABORT, '回填失败'); END`,
    );
    await expect(importMemory(dst, archive)).rejects.toThrow(/回填失败/);
    expect(await counts(dst)).toEqual({ personas: 0, facts: 0, episodic: 0, fts: 0, triggers: 0 });
  });

  it('is idempotent: re-importing the same archive adds zero rows', async () => {
    const src = await setup();
    await seed(src);
    const archive = await exportMemory(src, P);

    const dst = await setup(); // already has the persona
    const first = await importMemory(dst, archive);
    expect(first.factsAdded).toBe(2);
    const afterFirst = await counts(dst);

    const second = await importMemory(dst, archive);
    expect(second).toMatchObject({
      personasAdded: 0,
      personasSkipped: 1,
      factsAdded: 0,
      factsSkipped: 2,
      episodicAdded: 0,
      episodicSkipped: 1,
      triggersAdded: 0,
      triggersSkipped: 1,
    });
    expect(await counts(dst)).toEqual(afterFirst);
  });

  it('does not overwrite a locally edited fact with the same deterministic key', async () => {
    const src = await setup();
    await seed(src);
    const archive = await exportMemory(src, P);

    const dst = createNodeDriver();
    await migrate(dst, { vec: false });
    // Local row with the same persona|entity|attribute|createdAt key but a user edit.
    await dst.execute(
      `INSERT INTO personas (id, name, base_system_prompt, updated_at) VALUES (?,?,?,?)`,
      [P, 'Aki', '你是Aki', 1000],
    );
    await dst.execute(
      `INSERT INTO fact_nodes (id, persona_id, entity, attribute, value, confidence, status, locked,
         access_count, created_at, last_accessed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ['local', P, 'user', 'coffee', '改喝乌龙茶', 1.0, 'valid', 1, 1, 100, 300],
    );

    const summary = await importMemory(dst, archive);
    expect(summary.factsAdded).toBe(1); // only the city row
    expect(summary.factsSkipped).toBe(1); // coffee row kept local
    const coffee = (
      await dst.execute(`SELECT value, locked FROM fact_nodes WHERE entity='user' AND attribute='coffee'`)
    ).rows[0];
    expect(coffee.value).toBe('改喝乌龙茶');
    expect(coffee.locked).toBe(1);
  });

  it('rejects a version mismatch with a readable error and writes nothing', async () => {
    const src = await setup();
    await seed(src);
    const archive = await exportMemory(src, P);
    const bad = { ...archive, version: 99 } as unknown;

    expect(() => parseArchive(JSON.stringify(bad))).toThrow(MemoryArchiveError);
    expect(() => parseArchive(JSON.stringify(bad))).toThrow(/版本不兼容/);

    const dst = createNodeDriver();
    await migrate(dst, { vec: false });
    await expect(importMemory(dst, bad as MemoryArchive)).rejects.toThrow(MemoryArchiveError);
    expect((await counts(dst)).facts).toBe(0);
  });

  it('rejects a structurally invalid archive (missing fields)', async () => {
    const src = await setup();
    await seed(src);
    const archive = await exportMemory(src, P);
    const broken = JSON.parse(JSON.stringify(archive));
    delete broken.data.facts[0].value;

    expect(() => parseArchive(JSON.stringify(broken))).toThrow(/data\.facts\[0\]\.value/);
    expect(() => parseArchive('not json')).toThrow(/不是合法 JSON/);
    expect(() => parseArchive(JSON.stringify({ ...archive, data: { ...archive.data, episodic: null } })))
      .toThrow(/data\.episodic 必须是数组/);
  });

  it('rejects a row whose personaId is not in the archive', async () => {
    const src = await setup();
    await seed(src);
    const archive = await exportMemory(src, P);
    const broken = JSON.parse(JSON.stringify(archive));
    broken.data.facts[0].personaId = 'ghost';
    expect(() => parseArchive(JSON.stringify(broken))).toThrow(/不存在的 persona/);
  });

  it('rolls back the whole import when a write fails mid-transaction', async () => {
    const src = await setup();
    await seed(src);
    const archive = await exportMemory(src, P);

    const dst = createNodeDriver();
    await migrate(dst, { vec: false });
    // Force the trigger insert to fail by shadowing the table's column shape:
    // a BEFORE INSERT trigger that aborts. Facts and episodic run first, so a
    // non-transactional import would leave them behind.
    await dst.execute(
      `CREATE TRIGGER fail_trigger BEFORE INSERT ON proactive_triggers
       BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );

    await expect(importMemory(dst, archive)).rejects.toThrow(/boom/);
    expect(await counts(dst)).toEqual({
      personas: 0,
      facts: 0,
      episodic: 0,
      fts: 0,
      triggers: 0,
    });
  });

  it('leaves an empty archive valid (export of a persona with no memories)', async () => {
    const src = await setup();
    const archive = await exportMemory(src, P);
    expect(archive.data.facts).toHaveLength(0);
    const dst = createNodeDriver();
    await migrate(dst, { vec: false });
    const summary = await importMemory(dst, archive);
    expect(summary.personasAdded).toBe(1);
    expect(summary.factsAdded).toBe(0);
  });
});
