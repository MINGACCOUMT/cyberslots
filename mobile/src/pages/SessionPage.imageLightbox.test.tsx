/**
 * @vitest-environment jsdom
 *
 * 手机端「发出带图提问后立即点开图片，桌面端开始响应时灯箱不意外关闭」回归测试：
 *  1. 主会话正常发送：pending-* → 服务端 messageId 替换 → session.invalidate + refetch 期间，
 *     已打开的 Lightbox 全程保持开启且保留当前翻页索引，缩略图 DOM 节点不闪烁卸载；
 *  2. 竞态场景：session.invalidate 触发的 refetch 早于 session.send 返回时，
 *     Lightbox 不关闭且 previews 同步迁移到服务端 messageId（不闪回骨架占位）；
 *  3. Goal 模式（session.goalSet）带图提问：乐观气泡立即可见缩略图、点开后跨回执与 refetch 保持开启；
 *  4. SideChatOverlay 分支对话：同口径跨 session.send 回执与 refetch 保持开启，关闭分支层时自动收起；
 *  5. 主会话切换 sessionId 时自动关闭已打开的灯箱。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import SideChatOverlay from '../components/SideChatOverlay';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { resetBackInterceptForTest } from '../hooks/useBackIntercept';
import type { RemoteMessage, SidechatOpenResult } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;
const IMG_A = 'data:image/png;base64,AAAA';
const IMG_B = 'data:image/png;base64,BBBB';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lightboxDialog(): HTMLElement | null {
  return document.body.querySelector('[role="dialog"][aria-label="图片预览"]');
}

function seedSessions(sessions: Array<{ id: string; engine?: string }>): void {
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: sessions.map((s) => ({
      id: s.id,
      title: `会话-${s.id}`,
      engine: s.engine ?? 'codex',
      status: 'idle',
      cwd: '/tmp/proj',
      updatedAt: now,
      createdAt: now,
    })) as never,
    settings: {} as never,
    digests: {},
    approvals: [],
    toast: null,
    queues: {},
    messagesInvalidated: {},
    streamBySession: {},
    thinkingBySession: {},
    dispatching: {},
    runtimeBySession: {},
    drafts: {},
    draftImages: {},
    draftFiles: {},
    draftDocs: {},
    draftSelections: {},
    draftXAgent: {},
  });
}

describe('SessionPage & SideChatOverlay 发送带图提问后立即看图不因桌面响应关闭', () => {
  const roots: Array<{ root: Root; host: HTMLDivElement }> = [];

  function mount(): { root: Root; host: HTMLDivElement } {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push({ root, host });
    return { root, host };
  }

  beforeEach(() => {
    resetBackInterceptForTest();
    useI18nStore.getState().setLocale('zh');
    callMock.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      await sleep(240);
    });
    for (const item of roots.splice(0)) {
      await act(async () => {
        item.root.unmount();
      });
      item.host.remove();
    }
    resetBackInterceptForTest();
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  it('主会话：发送后立即点开图片并翻页，桌面响应（session.send 回执 + invalidate/refetch）期间灯箱持续开启', async () => {
    const sid = 's-lightbox-send';
    seedSessions([{ id: sid }]);
    useRemoteStore.setState({
      drafts: { [sid]: '看看这两张图' },
      draftImages: {
        [sid]: [
          { mime: 'image/png', dataBase64: 'AAAA', previewUrl: IMG_A },
          { mime: 'image/png', dataBase64: 'BBBB', previewUrl: IMG_B },
        ],
      },
    });

    let tailItems: RemoteMessage[] = [];
    const sendDeferred = Promise.withResolvers<{ accepted: true; messageId: string }>();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') {
        return Promise.resolve({ total: tailItems.length, items: tailItems });
      }
      if (method === 'session.getMessages') {
        return Promise.resolve({ items: tailItems, total: tailItems.length, start: 0 });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        });
      }
      if (method === 'session.send') {
        return sendDeferred.promise;
      }
      return Promise.resolve({});
    });

    const { root, host } = mount();
    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });
    await act(async () => {
      await sleep(40);
    });

    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(sendBtn).not.toBeNull();
    await act(async () => {
      sendBtn.click();
    });

    // 1) 乐观气泡立即出现，用户在 session.send 仍在途时点开第一张图并切到第二张
    const pendingWrap = host.querySelector<HTMLElement>('[data-msg-id^="pending-"]');
    expect(pendingWrap).not.toBeNull();
    const thumbs = Array.from(pendingWrap!.querySelectorAll<HTMLImageElement>('img'));
    expect(thumbs.map((el) => el.getAttribute('src'))).toEqual([IMG_A, IMG_B]);
    const thumbBefore = thumbs[0]!;

    await act(async () => {
      thumbBefore.click();
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(lightboxDialog()!.querySelector('img')?.getAttribute('src')).toBe(IMG_A);

    const nextBtn = lightboxDialog()!.querySelector<HTMLButtonElement>('button[aria-label="下一张"]');
    expect(nextBtn).not.toBeNull();
    await act(async () => {
      nextBtn!.click();
    });
    expect(lightboxDialog()!.querySelector('img')?.getAttribute('src')).toBe(IMG_B);
    expect(lightboxDialog()!.textContent).toContain('2 / 2');

    // 2) 桌面端完成准备并派发给引擎（session.send 返回 messageId），灯箱不得关闭且缩略图不重挂载
    await act(async () => {
      sendDeferred.resolve({ accepted: true, messageId: 'srv-msg-1' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(lightboxDialog()!.querySelector('img')?.getAttribute('src')).toBe(IMG_B);
    expect(lightboxDialog()!.textContent).toContain('2 / 2');
    expect(host.querySelector('[data-msg-id^="pending-"]')).toBeNull();
    const serverWrap = host.querySelector<HTMLElement>('[data-msg-id="srv-msg-1"]');
    expect(serverWrap).not.toBeNull();
    expect(serverWrap!.querySelector('img')).toBe(thumbBefore);

    // 3) 桌面端开始推流/发 invalidate 并落盘 user + assistant 消息，灯箱仍保持开启
    tailItems = [
      { kind: 'user', id: 'srv-msg-1', turnId: 1, text: '看看这两张图', imageCount: 2, createdAt: Date.now() },
      { kind: 'text', id: 'asst-1', turnId: 1, text: '桌面已开始响应', streaming: true, createdAt: Date.now() + 1 },
    ];
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.invalidate', { sessionId: sid });
    });
    await act(async () => {
      await sleep(220);
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(lightboxDialog()!.querySelector('img')?.getAttribute('src')).toBe(IMG_B);
    expect(lightboxDialog()!.textContent).toContain('2 / 2');
    expect(host.textContent).toContain('桌面已开始响应');
  });

  it('竞态场景：session.invalidate 的 refetch 先于 session.send 返回时，灯箱不关闭且预览不闪回骨架占位', async () => {
    const sid = 's-lightbox-race';
    seedSessions([{ id: sid }]);
    useRemoteStore.setState({
      drafts: { [sid]: '竞态图' },
      draftImages: {
        [sid]: [{ mime: 'image/png', dataBase64: 'AAAA', previewUrl: IMG_A }],
      },
    });

    let tailItems: RemoteMessage[] = [];
    const sendDeferred = Promise.withResolvers<{ accepted: true; messageId: string }>();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') {
        return Promise.resolve({ total: tailItems.length, items: tailItems });
      }
      if (method === 'session.getMessages') {
        return Promise.resolve({ items: tailItems, total: tailItems.length, start: 0 });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        });
      }
      if (method === 'session.send') {
        return sendDeferred.promise;
      }
      return Promise.resolve({});
    });

    const { root, host } = mount();
    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });
    await act(async () => {
      await sleep(40);
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });

    const thumb = host.querySelector<HTMLImageElement>('[data-msg-id^="pending-"] img')!;
    expect(thumb).not.toBeNull();
    await act(async () => {
      thumb.click();
    });
    expect(lightboxDialog()).not.toBeNull();

    // refetch 抢在 session.send 返回之前落地
    tailItems = [
      { kind: 'user', id: 'srv-race-1', turnId: 1, text: '竞态图', imageCount: 1, createdAt: Date.now() },
    ];
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.invalidate', { sessionId: sid });
    });
    await act(async () => {
      await sleep(220);
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(lightboxDialog()!.querySelector('img')?.getAttribute('src')).toBe(IMG_A);
    expect(host.querySelector('[data-msg-id^="pending-"]')).toBeNull();
    const serverRow = host.querySelector<HTMLElement>('[data-msg-id="srv-race-1"]')!;
    expect(serverRow).not.toBeNull();
    expect(serverRow.querySelector('.img-ph')).toBeNull();
    expect(serverRow.querySelector('img')?.getAttribute('src')).toBe(IMG_A);

    await act(async () => {
      sendDeferred.resolve({ accepted: true, messageId: 'srv-race-1' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(host.querySelectorAll('[data-msg-id="srv-race-1"]').length).toBe(1);
  });

  it('Goal 模式带图提问：乐观气泡立即可点开缩略图，且 session.goalSet 回执到达后灯箱保持开启', async () => {
    const sid = 's-lightbox-goal';
    seedSessions([{ id: sid, engine: 'codex' }]);
    useRemoteStore.setState({
      drafts: { [sid]: '目标配图' },
      draftImages: {
        [sid]: [{ mime: 'image/png', dataBase64: 'AAAA', previewUrl: IMG_A }],
      },
    });

    let tailItems: RemoteMessage[] = [];
    const goalDeferred = Promise.withResolvers<{ accepted: true; messageId: string }>();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return Promise.resolve({ total: tailItems.length, items: tailItems });
      if (method === 'session.getMessages') return Promise.resolve({ items: tailItems, total: tailItems.length, start: 0 });
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          capabilities: { goal: true, steer: true, fork: true, compact: true },
        });
      }
      if (method === 'session.goalSet') return goalDeferred.promise;
      return Promise.resolve({});
    });

    const { root, host } = mount();
    await act(async () => {
      root.render(<SessionPage sessionId={sid} />);
    });
    await act(async () => {
      await sleep(40);
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="会话选项"]')!.click();
    });
    const goalOption = Array.from(host.querySelectorAll('span')).find((el) => el.textContent === '目标模式');
    expect(goalOption).not.toBeUndefined();
    const goalPill = goalOption!.parentElement?.querySelector('button');
    expect(goalPill).not.toBeNull();
    await act(async () => {
      goalPill!.click();
    });
    await act(async () => {
      await sleep(200);
    });

    // activeShortcuts 会同步渲染内联的目标模式按钮，发送按钮位于底栏最右侧
    const goalSendBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-label="目标模式"]')).at(-1)!;
    expect(goalSendBtn).not.toBeUndefined();
    await act(async () => {
      goalSendBtn.click();
    });

    const pendingThumb = host.querySelector<HTMLImageElement>('[data-msg-id^="pending-"] img');
    expect(pendingThumb).not.toBeNull();
    expect(pendingThumb!.getAttribute('src')).toBe(IMG_A);

    await act(async () => {
      pendingThumb!.click();
    });
    expect(lightboxDialog()).not.toBeNull();

    await act(async () => {
      goalDeferred.resolve({ accepted: true, messageId: 'srv-goal-1' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(lightboxDialog()!.querySelector('img')?.getAttribute('src')).toBe(IMG_A);
    expect(host.querySelector('[data-msg-id="srv-goal-1"]')).not.toBeNull();

    tailItems = [
      { kind: 'user', id: 'srv-goal-1', turnId: 1, text: '目标配图', imageCount: 1, createdAt: Date.now() },
      { kind: 'text', id: 'asst-goal-1', turnId: 1, text: 'Goal 已开始执行', streaming: true, createdAt: Date.now() + 1 },
    ];
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.invalidate', { sessionId: sid });
    });
    await act(async () => {
      await sleep(220);
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(lightboxDialog()!.querySelector('img')?.getAttribute('src')).toBe(IMG_A);
    expect(host.textContent).toContain('Goal 已开始执行');
  });

  it('SideChatOverlay 分支对话：发送带图提问后立即点开，session.send 回执与 refetch 后灯箱不关闭，关闭分支时收起', async () => {
    const branchId = 'br-lightbox-1';
    seedSessions([{ id: 'parent-1' }]);
    useRemoteStore.setState({
      drafts: { [branchId]: '分支图片提问' },
      draftImages: {
        [branchId]: [{ mime: 'image/png', dataBase64: 'AAAA', previewUrl: IMG_A }],
      },
    });

    const branch: SidechatOpenResult = {
      id: branchId,
      title: '分支灯箱测试',
      engine: 'codex',
      status: 'idle',
      cwd: '/tmp/proj',
      chatMode: 'work',
      modelId: 'gpt-5',
      permissionMode: 'default',
      planMode: false,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      forkSeedCount: 0,
    };

    let tailItems: RemoteMessage[] = [];
    const sendDeferred = Promise.withResolvers<{ accepted: true; messageId: string }>();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') {
        return Promise.resolve({ total: tailItems.length, items: tailItems });
      }
      if (method === 'session.getMessages') {
        return Promise.resolve({ items: tailItems, total: tailItems.length, start: 0 });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        });
      }
      if (method === 'session.getMeta') {
        return Promise.resolve(branch);
      }
      if (method === 'session.send') {
        return sendDeferred.promise;
      }
      return Promise.resolve({});
    });

    const onClose = vi.fn();
    const { root, host } = mount();
    await act(async () => {
      root.render(
        <SideChatOverlay branch={branch} opening={false} onRetry={() => undefined} onClose={onClose} />,
      );
    });
    await act(async () => {
      await sleep(40);
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });

    const pendingThumb = host.querySelector<HTMLImageElement>('[data-msg-id^="pending-"] img')!;
    expect(pendingThumb).not.toBeNull();
    await act(async () => {
      pendingThumb.click();
    });
    expect(lightboxDialog()).not.toBeNull();

    await act(async () => {
      sendDeferred.resolve({ accepted: true, messageId: 'br-srv-1' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(host.querySelector('[data-msg-id="br-srv-1"]')).not.toBeNull();
    expect(host.querySelector('[data-msg-id^="pending-"]')).toBeNull();

    tailItems = [
      { kind: 'user', id: 'br-srv-1', turnId: 1, text: '分支图片提问', imageCount: 1, createdAt: Date.now() },
      { kind: 'text', id: 'br-asst-1', turnId: 1, text: '分支收到', streaming: false, createdAt: Date.now() + 1 },
    ];
    await act(async () => {
      useRemoteStore.getState().handleEvent('session.invalidate', { sessionId: branchId });
    });
    await act(async () => {
      await sleep(220);
    });

    expect(lightboxDialog()).not.toBeNull();
    expect(lightboxDialog()!.querySelector('img')?.getAttribute('src')).toBe(IMG_A);

    // 关闭分支层时自动收起灯箱
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click();
    });
    await act(async () => {
      await sleep(240);
    });
    expect(lightboxDialog()).toBeNull();
  });

  it('主会话切换 sessionId 时自动关闭已打开的消息灯箱', async () => {
    seedSessions([{ id: 's-a' }, { id: 's-b' }]);
    useRemoteStore.setState({
      drafts: { 's-a': '看图' },
      draftImages: {
        's-a': [{ mime: 'image/png', dataBase64: 'AAAA', previewUrl: IMG_A }],
      },
    });
    const sendDeferred = Promise.withResolvers<{ accepted: true; messageId: string }>();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return Promise.resolve({ total: 0, items: [] });
      if (method === 'session.getMessages') return Promise.resolve({ items: [], total: 0, start: 0 });
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        });
      }
      if (method === 'session.send') return sendDeferred.promise;
      return Promise.resolve({});
    });

    const { root, host } = mount();
    await act(async () => {
      root.render(<SessionPage sessionId="s-a" />);
    });
    await act(async () => {
      await sleep(40);
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLImageElement>('[data-msg-id^="pending-"] img')!.click();
    });
    expect(lightboxDialog()).not.toBeNull();

    await act(async () => {
      root.render(<SessionPage sessionId="s-b" />);
    });
    await act(async () => {
      await sleep(240);
    });
    expect(lightboxDialog()).toBeNull();
  });
});
