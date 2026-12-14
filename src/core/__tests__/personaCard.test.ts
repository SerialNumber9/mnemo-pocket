import { migrate } from '../db/schema';
import { MockInferenceEngine } from '../inference/mockEngine';
import { FactStore } from '../memory/factStore';
import { PersonaStore } from '../memory/personaStore';
import {
  compilePersonaPrompt,
  emptyPersonaCard,
  estimateCardTokens,
  exportPersonaCardJson,
  extractPersonaFromDocument,
  heuristicExtractPersona,
  importPersonaCardJson,
  parsePersonaCardJson,
} from '../persona/personaCard';
import { createNodeDriver } from './helpers/nodeDriver';

describe('PersonaCard & multi-persona isolation', () => {
  it('compiles preset traits, custom trait sections, and freeform into a prompt', () => {
    const card = {
      ...emptyPersonaCard('星野'),
      personality: '温柔且嘴硬心软',
      hobbies: '摄影、收集黑胶',
      customTraits: [{ id: 'c1', label: '口头禅', value: '别逞强啊' }],
      freeform: '永远尊重用户隐私。',
    };
    const prompt = compilePersonaPrompt(card);
    expect(prompt).toContain('你是 星野');
    expect(prompt).toContain('性格：温柔且嘴硬心软');
    expect(prompt).toContain('爱好：摄影、收集黑胶');
    expect(prompt).toContain('口头禅：别逞强啊');
    expect(prompt).toContain('其他设定：永远尊重用户隐私。');
    expect(estimateCardTokens(card)).toBeGreaterThan(10);
  });

  it('extracts structured traits from markdown/text persona documents', async () => {
    const doc = `
# 角色设定
姓名：苏木
性格：冷静理性，但对熟人很护短
爱好：手冲咖啡、深夜散步
说话风格：克制简短
口头禅：先喝口水再说
平时不太喜欢喧闹的场合，下雨天心情会变好。
`;
    const parsed = heuristicExtractPersona(doc);
    expect(parsed.name).toBe('苏木');
    expect(parsed.personality).toContain('冷静理性');
    expect(parsed.hobbies).toContain('手冲咖啡');
    expect(parsed.speakingStyle).toBe('克制简短');
    expect(parsed.customTraits).toEqual([expect.objectContaining({ label: '口头禅', value: '先喝口水再说' })]);
    expect(parsed.freeform).toContain('下雨天');

    const viaEngine = await extractPersonaFromDocument(new MockInferenceEngine(), doc, {
      useHeuristicFallback: true,
    });
    expect(viaEngine.name).toBe('苏木');
  });

  it('persists card_json, invalidates KV snapshot on update, and isolates facts per persona', async () => {
    const db = createNodeDriver();
    await migrate(db, { vec: false });
    const personas = new PersonaStore(db);
    const facts = new FactStore(db);

    const p1 = await personas.createFromCard({
      ...emptyPersonaCard('Aki'),
      personality: '温柔',
    });
    const p2 = await personas.createFromCard({
      ...emptyPersonaCard('小满'),
      personality: '元气',
    });

    await personas.setKvSnapshotPath(p1.id, '/tmp/kv_p1.bin');
    await facts.upsert(p1.id, { entity: 'user', attribute: 'drink', value: '乌龙茶', confidence: 0.9 });
    await facts.upsert(p2.id, { entity: 'user', attribute: 'drink', value: '冰美式', confidence: 0.9 });

    // Memory isolation between personas
    expect((await facts.getValid(p1.id, 'user', 'drink'))?.value).toBe('乌龙茶');
    expect((await facts.getValid(p2.id, 'user', 'drink'))?.value).toBe('冰美式');

    // Updating card recompiles prompt and invalidates old KV snapshot
    const updated = await personas.updateCard(p1.id, {
      ...emptyPersonaCard('Aki'),
      personality: '温柔且敏锐',
      freeform: '新增自由设定',
    });
    expect(updated?.kvSnapshotPath).toBeNull();
    expect(updated?.baseSystemPrompt).toContain('温柔且敏锐');
    const restored = parsePersonaCardJson(updated?.cardJson, updated!.name, updated!.baseSystemPrompt);
    expect(restored.freeform).toBe('新增自由设定');

    // Standalone card export/import round-trip (zero user memories)
    const exported = exportPersonaCardJson(restored);
    const imported = importPersonaCardJson(exported);
    expect(imported.name).toBe('Aki');
    expect(imported.freeform).toBe('新增自由设定');

    // Clearing p1 memories wipes p1 facts only, leaving p2 untouched
    await personas.clearMemories(p1.id);
    expect(await facts.listValid(p1.id)).toHaveLength(0);
    expect((await facts.getValid(p2.id, 'user', 'drink'))?.value).toBe('冰美式');

    // Deleting p1 succeeds, but deleting the last remaining persona p2 is refused
    expect(await personas.remove(p1.id)).toBe(true);
    expect(await personas.get(p1.id)).toBeNull();
    expect(await personas.remove(p2.id)).toBe(false);
    expect(await personas.get(p2.id)).not.toBeNull();
  });
});
