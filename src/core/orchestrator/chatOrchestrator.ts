import type { CompletionResult, InferenceEngine } from '../inference/InferenceEngine';
import { EpisodicStore, type Capsule } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore, type Message } from '../memory/messageStore';
import { moodLabelFromValence, PersonaStore } from '../memory/personaStore';
import { assemblePrompt, budgetFor, estimateTokens } from '../prompt/assembler';
import { compressDroppedTurns } from '../prompt/contextCompressor';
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

/**
 * Thrown when send/regenerate is entered while another generation is still in
 * flight (a stale long-press menu, a double tap). Readable on purpose: the UI
 * surfaces the message verbatim.
 */
const ALREADY_GENERATING_ERROR = 'Already generating a reply';

/**
 * Context window for chat history, in messages inclusive of the pending user
 * turn — the same 20-row window `recent()` used before history became
 * boundary-based.
 */
const HISTORY_WINDOW = 20;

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
  /**
   * Single-flight guard shared by send and regenerate. Set for the whole
   * operation (including the wait for the foreground model) so a stale
   * long-press menu or a double tap cannot start a second generation that
   * would race on the same turn. `stop()` still interrupts the in-flight one.
   */
  private generating = false;

  /** True while a send or regenerate holds the single-flight gate (read-only). */
  get isGenerating(): boolean {
    return this.generating;
  }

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
      /** Optional KV store for persisting rolling compressed context summaries. */
      settings?: {
        get(key: string): Promise<string | null>;
        set(key: string, value: string): Promise<void>;
      };
      /** Enable automatic compression of turns dropped from the sliding window (default true). */
      autoCompress?: boolean;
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

  /** Dynamically updates the active context window when the user changes n_ctx in Model Hub. */
  setNCtx(nCtx: number): void {
    this.deps.nCtx = nCtx;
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
    if (this.generating) throw new Error(ALREADY_GENERATING_ERROR);
    this.generating = true;
    this.stopRequested = false;
    try {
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
    } finally {
      this.generating = false;
    }
  }

  /**
   * Regenerates the assistant reply for the latest user message.
   *
   * The old reply is never deleted up front: it stays in the database until the
   * new text has been produced, then its content is replaced in place (same id
   * and created_at). Any failure — inference error, stop before the first
   * token, no user turn — leaves the original reply untouched.
   */
  async regenerate(assistantMsgId: string, opts: SendOptions = {}): Promise<SendResult> {
    if (this.generating) throw new Error(ALREADY_GENERATING_ERROR);
    this.generating = true;
    this.stopRequested = false;
    try {
      await this.acquireForeground(opts.waitForBackgroundMs ?? DEFAULT_FOREGROUND_WAIT_MS);
      try {
        const target = await this.deps.messages.get(assistantMsgId);
        if (!target || target.role !== 'assistant') {
          throw new Error('Message to regenerate not found');
        }
        // Locate the user turn this reply answered by its position in the DB,
        // not by a fixed recent() window: the UI can long-press any of the last
        // 50 bubbles, so the pair may sit well outside the newest 20 rows.
        const lastUser = await this.deps.messages.lastUserBefore(
          this.deps.personaId,
          target.createdAt,
          target.id,
        );
        if (!lastUser) throw new Error('No user message to regenerate from');
        // Bound history at the old reply: it ends with the user turn being
        // answered, and neither the old reply nor anything newer is included.
        return await this.generateReply(lastUser, opts, target, {
          createdAt: target.createdAt,
          id: target.id,
        });
      } finally {
        this.deps.mutex.releaseForeground();
      }
    } finally {
      this.generating = false;
    }
  }

  async editReply(assistantMsgId: string, newContent: string): Promise<void> {
    const clean = newContent.trim();
    if (!clean) throw new Error('回复内容不能为空');
    const updated = await this.deps.messages.replaceContent(assistantMsgId, clean);
    if (!updated) throw new Error('这条消息已经不在了，修改未保存');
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

  private async generateReply(
    userMsg: Message,
    opts: SendOptions,
    /** When set, the generated text replaces this reply in place instead of appending. */
    replacing?: Message,
    /**
     * Exclusive upper bound for history. Defaults to the pending user message's
     * own key (send: everything before it). Regenerate passes the replaced
     * reply's key so the history ends at the user turn it answered while the
     * old reply and anything newer are left out.
     */
    historyBefore?: { createdAt: number; id: string },
  ): Promise<SendResult> {
    const { personaId, personas, messages, facts, engine, nCtx } = this.deps;
    const persona = (await personas.get(personaId)) ?? (await personas.ensureDefault());
    const boundary = historyBefore ?? { createdAt: userMsg.createdAt, id: userMsg.id };
    // Same 20-message context window as before. A send no longer counts the
    // pending user row toward it (it is excluded by the boundary), so ask for
    // 19 rows; a regenerate's window runs to the old reply and already contains
    // the user turn, so the full 20 would be the same 19 history rows.
    const historyLimit = historyBefore ? HISTORY_WINDOW : HISTORY_WINDOW - 1;

    // 1. Resolve prefetched capsules & valid core profile in parallel
    const [recalled, validFacts, historyRows] = await Promise.all([
      this.prefetcher.resolve(userMsg.content),
      facts.listValid(personaId),
      messages.before(personaId, boundary.createdAt, historyLimit, boundary.id),
    ]);

    const nameFact = validFacts.find(f => f.entity === 'user' && f.attribute === 'name');
    const coreFacts = validFacts
      .filter(f => f !== nameFact)
      .map(f => `${f.entity}.${f.attribute}: ${f.value}${f.causalContext ? ` (${f.causalContext})` : ''}`);

    // History is everything strictly before the boundary. On regenerate the
    // boundary is the old reply, so the target user turn is the last row here;
    // it is passed as the pending user message instead, never twice.
    const history = historyRows
      .filter(m => m.id !== userMsg.id)
      .map(m => ({ role: m.role, content: m.content }));

    const summaryKey = `rolling_summary:${personaId}`;
    const rollingSummary =
      this.deps.autoCompress !== false && this.deps.settings
        ? await this.deps.settings.get(summaryKey).catch(() => null)
        : null;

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
        rollingSummary,
        capsules: recalled.map(c => c.text),
        ambient: opts.ambient ?? { timeOfDay: defaultTimeOfDay() },
        history,
        userMessage: userMsg.content,
      },
      budgetFor(nCtx),
      estimateTokens,
    );

    // 2. Isolate KV state for this persona and load its Zone A snapshot, if any
    if (engine.loaded && this.kvWarmPersonaId !== personaId) {
      // Clear first: when the target persona has no snapshot the load below is
      // skipped, and without this the engine would keep the previous persona's
      // KV context and silently continue from it.
      await engine.clearCache?.().catch(() => undefined);
      if (persona.kvSnapshotPath) {
        await engine.loadSession(persona.kvSnapshotPath).catch(() => undefined);
      }
      // Set even when clear/load failed: a broken snapshot must not make every
      // following reply clear the cache again (that would kill Zone A warm-up).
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
      if (replacing) {
        // Regenerating: a stop discards everything generated, including tokens
        // that already streamed (the UI clears its preview). The old reply was
        // never touched, so the turn is unchanged.
        throw new SendStoppedError();
      }
      if (!acc.trim()) {
        // Nothing streamed: drop the empty turn instead of persisting it.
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
    if (this.stopRequested && replacing) {
      // Regenerating: any stop discards the new text, even a completed one, so
      // the old reply stays exactly as it was.
      throw new SendStoppedError();
    }
    if (!replyText && this.stopRequested) {
      // Stopped before the first token: nothing to keep, so drop the turn too.
      await messages.remove(userMsg.id).catch(() => undefined);
      throw new SendStoppedError();
    }
    if (!replyText && replacing) {
      // Empty completion without a stop is anomalous. Never overwrite a good
      // reply with nothing; fail instead so the old reply stays.
      throw new Error('Model returned an empty reply');
    }
    const assistantMsg = await this.persistReply(replyText, replacing);

    // 5. Auto-compress dropped turns into rolling summary so long chats stay seamless
    if (this.deps.autoCompress !== false && this.deps.settings && assembled.droppedTurns > 0) {
      const dropped = history.slice(0, assembled.droppedTurns);
      const nextSummary = await compressDroppedTurns(engine, rollingSummary, dropped).catch(
        () => null,
      );
      if (nextSummary) {
        await this.deps.settings.set(summaryKey, nextSummary).catch(() => undefined);
      }
    }
    return {
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      recalled,
      ttftMs,
      decodeTps: res.decodeTps,
      ...(this.stopRequested ? { stopped: true } : {}),
    };
  }

  /**
   * Writes the new assistant text. Appends a fresh row for a send; for a
   * regenerate it replaces the old row's content in place so the reply keeps
   * its id and created_at (and the turn never has two assistant messages). The
   * old row is only touched after the new text exists, so a failure at any
   * earlier step leaves it intact.
   */
  private async persistReply(text: string, replacing?: Message): Promise<Message> {
    const { personaId, messages } = this.deps;
    if (!replacing) return messages.append(personaId, 'assistant', text);
    const updated = await messages.replaceContent(replacing.id, text);
    if (updated) return updated;
    // The target row vanished while generating (not possible through the UI,
    // which guards against concurrent actions). Fall back to a fresh row rather
    // than failing the user's regeneration.
    return messages.append(personaId, 'assistant', text);
  }
}
