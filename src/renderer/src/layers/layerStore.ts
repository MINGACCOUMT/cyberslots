/**
 * layerStore — 浮层作用域的唯一纯 TS 状态源（契约 445 / B+ 方案）。
 *
 * 这里只放「无 React 也能测」的事实：
 * - 两个持久 scope root（window / column）的 DOM 登记；
 * - 每个 scope 独立的单调 seq（只在 open 上升沿分配）；
 * - 已挂载 surface 的登记（供 anyOverlayOpen / topmost 排序）；
 * - scope 解析与 legacy 回退判定；
 * - z class → 优先级。
 *
 * LayerRoot/LayerSurface 只负责把 React 生命周期接到这些函数上。
 * 不依赖 React、不依赖 zustand，root 用 HTMLElement | null。
 */

import { LAYER_PRIORITY } from './zIndex';

export type LayerScope = 'column' | 'window';

export interface LayerRoots {
  readonly column: HTMLElement | null;
  readonly window: HTMLElement | null;
}

export interface LayerSurfaceEntry {
  readonly id: string;
  readonly scope: LayerScope;
  readonly priority: number;
  readonly seq: number;
  readonly active: boolean;
  readonly source: string;
}

export interface LayerPlacement {
  readonly scope: LayerScope;
  readonly root: HTMLElement | null;
  /** true 表示目标 scope 没有可用 root，必须走旧 host / 就地 fixed 路径。 */
  readonly legacy: boolean;
}

export interface RegisterLayerSurfaceInput {
  scope: LayerScope;
  priority: number;
  seq: number;
  active: boolean;
  source?: string;
}

let roots: LayerRoots = { column: null, window: null };
const rootListeners = new Set<() => void>();
const surfaceListeners = new Set<() => void>();

const seqByScope: Record<LayerScope, number> = { column: 0, window: 0 };

let surfaceCounter = 0;
const surfaces = new Map<string, LayerSurfaceEntry>();
let activeWindowCount = 0;
let activeAnyCount = 0;
let bootOverlayActive = false;

export type LayerErrorReporter = (message: string, data?: Record<string, unknown>) => void;
let layerErrorReporter: LayerErrorReporter | null = null;

/** 由渲染层（如 LayerSurface）注入日志通道，避免纯 TS 状态源在 Node 单测中强依赖 window。 */
export function setLayerErrorReporter(reporter: LayerErrorReporter | null): void {
  layerErrorReporter = reporter;
}

const MAX_LAYER_PRIORITY = 10_000;

function isProductionRuntime(): boolean {
  try {
    return (import.meta as { env?: { PROD?: boolean } }).env?.PROD === true;
  } catch {
    return false;
  }
}

/** 记录冷启动品牌蒙层是否仍在显示/离场（供 shortcuts.ts 统一守卫，避免蒙层期响应快捷键）。 */
export function setBootOverlayActive(active: boolean): void {
  bootOverlayActive = active;
}

export function isBootOverlayActive(): boolean {
  return bootOverlayActive;
}

function publishRoots(next: LayerRoots): void {
  roots = next;
  for (const listener of rootListeners) listener();
}

function publishSurfaceCounts(): void {
  let win = 0;
  let any = 0;
  for (const surface of surfaces.values()) {
    if (!surface.active) continue;
    any += 1;
    if (surface.scope === 'window') win += 1;
  }
  if (win === activeWindowCount && any === activeAnyCount) return;
  activeWindowCount = win;
  activeAnyCount = any;
  for (const listener of surfaceListeners) listener();
}

export function subscribeSurfaces(listener: () => void): () => void {
  surfaceListeners.add(listener);
  return () => surfaceListeners.delete(listener);
}

/** 是否有任一 active 的 window 作用域 LayerSurface（供 App peek 抑制等响应式订阅）。 */
export function getWindowLayerOpenSnapshot(): boolean {
  return activeWindowCount > 0;
}

/** 是否有任一 active 的 LayerSurface（window 或 column）。 */
export function getAnyLayerOpenSnapshot(): boolean {
  return activeAnyCount > 0;
}

export function subscribeRoots(listener: () => void): () => void {
  rootListeners.add(listener);
  return () => rootListeners.delete(listener);
}

/** useSyncExternalStore 的快照：root 变化时才换新对象。 */
export function getRootsSnapshot(): LayerRoots {
  return roots;
}

export function getRoot(scope: LayerScope): HTMLElement | null {
  return roots[scope];
}

/** 登记 scope root；同一元素重复登记是 no-op。 */
export function setRoot(scope: LayerScope, el: HTMLElement): void {
  if (roots[scope] === el) return;
  publishRoots({ ...roots, [scope]: el });
}

/**
 * 按元素身份清理：只有当前登记的仍是这个 el 时才清空。
 * StrictMode 双跑 / 旧 root 的迟到 cleanup 都不会误删新 root。
 */
export function clearRoot(scope: LayerScope, el: HTMLElement): void {
  if (roots[scope] !== el) return;
  publishRoots({ ...roots, [scope]: null });
}

/** 每个 scope 独立单调递增；1 起，测试 reset 后重新从 1 开始。 */
export function nextLayerSeq(scope: LayerScope): number {
  seqByScope[scope] += 1;
  return seqByScope[scope];
}

/**
 * 解析目标 scope（架构五条规则的前四条；第五条由 placement 的 legacy 表达）：
 * ① mode=window → window；
 * ② 父级 window → window（父 W 提升）；
 * ③ 父级 column → column；
 * ④ 无父级：fallbackScope=window → window，否则按 legacy column；
 * ⑤ 目标 scope 无 root → legacy（root=null）。
 */
export function resolveLayerScope(
  mode: LayerScope,
  parent: LayerScope | null,
  rootsInput: LayerRoots,
  fallbackScope?: LayerScope,
): LayerScope {
  return resolveLayerPlacement(mode, parent, rootsInput, fallbackScope).scope;
}

/**
 * scope + root 的完整解析。`legacy` 只描述落点，不改变 scope 语义：
 * - window legacy → body fixed；
 * - column legacy → overlayHostStore.el 或就地 fixed。
 *
 * 无父级且没有 fallback=window 时，即使页面上恰有 column root，也按架构规则
 * ④ 走 legacy column（独立渲染的旧 ColumnOverlay 不跨树 portal）。
 */
export function resolveLayerPlacement(
  mode: LayerScope,
  parent: LayerScope | null,
  rootsInput: LayerRoots,
  fallbackScope?: LayerScope,
): LayerPlacement {
  let scope: LayerScope;
  let legacyByRule = false;

  if (mode === 'window') {
    scope = 'window';
  } else if (parent === 'window') {
    scope = 'window';
  } else if (parent === 'column') {
    scope = 'column';
  } else if (fallbackScope === 'window') {
    scope = 'window';
  } else {
    scope = 'column';
    legacyByRule = true;
  }

  const root = legacyByRule ? null : rootsInput[scope];
  return { scope, root, legacy: root === null };
}

/**
 * z-40 → 40、z-50 → 50、z-[60] → 60；缺省/空串按 dialog(40)。
 * 严格要求规范十进制整数（禁前导零如 `z-040`/`z-[00060]`、禁空白/NBSP/小数/科学计数/负数）
 * 且不超过 MAX_LAYER_PRIORITY（保证 `priority * LAYER_PRIORITY_STRIDE + seq` 不溢出 32 位 CSS z-index）。
 * 非法令牌在开发/测试态立即抛错（fail-loud），生产态通过注入的日志通道记错并回退 40。
 */
export function resolveZPriority(z: string | undefined, opts?: { prod?: boolean }): number {
  if (z === undefined || z === '') return LAYER_PRIORITY.dialog;
  const match = /^z-(?:\[(0|[1-9]\d*)\]|(0|[1-9]\d*))$/.exec(z);
  if (match) {
    const value = Number(match[1] ?? match[2]);
    if (Number.isSafeInteger(value) && value >= 0 && value <= MAX_LAYER_PRIORITY) return value;
  }
  const message = `invalid z priority token: ${JSON.stringify(z)}`;
  const isProd = opts?.prod ?? isProductionRuntime();
  if (!isProd) {
    throw new Error(`[layerStore] ${message}`);
  }
  layerErrorReporter?.(message, { token: z });
  return LAYER_PRIORITY.dialog;
}

export function zPriorityOf(z: string | undefined): number {
  return resolveZPriority(z);
}

export function registerSurface(input: RegisterLayerSurfaceInput): string {
  const id = `layer-surface-${++surfaceCounter}`;
  surfaces.set(id, {
    id,
    scope: input.scope,
    priority: input.priority,
    seq: input.seq,
    active: input.active,
    source: input.source ?? 'overlay',
  });
  publishSurfaceCounts();
  return id;
}

export function updateSurface(
  id: string,
  patch: Partial<Pick<LayerSurfaceEntry, 'scope' | 'priority' | 'seq' | 'active' | 'source'>>,
): void {
  const current = surfaces.get(id);
  if (!current) return;
  surfaces.set(id, { ...current, ...patch });
  publishSurfaceCounts();
}

export function unregisterSurface(id: string): void {
  if (!surfaces.delete(id)) return;
  publishSurfaceCounts();
}

export function getSurfaces(): readonly LayerSurfaceEntry[] {
  return [...surfaces.values()];
}

/** 仅比较视觉层级键（W > C → priority → seq），不含 id 决胜，供跨表（surface vs escape）比较。 */
export function compareLayerRank(
  a: Pick<LayerSurfaceEntry, 'scope' | 'priority' | 'seq'>,
  b: Pick<LayerSurfaceEntry, 'scope' | 'priority' | 'seq'>,
): number {
  const scopeRank = (scope: LayerScope): number => (scope === 'window' ? 2 : 1);
  return scopeRank(a.scope) - scopeRank(b.scope) || a.priority - b.priority || a.seq - b.seq;
}

/** W 优先于 C，其次 priority 高优先，最后 seq 大优先（同键用 id 稳定排序）。 */
export function compareLayerOrder(a: LayerSurfaceEntry, b: LayerSurfaceEntry): number {
  return compareLayerRank(a, b) || a.id.localeCompare(b.id);
}

export function topmostSurface(): LayerSurfaceEntry | null {
  const active = [...surfaces.values()].filter((surface) => surface.active);
  if (active.length === 0) return null;
  active.sort(compareLayerOrder);
  return active[active.length - 1] ?? null;
}

/** 供 Ctrl+F 等全局快捷键使用：任一已挂载且 active 的 surface 都算打开。 */
export function anyOverlayOpen(): boolean {
  for (const surface of surfaces.values()) {
    if (surface.active) return true;
  }
  return false;
}

/** 是否有 active 的 window 作用域 critical（>= LAYER_PRIORITY.critical）打断层。 */
export function hasActiveCriticalWindowLayer(): boolean {
  return getTopmostCriticalWindowSurface() !== null;
}

/** 返回栈顶 active 的 window 作用域 critical surface；无则 null。 */
export function getTopmostCriticalWindowSurface(): LayerSurfaceEntry | null {
  const top = topmostSurface();
  if (!top || top.scope !== 'window' || top.priority < LAYER_PRIORITY.critical) return null;
  return top;
}

/** 仅测试 / HMR 用。生产组件通过 effect cleanup 注销。 */
export function reset(): void {
  seqByScope.column = 0;
  seqByScope.window = 0;
  surfaceCounter = 0;
  bootOverlayActive = false;
  surfaces.clear();
  publishSurfaceCounts();
  publishRoots({ column: null, window: null });
}
