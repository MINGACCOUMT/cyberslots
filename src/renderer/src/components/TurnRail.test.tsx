/**
 * @vitest-environment jsdom
 *
 * TurnRail（对话区左缘回合导航刻度条）**显示门槛**的判据接线。
 *
 * 历史口径：`MIN_TURNS = 4` —— 超过 3 轮问答才出现刻度条。
 * 用户 2026-10-04 要求下调为「大于等于 2 就显示」：两轮问答即出现两根刻度。
 *
 * 本文件钉住的边界：
 *  ① 1 轮 → 不渲染（单根孤线没有导航价值，仍是空白）；
 *  ② 2 轮 → 渲染 2 根刻度（本次下调的**下界**，回归成 4 会在这里红）；
 *  ③ 3 轮 → 渲染 3 根刻度（旧门槛的夹缝：过去不显示，现在必须显示）；
 *  ④ 门槛与刻度数同源：`turns.length < MIN_TURNS` 是唯一判据，
 *     渲染出的刻度数 = 收集到的轮数（未触发 MAX_TICKS 抽稀时）。
 *
 * 不覆盖滚动联动 / 鱼眼波形 / 浮卡内容（那些是视觉行为，改判据不该碰它们）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import TurnRail from './TurnRail';
import { useChatStore } from '../store/chatStore';

let host: HTMLDivElement;
let root: Root;
let scroller: HTMLDivElement;

/** 一问一答（同 turnId）：collectTurns 按 turnId 配对成 1 轮。 */
function turn(n: number): UnifiedMessage[] {
  return [
    { kind: 'user', id: `u-${n}`, turnId: n, text: `第 ${n} 问`, createdAt: n } as UnifiedMessage,
    { kind: 'text', id: `t-${n}`, turnId: n, text: `第 ${n} 答`, createdAt: n } as UnifiedMessage,
  ];
}

function seed(turns: number): UnifiedMessage[] {
  const messages: UnifiedMessage[] = [];
  for (let i = 1; i <= turns; i++) messages.push(...turn(i));
  return messages;
}

/** 挂载并冲干净 rAF（测量与滚动联动都由 rAF 节流）。 */
async function renderRail(turns: number): Promise<void> {
  useChatStore.setState({ ui: { 's-rail': { messages: seed(turns) } } } as never);
  await act(async () => {
    root.render(<TurnRail sessionId="s-rail" scrollRef={{ current: scroller }} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

/** 刻度数 = 左缘那一簇可点按钮（浮卡此时未挂载）。 */
function tickCount(): number {
  return host.querySelectorAll('button').length;
}

beforeEach(() => {
  useChatStore.setState({ settings: { language: 'zh' } } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);

  scroller = document.createElement('div');
  const content = document.createElement('div');
  scroller.appendChild(content);
  document.body.appendChild(scroller);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  scroller.remove();
});

describe('TurnRail 显示门槛（>= 2 轮）', () => {
  it('1 轮问答不渲染刻度条', async () => {
    await renderRail(1);
    expect(tickCount()).toBe(0);
  });

  it('2 轮问答渲染 2 根刻度（本次下调的下界）', async () => {
    await renderRail(2);
    expect(tickCount()).toBe(2);
  });

  it('3 轮问答渲染 3 根刻度（旧门槛的夹缝，过去不显示）', async () => {
    await renderRail(3);
    expect(tickCount()).toBe(3);
  });

  it('4 轮问答渲染 4 根刻度（旧门槛下的老行为不回退）', async () => {
    await renderRail(4);
    expect(tickCount()).toBe(4);
  });

  it('compactHit 默认保持 w-9，仅显式传 compactHit=true 时静息收缩为 w-5 且悬停收敛至 w-6 不逾 28px 槽宽', async () => {
    useChatStore.setState({ ui: { 's-rail': { messages: seed(2) } } } as never);
    await act(async () => {
      root.render(<TurnRail sessionId="s-rail" scrollRef={{ current: scroller }} />);
    });
    const normalTick = host.querySelector('button')!;
    expect(normalTick.className).toContain('w-9');
    expect(normalTick.className).not.toContain('w-5');

    await act(async () => {
      root.render(<TurnRail sessionId="s-rail" scrollRef={{ current: scroller }} compactHit />);
    });
    const compactTick = host.querySelector('button')!;
    expect(compactTick.className).toContain('w-5');
    await act(async () => {
      compactTick.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(compactTick.className).toContain('w-6');
    expect(compactTick.className).not.toContain('w-9');
    const bar = compactTick.querySelector('span')!;
    expect(parseFloat(bar.style.width)).toBeLessThanOrEqual(22);
  });

  it('带引号/反斜杠特殊字符的 msgId 仍可安全跳转，且 24 轮低视口边缘悬停预览卡会被限幅不裁切', async () => {
    const specialId = 'msg-"q"[1]\\x';
    const msgs: UnifiedMessage[] = Array.from({ length: 24 }, (_, idx) => [
      {
        kind: 'user' as const,
        id: idx === 0 ? specialId : `u-${idx + 1}`,
        turnId: idx + 1,
        text: `第 ${idx + 1} 轮`,
        createdAt: idx * 2,
      },
      { kind: 'text' as const, id: `t-${idx + 1}`, turnId: idx + 1, text: `回复 ${idx + 1}`, streaming: false, createdAt: idx * 2 + 1 },
    ]).flat();
    const wrap = document.createElement('div');
    const localScroller = document.createElement('div');
    Object.defineProperty(wrap, 'clientHeight', { value: 220, configurable: true });
    Object.defineProperty(localScroller, 'clientHeight', { value: 220, configurable: true });
    localScroller.scrollTo = vi.fn() as unknown as typeof localScroller.scrollTo;
    const anchor = document.createElement('div');
    anchor.setAttribute('data-msg-id', specialId);
    Object.defineProperty(anchor, 'offsetTop', { value: 180, configurable: true });
    localScroller.appendChild(anchor);
    wrap.appendChild(localScroller);
    host.appendChild(wrap);

    useChatStore.setState({ ui: { 's-rail-edge': { messages: msgs } } } as never);
    const localRoot = createRoot(wrap);
    try {
      await act(async () => {
        localRoot.render(<TurnRail sessionId="s-rail-edge" scrollRef={{ current: localScroller }} />);
      });
      const ticks = Array.from(wrap.querySelectorAll<HTMLButtonElement>('button[title="跳转到这一轮问答"]'));
      expect(ticks).toHaveLength(24);

      // 1. 特殊 id 点击跳转
      await act(async () => {
        ticks[0]!.click();
      });
      expect(localScroller.scrollTo).toHaveBeenCalledWith({ top: 166, behavior: 'smooth' });

      // 2. 低视口（220px）24 轮，悬停首轮/末轮：实测浮卡 155px 高后，top >= 8px 且底缘 (top + 155) <= 212px
      await act(async () => {
        ticks[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const cardFirst = wrap.querySelector<HTMLElement>('[data-turn-preview-card]')!;
      Object.defineProperty(cardFirst, 'offsetHeight', { value: 155, configurable: true });
      await act(async () => {
        ticks[23]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const cardLast = wrap.querySelector<HTMLElement>('[data-turn-preview-card]')!;
      Object.defineProperty(cardLast, 'offsetHeight', { value: 155, configurable: true });
      await act(async () => {
        ticks[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const topAnchor = wrap.querySelector<HTMLElement>('[data-turn-preview-card]')!.parentElement!;
      const railTop = 220 / 2 - (24 * 14) / 2;
      const absTopFirst = railTop + parseFloat(topAnchor.style.top);
      expect(absTopFirst).toBeGreaterThanOrEqual(8);

      await act(async () => {
        ticks[23]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const bottomAnchor = wrap.querySelector<HTMLElement>('[data-turn-preview-card]')!.parentElement!;
      const absTopLast = railTop + parseFloat(bottomAnchor.style.top);
      expect(absTopLast).toBeGreaterThanOrEqual(8);
      expect(absTopLast + 155).toBeLessThanOrEqual(220 - 8);

      // 3. >24 轮抽稀期间新增回合：25 轮时 u25-11 位于 ticks[10]，增至 30 轮后 u25-11 移至 ticks[8]（ticks[10] 变为 u25-14），
      //    hoveredTurnId 仍锁定原悬浮轮次 u25-11 而非随下标漂移到 u25-14
      const twentyFiveMsgs: UnifiedMessage[] = Array.from({ length: 25 }, (_, idx) => [
        { kind: 'user' as const, id: `u25-${idx + 1}`, turnId: idx + 1, text: `多轮-${idx + 1}`, createdAt: idx * 2 },
        { kind: 'text' as const, id: `t25-${idx + 1}`, turnId: idx + 1, text: `答-${idx + 1}`, streaming: false, createdAt: idx * 2 + 1 },
      ]).flat();
      useChatStore.setState({ ui: { 's-rail-edge': { messages: twentyFiveMsgs } } } as never);
      await act(async () => {
        localRoot.render(<TurnRail sessionId="s-rail-edge" scrollRef={{ current: localScroller }} />);
      });
      const ticks25 = Array.from(wrap.querySelectorAll<HTMLButtonElement>('button[title="跳转到这一轮问答"]'));
      await act(async () => {
        ticks25[10]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      expect(wrap.querySelector('[data-turn-preview-card]')?.textContent).toContain('多轮-11');

      const thirtyMsgs: UnifiedMessage[] = [
        ...twentyFiveMsgs,
        ...Array.from({ length: 5 }, (_, k) => ({
          kind: 'user' as const,
          id: `u25-${26 + k}`,
          turnId: 26 + k,
          text: `多轮-${26 + k}`,
          createdAt: 900 + k,
        })),
      ];
      useChatStore.setState({ ui: { 's-rail-edge': { messages: thirtyMsgs } } } as never);
      await act(async () => {
        localRoot.render(<TurnRail sessionId="s-rail-edge" scrollRef={{ current: localScroller }} />);
      });
      expect(wrap.querySelector('[data-turn-preview-card]')?.textContent).toContain('多轮-11');

      // 4. 切会话或回落 < 2 轮卸载刻度条后再切回，不滞留幽灵悬停预览卡
      await act(async () => {
        localRoot.render(<TurnRail sessionId="s-rail-other" scrollRef={{ current: localScroller }} />);
      });
      await act(async () => {
        localRoot.render(<TurnRail sessionId="s-rail-edge" scrollRef={{ current: localScroller }} />);
      });
      expect(wrap.querySelector('[data-turn-preview-card]')).toBeNull();

      await act(async () => {
        ticks25[0] &&
          wrap
            .querySelectorAll<HTMLButtonElement>('button[title="跳转到这一轮问答"]')[0]
            ?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      expect(wrap.querySelector('[data-turn-preview-card]')).not.toBeNull();
      useChatStore.setState({ ui: { 's-rail-edge': { messages: [thirtyMsgs[0]!] } } } as never);
      await act(async () => {
        localRoot.render(<TurnRail sessionId="s-rail-edge" scrollRef={{ current: localScroller }} />);
      });
      useChatStore.setState({ ui: { 's-rail-edge': { messages: thirtyMsgs } } } as never);
      await act(async () => {
        localRoot.render(<TurnRail sessionId="s-rail-edge" scrollRef={{ current: localScroller }} />);
      });
      expect(wrap.querySelector('[data-turn-preview-card]')).toBeNull();
    } finally {
      await act(async () => {
        localRoot.unmount();
      });
      wrap.remove();
    }
  });
});
