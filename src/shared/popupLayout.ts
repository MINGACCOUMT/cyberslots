/**
 * popupLayout — 弹出窗页面 view 与停靠工作台槽位的纯几何求解器（零 Electron/DOM 依赖）。
 *
 * 主进程（WebContentsView.setBounds DIP 计算）与弹出窗渲染层（--right-slot-w / --bottom-slot-h /
 * Tip 安全边界）共同消费本模块同一份算法，保证双端在 0.75x / 1x / 1.5x 缩放与极限缩窗下
 * 严格同口径且网页可视区绝不为 0×0。
 */

import type { PopupLayoutInsets } from './webBrowser';

export type { PopupLayoutInsets };

/** 默认 chrome 高度（CSS px）：顶部页签条 36 + 工具条 38。 */
export const POPUP_DEFAULT_BASE_CHROME_CSS_H = 74;

/** 网页区域期望的最小尺寸（CSS px）。窄窗下会自适应下调，绝不降到 0。 */
export const POPUP_MIN_WEB_CSS = { width: 280, height: 120 } as const;

/** 弹出窗最小窗口尺寸（DIP），与 popupPlacement 的布局口径配套。 */
export const POPUP_MIN_WINDOW_DIP = { width: 520, height: 380 } as const;

export interface ResolvePopupLayoutInput {
  contentWidthDip: number;
  contentHeightDip: number;
  zoom?: number;
  baseChromeCssH?: number;
  insets?: Partial<PopupLayoutInsets>;
  minWebCss?: { width?: number; height?: number };
}

export interface PopupLayoutResult {
  viewBounds: { x: number; y: number; width: number; height: number };
  effectiveDip: { chromeTop: number; rightWidth: number; bottomHeight: number };
  effectiveCss: {
    chromeTop: number;
    rightWidth: number;
    bottomHeight: number;
    webWidth: number;
    webHeight: number;
  };
  clamped: { right: boolean; bottom: boolean };
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nonNegFinite(value: unknown): number {
  const n = finiteOr(value, 0);
  return n > 0 ? n : 0;
}

export function resolvePopupLayout(input: ResolvePopupLayoutInput): PopupLayoutResult {
  const rawZoom = input.zoom;
  const z =
    typeof rawZoom === 'number' && Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;

  const cw = Number.isFinite(input.contentWidthDip)
    ? Math.max(1, Math.round(input.contentWidthDip))
    : 1;
  const ch = Number.isFinite(input.contentHeightDip)
    ? Math.max(1, Math.round(input.contentHeightDip))
    : 1;

  const winWCss = cw / z;
  const winHCss = ch / z;

  const baseChromeCssH = Math.max(
    0,
    finiteOr(input.baseChromeCssH, POPUP_DEFAULT_BASE_CHROME_CSS_H) +
      nonNegFinite(input.insets?.topExtraCss),
  );
  const availHCss = Math.max(1, winHCss - baseChromeCssH);

  const targetMinW = Math.max(
    1,
    finiteOr(input.minWebCss?.width, POPUP_MIN_WEB_CSS.width),
  );
  const effectiveMinWebW = Math.min(
    targetMinW,
    Math.max(120, Math.floor(winWCss * 0.45)),
  );

  const targetMinH = Math.max(
    1,
    finiteOr(input.minWebCss?.height, POPUP_MIN_WEB_CSS.height),
  );
  const effectiveMinWebH = Math.min(
    targetMinH,
    Math.max(80, Math.floor(availHCss * 0.45)),
  );

  const reqRight = nonNegFinite(input.insets?.rightCss);
  const maxRight = Math.max(0, winWCss - effectiveMinWebW);
  const rightCss = Math.min(reqRight, maxRight);

  const reqBottom = nonNegFinite(input.insets?.bottomCss);
  const maxBottom = Math.max(0, availHCss - effectiveMinWebH);
  const bottomCss = Math.min(reqBottom, maxBottom);

  const chromeTopDip = Math.min(
    Math.max(0, Math.round(baseChromeCssH * z)),
    Math.max(0, ch - 1),
  );
  const availDipH = Math.max(1, ch - chromeTopDip);
  const rightDip =
    rightCss === 0
      ? 0
      : Math.min(Math.max(0, Math.round(rightCss * z)), Math.max(0, cw - 1));
  const bottomDip =
    bottomCss === 0
      ? 0
      : Math.min(Math.max(0, Math.round(bottomCss * z)), Math.max(0, availDipH - 1));

  const viewBounds = {
    x: 0,
    y: chromeTopDip,
    width: Math.max(1, cw - rightDip),
    height: Math.max(1, availDipH - bottomDip),
  };

  return {
    viewBounds,
    effectiveDip: {
      chromeTop: chromeTopDip,
      rightWidth: rightDip,
      bottomHeight: bottomDip,
    },
    effectiveCss: {
      chromeTop: chromeTopDip / z,
      rightWidth: rightDip / z,
      bottomHeight: bottomDip / z,
      webWidth: viewBounds.width / z,
      webHeight: viewBounds.height / z,
    },
    clamped: {
      right: reqRight > 0 && rightCss < reqRight - 0.5,
      bottom: reqBottom > 0 && bottomCss < reqBottom - 0.5,
    },
  };
}

export function rectEqual(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function hasActivePopupInsets(insets: Partial<PopupLayoutInsets> | undefined): boolean {
  if (!insets) return false;
  return (insets.rightCss ?? 0) > 0 || (insets.bottomCss ?? 0) > 0 || (insets.topExtraCss ?? 0) > 0;
}
