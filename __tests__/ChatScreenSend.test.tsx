/**
 * Chat send UX contract:
 * - A failed send shows an inline, retryable error instead of silently clearing
 *   the composer; retrying resends the same text.
 * - The stop button aborts generation, keeps the streamed partial reply, and
 *   never renders a failure.
 * - A successful send leaves no error behind.
 *
 * The orchestrator is mocked here; the DB-side "no orphan user message" rule is
 * covered against the real orchestrator in
 * src/core/__tests__/sendFailure.test.ts.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Text, TextInput, TouchableOpacity } from 'react-native';
import type { Message } from '../src/core/memory/messageStore';
import { SendStoppedError } from '../src/core/orchestrator/chatOrchestrator';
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
  setMessages: (next: Message[]) => void;
  refreshState: jest.Mock;
}

function harness(orchestrator: Partial<AppRuntime['orchestrator']>): Harness {
  let messages: Message[] = [];
  const refreshState = jest.fn(async () => undefined);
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
    orchestrator: {
      send: jest.fn(),
      regenerate: jest.fn(),
      stop: jest.fn(async () => undefined),
      editReply: jest.fn(),
      pinMessageAsMemory: jest.fn(),
      onInputChange: jest.fn(),
      ...orchestrator,
    } as unknown as AppRuntime['orchestrator'],
    facts: null,
    engine: null,
    downloads: null,
    downloadStates: {},
    setTierOverride: () => undefined,
    refreshState,
    runDreamNow: async () => null,
    switchPersona: async () => ({ ok: false as const, reason: 'not_ready' as const }),
  } as unknown as AppRuntime;
  return {
    runtime,
    refreshState,
    setMessages: next => {
      messages = next;
      runtime.messages = next;
    },
  };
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

function allTexts(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return tree.root.findAllByType(Text).map(textOf);
}

function findButton(tree: ReactTestRenderer.ReactTestRenderer, label: string): TestNode | undefined {
  return tree.root
    .findAll(n => {
      const type = n.type as any;
      return type === TouchableOpacity || type?.displayName === 'TouchableOpacity';
    })
    .find(node => textOf(node).includes(label));
}

function findErrorRow(tree: ReactTestRenderer.ReactTestRenderer): TestNode | undefined {
  return tree.root.findAll(n => n.props?.testID === 'chat-send-error')[0];
}

async function renderChat(h: Harness): Promise<ReactTestRenderer.ReactTestRenderer> {
  mockedUseApp.mockReturnValue(h.runtime);
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(<ChatScreen />);
  });
  return tree;
}

async function typeAndSend(tree: ReactTestRenderer.ReactTestRenderer, text: string) {
  const input = tree.root.findByType(TextInput);
  await ReactTestRenderer.act(async () => {
    input.props.onChangeText(text);
  });
  const send = findButton(tree, '发送');
  expect(send).toBeDefined();
  await ReactTestRenderer.act(async () => {
    await send!.props.onPress();
  });
}

beforeEach(() => mockedUseApp.mockReset());

it('shows an inline error with retry when send fails, and retry re-sends once', async () => {
  const send = jest.fn().mockRejectedValue(new Error('Background extraction is active; retry shortly'));
  const h = harness({ send });
  const tree = await renderChat(h);

  await typeAndSend(tree, '你好');

  // Visible error, no Alert, and the technical text is translated.
  expect(findErrorRow(tree)).toBeDefined();
  const texts = allTexts(tree);
  expect(texts.some(t => t.includes('后台记忆整理正在占用模型'))).toBe(true);
  expect(findButton(tree, '重试')).toBeDefined();

  // Retry resends the original text verbatim.
  const retry = findButton(tree, '重试');
  await ReactTestRenderer.act(async () => {
    await retry!.props.onPress();
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][0]).toBe('你好');
  expect(send.mock.calls[1][0]).toBe('你好');

  await ReactTestRenderer.act(async () => tree.unmount());
});

it('stop aborts generation, keeps the partial reply, and shows no error', async () => {
  let resolveSend!: (value: unknown) => void;
  const send = jest.fn(
    (
      _text: string,
      opts: { onToken?: (partial: string, delta: string) => void },
    ): Promise<unknown> => {
      // Stream a partial reply, then hang until the test resolves it.
      opts.onToken?.('正在', '正在');
      opts.onToken?.('正在回复', '回复');
      return new Promise(resolve => {
        resolveSend = resolve;
      });
    },
  ) as unknown as jest.Mock;
  const stop = jest.fn(async () => undefined);
  const h = harness({ send, stop });
  const tree = await renderChat(h);

  const input = tree.root.findByType(TextInput);
  await ReactTestRenderer.act(async () => {
    input.props.onChangeText('讲个故事');
  });
  const sendBtn = findButton(tree, '发送');
  let sendDone!: Promise<void>;
  await ReactTestRenderer.act(async () => {
    sendDone = sendBtn!.props.onPress();
  });

  // While busy the send button is replaced by stop, and the streamed text shows.
  expect(findButton(tree, '发送')).toBeUndefined();
  const stopBtn = findButton(tree, '停止');
  expect(stopBtn).toBeDefined();
  expect(allTexts(tree).some(t => t.includes('正在回复'))).toBe(true);

  await ReactTestRenderer.act(async () => {
    await stopBtn!.props.onPress();
  });
  expect(stop).toHaveBeenCalledTimes(1);

  // The partial reply is persisted and comes back via refreshState; no error.
  h.setMessages([
    { id: 'u1', personaId: '', role: 'user', content: '讲个故事', extracted: false, createdAt: 1 },
    { id: 'a1', personaId: '', role: 'assistant', content: '正在回复', extracted: false, createdAt: 2 },
  ]);
  await ReactTestRenderer.act(async () => {
    resolveSend({ assistantMessage: { id: 'a1', content: '正在回复' } });
    await sendDone;
  });

  expect(findErrorRow(tree)).toBeUndefined();
  expect(allTexts(tree).some(t => t.includes('正在回复'))).toBe(true);

  await ReactTestRenderer.act(async () => tree.unmount());
});

it('a stop before any token suppresses the error row', async () => {
  const send = jest.fn().mockRejectedValue(new SendStoppedError());
  const h = harness({ send });
  const tree = await renderChat(h);

  await typeAndSend(tree, '你好');

  expect(findErrorRow(tree)).toBeUndefined();
  expect(allTexts(tree).some(t => t.includes('重试'))).toBe(false);

  await ReactTestRenderer.act(async () => tree.unmount());
});

it('a successful send leaves no error', async () => {
  const send = jest.fn().mockResolvedValue({});
  const h = harness({ send });
  const tree = await renderChat(h);

  await typeAndSend(tree, '你好');
  expect(send).toHaveBeenCalledTimes(1);
  expect(findErrorRow(tree)).toBeUndefined();

  await ReactTestRenderer.act(async () => tree.unmount());
});
