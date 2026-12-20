import { useLayoutEffect, useRef } from 'react';

import { latestLayerEscapeOrder } from '../layers/useLayerEscape';
import {
  isLatestLegacyEscape,
  registerLegacyEscapeEntry,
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
 * - 现在按挂载序号比较：本浮层比整个 layer 栈更晚挂载 → 它在上层，消费 Esc；
 *   否则让位给 layer dispatcher。多个 legacy 同时打开时（无论有无 layer 栈）只有最上层消费。
 */
export function useEscClose(open: boolean, onClose: () => void): void {
  const ref = useRef(onClose);
  ref.current = onClose;
  // 与 useLayerEscape 同样在 useLayoutEffect 注册，杜绝同 commit 挂载时父 legacy 拿到更高 order 反抢子浮层 Esc。
  useLayoutEffect(() => {
    if (!open) return;
    const entry = registerLegacyEscapeEntry(() => ref.current());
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
  }, [open]);
}
