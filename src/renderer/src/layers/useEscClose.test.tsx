// @vitest-environment jsdom
/**
 * useEscClose × layer 栈 — MF-3 回归锚点。
 *
 * 场景：
 * 1. 真实 legacy `useEscClose` 浮层与 `LayerSurface` 叠加时按挂载顺序单次消费 Esc；
 * 2. 高层 `WebPermissionDialog`（已迁入 `DialogFrame` tier="critical"=60）与 z-50 / z-40
 *    `LayerSurface` 叠加时均由 critical 全局打断层优先消费 Esc；
 * 3. 同 window 上 `stopPropagation()` 置位 `cancelBubble` 后 `useEscClose` 让位。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LayerRoot from './LayerRoot';
import LayerSurface from './LayerSurface';
import { reset } from './layerStore';
import { resetEscapeOrder } from './escapeOrder';
import { useEscClose } from '../hooks/useEscClose';
import WebPermissionDialog from '../components/WebPermissionDialog';
import { useAirspaceStore } from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import { useWebPermissionStore } from '../store/webPermissionStore';

const ASK = {
  requestId: 'req-1',
  sessionId: 's1',
  origin: 'https://example.test',
  permission: 'geolocation',
};

let container: HTMLDivElement;
let root: Root;

function pressEscape(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  reset();
  resetEscapeOrder();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
  useWebPermissionStore.setState({ pending: null });
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    webPermissionAnswer: vi.fn().mockResolvedValue(undefined),
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  useWebPermissionStore.setState({ pending: null });
});

describe('useEscClose × layer 栈', () => {
  it('叠在 layer 之上的真实 legacy 对话框消费 Esc，背景 layer 保持打开', async () => {
    const layerClose = vi.fn();
    const legacyClose = vi.fn();
    function LegacyModal({ open }: { open: boolean }): JSX.Element | null {
      useEscClose(open, legacyClose);
      return open ? <div>legacy</div> : null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" z="z-40" source="test.backgroundLayer" onEscape={layerClose}>
            <div>background</div>
          </LayerSurface>
          <LegacyModal open={false} />
        </>,
      );
    });

    // 真实 legacy 对话框晚于 layer 打开 → 它在上面。
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" z="z-40" source="test.backgroundLayer" onEscape={layerClose}>
            <div>background</div>
          </LayerSurface>
          <LegacyModal open />
        </>,
      );
    });

    await act(async () => {
      pressEscape();
    });
    expect(legacyClose).toHaveBeenCalledTimes(1);
    expect(layerClose).not.toHaveBeenCalled();

    // 关闭 legacy 后再按一次才关背景 layer。
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" z="z-40" source="test.backgroundLayer" onEscape={layerClose}>
            <div>background</div>
          </LayerSurface>
          <LegacyModal open={false} />
        </>,
      );
    });
    await act(async () => {
      pressEscape();
    });
    expect(layerClose).toHaveBeenCalledTimes(1);
  });

  it('layer 晚于真实 legacy 打开时 layer 先关，legacy 保留', async () => {
    const layerClose = vi.fn();
    const legacyClose = vi.fn();
    function LegacyModal({ open }: { open: boolean }): JSX.Element | null {
      useEscClose(open, legacyClose);
      return open ? <div>legacy</div> : null;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LegacyModal open />
        </>,
      );
    });

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LegacyModal open />
          <LayerSurface mode="window" z="z-50" source="test.laterLayer" onEscape={layerClose}>
            <div>later</div>
          </LayerSurface>
        </>,
      );
    });

    await act(async () => {
      pressEscape();
    });
    expect(layerClose).toHaveBeenCalledTimes(1);
    expect(legacyClose).not.toHaveBeenCalled();
  });

  it('critical 档 WebPermissionDialog(60) 严格压过晚挂载的 LayerSurface(z-50) 与 legacy useEscClose', async () => {
    const layerClose = vi.fn();
    const legacyClose = vi.fn();
    function LegacyModal(): JSX.Element {
      useEscClose(true, legacyClose);
      return <div>legacy</div>;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <WebPermissionDialog />
        </>,
      );
    });
    await act(async () => {
      useWebPermissionStore.setState({ pending: ASK });
    });
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <WebPermissionDialog />
          <LayerSurface mode="window" z="z-50" source="test.laterZ50" onEscape={layerClose}>
            <div>later</div>
          </LayerSurface>
          <LegacyModal />
        </>,
      );
    });

    await act(async () => {
      pressEscape();
    });
    expect(useWebPermissionStore.getState().pending).toBeNull();
    expect(layerClose).not.toHaveBeenCalled();
    expect(legacyClose).not.toHaveBeenCalled();
  });

  it('子元素监听调用 stopPropagation() 置位 cancelBubble 时，useEscClose 让位不误关', async () => {
    const legacyClose = vi.fn();
    function LegacyModal(): JSX.Element {
      useEscClose(true, legacyClose);
      return <div id="legacy-child">child</div>;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root.render(<LegacyModal />);
    });
    const child = document.getElementById('legacy-child')!;
    const stopListener = (e: KeyboardEvent): void => {
      e.stopPropagation();
    };
    child.addEventListener('keydown', stopListener);
    try {
      await act(async () => {
        child.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(legacyClose).not.toHaveBeenCalled();
    } finally {
      child.removeEventListener('keydown', stopListener);
    }
  });

  it('低层 z-40 晚于高层 WebPermissionDialog(z-50) 挂载时，Esc 仍优先关闭高层权限弹窗', async () => {
    const layerClose = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <WebPermissionDialog />
        </>,
      );
    });
    await act(async () => {
      useWebPermissionStore.setState({ pending: ASK });
    });
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <WebPermissionDialog />
          <LayerSurface mode="window" z="z-40" source="test.lowerLater" onEscape={layerClose}>
            <div>lower</div>
          </LayerSurface>
        </>,
      );
    });

    await act(async () => {
      pressEscape();
    });
    expect(useWebPermissionStore.getState().pending).toBeNull();
    expect(layerClose).not.toHaveBeenCalled();
  });

  it('真实 legacy useEscClose 晚于低层 LayerSurface 挂载时优先消费 Esc；早于 LayerSurface 时让位', async () => {
    const legacyClose = vi.fn();
    const layerClose = vi.fn();
    function LegacyModal({ open }: { open: boolean }): JSX.Element | null {
      useEscClose(open, legacyClose);
      return open ? <div>legacy</div> : null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // 场景 1：Layer 先挂载，legacy 后挂载 → legacy 消费 Esc
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" z="z-40" source="test.baseLayer" onEscape={layerClose}>
            <div>base</div>
          </LayerSurface>
          <LegacyModal open={false} />
        </>,
      );
    });
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" z="z-40" source="test.baseLayer" onEscape={layerClose}>
            <div>base</div>
          </LayerSurface>
          <LegacyModal open />
        </>,
      );
    });
    await act(async () => {
      pressEscape();
    });
    expect(legacyClose).toHaveBeenCalledTimes(1);
    expect(layerClose).not.toHaveBeenCalled();

    // 场景 2：legacy 先挂载，Layer 后挂载 → Layer 消费 Esc
    legacyClose.mockClear();
    layerClose.mockClear();
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LegacyModal open />
        </>,
      );
    });
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LegacyModal open />
          <LayerSurface mode="window" z="z-40" source="test.topLayer" onEscape={layerClose}>
            <div>top</div>
          </LayerSurface>
        </>,
      );
    });
    await act(async () => {
      pressEscape();
    });
    expect(layerClose).toHaveBeenCalledTimes(1);
    expect(legacyClose).not.toHaveBeenCalled();
  });
});
