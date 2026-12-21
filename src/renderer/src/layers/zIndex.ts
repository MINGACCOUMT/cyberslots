/**
 * zIndex — 桌面主窗层叠体系单一真源（契约 445 / 480 / 801）。
 *
 * 原则：
 * 1. 业务组件禁止手写裸 `z-[N]`（全局带）或内联高数值 `zIndex: 9999`，统一消费本表；
 * 2. 主内容区 `<main className="isolate">` 形成独立层叠上下文（层值 0），
 *    `columnRoot (55)` 物理锁死在主内容区内，绝不穿透壳层视图（30）或全窗模态（60）；
 * 3. Paint 层带（`Z_INDEX`）、LayerRoot 内部优先级（`LAYER_PRIORITY`）与
 *    非 LayerSurface 的 Esc 栈优先级（`ESCAPE_PRIORITY`）在类型与常量上严格分离。
 */

/** 桌面主窗根层叠上下文层带（严格单调，互不撞号）。 */
export const Z_INDEX = {
  /** 壳层覆盖视图（Sidebar peek / SettingsView / UsageView） */
  shellOverlay: 30,
  /** 非 window 作用域浮层透明点击遮罩 */
  shellPopoverBackdrop: 40,
  /** 非 window 作用域锚定菜单 / 右键菜单 / 编辑器浮钮 / 全局密码卡 / 用量小窗 */
  shellPopover: 50,
  /** 对话列局部持久根（仅存于 `<main className="isolate">` 内，不参与根上下文竞争） */
  columnRoot: 55,
  /** 全窗模态与窗内弹层的唯一持久根 `<LayerRoot scope="window" />`（契约 445 / 801 兼容值） */
  windowRoot: 60,
  /** window scope 下尚未挂载 LayerRoot 时的兜底（首帧注册前或孤立单测） */
  windowPopoverFallbackBackdrop: 65,
  windowPopoverFallback: 70,
  /** 全局非阻塞顶部通知（Toast / NotificationBanner / SettingEffectToast / WebNotifyStack / AppUpdateBanner / UndoConfirm 进度卡） */
  toast: 75,
  /** 全局 Tooltip（常规场景；peek 侧栏内交互 Tip 按契约 801 经 elevateAboveOverlayHost 落入 (30, 60)） */
  tooltip: 80,
  /** 屏幕边缘自动控制光晕（pointer-events: none，与 styles/index.css `.control-glow-overlay` 同值） */
  controlGlow: 90,
  /** 首启欢迎向导 */
  welcome: 95,
  /** 冷启动品牌蒙层 */
  boot: 100,
} as const;

/** 仅限与 Tailwind 既有标准档位对齐的语义类名（保持单测与样式可读性）。 */
export const Z_CLASS = {
  shellOverlay: 'z-30',
  shellPopoverBackdrop: 'z-40',
  shellPopover: 'z-50',
} as const;

/** LayerRoot 内部优先级档位：`zIndex = priority * LAYER_PRIORITY_STRIDE + seq`。 */
export const LAYER_PRIORITY = {
  /** 常规全窗视图 / 模态（ArchivedView / ScheduledView / GlobalSearch / RaceSetup / PromptEditor 等） */
  dialog: 40,
  /** 二级确认 / 高优先级模态（Settings 子弹窗 / Race 弹窗 / 局部确认等） */
  confirm: 50,
  /** 跨树全局打断确认（仅限封闭白名单宿主：ConfirmAction / Trust / WebPermission / WebSend / WorktreeDelete） */
  critical: 60,
} as const;

export type LayerTier = keyof typeof LAYER_PRIORITY;

/** 语义档位与历史 Tailwind 优先级类名的单一映射（供 legacy 路径与 Z5 守卫对齐）。 */
export const LAYER_PRIORITY_CLASS: Record<LayerTier, string> = {
  dialog: 'z-40',
  confirm: 'z-50',
  critical: 'z-[60]',
};

/**
 * 解析 LayerSurface / OverlaySurface / ColumnOverlay / DialogFrame 的有效优先级类名。
 * 禁止 `tier` 与 `z` 同时传入，防止静态语义档与历史字符串出现静默覆盖。
 */
export function resolveLayerTierZ(tier?: LayerTier, z?: string): string | undefined {
  if (tier !== undefined && z !== undefined) {
    throw new Error(`[zIndex] 禁止同时传入 tier="${tier}" 与 z="${z}"`);
  }
  if (tier !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(LAYER_PRIORITY_CLASS, tier)) {
      throw new Error(`[zIndex] 非法 tier="${String(tier)}"`);
    }
    return LAYER_PRIORITY_CLASS[tier];
  }
  return z;
}

export const LAYER_PRIORITY_STRIDE = 100_000;

/** window root 内「网页已暂时隐藏」只读提示条的局部 z-index（受 windowRoot=60 封顶）。 */
export const LAYER_ROOT_HINT_Z = 9_999_999;

/** 非 LayerSurface 组件向 `useLayerEscape` 声明的 Esc 仲裁序值（与 CSS z-index 解耦）。 */
export const ESCAPE_PRIORITY = {
  /** 壳层覆盖视图（SettingsView / UsageView），确保先关其上所有 window 模态 */
  shellView: 20,
  /** 桌面展开输入框 Esc 收起（低于列内灯箱与下拉） */
  composerExpand: 30,
  /** 局部时间/日期选择面板（高于 dialog=40 / confirm=50，严格低于 critical=60） */
  pickerPanel: 55,
} as const;

/**
 * 折叠态悬停浮出侧栏宿主处于 `hostZ`（默认 `Z_INDEX.shellOverlay = 30`）；
 * 其内 portal 到 `document.body` 的菜单与交互 Tip 必须等比抬升到 `(hostZ, Z_INDEX.windowRoot)`：
 * 既压过浮出侧栏本体，又保持遮罩 < 主菜单 < 二级子菜单顺序，且永不越过 windowRoot (60)（契约 801）。
 */
export function elevateAboveOverlayHost(priority: number, hostZ: number = Z_INDEX.shellOverlay): number {
  if (priority >= Z_INDEX.windowRoot) return priority;
  return Math.min(Z_INDEX.windowRoot - 1, Math.max(priority, hostZ + Math.max(1, Math.ceil(priority / 2))));
}
