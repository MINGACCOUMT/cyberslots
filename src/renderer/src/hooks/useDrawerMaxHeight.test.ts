// @vitest-environment jsdom
/**
 * useDrawerMaxHeight / computeDrawerMaxHeight / computeSlotMaxHeight 契约：
 * 底部抽屉与面板内受限停靠槽（密码卡/待验收/批注列表）可用高上界的纯数学 ——
 * 决定「列表滚动区是否整个落在可视范围内」与「矮窗口下网页区保底 120px 不被挤没」。
 */
import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  computeDrawerMaxHeight,
  computeSlotMaxHeight,
  DRAWER_MIN_PAGE_H,
  useDrawerMaxHeight,
  useSlotMaxHeightStyle,
} from './useDrawerMaxHeight';

/** 兄弟行：网页面板占位（flex-1，grow=true）与固定行（页签栏等）。 */
const grower = { height: 0, grow: true };
const fixed = (height: number) => ({ height, grow: false });
const slot = (height: number, tier: number, precedes = true, grow = false) => ({
  height,
  grow,
  tier,
  precedes,
});

const roots: Root[] = [];

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('computeDrawerMaxHeight', () => {
  it('固定兄弟行从面板高里扣除，并给 flex-1 网页区留保底', () => {
    // 面板 728、页签栏 132、有网页区 → 728 − 132 − 120
    expect(computeDrawerMaxHeight(728, [fixed(132), grower])).toBe(728 - 132 - DRAWER_MIN_PAGE_H);
  });

  it('无 flex-1 兄弟时不扣网页保底（面板里只有固定行）', () => {
    expect(computeDrawerMaxHeight(500, [fixed(100)])).toBe(400);
  });

  it('grower 的实测高度不计入固定占用（否则会与 flex-1 网页形成收缩死循环）', () => {
    // grower 自身高度 300 必须被忽略：它的高度是抽屉高度的函数，不能作为输入
    const a = computeDrawerMaxHeight(700, [fixed(100), { height: 300, grow: true }]);
    const b = computeDrawerMaxHeight(700, [fixed(100), { height: 55, grow: true }]);
    expect(a).toBe(b);
    expect(a).toBe(700 - 100 - DRAWER_MIN_PAGE_H);
  });

  it('多个固定兄弟行累加（调试抽屉 + 下载抽屉 + 待验收条并存）', () => {
    expect(computeDrawerMaxHeight(800, [fixed(60), fixed(40), grower])).toBe(800 - 100 - DRAWER_MIN_PAGE_H);
  });

  it('空间不足时钳到 0，不返回负数', () => {
    expect(computeDrawerMaxHeight(200, [fixed(180), grower])).toBe(0);
    expect(computeDrawerMaxHeight(0, [grower])).toBe(0);
  });
});

describe('computeSlotMaxHeight & useSlotMaxHeightStyle', () => {
  it('严格按 tier DAG 单向扣减（低优先级与后继同层不反向影响高优先级），矮窗下守住 120px 网页保底', () => {
    // 面板 440：固定顶栏 100（tier 0）、密码条 76（tier 1）、待验收（tier 2 前驱）90、批注（tier 2 后继）176、抽屉（tier 3）240
    // tier 1 只扣 tier 0 → 440 - 100 - 120 = 220，叠加 maxRatio 0.45 → min(220, 198) = 198
    expect(
      computeSlotMaxHeight(
        440,
        1,
        [slot(100, 0), slot(0, 0, false, true), slot(176, 2, false), slot(240, 3, false)],
        { maxRatio: 0.45 },
      ),
    ).toBe(198);

    // tier 2（待验收）：只扣 tier 0 (100) + tier 1 (76)，忽略后继 tier 2 (176) 与 tier 3 (240)
    // 440 - 100 - 76 - 120 = 144 < maxCapPx 176 → 夹紧到 144，保证网页区至少 120px
    expect(
      computeSlotMaxHeight(
        440,
        2,
        [slot(100, 0), slot(76, 1), slot(0, 0, false, true), slot(176, 2, false), slot(240, 3, false)],
        { maxCapPx: 176 },
      ),
    ).toBe(144);
  });

  it('DOM 量测忽略 position:absolute 覆盖层，并为 drawer 自动挂 tier 3 防与上层槽位双向震荡', async () => {
    class FakeResizeObserver {
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    function PanelHarness() {
      const pwRef = useRef<HTMLDivElement | null>(null);
      const accRef = useRef<HTMLDivElement | null>(null);
      const dbgRef = useRef<HTMLDivElement | null>(null);
      const pwStyle = useSlotMaxHeightStyle(pwRef, { tier: 1, maxRatio: 0.45 });
      const accStyle = useSlotMaxHeightStyle(accRef, { tier: 2, maxCapPx: 176 });
      const dbgMax = useDrawerMaxHeight(dbgRef);
      return createElement(
        'div',
        { 'data-panel': '', style: { height: '420px' } },
        createElement('header', { style: { height: '100px' } }),
        createElement('div', {
          ref: pwRef,
          'data-pw': '',
          'data-panel-slot-tier': '1',
          style: { ...pwStyle, height: '60px' },
        }),
        createElement('div', { 'data-page': '', style: { flexGrow: 1 } }),
        createElement('div', { ref: dbgRef, 'data-dbg': '' }, dbgMax),
        createElement('div', {
          ref: accRef,
          'data-acc': '',
          'data-panel-slot-tier': '2',
          style: accStyle,
        }),
        createElement('div', {
          'data-abs-review': '',
          style: { position: 'absolute', height: '420px' },
        }),
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 预注入尺寸（jsdom 不排版 offsetHeight/rect，需在 mount 前按元素数据属性代理或渲染后重触发）
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-panel')) {
        return { top: 0, left: 0, width: 420, height: 420, right: 420, bottom: 420, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return origGetRect.call(this);
    });
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.tagName === 'HEADER') return 100;
        if (this.hasAttribute('data-pw')) return 60;
        if (this.hasAttribute('data-acc')) return 80;
        if (this.hasAttribute('data-dbg')) return 0;
        if (this.hasAttribute('data-abs-review')) return 420;
        return origOffsetH?.get ? origOffsetH.get.call(this) : 0;
      },
    });

    try {
      await act(async () => {
        root.render(createElement(PanelHarness));
      });
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
      });
      const pw = document.querySelector<HTMLElement>('[data-pw]')!;
      const acc = document.querySelector<HTMLElement>('[data-acc]')!;
      const dbg = document.querySelector<HTMLElement>('[data-dbg]')!;
      // data-dbg 自动标成 tier 3，不被 abs-review (420px) 拖成 0
      expect(dbg.getAttribute('data-panel-slot-tier')).toBe('3');
      // pw (tier 1): min(420*0.45=189, 420-100-120=200) = 189
      expect(pw.style.maxHeight).toBe('189px');
      // acc (tier 2): min(176, 420-100-60-120=140) = 140（忽略 tier 3 的 dbg 与 absolute 覆盖层）
      expect(acc.style.maxHeight).toBe('140px');
      // dbg (tier 3): 420 - 100 - 60 - 80 - 120 = 60
      expect(dbg.textContent).toBe('60');
    } finally {
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetH);
    }
  });
});
