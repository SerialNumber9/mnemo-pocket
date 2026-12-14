/**
 * Chat regenerate UX contract (branch shou/regenerate-safe):
 * - While a send is in flight, the long-press "重新生成" action does nothing: no
 *   second generation can start behind the busy gate.
 * - A failed regenerate shows the inline error bar without touching the message
 *   list (no refreshState) and without a "重试" button.
 * - A stop during regenerate is silent: refreshState runs, no error.
 *
 * The orchestrator is mocked; DB-level replace-in-place semantics are covered
 * in src/core/__tests__/regenerateSafe.test.ts.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, Modal, Text, TextInput, TouchableOpacity } from 'react-native';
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

const USER: Message = {
  id: 'u1',
  personaId: '',
  role: 'user',
  content: '讲个故事',
  extracted: false,
  createdAt: 1,
};
const OLD_REPLY: Message = {
  id: 'a1',
  personaId: '',
  role: 'assistant',
  content: '旧回复',
  extracted: false,
  createdAt: 2,
};

interface Harness {
  runtime: AppRuntime;
  refreshState: jest.Mock;
}

function harness(orchestrator: Partial<AppRuntime['orchestrator']>, messages: Message[]): Harness {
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
  return { runtime, refreshState };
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

function findBubble(tree: ReactTestRenderer.ReactTestRenderer, label: string): TestNode | undefined {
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

/** Opens the long-press menu on the old reply and presses the requested action. */
async function pressReplyAction(
  tree: ReactTestRenderer.ReactTestRenderer,
  alertSpy: jest.SpyInstance,
  label: '重新生成' | '修改回复',
): Promise<void> {
  const bubble = findBubble(tree, '旧回复');
  expect(bubble).toBeDefined();
  await ReactTestRenderer.act(async () => {
    bubble!.props.onLongPress();
  });
  const actions = alertSpy.mock.calls[alertSpy.mock.calls.length - 1][2] as {
    text?: string;
    onPress?: () => void | Promise<void>;
  }[];
  const action = actions.find(a => a.text === label);
  expect(action).toBeDefined();
  await ReactTestRenderer.act(async () => {
    await action!.onPress!();
  });
}

beforeEach(() => mockedUseApp.mockReset());

it('does not regenerate while a send is busy', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  let resolveSend!: (value: unknown) => void;
  const send = jest.fn(
    () =>
      new Promise(resolve => {
        resolveSend = resolve;
      }),
  ) as unknown as jest.Mock;
  const regenerate = jest.fn();
  const h = harness({ send, regenerate }, [{ ...USER }, { ...OLD_REPLY }]);
  const tree = await renderChat(h);

  const input = tree.root.findByType(TextInput);
  await ReactTestRenderer.act(async () => {
    input.props.onChangeText('在忙');
  });
  const sendBtn = findBubble(tree, '发送');
  await ReactTestRenderer.act(async () => {
    sendBtn!.props.onPress();
  });

  // Busy: the long-press menu still opens, but regenerate must not start.
  await pressReplyAction(tree, alertSpy, '重新生成');
  expect(regenerate).not.toHaveBeenCalled();

  await ReactTestRenderer.act(async () => {
    resolveSend({});
  });

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('regenerates when idle and refreshes the list on success', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const regenerate = jest.fn().mockResolvedValue({});
  const h = harness({ regenerate }, [{ ...USER }, { ...OLD_REPLY }]);
  const tree = await renderChat(h);

  await pressReplyAction(tree, alertSpy, '重新生成');

  expect(regenerate).toHaveBeenCalledTimes(1);
  expect(regenerate.mock.calls[0][0]).toBe('a1');
  expect(h.refreshState).toHaveBeenCalledTimes(1);
  expect(findErrorRow(tree)).toBeUndefined();

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('shows a non-retryable inline error when regenerate fails, keeping the list', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const regenerate = jest.fn().mockRejectedValue(new Error('temporary inference error'));
  const h = harness({ regenerate }, [{ ...USER }, { ...OLD_REPLY }]);
  const tree = await renderChat(h);

  await pressReplyAction(tree, alertSpy, '重新生成');

  const errorRow = findErrorRow(tree);
  expect(errorRow).toBeDefined();
  expect(textOf(errorRow!)).toContain('temporary inference error');
  // No retry button on a regenerate failure, and the old reply is still shown.
  expect(textOf(errorRow!)).not.toContain('重试');
  expect(h.refreshState).not.toHaveBeenCalled();
  expect(tree.root.findAllByType(Text).map(textOf)).toContain('旧回复');

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('treats a stop during regenerate as silent', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const regenerate = jest.fn().mockRejectedValue(new SendStoppedError());
  const h = harness({ regenerate }, [{ ...USER }, { ...OLD_REPLY }]);
  const tree = await renderChat(h);

  await pressReplyAction(tree, alertSpy, '重新生成');

  expect(findErrorRow(tree)).toBeUndefined();
  expect(h.refreshState).toHaveBeenCalledTimes(1);

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});

it('shows the edit error and keeps the draft open until a corrected reply is saved', async () => {
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const editReply = jest.fn(async () => undefined).mockRejectedValueOnce(new Error('回复内容不能为空'));
  const h = harness({ editReply }, [{ ...USER }, { ...OLD_REPLY }]);
  const tree = await renderChat(h);
  await pressReplyAction(tree, alertSpy, '修改回复');

  const modal = () => tree.root.findByType(Modal);
  const saveDraft = async (draft: string) => {
    await ReactTestRenderer.act(async () => {
      modal().findByType(TextInput).props.onChangeText(draft);
    });
    await ReactTestRenderer.act(async () => {
      await findBubble(tree, '保存')!.props.onPress();
    });
  };

  await saveDraft('   ');
  expect(editReply).toHaveBeenCalledWith(OLD_REPLY.id, '   ');
  expect(alertSpy).toHaveBeenCalledWith('保存失败', '回复内容不能为空');
  expect(modal().props.visible).toBe(true);
  expect(modal().findByType(TextInput).props.value).toBe('   ');
  expect(h.refreshState).not.toHaveBeenCalled();

  await saveDraft('新回复');
  expect(editReply).toHaveBeenLastCalledWith(OLD_REPLY.id, '新回复');
  expect(h.refreshState).toHaveBeenCalledTimes(1);
  expect(modal().props.visible).toBe(false);

  alertSpy.mockRestore();
  await ReactTestRenderer.act(async () => tree.unmount());
});
