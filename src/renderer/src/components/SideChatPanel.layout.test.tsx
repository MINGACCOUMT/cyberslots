// @vitest-environment jsdom
/**
 * SideChatPanel 横向边距与主对话同构对齐契约：
 *
 * 1. 输入框卡片左右外边距在同等面板宽（400 / 800 / 1000px）下与主对话 Composer 严格一致：
 *    ≤816px 两侧恒定 24px（px-6），>816px 按 max-w-3xl（768px）居中封顶；
 *    底边距（pb-5）与主对话 Composer 同构；
 * 2. 消息流内容列（CHAT_SCROLLER_GUTTER + CHAT_CONTENT_COLUMN）、PermissionSheet 与输入框
 *    上部直线视觉切点（cardLeft+16 ~ cardRight-16）在有/无纵向滚动条下均 0px 对齐；
 * 3. textarea 左右内边距（COMPOSER_INPUT_PX）与卡片内腔 16px 切点对齐。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { SCROLLBAR_W, parseBoxTokens, resolveElementBoxes, type HBox } from '../test-utils/columnGeometry';
import Composer from './Composer';
import SideChatPanel from './SideChatPanel';
import { COMPOSER_VISUAL_TANGENT_PX } from './chatColumnLayout';

const MAIN_ID = 's-main-layout';
const SIDE_ID = 's-side-layout';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

function makeSession(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'awaiting',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...extra,
  };
}

const roots: Root[] = [];

describe('SideChatPanel 横向边距与主对话同轴对齐契约', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.cyberslots = new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        turnUsageCosts: vi.fn(async () => []),
        worktreeMergePrecheck: vi.fn(async () => ({ entries: [], dirty: false, mergeable: false, nothingToMerge: true })),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)) },
    ) as unknown as typeof window.cyberslots;

    const sideMessages: UnifiedMessage[] = [
      { kind: 'user', id: 'su-1', turnId: 1, text: '分支提问', createdAt: 1 },
      { kind: 'text', id: 'sa-1', turnId: 1, text: '分支回复', streaming: false, createdAt: 2 },
      {
        kind: 'ask_user',
        id: 'sask-1',
        turnId: 1,
        createdAt: 3,
        requestId: 'req-side-align-1',
        question: '确认分支权限对齐？',
        options: [{ optionId: 'ok', name: '确认', kind: 'allow_once' }],
      },
    ];

    useChatStore.setState({
      activeSessionId: MAIN_ID,
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 0 }),
      ],
      settings: {
        language: 'zh',
        browserUse: { enabled: false },
        computerUse: false,
        sendKey: 'enter',
        workspaces: [],
      } as never,
      ui: {
        [MAIN_ID]: {
          messages: [],
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
        [SIDE_ID]: {
          messages: sideMessages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
      drafts: {},
      draftAttachments: {},
      draftSegments: {},
      composerDrafts: {},
      selections: {},
      queues: {},
      goals: {},
      snoozedDecisions: {},
      sending: {},
      dispatching: {},
      undoing: {},
      cancelling: {},
    });
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it.each([
    { label: '窄面板（400px，无滚动条）', width: 400, hasOverflow: false },
    { label: '默认面板（800px，有滚动条）', width: 800, hasOverflow: true },
    { label: '超宽面板（1000px，触发 max-w-3xl 封顶）', width: 1000, hasOverflow: true },
  ])('$label：SideChat 输入框左右外边距与主对话 Composer 完全一致，且消息流/PermissionSheet/输入框切点 0px 对齐', async ({ width, hasOverflow }) => {
    const mainHost = document.createElement('div');
    const sideHost = document.createElement('div');
    document.body.append(mainHost, sideHost);
    const mainRoot = createRoot(mainHost);
    const sideRoot = createRoot(sideHost);
    roots.push(mainRoot, sideRoot);

    await act(async () => {
      mainRoot.render(<Composer sessionId={MAIN_ID} />);
      sideRoot.render(<SideChatPanel sessionId={SIDE_ID} width={width} />);
    });

    const mainCard = mainHost.querySelector<HTMLElement>('[data-composer-card]')!;
    const mainOuter = mainHost.firstElementChild as HTMLElement;
    const mainBox = resolveElementBoxes(mainHost, mainCard, width, hasOverflow);

    const aside = sideHost.querySelector<HTMLElement>('aside')!;
    const textarea = aside.querySelector<HTMLTextAreaElement>('textarea')!;
    const sideCard = textarea.parentElement!;
    const sideFrame = sideCard.parentElement!;
    const sideOuter = sideFrame.parentElement!;
    const sideBox = resolveElementBoxes(aside, sideCard, width, hasOverflow);

    // 1. 输入框卡片左右外边距与主对话 Composer 在同宽下完全一致（≤816px 为 24px，>816px 同按 max-w-3xl 居中）
    expect(sideBox.borderBox).toEqual(mainBox.borderBox);
    expect(sideBox.radius).toBe(24);
    expect(parseBoxTokens(sideOuter.className.split(/\s+/)).pb).toBe(
      parseBoxTokens(mainOuter.className.split(/\s+/)).pb,
    );

    // 2. 消息流内容列与输入卡片 16px 上部直线切点 0px 对齐（不随滚动条有无漂移）
    const outerStraight: HBox = {
      left: sideBox.borderBox.left + COMPOSER_VISUAL_TANGENT_PX,
      right: sideBox.borderBox.right - COMPOSER_VISUAL_TANGENT_PX,
    };
    const innerStraight: HBox = {
      left: sideBox.contentBox.left + COMPOSER_VISUAL_TANGENT_PX,
      right: sideBox.contentBox.right - COMPOSER_VISUAL_TANGENT_PX,
    };

    const scroller = aside.querySelector<HTMLElement>('.overflow-y-auto')!;
    const contentRoot = scroller.firstElementChild as HTMLElement;
    const msgBox = resolveElementBoxes(aside, contentRoot, width, hasOverflow, scroller);
    expect(msgBox.contentBox).toEqual(outerStraight);

    // 3. textarea 文本内边界与卡片内腔 16px 切点对齐
    const textareaBox = resolveElementBoxes(aside, textarea, width, hasOverflow);
    expect(textareaBox.contentBox).toEqual(innerStraight);

    // 4. PermissionSheet 内层内容列与输入框切点 / 消息流左右端点对齐
    const scrollWrap = scroller.parentElement!;
    const permOuter = scrollWrap.nextElementSibling as HTMLElement;
    const permInner = permOuter.firstElementChild as HTMLElement;
    const permBox = resolveElementBoxes(aside, permInner, width, hasOverflow);
    expect(permBox.contentBox).toEqual(outerStraight);

    // 5. QuestionPin 外壳与内容列右缘在 SideChatPanel 中同样 0px 对齐（与 ChatView 同构）
    const userNode = scroller.querySelector<HTMLElement>('[data-msg-id="su-1"]')!;
    Object.defineProperty(userNode, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(userNode, 'offsetHeight', { value: 32, configurable: true });
    const effectiveSbw = hasOverflow || scroller.className.split(/\s+/).includes('[scrollbar-gutter:stable]') ? SCROLLBAR_W : 0;
    Object.defineProperty(scroller, 'offsetWidth', { value: width, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: width - effectiveSbw, configurable: true });
    scroller.scrollTop = 100;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 40));
    });
    const pinBtn = scrollWrap.querySelector<HTMLButtonElement>('button[title="回到这条提问"]');
    expect(pinBtn).not.toBeNull();
    const pinInner = pinBtn!.parentElement!;
    const pinGeom = resolveElementBoxes(aside, pinInner, width, hasOverflow, scroller);
    expect(pinGeom.contentBox.right).toBe(outerStraight.right);
  });

  it('SideChat 只读策略：隐藏 PermissionPicker 并展示只读徽标', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={800} />);
    });
    const aside = host.querySelector<HTMLElement>('aside')!;
    expect(aside.textContent).toContain('只读分支');
    expect(aside.querySelector('button[aria-label="手动审批"]')).toBeNull();
    expect(aside.querySelector('button[aria-label="自动审批"]')).toBeNull();
  });

  it('SideChat 分支内 >= 2 轮自动挂载 TurnRail（w-9），严格跳过 forkSeedCount 前主会话历史', async () => {
    const mixedMessages: UnifiedMessage[] = [
      { kind: 'user', id: 'parent-u-1', turnId: 1, text: '主历史1', createdAt: 1 },
      { kind: 'text', id: 'parent-a-1', turnId: 1, text: '主答1', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'parent-u-2', turnId: 2, text: '主历史2', createdAt: 3 },
      { kind: 'text', id: 'parent-a-2', turnId: 2, text: '主答2', streaming: false, createdAt: 4 },
      { kind: 'user', id: 'branch-u-1', turnId: 3, text: '分支1', createdAt: 5 },
      { kind: 'text', id: 'branch-a-1', turnId: 3, text: '分支答1', streaming: false, createdAt: 6 },
      { kind: 'user', id: 'branch-u-2', turnId: 4, text: '分支2', createdAt: 7 },
      { kind: 'text', id: 'branch-a-2', turnId: 4, text: '分支答2', streaming: false, createdAt: 8 },
    ];
    useChatStore.setState({
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 4 }),
      ],
      ui: {
        ...useChatStore.getState().ui,
        [SIDE_ID]: {
          messages: mixedMessages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={800} />);
    });

    const ticks = host.querySelectorAll<HTMLButtonElement>('[data-turn-rail] button[title="跳转到这一轮问答"]');
    expect(ticks).toHaveLength(2);
    expect(ticks[0]!.className).toContain('w-9');
    expect(ticks[0]!.className).not.toContain('w-5');
  });

  it.each([360, 400])('SideChat %dpx 窄面板：TurnRail w-9 静息命中区右缘不越入正文左内缩，且 ForkSeam 下点击刻度精确跳转', async (narrowWidth) => {
    const mixedMessages: UnifiedMessage[] = [
      { kind: 'user', id: 'parent-u-1', turnId: 1, text: '主历史1', createdAt: 1 },
      { kind: 'text', id: 'parent-a-1', turnId: 1, text: '主答1', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'branch-u-1', turnId: 2, text: '分支1', createdAt: 3 },
      { kind: 'text', id: 'branch-a-1', turnId: 2, text: '分支答1', streaming: false, createdAt: 4 },
      { kind: 'user', id: 'branch-u-2', turnId: 3, text: '分支2', createdAt: 5 },
      { kind: 'text', id: 'branch-a-2', turnId: 3, text: '分支答2', streaming: false, createdAt: 6 },
    ];
    useChatStore.setState({
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, {
          sidechat: true,
          parentId: MAIN_ID,
          forkSeedCount: 2,
          forkAnchorText: '主历史1',
          forkAnchorId: 'parent-u-1',
        }),
      ],
      ui: {
        ...useChatStore.getState().ui,
        [SIDE_ID]: {
          messages: mixedMessages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={narrowWidth} />);
    });

    const aside = host.querySelector<HTMLElement>('aside')!;
    const scroller = aside.querySelector<HTMLElement>('.overflow-y-auto')!;
    const contentRoot = scroller.firstElementChild as HTMLElement;
    const msgBox = resolveElementBoxes(aside, contentRoot, narrowWidth, false, scroller);

    const ticks = aside.querySelectorAll<HTMLButtonElement>('[data-turn-rail] button[title="跳转到这一轮问答"]');
    expect(ticks).toHaveLength(2);
    const tickBox = resolveElementBoxes(aside, ticks[0]!, narrowWidth, false, scroller);
    expect(tickBox.borderBox.right).toBeLessThanOrEqual(msgBox.contentBox.left);

    // 验证 ForkSeam 在内容列内且点击第二轮刻度按 offsetTop - 14 精准滚动
    const b2 = scroller.querySelector<HTMLElement>('[data-msg-id="branch-u-2"]')!;
    Object.defineProperty(b2, 'offsetTop', { value: 340, configurable: true });
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;
    await act(async () => {
      ticks[1]!.click();
    });
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 326, behavior: 'smooth' });
  });
});
