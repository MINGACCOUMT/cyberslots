/**
 * 移动端（PWA / Capacitor）Z-Index 单一真源（MOBILE_Z & MOBILE_Z_CLASS）。
 *
 * 移动端与桌面端是两套独立前端应用与独立文档，不共享桌面 `LayerRoot`：
 * - `sticky (10)`: 列表粘性头 / 展开输入框背景遮罩 / 局部浮标
 * - `header (20)`: 顶栏 / 悬浮操作卡 / 同步状态胶囊
 * - `inlineBackdrop (30)`: 行内锚定浮层遮罩（EffortPicker / FolderBrowser 排序菜单等）
 * - `sheet (40)`: 一级底部抽屉（Sheet）、侧聊/终端/实屏覆盖层、恢复卡、锚定菜单
 * - `highSheet (50)`: 二级高抽屉（Sheet `high` 契约 91）、Lightbox、HtmlPreviewZoom、FolderBrowser、WorkspaceSheet、SessionLinkEditSheet、顶部 Toast 栈
 * - `confirm (60)`: 最高层危险确认弹框（ConfirmDialog / FilePreviewView / SideChatOverlay 删除确认）
 *
 * `MOBILE_Z_CLASS` 显式写全静态 Tailwind 类名（`z-10` .. `z-[60]`），供 Tailwind JIT 静态扫描
 * 并保持与现有移动端单测的语义类断言一致；业务组件禁止手写裸 `z-[N]`（≥40）或内联数值 `zIndex`（≥40），
 * 由 `scripts/z-layer-guard.mjs` 静态守卫。
 */
export const MOBILE_Z = {
  /** 列表粘性头 / 局部遮罩 / 角落浮标 */
  sticky: 10,
  /** 顶栏 / 悬浮输入卡 / 同步胶囊 */
  header: 20,
  /** 行内锚定弹层底层透明点击遮罩 */
  inlineBackdrop: 30,
  /** 一级抽屉（Sheet）/ 全屏覆盖层（SideChat/Terminal/LiveScreen）/ 锚定菜单 */
  sheet: 40,
  /** 二级高抽屉（Sheet high 契约 91）/ 媒体预览（Lightbox/HtmlPreviewZoom）/ 顶层菜单 */
  highSheet: 50,
  /** 全局最高确认弹框（ConfirmDialog / 删除与未保存确认） */
  confirm: 60,
} as const;

export const MOBILE_Z_CLASS = {
  sticky: 'z-10',
  header: 'z-20',
  inlineBackdrop: 'z-30',
  sheet: 'z-40',
  highSheet: 'z-50',
  confirm: 'z-[60]',
} as const satisfies Record<keyof typeof MOBILE_Z, string>;

export type MobileZBand = keyof typeof MOBILE_Z;
