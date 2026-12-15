/**
 * ConversationColumnShell — 桌面对话列宿主语义上下文（仅 Provider，零 DOM 包裹）。
 *
 * 为同一会话列下的 StreamViewport、QuestionPin、TurnRail、PermissionSheet 提供统一宿主上下文；
 * 任何跨 Portal 弹层入口（`LayerSurface` / `PopoverSurface` / `Tip` / `Select` / `UndoConfirmDialog`）
 * 必须挂载 `<ConversationSurfaceReset>` 归零，防止在 Quick Zoom 或某列内打开的浮层误继承外层宿主布局档位。
 *
 * 区分两类空态：
 * - `surface === null && !isPortalReset`：脱离列壳单独挂载的原子单测场景（允许传显式 prop 或按独立兜底运行）；
 * - `isPortalReset === true`：明确穿过 Portal 边界但未建新列壳，禁止静默退回 `'chat'`。
 */

import { createContext, useContext, type ReactNode } from 'react';

import type { UnifiedConversationSurface } from './conversationSurface';

const PORTAL_RESET = Symbol('ConversationSurfacePortalReset');
type ConversationSurfaceContextValue = UnifiedConversationSurface | typeof PORTAL_RESET | null;

const ConversationSurfaceContext = createContext<ConversationSurfaceContextValue>(null);

export interface ConversationSurfaceState {
  readonly surface: UnifiedConversationSurface | null;
  readonly isPortalReset: boolean;
}

export function ConversationColumnShell({
  surface,
  children,
}: {
  surface: UnifiedConversationSurface;
  children: ReactNode;
}): JSX.Element {
  return <ConversationSurfaceContext.Provider value={surface}>{children}</ConversationSurfaceContext.Provider>;
}

export function ConversationSurfaceReset({ children }: { children: ReactNode }): JSX.Element {
  return <ConversationSurfaceContext.Provider value={PORTAL_RESET}>{children}</ConversationSurfaceContext.Provider>;
}

export function useConversationSurfaceState(): ConversationSurfaceState {
  const ctx = useContext(ConversationSurfaceContext);
  if (ctx === PORTAL_RESET) {
    return { surface: null, isPortalReset: true };
  }
  return { surface: ctx, isPortalReset: false };
}

export function useOptionalConversationSurface(): UnifiedConversationSurface | null {
  const ctx = useContext(ConversationSurfaceContext);
  return ctx === PORTAL_RESET ? null : ctx;
}

export function useConversationSurface(): UnifiedConversationSurface {
  const ctx = useContext(ConversationSurfaceContext);
  if (ctx === PORTAL_RESET) {
    throw new Error(
      'useConversationSurface cannot read an inherited surface across a portal boundary; wrap this portal subtree in <ConversationColumnShell>',
    );
  }
  if (!ctx) {
    throw new Error('useConversationSurface must be used inside <ConversationColumnShell>');
  }
  return ctx;
}
