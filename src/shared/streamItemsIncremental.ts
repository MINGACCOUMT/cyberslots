/**
 * streamItemsIncremental — 渲染项管线的 opt-in 增量缓存包装层（零 React / DOM / 平台依赖）。
 *
 * 与 `./streamItems` 的 `buildRenderItems` 完全同源等价（移动端 5 处调用点零改动），
 * 仅对桌面长会话流式期复用未变化的历史前缀项引用，消除不必要的下游渲染协调。
 * 边界：仅使用相对路径 import（遵守 D1 + R2），不使用 R1 禁用重复符号名。
 */

import { buildRenderItems, renderItemEqual } from './streamItems';
import type { RenderItemOf, StreamMsg } from './turnFold';

export interface StreamItemsIncrementalOptions {
  hideTurnStats?: boolean;
  taskRunSettled?: boolean;
  goalActive?: boolean;
  retryPending?: boolean;
  allowTaskRunFold?: boolean;
  turnActive?: boolean;
}

export interface StreamItemsIncrementalCache<T extends StreamMsg> {
  prevMessages: readonly T[];
  prevOptsKey: string;
  prevItems: Array<RenderItemOf<T>>;
}

function optsKeyOf(opts?: StreamItemsIncrementalOptions): string {
  if (!opts) return '0000u0';
  return [
    opts.hideTurnStats ? '1' : '0',
    opts.taskRunSettled ? '1' : '0',
    opts.goalActive ? '1' : '0',
    opts.retryPending ? '1' : '0',
    opts.allowTaskRunFold === undefined ? 'u' : opts.allowTaskRunFold ? '1' : '0',
    opts.turnActive ? '1' : '0',
  ].join('');
}

export function createStreamItemsIncrementalCache<T extends StreamMsg>(): StreamItemsIncrementalCache<T> {
  return {
    prevMessages: [],
    prevOptsKey: '',
    prevItems: [],
  };
}

/**
 * 增量等价构建渲染项：
 * - 任一选项位变化、消息缩短/清空、或前序非尾项身份变化时完整重算；
 * - 对重算结果逐项用 `renderItemEqual` 稳定未变化历史项对象引用（跨 `text.delta` 命中 memo）；
 * - 若所有项均等价，直接返回上一轮 `prevItems` 数组引用。
 */
export function buildRenderItemsIncremental<T extends StreamMsg>(
  messages: T[],
  opts: StreamItemsIncrementalOptions | undefined,
  cache: StreamItemsIncrementalCache<T>,
): { items: Array<RenderItemOf<T>>; nextCache: StreamItemsIncrementalCache<T> } {
  const optsKey = optsKeyOf(opts);
  if (
    cache.prevOptsKey === optsKey &&
    cache.prevMessages.length === messages.length &&
    cache.prevMessages.every((m, i) => m === messages[i])
  ) {
    return { items: cache.prevItems, nextCache: cache };
  }

  const raw = buildRenderItems(messages, opts);
  const prevItems = cache.prevItems;
  if (cache.prevOptsKey !== optsKey || prevItems.length === 0) {
    return {
      items: raw,
      nextCache: { prevMessages: messages, prevOptsKey: optsKey, prevItems: raw },
    };
  }

  let allSame = raw.length === prevItems.length;
  let stabilized: Array<RenderItemOf<T>> | undefined;
  for (let i = 0; i < raw.length; i += 1) {
    const nextIt = raw[i]!;
    const prevIt = prevItems[i];
    if (prevIt && renderItemEqual(prevIt, nextIt)) {
      if (!stabilized) continue;
      stabilized[i] = prevIt;
    } else {
      allSame = false;
      if (!stabilized) {
        stabilized = raw.slice();
        for (let k = 0; k < i; k += 1) stabilized[k] = prevItems[k]!;
      }
    }
  }
  const finalItems = allSame ? prevItems : (stabilized ?? raw);
  return {
    items: finalItems,
    nextCache: { prevMessages: messages, prevOptsKey: optsKey, prevItems: finalItems },
  };
}
