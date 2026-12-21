/**
 * LayerScope — 浮层作用域上下文（B+ 方案）。
 *
 * 只回答一件事：当前 React 子树属于哪个 scope（column / window）。
 * DOM 根与 seq 由 layerStore 持有；LayerRoot 负责登记，LayerSurface 负责消费。
 *
 * 刻意不在这里建 parent 树：作用域是“最近祖先 scope”，不是“哪个浮层打开了谁”。
 * 这样嵌套浮层只需要继承 scope root，不会 portal 进 transform/overflow 卡片。
 */

import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';

import {
  getAnyLayerOpenSnapshot,
  getRootsSnapshot,
  getWindowLayerOpenSnapshot,
  resolveLayerPlacement,
  subscribeRoots,
  subscribeSurfaces,
  type LayerPlacement,
  type LayerRoots,
  type LayerScope,
} from './layerStore';

// 三个原始值 Context 分离（严禁合并成对象字面量），保证 ChatView 流式更新时零额外重渲染，
// 且保持 `useLayerParentScope(): LayerScope | null` 公开签名完全向后兼容。
const LayerScopeContext = createContext<LayerScope | null>(null);
const LayerPriorityContext = createContext<number | null>(null);
const LayerSeqContext = createContext<number | null>(null);

export function LayerScopeProvider({
  scope,
  priority = null,
  seq,
  children,
}: {
  scope: LayerScope;
  /** 最近祖先浮层的解析优先级；裸作用域切换（如 ChatView/SideChatPanel）传 null 重置。 */
  priority?: number | null;
  /** 所属 LayerSurface 的 seq；锚定浮层（PopoverSurface）省略时自动继承最近祖先 LayerSurface 的 seq。 */
  seq?: number | null;
  children: ReactNode;
}): JSX.Element {
  const inheritedSeq = useContext(LayerSeqContext);
  const resolvedSeq = seq === undefined ? inheritedSeq : seq;
  return (
    <LayerScopeContext.Provider value={scope}>
      <LayerPriorityContext.Provider value={priority}>
        <LayerSeqContext.Provider value={resolvedSeq}>{children}</LayerSeqContext.Provider>
      </LayerPriorityContext.Provider>
    </LayerScopeContext.Provider>
  );
}

/** 最近祖先浮层的 scope；没有则为 null（App 根 / 独立渲染）。 */
export function useLayerParentScope(): LayerScope | null {
  return useContext(LayerScopeContext);
}

/** 最近祖先浮层的解析优先级；无父浮层或处于裸作用域时为 null。 */
export function useLayerParentPriority(): number | null {
  return useContext(LayerPriorityContext);
}

/** 最近祖先 LayerSurface 的 seq（用于判定子浮层所有权，如 critical 内打开的 legacy Popover）。 */
export function useLayerParentSeq(): number | null {
  return useContext(LayerSeqContext);
}

/** root 登记表的外部 store 订阅；root 晚于 surface 挂载时能触发重算。 */
export function useLayerRoots(): LayerRoots {
  return useSyncExternalStore(subscribeRoots, getRootsSnapshot, getRootsSnapshot);
}

/** 响应式订阅：当前是否存在任一 active 的 window 作用域 LayerSurface。 */
export function useWindowLayerOpen(): boolean {
  return useSyncExternalStore(subscribeSurfaces, getWindowLayerOpenSnapshot, getWindowLayerOpenSnapshot);
}

/** 响应式订阅：当前是否存在任一 active 的 LayerSurface（window 或 column）。 */
export function useAnyLayerOpen(): boolean {
  return useSyncExternalStore(subscribeSurfaces, getAnyLayerOpenSnapshot, getAnyLayerOpenSnapshot);
}

/**
 * 解析当前 surface 的落点。显式 mode 优先，其次父 scope，最后 fallbackScope。
 * 返回 legacy=true 表示目标 scope 还没有 root，调用方走旧 host/inline 路径。
 */
export function useResolvedLayerScope(
  mode: LayerScope,
  fallbackScope?: LayerScope,
): LayerPlacement {
  const parent = useLayerParentScope();
  const roots = useLayerRoots();
  return resolveLayerPlacement(mode, parent, roots, fallbackScope);
}
