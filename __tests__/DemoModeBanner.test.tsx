/**
 * First-launch download onboarding banner:
 * - Shown only while the mock engine is bound, with the recommended tier and
 *   its foreground model named.
 * - Dismissal is session-only: it survives a re-render but the component is not
 *   unmounted by App on tab switches.
 * - The "go to models" CTA only appears when the host supplies the callback.
 * - The banner is plain layout: no Modal and no TextInput to intercept input.
 */
import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Modal, Text, TextInput, TouchableOpacity } from 'react-native';
import { DemoModeBanner } from '../src/ui/components/DemoModeBanner';
import { useApp, type AppRuntime } from '../src/ui/context/AppContext';

jest.setTimeout(15000);

const mockUseApp = jest.fn();
jest.mock('../src/ui/context/AppContext', () => ({
  useApp: (...args: unknown[]) => mockUseApp(...args),
}));

const mockedUseApp = mockUseApp as jest.MockedFunction<typeof useApp>;

type TestNode = ReactTestRenderer.ReactTestInstance;

function runtime(overrides: Partial<AppRuntime> = {}): AppRuntime {
  return {
    usingMockEngine: true,
    recommendedTier: 2,
    ...overrides,
  } as unknown as AppRuntime;
}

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

function byAccessibilityLabel(
  tree: ReactTestRenderer.ReactTestRenderer,
  label: string,
): TestNode[] {
  return tree.root.findAll(n => n.props?.accessibilityLabel === label);
}

async function render(
  element: React.ReactElement,
): Promise<ReactTestRenderer.ReactTestRenderer> {
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => {
    tree = ReactTestRenderer.create(element);
  });
  return tree;
}

test('mock engine: shows the demo-mode hint, recommended tier, and model label', async () => {
  mockedUseApp.mockReturnValue(runtime());
  const tree = await render(<DemoModeBanner />);

  const texts = allTexts(tree).join('\n');
  expect(texts).toContain('演示模式：尚未加载本地模型');
  expect(texts).toContain('Tier-2');
  // Tier 2's foreground model, from modelsForTier(2).
  expect(texts).toContain('Qwen3.5 2B Unredacted-MAX Q8_0（前台）');

  const dismiss = findButton(tree, '知道了');
  expect(dismiss).toBeTruthy();
  expect(dismiss?.props.accessibilityRole).toBe('button');
  expect(dismiss?.props.accessibilityLabel).toBe('关闭演示模式提示');
});

test('real engine bound: renders nothing', async () => {
  mockedUseApp.mockReturnValue(runtime({ usingMockEngine: false }));
  const tree = await render(<DemoModeBanner />);
  expect(tree.toJSON()).toBeNull();
});

test('dismiss hides the banner for the session and stays hidden across re-renders', async () => {
  mockedUseApp.mockReturnValue(runtime());
  const tree = await render(<DemoModeBanner />);

  const dismiss = findButton(tree, '知道了')!;
  await ReactTestRenderer.act(async () => {
    dismiss.props.onPress();
  });
  expect(tree.toJSON()).toBeNull();

  // Simulate a parent re-render (e.g. incoming messages) while still on mock:
  // the dismissed flag must not be reset.
  await ReactTestRenderer.act(async () => {
    tree.update(<DemoModeBanner />);
  });
  expect(tree.toJSON()).toBeNull();
});

test('go-to-models CTA calls the host callback when provided', async () => {
  mockedUseApp.mockReturnValue(runtime());
  const onGoToModels = jest.fn();
  const tree = await render(<DemoModeBanner onGoToModels={onGoToModels} />);

  const cta = byAccessibilityLabel(tree, '前往模型页')[0];
  expect(cta).toBeTruthy();
  expect((cta.type as any) === TouchableOpacity || (cta.type as any)?.displayName === 'TouchableOpacity').toBe(true);
  expect(cta.props.accessibilityRole).toBe('button');

  await ReactTestRenderer.act(async () => {
    cta.props.onPress();
  });
  expect(onGoToModels).toHaveBeenCalledTimes(1);
});

test('without the callback the CTA is omitted and the banner still renders', async () => {
  mockedUseApp.mockReturnValue(runtime());
  const tree = await render(<DemoModeBanner />);

  expect(byAccessibilityLabel(tree, '前往模型页')).toHaveLength(0);
  expect(allTexts(tree).join('\n')).toContain('前往「模型」页');
});

test('inactive tab renders nothing even on the mock engine', async () => {
  mockedUseApp.mockReturnValue(runtime());
  const tree = await render(<DemoModeBanner active={false} />);
  expect(tree.toJSON()).toBeNull();
});

test('is plain layout: no Modal and no TextInput to intercept the composer', async () => {
  mockedUseApp.mockReturnValue(runtime());
  const tree = await render(<DemoModeBanner onGoToModels={() => undefined} />);

  expect(tree.root.findAllByType(Modal)).toHaveLength(0);
  expect(tree.root.findAllByType(TextInput)).toHaveLength(0);
});
