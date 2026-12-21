// @vitest-environment jsdom
/**
 * 桌面渲染层 `switchSessionProvider` 乐观状态同步回归测试：
 * 1. 新建预热空会话跨 Provider 切换（`rebuiltThread: false`、`pinned: true`）仍必须立即清空旧 `engineSessionId` / `engineSessionCwd` 与模型列表；
 * 2. 同 Provider 快速切模型（`rebuiltThread: false`、`pinned: false`）不得误清正在复用的 `engineSessionId` 与模型列表。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SwitchProviderRequest, SwitchProviderResult } from '@shared/codexProvider';
import type { SessionMeta } from '@shared/types';

import { useChatStore } from './chatStore';

const SID = 's-codex-provider';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'codex',
    title: 'Codex',
    cwd: '/tmp/ws',
    chatMode: 'chat',
    modelId: 'wb/g:deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    engineSessionId: 'thr_prewarm',
    engineSessionCwd: '/tmp/ws',
    ...over,
  };
}

let switchSpy: ReturnType<typeof vi.fn<(req: SwitchProviderRequest) => Promise<SwitchProviderResult>>>;

beforeEach(() => {
  switchSpy = vi.fn();
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    { sessionSwitchProvider: switchSpy },
    {
      get: (target, key) =>
        key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
    },
  );
  useChatStore.setState({
    sessions: [makeMeta()],
    activeSessionId: SID,
    codexProviderSwitching: {},
    efforts: {},
    ui: {
      [SID]: {
        messages: [],
        models: { current: 'wb/g:deepseek-flash', available: ['wb/g:deepseek-flash', 'minimax/MiniMax-M4'] },
        modes: { current: 'default', available: ['default'], planMode: false },
        thinking: { current: 'high', available: ['low', 'high'] },
        commands: [],
        unread: false,
        unreadCount: 0,
        lastActivityAt: 0,
      },
    } as never,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('chatStore.switchSessionProvider', () => {
  it('clears pre-warmed engineSessionId when switching provider on an empty session (rebuiltThread=false)', async () => {
    switchSpy.mockResolvedValue({
      sessionId: SID,
      providerId: 'deepseek',
      providerLabel: 'DeepSeek',
      modelId: 'deepseek-flash',
      rebuiltThread: false,
      pinned: true,
    });

    const ok = await useChatStore.getState().switchSessionProvider({
      sessionId: SID,
      providerId: 'deepseek',
      modelId: 'deepseek-flash',
    });

    expect(ok).toBe(true);
    const updated = useChatStore.getState().sessions.find((s) => s.id === SID);
    expect(updated).toMatchObject({
      codexProviderId: 'deepseek',
      modelId: 'deepseek-flash',
      engineSessionId: undefined,
      engineSessionCwd: undefined,
    });
    expect(useChatStore.getState().ui[SID]?.models).toEqual({ current: 'deepseek-flash', available: [] });
    expect(useChatStore.getState().ui[SID]?.thinking).toBeUndefined();
  });

  it('preserves engineSessionId and model list on same-provider fast path', async () => {
    switchSpy.mockResolvedValue({
      sessionId: SID,
      providerId: 'custom',
      providerLabel: 'custom',
      modelId: 'minimax/MiniMax-M4',
      rebuiltThread: false,
      pinned: false,
    });

    const ok = await useChatStore.getState().switchSessionProvider({
      sessionId: SID,
      providerId: 'custom',
      modelId: 'minimax/MiniMax-M4',
    });

    expect(ok).toBe(true);
    const updated = useChatStore.getState().sessions.find((s) => s.id === SID);
    expect(updated).toMatchObject({
      modelId: 'minimax/MiniMax-M4',
      engineSessionId: 'thr_prewarm',
      engineSessionCwd: '/tmp/ws',
    });
    expect(useChatStore.getState().ui[SID]?.models.available).toEqual(['wb/g:deepseek-flash', 'minimax/MiniMax-M4']);
  });
});
