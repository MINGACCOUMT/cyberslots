/**
 * portalLayer — 锚定浮层（PopoverSurface / Select / Composer.Dropdown）的统一层叠、
 * 活跃计数与模态焦点桥接原语。
 *
 * 统一收口五件事：
 * 1. windowRoot 内按 `effectivePriority = Math.max(ownPriority, parentPriority ?? 0)` 与
 *    双 seq（backdrop < panel）分配 zIndex，同时保留 K1（同级后开 DialogFrame 压过旧 Popover）
 *    并修复「z-50 父弹窗内打开 z-40 Popover/Select 被父弹窗埋住」；
 * 2. windowRoot 下显式恢复 `pointerEvents: leaving ? 'none' : 'auto'`，避免继承 root 的 `none`；
 * 3. windowRoot 未挂载时保留生产/单测 fallback（65 / 70）；peek 侧栏内按契约 801 抬升到 `(hostZ, 60)`；
 * 4. 活跃 popover 单一注册表（供 shortcuts.ts 与 App Ctrl+F 统一守卫）；
 * 5. DialogFrame 焦点圈定桥接（让 portal 出去的可搜索 Select 等纳入 Tab trap）。
 */

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type RefObject,
} from 'react';

import { useSidebarOverlay } from '../components/sidebar/SidebarOverlayContext';
import {
  useLayerParentPriority,
  useLayerParentScope,
  useLayerParentSeq,
  useLayerRoots,
} from './LayerScope';
import { nextLayerSeq, zPriorityOf, type LayerScope } from './layerStore';
import {
  elevateAboveOverlayHost,
  LAYER_PRIORITY_STRIDE,
  Z_INDEX,
} from './zIndex';

// ------------------------------------------------ 活跃 Popover 注册表（快捷键守卫）

const activePopoverKeys = new Set<object>();

/** 是否有任一非离场态的锚定浮层（PopoverSurface / Select / Composer Dropdown）正在显示。 */
export function anyPopoverSurfaceOpen(): boolean {
  return activePopoverKeys.size > 0;
}

/** 在浮层打开且非离场期间登记到全局活跃集合。 */
export function useActivePopoverRegistration(active: boolean): void {
  const keyRef = useRef({});
  useLayoutEffect(() => {
    const key = keyRef.current;
    if (!active) {
      activePopoverKeys.delete(key);
      return;
    }
    activePopoverKeys.add(key);
    return () => {
      activePopoverKeys.delete(key);
    };
  }, [active]);
}

// ------------------------------------------------ DialogFrame Portal 焦点桥接

export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 查询容器内真实可聚焦元素（过滤 `[hidden]` 与 `[inert]` 子树）。
 * 不按 `offsetParent` 过滤：fixed/portal 容器里 `offsetParent` 恒为 null。
 */
export function queryFocusableElements(rootEl: HTMLElement): HTMLElement[] {
  return Array.from(rootEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.closest('[hidden], [inert]'),
  );
}

export interface DialogFocusScopeRegistry {
  register(el: HTMLElement): () => void;
  getPortals(): readonly HTMLElement[];
}

export const DialogFocusScopeContext = createContext<DialogFocusScopeRegistry | null>(null);

export function createDialogFocusScopeRegistry(): DialogFocusScopeRegistry {
  const portals = new Set<HTMLElement>();
  return {
    register(el: HTMLElement): () => void {
      portals.add(el);
      return () => {
        portals.delete(el);
      };
    },
    getPortals(): readonly HTMLElement[] {
      return [...portals];
    },
  };
}

/** 将 portal 出去的交互浮层容器登记到外层 DialogFrame 的 Tab trap 集合中。 */
export function useDialogFocusPortal(
  panelRef: RefObject<HTMLElement | null>,
  active: boolean,
  portalTarget?: HTMLElement | null,
): void {
  const registry = useContext(DialogFocusScopeContext);
  useLayoutEffect(() => {
    if (!active || !registry) return;
    const el = panelRef.current;
    if (!el) return;
    return registry.register(el);
  }, [active, registry, panelRef, portalTarget]);
}

// ------------------------------------------------ 统一窗内/壳层 Portal 层叠计算

export interface WindowPortalLayerOptions {
  /** DOM 存活态（open || leaving）。 */
  open: boolean;
  /** 离场动画态：windowRoot 下必须让出指针命中。 */
  leaving?: boolean;
  /** 面板自身优先级类（如 `z-40` / `z-50`）。 */
  z?: string;
  /** 遮罩自身优先级类（如 `z-10` / `z-30` / `z-40`）。 */
  backdropZ?: string;
  /** 是否在非 window 场景下默认注入壳层浮层 zIndex（Select 等无既有 z-class 透传约束时为 true）。 */
  useShellDefaultZ?: boolean;
  /** 是否允许 portal 到 windowRoot（Composer.Dropdown 无 anchor 时为 false，退回 65/70）。 */
  portalEnabled?: boolean;
}

export interface WindowPortalLayerResult {
  readonly inWindowScope: boolean;
  readonly windowRoot: HTMLElement | null;
  readonly inSidebarOverlay: boolean;
  readonly resolvedScope: LayerScope | null;
  readonly effectivePriority: number | null;
  readonly panelZ: number | undefined;
  readonly backdropZIndex: number | undefined;
  readonly pointerRule: CSSProperties | undefined;
  readonly portalTarget: HTMLElement | null;
}

export function useWindowPortalLayer({
  open,
  leaving = false,
  z = 'z-50',
  backdropZ = 'z-10',
  useShellDefaultZ = false,
  portalEnabled = true,
}: WindowPortalLayerOptions): WindowPortalLayerResult {
  const parentScope = useLayerParentScope();
  const parentPriority = useLayerParentPriority();
  const parentSeq = useLayerParentSeq();
  const roots = useLayerRoots();
  const sidebarOverlay = useSidebarOverlay();

  const inWindowScope = parentScope === 'window';
  const windowRoot = inWindowScope && portalEnabled ? roots.window : null;
  const inSidebarOverlay = !!sidebarOverlay && !inWindowScope;

  const active = open && !leaving;
  const seqRef = useRef<{ backdrop: number; panel: number }>({ backdrop: 0, panel: 0 });
  const prevActiveRef = useRef<boolean>(false);
  const prevWindowRootRef = useRef<HTMLElement | null>(null);
  const prevParentSeqRef = useRef<number | null>(parentSeq);
  const parentSeqChanged = parentSeq !== null && prevParentSeqRef.current !== parentSeq;
  if (
    inWindowScope &&
    windowRoot &&
    open &&
    parentSeq !== 0 &&
    (seqRef.current.panel === 0 ||
      (active && !prevActiveRef.current) ||
      prevWindowRootRef.current !== windowRoot ||
      (active && parentSeqChanged))
  ) {
    seqRef.current = {
      backdrop: nextLayerSeq('window'),
      panel: nextLayerSeq('window'),
    };
  }
  prevActiveRef.current = active;
  prevWindowRootRef.current = windowRoot;
  prevParentSeqRef.current = parentSeq;
  useLayoutEffect(() => {
    if (!open || !inWindowScope || !windowRoot) {
      seqRef.current = { backdrop: 0, panel: 0 };
    }
  }, [open, inWindowScope, windowRoot]);

  const ownPriority = zPriorityOf(z);
  const backdropPriority = zPriorityOf(backdropZ);
  const effectiveWindowPriority =
    inWindowScope && parentPriority !== null ? Math.max(ownPriority, parentPriority) : ownPriority;

  const windowSeqs = windowRoot && open && seqRef.current.panel > 0 ? seqRef.current : null;

  let panelZ: number | undefined;
  let backdropZIndex: number | undefined;

  if (windowRoot && windowSeqs) {
    panelZ = effectiveWindowPriority * LAYER_PRIORITY_STRIDE + windowSeqs.panel;
    backdropZIndex = effectiveWindowPriority * LAYER_PRIORITY_STRIDE + windowSeqs.backdrop;
  } else if (inWindowScope && open) {
    panelZ = Math.max(Z_INDEX.windowPopoverFallback, ownPriority);
    backdropZIndex = Math.min(
      panelZ - 1,
      Math.max(Z_INDEX.windowPopoverFallbackBackdrop, backdropPriority),
    );
  } else if (inSidebarOverlay) {
    panelZ = elevateAboveOverlayHost(ownPriority, sidebarOverlay.hostZ);
    backdropZIndex = Math.min(
      panelZ - 1,
      elevateAboveOverlayHost(backdropPriority, sidebarOverlay.hostZ),
    );
  } else if (useShellDefaultZ) {
    panelZ = Z_INDEX.shellPopover;
    backdropZIndex = Z_INDEX.shellPopoverBackdrop;
  }

  const pointerRule: CSSProperties | undefined = windowRoot
    ? { pointerEvents: leaving ? 'none' : 'auto' }
    : undefined;
  const portalTarget = windowRoot ?? (typeof document !== 'undefined' ? document.body : null);

  return {
    inWindowScope,
    windowRoot,
    inSidebarOverlay,
    resolvedScope: inWindowScope ? 'window' : parentScope,
    effectivePriority: inWindowScope ? effectiveWindowPriority : parentPriority,
    panelZ,
    backdropZIndex,
    pointerRule,
    portalTarget,
  };
}
