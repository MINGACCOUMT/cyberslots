// @vitest-environment jsdom
/**
 * mobile/src/layers/overlayStack.test.tsx — 移动端弹层组件级层叠顺序与契约回归：
 * - UsageSheet (sheet=40) < ModelSortMenu (highSheet=50) < ConfirmDialog (confirm=60)
 * - ConfirmDialog 默认 portal=true，直接挂载于 document.body（契约 55）
 * - ModelSortMenu 离场期间外层遮罩同步 pointerEvents: 'none'，不阻断底层点击
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '../components/ConfirmDialog';
import { UsageSheet } from '../components/UsageSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { MOBILE_Z_CLASS } from './zIndex';

const roots: Root[] = [];

function mount(): { rerender: (next: JSX.Element) => Promise<void> } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  return {
    rerender: async (next: JSX.Element) => {
      await act(async () => {
        root.render(next);
      });
    },
  };
}

describe('mobile overlay stack layering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'usage.stats') {
        return {
          totals: { requests: 2, totalTokens: 100, inputTokens: 60, outputTokens: 40, costUsd: 0.1, costPartial: false },
          byEngine: [{ engine: 'codex', requests: 2, totalTokens: 100, inputTokens: 60, outputTokens: 40, costUsd: 0.1, costPartial: false }],
          byModel: [
            { engine: 'codex', model: 'gpt-5', requests: 2, totalTokens: 100, inputTokens: 60, outputTokens: 40, costUsd: 0.1, costPartial: false },
          ],
          trend: [],
          buckets: [],
          bucketMs: 86_400_000,
        } as never;
      }
      return [] as never;
    });
    useRemoteStore.setState({
      connState: 'ready',
      settings: {
        engineOrder: ['codex'],
        displayCurrency: 'usd',
        cnyRate: 7.2,
      } as never,
    });
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('UsageSheet(sheet=40) → ModelSortMenu(highSheet=50) → ConfirmDialog(confirm=60) 严格分层，且 ConfirmDialog 默认 portal 到 document.body', async () => {
    const h = mount();
    await h.rerender(
      <div style={{ transform: 'translateZ(0)' }}>
        <UsageSheet open onClose={() => undefined} />
        <ConfirmDialog open message="确认删除？" onConfirm={() => undefined} onClose={() => undefined} />
      </div>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. ConfirmDialog 默认走 document.body portal，不受外层 transform 包含块裁剪，且档位为 confirm(z-[60])
    const confirmEl = Array.from(document.body.children).find(
      (el) => el.getAttribute('role') === 'dialog' && el.textContent?.includes('确认删除？'),
    ) as HTMLElement | undefined;
    expect(confirmEl).toBeTruthy();
    expect(confirmEl!.className).toContain(MOBILE_Z_CLASS.confirm);

    // 2. UsageSheet 位于 sheet(z-40)
    const sheetOverlay = Array.from(document.body.querySelectorAll<HTMLElement>(`.${MOBILE_Z_CLASS.sheet}`)).find(
      (el) => el.classList.contains('fixed') && el.classList.contains('inset-0'),
    );
    expect(sheetOverlay).toBeTruthy();

    // 3. 打开 ModelSortMenu → 菜单与遮罩位于 highSheet(z-50)，高于 UsageSheet(z-40) 且低于 ConfirmDialog(z-[60])
    const sortBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.querySelector('svg') && b.getAttribute('aria-label') && /排序|Sort/i.test(b.getAttribute('aria-label')!),
    );
    expect(sortBtn).toBeTruthy();
    await act(async () => {
      sortBtn!.click();
    });

    const sortBackdrop = Array.from(document.body.children).find(
      (el) => el.classList.contains('fixed') && el.classList.contains('inset-0') && el.classList.contains(MOBILE_Z_CLASS.highSheet),
    ) as HTMLElement | undefined;
    expect(sortBackdrop).toBeTruthy();
    expect(sortBackdrop!.style.pointerEvents).toBe('');
    const sortPanel = sortBackdrop!.firstElementChild as HTMLElement | null;
    expect(sortPanel?.className).toContain(MOBILE_Z_CLASS.highSheet);

    // 4. 点击遮罩关闭 ModelSortMenu 后，160ms 离场期内遮罩自身也须 pointerEvents: 'none'，播完后卸载
    await act(async () => {
      sortBackdrop!.click();
    });
    expect(sortBackdrop!.style.pointerEvents).toBe('none');
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    const sortAfter = Array.from(document.body.children).find(
      (el) => el.classList.contains('fixed') && el.classList.contains('inset-0') && el.classList.contains(MOBILE_Z_CLASS.highSheet),
    );
    expect(sortAfter).toBeUndefined();
  });
});
