/**
 * popupLayout — 主进程 popup 布局几何适配层（纯算法统一收口在 `@shared/popupLayout`，零重复实现）。
 */

export {
  POPUP_DEFAULT_BASE_CHROME_CSS_H,
  POPUP_MIN_WEB_CSS,
  POPUP_MIN_WINDOW_DIP,
  resolvePopupLayout,
  rectEqual,
  hasActivePopupInsets,
  type PopupLayoutInsets,
  type ResolvePopupLayoutInput,
  type PopupLayoutResult,
} from '../../shared/popupLayout';

export function safePopupZoom(popup: { webContents: { getZoomFactor(): number } }): number {
  try {
    return popup.webContents.getZoomFactor() || 1;
  } catch {
    return 1;
  }
}
