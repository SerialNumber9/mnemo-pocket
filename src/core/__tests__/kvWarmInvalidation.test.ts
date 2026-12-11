/**
 * Core-layer contract for KV warm-state invalidation.
 *
 * Reloading the engine with a different model (e.g. after a tier switch) drops
 * the llama KV cache. ChatOrchestrator caches `kvWarmPersonaId` so it does not
 * re-load the Zone A snapshot on every reply; that marker must be cleared when
 * the engine reloads, otherwise the next reply skips loadSession against a
 * warm-but-actually-empty KV state.
 */
import { migrate } from '../db/schema';
import { MockInferenceEngine } from '../inference/mockEngine';
import { EpisodicStore } from '../memory/episodicStore';
import { FactStore } from '../memory/factStore';
import { MessageStore } from '../memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../memory/personaStore';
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
  const engine = new MockInferenceEngine();
  const loadSession = jest.spyOn(engine, 'loadSession');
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
  return { engine, personas, orchestrator, loadSession };
}

describe('ChatOrchestrator.invalidateKvWarm', () => {
  it('clears the warm marker so the next reply re-loads the KV snapshot', async () => {
    const { personas, orchestrator, loadSession } = await setup();

    // First reply: no snapshot yet, so it is saved and the persona turns warm.
    await orchestrator.send('你好，我叫小满');
    const persona = await personas.get(DEFAULT_PERSONA_ID);
    expect(persona?.kvSnapshotPath).toBe(`/tmp/kv/kv_${DEFAULT_PERSONA_ID}.bin`);

    // Warm now: a second reply reuses the loaded KV, no loadSession call.
    await orchestrator.send('今天有点累');
    expect(loadSession).not.toHaveBeenCalled();

    // Simulate an engine reload (tier switch): invalidate the warm marker.
    orchestrator.invalidateKvWarm();
    expect((orchestrator as unknown as { kvWarmPersonaId: string | null }).kvWarmPersonaId).toBeNull();

    // The next reply must try to load the snapshot again.
    await orchestrator.send('我们继续聊');
    expect(loadSession).toHaveBeenCalledTimes(1);
    expect(loadSession).toHaveBeenCalledWith(persona!.kvSnapshotPath);
  });

  it('is safe to call before any generation has warmed the engine', async () => {
    const { orchestrator, loadSession } = await setup();
    expect(() => orchestrator.invalidateKvWarm()).not.toThrow();
    await orchestrator.send('第一次对话');
    // No snapshot existed before the first reply, so nothing to load.
    expect(loadSession).not.toHaveBeenCalled();
  });
});
