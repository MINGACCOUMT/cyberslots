import { useLayoutEffect, useRef } from 'react';

import {
  useLayerParentPriority,
  useLayerParentScope,
  useLayerParentSeq,
} from '../layers/LayerScope';
import { compareLayerRank, getTopmostCriticalWindowSurface } from '../layers/layerStore';
import {
  getEffectiveBlockingCriticalWindow,
  getTopmostLayerEscapeMeta,
  latestLayerEscapeOrder,
} from '../layers/useLayerEscape';
import {
  isLatestLegacyEscape,
  isLatestOwnedLegacyEscape,
  isLegacyOwnedByLayer,
  registerLegacyEscapeEntry,
  type LegacyEscapeOwner,
} from '../layers/escapeOrder';

/**
 * useEscClose — Escape 关闭弹层（裸 popover / 覆盖层通用）。
 * onClose 走 ref 跟随最新渲染，不进 effect 依赖：调用方传内联箭头
 * 也不会每拍重订阅。open=false 时不注册监听。
 *
 * 与 layer 栈的关系（契约 445 / MF-3）：
 * - 迁移后的浮层由 useLayerEscape 按 topmost 分发；
 * - 未迁移的 legacy 浮层（如 RaceSetup / DotMenu / FilePreview 查找条等）
 *   仍走本 hook。它们没有 onEscape，不在 layer entry 表里，
 *   旧实现「只要 layer 栈非空就无条件让位」会让叠在 W 层之上的对话框丢 Esc、
 *   背景层反被关闭。
 * - 全局 critical window 打断确认期间，外部 legacy 浮层一律让位；但归属于该栈顶
 *   critical 内部的子 legacy 浮层（同 scope + seq）仍优先关闭自身。
 * - 普通层按挂载序号比较：本浮层比整个 layer 栈更晚挂载 → 它在上层，消费 Esc；
 *   否则让位给 layer dispatcher。多个 legacy 同时打开时只有最上层消费。
 */
export function useEscClose(open: boolean, onClose: () => void): void {
  const ref = useRef(onClose);
  ref.current = onClose;
  const parentScope = useLayerParentScope();
  const parentPriority = useLayerParentPriority();
  const parentSeq = useLayerParentSeq();
  // 与 useLayerEscape 同样在 useLayoutEffect 注册，杜绝同 commit 挂载时父 legacy 拿到更高 order 反抢子浮层 Esc。
  useLayoutEffect(() => {
    if (!open) return;
    const owner: LegacyEscapeOwner | null =
      parentScope !== null && parentPriority !== null && parentSeq !== null
        ? { scope: parentScope, priority: parentPriority, seq: parentSeq }
        : null;
    const entry = registerLegacyEscapeEntry(() => ref.current(), owner);
    const onKey = (e: KeyboardEvent): void => {
      if (
        e.key !== 'Escape' ||
        e.isComposing ||
        e.repeat ||
        e.ctrlKey ||
        e.altKey ||
        e.metaKey ||
        e.defaultPrevented ||
        e.cancelBubble
      ) {
        return;
      }
      const blockingCritical = getTopmostCriticalWindowSurface() ?? getEffectiveBlockingCriticalWindow();
      if (blockingCritical) {
        if (!isLegacyOwnedByLayer(owner, blockingCritical)) return;
        if (!isLatestOwnedLegacyEscape(entry.order, blockingCritical)) return;
        // 与 useLayerEscape 对称：仅当栈顶真正高于 blockingCritical 且更晚挂载时才让位，
        // 避免无 onEscape critical + 归属子 legacy + 晚挂载低层背景层发生相互让位死锁。
        const topEscape = getTopmostLayerEscapeMeta();
        if (topEscape && compareLayerRank(topEscape, blockingCritical) > 0 && topEscape.order > entry.order) {
          return;
        }
        ref.current();
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      const layerTop = latestLayerEscapeOrder();
      // layer 更晚挂载 = 在本次浮层之上，让位给全局 dispatcher。
      if (layerTop !== null && layerTop > entry.order) return;
      // 多个 legacy 同时打开时只有最上层消费，避免一次关多个（如弹窗盖在复核层之上）。
      if (!isLatestLegacyEscape(entry.order)) return;
      ref.current();
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      entry.unregister();
      window.removeEventListener('keydown', onKey);
    };
  }, [open, parentPriority, parentScope, parentSeq]);
}
