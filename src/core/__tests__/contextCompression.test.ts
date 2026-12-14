import { migrate } from '../db/schema';
import { MockInferenceEngine } from '../inference/mockEngine';
import { AppSettingsStore } from '../memory/appSettings';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
import { ChatOrchestrator } from '../orchestrator/chatOrchestrator';
import { assemblePrompt, budgetFor } from '../prompt/assembler';
import { heuristicCompress, MAX_ROLLING_SUMMARY_CHARS } from '../prompt/contextCompressor';
import { ResourceMutex } from '../runtime/resourceMutex';
import { createNodeDriver } from './helpers/nodeDriver';

describe('Context compression & manual n_ctx', () => {
  it('injects rollingSummary into prompt and bounds heuristic summary length', () => {
    const summary = heuristicCompress(null, [
      { role: 'user', content: '我下周要去东京出差三天' },
      { role: 'assistant', content: '记得带折叠伞，东京最近容易下雨' },
    ]);
    expect(summary).toContain('东京出差');
    expect(summary.length).toBeLessThanOrEqual(MAX_ROLLING_SUMMARY_CHARS);

    const assembled = assemblePrompt(
      {
        persona: { baseSystemPrompt: '你是Aki', intimacy: 50, moodLabel: '平静' },
        userName: '小周',
        coreFacts: [],
        rollingSummary: summary,
        capsules: [],
        ambient: { timeOfDay: '晚上' },
        history: [],
        userMessage: '行李收拾好了',
      },
      budgetFor(4096),
    );
    expect(assembled.prompt).toContain('[Earlier Conversation Summary]');
    expect(assembled.prompt).toContain('东京出差');
  });

  it('auto-compresses dropped turns into app_settings and supports dynamic setNCtx', async () => {
    const db = createNodeDriver();
    await migrate(db, { vec: false });
    const personas = new PersonaStore(db);
    await personas.ensureDefault();
    const messages = new MessageStore(db);
    const facts = new FactStore(db);
    const episodic = new EpisodicStore(db, { vec: false });
    const settings = new AppSettingsStore(db);
    const engine = new MockInferenceEngine();
    const mutex = new ResourceMutex();

    // Seed long history so a small nCtx forces dropped turns
    for (let i = 0; i < 12; i++) {
      await messages.append(DEFAULT_PERSONA_ID, 'user', `第${i}轮详细记录：今天讨论了重要项目计划与周末安排`.repeat(3));
      await messages.append(DEFAULT_PERSONA_ID, 'assistant', `收到第${i}轮内容，我会记住这些细节`.repeat(3));
    }

    const orchestrator = new ChatOrchestrator({
      personaId: DEFAULT_PERSONA_ID,
      personas,
      messages,
      facts,
      episodic,
      engine,
      mutex,
      nCtx: 1024,
      settings,
    });

    await orchestrator.send('我们继续刚才的话题');
    const saved = await settings.get(`rolling_summary:${DEFAULT_PERSONA_ID}`);
    expect(saved).toBeTruthy();

    // Dynamic n_ctx bump from Model Hub works cleanly
    orchestrator.setNCtx(8192);
    await expect(orchestrator.send('现在上下文变大了')).resolves.toBeTruthy();
  });
});
