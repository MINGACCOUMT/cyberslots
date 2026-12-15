// @vitest-environment jsdom
/**
 * 桌面变更条刷新闭环：
 *  1) 主进程 `session.changesInvalidated` IPC 经 chatStore 唯一入口 `refreshSessionChanges` 驱动重取；
 *  2) useChangedFiles 不再依赖 useRaceStore，赛马/XAgent/后台子代理归并统一由服务端失效事件驱动。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionChangeEntry } from '@shared/ipc';
import { useChatStore } from '../../store/chatStore';
import { useChangedFiles } from './useChangedFiles';

type Bridge = Record<string, unknown>;

const SID = 'sess-changes-invalidated-test';
const ENTRY: SessionChangeEntry = {
  path: '/repo/src/main/a.ts',
  name: 'a.ts',
  adds: 1,
  dels: 0,
  status: 'modified',
  sessions: 1,
  confidence: 'confirmed',
};

describe('useChangedFiles · session.changesInvalidated 统一刷新', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    useChatStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'codex',
          title: 'changes test',
          cwd: '/repo',
          chatMode: 'work',
          modelId: 'gpt-5',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        } as never,
      ],
      activeSessionId: SID,
      ui: { [SID]: { hydrated: true, messages: [], models: { current: '', available: [] } } } as never,
      changesRefreshTick: {},
    } as never);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
    delete (window as unknown as { cyberslots?: Bridge }).cyberslots;
  });

  it('收到 session.changesInvalidated 后走 store 唯一入口 refreshSessionChanges 重拉并更新清单', async () => {
    const invalidatedSubs = new Set<(payload: { sessionId: string }) => void>();
    let listCalls = 0;
    const list = vi.fn(async (): Promise<SessionChangeEntry[]> => {
      listCalls += 1;
      return listCalls === 1 ? [] : [ENTRY];
    });
    const base: Bridge = {
      sessionList: async () => useChatStore.getState().sessions,
      settingsGet: async () => ({ language: 'zh', browserUse: { enabled: false }, computerUse: false }),
      outboxLoad: async () => ({}),
      sessionChangesList: list,
      onSessionChangesInvalidated: (cb: (payload: { sessionId: string }) => void) => {
        invalidatedSubs.add(cb);
        return () => {
          invalidatedSubs.delete(cb);
        };
      },
    };
    (window as unknown as { cyberslots?: Bridge }).cyberslots = new Proxy(base, {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop as keyof Bridge];
        return prop.startsWith('on') ? () => () => {} : async () => undefined;
      },
    });
    await act(async () => {
      await useChatStore.getState().init();
    });
    // 桌面端只有 chatStoreCatalogInit 这一处全局 IPC 订阅入口
    expect(invalidatedSubs.size).toBe(1);

    let latest: ReturnType<typeof useChangedFiles> | undefined;
    function Probe(): JSX.Element {
      latest = useChangedFiles(SID);
      return <div data-count={latest.entries.length}>{latest.entries.map((e) => e.name).join(',')}</div>;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<Probe />);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(list).toHaveBeenCalled();
    expect(latest?.entries).toEqual([]);
    // useChangedFiles 不再自行注册 IPC 监听（避免 Composer/RightDock 多实例重复回调）
    expect(invalidatedSubs.size).toBe(1);

    const callsBefore = list.mock.calls.length;
    await act(async () => {
      // 模拟主进程 IPC 推送到所有订阅者（真实场景只有 store 主订阅者一处）
      for (const cb of [...invalidatedSubs]) cb({ sessionId: SID });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useChatStore.getState().changesRefreshTick[SID]).toBe(1);
    expect(list.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(latest?.entries.map((e) => e.name)).toEqual(['a.ts']);
  });
});
