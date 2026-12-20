/**
 * taskCardExpansion — 桌面端 TaskCard 展开态的跨卸载缓存（与 `workflowCardState` 同范式）。
 *
 * 为什么外置：
 * - 回合终态时 `foldFinishedTurns` 会把 `TaskCard` 折进 `Worked for` 并卸载组件；
 * - 打开 `MissionControlQuickZoom` / 从实况尾段升级为全量水合都会重挂新实例；
 * - 按 `(sessionId, msgId)` 隔离并带 500 条 LRU 上限，单卡变更只通知该卡订阅者（O(1)）。
 */

import { useCallback, useSyncExternalStore } from 'react';

const MAX_CARDS = 500;
const state = new Map<string, boolean>();
const listeners = new Map<string, Set<() => void>>();

/** 组合会话与消息身份，避免不同会话的消息 id 撞键。 */
export function taskCardKey(sessionId: string, msgId: string): string {
  return `${sessionId}\u0000${msgId}`;
}

export function subscribeTaskCardExpansion(key: string, listener: () => void): () => void {
  let cardListeners = listeners.get(key);
  if (!cardListeners) {
    cardListeners = new Set();
    listeners.set(key, cardListeners);
  }
  cardListeners.add(listener);
  return () => {
    cardListeners?.delete(listener);
    if (cardListeners?.size === 0) listeners.delete(key);
  };
}

export function getTaskCardOpen(key: string): boolean {
  return state.get(key) === true;
}

export function setTaskCardOpen(key: string, open: boolean): void {
  const prev = getTaskCardOpen(key);
  if (prev === open) return;
  if (!open) {
    state.delete(key);
  } else {
    state.delete(key);
    state.set(key, true);
    if (state.size > MAX_CARDS) {
      const oldest = state.keys().next().value;
      if (oldest !== undefined) {
        state.delete(oldest);
        for (const listener of listeners.get(oldest) ?? []) listener();
      }
    }
  }
  for (const listener of listeners.get(key) ?? []) listener();
}

/** 订阅并控制单张 TaskCard 的内联展开偏好（默认折叠）。 */
export function useTaskCardOpen(
  sessionId: string,
  msgId: string,
): [boolean, (open: boolean) => void] {
  const key = taskCardKey(sessionId, msgId);
  const subscribe = useCallback(
    (listener: () => void) => subscribeTaskCardExpansion(key, listener),
    [key],
  );
  const getSnapshot = useCallback(() => getTaskCardOpen(key), [key]);
  const open = useSyncExternalStore(subscribe, getSnapshot);
  const setOpen = useCallback((next: boolean) => setTaskCardOpen(key, next), [key]);
  return [open, setOpen];
}

/** 清空所有记录（仅隔离单测使用）。 */
export function clearTaskCardExpansion(): void {
  const keys = [...new Set([...state.keys(), ...listeners.keys()])];
  state.clear();
  for (const key of keys) {
    for (const listener of listeners.get(key) ?? []) listener();
  }
}
