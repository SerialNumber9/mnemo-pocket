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
import { bindEngineModels, createBackgroundModelHooks, resolveEnginePaths } from '../../platform/engineBinding';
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
  const [tierOverride, setTierOverrideState] = useState<DeviceTier | null>(null);
  const [memoryWarning, setMemoryWarning] = useState(false);
  const [downloads, setDownloads] = useState<ModelDownloadCoordinator | null>(null);
  const [downloadStates, setDownloadStates] = useState<Record<string, DownloadState>>({});
  const [useRealEngine, setUseRealEngine] = useState(false);
  const mountedRef = useRef(true);
  const bindGeneration = useRef(0);

  const mockEngine = useMemo(() => new MockInferenceEngine(), []);
  const realEngine = useMemo(() => new LlamaEngine(), []);
  const engine = useMemo<SwitchingInferenceEngine>(() => new SwitchingInferenceEngine(mockEngine), [mockEngine]);
  const mutex = useMemo(() => new ResourceMutex(), []);
  // Tier is read inside the one-shot init effect through a ref so changing it
  // never tears down the DB, coordinator, stores, orchestrator, or dreamer.
  const tierOverrideRef = useRef<DeviceTier | null>(null);
  const deviceRef = useRef<AndroidDeviceSnapshot | null>(null);
  const coordinatorRef = useRef<ModelDownloadCoordinator | null>(null);
  const orchestratorRef = useRef<ChatOrchestrator | null>(null);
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

  /**
   * Resolves GGUF paths for the active tier and hot-swaps the real engine when a
   * matching download exists. Deliberately touches only engine/tier state: the
   * DB, stores, orchestrator, and download coordinator stay untouched so a tier
   * change never reopens memory core or rebuilds the coordinator.
   */
  const applyTierBinding = useCallback(async (override: DeviceTier | null): Promise<boolean> => {
    const dev = deviceRef.current;
    const coordinator = coordinatorRef.current;
    const tierId = override ?? (dev ? profileDevice(dev).tier : null);
    if (!dev || !coordinator || tierId === null) return false;
    // Never swap the model under an active chat or background extraction; the
    // next explicit tier switch retries with current state.
    if (!mutex.acquireForeground()) return false;
    const generation = ++bindGeneration.current;
    try {
      const tierProfile = TIERS[tierId];
      const paths = resolveEnginePaths(
        coordinator.installed.map(m => m.fileName),
        tierProfile,
      );
      if (!paths.foreground) {
        // Tier whose model is not downloaded: fall back to the mock rather than
        // leaving a stale real model bound to a different tier's n_ctx.
        engine.setTarget(mockEngine);
        setUseRealEngine(false);
        return false;
      }
      try {
        await bindEngineModels(realEngine, paths, dev.modelsDir, {
          ...paths,
          gpu: dev.gpuAccel,
          tier: tierProfile,
          deviceTier: tierId,
        });
        if (!mountedRef.current || generation !== bindGeneration.current) return false;
        engine.setTarget(realEngine);
        // Reloading the model dropped the engine's KV cache; clear the
        // orchestrator's warm marker so the next reply re-loads the snapshot.
        orchestratorRef.current?.invalidateKvWarm();
        setUseRealEngine(true);
        return true;
      } catch {
        // A failed load leaves the real engine unloaded; use the mock instead.
        if (!mountedRef.current || generation !== bindGeneration.current) return false;
        engine.setTarget(mockEngine);
        setUseRealEngine(false);
        return false;
      }
    } finally {
      mutex.releaseForeground();
    }
  }, [engine, mockEngine, realEngine, mutex]);

  useEffect(() => {
    mountedRef.current = true;
    let alive = true;
    (async () => {
      const dev = await getAndroidDeviceInfo();
      if (!alive) return;
      deviceRef.current = dev;
      setDevice(dev);

      const coordinator = new ModelDownloadCoordinator({
        bridge: nativeDownloadBridge,
        modelsDir: dev.modelsDir,
        tier: profileDevice(dev).tier,
      });
      if (!alive) { coordinator.dispose(); return; }
      coordinatorRef.current = coordinator;
      setDownloads(coordinator);
      const unsubscribe = coordinator.subscribe(() => {
        setDownloadStates({ ...coordinator.statesById });
      });
      await coordinator.refresh().catch(() => undefined);
      if (!alive) { unsubscribe(); return; }

      // Bind the initially recommended/overridden tier's model, if installed.
      const realModelsBound = await applyTierBinding(tierOverrideRef.current);
      const initTierId = tierOverrideRef.current ?? profileDevice(dev).tier;
      const paths = resolveEnginePaths(
        coordinator.installed.map(m => m.fileName),
        TIERS[initTierId],
      );
      const bindingOpts = {
        ...paths,
        gpu: dev.gpuAccel,
        tier: TIERS[initTierId],
        deviceTier: initTierId,
      };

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
        // Tier 2/3 may swap to the dedicated background GGUF for a dream; Tier 1
        // shares one model and gets no hooks. Only wire swap hooks once a real
        // GGUF is actually bound, otherwise the mock engine is in use. The
        // orchestrator needs a forward reference because the hooks refresh the
        // orchestrator's KV-warm flag on every reload.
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
          ensureForegroundModel: async () => (await backgroundHooks?.ensureForeground()) ?? false,
        });
        const backgroundHooks =
          realModelsBound && paths.foreground
            ? createBackgroundModelHooks(
                realEngine,
                paths,
                dev.modelsDir,
                bindingOpts,
                () => orchestrator.invalidateKvWarm(),
              )
            : undefined;
        const dreamer = new BackgroundDreamer({
          db,
          messages: msgStore,
          facts,
          episodic,
          triggers,
          engine,
          mutex,
          onPrepareBackgroundModel: backgroundHooks?.prepare,
          onReleaseBackgroundModel: backgroundHooks?.release,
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
        orchestratorRef.current = orchestrator;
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
      mountedRef.current = false;
      appSub.remove();
      trimUnsub();
      autoDreamRef.current?.dispose();
      autoDreamRef.current = null;
      coordinatorRef.current?.dispose();
      coordinatorRef.current = null;
      orchestratorRef.current = null;
      engine.setTarget(mockEngine);
      realEngine.unload().catch(() => undefined);
    };
  }, [applyTierBinding, engine, mockEngine, realEngine, mutex]);

  // Changing the tier only updates tier-derived state and re-resolves engine
  // paths; it never re-runs initialization (no DB reopen, no store rebuild).
  useEffect(() => {
    if (!deviceRef.current) return;
    applyTierBinding(tierOverride).catch(() => undefined);
  }, [tierOverride, applyTierBinding]);

  const setTierOverride = useCallback((t: DeviceTier) => {
    tierOverrideRef.current = t;
    setTierOverrideState(t);
  }, []);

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
