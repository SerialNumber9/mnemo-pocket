import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { profileDevice, rssBudgetBytes, TIERS, type DeviceTier, type TierProfile } from '../../core/device/tiers';
import { BackgroundDreamer, type DreamReport } from '../../core/extraction/dreamer';
import type { InferenceEngine } from '../../core/inference/InferenceEngine';
import { MockInferenceEngine } from '../../core/inference/mockEngine';
import { EpisodicStore } from '../../core/memory/episodicStore';
import { FactStore, type FactNode } from '../../core/memory/factStore';
import { MessageStore, type Message } from '../../core/memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore, type Persona } from '../../core/memory/personaStore';
import { TriggerStore } from '../../core/memory/triggerStore';
import { ChatOrchestrator } from '../../core/orchestrator/chatOrchestrator';
import { ResourceMutex } from '../../core/runtime/resourceMutex';
import {
  getAndroidDeviceInfo,
  getAndroidPowerState,
  subscribeTrimMemory,
  type AndroidDeviceSnapshot,
} from '../../platform/androidDevice';
import { openMemoryCore } from '../../platform/opSqliteDriver';

export interface AppRuntime {
  ready: boolean;
  usingMockEngine: boolean;
  persona: Persona | null;
  messages: Message[];
  validFacts: FactNode[];
  device: AndroidDeviceSnapshot | null;
  tier: TierProfile;
  recommendedTier: DeviceTier;
  memoryHealthy: boolean;
  orchestrator: ChatOrchestrator | null;
  facts: FactStore | null;
  engine: InferenceEngine;
  setTierOverride: (t: DeviceTier) => void;
  refreshState: () => Promise<void>;
  runDreamNow: () => Promise<DreamReport | null>;
}

const Ctx = createContext<AppRuntime | null>(null);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [persona, setPersona] = useState<Persona | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [validFacts, setValidFacts] = useState<FactNode[]>([]);
  const [device, setDevice] = useState<AndroidDeviceSnapshot | null>(null);
  const [tierOverride, setTierOverride] = useState<DeviceTier | null>(null);
  const [memoryWarning, setMemoryWarning] = useState(false);

  const engine = useMemo<InferenceEngine>(() => new MockInferenceEngine(), []);
  const mutex = useMemo(() => new ResourceMutex(), []);
  const [stores, setStores] = useState<{
    personas: PersonaStore;
    messages: MessageStore;
    facts: FactStore;
    episodic: EpisodicStore;
    triggers: TriggerStore;
    dreamer: BackgroundDreamer;
    orchestrator: ChatOrchestrator;
  } | null>(null);

  const recommendedTier = useMemo<DeviceTier>(
    () => (device ? profileDevice(device).tier : 2),
    [device],
  );
  const tier = TIERS[tierOverride ?? recommendedTier];

  const refreshState = useCallback(async () => {
    if (!stores) return;
    const [p, msgs, vf] = await Promise.all([
      stores.personas.get(DEFAULT_PERSONA_ID),
      stores.messages.recent(DEFAULT_PERSONA_ID, 50),
      stores.facts.listValid(DEFAULT_PERSONA_ID),
    ]);
    setPersona(p);
    setMessages(msgs);
    setValidFacts(vf);
  }, [stores]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const dev = await getAndroidDeviceInfo();
      if (!alive) return;
      setDevice(dev);

      try {
        const db = await openMemoryCore();
        if (!alive) return;
        const personas = new PersonaStore(db);
        const msgStore = new MessageStore(db);
        const facts = new FactStore(db);
        const episodic = new EpisodicStore(db, { vec: false });
        const triggers = new TriggerStore(db);
        await personas.ensureDefault();

        const prof = profileDevice(dev);
        const orchestrator = new ChatOrchestrator({
          personaId: DEFAULT_PERSONA_ID,
          personas,
          messages: msgStore,
          facts,
          episodic,
          engine,
          mutex,
          nCtx: prof.nCtx,
          snapshotDir: dev.snapshotsDir,
        });
        const dreamer = new BackgroundDreamer({
          db,
          messages: msgStore,
          facts,
          episodic,
          triggers,
          engine,
          mutex,
        });
        setStores({ personas, messages: msgStore, facts, episodic, triggers, dreamer, orchestrator });
      } catch {
        // Fallback for non-native environments (e.g. Jest render test)
      } finally {
        if (alive) setReady(true);
      }
    })();

    const appSub = AppState.addEventListener('change', s => {
      mutex.setPhase(s === 'active' ? 'active' : s === 'background' ? 'background' : 'inactive');
    });
    const trimUnsub = subscribeTrimMemory(() => {
      setMemoryWarning(true);
      mutex.onMemoryWarning();
      engine.stop().catch(() => undefined);
    });

    return () => {
      alive = false;
      appSub.remove();
      trimUnsub();
    };
  }, [engine, mutex]);

  useEffect(() => {
    if (stores) refreshState();
  }, [stores, refreshState]);

  const runDreamNow = useCallback(async () => {
    if (!stores) return null;
    const power = await getAndroidPowerState();
    const report = await stores.dreamer.run(DEFAULT_PERSONA_ID, power, { force: true });
    await refreshState();
    return report;
  }, [stores, refreshState]);

  const memoryHealthy = !memoryWarning && (!device || device.rssBytes < rssBudgetBytes(device));

  const value: AppRuntime = {
    ready,
    usingMockEngine: true,
    persona,
    messages,
    validFacts,
    device,
    tier,
    recommendedTier,
    memoryHealthy,
    orchestrator: stores?.orchestrator ?? null,
    facts: stores?.facts ?? null,
    engine,
    setTierOverride,
    refreshState,
    runDreamNow,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppRuntime {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp must be used inside AppProvider');
  return v;
}
