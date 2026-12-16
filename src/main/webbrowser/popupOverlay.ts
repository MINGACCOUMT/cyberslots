/**
 * popupOverlay — popup 网页视口基础几何 helper（Chrome 顶栏让位）。
 *
 * 零白屏契约（T1）：任何渲染层 UI 浮层（书签表单/管理器、权限确认、Toast、复核、底栏）
 * 一律停靠在 Chrome 安全区或右侧/底部工作槽内，通过 `resolvePopupLayout` 缩窄让位，
 * 绝不再以 0×0 归零隐藏 WebContentsView。
 */

export interface PopupViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 历史占位常量保留导出，不再用于 UI 浮层隐藏网页。 */
export const POPUP_VIEW_HIDDEN: PopupViewRect = { x: 0, y: 0, width: 0, height: 0 };

/**
 * 计算无侧/底槽让位时 popup 内页面 view 的 bounds（content > 0 时恒保留至少 1 DIP 可视区，绝不因缩放或 UI 归零）。
 *
 * @param content popup 的内容区尺寸（DIP）
 * @param chromeDip 自绘 chrome 条高度（已按 popup zoom 换算为 DIP）
 * @param _overlayOpen 兼容旧参数（不再触发 0×0 归零）
 */
export function popupViewBounds(
  content: { width: number; height: number },
  chromeDip: number,
  _overlayOpen = false,
): PopupViewRect {
  const w = Math.max(1, Math.round(content.width));
  const h = Math.max(1, Math.round(content.height));
  const y = Math.min(Math.max(0, Math.round(chromeDip)), Math.max(0, h - 1));
  return {
    x: 0,
    y,
    width: w,
    height: Math.max(1, h - y),
  };
}
