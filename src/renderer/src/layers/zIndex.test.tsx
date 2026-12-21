// @vitest-environment jsdom
/**
 * zIndex & portalLayer 体系契约测试：
 * - 层带单调序、与 styles/index.css `.control-glow-overlay` 同值、`<main className="isolate">` 隔离；
 * - z-50 父弹窗内打开 z-40 Select / PopoverSurface：继承父 priority >= 50、显式 pointer-events:auto、
 *   点击选项生效且不误关父弹窗、Tab 焦点圈定覆盖 portal 下拉；
 * - Tip 常规层为 80（< ControlGlow 90 < Welcome 95 < Boot 100），peek 侧栏内按契约 801 压在 (30, 60)。
 */

import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LayerRoot from './LayerRoot';
import LayerSurface from './LayerSurface';
import { nextLayerSeq, reset } from './layerStore';
import {
  elevateAboveOverlayHost,
  ESCAPE_PRIORITY,
  LAYER_PRIORITY,
  LAYER_PRIORITY_CLASS,
  resolveLayerTierZ,
  Z_INDEX,
} from './zIndex';
import { zPriorityOf } from './layerStore';
import DialogFrame from '../components/DialogFrame';
import PopoverSurface from '../components/PopoverSurface';
import { Select } from '../components/Select';
import { Tip } from '../components/Tip';
import { SidebarOverlayContext } from '../components/sidebar/SidebarOverlayContext';
import { useAirspaceStore } from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';

const roots: Root[] = [];

async function mount(node: React.ReactNode): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(node);
  });
  return { container, root };
}

beforeEach(() => {
  reset();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  reset();
});

describe('Z_INDEX 单一真源与结构不变量', () => {
  it('根层叠上下文层带严格单调递增，无跨带撞号', () => {
    expect(Z_INDEX.shellOverlay).toBeLessThan(Z_INDEX.shellPopoverBackdrop);
    expect(Z_INDEX.shellPopoverBackdrop).toBeLessThan(Z_INDEX.shellPopover);
    expect(Z_INDEX.shellPopover).toBeLessThan(Z_INDEX.windowRoot);
    expect(Z_INDEX.windowRoot).toBeLessThan(Z_INDEX.windowPopoverFallbackBackdrop);
    expect(Z_INDEX.windowPopoverFallbackBackdrop).toBeLessThan(Z_INDEX.windowPopoverFallback);
    expect(Z_INDEX.windowPopoverFallback).toBeLessThan(Z_INDEX.toast);
    expect(Z_INDEX.toast).toBeLessThan(Z_INDEX.tooltip);
    expect(Z_INDEX.tooltip).toBeLessThan(Z_INDEX.controlGlow);
    expect(Z_INDEX.controlGlow).toBeLessThan(Z_INDEX.welcome);
    expect(Z_INDEX.welcome).toBeLessThan(Z_INDEX.boot);
    expect(LAYER_PRIORITY.dialog).toBeLessThan(LAYER_PRIORITY.confirm);
    expect(LAYER_PRIORITY.confirm).toBeLessThan(LAYER_PRIORITY.critical);
    expect(ESCAPE_PRIORITY.shellView).toBeLessThan(ESCAPE_PRIORITY.composerExpand);
    expect(ESCAPE_PRIORITY.composerExpand).toBeLessThan(ESCAPE_PRIORITY.pickerPanel);
    expect(LAYER_PRIORITY.confirm).toBeLessThan(ESCAPE_PRIORITY.pickerPanel);
    expect(ESCAPE_PRIORITY.pickerPanel).toBeLessThan(LAYER_PRIORITY.critical);
    expect(zPriorityOf(LAYER_PRIORITY_CLASS.dialog)).toBe(LAYER_PRIORITY.dialog);
    expect(zPriorityOf(LAYER_PRIORITY_CLASS.confirm)).toBe(LAYER_PRIORITY.confirm);
    expect(zPriorityOf(LAYER_PRIORITY_CLASS.critical)).toBe(LAYER_PRIORITY.critical);
    expect(() => resolveLayerTierZ('dialog', 'z-40')).toThrow(/禁止同时传入/);
    expect(resolveLayerTierZ('critical', undefined)).toBe('z-[60]');
    expect(resolveLayerTierZ(undefined, 'z-50')).toBe('z-50');
  });

  it('elevateAboveOverlayHost 始终将浮出侧栏内弹层约束在 (hostZ, windowRoot)（契约 801）', () => {
    for (const p of [10, 20, 30, 40, 50]) {
      const z = elevateAboveOverlayHost(p, Z_INDEX.shellOverlay);
      expect(z).toBeGreaterThan(Z_INDEX.shellOverlay);
      expect(z).toBeLessThan(Z_INDEX.windowRoot);
    }
  });

  it('styles/index.css `.control-glow-overlay` 与 Z_INDEX.controlGlow 同值，App.tsx `<main>` 带 isolate', () => {
    const css = readFileSync(resolve(__dirname, '../styles/index.css'), 'utf8');
    const glowBlock = /\.control-glow-overlay\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    const glowZ = Number(/z-index\s*:\s*(\d+)/.exec(glowBlock)?.[1]);
    expect(glowZ).toBe(Z_INDEX.controlGlow);

    const appTsx = readFileSync(resolve(__dirname, '../App.tsx'), 'utf8');
    expect(appTsx).toMatch(/<main\s+className="[^"]*\bisolate\b/);
  });
});

describe('父优先级继承与窗内 Select / PopoverSurface 交互', () => {
  it('z-50 父 DialogFrame 内打开 Select：落入 windowRoot、继承 priority>=50、pointer-events:auto 可点选且不误关父弹窗', async () => {
    const onDialogClose = vi.fn();
    const onChange = vi.fn();

    function Harness(): JSX.Element {
      const [val, setVal] = useState('a');
      return (
        <>
          <LayerRoot scope="window" />
          <DialogFrame open onClose={onDialogClose} closeOnBackdrop z="z-50" source="test.z50Dialog" ariaLabel="z50">
            <Select
              aria-label="pick"
              value={val}
              onChange={(nv) => {
                setVal(nv);
                onChange(nv);
              }}
            >
              <option value="a">Alpha</option>
              <option value="b">Beta</option>
            </Select>
          </DialogFrame>
        </>
      );
    }

    await mount(<Harness />);
    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    const dialogSurface = windowRoot.querySelector<HTMLElement>('[data-layer-source="test.z50Dialog"]')!;
    const trigger = dialogSurface.querySelector<HTMLButtonElement>('button[aria-label="pick"]')!;

    await act(async () => {
      trigger.click();
    });

    const listbox = windowRoot.querySelector<HTMLElement>('[role="listbox"]')!;
    const backdrop = windowRoot.querySelector<HTMLElement>('[data-airspace-safe="select-popup"].fixed.inset-0')!;
    expect(listbox).not.toBeNull();
    expect(backdrop).not.toBeNull();
    expect(listbox.parentElement).toBe(windowRoot);
    expect(listbox.style.pointerEvents).toBe('auto');
    expect(backdrop.style.pointerEvents).toBe('auto');
    expect(listbox.hasAttribute('data-layer-popover')).toBe(true);
    expect(Number(backdrop.style.zIndex)).toBeGreaterThan(Number(dialogSurface.style.zIndex));
    expect(Number(listbox.style.zIndex)).toBeGreaterThan(Number(backdrop.style.zIndex));

    const optB = listbox.querySelector<HTMLElement>('[data-value="b"]')!;
    await act(async () => {
      optB.click();
    });

    expect(onChange).toHaveBeenCalledWith('b');
    expect(onDialogClose).not.toHaveBeenCalled();
  });

  it('z-50 父弹窗内打开 z-40 PopoverSurface，其内再开二级 z-40 LayerSurface，三级严格递增不断链', async () => {
    function NestedHarness(): JSX.Element {
      const btnRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" z="z-50" source="test.level1">
            <button ref={btnRef}>anchor</button>
            <PopoverSurface open anchorRef={btnRef} z="z-40" backdropZ="z-30" source="test.level2">
              <LayerSurface mode="window" z="z-40" source="test.level3">
                <div>level3</div>
              </LayerSurface>
            </PopoverSurface>
          </LayerSurface>
        </>
      );
    }

    await mount(<NestedHarness />);
    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    const l1 = windowRoot.querySelector<HTMLElement>('[data-layer-source="test.level1"]')!;
    const l2 = windowRoot.querySelector<HTMLElement>('[data-airspace-popover]')!;
    const l3 = windowRoot.querySelector<HTMLElement>('[data-layer-source="test.level3"]')!;
    expect(Number(l2.style.zIndex)).toBeGreaterThan(Number(l1.style.zIndex));
    expect(Number(l3.style.zIndex)).toBeGreaterThan(Number(l2.style.zIndex));
  });

  it('Tip 常规层为 Z_INDEX.tooltip(80)；浮出侧栏宿主内严格落在 (30, 60)（契约 801）', async () => {
    vi.useFakeTimers();
    try {
      await mount(
        <Tip content="normal tip" delay={0}>
          <button type="button" data-testid="normal-btn">normal</button>
        </Tip>,
      );
      const normalBtn = document.querySelector<HTMLButtonElement>('[data-testid="normal-btn"]')!;
      await act(async () => {
        normalBtn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(20);
      });
      const normalTip = document.body.querySelector<HTMLElement>('[role="tooltip"]')!;
      expect(Number(normalTip.style.zIndex)).toBe(Z_INDEX.tooltip);

      await act(async () => {
        for (const r of roots.splice(0)) r.unmount();
      });
      document.body.innerHTML = '';

      await mount(
        <SidebarOverlayContext.Provider value={{ hostZ: Z_INDEX.shellOverlay, acquirePeekLock: () => () => {} }}>
          <Tip content="peek tip" interactive delay={0}>
            <button type="button" data-testid="peek-btn">peek</button>
          </Tip>
        </SidebarOverlayContext.Provider>,
      );
      const peekBtn = document.querySelector<HTMLButtonElement>('[data-testid="peek-btn"]')!;
      await act(async () => {
        peekBtn.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(20);
      });
      const peekTip = document.body.querySelector<HTMLElement>('[role="tooltip"]')!;
      expect(Number(peekTip.style.zIndex)).toBeGreaterThan(Z_INDEX.shellOverlay);
      expect(Number(peekTip.style.zIndex)).toBeLessThan(Z_INDEX.windowRoot);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closed Select and PopoverSurface inside window scope do not leak window seq across re-renders', async () => {
    let rerender!: () => void;
    function Harness(): JSX.Element {
      const [tick, setTick] = useState(0);
      const anchorRef = useRef<HTMLButtonElement>(null);
      rerender = () => setTick((n) => n + 1);
      return (
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" z="z-50" active mounted source="test.seqLeak">
            <div data-tick={tick}>
              <Select
                value="a"
                onChange={() => {}}
                items={[{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }]}
              />
              <button ref={anchorRef} type="button">anchor</button>
              <PopoverSurface open={false} anchorRef={anchorRef} source="test.closedPop">
                <div>hidden</div>
              </PopoverSurface>
            </div>
          </LayerSurface>
        </>
      );
    }

    await mount(<Harness />);
    const before = nextLayerSeq('window');
    for (let i = 0; i < 10; i += 1) {
      await act(async () => {
        rerender();
      });
    }
    const after = nextLayerSeq('window');
    // 10 次重渲染期间未打开过下拉/浮层：window seq 严格只递增刚才探测的 +1。
    expect(after - before).toBe(1);
  });

  it('coordinate-anchored PopoverSurface ignores unrelated scroll and closes on backdrop contextmenu', async () => {
    const onDismiss = vi.fn();
    function Harness(): JSX.Element {
      const unattachedRef = useRef<HTMLSpanElement | null>(null);
      return (
        <>
          <LayerRoot scope="window" />
          <div data-testid="other-scroll" style={{ overflow: 'auto' }} />
          <PopoverSurface
            open
            anchorRef={unattachedRef}
            anchorRect={{ left: 100, right: 100, top: 120, bottom: 120 }}
            onDismiss={onDismiss}
            source="test.coordCtx"
          >
            <div data-testid="ctx-panel">menu</div>
          </PopoverSurface>
        </>
      );
    }

    await mount(<Harness />);
    expect(document.querySelector('[data-testid="ctx-panel"]')).not.toBeNull();

    // 无关容器滚动不得误关坐标锚定右键菜单
    const otherScroll = document.querySelector<HTMLElement>('[data-testid="other-scroll"]')!;
    await act(async () => {
      otherScroll.dispatchEvent(new Event('scroll', { bubbles: false }));
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // 在遮罩上右键应阻止原生菜单并触发关闭
    const backdrop = document.querySelector<HTMLElement>('[data-layer-popover].fixed.inset-0')!;
    const ctxEvt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await act(async () => {
      backdrop.dispatchEvent(ctxEvt);
    });
    expect(ctxEvt.defaultPrevented).toBe(true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('searchable Select inside DialogFrame explicitly advances on Tab and returns to trigger on Shift+Tab', async () => {
    function Harness(): JSX.Element {
      const [val, setVal] = useState('a');
      return (
        <>
          <LayerRoot scope="window" />
          <DialogFrame open mode="window" z="z-50" onClose={() => {}} source="test.tabSelect">
            <button type="button" data-testid="first-btn">first</button>
            <Select
              value={val}
              onChange={setVal}
              searchable
              items={[
                { value: 'a', label: 'Alpha' },
                { value: 'b', label: 'Beta' },
              ]}
            />
            <button type="button" data-testid="last-btn">last</button>
          </DialogFrame>
        </>
      );
    }

    await mount(<Harness />);
    const firstBtn = document.querySelector<HTMLButtonElement>('[data-testid="first-btn"]')!;
    const lastBtn = document.querySelector<HTMLButtonElement>('[data-testid="last-btn"]')!;
    const selectTrigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    await act(async () => {
      selectTrigger.click();
    });
    const searchInput = document.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(searchInput).not.toBeNull();
    searchInput.focus();
    const tabEvt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => {
      searchInput.dispatchEvent(tabEvt);
    });
    expect(tabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(lastBtn);

    await act(async () => {
      selectTrigger.click();
    });
    const searchInput2 = document.querySelector<HTMLInputElement>('input[type="text"]')!;
    searchInput2.focus();
    const shiftTabEvt = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      searchInput2.dispatchEvent(shiftTabEvt);
    });
    expect(shiftTabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(selectTrigger);
    expect(document.activeElement).not.toBe(firstBtn);
  });

  it('searchable Select at the end of DialogFrame wraps Tab to first control without escaping dialog', async () => {
    function Harness(): JSX.Element {
      const [val, setVal] = useState('a');
      return (
        <>
          <LayerRoot scope="window" />
          <DialogFrame open mode="window" z="z-50" onClose={() => {}} source="test.tabSelectLast">
            <button type="button" data-testid="first-btn">first</button>
            <Select
              value={val}
              onChange={setVal}
              searchable
              items={[
                { value: 'a', label: 'Alpha' },
                { value: 'b', label: 'Beta' },
              ]}
            />
          </DialogFrame>
        </>
      );
    }

    await mount(<Harness />);
    const firstBtn = document.querySelector<HTMLButtonElement>('[data-testid="first-btn"]')!;
    const selectTrigger = document.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    await act(async () => {
      selectTrigger.click();
    });
    const searchInput = document.querySelector<HTMLInputElement>('input[type="text"]')!;
    searchInput.focus();
    const wrapEvt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => {
      searchInput.dispatchEvent(wrapEvt);
    });
    expect(wrapEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstBtn);
  });
});
