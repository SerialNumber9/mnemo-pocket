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

async function setup() {
  const db = createNodeDriver();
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
