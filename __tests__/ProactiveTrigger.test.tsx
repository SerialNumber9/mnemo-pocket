/**
 * Proactive trigger card contract:
 * - The earliest due `ready` trigger is shown at most one at a time.
 * - Tapping the card body appends its text as an assistant message before
 *   marking it `sent`. A failed append leaves it `ready` for retry.
 * - Delivery and dismissal both hide the card for this session, even if the
 *   status write fails.
 * - The card falls back to `eventSummary` when no precomputed message exists.
 * - No due trigger means no card.
 *
 * The screen reads triggers through `facts.database` (FactStore's shared
 * driver). Both stores use real SQLite except for individual failure injections.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { FlatList, TextInput, TouchableOpacity } from 'react-native';
import type { SqlDriver } from '../src/core/db/SqlDriver';
import { migrate } from '../src/core/db/schema';
import type { FactStore } from '../src/core/memory/factStore';
import { MessageStore } from '../src/core/memory/messageStore';
import { DEFAULT_PERSONA_ID, PersonaStore } from '../src/core/memory/personaStore';
import { TriggerStore, TRIGGER_EXPIRE_MS } from '../src/core/memory/triggerStore';
import { ChatScreen, relativeDayLabel } from '../src/ui/screens/ChatScreen';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';
import { createNodeDriver } from '../src/core/__tests__/helpers/nodeDriver';

jest.setTimeout(15000);

const mockUseApp = jest.fn();
jest.mock('../src/ui/context/AppContext', () => ({
  useApp: (...args: unknown[]) => mockUseApp(...args),
}));

const mockedUseApp = mockUseApp as jest.MockedFunction<typeof useApp>;

type TestNode = ReactTestRenderer.ReactTestInstance;

function textOf(instance: TestNode): string {
  const flatten = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(flatten).join('');
    const node = value as TestNode;
    if (node && typeof node === 'object' && 'children' in node && 'type' in node) {
      return (node.children ?? []).map(flatten).join('');
    }
    return '';
  };
  return flatten(instance.children);
}

function findCard(tree: ReactTestRenderer.ReactTestRenderer): TestNode | undefined {
  return tree.root.findAll(n => n.props?.testID === 'proactive-trigger-card')[0];
}

function findDismiss(tree: ReactTestRenderer.ReactTestRenderer): TestNode {
  return tree.root.findAll(n => n.props?.testID === 'proactive-trigger-dismiss')[0];
}

function findCardMain(tree: ReactTestRenderer.ReactTestRenderer): TestNode {
  const card = findCard(tree);
  expect(card).toBeDefined();
  return card!.findAll(n => {
    const type = n.type as any;
    return type === TouchableOpacity || type?.displayName === 'TouchableOpacity';
  })[0];
}

function cardText(tree: ReactTestRenderer.ReactTestRenderer): string {
  const card = findCard(tree);
  return card ? textOf(card) : '';
}

async function setup(): Promise<{ db: SqlDriver; triggerStore: TriggerStore; close: () => void }> {
  const db = createNodeDriver();
  await migrate(db, { vec: false });
  await new PersonaStore(db).ensureDefault();
  return { db, triggerStore: new TriggerStore(db), close: () => (db as SqlDriver & { close(): void }).close() };
}

async function insertTrigger(
  db: SqlDriver,
  overrides: {
    id: string;
    triggerAt: number;
    eventSummary?: string;
    precomputedMessage?: string | null;
    status?: string;
    personaId?: string;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO proactive_triggers (id, persona_id, source_fact_id, event_summary, trigger_at,
       precomputed_message, precomputed_kv_path, status) VALUES (?, ?, NULL, ?, ?, ?, NULL, ?)`,
    [
      overrides.id,
      overrides.personaId ?? DEFAULT_PERSONA_ID,
      overrides.eventSummary ?? `事件 ${overrides.id}`,
      overrides.triggerAt,
      overrides.precomputedMessage === undefined ? `关怀 ${overrides.id}` : overrides.precomputedMessage,
      overrides.status ?? 'ready',
    ],
  );
}

interface Harness {
  runtime: AppRuntime;
  pushMessages: () => void;
}

function harness(db: SqlDriver): Harness {
  let messages: AppRuntime['messages'] = [];
  const runtime = {
    ready: true,
    usingMockEngine: true,
    persona: null,
    activePersonaId: 'default_aki',
    personas: [],
    messages,
    validFacts: [],
    device: null,
    tier: null,
    recommendedTier: 1,
    memoryHealthy: true,
    orchestrator: null,
    facts: { database: db } as unknown as FactStore,
    engine: null,
    downloads: null,
    downloadStates: {},
    setTierOverride: () => undefined,
    refreshState: async () => {
      messages = await new MessageStore(db).recent(DEFAULT_PERSONA_ID);
      runtime.messages = messages;
    },
    runDreamNow: async () => null,
    switchPersona: async () => ({ ok: false as const, reason: 'not_ready' as const }),
  } as unknown as AppRuntime;
  return {
    runtime,
    // Mimics refreshState landing new state: new messages array = new prop.
    pushMessages: () => {
      messages = [
        ...messages,
        {
          id: `m${messages.length}`,
          personaId: DEFAULT_PERSONA_ID,
          role: 'user',
          content: '刷新',
          extracted: false,
          createdAt: messages.length,
        },
      ];
      runtime.messages = messages;
    },
  };
}

async function flush(): Promise<void> {
  await ReactTestRenderer.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function render(h: Harness): Promise<ReactTestRenderer.ReactTestRenderer> {
  mockedUseApp.mockReturnValue(h.runtime);
  let tree!: ReactTestRenderer.ReactTestRenderer;
  // Model the provider re-render after refreshState reads the new chat history.
  const refreshState = h.runtime.refreshState;
  h.runtime.refreshState = async () => {
    await refreshState();
    tree.update(<ChatScreen />);
  };
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<ChatScreen />);
  });
  await flush();
  return tree;
}

async function refresh(tree: ReactTestRenderer.ReactTestRenderer, h: Harness): Promise<void> {
  h.pushMessages();
  await ReactTestRenderer.act(async () => {
    tree.update(<ChatScreen />);
  });
  await flush();
}

async function press(node: TestNode): Promise<void> {
  await ReactTestRenderer.act(async () => {
    await node.props.onPress();
  });
  await flush();
}

const DAY = 24 * 3600 * 1000;

beforeEach(() => mockedUseApp.mockReset());

it('shows the precomputed message of the due ready trigger', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000, precomputedMessage: '最近睡得好吗？' });
  const h = harness(db);
  const tree = await render(h);

  expect(findCard(tree)).toBeDefined();
  expect(cardText(tree)).toContain('最近睡得好吗？');
  // Not shown as the plain event summary.
  expect(cardText(tree)).not.toContain('事件 t1');

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('falls back to eventSummary when no precomputed message exists', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000, eventSummary: '明天有面试', precomputedMessage: null });
  const h = harness(db);
  const tree = await render(h);

  expect(cardText(tree)).toContain('明天有面试');

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('dismiss marks the trigger dismissed, hides it, and it stays hidden on refresh', async () => {
  const { db, triggerStore, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000 });
  const h = harness(db);
  const tree = await render(h);
  expect(findCard(tree)).toBeDefined();

  await press(findDismiss(tree));

  expect(findCard(tree)).toBeUndefined();
  expect(await triggerStore.listDueReady(DEFAULT_PERSONA_ID)).toHaveLength(0);
  const { rows } = await db.execute(`SELECT status FROM proactive_triggers WHERE id = 't1'`);
  expect(rows[0].status).toBe('dismissed');

  // A later refreshState (new messages) must not bring it back.
  await refresh(tree, h);
  expect(findCard(tree)).toBeUndefined();

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('the card body delivers the message, marks the trigger sent and hides it', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000 });
  const h = harness(db);
  const tree = await render(h);

  await press(findCardMain(tree));

  expect(findCard(tree)).toBeUndefined();
  const { rows } = await db.execute(`SELECT status FROM proactive_triggers WHERE id = 't1'`);
  expect(rows[0].status).toBe('sent');
  const messages = await db.execute('SELECT role, content FROM messages');
  expect(messages.rows).toEqual([{ role: 'assistant', content: '关怀 t1' }]);

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('appends the precomputed message to the chat as an assistant turn with extracted = 0', async () => {
  const { db, close } = await setup();
  const content = '明天面试加油！';
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000, precomputedMessage: content });
  const tree = await render(harness(db));

  await press(findCardMain(tree));

  const { rows } = await db.execute('SELECT persona_id, role, content, extracted FROM messages');
  expect(rows).toEqual([{ persona_id: DEFAULT_PERSONA_ID, role: 'assistant', content, extracted: 0 }]);
  expect(textOf(tree.root.findByType(FlatList))).toContain(content);

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('appends eventSummary when precomputedMessage is null', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000, eventSummary: '明天有面试', precomputedMessage: null });
  const tree = await render(harness(db));

  await press(findCardMain(tree));

  const { rows } = await db.execute('SELECT role, content FROM messages');
  expect(rows).toEqual([{ role: 'assistant', content: '明天有面试' }]);
  expect(textOf(tree.root.findByType(FlatList))).toContain('明天有面试');

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('leaves the trigger ready when append fails', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000 });
  const tree = await render(harness(db));
  const append = jest.spyOn(MessageStore.prototype, 'append').mockRejectedValueOnce(new Error('db busy'));
  const markStatus = jest.spyOn(TriggerStore.prototype, 'markStatus');

  await press(findCardMain(tree));

  expect(append).toHaveBeenCalledTimes(1);
  const { rows } = await db.execute(`SELECT status FROM proactive_triggers WHERE id = 't1'`);
  expect(rows[0].status).toBe('ready');
  expect(markStatus).not.toHaveBeenCalled();
  expect((await db.execute('SELECT id FROM messages')).rows).toHaveLength(0);
  expect(findCard(tree)).toBeDefined();

  await press(findCardMain(tree));
  expect(markStatus).toHaveBeenCalledWith('t1', 'sent');
  expect((await db.execute('SELECT id FROM messages')).rows).toHaveLength(1);
  expect(findCard(tree)).toBeUndefined();

  await ReactTestRenderer.act(async () => tree.unmount());
  jest.restoreAllMocks();
  close();
});

it('keeps the delivered message and hides the card for the session when markStatus fails', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000 });
  const h = harness(db);
  const tree = await render(h);
  const markStatus = jest.spyOn(TriggerStore.prototype, 'markStatus').mockRejectedValueOnce(new Error('db busy'));

  await press(findCardMain(tree));

  expect(markStatus).toHaveBeenCalledWith('t1', 'sent');
  const { rows } = await db.execute(`SELECT status FROM proactive_triggers WHERE id = 't1'`);
  expect(rows[0].status).toBe('ready');
  expect(findCard(tree)).toBeUndefined();
  expect(textOf(tree.root.findByType(FlatList))).toContain('关怀 t1');
  await refresh(tree, h);
  expect(findCard(tree)).toBeUndefined();
  const messages = await db.execute('SELECT role, content FROM messages');
  expect(messages.rows).toEqual([{ role: 'assistant', content: '关怀 t1' }]);

  await ReactTestRenderer.act(async () => tree.unmount());
  jest.restoreAllMocks();
  close();
});

it('delivers a double-tapped card once without interrupting a streaming reply', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000 });
  const h = harness(db);
  let finish!: () => void;
  const send = jest.fn((_text: string, options: { onToken: (text: string) => void }) => {
    options.onToken('正在回复');
    return new Promise<void>(resolve => {
      finish = resolve;
    });
  });
  h.runtime.orchestrator = { send, onInputChange: jest.fn() } as unknown as AppRuntime['orchestrator'];
  const tree = await render(h);
  const input = tree.root.findByType(TextInput);
  await ReactTestRenderer.act(async () => {
    input.props.onChangeText('你好');
  });
  let sending!: Promise<void>;
  await ReactTestRenderer.act(async () => {
    sending = input.props.onSubmitEditing();
  });

  const tap = findCardMain(tree).props.onPress;
  await ReactTestRenderer.act(async () => {
    await Promise.all([tap(), tap()]);
  });

  expect(send).toHaveBeenCalledTimes(1);
  expect(textOf(tree.root.findByType(FlatList))).toContain('关怀 t1');
  expect(textOf(tree.root.findByType(FlatList))).toContain('正在回复');
  expect((await db.execute('SELECT id FROM messages')).rows).toHaveLength(1);
  await ReactTestRenderer.act(async () => {
    finish();
    await sending;
  });

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('shows only the earliest due trigger, then the next after it is dismissed', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 'later', triggerAt: Date.now() - 30_000, precomputedMessage: '后一条' });
  await insertTrigger(db, { id: 'earlier', triggerAt: Date.now() - 60_000, precomputedMessage: '前一条' });
  const h = harness(db);
  const tree = await render(h);

  expect(cardText(tree)).toContain('前一条');
  expect(cardText(tree)).not.toContain('后一条');

  await press(findDismiss(tree));
  // Same refresh cycle reveals the next one.
  await flush();
  expect(findCard(tree)).toBeDefined();
  expect(cardText(tree)).toContain('后一条');

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('ignores triggers that are not ready or not yet due', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 'pending', triggerAt: Date.now() - 60_000, status: 'pending' });
  await insertTrigger(db, { id: 'future', triggerAt: Date.now() + 60_000 });
  const h = harness(db);
  const tree = await render(h);

  expect(findCard(tree)).toBeUndefined();

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('renders no card when there are no triggers', async () => {
  const { db, close } = await setup();
  const h = harness(db);
  const tree = await render(h);

  expect(findCard(tree)).toBeUndefined();

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('never re-shows a card whose markStatus failed', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 't1', triggerAt: Date.now() - 60_000 });
  const h = harness(db);
  // Simulate a DB write failure: the local session guard must still hold.
  jest.spyOn(TriggerStore.prototype, 'markStatus').mockRejectedValueOnce(new Error('db busy'));
  const tree = await render(h);
  expect(findCard(tree)).toBeDefined();

  await press(findDismiss(tree));
  expect(findCard(tree)).toBeUndefined();

  await refresh(tree, h);
  expect(findCard(tree)).toBeUndefined();

  await ReactTestRenderer.act(async () => tree.unmount());
  jest.restoreAllMocks();
  close();
});

it('no trigger store (facts unavailable) renders no card and does not throw', async () => {
  const h = harness(null as unknown as SqlDriver);
  h.runtime.facts = null;
  const tree = await render(h);
  expect(findCard(tree)).toBeUndefined();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('expires the stale head card and immediately shows the next due trigger', async () => {
  const { db, triggerStore, close } = await setup();
  const now = Date.now();
  // The head of the queue is 10 days late: past the 7-day window.
  await insertTrigger(db, { id: 'stale', triggerAt: now - 10 * DAY, precomputedMessage: '十天前的旧卡' });
  await insertTrigger(db, { id: 'fresh', triggerAt: now - DAY, precomputedMessage: '今天的卡' });
  const h = harness(db);
  const tree = await render(h);

  // refreshTriggers ran dismissExpired before listDueReady: the stale row is
  // dismissed in the DB and never rendered; the fresh one takes the card.
  expect(cardText(tree)).toContain('今天的卡');
  expect(cardText(tree)).not.toContain('十天前的旧卡');
  const { rows } = await db.execute(`SELECT status FROM proactive_triggers WHERE id = 'stale'`);
  expect(rows[0].status).toBe('dismissed');
  // The fresh trigger stays ready (not expired, not consumed).
  expect(await triggerStore.listDueReady(DEFAULT_PERSONA_ID)).toHaveLength(1);

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('keeps a trigger that is exactly seven days late, but expires one a millisecond older', async () => {
  const { db, close } = await setup();
  // Freeze the clock: otherwise the sweep runs a few milliseconds after the
  // fixture is written and "exactly 7 days" drifts into the expired side.
  const now = 1_800_000_000_000;
  jest.spyOn(Date, 'now').mockReturnValue(now);
  await insertTrigger(db, { id: 'edge', triggerAt: now - TRIGGER_EXPIRE_MS, precomputedMessage: '刚好七天' });
  const h = harness(db);
  const tree = await render(h);

  // `<` bound: exactly expireMs late is not "more than 7 days".
  expect(cardText(tree)).toContain('刚好七天');

  await ReactTestRenderer.act(async () => tree.unmount());
  jest.restoreAllMocks();
  close();
});

it('labels a trigger more than a day old with its age, and leaves a fresh one unlabeled', async () => {
  const { db, close } = await setup();
  const now = Date.now();
  await insertTrigger(db, { id: 'old', triggerAt: now - 3 * DAY, precomputedMessage: '三天前的关怀' });
  const h = harness(db);
  const tree = await render(h);

  expect(cardText(tree)).toContain('三天前的关怀');
  expect(cardText(tree)).toContain('3 天前');

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

it('shows no age label for a trigger that just became due', async () => {
  const { db, close } = await setup();
  await insertTrigger(db, { id: 'fresh', triggerAt: Date.now() - 60_000, precomputedMessage: '刚到期' });
  const h = harness(db);
  const tree = await render(h);

  const age = tree.root.findAll(n => n.props?.testID === 'proactive-trigger-age');
  expect(age).toHaveLength(0);
  expect(cardText(tree)).toContain('刚到期');

  await ReactTestRenderer.act(async () => tree.unmount());
  close();
});

describe('relativeDayLabel', () => {
  const T = 1_800_000_000_000;

  it('returns an empty string under 24 hours', () => {
    expect(relativeDayLabel(T, T)).toBe('');
    expect(relativeDayLabel(T, T + DAY - 1)).toBe('');
  });

  it('switches to "N 天前" at exactly 24h and floors thereafter', () => {
    expect(relativeDayLabel(T, T + DAY)).toBe('1 天前');
    // 47.9h still floors to one day.
    expect(relativeDayLabel(T, T + 47.9 * 3600 * 1000)).toBe('1 天前');
    expect(relativeDayLabel(T, T + 2 * DAY)).toBe('2 天前');
    expect(relativeDayLabel(T, T + 3 * DAY + 5)).toBe('3 天前');
  });
});
