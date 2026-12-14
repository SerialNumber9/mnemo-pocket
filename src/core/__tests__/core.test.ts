import { profileDevice } from '../device/tiers';
import { parseExtraction } from '../extraction/schema';
import { assemblePrompt, budgetFor } from '../prompt/assembler';
import { ResourceMutex } from '../runtime/resourceMutex';

const GB = 1024 ** 3;

describe('device tiering (spec §3.1)', () => {
  it.each([
    [7.4, true, 1],
    [11.2, true, 2],
    [15.3, true, 3],
    [15.3, false, 1],
  ])('%s GiB gpu=%s → tier %s', (ram, gpu, tier) => {
    expect(profileDevice({ totalRamBytes: ram * GB, gpuAccel: gpu as boolean }).tier).toBe(tier);
  });
});

describe('prompt assembler (spec §6)', () => {
  const base = {
    persona: { baseSystemPrompt: '你是温柔的Aki。', intimacy: 42, moodLabel: '平静', unresolvedThought: '担心他胃痛' },
    userName: '小周',
    coreFacts: ['戒咖啡，改喝乌龙茶'],
    capsules: ['深夜加班胃痛'],
    ambient: { timeOfDay: '深夜' },
    userMessage: '我回来啦',
  };

  it('keeps static prefix stable across mood changes and puts recall after history', () => {
    const a = assemblePrompt({ ...base, history: [{ role: 'user', content: '早' }] }, budgetFor(4096));
    const b = assemblePrompt(
      { ...base, persona: { ...base.persona, moodLabel: '开心' }, capsules: ['别的'], history: [{ role: 'user', content: '早' }] },
      budgetFor(4096),
    );
    expect(a.staticPrefix).toBe(b.staticPrefix);
    expect(a.prompt.startsWith(a.staticPrefix)).toBe(true);
    expect(a.prompt.indexOf('深夜加班胃痛')).toBeGreaterThan(a.prompt.indexOf('早'));
    expect(a.prompt.endsWith('<|im_start|>assistant\n<think>\n\n</think>\n\n')).toBe(true);
  });

  it('drops oldest turns when over budget', () => {
    const history = Array.from({ length: 200 }, (_, i) => ({
      role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant',
      content: `第${i}轮`.repeat(20),
    }));
    const r = assemblePrompt({ ...base, history }, budgetFor(4096));
    expect(r.droppedTurns).toBeGreaterThan(0);
    expect(r.tokens.total + r.maxOutput).toBeLessThanOrEqual(4096);
    expect(r.prompt).toContain('第199轮');
  });
});

describe('extraction parser', () => {
  it('clamps and normalises small-model output', () => {
    const r = parseExtraction({
      mood_delta: { intimacy: 50, valence: 3 },
      facts: [{ entity: 'User', attribute: 'Coffee Preference', value: '戒咖啡', confidence: 1.4 }, { entity: '', value: 'x' }],
      importance: 0.8,
      half_life_days: 9999,
      open_loop: { has_future_event: true, event_summary: '周一复盘会', suggested_trigger_offset_hours: 42 },
    });
    expect(r.mood_delta).toMatchObject({ intimacy: 5, valence: 0.5 });
    expect(r.facts).toEqual([{ entity: 'user', attribute: 'coffee_preference', value: '戒咖啡', causal_context: null, confidence: 1 }]);
    expect(r.half_life_days).toBe(365);
    expect(r.open_loop.suggested_trigger_offset_hours).toBe(42);
  });
});

describe('resource mutex (spec §3.2)', () => {
  it('blocks background work while active and until 60s grace elapses', () => {
    let t = 0;
    const m = new ResourceMutex(() => t);
    const power = { charging: false, batteryLevel: 0.5 };
    expect(m.acquireBackground(power)).toBe(false);
    m.setPhase('background');
    t = 59_000;
    expect(m.acquireBackground(power)).toBe(false);
    t = 61_000;
    expect(m.acquireBackground({ charging: false, batteryLevel: 0.2 })).toBe(false);
    expect(m.acquireBackground(power)).toBe(true);
    expect(m.acquireForeground()).toBe(false);
    m.onMemoryWarning();
    expect(m.current).toBe('none');
  });
});
