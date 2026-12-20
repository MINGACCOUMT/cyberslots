// @vitest-environment jsdom
/**
 * useLayerEscape — window bubble 单 dispatcher：一次 Esc 只关栈顶，W > C。
 */

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useEscClose } from '../hooks/useEscClose';
import { resetEscapeOrder } from './escapeOrder';
import { useLayerEscape } from './useLayerEscape';

let container: HTMLDivElement;
let root: Root | null = null;

function Harness({
  a,
  b,
  onA,
  onB,
}: {
  a: boolean;
  b: boolean;
  onA: () => void;
  onB: () => void;
}): JSX.Element {
  // 同 seq / 同 priority，且 window 先注册（id 更小）：只有 scope rank 能让 W 赢。
  useLayerEscape(b, onB, { scope: 'window', priority: 40, seq: 1 });
  useLayerEscape(a, onA, { scope: 'column', priority: 40, seq: 1 });
  return <div>harness</div>;
}

async function mount(node: React.ReactNode): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(node);
  });
}

function pressEscape(options: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...options });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  resetEscapeOrder();
  document.body.innerHTML = '';
});

afterEach(async () => {
  resetEscapeOrder();
  if (root) await act(async () => root!.unmount());
  root = null;
});

describe('useLayerEscape', () => {
  it('双开时只关 window 栈顶，column 层不响应', async () => {
    const onA = vi.fn();
    const onB = vi.fn();
    await mount(<Harness a b onA={onA} onB={onB} />);
    await act(async () => {
      pressEscape();
    });
    expect(onB).toHaveBeenCalledTimes(1);
    expect(onA).not.toHaveBeenCalled();
  });

  it('window 层关闭后 column 层成为栈顶', async () => {
    const onA = vi.fn();
    const onB = vi.fn();
    await mount(<Harness a b={false} onA={onA} onB={onB} />);
    await act(async () => {
      pressEscape();
    });
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();
  });

  it('defaultPrevented 的 Esc 不再被全局消费', async () => {
    const onA = vi.fn();
    await mount(<Harness a b={false} onA={onA} onB={() => {}} />);
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    event.preventDefault();
    window.dispatchEvent(event);
    expect(onA).not.toHaveBeenCalled();
  });

  it('StrictMode 双挂载只注册一个栈顶', async () => {
    const onA = vi.fn();
    await mount(
      <StrictMode>
        <Harness a b={false} onA={onA} onB={() => {}} />
      </StrictMode>,
    );
    await act(async () => {
      pressEscape();
    });
    expect(onA).toHaveBeenCalledTimes(1);
  });

  it('A(z-50 layer) + B(legacy useEscClose) + C(z-40 layer 且晚挂载) 三层叠加时不死锁，按 Esc 只关 B', async () => {
    const onA = vi.fn();
    const onB = vi.fn();
    const onC = vi.fn();

    function LayerA(): JSX.Element {
      useLayerEscape(true, onA, { scope: 'window', priority: 50, seq: 1 });
      return null as never;
    }
    function LegacyB(): JSX.Element {
      useEscClose(true, onB);
      return null as never;
    }
    function LayerC(): JSX.Element {
      useLayerEscape(true, onC, { scope: 'window', priority: 40, seq: 2 });
      return null as never;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // 依次分三个 commit 挂载：A.order < B.order < C.order，但视觉栈顶为 A(50) < B(legacy 晚于 A) 且 C(40) 低于 A
    await act(async () => {
      root!.render(<LayerA />);
    });
    await act(async () => {
      root!.render(
        <>
          <LayerA />
          <LegacyB />
        </>,
      );
    });
    await act(async () => {
      root!.render(
        <>
          <LayerA />
          <LegacyB />
          <LayerC />
        </>,
      );
    });

    await act(async () => {
      pressEscape();
    });
    expect(onB).toHaveBeenCalledTimes(1);
    expect(onA).not.toHaveBeenCalled();
    expect(onC).not.toHaveBeenCalled();

    // 卸载 B 后继续按两次 Esc：必须按 A(50) → C(40) 顺序退出，无死锁
    await act(async () => {
      root!.render(
        <>
          <LayerA />
          <LayerC />
        </>,
      );
    });
    await act(async () => {
      pressEscape();
    });
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onC).not.toHaveBeenCalled();

    await act(async () => {
      root!.render(<LayerC />);
    });
    await act(async () => {
      pressEscape();
    });
    expect(onC).toHaveBeenCalledTimes(1);
  });

  it('useEscClose 忽略 isComposing / repeat / 修饰键组合，避免长按连剥或 IME 误关', async () => {
    const onClose = vi.fn();
    function LegacyModal(): JSX.Element {
      useEscClose(true, onClose);
      return <div>legacy</div>;
    }
    await mount(<LegacyModal />);
    await act(async () => {
      pressEscape({ isComposing: true });
      pressEscape({ repeat: true });
      pressEscape({ ctrlKey: true });
      pressEscape({ altKey: true });
      pressEscape({ metaKey: true });
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      pressEscape();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('高层 OverlaySurface(z-50, onEscape) 之下后挂低层 Settings(priority=20) 时，Esc 仍先关高层模态', async () => {
    const onModal = vi.fn();
    const onSettings = vi.fn();
    function Modal(): JSX.Element {
      useLayerEscape(true, onModal, { scope: 'window', priority: 50, seq: 1 });
      return null as never;
    }
    function Settings(): JSX.Element {
      useLayerEscape(true, onSettings, { scope: 'window', priority: 20, seq: 2 });
      return null as never;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<Modal />);
    });
    await act(async () => {
      root!.render(
        <>
          <Modal />
          <Settings />
        </>,
      );
    });
    await act(async () => {
      pressEscape();
    });
    expect(onModal).toHaveBeenCalledTimes(1);
    expect(onSettings).not.toHaveBeenCalled();
  });
});
