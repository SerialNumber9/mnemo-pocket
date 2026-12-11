import type { SqlDriver } from '../db/SqlDriver';
import type { InferenceEngine } from '../inference/InferenceEngine';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore, type UpsertOutcome } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { TriggerStore } from '../memory/triggerStore';
import { ResourceMutex, type PowerState } from '../runtime/resourceMutex';
import { applyExtraction } from './apply';
import { EXTRACTION_JSON_SCHEMA, parseExtraction } from './schema';

export interface DreamReport {
  skippedReason?: 'mutex_denied' | 'no_messages';
  processedMessages: number;
  facts: UpsertOutcome[];
  episodicId: string | null;
  triggerId: string | null;
  precomputedTriggers: number;
}

const EXTRACTION_SYSTEM = `你是端侧记忆提炼器。阅读用户与角色的对话，仅输出符合 JSON Schema 的严格 JSON，提取情绪变化、客观事实与偏好、情景胶囊和未来事件线索。`;

/**
 * Background memory extraction & proactive precomputation pipeline (spec §5.2, M3).
 * Respects ResourceMutex so foreground and background models never co-exist in RAM.
 */
export class BackgroundDreamer {
  constructor(
    private deps: {
      db: SqlDriver;
      messages: MessageStore;
      facts: FactStore;
      episodic: EpisodicStore;
      triggers: TriggerStore;
      engine: InferenceEngine;
      mutex: ResourceMutex;
      /** Optional lifecycle hooks: swap foreground -> background GGUF model. */
      onPrepareBackgroundModel?: () => Promise<void>;
      onReleaseBackgroundModel?: () => Promise<void>;
      now?: () => number;
    },
  ) {}

  /**
   * Runs one extraction cycle. Pass `force = true` for a manual debug trigger
   * (skips the 60s background grace period; foreground/background exclusion always applies).
   */
  async run(personaId: string, power: PowerState, opts: { force?: boolean } = {}): Promise<DreamReport> {
    // `force` skips the 60s background grace period & battery gate, while still
    // enforcing foreground/background mutual exclusion so both models never overlap.
    const acquired = opts.force
      ? this.deps.mutex.acquireBackgroundForced()
      : this.deps.mutex.acquireBackground(power);
    if (!acquired) {
      return { skippedReason: 'mutex_denied', processedMessages: 0, facts: [], episodicId: null, triggerId: null, precomputedTriggers: 0 };
    }

    try {
      const pendingMsgs = await this.deps.messages.listUnextracted(personaId, 30);
      if (pendingMsgs.length === 0) {
        return { skippedReason: 'no_messages', processedMessages: 0, facts: [], episodicId: null, triggerId: null, precomputedTriggers: 0 };
      }

      await this.deps.onPrepareBackgroundModel?.();

      const transcript = pendingMsgs.map(m => `${m.role === 'user' ? '用户' : '角色'}: ${m.content}`).join('\n');
      const prompt =
        `<|im_start|>system\n${EXTRACTION_SYSTEM}<|im_end|>\n` +
        `<|im_start|>user\n${transcript}<|im_end|>\n` +
        `<|im_start|>assistant\n<think>\n\n</think>\n\n`;

      const res = await this.deps.engine.complete({
        prompt,
        maxTokens: 384,
        temperature: 0.2,
        jsonSchema: EXTRACTION_JSON_SCHEMA,
      });

      const parsed = parseExtraction(res.text);
      const applied = await applyExtraction(
        this.deps.db,
        { facts: this.deps.facts, episodic: this.deps.episodic, now: this.deps.now },
        personaId,
        parsed,
      );
      await this.deps.messages.markExtracted(pendingMsgs.map(m => m.id));

      // Precompute proactive outreach messages for pending triggers
      let precomputedTriggers = 0;
      const pendingTriggers = await this.deps.triggers.listPending(personaId);
      for (const tr of pendingTriggers.slice(0, 3)) {
        const msgRes = await this.deps.engine.complete({
          prompt:
            `<|im_start|>system\n用简短温柔的口吻主动关心用户即将发生或刚结束的事件（不超过40字）。<|im_end|>\n` +
            `<|im_start|>user\n事件线索：${tr.eventSummary}<|im_end|>\n` +
            `<|im_start|>assistant\n<think>\n\n</think>\n\n`,
          maxTokens: 80,
          temperature: 0.7,
        });
        await this.deps.triggers.markReady(tr.id, msgRes.text.trim());
        precomputedTriggers++;
      }

      return {
        processedMessages: pendingMsgs.length,
        facts: applied.facts,
        episodicId: applied.episodicId,
        triggerId: applied.triggerId,
        precomputedTriggers,
      };
    } finally {
      await this.deps.onReleaseBackgroundModel?.();
      this.deps.mutex.releaseBackground();
    }
  }
}
