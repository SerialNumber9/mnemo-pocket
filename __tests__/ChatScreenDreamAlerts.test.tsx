/**
 * "整理记忆" alert contract:
 * - Every skippedReason gets honest copy. A skip must never claim the cycle
 *   "完成" or report processed/extracted counts, because nothing ran.
 * - Only an undefined skippedReason (a real cycle) shows "记忆整理完成" with
 *   the processed-message and extracted-fact counts.
 * - `mock_engine` (demo mode, no real model) says extraction is skipped rather
 *   than pretending a run happened.
 *
 * The AppContext hook is mocked; `runDreamNow` returns the report under test.
 * The user path is exercised by pressing the header button, not by calling
 * triggerDream directly.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, TouchableOpacity } from 'react-native';
import type { DreamReport } from '../src/core/extraction/dreamer';
import type { UpsertOutcome } from '../src/core/memory/factStore';
import { ChatScreen } from '../src/ui/screens/ChatScreen';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';

jest.setTimeout(15000);

const mockUseApp = jest.fn();
jest.mock('../src/ui/context/AppContext', () => ({
  useApp: (...args: unknown[]) => mockUseApp(...args),
}));

const mockedUseApp = mockUseApp as jest.MockedFunction<typeof useApp>;

interface Harness {
  runtime: AppRuntime;
}

function harness(runDreamNow: () => Promise<DreamReport | null>): Harness {
  const runtime = {
    ready: true,
    usingMockEngine: true,
    persona: null,
    activePersonaId: 'default_aki',
    personas: [],
    messages: [],
    validFacts: [],
    device: null,
    tier: null,
    recommendedTier: 1,
    memoryHealthy: true,
    orchestrator: null,
    facts: null,
    engine: null,
    downloads: null,
    downloadStates: {},
    setTierOverride: () => undefined,
    refreshState: jest.fn(async () => undefined),
    runDreamNow,
  } as unknown as AppRuntime;
  return { runtime };
}

type TestNode = ReactTestRenderer.ReactTestInstance;

function textOf(instance: TestNode): string {
  const render = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(render).join('');
    const node = value as TestNode;
    if (node && typeof node === 'object' && 'children' in node && 'type' in node) {
      return (node.children ?? []).map(render).join('');
    }
    return '';
  };
  return render(instance.children);
}

function findButton(tree: ReactTestRenderer.ReactTestRenderer, label: string): TestNode | undefined {
  return tree.root
    .findAll(n => {
      const type = n.type as any;
      return type === TouchableOpacity || type?.displayName === 'TouchableOpacity';
    })
    .find(node => textOf(node).includes(label));
}

async function renderChat(h: Harness): Promise<ReactTestRenderer.ReactTestRenderer> {
  mockedUseApp.mockReturnValue(h.runtime);
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<ChatScreen />);
  });
  return tree;
}

/** Presses the header "整理记忆" button and returns the single Alert call args. */
async function pressDream(
  tree: ReactTestRenderer.ReactTestRenderer,
  alertSpy: jest.SpyInstance,
): Promise<[string, string]> {
  const button = findButton(tree, '整理记忆');
  expect(button).toBeDefined();
  await ReactTestRenderer.act(async () => {
    await button!.props.onPress();
  });
  expect(alertSpy).toHaveBeenCalledTimes(1);
  const [title, body] = alertSpy.mock.calls[0] as [string, string];
  return [title, body];
}

const fact = (id: string): UpsertOutcome =>
  ({
    kind: 'inserted',
    fact: { id, personaId: '', entity: 'user', attribute: 'a', value: 'v' },
  }) as unknown as UpsertOutcome;

beforeEach(() => mockedUseApp.mockReset());

it('demo/mock engine says extraction is skipped, never "完成"', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const tree = await renderChat(
    harness(async () => ({
      skippedReason: 'mock_engine',
      processedMessages: 0,
      facts: [],
      episodicId: null,
      triggerId: null,
      precomputedTriggers: 0,
    })),
  );

  const [title, body] = await pressDream(tree, alertSpy);

  expect(title).toBe('记忆整理');
  expect(title).not.toBe('记忆整理完成');
  expect(body).toContain('演示模式');
  expect(body).toContain('不进行记忆提炼');
  expect(`${title}${body}`).not.toContain('完成');
  expect(`${title}${body}`).not.toContain('提取');

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('no_messages says there is nothing to sort out', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const tree = await renderChat(
    harness(async () => ({
      skippedReason: 'no_messages',
      processedMessages: 0,
      facts: [],
      episodicId: null,
      triggerId: null,
      precomputedTriggers: 0,
    })),
  );

  const [title, body] = await pressDream(tree, alertSpy);

  expect(title).toBe('记忆整理');
  expect(body).toBe('当前没有需要整理的对话。');
  expect(`${title}${body}`).not.toContain('完成');
  expect(`${title}${body}`).not.toContain('提取');

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('preempted explains that chat wins and the run retries later', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const tree = await renderChat(
    harness(async () => ({
      skippedReason: 'preempted',
      processedMessages: 0,
      facts: [],
      episodicId: null,
      triggerId: null,
      precomputedTriggers: 0,
    })),
  );

  const [title, body] = await pressDream(tree, alertSpy);

  expect(title).toBe('记忆整理');
  expect(body).toContain('对话优先');
  expect(body).toContain('自动重试');
  expect(`${title}${body}`).not.toContain('完成');
  expect(`${title}${body}`).not.toContain('提取');

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('mutex_denied says the engine is busy', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const tree = await renderChat(
    harness(async () => ({
      skippedReason: 'mutex_denied',
      processedMessages: 0,
      facts: [],
      episodicId: null,
      triggerId: null,
      precomputedTriggers: 0,
    })),
  );

  const [title, body] = await pressDream(tree, alertSpy);

  expect(title).toBe('记忆整理');
  expect(body).toBe('引擎正忙，稍后再试。');
  expect(`${title}${body}`).not.toContain('完成');
  expect(`${title}${body}`).not.toContain('提取');

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('a completed cycle reports the message and fact counts', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const tree = await renderChat(
    harness(async () => ({
      processedMessages: 2,
      facts: [fact('f1'), fact('f2')],
      episodicId: null,
      triggerId: null,
      precomputedTriggers: 0,
    })),
  );

  const [title, body] = await pressDream(tree, alertSpy);

  expect(title).toBe('记忆整理完成');
  expect(body).toContain('2 条消息');
  expect(body).toContain('2 条事实');

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('shows no alert at all when runDreamNow returns null', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const tree = await renderChat(harness(async () => null));

  const button = findButton(tree, '整理记忆');
  expect(button).toBeDefined();
  await ReactTestRenderer.act(async () => {
    await button!.props.onPress();
  });

  expect(alertSpy).not.toHaveBeenCalled();

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});
