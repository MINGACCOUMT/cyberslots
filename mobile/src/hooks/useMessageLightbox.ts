import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { RemoteMessage } from '../rpc/protocol';

const EMPTY_SRCS: readonly string[] = [];

export interface MessageLightboxState {
  openLightbox: (srcs: readonly string[], index: number) => void;
  closeLightbox: () => void;
  lightboxProps: {
    srcs: readonly string[];
    index: number | null;
    onIndexChange: (next: number) => void;
    onClose: () => void;
  };
}

/**
 * 消息流图片灯箱控制器：把 `<Lightbox>` 的开关与切图状态提升到会话页 / Sidechat
 * 覆盖层，避免乐观用户气泡从 `pending-*` 切换到服务端 `messageId` 时因 React key
 * 变化卸载旧气泡而把刚点开的图片预览强制关闭。
 */
export function useMessageLightbox(resetKey?: unknown): MessageLightboxState {
  const [state, setState] = useState<{ srcs: readonly string[]; index: number } | null>(null);

  useEffect(() => {
    setState(null);
  }, [resetKey]);

  const openLightbox = useCallback((srcs: readonly string[], index: number): void => {
    if (index < 0 || index >= srcs.length || !srcs[index]) return;
    setState({ srcs: [...srcs], index });
  }, []);

  const onIndexChange = useCallback((next: number): void => {
    setState((prev) => (prev ? { ...prev, index: next } : prev));
  }, []);

  const closeLightbox = useCallback((): void => {
    setState(null);
  }, []);

  const lightboxProps = useMemo(
    () => ({
      srcs: state?.srcs ?? EMPTY_SRCS,
      index: state ? state.index : null,
      onIndexChange,
      onClose: closeLightbox,
    }),
    [state, onIndexChange, closeLightbox],
  );

  return { openLightbox, closeLightbox, lightboxProps };
}

export interface StableMessageKeys {
  noteIdAlias: (fromId: string, toId: string) => void;
  resolveReactKey: (rawKey: string, usedKeys?: Set<string>) => string;
}

/**
 * 乐观消息 React key 稳定器：在保持 `data-item-key` / `data-msg-id` 使用最新真实
 * messageId 的同时，为从 `pending-*` 过渡到服务端 ID 的节点保留原 React key，
 * 防止缩略图 DOM 重建闪动或长提问折叠/长按菜单状态丢失。
 */
export function useStableMessageKeys(resetKey?: unknown): StableMessageKeys {
  const aliasRef = useRef<Map<string, string>>(new Map());
  const prevResetRef = useRef(resetKey);
  if (prevResetRef.current !== resetKey) {
    prevResetRef.current = resetKey;
    aliasRef.current = new Map();
  }

  const noteIdAlias = useCallback((fromId: string, toId: string): void => {
    if (!fromId || !toId || fromId === toId) return;
    const stable = aliasRef.current.get(fromId) ?? fromId;
    aliasRef.current.set(toId, stable);
  }, []);

  const resolveReactKey = useCallback((rawKey: string, usedKeys?: Set<string>): string => {
    const candidate = aliasRef.current.get(rawKey) ?? rawKey;
    if (!usedKeys) return candidate;
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
    usedKeys.add(rawKey);
    return rawKey;
  }, []);

  return { noteIdAlias, resolveReactKey };
}

/** 将待确认乐观 user 消息与服务端拉回的消息列表逐一配对（优先 ID 精确命中，再按文本+时间窗）。 */
export function matchPendingUserToServer(
  pendingList: readonly RemoteMessage[],
  serverItems: readonly RemoteMessage[],
): Array<{ pendingId: string; serverId: string }> {
  const matches: Array<{ pendingId: string; serverId: string }> = [];
  const claimedServerIds = new Set<string>();
  const unmatched: Array<Extract<RemoteMessage, { kind: 'user' }>> = [];

  for (const x of pendingList) {
    if (x.kind !== 'user') continue;
    const exact = serverItems.find((m) => m.id === x.id);
    if (exact) {
      claimedServerIds.add(exact.id);
      matches.push({ pendingId: x.id, serverId: exact.id });
    } else {
      unmatched.push(x);
    }
  }

  for (let pIdx = unmatched.length - 1; pIdx >= 0; pIdx--) {
    const x = unmatched[pIdx]!;
    for (let i = serverItems.length - 1; i >= 0; i--) {
      const m = serverItems[i]!;
      if (
        !claimedServerIds.has(m.id) &&
        m.kind === 'user' &&
        m.text === x.text &&
        m.createdAt >= x.createdAt - 60_000
      ) {
        claimedServerIds.add(m.id);
        matches.push({ pendingId: x.id, serverId: m.id });
        break;
      }
    }
  }
  return matches;
}

/**
 * refetch 兜底对账：若 `session.invalidate` 先于 `session.send` 回执完成落盘替换，
 * 迁移 `previews[pendingId]` 到 `previews[serverId]` 并记录 ID 别名，再移除已落盘项。
 */
export function reconcilePendingUserItems(
  pendingSnapshot: readonly RemoteMessage[],
  serverItems: readonly RemoteMessage[],
  setPending: Dispatch<SetStateAction<RemoteMessage[]>>,
  setPreviews: Dispatch<SetStateAction<Record<string, string[]>>>,
  noteIdAlias?: (fromId: string, toId: string) => void,
): void {
  const matches = matchPendingUserToServer(pendingSnapshot, serverItems);
  const previewMigrations: Array<{ fromId: string; toId: string }> = [];
  for (const { pendingId, serverId } of matches) {
    if (pendingId !== serverId) {
      noteIdAlias?.(pendingId, serverId);
      previewMigrations.push({ fromId: pendingId, toId: serverId });
    }
  }
  if (previewMigrations.length > 0) {
    setPreviews((pv) => {
      let next: Record<string, string[]> | null = null;
      for (const { fromId, toId } of previewMigrations) {
        const imgs = pv[fromId];
        if (imgs?.length && !pv[toId]?.length) {
          next ??= { ...pv };
          next[toId] = imgs;
        }
      }
      return next ?? pv;
    });
  }
  setPending((p) =>
    p.filter((x) => {
      if (x.kind !== 'user') return true;
      return !serverItems.some(
        (m) => m.id === x.id || (m.kind === 'user' && m.text === x.text && m.createdAt >= x.createdAt - 60_000),
      );
    }),
  );
}
