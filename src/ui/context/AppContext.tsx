import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { profileDevice, rssBudgetBytes, TIERS, type DeviceTier, type TierProfile } from '../../core/device/tiers';
import { AutoDreamScheduler } from '../../core/extraction/autoDream';
import { BackgroundDreamer, type DreamReport } from '../../core/extraction/dreamer';
import type { InferenceEngine } from '../../core/inference/InferenceEngine';
import { MockInferenceEngine } from '../../core/inference/mockEngine';
import { SwitchingInferenceEngine } from '../../core/inference/switchingEngine';
import { EpisodicStore } from '../../core/memory/episodicStore';
import { FactStore, type FactNode } from '../../core/memory/factStore';
import { MessageStore, type Message } from '../../core/memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore, type Persona } from '../../core/memory/personaStore';
import { TriggerStore } from '../../core/memory/triggerStore';
import { ChatOrchestrator } from '../../core/orchestrator/chatOrchestrator';
import { ResourceMutex } from '../../core/runtime/resourceMutex';
import { getAndroidDeviceInfo, getAndroidPowerState, subscribeTrimMemory, type AndroidDeviceSnapshot } from '../../platform/androidDevice';
import { bindEngineModels, resolveEnginePaths } from '../../platform/engineBinding';
import { LlamaEngine } from '../../platform/llamaEngine';
import { nativeDownloadBridge } from '../../platform/modelDownloadBridge';
import { ModelDownloadCoordinator, type DownloadState } from '../../platform/modelDownload';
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
  downloads: ModelDownloadCoordinator | null;
  downloadStates: Record<string, DownloadState>;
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
  const [downloads, setDownloads] = useState<ModelDownloadCoordinator | null>(null);
  const [downloadStates, setDownloadStates] = useState<Record<string, DownloadState>>({});
  const [useRealEngine, setUseRealEngine] = useState(false);

  const mockEngine = useMemo(() => new MockInferenceEngine(), []);
  const realEngine = useMemo(() => new LlamaEngine(), []);
  const engine = useMemo<SwitchingInferenceEngine>(() => new SwitchingInferenceEngine(mockEngine), [mockEngine]);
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

  // Auto-dream reads the current persona through a ref so a scheduler created
  // once per store set always sees the latest persona without resubscribing.
  const personaIdRef = useRef<string | null>(null);
  useEffect(() => {
    personaIdRef.current = persona?.id ?? null;
  }, [persona]);

  const autoDreamRef = useRef<AutoDreamScheduler | null>(null);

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
    let coordinator: ModelDownloadCoordinator | null = null;
    (async () => {
      const dev = await getAndroidDeviceInfo();
      if (!alive) return;
      setDevice(dev);

      coordinator = new ModelDownloadCoordinator({
        bridge: nativeDownloadBridge,
        modelsDir: dev.modelsDir,
        tier: profileDevice(dev).tier,
      });
      if (!alive) { coordinator.dispose(); return; }
      setDownloads(coordinator);
      const unsubscribe = coordinator.subscribe(() => {
        setDownloadStates({ ...coordinator!.statesById });
      });
      await coordinator.refresh().catch(() => undefined);

      const paths = resolveEnginePaths(
        coordinator.installed.map(m => m.fileName),
        TIERS[tierOverride ?? profileDevice(dev).tier],
      );
      if (paths.foreground && mutex.acquireForeground()) {
        try {
          await bindEngineModels(realEngine, paths, dev.modelsDir, {
            ...paths,
            gpu: dev.gpuAccel,
            tier: TIERS[tierOverride ?? profileDevice(dev).tier],
            deviceTier: tierOverride ?? profileDevice(dev).tier,
          });
          engine.setTarget(realEngine);
          if (alive) setUseRealEngine(true);
        } catch {
          // Keep the mock engine when a downloaded file is missing or unusable.
        } finally {
          mutex.releaseForeground();
        }
      }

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
        if (!alive) return;
        // Automatic background extraction: timer only, still gated by the
        // dreamer's ResourceMutex (grace period + power) and yielding to chat.
        autoDreamRef.current?.dispose();
        autoDreamRef.current = new AutoDreamScheduler({
          mutex,
          dreamer,
          getPowerState: getAndroidPowerState,
          getPersonaId: () => personaIdRef.current,
          stopInFlight: () => {
            engine.stop().catch(() => undefined);
          },
          logError: (message, error) => {
            if (__DEV__) console.warn(message, error);
          },
        });
        setStores({ personas, messages: msgStore, facts, episodic, triggers, dreamer, orchestrator });
      } catch {
        // Fallback for non-native environments (e.g. Jest render test)
      } finally {
        unsubscribe();
        if (alive) setReady(true);
      }
    })();

    const appSub = AppState.addEventListener('change', s => {
      mutex.setPhase(s === 'active' ? 'active' : s === 'background' ? 'background' : 'inactive');
      autoDreamRef.current?.handleAppState(s);
    });
    const trimUnsub = subscribeTrimMemory(() => {
      setMemoryWarning(true);
      mutex.onMemoryWarning();
      autoDreamRef.current?.onTrimMemory();
      engine.stop().catch(() => undefined);
    });

    return () => {
      alive = false;
      appSub.remove();
      trimUnsub();
      autoDreamRef.current?.dispose();
      autoDreamRef.current = null;
      coordinator?.dispose();
      engine.setTarget(mockEngine);
      realEngine.unload().catch(() => undefined);
    };
  }, [engine, mockEngine, realEngine, mutex, tierOverride]);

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
    usingMockEngine: !useRealEngine,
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
    downloads,
    downloadStates,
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
