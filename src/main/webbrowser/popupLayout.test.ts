/**
 * popupLayout 单测：
 * 覆盖默认零边栏、zoom 换算（0.75/1.0/1.5）、书签栏 chrome 加高、右侧 + 底部
 * 联合分区、窄窗 / 矮窗自适应夹取、极小窗口兜底、脏输入（NaN/负数/小数）与
 * rectEqual 幂等比较。
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';

import {
  POPUP_DEFAULT_BASE_CHROME_CSS_H,
  POPUP_MIN_WEB_CSS,
  POPUP_MIN_WINDOW_DIP,
  rectEqual,
  resolvePopupLayout,
} from './popupLayout';

describe('resolvePopupLayout — 常量口径', () => {
  it('导出常量与约定一致', () => {
    expect(POPUP_DEFAULT_BASE_CHROME_CSS_H).toBe(74);
    expect(POPUP_MIN_WEB_CSS).toEqual({ width: 280, height: 120 });
    expect(POPUP_MIN_WINDOW_DIP).toEqual({ width: 520, height: 380 });
  });
});

describe('resolvePopupLayout — 零边栏', () => {
  it('1.0x / 900x640 / 默认 chrome 74', () => {
    const r = resolvePopupLayout({ contentWidthDip: 900, contentHeightDip: 640 });
    expect(r.viewBounds).toEqual({ x: 0, y: 74, width: 900, height: 566 });
    expect(r.effectiveDip).toEqual({ chromeTop: 74, rightWidth: 0, bottomHeight: 0 });
    expect(r.effectiveCss).toEqual({
      chromeTop: 74,
      rightWidth: 0,
      bottomHeight: 0,
      webWidth: 900,
      webHeight: 566,
    });
    expect(r.clamped).toEqual({ right: false, bottom: false });
  });

  it('0.75x / 900x640 / 默认 chrome 74', () => {
    const r = resolvePopupLayout({
      contentWidthDip: 900,
      contentHeightDip: 640,
      zoom: 0.75,
    });
    // round(74 * 0.75) = round(55.5) = 56
    expect(r.viewBounds).toEqual({ x: 0, y: 56, width: 900, height: 584 });
    expect(r.effectiveDip).toEqual({ chromeTop: 56, rightWidth: 0, bottomHeight: 0 });
    expect(r.effectiveCss.chromeTop).toBeCloseTo(74.666667, 5);
    expect(r.effectiveCss.webWidth).toBeCloseTo(1200, 5);
    expect(r.effectiveCss.webHeight).toBeCloseTo(778.666667, 5);
    expect(r.clamped).toEqual({ right: false, bottom: false });
  });

  it('1.5x / 900x640 / 默认 chrome 74', () => {
    const r = resolvePopupLayout({
      contentWidthDip: 900,
      contentHeightDip: 640,
      zoom: 1.5,
    });
    // round(74 * 1.5) = 111
    expect(r.viewBounds).toEqual({ x: 0, y: 111, width: 900, height: 529 });
    expect(r.effectiveDip).toEqual({ chromeTop: 111, rightWidth: 0, bottomHeight: 0 });
    expect(r.effectiveCss).toEqual({
      chromeTop: 74,
      rightWidth: 0,
      bottomHeight: 0,
      webWidth: 600,
      webHeight: 529 / 1.5,
    });
    expect(r.clamped).toEqual({ right: false, bottom: false });
  });

  it('书签栏 baseChromeCssH=102 / 1.0x 与 1.5x', () => {
    const at1 = resolvePopupLayout({
      contentWidthDip: 900,
      contentHeightDip: 640,
      baseChromeCssH: 102,
    });
    expect(at1.viewBounds).toEqual({ x: 0, y: 102, width: 900, height: 538 });
    expect(at1.effectiveCss.chromeTop).toBe(102);

    const at15 = resolvePopupLayout({
      contentWidthDip: 900,
      contentHeightDip: 640,
      zoom: 1.5,
      baseChromeCssH: 102,
    });
    // round(102 * 1.5) = 153
    expect(at15.viewBounds).toEqual({ x: 0, y: 153, width: 900, height: 487 });
    expect(at15.effectiveCss.chromeTop).toBe(102);
    expect(at15.effectiveCss.webWidth).toBe(600);
  });
});

describe('resolvePopupLayout — 右侧 + 底部联合分区', () => {
  it('严格分区且无缝无溢出', () => {
    const cw = 1000;
    const ch = 700;
    const r = resolvePopupLayout({
      contentWidthDip: cw,
      contentHeightDip: ch,
      baseChromeCssH: 74,
      insets: { rightCss: 300, bottomCss: 200, topExtraCss: 30 },
    });
    expect(r.viewBounds).toEqual({ x: 0, y: 104, width: 700, height: 396 });
    expect(r.effectiveDip).toEqual({ chromeTop: 104, rightWidth: 300, bottomHeight: 200 });
    expect(r.effectiveCss).toEqual({
      chromeTop: 104,
      rightWidth: 300,
      bottomHeight: 200,
      webWidth: 700,
      webHeight: 396,
    });
    expect(r.clamped).toEqual({ right: false, bottom: false });

    // 垂直方向：chromeTop + 网页 + bottom = 总高；水平方向：网页 + 右侧 = 总宽
    expect(r.viewBounds.y + r.viewBounds.height + r.effectiveDip.bottomHeight).toBe(ch);
    expect(r.viewBounds.width + r.effectiveDip.rightWidth).toBe(cw);
    expect(r.viewBounds.x).toBe(0);
  });
});

describe('resolvePopupLayout — 窄窗 / 矮窗夹取', () => {
  it('窄窗 520x700 @1.0x 夹取右侧栏，网页保底 234 宽', () => {
    const r = resolvePopupLayout({
      contentWidthDip: 520,
      contentHeightDip: 700,
      insets: { rightCss: 300 },
    });
    // effectiveMinWebW = min(280, max(120, floor(520*0.45=234))) = 234
    expect(r.effectiveDip.rightWidth).toBe(286);
    expect(r.viewBounds.width).toBe(234);
    expect(r.viewBounds.width).toBeGreaterThan(0);
    expect(r.clamped.right).toBe(true);
    expect(r.clamped.bottom).toBe(false);
  });

  it('窄窗 520x700 @1.5x 夹取右侧栏且网页仍非零', () => {
    const r = resolvePopupLayout({
      contentWidthDip: 520,
      contentHeightDip: 700,
      zoom: 1.5,
      insets: { rightCss: 300 },
    });
    // winWCss = 346.666..., effectiveMinWebW = floor(346.666*0.45)=156
    expect(r.effectiveDip.rightWidth).toBe(286);
    expect(r.viewBounds.width).toBe(234);
    expect(r.effectiveCss.webWidth).toBeCloseTo(156, 5);
    expect(r.viewBounds.width).toBeGreaterThan(0);
    expect(r.clamped.right).toBe(true);
  });

  it('矮窗 800x380 @1.0x 夹取底栏，网页保底 120 高', () => {
    const r = resolvePopupLayout({
      contentWidthDip: 800,
      contentHeightDip: 380,
      insets: { bottomCss: 300 },
    });
    // availHCss = 306; effectiveMinWebH = 120; maxBottom = 186
    expect(r.effectiveDip.bottomHeight).toBe(186);
    expect(r.viewBounds).toEqual({ x: 0, y: 74, width: 800, height: 120 });
    expect(r.clamped.bottom).toBe(true);
  });

  it('矮窗 800x380 @1.5x 夹取底栏且网页高度不为 0', () => {
    const r = resolvePopupLayout({
      contentWidthDip: 800,
      contentHeightDip: 380,
      zoom: 1.5,
      insets: { bottomCss: 300 },
    });
    // winHCss=253.33, availHCss=179.33, effectiveMinWebH = min(120, max(80, 80)) = 80
    // chromeTopDip = 111, availDipH = 269, bottomDip = round(99.33*1.5)=149
    expect(r.viewBounds).toEqual({ x: 0, y: 111, width: 800, height: 120 });
    expect(r.effectiveCss.webHeight).toBeCloseTo(80, 5);
    expect(r.clamped.bottom).toBe(true);
  });
});

describe('resolvePopupLayout — 极小窗口兜底', () => {
  it('50x100 @1.0x 仍保持 width >= 1 && height >= 1', () => {
    const r = resolvePopupLayout({
      contentWidthDip: 50,
      contentHeightDip: 100,
      insets: { rightCss: 40, bottomCss: 40 },
    });
    expect(r.viewBounds.width).toBeGreaterThanOrEqual(1);
    expect(r.viewBounds.height).toBeGreaterThanOrEqual(1);
    expect(r.viewBounds).toEqual({ x: 0, y: 74, width: 50, height: 26 });
    expect(r.effectiveDip.rightWidth).toBe(0);
    expect(r.effectiveDip.bottomHeight).toBe(0);
    expect(r.clamped).toEqual({ right: true, bottom: true });
  });

  it('50x100 @1.5x 仍保持 width >= 1 && height >= 1', () => {
    const r = resolvePopupLayout({
      contentWidthDip: 50,
      contentHeightDip: 100,
      zoom: 1.5,
      insets: { rightCss: 40, bottomCss: 40 },
    });
    expect(r.viewBounds).toEqual({ x: 0, y: 99, width: 50, height: 1 });
    expect(r.viewBounds.width).toBeGreaterThanOrEqual(1);
    expect(r.viewBounds.height).toBeGreaterThanOrEqual(1);
  });

  it('1x1 极端输入也不产生 0 尺寸', () => {
    const r = resolvePopupLayout({ contentWidthDip: 1, contentHeightDip: 1 });
    expect(r.viewBounds).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });
});

describe('resolvePopupLayout — 脏输入消毒', () => {
  it('小数内容尺寸四舍五入，结果无 NaN', () => {
    const r = resolvePopupLayout({ contentWidthDip: 900.6, contentHeightDip: 640.4 });
    expect(r.viewBounds.width).toBe(901);
    expect(r.viewBounds).toEqual({ x: 0, y: 74, width: 901, height: 566 });
  });

  it('NaN / 负数 / 零 / Infinity 均安全回落', () => {
    const cases = [
      { contentWidthDip: NaN, contentHeightDip: NaN, zoom: NaN },
      { contentWidthDip: -100, contentHeightDip: -50, zoom: -1.5 },
      { contentWidthDip: Infinity, contentHeightDip: -Infinity, zoom: 0 },
      {
        contentWidthDip: 800,
        contentHeightDip: 600,
        zoom: Number.NaN,
        baseChromeCssH: NaN,
        insets: { rightCss: NaN, bottomCss: -30, topExtraCss: NaN },
        minWebCss: { width: NaN, height: Infinity },
      },
    ];
    for (const input of cases) {
      const r = resolvePopupLayout(input);
      expect(Number.isFinite(r.viewBounds.x)).toBe(true);
      expect(Number.isFinite(r.viewBounds.y)).toBe(true);
      expect(r.viewBounds.width).toBeGreaterThanOrEqual(1);
      expect(r.viewBounds.height).toBeGreaterThanOrEqual(1);
      for (const v of [
        ...Object.values(r.viewBounds),
        ...Object.values(r.effectiveDip),
        ...Object.values(r.effectiveCss),
      ]) {
        expect(Number.isFinite(v)).toBe(true);
      }
    }
  });

  it('zoom=0 / 负数 / NaN 按 1 处理，负边栏按 0 处理', () => {
    const a = resolvePopupLayout({
      contentWidthDip: 800,
      contentHeightDip: 600,
      zoom: 0,
      insets: { rightCss: -10, bottomCss: -20, topExtraCss: -5 },
    });
    expect(a.viewBounds).toEqual({ x: 0, y: 74, width: 800, height: 526 });
    expect(a.effectiveDip).toEqual({ chromeTop: 74, rightWidth: 0, bottomHeight: 0 });
    expect(a.clamped).toEqual({ right: false, bottom: false });

    const b = resolvePopupLayout({
      contentWidthDip: 800,
      contentHeightDip: 600,
      zoom: NaN,
    });
    expect(b.viewBounds).toEqual(a.viewBounds);
  });
});

describe('rectEqual', () => {
  it('完全一致的矩形返回 true', () => {
    expect(rectEqual({ x: 0, y: 74, width: 900, height: 566 }, { x: 0, y: 74, width: 900, height: 566 })).toBe(
      true,
    );
  });

  it('任一字段不同返回 false', () => {
    const base = { x: 0, y: 74, width: 900, height: 566 };
    expect(rectEqual(base, { ...base, x: 1 })).toBe(false);
    expect(rectEqual(base, { ...base, y: 75 })).toBe(false);
    expect(rectEqual(base, { ...base, width: 901 })).toBe(false);
    expect(rectEqual(base, { ...base, height: 567 })).toBe(false);
  });

  it('与 resolvePopupLayout 产出配合可幂等比较', () => {
    const r1 = resolvePopupLayout({ contentWidthDip: 900, contentHeightDip: 640 });
    const r2 = resolvePopupLayout({ contentWidthDip: 900, contentHeightDip: 640 });
    expect(rectEqual(r1.viewBounds, r2.viewBounds)).toBe(true);
  });
});
