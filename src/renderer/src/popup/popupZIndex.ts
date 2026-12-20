/**
 * 浏览器弹出窗独立文档的 Z-Index 单一真源（POPUP_Z）。
 *
 * 弹出窗（popup.html + popupWorkbench.css）与桌面主窗是两个独立的 BrowserWindow / document，
 * 不挂载主窗 LayerRoot，且受 `scripts/popup-airspace-guard.mjs` 约束禁止引入主窗 store / CSS。
 *
 * 与 CSS / HTML 中的同名层级保持严格一致（`scripts/z-layer-guard.mjs` 静态同步校验）：
 * - `#workbench-bottom`: `34`（popupWorkbench.css）
 * - `#workbench-right`: `35`（popupWorkbench.css）
 * - `#bm-overlay`: `36`（popupWorkbench.css）
 * - `PopupPasswordInterruptSlot`: `42`（PopupWorkbench.tsx）
 * - `DockedOverlay`（外发脱敏确认闸）: `45`（DockedOverlay.tsx）
 * - `#ext-overlay`（网页权限确认模态）: `50`（popup.html）
 * - `#popup-toast-host`: `60`（popupWorkbench.css）
 * - `Tip`: 复用 `Z_INDEX.tooltip (80)`，位于 toastHost (60) 之上
 */
export const POPUP_Z = {
  /** 底部调试/下载槽（对应 popupWorkbench.css `#workbench-bottom`） */
  bottomSlot: 34,
  /** 右侧停靠槽（对应 popupWorkbench.css `#workbench-right`） */
  rightSlot: 35,
  /** 书签编辑/管理器槽内覆盖层（对应 popupWorkbench.css `#bm-overlay`） */
  bookmarkOverlay: 36,
  /** 密码保存中断卡（高于书签槽、低于外发闸与权限模态） */
  passwordSlot: 42,
  /** 停靠槽内居中确认浮层（如外发脱敏确认闸 DockedOverlay） */
  dockedOverlay: 45,
  /** 网页权限确认模态（对应 popup.html `#ext-overlay`） */
  permissionOverlay: 50,
  /** 顶栏安全区胶囊 Toast（对应 popupWorkbench.css `#popup-toast-host`） */
  toastHost: 60,
} as const;

export type PopupZBand = keyof typeof POPUP_Z;
