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
  /**
   * Why a cycle produced no work. `mock_engine` is never returned by
   * `BackgroundDreamer` itself — the automatic schedulers skip before calling
   * it, and AppContext's manual `runDreamNow` synthesises it so the UI can tell
   * "demo mode" apart from "nothing to do".
   */
  skippedReason?: 'mutex_denied' | 'no_messages' | 'preempted' | 'mock_engine';
  processedMessages: number;
  facts: UpsertOutcome[];
  episodicId: string | null;
  triggerId: string | null;
  precomputedTriggers: number;
}

const EXTRACTION_SYSTEM = `你是端侧记忆提炼器。阅读用户与角色的对话，仅输出符合 JSON Schema 的严格 JSON，提取情绪变化、客观事实与偏好、情景胶囊和未来事件线索。`;

/**
 * The shape of a report from a cycle that did no work. Exported so a caller
 * that needs to synthesise a skip without running the dreamer (the manual
 * demo-mode path in AppContext) reuses the one canonical shape.
 */
export const EMPTY_REPORT: DreamReport = {
  processedMessages: 0,
  facts: [],
  episodicId: null,
  triggerId: null,
  precomputedTriggers: 0,
};

/**
 * Background memory extraction & proactive precomputation pipeline (spec §5.2, M3).
 * Respects ResourceMutex so foreground and background models never co-exist in RAM.
 *
 * On Tier 1 the foreground chat model and this pipeline share one engine. A
 * chat request sets `mutex.requestForeground()` and aborts the in-flight
 * generation; this cycle then stops between steps and leaves its input
 * unextracted, so the next dream retries cleanly and chat is never blocked by a
 * full extraction run.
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
      return { ...EMPTY_REPORT, skippedReason: 'mutex_denied' };
    }

    try {
      const pendingMsgs = await this.deps.messages.listUnextracted(personaId, 30);
      if (pendingMsgs.length === 0) {
        return { ...EMPTY_REPORT, skippedReason: 'no_messages' };
      }

      // Chat already requested the model: skip the model swap entirely.
      if (this.yieldToForeground()) {
        return { ...EMPTY_REPORT, skippedReason: 'mutex_denied' };
      }

      // Swap foreground -> background GGUF *under* the background lock. Each
      // engine reload is declared to the mutex so a concurrent chat request
      // waits for it instead of calling stop() on a context being released.
      if (!(await this.prepareBackgroundModel())) {
        return { ...EMPTY_REPORT, skippedReason: 'preempted' };
      }

      const transcript = pendingMsgs.map(m => `${m.role === 'user' ? '用户' : '角色'}: ${m.content}`).join('\n');
      const prompt =
        `<|im_start|>system\n${EXTRACTION_SYSTEM}<|im_end|>\n` +
        `<|im_start|>user\n${transcript}<|im_end|>\n` +
        `<|im_start|>assistant\n<think>\n\n</think>\n\n`;

      let res: Awaited<ReturnType<InferenceEngine['complete']>>;
      try {
        res = await this.deps.engine.complete({
          prompt,
          maxTokens: 384,
          temperature: 0.2,
          jsonSchema: EXTRACTION_JSON_SCHEMA,
        });
      } catch (e) {
        // Chat aborted the generation via engine.stop(); treat that as a yield,
        // not a failure. Genuine inference errors still propagate to the caller.
        if (this.yieldToForeground()) return { ...EMPTY_REPORT, skippedReason: 'preempted' };
        throw e;
      }

      // Never apply a partial extraction after an abort: leave the messages
      // unextracted so the next cycle retries them.
      if (this.yieldToForeground()) return { ...EMPTY_REPORT, skippedReason: 'preempted' };

      const parsed = parseExtraction(res.text);
      // A retry must never reapply mood deltas or memories from a failed batch.
      const applied = await this.deps.db.transaction(async tx => {
        const result = await applyExtraction(
          tx,
          { facts: this.deps.facts, episodic: this.deps.episodic, now: this.deps.now },
          personaId,
          parsed,
        );
        await this.deps.messages.markExtracted(pendingMsgs.map(m => m.id));
        return result;
      });

      // Precompute proactive outreach messages for pending triggers, stopping
      // between triggers if chat arrives.
      let precomputedTriggers = 0;
      const pendingTriggers = await this.deps.triggers.listPending(personaId);
      for (const tr of pendingTriggers.slice(0, 3)) {
        if (this.yieldToForeground()) break;
        let msgRes: Awaited<ReturnType<InferenceEngine['complete']>>;
        try {
          msgRes = await this.deps.engine.complete({
            prompt:
              `<|im_start|>system\n用简短温柔的口吻主动关心用户即将发生或刚结束的事件（不超过40字）。<|im_end|>\n` +
              `<|im_start|>user\n事件线索：${tr.eventSummary}<|im_end|>\n` +
              `<|im_start|>assistant\n<think>\n\n</think>\n\n`,
            maxTokens: 80,
            temperature: 0.7,
          });
        } catch (e) {
          // A chat request can abort this precompute too; extracted facts are
          // already persisted, so stop here and let a later dream retry triggers.
          if (this.yieldToForeground()) break;
          throw e;
        }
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
      // Restore the foreground model before dropping the lock: the next chat
      // may arrive immediately, and a shared engine must never keep the
      // background GGUF resident in the foreground phase. Always release the
      // mutex even if the restore throws, so chat cannot be wedged.
      try {
        await this.releaseBackgroundModel();
      } finally {
        this.deps.mutex.releaseBackground();
      }
    }
  }

  /**
   * Swaps the engine to the background GGUF. Returns false when a chat request
   * arrived before the swap could start, so the foreground model is untouched.
   */
  private async prepareBackgroundModel(): Promise<boolean> {
    if (!this.deps.onPrepareBackgroundModel) return true;
    if (this.yieldToForeground()) return false;
    const settle = this.deps.mutex.beginEngineReload();
    try {
      await this.deps.onPrepareBackgroundModel();
    } finally {
      settle();
    }
    return true;
  }

  /**
   * Restores the foreground GGUF before the mutex is released. Skipped when a
   * chat request is already waiting: it will load the foreground model itself,
   * and reloading here would only delay it.
   */
  private async releaseBackgroundModel(): Promise<void> {
    if (!this.deps.onReleaseBackgroundModel) return;
    if (this.yieldToForeground()) return;
    const settle = this.deps.mutex.beginEngineReload();
    try {
      await this.deps.onReleaseBackgroundModel();
    } finally {
      settle();
    }
  }

  /** True when chat has asked for the model and this cycle should stop. */
  private yieldToForeground(): boolean {
    return this.deps.mutex.foregroundPending;
  }
}
