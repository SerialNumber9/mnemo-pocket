/**
 * AppContext RSS-refresh wiring.
 *
 * The startup device snapshot is a one-time value. This pins down that the
 * provider keeps RSS bytes and source fresh from the same reading on a 60s
 * foreground cadence, that `memoryHealthy` follows it, that backgrounding
 * stops sampling, and that unmounting disposes the sampler.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { AppState } from 'react-native';
import { AppProvider, useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { ModelHubScreen } from '../src/ui/screens/ModelHubScreen';
import { rssBudgetBytes } from '../src/core/device/tiers';
import type { Row, SqlDriver } from '../src/core/db/SqlDriver';
import type { RssSource } from '../src/platform/androidDevice';

jest.setTimeout(15000);

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const MODELS_DIR = '/data/user/0/com.mnemopocket/files/models';
const INITIAL_RSS = 0.25 * GB;

let mockStartupRss = INITIAL_RSS;
let mockRssSource: RssSource | undefined;
let mockRssSample: number | null = INITIAL_RSS;

jest.mock('../src/platform/androidDevice', () => ({
  ...jest.requireActual('../src/platform/androidDevice'),
  getAndroidDeviceInfo: jest.fn(async () => ({
    totalRamBytes: 6.8 * GB,
    availRamBytes: 4 * GB,
    rssBytes: mockStartupRss,
    rssSource: mockRssSource,
    gpuAccel: true,
    modelsDir: MODELS_DIR,
    snapshotsDir: `${MODELS_DIR}/kv_snapshots`,
  })),
  getAndroidRssReading: jest.fn(async () =>
    mockRssSample === null ? null : { bytes: mockRssSample, source: mockRssSource ?? 'none' },
  ),
  getAndroidPowerState: jest.fn(async () => ({ charging: true, batteryLevel: 1 })),
  subscribeTrimMemory: jest.fn(() => jest.fn()),
}));

jest.mock('../src/platform/modelDownloadBridge', () => ({
  nativeDownloadBridge: {
    prepareModelsDir: jest.fn(async () => MODELS_DIR),
    listModels: jest.fn(async () => []),
    download: jest.fn(async () => {
      throw new Error('download must not start during startup');
    }),
    cancel: jest.fn(async () => false),
    deleteModel: jest.fn(async () => false),
    addListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

jest.mock('../src/platform/llamaEngine', () => ({
  LlamaEngine: jest.fn().mockImplementation(() => ({
    loaded: false,
    load: jest.fn(async () => undefined),
    unload: jest.fn(async () => undefined),
    complete: jest.fn(async () => ({ text: '', promptTokens: 0, predictedTokens: 0, prefillTps: 0, decodeTps: 0 })),
    stop: jest.fn(async () => undefined),
    tokenize: jest.fn(async () => []),
    saveSession: jest.fn(async () => 0),
    loadSession: jest.fn(async () => ({ tokensLoaded: 0 })),
    embed: jest.fn(async () => new Float32Array(512)),
  })),
}));

/** Minimal persona row so resolveActivePersona sees a valid active persona. */
function defaultPersonaRow(): Row {
  return {
    id: 'default_aki',
    name: 'Aki',
    base_system_prompt: 'prompt',
    lora_path: null,
    kv_snapshot_path: null,
    intimacy: 0,
    trust: 0,
    mood_valence: 0,
    energy_level: 1,
    unresolved_thought: null,
    updated_at: 1,
  };
}

const mockDriver: SqlDriver = {
  async execute(sql: string) {
    // The init path resolves the active persona through app_settings +
    // PersonaStore; answer with one default persona row so resolution
    // succeeds without a real DB.
    if (/FROM app_settings/.test(sql)) return { rows: [], rowsAffected: 0 };
    if (/FROM personas/.test(sql)) return { rows: [defaultPersonaRow()], rowsAffected: 0 };
    return { rows: [], rowsAffected: 0 };
  },
  async transaction<T>(fn: (tx: SqlDriver) => Promise<T>): Promise<T> {
    return fn(mockDriver);
  },
};

jest.mock('../src/platform/opSqliteDriver', () => ({
  openMemoryCore: jest.fn(async () => mockDriver),
}));

let runtime: AppRuntime | null = null;

function Probe() {
  runtime = useApp();
  return null;
}

async function settle(): Promise<void> {
  await ReactTestRenderer.act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });
}

async function renderApp(children?: React.ReactNode): Promise<ReactTestRenderer.ReactTestRenderer> {
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(
      <AppProvider>
        <Probe />
        {children}
      </AppProvider>,
    );
  });
  await settle();
  await settle();
  return tree;
}

function emitAppState(state: string): void {
  const addEventListener = AppState.addEventListener as unknown as jest.Mock;
  expect(addEventListener).toHaveBeenCalled();
  const [, handler] = addEventListener.mock.calls[0];
  ReactTestRenderer.act(() => {
    handler(state);
  });
}

function hardwareText(tree: ReactTestRenderer.ReactTestRenderer): string {
  return tree.root.find(node =>
    node.children.some(child => typeof child === 'string' && child.includes('当前 RSS')),
  ).children.join('');
}

const { getAndroidRssReading } = jest.requireMock('../src/platform/androidDevice') as {
  getAndroidRssReading: jest.Mock;
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  runtime = null;
  mockStartupRss = INITIAL_RSS;
  mockRssSource = undefined;
  mockRssSample = INITIAL_RSS;
});

afterEach(() => {
  jest.useRealTimers();
});

it.each<[RssSource | undefined, string]>([
  ['activity_manager', '312 MB · 系统统计'],
  ['debug_pss', '312 MB · 调试接口'],
  ['none', '312 MB'],
  [undefined, '312 MB'],
])('renders the Model Hub RSS row for source %p', async (source, expected) => {
  mockStartupRss = 312 * MB;
  mockRssSample = mockStartupRss;
  mockRssSource = source;
  const tree = await renderApp(<ModelHubScreen />);
  try {
    expect(hardwareText(tree)).toBe(`物理内存：6.8 GB · 当前 RSS：${expected}`);
  } finally {
    await ReactTestRenderer.act(async () => tree.unmount());
  }
});

it('refreshes the Model Hub source even when bytes stay equal and keeps both on failure', async () => {
  mockRssSource = 'activity_manager';
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const tree = await renderApp(<ModelHubScreen />);
  try {
    expect(hardwareText(tree)).toContain('当前 RSS：256 MB · 系统统计');
    mockRssSource = 'debug_pss';
    await ReactTestRenderer.act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(hardwareText(tree)).toContain('当前 RSS：256 MB · 调试接口');

    mockRssSample = null;
    mockRssSource = 'none';
    await ReactTestRenderer.act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(hardwareText(tree)).toContain('当前 RSS：256 MB · 调试接口');

    mockRssSample = 312 * MB;
    mockRssSource = 'activity_manager';
    await ReactTestRenderer.act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(hardwareText(tree)).toContain('当前 RSS：312 MB · 系统统计');
    expect(getAndroidRssReading).toHaveBeenCalledTimes(4);
  } finally {
    warn.mockRestore();
    await ReactTestRenderer.act(async () => tree.unmount());
  }
});

it.each([0, -1])('shows unknown RSS and no healthy indicator until a valid sample arrives (%p)', async rssBytes => {
  mockStartupRss = rssBytes;
  mockRssSource = 'none';
  mockRssSample = null;
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const tree = await renderApp(<ModelHubScreen />);

  try {
    expect(runtime!.device!.rssBytes).toBe(rssBytes);
    expect(runtime!.memoryHealthy).toBe(false);
    expect(hardwareText(tree)).toBe('物理内存：6.8 GB · 当前 RSS：未知');

    mockRssSample = 0.5 * GB;
    await ReactTestRenderer.act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(runtime!.memoryHealthy).toBe(true);
    expect(hardwareText(tree)).toBe('物理内存：6.8 GB · 当前 RSS：512 MB');

    // A later failure must keep the last known reading and its health state.
    mockRssSample = null;
    await ReactTestRenderer.act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(runtime!.memoryHealthy).toBe(true);
    expect(hardwareText(tree)).toBe('物理内存：6.8 GB · 当前 RSS：512 MB');
  } finally {
    warn.mockRestore();
    await ReactTestRenderer.act(async () => tree.unmount());
  }
});

it('samples once at startup, then refreshes device.rssBytes every 60s', async () => {
  const tree = await renderApp();
  expect(runtime!.device!.rssBytes).toBe(INITIAL_RSS);
  // The sampler's immediate first sample matches the snapshot here.
  expect(getAndroidRssReading).toHaveBeenCalledTimes(1);

  // 6.8 GB device → ~3.74 GB budget; 4 GB alone exceeds it.
  const grown = 4 * GB;
  mockRssSample = grown;
  await ReactTestRenderer.act(async () => {
    await jest.advanceTimersByTimeAsync(60_000);
  });
  expect(getAndroidRssReading).toHaveBeenCalledTimes(2);
  expect(runtime!.device!.rssBytes).toBe(grown);
  // RSS alone over the 55% budget flips the health indicator.
  expect(rssBudgetBytes(runtime!.device!)).toBeLessThan(grown);
  expect(runtime!.memoryHealthy).toBe(false);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

it('does not re-render when the sampled value is unchanged', async () => {
  const probe = jest.fn();
  function CountingProbe() {
    runtime = useApp();
    probe();
    return null;
  }
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(
      <AppProvider>
        <CountingProbe />
      </AppProvider>,
    );
  });
  await settle();
  await settle();

  const renders = probe.mock.calls.length;
  await ReactTestRenderer.act(async () => {
    await jest.advanceTimersByTimeAsync(60_000);
  });
  expect(getAndroidRssReading).toHaveBeenCalledTimes(2);
  expect(probe.mock.calls.length).toBe(renders);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

it('pauses while backgrounded and samples immediately on return', async () => {
  const tree = await renderApp();
  expect(getAndroidRssReading).toHaveBeenCalledTimes(1);

  emitAppState('background');
  await ReactTestRenderer.act(async () => {
    await jest.advanceTimersByTimeAsync(180_000);
  });
  expect(getAndroidRssReading).toHaveBeenCalledTimes(1);

  emitAppState('inactive');
  await ReactTestRenderer.act(async () => {
    await jest.advanceTimersByTimeAsync(180_000);
  });
  expect(getAndroidRssReading).toHaveBeenCalledTimes(1);

  mockRssSample = 1.5 * GB;
  await ReactTestRenderer.act(async () => {
    emitAppState('active');
  });
  await settle();
  expect(getAndroidRssReading).toHaveBeenCalledTimes(2);
  expect(runtime!.device!.rssBytes).toBe(1.5 * GB);

  // The periodic timer is re-armed after the foreground transition.
  await ReactTestRenderer.act(async () => {
    await jest.advanceTimersByTimeAsync(60_000);
  });
  expect(getAndroidRssReading).toHaveBeenCalledTimes(3);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
});

it('keeps the previous RSS when a sample is unavailable', async () => {
  // The sampler logs every unavailable sample; keep the expected warn out of
  // the test output.
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const tree = await renderApp();
  mockRssSample = null;
  await ReactTestRenderer.act(async () => {
    await jest.advanceTimersByTimeAsync(60_000);
  });
  expect(getAndroidRssReading).toHaveBeenCalledTimes(2);
  expect(runtime!.device!.rssBytes).toBe(INITIAL_RSS);
  expect(runtime!.memoryHealthy).toBe(true);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
  warn.mockRestore();
});

it('stops sampling after unmount', async () => {
  const tree = await renderApp();
  expect(getAndroidRssReading).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
  await ReactTestRenderer.act(async () => {
    await jest.advanceTimersByTimeAsync(180_000);
  });
  expect(getAndroidRssReading).toHaveBeenCalledTimes(1);
});
