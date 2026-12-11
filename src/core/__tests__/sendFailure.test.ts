/**
 * Send failure / stop semantics at the orchestrator layer (no UI mocks):
 * - A failed send must not leave a half turn in history, so retrying the same
 *   text ends with exactly one user message.
 * - A user stop keeps the streamed partial reply as the assistant message and
 *   marks the result `stopped`, without surfacing an error.
 * - Stopping before the first token drops the empty turn instead of persisting
 *   an empty assistant reply.
 */
import { migrate } from '../db/schema';
import type {
  CompletionOptions,
  CompletionResult,
  InferenceEngine,
  LoadOptions,
} from '../inference/InferenceEngine';
import { MockInferenceEngine } from '../inference/mockEngine';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
import {
  ChatOrchestrator,
  SendStoppedError,
} from '../orchestrator/chatOrchestrator';
import { ResourceMutex } from '../runtime/resourceMutex';
import { createNodeDriver } from './helpers/nodeDriver';

class StopEngine implements InferenceEngine {
  loaded = true;
  stopped = false;
  /** Number of tokens to stream before holding the completion open for stop(). */
  tokensBeforeStop = 3;
  /** When true, complete() returns whatever streamed instead of rejecting. */
  returnPartialOnStop = false;
  /** Resolves once complete() is parked waiting for stop(). */
  held: Promise<void>;
  private releaseHeld!: () => void;
  private rejectHeld!: (e: Error) => void;
  private holdArmed = false;

  constructor() {
    this.held = new Promise<void>((resolve, reject) => {
      this.releaseHeld = resolve;
      this.rejectHeld = reject;
    });
    // Avoid an unhandled rejection when nobody awaits `held` (the happy path).
    this.held.catch(() => undefined);
  }

  async load(_opts: LoadOptions): Promise<void> {}
  async unload(): Promise<void> {}
  async tokenize(text: string): Promise<number[]> {
    return Array.from(text, ch => ch.codePointAt(0) ?? 0);
  }
  async complete(opts: CompletionOptions): Promise<CompletionResult> {
    this.stopped = false;
    const tokens = ['你', '好', '呀'];
    if (this.tokensBeforeStop === 0) {
      this.holdArmed = true;
      await this.held;
    }
    for (let i = 0; i < tokens.length; i++) {
      if (this.stopped) break;
      opts.onToken?.(tokens[i]);
      if (i === this.tokensBeforeStop - 1) {
        this.holdArmed = true;
        // Park here until stop(), like llama.rn's in-flight completion.
        await this.held;
      }
    }
    if (this.stopped && !this.returnPartialOnStop) {
      throw new Error('aborted by stopCompletion');
    }
    return { text: '', promptTokens: 1, predictedTokens: 1, prefillTps: 1, decodeTps: 1 };
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.releaseHeld();
    this.rejectHeld(new Error('aborted by stopCompletion'));
  }
  async saveSession(_path: string, tokenCount = 0): Promise<number> {
    return tokenCount;
  }
  async loadSession(): Promise<{ tokensLoaded: number }> {
    return { tokensLoaded: 1 };
  }
  /** Resolves once complete() is parked, so a test can call stop() then. */
  async waitHeld(): Promise<void> {
    while (!this.holdArmed) await new Promise(r => setTimeout(r, 0));
  }
}

class ErrorEngine extends StopEngine {
  override async complete(): Promise<CompletionResult> {
    throw new Error('temporary inference error');
  }
}

async function setup(engine: InferenceEngine = new StopEngine()) {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  const personas = new PersonaStore(db);
  await personas.ensureDefault();
  const messages = new MessageStore(db);
  const facts = new FactStore(db);
  const episodic = new EpisodicStore(db, { vec: false });
  const mutex = new ResourceMutex();
  const orchestrator = new ChatOrchestrator({
    personaId: DEFAULT_PERSONA_ID,
    personas,
    messages,
    facts,
    episodic,
    engine,
    mutex,
    nCtx: 4096,
  });
  return { orchestrator, messages, mutex };
}

function roleCounts(messages: Awaited<ReturnType<MessageStore['recent']>>) {
  return {
    user: messages.filter(m => m.role === 'user').length,
    assistant: messages.filter(m => m.role === 'assistant').length,
  };
}

describe('ChatOrchestrator send failure and stop', () => {
  it('removes the user message when the completion fails, so a retry adds exactly one', async () => {
    const { orchestrator, messages } = await setup(new MockInferenceEngine());
    const sendSpy = jest.spyOn(orchestrator, 'send');
    const failing = jest.spyOn(orchestrator as any, 'generateReply').mockRejectedValueOnce(
      new Error('Background extraction is active; retry shortly'),
    );

    await expect(orchestrator.send('你好')).rejects.toThrow(
      'Background extraction is active; retry shortly',
    );
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(await messages.recent(DEFAULT_PERSONA_ID, 10)).toHaveLength(0);

    failing.mockRestore();
    const result = await orchestrator.send('你好');
    expect(result.stopped).toBeUndefined();
    const recent = await messages.recent(DEFAULT_PERSONA_ID, 10);
    expect(roleCounts(recent)).toEqual({ user: 1, assistant: 1 });
    expect(recent[0].content).toBe('你好');
  });

  it('keeps the streamed partial reply on a user stop', async () => {
    const engine = new StopEngine();
    engine.tokensBeforeStop = 2;
    const { orchestrator, messages } = await setup(engine);

    let streamed = '';
    const promise = orchestrator.send('讲个故事', { onToken: p => (streamed = p) });
    await engine.waitHeld();

    await orchestrator.stop();
    const result = await promise;

    expect(result.stopped).toBe(true);
    expect(streamed).toBe('你好');
    expect(result.assistantMessage.content).toBe('你好');
    const recent = await messages.recent(DEFAULT_PERSONA_ID, 10);
    expect(roleCounts(recent)).toEqual({ user: 1, assistant: 1 });
    expect(recent[1].content).toBe('你好');
  });

  it('drops the turn when stopped before the first token', async () => {
    const engine = new StopEngine();
    engine.tokensBeforeStop = 0; // no token: held open immediately
    const { orchestrator, messages } = await setup(engine);

    const promise = orchestrator.send('讲个故事');
    await engine.waitHeld();

    await orchestrator.stop();
    await expect(promise).rejects.toBeInstanceOf(SendStoppedError);
    expect(await messages.recent(DEFAULT_PERSONA_ID, 10)).toHaveLength(0);
  });

  it('does not misreport a genuine error as a user stop', async () => {
    // A failure from complete() with no stop request must reject like a normal
    // error and drop the half-written turn.
    const { orchestrator, messages } = await setup(new ErrorEngine());

    await expect(orchestrator.send('你好')).rejects.toThrow('temporary inference error');
    expect(await messages.recent(DEFAULT_PERSONA_ID, 10)).toHaveLength(0);
  });
});
