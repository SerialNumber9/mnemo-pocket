/**
 * KV isolation between personas.
 *
 * ChatOrchestrator caches `kvWarmPersonaId` so a warm conversation does not
 * reload its Zone A snapshot on every reply. Before personas could be switched,
 * a target persona without a snapshot skipped the whole load block and the
 * engine silently kept the previous persona's KV. These tests pin down:
 *  - same persona → no clearCache at all (Zone A warm-up is not defeated);
 *  - persona change → exactly one clearCache, before the snapshot load of the
 *    new persona and before its reply;
 *  - persona without a snapshot → clearCache and no loadSession;
 *  - an empty or failed loadSession still marks the persona warm;
 *  - a failed saveSession leaves the persona warm and the snapshot retryable.
 */
import { migrate } from '../db/schema';
import type { InferenceEngine } from '../inference/InferenceEngine';
import { MockInferenceEngine } from '../inference/mockEngine';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { PersonaStore } from '../memory/personaStore';
import { ChatOrchestrator } from '../orchestrator/chatOrchestrator';
import { ResourceMutex } from '../runtime/resourceMutex';
import { createNodeDriver } from './helpers/nodeDriver';

/** Records clearCache/loadSession calls in one ordered log. */
class TrackingEngine extends MockInferenceEngine {
  readonly calls: string[] = [];
  loads: string[] = [];
  failLoad = false;
  tokensLoaded = 64;

  async clearCache(): Promise<void> {
    this.calls.push('clearCache');
  }

  async loadSession(path: string): Promise<{ tokensLoaded: number }> {
    this.calls.push(`loadSession:${path}`);
    if (this.failLoad) throw new Error('snapshot unreadable');
    this.loads.push(path);
    return { tokensLoaded: this.tokensLoaded };
  }
}

async function setup() {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  const personas = new PersonaStore(db);
  const messages = new MessageStore(db);
  const facts = new FactStore(db);
  const episodic = new EpisodicStore(db, { vec: false });
  const engine = new TrackingEngine();

  const make = (personaId: string) =>
    new ChatOrchestrator({
      personaId,
      personas,
      messages,
      facts,
      episodic,
      engine: engine as InferenceEngine,
      mutex: new ResourceMutex(),
      nCtx: 4096,
      snapshotDir: '/tmp/kv',
    });

  return { db, personas, messages, engine, make };
}

describe('ChatOrchestrator KV isolation across personas', () => {
  it('same persona: clearCache 0 times, loadSession only on the first reply', async () => {
    const { personas, engine, make } = await setup();
    await personas.create({ id: 'p1', name: 'One', baseSystemPrompt: 'a' });
    // Give the persona a snapshot so the first reply takes the load path.
    await personas.setKvSnapshotPath('p1', '/tmp/kv/p1.bin');
    const orchestrator = make('p1');

    await orchestrator.send('你好');
    expect(engine.calls).toEqual(['clearCache', 'loadSession:/tmp/kv/p1.bin']);

    // Second reply: same persona, so the block is skipped entirely.
    await orchestrator.send('今天有点累');
    expect(engine.calls).toEqual(['clearCache', 'loadSession:/tmp/kv/p1.bin']);
  });

  it('switching from A (snapshot) to B clears KV after A was warm and before B replies', async () => {
    const { personas, engine, make } = await setup();
    await personas.create({ id: 'A', name: 'A', baseSystemPrompt: 'a' });
    await personas.create({ id: 'B', name: 'B', baseSystemPrompt: 'b' });
    await personas.setKvSnapshotPath('A', '/tmp/kv/A.bin');

    const a = make('A');
    await a.send('A 的第一句');
    expect(engine.calls).toEqual(['clearCache', 'loadSession:/tmp/kv/A.bin']);

    // A new orchestrator per persona mirrors a switch: the new one starts cold.
    const b = make('B');
    await b.send('B 的第一句');
    expect(engine.calls).toEqual([
      'clearCache',
      'loadSession:/tmp/kv/A.bin',
      'clearCache', // after A's turn, before B's reply
    ]);
    expect(engine.calls.filter(c => c === 'clearCache')).toHaveLength(2);
  });

  it('switching to a persona without a snapshot clears KV but loads nothing', async () => {
    const { personas, engine, make } = await setup();
    await personas.create({ id: 'A', name: 'A', baseSystemPrompt: 'a' });
    await personas.create({ id: 'C', name: 'C', baseSystemPrompt: 'c' });
    await personas.setKvSnapshotPath('A', '/tmp/kv/A.bin');

    await make('A').send('hello A');
    engine.calls.length = 0;
    engine.loads.length = 0;

    await make('C').send('hello C');
    expect(engine.calls).toEqual(['clearCache']);
    expect(engine.loads).toEqual([]);
  });

  it('marks the persona warm even when loadSession restores zero tokens', async () => {
    const { personas, engine, make } = await setup();
    await personas.create({ id: 'A', name: 'A', baseSystemPrompt: 'a' });
    await personas.setKvSnapshotPath('A', '/tmp/kv/empty.bin');
    engine.tokensLoaded = 0;
    const saveSession = jest.spyOn(engine, 'saveSession');
    const orchestrator = make('A');

    await orchestrator.send('first');
    expect(engine.calls).toEqual(['clearCache', 'loadSession:/tmp/kv/empty.bin']);
    expect(orchestrator).toHaveProperty('kvWarmPersonaId', 'A');

    // Warm tracks the active persona, regardless of how many tokens were restored.
    await orchestrator.send('second');
    expect(engine.calls).toEqual(['clearCache', 'loadSession:/tmp/kv/empty.bin']);
    expect(saveSession).not.toHaveBeenCalled();
  });

  it('keeps the persona warm after a rejected saveSession and retries the save on the next reply', async () => {
    const { personas, engine, make } = await setup();
    await personas.create({ id: 'A', name: 'A', baseSystemPrompt: 'a' });
    const orchestrator = make('A');
    const saveSession = jest.spyOn(engine, 'saveSession').mockRejectedValueOnce(new Error('disk full'));
    jest.spyOn(engine, 'tokenize').mockResolvedValue([7, 8, 9]);

    const first = await orchestrator.send('first');
    expect(first.assistantMessage.content).toBeTruthy();
    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(saveSession).toHaveBeenCalledWith('/tmp/kv/kv_A.bin', 3);
    expect((await personas.get('A'))?.kvSnapshotPath).toBeNull();
    expect(orchestrator).toHaveProperty('kvWarmPersonaId', 'A');

    await orchestrator.send('second');
    expect(engine.calls).toEqual(['clearCache']);
    expect(saveSession).toHaveBeenCalledTimes(2);
    expect((await personas.get('A'))?.kvSnapshotPath).toBe('/tmp/kv/kv_A.bin');
  });

  it('a failed loadSession still marks the persona warm: the next reply does not clear again', async () => {
    const { personas, engine, make } = await setup();
    await personas.create({ id: 'A', name: 'A', baseSystemPrompt: 'a' });
    await personas.setKvSnapshotPath('A', '/tmp/kv/broken.bin');
    engine.failLoad = true;
    const orchestrator = make('A');

    await orchestrator.send('first');
    expect(engine.calls).toEqual(['clearCache', 'loadSession:/tmp/kv/broken.bin']);

    await orchestrator.send('second');
    // Still exactly one clearCache: the warm marker was set despite the error.
    expect(engine.calls.filter(c => c === 'clearCache')).toHaveLength(1);
    expect(engine.calls).toEqual(['clearCache', 'loadSession:/tmp/kv/broken.bin']);
  });
});
