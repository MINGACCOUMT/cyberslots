// @vitest-environment jsdom
/**
 * crossTreeConfirm — 跨树全局打断确认与静态语义档位（tier）回归测试。
 *
 * 覆盖：
 * 1. 真实 LayerRoot(window) + PromptEditorDialog + ConfirmActionDialog 分属平级分支：
 *    dirty 后点取消，确认框 zIndex > 编辑器、source='confirm.action'、Esc 只关确认框、放弃后才关编辑器；
 * 2. 业务 z="z-50" 模态触发 confirmAction：确认框仍严格更高，点遮罩按 cancel 且不误关下层；
 * 3. 单槽 confirmAction 原地替换（不经 close）：旧请求按 false 兑现、新请求拿到更高 seq、
 *    重聚焦安全默认取消键，且最终关闭后焦点归还原 opener；
 * 4. critical 弹窗内打开 Select：下拉面板落入 windowRoot 且 panelZ > 确认框 zIndex；
 * 5. ESCAPE_PRIORITY.pickerPanel 与晚挂载 legacy useEscClose 均向 critical 让位；
 * 6. LayerSurface / DialogFrame 同时传 tier 与 z 立即抛错。
 */

import { act, StrictMode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LayerRoot from './LayerRoot';
import LayerSurface from './LayerSurface';
import { useLayerParentPriority, useLayerParentScope } from './LayerScope';
import { reset } from './layerStore';
import { resetEscapeOrder } from './escapeOrder';
import { useLayerEscape } from './useLayerEscape';
import { ESCAPE_PRIORITY, LAYER_PRIORITY } from './zIndex';
import { useEscClose } from '../hooks/useEscClose';
import ConfirmActionDialog from '../components/ConfirmActionDialog';
import DialogFrame from '../components/DialogFrame';
import { Select } from '../components/Select';
import TrustDialog from '../components/TrustDialog';
import WorktreeDeleteDialog from '../components/WorktreeDeleteDialog';
import { PromptEditorDialog } from '../components/composer/PromptEditorDialog';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { chooseAction, confirmAction, notifyAction, useConfirmStore } from '../store/confirmStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import { usePromptsStore } from '../store/promptsStore';
import { useTrustStore } from '../store/trustStore';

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

function pressEscape(): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function getSurface(source: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-layer-source="${source}"]`);
  if (!el) throw new Error(`missing surface ${source}`);
  return el;
}

function zOf(el: HTMLElement): number {
  return Number(el.style.zIndex);
}

beforeEach(() => {
  reset();
  resetEscapeOrder();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
  useConfirmStore.setState({ pending: null });
  useTrustStore.setState({ pendingTrust: null });
  useChatStore.setState({ worktreeDeleteConfirm: null });
  usePromptsStore.setState({ items: [], loaded: true, loading: false, error: null });
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  useConfirmStore.setState({ pending: null });
  useTrustStore.setState({ pendingTrust: null });
  useChatStore.setState({ worktreeDeleteConfirm: null });
  reset();
  resetEscapeOrder();
});

describe('cross-tree global confirm layering', () => {
  it('PromptEditorDialog(tier="dialog") 与 ConfirmActionDialog(tier="critical") 分属平级分支仍不倒置', async () => {
    const onEditorClose = vi.fn();

    await mount(
      <>
        <LayerRoot scope="window" />
        <div id="branch-editor">
          <PromptEditorDialog open onClose={onEditorClose} />
        </div>
        <div id="branch-global">
          <ConfirmActionDialog />
        </div>
      </>,
    );

    const titleInput = document.getElementById('prompt-editor-title') as HTMLInputElement;
    await act(async () => {
      setInputValue(titleInput, 'draft title');
    });

    const cancelBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === '取消' || b.textContent?.trim() === 'Cancel',
    );
    expect(cancelBtn).toBeTruthy();

    await act(async () => {
      cancelBtn!.click();
    });

    const editorSurface = getSurface('prompts.editor');
    const confirmSurface = getSurface('confirm.action');
    expect(confirmSurface.dataset.layerPriority).toBe(String(LAYER_PRIORITY.critical));
    expect(editorSurface.dataset.layerPriority).toBe(String(LAYER_PRIORITY.dialog));
    expect(zOf(confirmSurface)).toBeGreaterThan(zOf(editorSurface));

    // 第一次 Esc 只关闭确认框，编辑弹窗保留且未调用 onEditorClose
    await act(async () => {
      pressEscape();
    });
    expect(useConfirmStore.getState().pending).toBeNull();
    expect(onEditorClose).not.toHaveBeenCalled();

    // 再次点击取消并确认放弃，才关闭编辑弹窗
    await act(async () => {
      cancelBtn!.click();
    });
    const discardBtn = Array.from(
      getSurface('confirm.action').querySelectorAll('button'),
    ).find((b) => b.className.includes('bg-err'));
    expect(discardBtn).toBeTruthy();
    await act(async () => {
      discardBtn!.click();
    });
    expect(onEditorClose).toHaveBeenCalledTimes(1);
  });

  it('legacy z-50 业务模态触发 confirmAction 时确认框严格更高，点遮罩按 cancel 且不误关下层', async () => {
    const onLegacyClose = vi.fn();
    let result: boolean | undefined;

    await mount(
      <>
        <LayerRoot scope="window" />
        <DialogFrame open onClose={onLegacyClose} closeOnBackdrop z="z-50" source="test.legacy50" ariaLabel="legacy50">
          <button
            id="trigger-confirm"
            onClick={() => {
              void confirmAction({ message: 'are you sure?', cancelLabel: 'Stay', confirmLabel: 'Go' }).then((v) => {
                result = v;
              });
            }}
          >
            open confirm
          </button>
        </DialogFrame>
        <ConfirmActionDialog />
      </>,
    );

    await act(async () => {
      document.getElementById('trigger-confirm')!.click();
    });

    const legacySurface = getSurface('test.legacy50');
    const confirmSurface = getSurface('confirm.action');
    expect(zOf(confirmSurface)).toBeGreaterThan(zOf(legacySurface));

    await act(async () => {
      confirmSurface.click();
    });
    expect(result).toBe(false);
    expect(onLegacyClose).not.toHaveBeenCalled();
  });

  it('confirmAction 单槽原地替换：旧请求兑现 false、新请求分配更高 seq、重聚焦取消键并保留原 opener', async () => {
    await mount(
      <>
        <button id="opener">opener</button>
        <LayerRoot scope="window" />
        <ConfirmActionDialog />
      </>,
    );

    const opener = document.getElementById('opener') as HTMLButtonElement;
    opener.focus();
    expect(document.activeElement).toBe(opener);

    let firstPromise!: Promise<boolean>;
    let secondPromise!: Promise<boolean>;

    await act(async () => {
      firstPromise = confirmAction({ message: 'first', cancelLabel: 'Cancel First' });
    });

    const confirmSurface = getSurface('confirm.action');
    const seq1 = Number(confirmSurface.dataset.layerSeq);
    const z1 = zOf(confirmSurface);
    expect(document.activeElement?.textContent).toBe('Cancel First');

    await act(async () => {
      secondPromise = confirmAction({ message: 'second', cancelLabel: 'Cancel Second' });
    });

    expect(await firstPromise).toBe(false);
    const seq2 = Number(confirmSurface.dataset.layerSeq);
    const z2 = zOf(confirmSurface);
    expect(seq2).toBeGreaterThan(seq1);
    expect(z2).toBeGreaterThan(z1);
    expect(document.activeElement?.textContent).toBe('Cancel Second');

    await act(async () => {
      (document.activeElement as HTMLButtonElement).click();
    });
    expect(await secondPromise).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('critical 弹窗内打开 Select 时下拉 panelZ 高于确认框 zIndex，且按 Esc 只关 Select', async () => {
    const onCritClose = vi.fn();
    function Harness(): JSX.Element {
      const [val, setVal] = useState('a');
      return (
        <>
          <LayerRoot scope="window" />
          <DialogFrame open onClose={onCritClose} tier="critical" source="test.criticalWithSelect" ariaLabel="crit">
            <Select value={val} onChange={setVal}>
              <option value="a">Option A</option>
              <option value="b">Option B</option>
            </Select>
          </DialogFrame>
        </>
      );
    }

    await mount(<Harness />);
    const critSurface = getSurface('test.criticalWithSelect');
    const trigger = critSurface.querySelector<HTMLButtonElement>('button[role="combobox"]')!;
    await act(async () => {
      trigger.click();
    });
    const listbox = document.querySelector<HTMLElement>('[role="listbox"]');
    expect(listbox).toBeTruthy();
    const portalPanel = listbox!.closest<HTMLElement>('[data-layer-popover]');
    expect(portalPanel).toBeTruthy();
    expect(zOf(portalPanel!)).toBeGreaterThan(zOf(critSurface));

    // 在触发钮上派发 Esc，仅关闭 Select，父 critical 保持打开
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onCritClose).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('critical 内部的 pickerPanel（继承父优先级）与归属子 legacy Popover 先于父 critical 关闭；被另一 critical 覆盖时让位', async () => {
    const c1Close = vi.fn();
    const c2Close = vi.fn();
    const pickerClose = vi.fn();
    const legacyClose = vi.fn();

    function InnerPicker({ open }: { open: boolean }): JSX.Element | null {
      const scope = useLayerParentScope();
      const parentPriority = useLayerParentPriority();
      useLayerEscape(open, pickerClose, {
        scope: scope ?? 'window',
        priority: Math.max(ESCAPE_PRIORITY.pickerPanel, parentPriority ?? 0),
      });
      return open ? <div>inner-picker</div> : null;
    }

    function InnerLegacy({ open }: { open: boolean }): JSX.Element | null {
      useEscClose(open, legacyClose);
      return open ? <div>inner-legacy</div> : null;
    }

    const { root } = await mount(
      <>
        <LayerRoot scope="window" />
        <LayerSurface mode="window" tier="critical" source="test.c1" onEscape={c1Close}>
          <InnerPicker open />
          <InnerLegacy open />
        </LayerSurface>
      </>,
    );

    // 归属 C1 的子 legacy 最晚挂载 → 第一次 Esc 只关子 legacy
    await act(async () => {
      pressEscape();
    });
    expect(legacyClose).toHaveBeenCalledTimes(1);
    expect(pickerClose).not.toHaveBeenCalled();
    expect(c1Close).not.toHaveBeenCalled();

    // 卸掉子 legacy 后，第二次 Esc 关闭继承了 60 优先级的子 picker
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" tier="critical" source="test.c1" onEscape={c1Close}>
            <InnerPicker open />
            <InnerLegacy open={false} />
          </LayerSurface>
        </>,
      );
    });
    await act(async () => {
      pressEscape();
    });
    expect(pickerClose).toHaveBeenCalledTimes(1);
    expect(c1Close).not.toHaveBeenCalled();

    // 当更高 seq 的 C2 覆盖 C1（C1 内仍有子 legacy）时，Esc 必须优先关闭 C2
    legacyClose.mockClear();
    c1Close.mockClear();
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" tier="critical" source="test.c1" onEscape={c1Close}>
            <InnerLegacy open />
          </LayerSurface>
          <LayerSurface mode="window" tier="critical" source="test.c2" onEscape={c2Close}>
            <div>c2</div>
          </LayerSurface>
        </>,
      );
    });
    await act(async () => {
      pressEscape();
    });
    expect(c2Close).toHaveBeenCalledTimes(1);
    expect(legacyClose).not.toHaveBeenCalled();
    expect(c1Close).not.toHaveBeenCalled();
  });

  it('两个并发 critical 宿主（Trust + ConfirmAction）：Trust 原地替换后压过 ConfirmAction 并先收 Esc', async () => {
    await mount(
      <>
        <LayerRoot scope="window" />
        <TrustDialog />
        <ConfirmActionDialog />
      </>,
    );

    await act(async () => {
      useTrustStore.getState().requestTrust({ engine: 'claude', cwd: '/tmp/a', resume: () => {} });
    });
    const trustSurface = getSurface('trust.confirm');
    const trustSeq1 = Number(trustSurface.dataset.layerSeq);

    await act(async () => {
      void confirmAction({ message: 'confirm B' });
    });
    const confirmSurface = getSurface('confirm.action');
    const confirmSeq = Number(confirmSurface.dataset.layerSeq);
    expect(confirmSeq).toBeGreaterThan(trustSeq1);

    await act(async () => {
      useTrustStore.getState().requestTrust({ engine: 'claude', cwd: '/tmp/c', resume: () => {} });
    });
    const trustSeq2 = Number(trustSurface.dataset.layerSeq);
    expect(trustSeq2).toBeGreaterThan(confirmSeq);
    expect(zOf(trustSurface)).toBeGreaterThan(zOf(confirmSurface));

    await act(async () => {
      pressEscape();
    });
    expect(useTrustStore.getState().pendingTrust).toBeNull();
    expect(useConfirmStore.getState().pending).not.toBeNull();
  });

  it('WorktreeDeleteDialog 原地替换请求时首帧重置 busy、聚焦取消键且容器 Enter 不误删', async () => {
    const confirmWorktreeDelete = vi.fn(() => new Promise<void>(() => {}));
    useChatStore.setState({ confirmWorktreeDelete });
    await mount(
      <>
        <LayerRoot scope="window" />
        <WorktreeDeleteDialog />
      </>,
    );

    await act(async () => {
      useChatStore.setState({
        worktreeDeleteConfirm: {
          sessionId: 's1',
          requestId: 1,
          precheck: { dirty: true, hasCommits: false, entries: [] },
        },
      });
    });
    const wtSurface = getSurface('worktree.delete');
    const seq1 = Number(wtSurface.dataset.layerSeq);

    const buttons1 = Array.from(wtSurface.querySelectorAll('button'));
    const confirmBtn1 = buttons1[buttons1.length - 1]!;
    await act(async () => {
      confirmBtn1.click();
    });
    expect(confirmBtn1.disabled).toBe(true);
    expect(confirmWorktreeDelete).toHaveBeenCalledTimes(1);

    await act(async () => {
      useChatStore.setState({
        worktreeDeleteConfirm: {
          sessionId: 's2',
          requestId: 2,
          precheck: { dirty: true, hasCommits: false, entries: [] },
        },
      });
    });
    const seq2 = Number(wtSurface.dataset.layerSeq);
    expect(seq2).toBeGreaterThan(seq1);
    const buttons2 = Array.from(wtSurface.querySelectorAll('button'));
    const cancelBtn2 = buttons2[0]!;
    const confirmBtn2 = buttons2[buttons2.length - 1]!;
    expect(confirmBtn2.disabled).toBe(false);
    expect(document.activeElement).toBe(cancelBtn2);

    // 在当前焦点上按 Enter 不应触发新的删除确认
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(confirmWorktreeDelete).toHaveBeenCalledTimes(1);
  });

  it('无 onEscape critical + 归属子 legacy + 晚挂载低层背景层不死锁（仅关闭子 legacy）', async () => {
    const legacyClose = vi.fn();
    const bgClose = vi.fn();

    function InnerLegacy(): JSX.Element {
      useEscClose(true, legacyClose);
      return <div>owned-legacy</div>;
    }

    const { root } = await mount(
      <>
        <LayerRoot scope="window" />
        <LayerSurface mode="window" tier="critical" source="test.noEscWithChild">
          <InnerLegacy />
        </LayerSurface>
      </>,
    );

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" tier="critical" source="test.noEscWithChild">
            <InnerLegacy />
          </LayerSurface>
          <LayerSurface mode="window" tier="dialog" source="test.lateBg40" onEscape={bgClose}>
            <div>late-bg</div>
          </LayerSurface>
        </>,
      );
    });

    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(ev);
    });
    expect(legacyClose).toHaveBeenCalledTimes(1);
    expect(bgClose).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true);
  });

  it('mounted=false→true 保活父 LayerSurface 与首帧可见子 LayerSurface / picker 不发生 seq 倒置', async () => {
    const parentClose = vi.fn();
    const childClose = vi.fn();

    function Harness({ open }: { open: boolean }): JSX.Element {
      return (
        <>
          <LayerRoot scope="window" />
          <LayerSurface mounted={open} active={open} mode="window" source="test.keepAliveParent" onEscape={parentClose}>
            <LayerSurface mode="window" source="test.immediateChild" onEscape={childClose}>
              <div>child</div>
            </LayerSurface>
          </LayerSurface>
        </>
      );
    }

    const { root } = await mount(<Harness open={false} />);
    await act(async () => {
      root.render(<Harness open />);
    });

    const parentSurf = getSurface('test.keepAliveParent');
    const childSurf = getSurface('test.immediateChild');
    expect(Number(childSurf.dataset.layerSeq)).toBeGreaterThan(Number(parentSurf.dataset.layerSeq));
    expect(zOf(childSurf)).toBeGreaterThan(zOf(parentSurf));

    await act(async () => {
      pressEscape();
    });
    expect(childClose).toHaveBeenCalledTimes(1);
    expect(parentClose).not.toHaveBeenCalled();
  });

  it('父 LayerSurface seqKey 更新（N → N+1）时，已打开的子 LayerSurface、pickerPanel 与 Select 同步升级 seq', async () => {
    const parentClose = vi.fn();
    const childClose = vi.fn();
    const pickerClose = vi.fn();

    function InnerPicker(): JSX.Element {
      const scope = useLayerParentScope();
      const parentPriority = useLayerParentPriority();
      useLayerEscape(true, pickerClose, {
        scope: scope ?? 'window',
        priority: Math.max(ESCAPE_PRIORITY.pickerPanel, parentPriority ?? 0),
      });
      return <div>picker</div>;
    }

    function Harness({ seqKey, showPicker = true }: { seqKey: number; showPicker?: boolean }): JSX.Element {
      const [val, setVal] = useState('a');
      return (
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" tier="dialog" source="test.parentSeqBump" seqKey={seqKey} onEscape={parentClose}>
            {showPicker ? <InnerPicker /> : null}
            <Select value={val} onChange={setVal}>
              <option value="a">A</option>
              <option value="b">B</option>
            </Select>
            <LayerSurface mode="window" source="test.childSeqBump" onEscape={childClose}>
              <div>child</div>
            </LayerSurface>
          </LayerSurface>
        </>
      );
    }

    const { root } = await mount(<Harness seqKey={1} />);
    const parentSurf = getSurface('test.parentSeqBump');
    const childSurf = getSurface('test.childSeqBump');
    const trigger = parentSurf.querySelector<HTMLButtonElement>('button[role="combobox"]')!;
    await act(async () => {
      trigger.click();
    });
    const getPanel = (): HTMLElement =>
      document.querySelector<HTMLElement>('[role="listbox"]')!.closest<HTMLElement>('[data-layer-popover]')!;
    const oldPanelZ = zOf(getPanel());

    // 父 seqKey 推进，父 seq 升到新值，子 LayerSurface / Select / picker 均应严格高于父层
    await act(async () => {
      root.render(<Harness seqKey={2} />);
    });
    expect(Number(childSurf.dataset.layerSeq)).toBeGreaterThan(Number(parentSurf.dataset.layerSeq));
    expect(zOf(childSurf)).toBeGreaterThan(zOf(parentSurf));
    const newPanelZ = zOf(getPanel());
    expect(newPanelZ).toBeGreaterThan(oldPanelZ);
    expect(newPanelZ).toBeGreaterThan(zOf(parentSurf));

    // 第一次 Esc 优先关闭重新取号且 priority=55 的 picker；收起 picker 后第二次 Esc 关闭子 LayerSurface
    await act(async () => {
      pressEscape();
    });
    expect(pickerClose).toHaveBeenCalledTimes(1);
    expect(childClose).not.toHaveBeenCalled();
    expect(parentClose).not.toHaveBeenCalled();

    await act(async () => {
      root.render(<Harness seqKey={2} showPicker={false} />);
    });
    await act(async () => {
      pressEscape();
    });
    expect(childClose).toHaveBeenCalledTimes(1);
    expect(parentClose).not.toHaveBeenCalled();
  });

  it('WorktreeDeleteDialog hasCommits=true（先合流按钮在前）打开与替换均优先聚焦取消键', async () => {
    await mount(
      <>
        <LayerRoot scope="window" />
        <WorktreeDeleteDialog />
      </>,
    );

    const openReq = (requestId: number, sessionId: string): void => {
      useChatStore.setState({
        worktreeDeleteConfirm: {
          sessionId,
          requestId,
          precheck: { dirty: true, hasCommits: true, entries: [] },
        },
      });
    };

    await act(async () => {
      openReq(1, 's-commits-1');
    });
    const wtSurface = getSurface('worktree.delete');
    expect(document.activeElement).toBe(wtSurface.querySelector('[data-autofocus]'));

    await act(async () => {
      openReq(2, 's-commits-2');
    });
    expect(document.activeElement).toBe(wtSurface.querySelector('[data-autofocus]'));
  });

  it('active critical LayerSurface 无 onEscape 时吞掉 Esc，不穿透关闭背景 dialog=40 层', async () => {
    const bgClose = vi.fn();
    await mount(
      <>
        <LayerRoot scope="window" />
        <LayerSurface mode="window" tier="dialog" source="test.bg40" onEscape={bgClose}>
          <div>bg</div>
        </LayerSurface>
        <LayerSurface mode="window" tier="critical" source="test.blockingNoEsc">
          <div>blocking</div>
        </LayerSurface>
      </>,
    );

    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(ev);
    });
    expect(bgClose).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true);
  });

  it('StrictMode 下 ConfirmActionDialog 替换及 alert / secondary 焦点与离场期重开正确', async () => {
    await mount(
      <StrictMode>
        <button id="sm-opener">sm-opener</button>
        <LayerRoot scope="window" />
        <ConfirmActionDialog />
      </StrictMode>,
    );
    const opener = document.getElementById('sm-opener') as HTMLButtonElement;
    opener.focus();

    let p1!: Promise<string>;
    await act(async () => {
      p1 = chooseAction({
        message: 'pick one',
        confirmLabel: 'Primary Choice',
        secondaryLabel: 'Secondary Choice',
        cancelLabel: 'Cancel Choice',
      });
    });
    const surf = getSurface('confirm.action');
    const seq1 = Number(surf.dataset.layerSeq);
    expect(document.activeElement?.textContent).toBe('Primary Choice');

    await act(async () => {
      notifyAction({ message: 'alert only', confirmLabel: 'Got It Alert' });
    });
    expect(await p1).toBe('cancel');
    const seq2 = Number(surf.dataset.layerSeq);
    expect(seq2).toBeGreaterThan(seq1);
    expect(document.activeElement?.textContent).toBe('Got It Alert');

    // 关闭进入离场期后立刻重开，仍取得更高 seq，关闭后归还原 opener
    await act(async () => {
      (document.activeElement as HTMLButtonElement).click();
    });
    await act(async () => {
      void confirmAction({ message: 'reopened', cancelLabel: 'Cancel Reopen' });
    });
    const seq3 = Number(surf.dataset.layerSeq);
    expect(seq3).toBeGreaterThan(seq2);
    expect(document.activeElement?.textContent).toBe('Cancel Reopen');

    await act(async () => {
      (document.activeElement as HTMLButtonElement).click();
    });
    expect(document.activeElement).toBe(opener);
  });

  it('pickerPanel 与晚挂载 legacy useEscClose 均向 window critical 层让位', async () => {
    const criticalClose = vi.fn();
    const pickerClose = vi.fn();
    const legacyClose = vi.fn();

    function PickerAndLegacy(): JSX.Element {
      useLayerEscape(true, pickerClose, { scope: 'window', priority: ESCAPE_PRIORITY.pickerPanel });
      useEscClose(true, legacyClose);
      return <div>picker-legacy</div>;
    }

    const { root } = await mount(
      <>
        <LayerRoot scope="window" />
        <LayerSurface mode="window" tier="critical" source="test.criticalEsc" onEscape={criticalClose}>
          <div>critical</div>
        </LayerSurface>
      </>,
    );

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" tier="critical" source="test.criticalEsc" onEscape={criticalClose}>
            <div>critical</div>
          </LayerSurface>
          <PickerAndLegacy />
        </>,
      );
    });

    await act(async () => {
      pressEscape();
    });
    expect(criticalClose).toHaveBeenCalledTimes(1);
    expect(pickerClose).not.toHaveBeenCalled();
    expect(legacyClose).not.toHaveBeenCalled();
  });

  it('LayerSurface / DialogFrame 同时传入 tier 与 z 时立即抛错', async () => {
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        mount(
          <LayerSurface mode="window" tier="dialog" z="z-40">
            <div>bad</div>
          </LayerSurface>,
        ),
      ).rejects.toThrow(/禁止同时传入/);

      await expect(
        mount(
          <DialogFrame open onClose={() => {}} tier="critical" z="z-50" ariaLabel="bad">
            <div>bad</div>
          </DialogFrame>,
        ),
      ).rejects.toThrow(/禁止同时传入/);
    } finally {
      consoleErr.mockRestore();
    }
  });
});
