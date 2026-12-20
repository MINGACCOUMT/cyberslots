// @vitest-environment jsdom
/**
 * DialogFrame 统一契约测试：
 * - Esc 走全局 layer 栈（window bubble 单 dispatcher）并 preventDefault
 * - 打开时焦点移入 data-autofocus 元素
 * - 非输入区/非按钮焦点下 Enter 触发 onEnter
 * - Shift+Tab / Tab 在弹窗内循环
 * - 关闭时保留 DOM 播离场动画，动画结束后卸载
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DialogFrame, { DialogFooter, DialogHeader } from './DialogFrame';
import { reset } from '../layers/layerStore';
import { expectRootPath, mountWithLayerRoot } from '../layers/testUtils';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

beforeEach(() => {
  reset();
  vi.useFakeTimers();
});

const key = (type: string, init: KeyboardEventInit): KeyboardEvent =>
  new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });

describe('DialogFrame contract', () => {
  it('moves focus to data-autofocus and confirms on Enter', async () => {
    const onClose = vi.fn();
    const onEnter = vi.fn();
    await mount(
      <DialogFrame open onClose={onClose} onEnter={onEnter}>
        <button data-autofocus>ok</button>
        <button>cancel</button>
      </DialogFrame>,
    );
    // DialogFrame 经 OverlaySurface 渲染：window 模式 portal 到 document.body。
    const ok = document.querySelector<HTMLButtonElement>('[data-autofocus]')!;
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {});
    expect(document.activeElement).toBe(ok);

    dialog.dispatchEvent(key('keydown', { key: 'Enter' }));
    expect(onEnter).toHaveBeenCalledTimes(1);
  });

  it('window bubble 阶段消费 Escape 并保持离场 DOM', async () => {
    const onClose = vi.fn();
    const onEnter = vi.fn();
    const { root } = await mount(
      <DialogFrame open onClose={onClose} onEnter={onEnter}>
        <button data-autofocus>ok</button>
        <button>cancel</button>
      </DialogFrame>,
    );
    const ev = key('keydown', { key: 'Escape' });
    document.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 关闭后仍挂载并带离场类，动画计时结束才卸载。
    await act(async () => {
      root.render(
        <DialogFrame open={false} onClose={onClose} onEnter={onEnter}>
          <button data-autofocus>ok</button>
          <button>cancel</button>
        </DialogFrame>,
      );
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.className).toContain('modal-scale-out');
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps Tab inside the dialog', async () => {
    const onClose = vi.fn();
    await mount(
      <DialogFrame open onClose={onClose}>
        <button data-autofocus>ok</button>
        <button>cancel</button>
      </DialogFrame>,
    );
    const ok = document.querySelector<HTMLButtonElement>('[data-autofocus]')!;
    const cancel = document.querySelectorAll<HTMLButtonElement>('button')[1]!;
    await act(async () => {});
    ok.focus();
    const ev = key('keydown', { key: 'Tab', shiftKey: true });
    ok.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cancel);
  });

  it('root 路径：无父级 → window root，z-40 面内联 zIndex = 4,000,00x', async () => {
    const h = await mountWithLayerRoot(
      'window',
      <DialogFrame open onClose={() => undefined}>
        <button data-autofocus>ok</button>
      </DialogFrame>,
    );
    const surface = document.body.querySelector('[data-layer-source="dialog.frame"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerScope).toBe('window');
    expect(surface.dataset.layerPriority).toBe('40');
    expect(surface.style.zIndex).toBe(
      String(40 * 100000 + Number(surface.dataset.layerSeq)),
    );
    await h.unmount();
  });

  it('root 路径：ChatView 父 C → column root（不被 W root 抢走）', async () => {
    const h = await mountWithLayerRoot(
      'column',
      <DialogFrame open onClose={() => undefined}>
        <button data-autofocus>ok</button>
      </DialogFrame>,
      'column',
    );
    const surface = h.container.querySelector('[data-layer-source="dialog.frame"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerScope).toBe('column');
    expect(surface.style.zIndex).toBe(
      String(40 * 100000 + Number(surface.dataset.layerSeq)),
    );
    await h.unmount();
  });

  it('DialogHeader / DialogFooter 默认零边框线，scrollDivider 显式挂出分割线与语义锚点（公理 D3）', async () => {
    await mount(
      <DialogFrame open onClose={() => undefined} ariaLabel="slots-test">
        <DialogHeader className="px-5 pt-4 pb-2">
          <span>静态顶栏</span>
        </DialogHeader>
        <DialogFooter className="px-5 py-3">
          <button data-autofocus>确认</button>
        </DialogFooter>
      </DialogFrame>,
    );
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.dataset.surfaceRole).toBe('dialog');
    const hdr = dialog.querySelector<HTMLElement>('[data-dialog-header]')!;
    const ftr = dialog.querySelector<HTMLElement>('[data-dialog-footer]')!;
    expect(hdr.className).not.toContain('border-b');
    expect(hdr.hasAttribute('data-scroll-divider')).toBe(false);
    expect(ftr.className).not.toContain('border-t');
    expect(ftr.hasAttribute('data-scroll-divider')).toBe(false);

    await mount(
      <DialogFrame open onClose={() => undefined} ariaLabel="scroll-slots-test">
        <DialogHeader scrollDivider dividerClassName="border-line/50" className="px-4 py-3">
          <span>滚动顶栏</span>
        </DialogHeader>
        <DialogFooter scrollDivider dividerClassName="border-line/40" className="px-4 py-2.5">
          <span>状态条</span>
        </DialogFooter>
      </DialogFrame>,
    );
    const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]');
    const scrollDialog = dialogs[dialogs.length - 1]!;
    const sHdr = scrollDialog.querySelector<HTMLElement>('[data-dialog-header]')!;
    const sFtr = scrollDialog.querySelector<HTMLElement>('[data-dialog-footer]')!;
    expect(sHdr.className).toContain('border-b');
    expect(sHdr.className).toContain('border-line/50');
    expect(sHdr.hasAttribute('data-scroll-divider')).toBe(true);
    expect(sFtr.className).toContain('border-t');
    expect(sFtr.className).toContain('border-line/40');
    expect(sFtr.hasAttribute('data-scroll-divider')).toBe(true);
  });

  it('DialogHeader / DialogFooter 传入 items-start / items-stretch 时不被默认 items-center 覆盖', async () => {
    await mount(
      <DialogFrame open onClose={() => undefined} ariaLabel="align-slots-test">
        <DialogHeader className="items-start px-5 pt-4">
          <span>左顶对齐</span>
        </DialogHeader>
        <DialogFooter className="items-end px-5 pb-3">
          <button data-autofocus>底齐</button>
        </DialogFooter>
      </DialogFrame>,
    );
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const hdr = dialog.querySelector<HTMLElement>('[data-dialog-header]')!;
    const ftr = dialog.querySelector<HTMLElement>('[data-dialog-footer]')!;
    expect(hdr.className.split(/\s+/)).toContain('items-start');
    expect(hdr.className.split(/\s+/)).not.toContain('items-center');
    expect(ftr.className.split(/\s+/)).toContain('items-end');
    expect(ftr.className.split(/\s+/)).not.toContain('items-center');
  });

  it('初始聚焦与 Tab trap 跳过 [hidden] / [inert] / disabled 控件', async () => {
    await mount(
      <DialogFrame open onClose={() => undefined} ariaLabel="hidden-inert-test">
        <button disabled data-testid="disabled-btn">disabled</button>
        <div hidden>
          <button data-testid="hidden-btn">hidden</button>
        </div>
        <button data-testid="first-visible">first</button>
        <button data-testid="last-visible">last</button>
        <div ref={(el) => { el?.setAttribute('inert', ''); }}>
          <button data-testid="inert-btn">inert</button>
        </div>
      </DialogFrame>,
    );
    const first = document.querySelector<HTMLButtonElement>('[data-testid="first-visible"]')!;
    const last = document.querySelector<HTMLButtonElement>('[data-testid="last-visible"]')!;
    expect(document.activeElement).toBe(first);

    last.focus();
    const tabEvt = key('keydown', { key: 'Tab' });
    await act(async () => {
      last.dispatchEvent(tabEvt);
    });
    expect(tabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    const shiftTabEvt = key('keydown', { key: 'Tab', shiftKey: true });
    await act(async () => {
      first.dispatchEvent(shiftTabEvt);
    });
    expect(shiftTabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
  });
});
