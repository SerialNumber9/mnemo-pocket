import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { EMBEDDER_RSS_BYTES, isMemoryHealthy, profileDevice, TIERS, type DeviceTier, type TierProfile } from '../../core/device/tiers';
import { AutoDreamScheduler } from '../../core/extraction/autoDream';
import { BackgroundDreamer, EMPTY_REPORT, type DreamReport } from '../../core/extraction/dreamer';
import { ForegroundDrain } from '../../core/extraction/foregroundDrain';
import type { InferenceEngine } from '../../core/inference/InferenceEngine';
import { MockInferenceEngine } from '../../core/inference/mockEngine';
import { SwitchingInferenceEngine } from '../../core/inference/switchingEngine';
import { EpisodicStore } from '../../core/memory/episodicStore';
import { AppSettingsStore, ACTIVE_PERSONA_KEY } from '../../core/memory/appSettings';
import { resolveActivePersona } from '../../core/memory/activePersona';
import { FactStore, type FactNode } from '../../core/memory/factStore';
import { MessageStore, type Message } from '../../core/memory/messageStore';
import { PersonaStore, type Persona } from '../../core/memory/personaStore';
import { parsePersonaCardJson, type PersonaCard } from '../../core/persona/personaCard';
import { newId } from '../../core/util/id';
import { TriggerStore } from '../../core/memory/triggerStore';
import { ChatOrchestrator } from '../../core/orchestrator/chatOrchestrator';
import { ResourceMutex } from '../../core/runtime/resourceMutex';
import { getAndroidDeviceInfo, getAndroidPowerState, getAndroidRssReading, subscribeTrimMemory, type AndroidDeviceSnapshot } from '../../platform/androidDevice';
import {
  bindEngineModels,
  createBackgroundModelHooks,
  resolveEnginePaths,
  type BackgroundModelHooks,
  type CustomModelOverrides,
  type EngineBindingOptions,
  type EngineModelPaths,
} from '../../platform/engineBinding';
import {
  DEFAULT_DOWNLOAD_MIRROR,
  type DownloadMirrorId,
} from '../../platform/modelManager';
import {
  DEFAULT_REMOTE_API_CONFIG,
  isRemoteApiReady,
  OpenAICompatibleEngine,
  parseRemoteApiConfig,
  REMOTE_API_SETTINGS_KEY,
  type RemoteApiConfig,
} from '../../platform/remoteApiEngine';
import { createEmbedderFn, disposeEmbedder, Embedder, loadEmbedderIfPresent } from '../../platform/embedder';
import { LlamaEngine } from '../../platform/llamaEngine';
import { registerAppDreamRuntime, waitForHeadlessRuntimeIdle } from '../../platform/dreamRuntime';
import { nativeDownloadBridge } from '../../platform/modelDownloadBridge';
import { ModelDownloadCoordinator, allDownloadableModels, type DownloadState } from '../../platform/modelDownload';
import { openMemoryCore } from '../../platform/opSqliteDriver';
import { RssSampler } from '../../platform/rssSampler';

export type SwitchFailureReason =
  | 'not_ready'
  | 'generating'
  | 'background_busy'
  | 'same_persona'
  | 'unknown_persona';

export type SwitchResult =
  | { ok: true; persona: Persona }
  | { ok: false; reason: SwitchFailureReason };

export interface AppRuntime {
  ready: boolean;
  usingMockEngine: boolean;
  persona: Persona | null;
  /** The persisted active persona id; null before startup resolves it. */
  activePersonaId: string | null;
  /** Every persona in the database, for the Memory Inspector's switch list. */
  personas: Persona[];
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
  downloadMirror?: DownloadMirrorId;
  setDownloadMirror?: (m: DownloadMirrorId) => void;
  customOverrides?: CustomModelOverrides;
  setCustomModelOverride?: (slot: keyof CustomModelOverrides, fileName: string | null) => void;
  nCtxOverride?: number | null;
  setNCtxOverride?: (nCtx: number | null) => void;
  effectiveNCtx?: number;
  autoCompressContext?: boolean;
  setAutoCompressContext?: (enabled: boolean) => void;
  remoteApiConfig?: RemoteApiConfig;
  saveRemoteApiConfig?: (cfg: RemoteApiConfig) => Promise<void>;
  setTierOverride: (t: DeviceTier) => void;
  refreshState: () => Promise<void>;
  runDreamNow: () => Promise<DreamReport | null>;
  /**
   * Makes `id` the active persona. The authority lives here, not in the UI's
   * disabled prop: generation and background extraction are both refused here.
   */
  switchPersona: (id: string) => Promise<SwitchResult>;
  savePersonaCard?: (id: string, card: PersonaCard) => Promise<Persona | null>;
  createPersonaCard?: (card: PersonaCard) => Promise<Persona | null>;
  deletePersonaCard?: (id: string) => Promise<boolean>;
  clearPersonaMemories?: (id: string) => Promise<void>;
  adoptSnippetToPersona?: (snippet: string) => Promise<boolean>;
  /** Process-wide front/back model mutex; UI actions that run the engine must hold it. */
  mutex: ResourceMutex;
}

const Ctx = createContext<AppRuntime | null>(null);

/** Stable key for the model paths a tier currently resolves to. */
function bindingSignature(tierId: DeviceTier, paths: EngineModelPaths): string {
  return [tierId, paths.foreground ?? '', paths.background ?? '', paths.embedding ?? ''].join('|');
}

function installedSignature(fileNames: string[]): string {
  return [...fileNames].sort().join('|');
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [persona, setPersona] = useState<Persona | null>(null);
  const [activePersonaId, setActivePersonaId] = useState<string | null>(null);
  const [personasList, setPersonasList] = useState<Persona[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [validFacts, setValidFacts] = useState<FactNode[]>([]);
  const [device, setDevice] = useState<AndroidDeviceSnapshot | null>(null);
  const [tierOverride, setTierOverrideState] = useState<DeviceTier | null>(null);
  const [memoryWarning, setMemoryWarning] = useState(false);
  const [downloads, setDownloads] = useState<ModelDownloadCoordinator | null>(null);
  const [downloadStates, setDownloadStates] = useState<Record<string, DownloadState>>({});
  const [downloadMirror, setDownloadMirrorState] = useState<DownloadMirrorId>(DEFAULT_DOWNLOAD_MIRROR);
  const [customOverrides, setCustomOverridesState] = useState<CustomModelOverrides>({});
  const customOverridesRef = useRef<CustomModelOverrides>({});
  const [nCtxOverride, setNCtxOverrideState] = useState<number | null>(null);
  const nCtxOverrideRef = useRef<number | null>(null);
  const [autoCompressContext, setAutoCompressContextState] = useState<boolean>(true);
  const [remoteApiConfig, setRemoteApiConfigState] = useState<RemoteApiConfig>(DEFAULT_REMOTE_API_CONFIG);
  const remoteApiConfigRef = useRef<RemoteApiConfig>(DEFAULT_REMOTE_API_CONFIG);
  const remoteEngine = useMemo(() => new OpenAICompatibleEngine(), []);
  const [embedderRssBytes, setEmbedderRssBytes] = useState(0);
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
  // Rebuilt whenever a tier binding succeeds so the dreamer's swap hooks point
  // at the freshly bound paths; the dreamer itself calls through the ref.
  const backgroundHooksRef = useRef<BackgroundModelHooks | undefined>(undefined);
  const backgroundHooksSigRef = useRef<string | null>(null);
  const bindingSigRef = useRef<string | null>(null);
  // The real foreground file currently loaded, or null while the mock is bound.
  const loadedForegroundRef = useRef<string | null>(null);
  // Tier profile the loaded foreground was bound with; n_ctx/cacheType differ
  // per tier, so a tier change must reload even when the file is the same.
  const loadedTierRef = useRef<DeviceTier | null>(null);
  const embedderRef = useRef<Embedder | null>(null);
  // File name of the loaded embedding GGUF (null while none is loaded) and the
  // EpisodicStore bound at init, so the rebind path can swap vectors in place.
  const embedderFileRef = useRef<string | null>(null);
  const episodicRef = useRef<EpisodicStore | null>(null);
  // Serialises embedding rebinds: two download events can land while the first
  // native load is still in flight, and interleaving them could unload a
  // context the second rebind is about to hand to the store.
  const embeddingRebindRef = useRef<Promise<void>>(Promise.resolve());
  const [stores, setStores] = useState<{
    personas: PersonaStore;
    messages: MessageStore;
    facts: FactStore;
    episodic: EpisodicStore;
    triggers: TriggerStore;
    dreamer: BackgroundDreamer;
    orchestrator: ChatOrchestrator;
    settings: AppSettingsStore;
  } | null>(null);

  // Single source of truth for "which persona" across the app. Auto-dream and
  // the drain read it through a ref; refreshState/results read the state. The
  // ref is written on switch so callbacks captured before the re-render already
  // see the new id.
  const personaIdRef = useRef<string | null>(null);

  const autoDreamRef = useRef<AutoDreamScheduler | null>(null);
  // Catches up the extraction backlog when the user returns to the foreground:
  // a process that never survives the background grace period would otherwise
  // never drain it. Shares the dreamer instance and the AppState listener.
  const foregroundDrainRef = useRef<ForegroundDrain | null>(null);
  // Refreshes `device.rssBytes` while the app is in the foreground. Created
  // once the startup device snapshot exists; disposed with the provider.
  const rssSamplerRef = useRef<RssSampler | null>(null);
  // Latest AppState phase, so a sampler created while the app is already
  // backgrounded starts paused instead of sampling in the background.
  const appPhaseRef = useRef<string>('active');
  // Mirrors `!useRealEngine` for the schedulers. They are built once per init
  // and must ask at tick time whether the demo engine is currently bound — a
  // model download can rebind after they were constructed. A ref keeps them
  // reading the freshest value without being rebuilt.
  const mockEngineRef = useRef(!useRealEngine);
  useEffect(() => {
    mockEngineRef.current = !useRealEngine;
  }, [useRealEngine]);

  const recommendedTier = useMemo<DeviceTier>(
    () => (device ? profileDevice(device).tier : 2),
    [device],
  );
  const tier = TIERS[tierOverride ?? recommendedTier];

  const refreshState = useCallback(async () => {
    if (!stores) return;
    const pid = personaIdRef.current;
    // Stores exist but no persona is resolved yet: read nothing instead of
    // guessing an id. The init path calls refreshState once the id is set.
    if (!pid) return;
    const [p, msgs, vf, all] = await Promise.all([
      stores.personas.get(pid),
      stores.messages.recent(pid, 50),
      stores.facts.listValid(pid),
      stores.personas.list(),
    ]);
    setPersona(p);
    setMessages(msgs);
    setValidFacts(vf);
    setPersonasList(all);
  }, [stores]);

  // `refreshState` closes over `stores`, so a listener installed by the init
  // effect would capture the first render's callback (stores still null, body
  // returns immediately) and never actually refresh. The init effect's
  // dependency list must not gain `refreshState` either — that would re-run
  // init and reopen the DB. Forward through a ref, same pattern as
  // `personaIdRef`, so the listener gets the latest committed callback.
  // Write in an effect so a discarded concurrent render cannot overwrite the ref.
  const refreshStateRef = useRef<() => Promise<void>>(async () => undefined);
  useEffect(() => {
    refreshStateRef.current = refreshState;
  }, [refreshState]);

  /**
   * Builds the foreground orchestrator for a persona. Kept as a callback so a
   * persona switch can construct a fresh instance (and drop the old one's
   * prefetch cache) without duplicating the dependency list.
   */
  const buildOrchestrator = useCallback(
    (
      personaId: string,
      s: { personas: PersonaStore; messages: MessageStore; facts: FactStore; episodic: EpisodicStore; settings: AppSettingsStore },
    ): ChatOrchestrator => {
      const dev = deviceRef.current;
      return new ChatOrchestrator({
        personaId,
        personas: s.personas,
        messages: s.messages,
        facts: s.facts,
        episodic: s.episodic,
        engine,
        mutex,
        nCtx: nCtxOverrideRef.current ?? (dev ? profileDevice(dev).nCtx : TIERS[2].nCtx),
        settings: s.settings,
        snapshotDir: dev?.snapshotsDir,
        ensureForegroundModel: async () => (await backgroundHooksRef.current?.ensureForeground()) ?? false,
      });
    },
    [engine, mutex],
  );

  /**
   * (Re)builds the dreamer's background-model swap hooks for a resolved set of
   * paths. The dreamer and orchestrator hold no hook reference themselves; they
   * call through `backgroundHooksRef.current`, so a successful rebind swaps the
   * hooks out from under them without rebuilding any store.
   *
   * The previous hooks are discarded: their `swappedIn` flag described the old
   * engine load, while a fresh rebuild starts from the newly loaded foreground.
   */
  const rebuildBackgroundHooks = useCallback(
    (paths: EngineModelPaths, opts: EngineBindingOptions) => {
      const sig = bindingSignature(opts.deviceTier, paths);
      if (sig === backgroundHooksSigRef.current) return;
      const modelsDir = deviceRef.current?.modelsDir;
      if (!modelsDir) {
        backgroundHooksRef.current = undefined;
        backgroundHooksSigRef.current = null;
        return;
      }
      backgroundHooksRef.current = createBackgroundModelHooks(
        realEngine,
        paths,
        modelsDir,
        opts,
        () => orchestratorRef.current?.invalidateKvWarm(),
      );
      backgroundHooksSigRef.current = sig;
    },
    [realEngine],
  );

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
      const tierProfile = nCtxOverrideRef.current
        ? { ...TIERS[tierId], nCtx: nCtxOverrideRef.current }
        : TIERS[tierId];
      const paths = resolveEnginePaths(
        coordinator.installed.map(m => m.fileName),
        tierProfile,
        customOverridesRef.current,
      );
      if (!paths.foreground) {
        // Tier whose model is not downloaded: fall back to the mock rather than
        // leaving a stale real model bound to a different tier's n_ctx.
        engine.setTarget(mockEngine);
        setUseRealEngine(false);
        backgroundHooksRef.current = undefined;
        backgroundHooksSigRef.current = null;
        bindingSigRef.current = bindingSignature(tierId, paths);
        loadedForegroundRef.current = null;
        loadedTierRef.current = null;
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
        // The old hooks closed over the previous paths and their `swappedIn`
        // flag no longer matches the freshly loaded foreground model; rebuild
        // them so the dreamer swaps to the new background GGUF.
        rebuildBackgroundHooks(paths, {
          ...paths,
          gpu: dev.gpuAccel,
          tier: tierProfile,
          deviceTier: tierId,
        });
        bindingSigRef.current = bindingSignature(tierId, paths);
        setUseRealEngine(true);
        loadedForegroundRef.current = paths.foreground;
        loadedTierRef.current = tierId;
        return true;
      } catch {
        // A failed load leaves the real engine unloaded; use the mock instead.
        if (!mountedRef.current || generation !== bindGeneration.current) return false;
        engine.setTarget(mockEngine);
        setUseRealEngine(false);
        backgroundHooksRef.current = undefined;
        backgroundHooksSigRef.current = null;
        bindingSigRef.current = bindingSignature(tierId, paths);
        loadedForegroundRef.current = null;
        loadedTierRef.current = null;
        return false;
      }
    } finally {
      mutex.releaseForeground();
    }
  }, [engine, mockEngine, realEngine, mutex, rebuildBackgroundHooks]);

  /**
   * Rebinds the hybrid-recall embedder to the installed model set, in place.
   *
   * The EpisodicStore instance never changes: orchestrator and dreamer hold it,
   * so `setEmbedder`/`disableVectors` swap the provider inside it. Ordering is
   * deliberate — on removal the store stops using vectors *before* the native
   * context is released, so a recall that lands mid-unload cannot reach a
   * context being torn down (and `createEmbedderFn` returns null if one does).
   *
   * Embedding work does not touch the chat engine, so it deliberately does not
   * take the foreground mutex: a chat or dream in flight keeps running while a
   * 26 MB model loads on the CPU. Calls are serialised so two download events
   * in quick succession cannot interleave loads/unloads.
   */
  const rebindEmbedder = useCallback(
    (installedFileNames: string[]): Promise<void> => {
      const run = async (): Promise<void> => {
        const dev = deviceRef.current;
        const episodic = episodicRef.current;
        if (!dev || !episodic) return;
        const tierId = tierOverrideRef.current ?? profileDevice(dev).tier;
        const nextFile = resolveEnginePaths(
          installedFileNames,
          TIERS[tierId],
          customOverridesRef.current,
        ).embedding;
        if (nextFile === embedderFileRef.current) return;
        // Same file name with a new version cannot be told apart from the
        // install list (no hash/version there), so content changes surface as
        // remove-then-add events and take the full reload path below.

        // Detach vectors first, then release native: a recall that lands during
        // the unload sees a store with no provider and stays on FTS.
        episodic.disableVectors();
        const old = embedderRef.current;
        embedderRef.current = null;
        embedderFileRef.current = null;
        if (mountedRef.current) setEmbedderRssBytes(0);
        if (old) await disposeEmbedder(old);

        // From present to absent: done (pure FTS from here on).
        if (!nextFile) return;

        // From absent to present, or a different file: load, probe once, bind.
        const candidate = await loadEmbedderIfPresent(
          dev.modelsDir,
          installedFileNames,
          TIERS[tierId],
          () => new Embedder(),
        );
        if (!candidate) return;
        if (!mountedRef.current) {
          await disposeEmbedder(candidate);
          return;
        }
        // Probe once: a 512-column vec0 table cannot hold another model's
        // vectors, and failing here keeps a bad model from silently writing
        // nothing on every add.
        try {
          await candidate.embed('记忆检索');
        } catch {
          // Dimension mismatch is logged and permanently rejects the embedder;
          // transient engine errors keep vec enabled for a later query.
        }
        if (candidate.dimensionRejected) {
          await disposeEmbedder(candidate);
          return;
        }
        const vecReady = await episodic.setEmbedder(createEmbedderFn(candidate));
        if (!vecReady) {
          episodic.disableVectors();
          await disposeEmbedder(candidate);
          return;
        }
        embedderRef.current = candidate;
        embedderFileRef.current = nextFile;
        if (mountedRef.current) setEmbedderRssBytes(EMBEDDER_RSS_BYTES);
      };
      const next = embeddingRebindRef.current.then(run, run);
      // Keep the chain alive after a rejected run so later events still apply.
      embeddingRebindRef.current = next.catch(() => undefined);
      return embeddingRebindRef.current;
    },
    [],
  );

  /**
   * Reacts to the installed model set changing (a download completed or a model
   * was deleted). Rebinding goes through the same mutex-protected path as a
   * manual tier switch, so an in-flight chat or dream makes the rebind a no-op
   * that the next event or tier switch retries; nothing is queued.
   */
  const handleModelSetChange = useCallback(
    async (installedFileNames: string[]): Promise<void> => {
      const dev = deviceRef.current;
      if (!dev) return;
      const tierId = tierOverrideRef.current ?? profileDevice(dev).tier;
      const tierProfile = nCtxOverrideRef.current
        ? { ...TIERS[tierId], nCtx: nCtxOverrideRef.current }
        : TIERS[tierId];
      const paths = resolveEnginePaths(
        installedFileNames,
        tierProfile,
        customOverridesRef.current,
      );
      const sig = bindingSignature(tierId, paths);
      const loadedForeground = loadedForegroundRef.current;

      // The embedding slot is independent of the foreground/background binding:
      // its own signature check inside rebindEmbedder keeps duplicate events
      // from re-loading it, and it is always evaluated before the foreground
      // early-returns below so a deleted bge is released even when the chat
      // model's binding signature is unchanged.
      await rebindEmbedder(installedFileNames);

      // The engine is running a file that no longer exists: fall back to the
      // mock immediately, drop the hooks so background extraction cannot swap
      // the deleted model back in, and release the native context.
      if (loadedForeground && !installedFileNames.includes(loadedForeground)) {
        engine.setTarget(mockEngine);
        setUseRealEngine(false);
        loadedForegroundRef.current = null;
        loadedTierRef.current = null;
        backgroundHooksRef.current = undefined;
        backgroundHooksSigRef.current = null;
        bindingSigRef.current = sig;
        orchestratorRef.current?.invalidateKvWarm();
        // Unloading a context mid-generation would crash llama.rn. If a dream
        // holds it, leave the native context for the next load/unmount (which
        // unloads first); the engine facade already points at the mock, so the
        // deleted file is never used again.
        if (mutex.acquireForeground()) {
          try {
            await realEngine.unload().catch(() => undefined);
          } finally {
            mutex.releaseForeground();
          }
        }
        return;
      }

      // Only a change to this tier's fg/bg/embedding slots alters the resolved
      // paths. The signature check collapses duplicate events (a done download
      // emits once, then refresh() emits again with the same list).
      if (sig === bindingSigRef.current) return;

      const opts: EngineBindingOptions = {
        ...paths,
        gpu: dev.gpuAccel,
        tier: tierProfile,
        deviceTier: tierId,
      };
      // The foreground GGUF is unchanged and already loaded (only the
      // background/embedding slot moved), so rebuild the swap hooks without
      // reloading a model no one needs to unload. The mutex is still required:
      // replacing hooks under a running dream would lose its swappedIn state.
      if (
        loadedForeground &&
        loadedForeground === paths.foreground &&
        loadedTierRef.current === tierId
      ) {
        if (!mutex.acquireForeground()) return;
        try {
          rebuildBackgroundHooks(paths, opts);
          bindingSigRef.current = sig;
        } finally {
          mutex.releaseForeground();
        }
        return;
      }
      await applyTierBinding(tierId);
    },
    [applyTierBinding, engine, mockEngine, realEngine, mutex, rebuildBackgroundHooks, rebindEmbedder],
  );

  useEffect(() => {
    mountedRef.current = true;
    let alive = true;
    let unsubscribeDownloads: (() => void) | null = null;
    // Clears this provider's App-runtime registration on unmount; non-null only
    // once the stores exist and the headless path should stand down (case A).
    let unregisterAppRuntime: (() => void) | null = null;
    (async () => {
      const dev = await getAndroidDeviceInfo();
      if (!alive) return;
      deviceRef.current = dev;
      setDevice(dev);

      // The startup snapshot's RSS is a one-time value; refresh it periodically
      // so memoryHealthy and the hub's RSS row track models loading/unloading.
      rssSamplerRef.current?.dispose();
      const rssSampler = new RssSampler({
        sample: getAndroidRssReading,
        onSample: ({ bytes, source }) => {
          setDevice(prev =>
            prev && (prev.rssBytes !== bytes || (prev.rssSource ?? 'none') !== source)
              ? { ...prev, rssBytes: bytes, rssSource: source }
              : prev,
          );
        },
        logError: (message, error) => {
          if (__DEV__) console.warn(message, error);
        },
      });
      rssSamplerRef.current = rssSampler;
      // `active` samples immediately; any other phase leaves the sampler idle
      // until the AppState listener below brings it back.
      rssSampler.handleAppState(appPhaseRef.current);

      const coordinator = new ModelDownloadCoordinator({
        bridge: nativeDownloadBridge,
        modelsDir: dev.modelsDir,
        tier: profileDevice(dev).tier,
        // The hub offers every downloadable model (including bge) regardless of
        // tier; without this the coordinator's start() would reject the
        // embedding model as "not for this tier" and the download-triggered
        // embedder rebind could never fire.
        downloadableModels: allDownloadableModels(),
      });
      if (!alive) { coordinator.dispose(); return; }
      coordinatorRef.current = coordinator;
      setDownloads(coordinator);
      // Refresh once before subscribing so the startup list is the baseline: an
      // already-installed model must not look like a fresh download event.
      await coordinator.refresh().catch(() => undefined);
      if (!alive) return;
      let lastInstalledSig = installedSignature(coordinator.installed.map(m => m.fileName));
      unsubscribeDownloads = coordinator.subscribe(() => {
        setDownloadStates({ ...coordinator.statesById });
        const installed = coordinator.installed.map(m => m.fileName);
        const sig = installedSignature(installed);
        // `refresh()` emits once with an unchanged list after each download
        // settles; only react when something was actually added or removed so
        // one event cannot trigger repeated rebinds.
        if (sig === lastInstalledSig) return;
        lastInstalledSig = sig;
        handleModelSetChange(installed).catch(() => undefined);
      });

      // Bind the initially recommended/overridden tier's model, if installed.
      // A successful binding also (re)builds the background swap hooks.
      //
      // Narrow race: a headless dream may have started just before this process
      // mounted the UI and be holding the engine. Wait (bounded) for it to
      // finish before loading a second engine; on timeout we continue anyway —
      // a brief overlap beats an App that never opens.
      await waitForHeadlessRuntimeIdle(30_000);
      if (!alive) return;
      await applyTierBinding(tierOverrideRef.current);

      try {
        const db = await openMemoryCore();
        if (!alive) return;

        // Standalone embedder for hybrid recall. It owns a *separate*
        // LlamaEngine so chat model swaps never invalidate it. When the GGUF is
        // absent or fails to load, vec stays false and recall is pure FTS.
        // model-rebind moved path resolution into applyTierBinding/handleModelSetChange,
        // so init resolves the embedding slot here from the refreshed install list.
        const initTierId = tierOverrideRef.current ?? profileDevice(dev).tier;
        const initInstalled = coordinator.installed.map(m => m.fileName);
        let embedder = await loadEmbedderIfPresent(dev.modelsDir, initInstalled, TIERS[initTierId], () => new Embedder());
        if (!alive) {
          if (embedder) await disposeEmbedder(embedder);
          return;
        }

        const personas = new PersonaStore(db);
        const msgStore = new MessageStore(db);
        const facts = new FactStore(db);
        // Always constructed with vec capability: sqlite-vec is a property of the
        // build, not of the installed GGUF, and `setEmbedder`/`disableVectors`
        // rebind the provider in place when the model is downloaded or deleted.
        // With no embedder bound this behaves exactly like vec: false (pure FTS).
        const episodic = new EpisodicStore(db, { vec: true });
        // Records the embedding source (clearing vectors from a previous model)
        // and probes the vector dimension once; a missing sqlite-vec table also
        // resolves false.
        let vecReady = false;
        if (embedder) {
          vecReady = await episodic.setEmbedder(createEmbedderFn(embedder));
          if (vecReady) {
            // First-embed check: the vec0 table has 512 columns, so a model with
            // a different hidden size can never be indexed. Probe once at startup
            // and drop the whole vector leg instead of failing on the first add.
            try {
              await embedder.embed('记忆检索');
            } catch {
              // Dimension mismatch is logged (and the embedder marked unusable)
              // by the Embedder itself; transient engine errors keep vec enabled
              // so a later query can still succeed.
            }
            if (embedder.dimensionRejected) vecReady = false;
          }
          if (!vecReady) {
            // No usable vector index: release the ~100 MB embedder and behave
            // exactly like vec: false (pure FTS) without surfacing an error.
            episodic.disableVectors();
            await disposeEmbedder(embedder);
            embedder = null;
          }
        }
        episodicRef.current = episodic;
        if (embedder) {
          embedderRef.current = embedder;
          embedderFileRef.current = resolveEnginePaths(initInstalled, TIERS[initTierId]).embedding;
          if (alive) setEmbedderRssBytes(EMBEDDER_RSS_BYTES);
        }
        const triggers = new TriggerStore(db);
        const settings = new AppSettingsStore(db);
        const savedRemote = parseRemoteApiConfig(await settings.get(REMOTE_API_SETTINGS_KEY));
        remoteApiConfigRef.current = savedRemote;
        remoteEngine.updateConfig(savedRemote);
        setRemoteApiConfigState(savedRemote);
        if (isRemoteApiReady(savedRemote)) {
          engine.setTarget(remoteEngine);
          setUseRealEngine(true);
        }
        // The active persona is a persisted fact, not a constant. resolve keeps
        // the stored persona when it still exists, otherwise falls back to the
        // default one (and writes that back).
        const activePersona = await resolveActivePersona({ personas, settings });
        personaIdRef.current = activePersona.id;

        // Tier 2/3 may swap to the dedicated background GGUF for a dream; Tier 1
        // shares one model and gets no hooks. Only wire swap hooks once a real
        // GGUF is actually bound, otherwise the mock engine is in use. The
        // hooks are rebuilt on every successful rebind, so the callers below
        // dereference `backgroundHooksRef.current` at call time instead of
        // capturing one instance.
        const orchestrator = new ChatOrchestrator({
          personaId: activePersona.id,
          personas,
          messages: msgStore,
          facts,
          episodic,
          engine,
          mutex,
          nCtx: nCtxOverrideRef.current ?? profileDevice(dev).nCtx,
          settings,
          snapshotDir: dev.snapshotsDir,
          ensureForegroundModel: async () => (await backgroundHooksRef.current?.ensureForeground()) ?? false,
        });
        const dreamer = new BackgroundDreamer({
          db,
          messages: msgStore,
          facts,
          episodic,
          triggers,
          engine,
          mutex,
          onPrepareBackgroundModel: async () => {
            await backgroundHooksRef.current?.prepare();
          },
          onReleaseBackgroundModel: async () => {
            await backgroundHooksRef.current?.release();
          },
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
          isMockEngine: () => mockEngineRef.current,
          stopInFlight: () => {
            engine.stop().catch(() => undefined);
          },
          logError: (message, error) => {
            if (__DEV__) console.warn(message, error);
          },
        });
        // Foreground catch-up: one forced cycle per return-to-foreground when a
        // backlog exists, behind a 5-minute rate gate. Shares the dreamer above,
        // so it inherits the mutex's foreground/background exclusion.
        foregroundDrainRef.current?.dispose();
        foregroundDrainRef.current = new ForegroundDrain({
          dreamer,
          getPersonaId: () => personaIdRef.current,
          isMockEngine: () => mockEngineRef.current,
          hasBacklog: async () => {
            const pid = personaIdRef.current;
            if (!pid) return false;
            const rows = await msgStore.listUnextracted(pid, 1);
            return rows.length > 0;
          },
          isForegroundBusy: () => orchestratorRef.current?.isGenerating ?? false,
          getPowerState: getAndroidPowerState,
          logError: (message, error) => {
            if (__DEV__) console.warn(message, error);
          },
        });
        orchestratorRef.current = orchestrator;
        setStores({ personas, messages: msgStore, facts, episodic, triggers, dreamer, orchestrator, settings });
        setActivePersonaId(activePersona.id);
        // Stores are live: tell headless ticks to stand down (case A). The
        // registration is permanent for this provider's lifetime; only the
        // cleanup below removes it.
        unregisterAppRuntime = registerAppDreamRuntime({ kind: 'app' });
      } catch {
        // Fallback for non-native environments (e.g. Jest render test)
      } finally {
        if (alive) setReady(true);
      }
    })();

    const appSub = AppState.addEventListener('change', s => {
      appPhaseRef.current = s;
      mutex.setPhase(s === 'active' ? 'active' : s === 'background' ? 'background' : 'inactive');
      autoDreamRef.current?.handleAppState(s);
      foregroundDrainRef.current?.handleAppState(s);
      rssSamplerRef.current?.handleAppState(s);
      // Returning to the foreground re-reads persona / messages / facts /
      // personas. A background dream may have landed while the UI was paused;
      // changing `messages` also makes ChatScreen re-check due triggers. Only
      // read-only queries, so this needs no mutex or isGenerating gate.
      if (s === 'active') {
        refreshStateRef.current().catch(() => undefined);
      }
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
      unregisterAppRuntime?.();
      unregisterAppRuntime = null;
      unsubscribeDownloads?.();
      unsubscribeDownloads = null;
      appSub.remove();
      trimUnsub();
      autoDreamRef.current?.dispose();
      autoDreamRef.current = null;
      foregroundDrainRef.current?.dispose();
      foregroundDrainRef.current = null;
      rssSamplerRef.current?.dispose();
      rssSamplerRef.current = null;
      coordinatorRef.current?.dispose();
      coordinatorRef.current = null;
      orchestratorRef.current = null;
      embedderRef.current?.unload().catch(() => undefined);
      embedderRef.current = null;
      engine.setTarget(mockEngine);
      realEngine.unload().catch(() => undefined);
    };
  }, [applyTierBinding, engine, handleModelSetChange, mockEngine, realEngine, remoteEngine, mutex, rebuildBackgroundHooks]);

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

  const setDownloadMirror = useCallback(
    (m: DownloadMirrorId) => {
      setDownloadMirrorState(m);
      downloads?.setMirror(m);
    },
    [downloads],
  );

  const setCustomModelOverride = useCallback(
    (slot: keyof CustomModelOverrides, fileName: string | null) => {
      const next: CustomModelOverrides = { ...customOverridesRef.current, [slot]: fileName };
      customOverridesRef.current = next;
      setCustomOverridesState(next);
      if (downloads) {
        handleModelSetChange(downloads.installed.map(m => m.fileName)).catch(() => undefined);
      }
    },
    [downloads, handleModelSetChange],
  );

  const setNCtxOverride = useCallback(
    (nCtx: number | null) => {
      nCtxOverrideRef.current = nCtx;
      setNCtxOverrideState(nCtx);
      const effective = nCtx ?? tier.nCtx;
      orchestratorRef.current?.setNCtx(effective);
      if (deviceRef.current) {
        applyTierBinding(tierOverrideRef.current).catch(() => undefined);
      }
    },
    [tier.nCtx, applyTierBinding],
  );

  const setAutoCompressContext = useCallback((enabled: boolean) => {
    setAutoCompressContextState(enabled);
  }, []);

  const saveRemoteApiConfig = useCallback(
    async (cfg: RemoteApiConfig): Promise<void> => {
      remoteApiConfigRef.current = cfg;
      remoteEngine.updateConfig(cfg);
      setRemoteApiConfigState(cfg);
      await stores?.settings.set(REMOTE_API_SETTINGS_KEY, JSON.stringify(cfg)).catch(() => undefined);

      if (isRemoteApiReady(cfg)) {
        engine.setTarget(remoteEngine);
        setUseRealEngine(true);
        backgroundHooksRef.current = undefined;
      } else if (deviceRef.current) {
        engine.setTarget(mockEngine);
        setUseRealEngine(false);
        await applyTierBinding(tierOverrideRef.current).catch(() => undefined);
      }
    },
    [stores, remoteEngine, engine, mockEngine, applyTierBinding],
  );

  useEffect(() => {
    if (stores) refreshState();
  }, [stores, refreshState]);

  const runDreamNow = useCallback(async (): Promise<DreamReport | null> => {
    if (!stores) return null;
    // Demo/mock engine: never extract. The mock's JSON branch returns
    // heuristic keyword guesses, which would enter the memory graph as real
    // facts before a real model ever runs. Return the canonical empty report
    // with a dedicated reason so the caller can distinguish this from
    // "no_messages"; the ChatScreen copy for `mock_engine` is a later batch.
    if (!useRealEngine) {
      const skipped: DreamReport = { ...EMPTY_REPORT, skippedReason: 'mock_engine' };
      return skipped;
    }
    const power = await getAndroidPowerState();
    const pid = personaIdRef.current;
    if (!pid) return null;
    const report = await stores.dreamer.run(pid, power, { force: true });
    await refreshState();
    return report;
  }, [stores, refreshState, useRealEngine]);

  /**
   * Active-persona switch. The authority is here rather than in the UI's
   * `disabled` prop: a non-rerendering screen keeps a stale enabled button, and
   * `mutex.current` is not reactive, so the check has to happen at call time.
   *
   * No engine operation happens here (no load/unload/clearCache). The KV cleanup
   * belongs to the next reply, where the orchestrator notices the persona
   * changed. The foreground mutex is taken only to confirm no dream holds the
   * engine, and covers the short DB/plumbing steps below.
   */
  const switchPersona = useCallback(
    async (id: string): Promise<SwitchResult> => {
      const s = stores;
      if (!s) return { ok: false, reason: 'not_ready' };
      if (id === personaIdRef.current) return { ok: false, reason: 'same_persona' };
      if (orchestratorRef.current?.isGenerating) return { ok: false, reason: 'generating' };
      if (!mutex.acquireForeground()) return { ok: false, reason: 'background_busy' };
      try {
        const target = await s.personas.get(id);
        if (!target) return { ok: false, reason: 'unknown_persona' };

        // Persist first, then swap memory: a crash between the two leaves the
        // database naming the new persona, which the next startup resolves.
        await s.settings.set(ACTIVE_PERSONA_KEY, id);

        // Old instance disposed so its prefetch cache and KV markers die with
        // it; the new one starts cold for the new persona.
        const previous = s.orchestrator;
        const next = buildOrchestrator(id, s);
        previous.dispose();

        // Backlog and backoff belong to a persona: the new one must get a
        // prompt drain on the next foreground return, not inherit the old
        // persona's rate gate.
        foregroundDrainRef.current?.reset();
        autoDreamRef.current?.reset();

        personaIdRef.current = id;
        orchestratorRef.current = next;
        setStores({ ...s, orchestrator: next });
        setActivePersonaId(id);
        await refreshState();
        return { ok: true, persona: target };
      } finally {
        mutex.releaseForeground();
      }
    },
    [stores, mutex, buildOrchestrator, refreshState],
  );

  const savePersonaCard = useCallback(
    async (id: string, card: PersonaCard): Promise<Persona | null> => {
      if (!stores) return null;
      const updated = await stores.personas.updateCard(id, card);
      await refreshState();
      return updated;
    },
    [stores, refreshState],
  );

  const createPersonaCard = useCallback(
    async (card: PersonaCard): Promise<Persona | null> => {
      if (!stores) return null;
      const created = await stores.personas.createFromCard(card);
      await refreshState();
      await switchPersona(created.id);
      return created;
    },
    [stores, refreshState, switchPersona],
  );

  const deletePersonaCard = useCallback(
    async (id: string): Promise<boolean> => {
      if (!stores) return false;
      const all = await stores.personas.list();
      if (all.length <= 1) return false;
      if (id === personaIdRef.current) {
        const fallback = all.find(p => p.id !== id);
        if (!fallback) return false;
        const sw = await switchPersona(fallback.id);
        if (!sw.ok) return false;
      }
      const ok = await stores.personas.remove(id);
      await refreshState();
      return ok;
    },
    [stores, switchPersona, refreshState],
  );

  const clearPersonaMemories = useCallback(
    async (id: string): Promise<void> => {
      if (!stores) return;
      await stores.personas.clearMemories(id);
      await refreshState();
    },
    [stores, refreshState],
  );

  const adoptSnippetToPersona = useCallback(
    async (snippet: string): Promise<boolean> => {
      if (!stores || !personaIdRef.current) return false;
      const current = await stores.personas.get(personaIdRef.current);
      if (!current) return false;
      const clean = snippet.trim().slice(0, 120);
      if (!clean) return false;
      const card = parsePersonaCardJson(current.cardJson, current.name, current.baseSystemPrompt);
      const nextCard: PersonaCard = {
        ...card,
        customTraits: [
          ...card.customTraits,
          { id: newId(), label: '对话采纳', value: clean },
        ],
      };
      await stores.personas.updateCard(current.id, nextCard);
      await refreshState();
      return true;
    },
    [stores, refreshState],
  );

  // 未知不等于健康。没有有效 RSS 时，单看预算上限会误亮绿点。
  const memoryHealthy =
    !memoryWarning &&
    device !== null &&
    device.rssBytes > 0 &&
    isMemoryHealthy(device, device.rssBytes, embedderRssBytes);

  const value: AppRuntime = {
    ready,
    usingMockEngine: !useRealEngine,
    persona,
    activePersonaId,
    personas: personasList,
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
    downloadMirror,
    setDownloadMirror,
    customOverrides,
    setCustomModelOverride,
    nCtxOverride,
    setNCtxOverride,
    effectiveNCtx: nCtxOverride ?? tier.nCtx,
    autoCompressContext,
    setAutoCompressContext,
    remoteApiConfig,
    saveRemoteApiConfig,
    setTierOverride,
    refreshState,
    runDreamNow,
    switchPersona,
    savePersonaCard,
    createPersonaCard,
    deletePersonaCard,
    clearPersonaMemories,
    adoptSnippetToPersona,
    mutex,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppRuntime {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp must be used inside AppProvider');
  return v;
}
