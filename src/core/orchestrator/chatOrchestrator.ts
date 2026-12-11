import type { CompletionResult, InferenceEngine } from '../inference/InferenceEngine';
import { EpisodicStore, type Capsule } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore, type Message } from '../memory/messageStore';
import { moodLabelFromValence, PersonaStore } from '../memory/personaStore';
import { assemblePrompt, budgetFor, estimateTokens } from '../prompt/assembler';
import { ResourceMutex } from '../runtime/resourceMutex';
import { Prefetcher } from './prefetcher';

export interface SendOptions {
  onToken?: (partial: string, delta: string) => void;
  ambient?: { timeOfDay: string; weatherOrActivity?: string };
  /** Maximum time to wait for a background dream to yield. Defaults to 2s. */
  waitForBackgroundMs?: number;
}

export interface SendResult {
  userMessage: Message;
  assistantMessage: Message;
  recalled: Capsule[];
  ttftMs: number;
  decodeTps: number;
  /** True when the user pressed stop: the reply is the partial streamed text. */
  stopped?: boolean;
}

/**
 * Thrown when the user stops a send before any token arrived. There is nothing
 * to persist, but the UI must not render this as a failure.
 */
export class SendStoppedError extends Error {
  constructor() {
    super('Generation stopped');
    this.name = 'SendStoppedError';
  }
}

const DEFAULT_FOREGROUND_WAIT_MS = 2000;
/**
 * Upper bound on waiting for a background model reload to stop touching the
 * engine. Loading a 2B/4B GGUF can take a few seconds; a hung native load would
 * otherwise hang chat forever. Past this the engine is treated as occupied and
 * chat fails fast with the retry error instead of hanging the UI.
 */
export const DEFAULT_SWAP_WAIT_CAP_MS = 15000;

/** Thrown when chat cannot take the engine in time; the UI retries shortly. */
const BACKGROUND_BUSY_ERROR = 'Background extraction is active; retry shortly';

function defaultTimeOfDay(now = new Date()): string {
  const h = now.getHours();
  if (h < 6) return '凌晨';
  if (h < 11) return '上午';
  if (h < 14) return '中午';
  if (h < 18) return '下午';
  if (h < 22) return '晚上';
  return '深夜';
}

/**
 * Core foreground chat orchestrator (M2):
 *  - 300ms input lookahead prefetcher
 *  - KV snapshot load/save for Zone A static prefix
 *  - Token-budgeted ChatML assembly + streaming completion
 *  - Regenerate / edit / pin-as-important actions
 */
export class ChatOrchestrator {
  private prefetcher: Prefetcher<Capsule[]>;
  private kvWarmPersonaId: string | null = null;
  /**
   * True once the user pressed stop for the current send/regenerate. Used to
   * tell a user-initiated abort (which keeps the streamed prefix as the reply)
   * apart from a genuine inference error (which propagates to the UI).
   */
  private stopRequested = false;

  constructor(
    private deps: {
      personaId: string;
      personas: PersonaStore;
      messages: MessageStore;
      facts: FactStore;
      episodic: EpisodicStore;
      engine: InferenceEngine;
      mutex: ResourceMutex;
      nCtx: number;
      snapshotDir?: string;
      /**
       * Reloads the foreground GGUF if the engine is currently running the
       * background model. Called after taking the mutex when a dream yielded
       * before restoring the foreground. Returns true when it reloaded.
       */
      ensureForegroundModel?: () => Promise<boolean>;
      /** Upper bound for waiting on a background engine reload. Defaults to 15s. */
      swapWaitCapMs?: number;
    },
  ) {
    this.prefetcher = new Prefetcher(q => this.deps.episodic.recall(this.deps.personaId, q, 3), 300);
  }

  onInputChange(text: string): void {
    this.prefetcher.onInput(text);
  }

  /**
   * Mark the loaded KV state as no longer matching the warm persona. The engine
   * was (re)loaded with a different model or tier, so cached KV is gone and the
   * next generation must re-load the persona's Zone A snapshot, if any.
   */
  invalidateKvWarm(): void {
    this.kvWarmPersonaId = null;
  }

  /**
   * Takes the foreground model. When a background dream holds it, request a
   * yield, wait briefly, then abort the dream's in-flight generation: the
   * dreamer aborts between steps and releases the mutex, so chat loses no more
   * than the current inference.
   *
   * A Tier 2/3 dream swaps the engine to a background GGUF under the mutex. We
   * must not call engine.stop() while that reload is in progress (the context
   * is being released), and the reload legitimately outlasts the default 2s
   * wait, so the deadline only starts once the swap has settled. The swap wait
   * itself is bounded: a hung native load fails chat fast instead of hanging it.
   */
  private async acquireForeground(waitMs: number): Promise<void> {
    const { mutex, engine } = this.deps;
    if (mutex.acquireForeground()) {
      await this.ensureForegroundModel();
      return;
    }

    const swapWaitCapMs = this.deps.swapWaitCapMs ?? DEFAULT_SWAP_WAIT_CAP_MS;
    mutex.requestForeground();
    // Do not stop() a context that is being released, and do not spend the
    // wait budget on a background model reload: wait for the reload to settle,
    // then (only if the dream has not yielded yet) abort the in-flight dream.
    // The dreamer checks the pending request synchronously before each reload,
    // so a reload cannot start between that check and its declaration.
    if (!(await mutex.waitForBackgroundModelSwapWithin(swapWaitCapMs))) {
      mutex.clearForegroundRequest();
      throw new Error(BACKGROUND_BUSY_ERROR);
    }
    engine.stop().catch(() => undefined); // abort the dream's in-flight completion
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
      // A dream that yields right before restoring its foreground model leaves
      // the background GGUF loaded; reload the foreground before chatting.
      if (mutex.acquireForeground()) {
        await this.ensureForegroundModel();
        return;
      }
      if (mutex.backgroundModelSwapPending) {
        // Bound how long a single reload may delay the loop too; a hung load
        // past the cap means background is effectively stuck on the engine.
        const remaining = Math.max(1, deadline - Date.now());
        if (!(await mutex.waitForBackgroundModelSwapWithin(Math.min(swapWaitCapMs, remaining)))) {
          mutex.clearForegroundRequest();
          throw new Error(BACKGROUND_BUSY_ERROR);
        }
      }
    }
    mutex.clearForegroundRequest();
    throw new Error(BACKGROUND_BUSY_ERROR);
  }

  /** Restores the foreground model if a dream yielded before its restore. */
  private async ensureForegroundModel(): Promise<void> {
    const reloaded = await this.deps.ensureForegroundModel?.();
    if (reloaded) this.invalidateKvWarm();
  }

  async send(text: string, opts: SendOptions = {}): Promise<SendResult> {
    const clean = text.trim();
    if (!clean) throw new Error('Empty message');
    this.stopRequested = false;
    await this.acquireForeground(opts.waitForBackgroundMs ?? DEFAULT_FOREGROUND_WAIT_MS);
    if (this.stopRequested) {
      // Stopped while still waiting for the model: nothing was written.
      this.deps.mutex.releaseForeground();
      throw new SendStoppedError();
    }

    const userMsg = await this.deps.messages.append(this.deps.personaId, 'user', clean);
    try {
      return await this.generateReply(userMsg, opts);
    } catch (e) {
      // Stopping is not a failure: keep the user's turn so history reflects
      // what was actually said, and let the UI suppress the error.
      if (e instanceof SendStoppedError) throw e;
      // A failed send must not leave a half turn in history: drop the user
      // message just appended so a retry re-sends the same text and ends with
      // exactly one user turn, not two.
      await this.deps.messages.remove(userMsg.id).catch(() => undefined);
      throw e;
    } finally {
      this.deps.mutex.releaseForeground();
    }
  }

  /** Regenerates the assistant reply for the latest user message. */
  async regenerate(assistantMsgId: string, opts: SendOptions = {}): Promise<SendResult> {
    this.stopRequested = false;
    await this.acquireForeground(opts.waitForBackgroundMs ?? DEFAULT_FOREGROUND_WAIT_MS);
    try {
      await this.deps.messages.remove(assistantMsgId);
      const recent = await this.deps.messages.recent(this.deps.personaId, 20);
      const lastUser = [...recent].reverse().find(m => m.role === 'user');
      if (!lastUser) throw new Error('No user message to regenerate from');
      return await this.generateReply(lastUser, opts);
    } finally {
      this.deps.mutex.releaseForeground();
    }
  }

  async editReply(assistantMsgId: string, newContent: string): Promise<void> {
    await this.deps.messages.updateContent(assistantMsgId, newContent.trim());
  }

  /** Spec §7: long-press bubble → pin as important memory (365-day half-life). */
  async pinMessageAsMemory(content: string): Promise<string> {
    return this.deps.episodic.add(this.deps.personaId, {
      capsule: content.trim().slice(0, 120),
      rawSnippet: content,
      importance: 1.0,
      halfLifeDays: 365,
    });
  }

  async stop(): Promise<void> {
    // Mark the abort first: some engines reject the in-flight completion when
    // stopped, and generateReply must treat that as a user stop, not an error.
    this.stopRequested = true;
    await this.deps.engine.stop();
  }

  dispose(): void {
    this.prefetcher.dispose();
  }

  private async generateReply(userMsg: Message, opts: SendOptions): Promise<SendResult> {
    const { personaId, personas, messages, facts, engine, nCtx } = this.deps;
    const persona = (await personas.get(personaId)) ?? (await personas.ensureDefault());

    // 1. Resolve prefetched capsules & valid core profile in parallel
    const [recalled, validFacts, recent] = await Promise.all([
      this.prefetcher.resolve(userMsg.content),
      facts.listValid(personaId),
      messages.recent(personaId, 20),
    ]);

    const nameFact = validFacts.find(f => f.entity === 'user' && f.attribute === 'name');
    const coreFacts = validFacts
      .filter(f => f !== nameFact)
      .map(f => `${f.entity}.${f.attribute}: ${f.value}${f.causalContext ? ` (${f.causalContext})` : ''}`);

    // Exclude the pending user message from history
    const history = recent
      .filter(m => m.id !== userMsg.id)
      .map(m => ({ role: m.role, content: m.content }));

    const assembled = assemblePrompt(
      {
        persona: {
          baseSystemPrompt: persona.baseSystemPrompt,
          intimacy: persona.intimacy,
          moodLabel: moodLabelFromValence(persona.moodValence),
          unresolvedThought: persona.unresolvedThought,
        },
        userName: nameFact?.value ?? '你',
        coreFacts,
        capsules: recalled.map(c => c.text),
        ambient: opts.ambient ?? { timeOfDay: defaultTimeOfDay() },
        history,
        userMessage: userMsg.content,
      },
      budgetFor(nCtx),
      estimateTokens,
    );

    // 2. Try loading Zone A KV snapshot on cold start
    if (engine.loaded && this.kvWarmPersonaId !== personaId && persona.kvSnapshotPath) {
      await engine.loadSession(persona.kvSnapshotPath).catch(() => undefined);
      this.kvWarmPersonaId = personaId;
    }

    // 3. Stream completion
    const t0 = Date.now();
    let ttftMs = 0;
    let acc = '';
    let res: CompletionResult;
    try {
      res = await engine.complete({
        prompt: assembled.prompt,
        maxTokens: assembled.maxOutput,
        onToken: tok => {
          if (!ttftMs) ttftMs = Date.now() - t0;
          acc += tok;
          opts.onToken?.(acc, tok);
        },
      });
    } catch (e) {
      // The user pressed stop and the engine rejected instead of returning the
      // partial text. Keep what streamed; the user's turn stays in history.
      if (!this.stopRequested) throw e;
      if (!acc.trim()) {
        await messages.remove(userMsg.id).catch(() => undefined);
        throw new SendStoppedError();
      }
      const partial = await messages.append(personaId, 'assistant', acc.trim());
      return {
        userMessage: userMsg,
        assistantMessage: partial,
        recalled,
        ttftMs: ttftMs || Date.now() - t0,
        decodeTps: 0,
        stopped: true,
      };
    }
    if (!ttftMs) ttftMs = Date.now() - t0;

    // 4. Persist Zone A KV snapshot once if configured and not yet saved
    if (engine.loaded && this.deps.snapshotDir && !persona.kvSnapshotPath) {
      const snapPath = `${this.deps.snapshotDir}/kv_${personaId}.bin`;
      const prefixTokens = (await engine.tokenize(assembled.staticPrefix)).length;
      await engine
        .saveSession(snapPath, prefixTokens)
        .then(() => personas.setKvSnapshotPath(personaId, snapPath))
        .catch(() => undefined);
      this.kvWarmPersonaId = personaId;
    }

    const replyText = (res.text || acc).trim();
    if (!replyText && this.stopRequested) {
      // Stopped before the first token: nothing to keep, so drop the turn too.
      await messages.remove(userMsg.id).catch(() => undefined);
      throw new SendStoppedError();
    }
    const assistantMsg = await messages.append(personaId, 'assistant', replyText);
    return {
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      recalled,
      ttftMs,
      decodeTps: res.decodeTps,
      ...(this.stopRequested ? { stopped: true } : {}),
    };
  }
}
