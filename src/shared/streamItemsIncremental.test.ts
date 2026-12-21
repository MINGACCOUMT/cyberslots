import { describe, expect, it } from 'vitest';

import { buildRenderItems } from './streamItems';
import {
  buildRenderItemsIncremental,
  createStreamItemsIncrementalCache,
} from './streamItemsIncremental';
import type { UnifiedMessage } from './types';

const user = (id: string, turnId: number): UnifiedMessage => ({
  kind: 'user',
  id,
  turnId,
  text: `q-${turnId}`,
  createdAt: turnId * 10,
});
const text = (id: string, turnId: number, value: string, streaming = false): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId,
  text: value,
  streaming,
  createdAt: turnId * 10 + 1,
});
const end = (id: string, turnId: number): UnifiedMessage => ({
  kind: 'turn_end',
  id,
  turnId,
  stopReason: 'end_turn',
  createdAt: turnId * 10 + 2,
});

describe('buildRenderItemsIncremental', () => {
  it('matches buildRenderItems across tail deltas, truncation, and option changes while reusing unchanged prefix refs', () => {
    let cache = createStreamItemsIncrementalCache<UnifiedMessage>();
    const opts = { taskRunSettled: true, turnActive: false };

    const m1 = [user('u1', 1), text('a1', 1, 'done'), end('e1', 1), user('u2', 2), text('a2', 2, 'hel', true)];
    const r1 = buildRenderItemsIncremental(m1, opts, cache);
    cache = r1.nextCache;
    expect(r1.items).toEqual(buildRenderItems(m1, opts));

    // 纯尾部流式更新：前序已收尾项必须保持同引用
    const m2 = [...m1.slice(0, -1), text('a2', 2, 'hello', true)];
    const r2 = buildRenderItemsIncremental(m2, opts, cache);
    cache = r2.nextCache;
    expect(r2.items).toEqual(buildRenderItems(m2, opts));
    expect(r2.items[0]).toBe(r1.items[0]);
    expect(r2.items[1]).toBe(r1.items[1]);

    // 选项位切换：hideTurnStats 必须立即重算，不复用陈旧缓存
    const hideOpts = { ...opts, hideTurnStats: true };
    const r3 = buildRenderItemsIncremental(m2, hideOpts, cache);
    cache = r3.nextCache;
    expect(r3.items).toEqual(buildRenderItems(m2, hideOpts));

    // 截断（undo 形态）：必须精确对齐 buildRenderItems
    const m4 = m1.slice(0, 3);
    const r4 = buildRenderItemsIncremental(m4, opts, cache);
    expect(r4.items).toEqual(buildRenderItems(m4, opts));
  });

  it('distinguishes allowTaskRunFold undefined vs false and matches buildRenderItems on tool updates, head replace, and empty/single arrays', () => {
    const tool = (id: string, turnId: number, status: 'in_progress' | 'completed'): UnifiedMessage => ({
      kind: 'tool_call',
      id,
      turnId,
      toolCallId: id,
      toolKind: 'execute',
      toolName: 'Bash',
      title: 'echo hi',
      status,
      createdAt: turnId * 10 + 1,
    });

    let cache = createStreamItemsIncrementalCache<UnifiedMessage>();
    // 空数组与单条消息
    for (const sample of [[], [user('u0', 1)]]) {
      const r = buildRenderItemsIncremental(sample, undefined, cache);
      cache = r.nextCache;
      expect(r.items).toEqual(buildRenderItems(sample, undefined));
    }

    // allowTaskRunFold: undefined vs false 必须区分键位
    const chain = [
      user('u1', 1),
      tool('tc1', 1, 'completed'),
      text('a1', 1, 'step1'),
      end('e1', 1),
      tool('tc2', 2, 'completed'),
      text('a2', 2, 'step2'),
      end('e2', 2),
    ];
    const rUndef = buildRenderItemsIncremental(chain, { taskRunSettled: true }, cache);
    cache = rUndef.nextCache;
    expect(rUndef.items).toEqual(buildRenderItems(chain, { taskRunSettled: true }));

    const rFalse = buildRenderItemsIncremental(chain, { taskRunSettled: true, allowTaskRunFold: false }, cache);
    cache = rFalse.nextCache;
    expect(rFalse.items).toEqual(buildRenderItems(chain, { taskRunSettled: true, allowTaskRunFold: false }));

    // 工具卡状态变更 + 头部替换
    const live = [user('u1', 1), tool('tc1', 1, 'in_progress')];
    const rLive = buildRenderItemsIncremental(live, { turnActive: true }, cache);
    cache = rLive.nextCache;
    expect(rLive.items).toEqual(buildRenderItems(live, { turnActive: true }));

    const done = [user('u1', 1), tool('tc1', 1, 'completed')];
    const rDone = buildRenderItemsIncremental(done, { turnActive: true }, cache);
    cache = rDone.nextCache;
    expect(rDone.items).toEqual(buildRenderItems(done, { turnActive: true }));

    const replacedHead = [user('u-head', 1), tool('tc1', 1, 'completed')];
    const rHead = buildRenderItemsIncremental(replacedHead, { turnActive: true }, cache);
    expect(rHead.items).toEqual(buildRenderItems(replacedHead, { turnActive: true }));
  });
});
