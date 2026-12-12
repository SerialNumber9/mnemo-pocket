import { migrate } from '../db/schema';
import { BackgroundDreamer } from '../extraction/dreamer';
import { MockInferenceEngine } from '../inference/mockEngine';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
import { TriggerStore } from '../memory/triggerStore';
import { ChatOrchestrator } from '../orchestrator/chatOrchestrator';
import { ResourceMutex } from '../runtime/resourceMutex';
import { createNodeDriver } from './helpers/nodeDriver';

async function setup(db = createNodeDriver()) {
  await migrate(db, { vec: false });
  const personas = new PersonaStore(db);
  await personas.ensureDefault();
  const messages = new MessageStore(db);
  const facts = new FactStore(db);
  const episodic = new EpisodicStore(db, { vec: false });
  const triggers = new TriggerStore(db);
  const engine = new MockInferenceEngine();
  let t = 0;
  const mutex = new ResourceMutex(() => t);
  const orchestrator = new ChatOrchestrator({
    personaId: DEFAULT_PERSONA_ID,
    personas,
    messages,
    facts,
    episodic,
    engine,
    mutex,
    nCtx: 4096,
    snapshotDir: '/tmp/kv',
  });
  const dreamer = new BackgroundDreamer({
    db,
    messages,
    facts,
    episodic,
    triggers,
    engine,
    mutex,
    now: () => t,
  });
  return {
    db,
    engine,
    personas,
    messages,
    facts,
    episodic,
    triggers,
    orchestrator,
    dreamer,
    mutex,
    setTime: (v: number) => {
      t = v;
    },
  };
}

async function setupDreamBatch() {
  const { db, engine, messages, facts, triggers, personas, dreamer } = await setup();
  await messages.append(DEFAULT_PERSONA_ID, 'user', '我住在上海，喜欢乌龙茶，明天有面试');
  await messages.append(DEFAULT_PERSONA_ID, 'assistant', '祝你面试顺利！');
  const extraction = JSON.stringify({
    mood_delta: { intimacy: 1, trust: 1, valence: 0.1, unresolved_thought: '记得问面试结果' },
    facts: [
      { entity: 'user', attribute: 'city', value: '上海', confidence: 0.9 },
      { entity: 'user', attribute: 'drink', value: '乌龙茶', confidence: 0.9 },
    ],
    episodic_capsule: '聊了明天的面试',
    importance: 0.7,
    half_life_days: 45,
    open_loop: { has_future_event: true, event_summary: '面试', suggested_trigger_offset_hours: 24 },
  });
  jest.spyOn(engine, 'complete').mockImplementation(async ({ jsonSchema }) => ({
    text: jsonSchema ? extraction : '面试怎么样？',
    promptTokens: 1,
    predictedTokens: 1,
    prefillTps: 1,
    decodeTps: 1,
  }));

  const run = () => dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
  const snapshot = async () => ({
    persona: await personas.get(DEFAULT_PERSONA_ID),
    facts: (await db.execute('SELECT * FROM fact_nodes ORDER BY attribute')).rows,
    episodes: (await db.execute('SELECT * FROM episodic_memories')).rows,
    fts: (await db.execute('SELECT * FROM episodic_fts')).rows,
    triggers: (await db.execute('SELECT * FROM proactive_triggers')).rows,
    pending: await messages.listUnextracted(DEFAULT_PERSONA_ID),
  });
  const expectSuccessfulRetry = async () => {
    const report = await run();
    expect(report).toMatchObject({
      processedMessages: 2,
      facts: [{ kind: 'inserted' }, { kind: 'inserted' }],
      episodicId: expect.any(String),
      triggerId: expect.any(String),
      precomputedTriggers: 1,
    });
    expect(await snapshot()).toMatchObject({
      persona: { intimacy: 11, trust: 11, moodValence: 0.1, unresolvedThought: '记得问面试结果' },
      facts: [
        { attribute: 'city', value: '上海', access_count: 1 },
        { attribute: 'drink', value: '乌龙茶', access_count: 1 },
      ],
      episodes: [{ id: report.episodicId, capsule_text: '聊了明天的面试' }],
      fts: [{ id: report.episodicId }],
      triggers: [{ id: report.triggerId, event_summary: '面试', status: 'ready' }],
      pending: [],
    });
  };
  return { db, run, snapshot, expectSuccessfulRetry, messages, facts, triggers };
}

describe('ChatOrchestrator & BackgroundDreamer end-to-end', () => {
  it('streams reply, saves KV snapshot, and persists dialogue', async () => {
    const { orchestrator, personas, messages } = await setup();
    let streamed = '';
    const res = await orchestrator.send('我最近胃痛，决定戒咖啡改喝乌龙茶了', {
      onToken: p => {
        streamed = p;
      },
    });
    expect(streamed.length).toBeGreaterThan(0);
    expect(res.assistantMessage.content).toBe(streamed);
    const p = await personas.get(DEFAULT_PERSONA_ID);
    expect(p?.kvSnapshotPath).toBe(`/tmp/kv/kv_${DEFAULT_PERSONA_ID}.bin`);
    expect(await messages.recent(DEFAULT_PERSONA_ID, 10)).toHaveLength(2);
  });

  it('extracts facts in background and updates persona mood', async () => {
    const { orchestrator, dreamer, facts, personas, mutex, setTime } = await setup();
    await orchestrator.send('我最近戒咖啡了，改喝无糖乌龙茶');

    // Denied while active
    const denied = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 0.9 });
    expect(denied.skippedReason).toBe('mutex_denied');

    // Allowed after 60s in background
    mutex.releaseForeground();
    mutex.setPhase('background');
    setTime(65_000);
    const rep = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 0.9 });
    expect(rep.processedMessages).toBe(2);
    expect(rep.facts).toHaveLength(1);

    const f = await facts.getValid(DEFAULT_PERSONA_ID, 'user', 'coffee_preference');
    expect(f?.value).toContain('乌龙茶');
    const p = await personas.get(DEFAULT_PERSONA_ID);
    expect(p?.intimacy).toBe(11);
  });

  it.each(['before', 'after'])('rolls back and retries once if markExtracted fails %s its UPDATE', async point => {
    const { run, snapshot, expectSuccessfulRetry, messages } = await setupDreamBatch();
    const before = await snapshot();
    expect(before.pending).toHaveLength(2);
    const mark = messages.markExtracted.bind(messages);
    jest.spyOn(messages, 'markExtracted').mockImplementationOnce(async ids => {
      if (point === 'after') await mark(ids);
      throw new Error('disk full');
    });

    await expect(run()).rejects.toThrow('disk full');
    expect(await snapshot()).toEqual(before);
    await expectSuccessfulRetry();
  });

  it('rolls back the entire batch and retries once if the trigger INSERT fails', async () => {
    const { db, run, snapshot, expectSuccessfulRetry } = await setupDreamBatch();
    const before = await snapshot();
    expect(before.pending).toHaveLength(2);
    const execute = db.execute.bind(db);
    const spy = jest.spyOn(db, 'execute');
    spy.mockImplementation(async (sql, params) => {
      if (/^\s*INSERT\s+INTO\s+proactive_triggers\b/i.test(sql)) {
        spy.mockRestore();
        throw new Error('trigger insert failed');
      }
      return execute(sql, params);
    });

    await expect(run()).rejects.toThrow('trigger insert failed');
    expect(await snapshot()).toEqual(before);
    await expectSuccessfulRetry();
  });

  it('rolls back mood and the first fact when the second upsert fails', async () => {
    const { run, snapshot, facts } = await setupDreamBatch();
    const before = await snapshot();
    const upsert = facts.upsert.bind(facts);
    jest.spyOn(facts, 'upsert')
      .mockImplementationOnce(upsert)
      .mockRejectedValueOnce(new Error('fact failed'));

    await expect(run()).rejects.toThrow('fact failed');
    expect(await snapshot()).toEqual(before);
  });

  it('keeps extraction committed when trigger precomputation fails', async () => {
    const { run, snapshot, triggers } = await setupDreamBatch();
    jest.spyOn(triggers, 'markReady').mockRejectedValueOnce(new Error('trigger failed'));

    await expect(run()).rejects.toThrow('trigger failed');
    expect(await snapshot()).toMatchObject({
      persona: { intimacy: 11 },
      facts: [{ attribute: 'city' }, { attribute: 'drink' }],
      episodes: [{ capsule_text: '聊了明天的面试' }],
      triggers: [{ status: 'pending' }],
      pending: [],
    });
    expect((await run()).skippedReason).toBe('no_messages');
  });

  it('uses the inner driver for fact and episode transactions', async () => {
    // As on device, keep the root handle distinct from the one passed to the callback.
    // Re-entering the root transaction queue would wait for this dream to finish.
    const { db, messages, dreamer } = await setup({ ...createNodeDriver() });
    await messages.append(DEFAULT_PERSONA_ID, 'user', '我改喝乌龙茶了');
    const rootTransaction = jest.spyOn(db, 'transaction');
    const report = await dreamer.run(DEFAULT_PERSONA_ID, { charging: true, batteryLevel: 1 }, { force: true });
    expect(report.facts).toHaveLength(1);
    expect(report.episodicId).toBeTruthy();
    expect(rootTransaction).toHaveBeenCalledTimes(1);
  });

  it('supports regenerate, editReply, and pinMessageAsMemory', async () => {
    const { orchestrator, messages, episodic } = await setup();
    const r1 = await orchestrator.send('今天好累');
    await orchestrator.editReply(r1.assistantMessage.id, '辛苦啦，早点休息');
    expect((await messages.recent(DEFAULT_PERSONA_ID, 5))[1].content).toBe('辛苦啦，早点休息');

    const r2 = await orchestrator.regenerate(r1.assistantMessage.id);
    // Regeneration replaces the reply in place: same id, new content, still one row.
    expect(r2.assistantMessage.id).toBe(r1.assistantMessage.id);
    const afterRegen = await messages.recent(DEFAULT_PERSONA_ID, 5);
    expect(afterRegen.filter(m => m.role === 'assistant')).toHaveLength(1);
    expect(afterRegen[1].content).toBe(r2.assistantMessage.content);
    expect(afterRegen[1].content).not.toBe('辛苦啦，早点休息');

    const memId = await orchestrator.pinMessageAsMemory('周一下午两点有重要面试');
    expect(memId).toBeTruthy();
    const recalled = await episodic.recall(DEFAULT_PERSONA_ID, '周一下午重要面试');
    expect(recalled[0]?.text).toContain('重要面试');
  });

  it('queues an already extracted reply for the next dream after an edit', async () => {
    const { orchestrator, messages } = await setup();
    const reply = await messages.append(DEFAULT_PERSONA_ID, 'assistant', '原内容');
    await messages.markExtracted([reply.id]);
    expect((await messages.get(reply.id))?.extracted).toBe(true);
    expect(await messages.listUnextracted(DEFAULT_PERSONA_ID)).toEqual([]);

    await expect(orchestrator.editReply(reply.id, '  新内容  ')).resolves.toBeUndefined();
    expect(await messages.listUnextracted(DEFAULT_PERSONA_ID)).toEqual([
      { ...reply, content: '新内容' },
    ]);
  });

  it('rejects a blank edit without changing the reply or its extraction state', async () => {
    const { orchestrator, messages } = await setup();
    const reply = await messages.append(DEFAULT_PERSONA_ID, 'assistant', '原内容');
    await messages.markExtracted([reply.id]);

    await expect(orchestrator.editReply(reply.id, '   ')).rejects.toThrow('回复内容不能为空');
    expect(await messages.get(reply.id)).toEqual({ ...reply, extracted: true });
  });

  it('rejects edits to a missing reply without changing the conversation', async () => {
    const { orchestrator, messages } = await setup();
    const reply = await messages.append(DEFAULT_PERSONA_ID, 'assistant', '原内容');

    await expect(orchestrator.editReply('no-such-id', 'x')).rejects.toThrow(
      '这条消息已经不在了，修改未保存',
    );
    expect(await messages.recent(DEFAULT_PERSONA_ID)).toEqual([reply]);
  });
});
