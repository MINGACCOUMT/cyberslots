/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

// vi.mock 被 Vitest 提升到顶层静态 import 之前，此处必须通过动态 import 载入共享替身（见 @test/rpcClientMock）
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';
import { client } from '../store/remoteStore';
import { mergeTurnOutlineItems, TurnOutlineSheet } from './TurnOutlineSheet';

const callMock = vi.spyOn(client, 'call');

function makeTurns(count: number, startIdx = 1): RemoteMessage[] {
  const out: RemoteMessage[] = [];
  for (let i = 0; i < count; i++) {
    const n = startIdx + i;
    out.push({ id: `u-${n}`, turnId: n, kind: 'user', text: `第 ${n} 轮提问内容`, createdAt: n * 10 });
    out.push({
      id: `t-${n}`,
      turnId: n,
      kind: 'text',
      text: `## 标题 ${n}\n第 ${n} 轮回答摘要正文`,
      streaming: false,
      createdAt: n * 10 + 1,
    });
  }
  return out;
}

describe('TurnOutlineSheet · 移动端回合目录抽屉', () => {
  let host: HTMLDivElement;
  let scroller: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    scroller = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(scroller);
    root = createRoot(host);
    callMock.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    scroller.remove();
  });

  it('< 8 轮不渲染搜索框；当前视口轮次仅点亮左侧金圆点且行无彩色底；点击行触发跳转并关抽屉', async () => {
    const msgs = makeTurns(3);
    // 构造滚动几何：u-1 在 0，u-2 在 100，u-3 在 500；视口 scrollTop=120, clientHeight=300 → 阅读线 225 命中 u-2
    Object.defineProperty(scroller, 'scrollTop', { value: 120, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 900, configurable: true });
    for (const [id, top] of [
      ['u-1', 0],
      ['u-2', 100],
      ['u-3', 500],
    ] as const) {
      const node = document.createElement('div');
      node.setAttribute('data-msg-id', id);
      Object.defineProperty(node, 'offsetTop', { value: top, configurable: true });
      scroller.appendChild(node);
    }

    const onClose = vi.fn();
    const onJump = vi.fn();
    const scrollRef = { current: scroller };

    await act(async () => {
      root.render(
        <TurnOutlineSheet
          open
          onClose={onClose}
          sessionId="s-outline-1"
          localMessages={msgs}
          hasOlder={false}
          scrollRef={scrollRef}
          onJump={onJump}
        />,
      );
    });

    // 本地历史完整（hasOlder=false）时不发多余 RPC
    expect(callMock).not.toHaveBeenCalledWith('session.getTurnOutline', expect.anything());
    // < 8 轮不挂载搜索框
    expect(document.body.querySelector('input[placeholder*="筛选"]')).toBeNull();

    const rows = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    expect(rows.map((r) => r.getAttribute('data-turn-outline-row'))).toEqual(['u-1', 'u-2', 'u-3']);

    // u-2 为当前轮：左侧有金色圆点，且按钮自身无彩色行底（契约 149）
    const activeRow = rows[1]!;
    expect(activeRow.getAttribute('data-turn-active')).toBe('1');
    expect(activeRow.querySelector('[data-turn-active-dot]')).not.toBeNull();
    expect(activeRow.className).not.toMatch(/\bbg-accent/);
    expect(rows[0]!.querySelector('[data-turn-active-dot]')).toBeNull();

    // 点击第 1 轮 → 回调 onJump('u-1') 并关闭抽屉
    await act(async () => {
      rows[0]!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith('u-1');
  });

  it('>= 8 轮显示同心圆角搜索框（无 autoFocus），支持正倒序切换与关键词筛选，未加载完历史时拉 RPC 合并全量目录', async () => {
    // 本地只加载了最后 2 轮（第 8、9 轮），hasOlder=true → 通过 RPC 补齐全部 9 轮
    const allMsgs = makeTurns(9);
    const tailMsgs = allMsgs.slice(-4);
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getTurnOutline') {
        return Promise.resolve({
          totalMessages: 18,
          items: Array.from({ length: 9 }, (_, i) => ({
            id: `u-${i + 1}`,
            turnIndex: i,
            msgIndex: i * 2,
            question: `第 ${i + 1} 轮提问内容`,
            heading: `标题 ${i + 1}`,
            snippet: `第 ${i + 1} 轮回答摘要正文`,
          })),
        });
      }
      return Promise.resolve({});
    });

    const scrollRef = { current: scroller };

    await act(async () => {
      root.render(
        <TurnOutlineSheet
          open
          onClose={() => undefined}
          sessionId="s-outline-long"
          localMessages={tailMsgs}
          hasOlder
          scrollRef={scrollRef}
          onJump={() => undefined}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(callMock).toHaveBeenCalledWith('session.getTurnOutline', { sessionId: 's-outline-long' });

    const rowsAsc = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    expect(rowsAsc).toHaveLength(9);
    expect(rowsAsc[0]!.getAttribute('data-turn-outline-row')).toBe('u-1');
    expect(rowsAsc[8]!.getAttribute('data-turn-outline-row')).toBe('u-9');

    // >= 8 轮出现搜索框，采用 rounded-[14px] 同心圆角且未自动夺焦弹软键盘
    const searchInput = document.body.querySelector<HTMLInputElement>('input[placeholder*="筛选"]');
    expect(searchInput).not.toBeNull();
    expect(searchInput!.className).toContain('rounded-[14px]');
    expect(document.activeElement).not.toBe(searchInput);

    // 切换倒序 → #9 排第一
    const orderBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label*="正序"]');
    expect(orderBtn).not.toBeNull();
    await act(async () => {
      orderBtn!.click();
    });
    const rowsDesc = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    expect(rowsDesc[0]!.getAttribute('data-turn-outline-row')).toBe('u-9');

    // 输入筛选词命中唯一一轮
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(searchInput, '标题 4');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const filtered = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    expect(filtered.map((r) => r.getAttribute('data-turn-outline-row'))).toEqual(['u-4']);
  });

  it('hasOlder=true 时：历史同文提问后的新 pending 与在途 steer- 不被误去重，同 ID 剥前缀去重', async () => {
    const tailLocal: RemoteMessage[] = [
      { id: 'u-8', turnId: 8, kind: 'user', text: '继续', createdAt: 80 },
      { id: 't-8', turnId: 8, kind: 'text', text: '第 8 轮回复', streaming: false, createdAt: 81 },
      { id: 'u-pend-new', turnId: -1, kind: 'user', text: '继续', createdAt: 90 },
      { id: 'disp-u-8', turnId: -1, kind: 'user', text: '不同文也同 ID', createdAt: 91 },
      { id: 'steer-live', turnId: -1, kind: 'user', text: '检查', createdAt: 92 },
    ];
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getTurnOutline') {
        return Promise.resolve({
          totalMessages: 16,
          items: [
            { id: 'u-1', turnIndex: 0, msgIndex: 0, question: '继续', snippet: '第 1 轮已回答' },
            { id: 'u-2', turnIndex: 1, msgIndex: 2, question: '检查', snippet: '第 2 轮已回答' },
            { id: 'u-8', turnIndex: 2, msgIndex: 14, question: '继续', snippet: '第 8 轮回复' },
          ],
        });
      }
      return Promise.resolve({});
    });

    await act(async () => {
      root.render(
        <TurnOutlineSheet
          open
          onClose={() => undefined}
          sessionId="s-outline-dedup"
          localMessages={tailLocal}
          hasOlder
          scrollRef={{ current: scroller }}
          onJump={() => undefined}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const rows = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    // u-1/u-2/u-8 来自远端，u-pend-new 与 steer-live 不被历史同文吞掉，disp-u-8 按剥前缀同 ID 去重
    expect(rows.map((r) => r.getAttribute('data-turn-outline-row'))).toEqual([
      'u-1',
      'u-2',
      'u-8',
      'u-pend-new',
      'steer-live',
    ]);
  });

  it('合并跨过中间已持久化回合时不误吞同文 pending、特殊字符 ID 可定位激活行、流式增量不重置列表滚动', async () => {
    // 1. 远端末轮 u-8（无 snippet）后，本地出现新持久化回合 u-9 与同文 pending p-10：p-10 不得越过 u-9 匹配 u-8 被吞
    const tailLocal: RemoteMessage[] = [
      { id: 'u-8', turnId: 8, kind: 'user', text: '继续', createdAt: 80 },
      { id: 'u-9', turnId: 9, kind: 'user', text: '新问题', createdAt: 85 },
      { id: 'p-10', turnId: -1, kind: 'user', text: '继续', createdAt: 90 },
    ];
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getTurnOutline') {
        return Promise.resolve({
          totalMessages: 10,
          items: [{ id: 'u-8', turnIndex: 0, msgIndex: 7, question: '继续' }],
        });
      }
      return Promise.resolve({});
    });

    const specialId = 'msg-"q"[1]\\x';
    const specialNode = document.createElement('div');
    specialNode.setAttribute('data-msg-id', specialId);
    Object.defineProperty(specialNode, 'offsetTop', { value: 20, configurable: true });

    await act(async () => {
      root.render(
        <TurnOutlineSheet
          open
          onClose={() => undefined}
          sessionId="s-outline-persisted-gap"
          localMessages={tailLocal}
          hasOlder
          scrollRef={{ current: scroller }}
          onJump={() => undefined}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]')).map((r) =>
        r.getAttribute('data-turn-outline-row'),
      ),
    ).toEqual(['u-8', 'u-9', 'p-10']);

    // 2. 特殊字符 ID 定位激活行不抛错，且流式 text.delta 更新时不重置用户手动上滚位置
    scroller.appendChild(specialNode);
    Object.defineProperty(scroller, 'scrollTop', { value: 80, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 900, configurable: true });
    const streamLocal: RemoteMessage[] = [
      { id: specialId, turnId: 1, kind: 'user', text: '特殊问题', createdAt: 10 },
      { id: 't-1', turnId: 1, kind: 'text', text: '第一段', streaming: true, createdAt: 11 },
      { id: 'u-2', turnId: 2, kind: 'user', text: '第二问', createdAt: 20 },
    ];
    const streamScrollRef = { current: scroller };
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    try {
      await act(async () => {
        root.render(
          <TurnOutlineSheet
            open
            onClose={() => undefined}
            sessionId="s-outline-stream"
            localMessages={streamLocal}
            hasOlder={false}
            scrollRef={streamScrollRef}
            onJump={() => undefined}
          />,
        );
      });
      const activeRow = document.body.querySelector<HTMLButtonElement>('[data-turn-active="1"]');
      expect(activeRow?.getAttribute('data-turn-outline-row')).toBe(specialId);

      const listBox = activeRow!.parentElement!;
      listBox.scrollTop = 123;
      const nextStreamLocal: RemoteMessage[] = [
        streamLocal[0]!,
        { id: 't-1', turnId: 1, kind: 'text', text: '第一段\n追加流式输出', streaming: true, createdAt: 11 },
        streamLocal[2]!,
      ];
      await act(async () => {
        root.render(
          <TurnOutlineSheet
            open
            onClose={() => undefined}
            sessionId="s-outline-stream"
            localMessages={nextStreamLocal}
            hasOlder={false}
            scrollRef={streamScrollRef}
            onJump={() => undefined}
          />,
        );
      });
      expect(listBox.scrollTop).toBe(123);
    } finally {
      rafSpy.mockRestore();
    }

    // 3. mergeTurnOutlineItems 面对未去重同 ID（turnId >= 0 与后置 turnId: -1 共存）时，不误按 tail echo 吞掉已持久化条目
    const dupMixed = [
      { id: 'u-9', kind: 'user', turnId: 9, text: '继续' },
      { id: 'u-9', kind: 'user', turnId: -1, text: '继续' },
    ];
    const mergedMixed = mergeTurnOutlineItems(
      [{ id: 'u-8', turnIndex: 0, msgIndex: 7, question: '继续' }],
      [{ id: 'u-9', turnIndex: 0, msgIndex: 0, question: '继续' }],
      dupMixed,
    );
    expect(mergedMixed.map((x) => x.id)).toEqual(['u-8', 'u-9']);
  });
});
