// @vitest-environment jsdom
/**
 * ChatView 顶栏 ⋯ 菜单「删除对话」回归测试：
 *   · 紧跟在「归档对话」/「还原归档」下方；
 *   · 原地二次确认：首击武装（再点一次确认删除），次击调用 requestDeleteSession 并关闭菜单；
 *   · 锁定 / 执行中 / awaiting 时禁用；
 *   · 失败弹 warn Toast；WORKTREE_CONFIRM_REQUIRED 由确认弹窗兜底、不弹冗余 Toast。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import ChatView from './ChatView';

const SID = 's-delete-menu';
let root: Root | null = null;

const makeSession = (overrides: Partial<SessionMeta> = {}): SessionMeta =>
  ({
    id: SID,
    title: 'Delete Menu Test',
    cwd: 'D:\\test',
    chatMode: 'work',
    engine: 'codex',
    status: 'idle',
    pinned: false,
    locked: false,
    archived: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  }) as SessionMeta;

function renderChatView(): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(<ChatView sessionId={SID} />);
  });
  return host;
}

async function openMenu(host: HTMLElement): Promise<HTMLElement> {
  const buttons = [...host.querySelectorAll('button')];
  const menuBtn = buttons.find((b) => b.querySelector('.lucide-ellipsis, .lucide-more-horizontal'));
  expect(menuBtn, '应找到 ⋯ 触发按钮').toBeTruthy();
  await act(async () => {
    menuBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const panel = document.body.querySelector('[data-airspace-popover]') as HTMLElement | null;
  expect(panel, '应打开 DotMenu 浮层').toBeTruthy();
  return panel!;
}

function menuButton(panel: HTMLElement, label: string): HTMLButtonElement {
  const btn = [...panel.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
  expect(btn, `应找到菜单项「${label}」`).toBeTruthy();
  return btn as HTMLButtonElement;
}

beforeEach(() => {
  useToastStore.setState({ active: null });
  window.cyberslots = new Proxy(
    {
      worktreeInspect: vi.fn(async () => ({ available: false, nonGitFolders: [] })),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
      cronList: vi.fn().mockResolvedValue([]),
    } as Record<string, unknown>,
    {
      get: (target, key) => (key in target ? target[key as string] : () => Promise.resolve(undefined)),
    },
  ) as unknown as typeof window.cyberslots;

  useChatStore.setState({
    sessions: [makeSession()],
    activeSessionId: SID,
    settings: { language: 'zh', workspaces: [], browserUse: false } as never,
    ui: {},
  });
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  useToastStore.setState({ active: null });
});

describe('ChatView 顶栏 ⋯ 菜单「删除对话」', () => {
  it('紧跟「归档对话」下方，原地二次确认后调用 requestDeleteSession 并关闭菜单', async () => {
    const requestDeleteSession = vi.fn(async () => {});
    useChatStore.setState({ requestDeleteSession });
    const host = renderChatView();

    const panel = await openMenu(host);
    const labels = [...panel.querySelectorAll('button')].map((b) => b.textContent ?? '');
    const archiveIdx = labels.findIndex((t) => t.includes('归档对话'));
    const deleteIdx = labels.findIndex((t) => t.includes('删除对话'));
    expect(deleteIdx).toBe(archiveIdx + 1);

    await act(async () => {
      menuButton(panel, '删除对话').click();
    });
    expect(requestDeleteSession).not.toHaveBeenCalled();
    expect(panel.textContent).toContain('再点一次确认删除');
    // 原地确认态文案为红色（danger 语义），不得用琥珀色 warn
    const armedDelete = menuButton(panel, '再点一次确认删除');
    expect(armedDelete.className).toContain('bg-err/15');
    expect(armedDelete.className).toContain('text-err');
    expect(armedDelete.className).not.toContain('text-warn');

    await act(async () => {
      menuButton(panel, '再点一次确认删除').click();
    });
    expect(requestDeleteSession).toHaveBeenCalledWith(SID);
    const afterPanel = document.body.querySelector('[data-airspace-popover]') as HTMLElement | null;
    if (afterPanel) expect(afterPanel.className).toContain('pointer-events-none');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 220));
    });
    expect(document.body.querySelector('[data-airspace-popover]')).toBeNull();
  });

  it('锁定 / 执行中 / awaiting 时禁用「删除对话」', async () => {
    const requestDeleteSession = vi.fn(async () => {});
    for (const override of [{ locked: true }, { status: 'running' as const }, { status: 'awaiting' as const }]) {
      useChatStore.setState({ sessions: [makeSession(override)], requestDeleteSession });
      const host = renderChatView();
      const panel = await openMenu(host);
      expect(menuButton(panel, '删除对话').disabled).toBe(true);
      await act(async () => {
        menuButton(panel, '删除对话').click();
      });
      expect(requestDeleteSession).not.toHaveBeenCalled();
      await act(async () => {
        root?.unmount();
      });
      root = null;
      document.body.innerHTML = '';
    }
  });

  it('删除失败弹 warn Toast；WORKTREE_CONFIRM_REQUIRED 不弹冗余 Toast', async () => {
    const requestDeleteSession = vi.fn(async () => {
      throw new Error('boom');
    });
    useChatStore.setState({ requestDeleteSession });
    let host = renderChatView();
    let panel = await openMenu(host);
    await act(async () => {
      menuButton(panel, '删除对话').click();
    });
    await act(async () => {
      menuButton(panel, '再点一次确认删除').click();
    });
    expect(useToastStore.getState().active?.message).toContain('boom');
    expect(useToastStore.getState().active?.kind).toBe('warn');

    useToastStore.setState({ active: null });
    requestDeleteSession.mockRejectedValueOnce(new Error('WORKTREE_CONFIRM_REQUIRED: 2 dirty'));
    await act(async () => {
      root?.unmount();
    });
    root = null;
    document.body.innerHTML = '';

    host = renderChatView();
    panel = await openMenu(host);
    await act(async () => {
      menuButton(panel, '删除对话').click();
    });
    await act(async () => {
      menuButton(panel, '再点一次确认删除').click();
    });
    expect(useToastStore.getState().active).toBeNull();
  });
});
