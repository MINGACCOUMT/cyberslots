// @vitest-environment jsdom
/**
 * 内置浏览器 rail 钮高亮契约测试：
 * 1. 纯函数 hasLoadedWebPage：组内任一 tab（含冻结后台 / agent tab）载入真实网页即为真，
 *    不管页面进行状态（loading / error / crashed 一律算），空白新页与组销毁不算；
 * 2. ChatView 集成态：已载入网页时，无论右侧栏折叠还是展开在文件/变更等其他 tab，
 *    Globe RailButton 都保持 text-accent（且无 bg-accent-soft）；切回 web tab 后切换为
 *    active（bg-accent-soft + text-accent）；未载入网页时即使切走也不亮。
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import { WEB_VIEW_OFF } from '@shared/webBrowser';
import type { WebTabInfo, WebViewState } from '@shared/webBrowser';
import { setI18nLang } from '../i18nLang';
import { useChatStore, type SessionUiState } from '../store/chatStore';
import ChatView, { hasLoadedWebPage } from './ChatView';

vi.mock('./Composer', () => ({
  default: () => null,
  ModelPicker: () => null,
  PermissionPicker: () => null,
}));

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const tab = (url: string, over: Partial<WebTabInfo> = {}): WebTabInfo => ({
  id: 'tab-1',
  title: '',
  url,
  frozen: false,
  keepAlive: true,
  owner: 'user',
  sessionId: 's1',
  ...over,
});

const state = (over: Partial<WebViewState>): WebViewState => ({ ...WEB_VIEW_OFF, sessionId: 's1', ...over });

describe('内置浏览器 rail 图标高亮源 hasLoadedWebPage', () => {
  it('未建组（state undefined）→ 不亮', () => {
    expect(hasLoadedWebPage(undefined)).toBe(false);
  });

  it('组销毁态（off + tabs 清空）→ 不亮', () => {
    expect(hasLoadedWebPage(state({ status: 'off' }))).toBe(false);
  });

  it('只有空白新页（url 空 / about:blank）→ 不亮', () => {
    expect(hasLoadedWebPage(state({ status: 'ready', tabs: [tab('')] }))).toBe(false);
    expect(hasLoadedWebPage(state({ status: 'ready', url: 'about:blank', tabs: [tab('about:blank')] }))).toBe(false);
  });

  it('活动页已载入（ready）→ 亮', () => {
    expect(hasLoadedWebPage(state({ status: 'ready', url: 'https://a.test', tabs: [tab('https://a.test')] }))).toBe(true);
  });

  it('不管页面进行状态：loading / error / crashed 一律亮', () => {
    for (const status of ['loading', 'error', 'crashed', 'unresponsive'] as const) {
      expect(
        hasLoadedWebPage(state({ status, url: 'https://a.test', tabs: [tab('https://a.test')] })),
      ).toBe(true);
    }
  });

  it('已载页的 tab 在后台位（冻结 + 活动 tab 是空白新页）→ 仍亮', () => {
    expect(
      hasLoadedWebPage(
        state({
          status: 'ready',
          tabs: [tab('', { id: 'tab-2' }), tab('https://bg.test', { id: 'tab-1', frozen: true, owner: 'agent' })],
        }),
      ),
    ).toBe(true);
  });
});

function makeMeta(id: string): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: 'Web Rail Test',
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 100,
    pinned: false,
    archived: false,
  };
}

function emptyUi(): SessionUiState {
  return {
    messages: [],
    models: { current: 'default', available: ['default'] },
    modes: { current: 'default', available: ['default'], planMode: false },
    commands: [],
  };
}

function classTokens(el: Element | null): string[] {
  return (el?.className ?? '').split(/\s+/).filter(Boolean);
}

describe('ChatView 内置浏览器 rail 按钮非聚焦态高亮（契约 179）', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let origCyberslots: typeof window.cyberslots;

  beforeEach(() => {
    setI18nLang('zh');
    origCyberslots = window.cyberslots;
    const bridge: Record<string, ReturnType<typeof vi.fn>> = {
      worktreeInspect: vi.fn(async () => ({ available: false, nonGitFolders: [] })),
      worktreeIsolatePrecheck: vi.fn(async () => null),
      sessionChangesList: vi.fn(async () => []),
      sessionWarmUp: vi.fn(async () => undefined),
      sessionUsageCost: vi.fn(async () => null),
      sessionMessagesGet: vi.fn(async () => []),
      sessionSetRightPanel: vi.fn(async () => undefined),
      cronList: vi.fn(async () => []),
      notificationMarkReadForSession: vi.fn(async () => undefined),
      fsList: vi.fn(async () => []),
      webGetState: vi.fn(async () => ({ ...WEB_VIEW_OFF, sessionId: 's1' })),
      webRecordSnapshot: vi.fn(async () => ({ sessionId: 's1', tabId: '', steps: [], active: false, paused: false, startedAt: 0 })),
      webChromeHistory: vi.fn(async () => []),
      webBookmarkList: vi.fn(async () => []),
      webUrlPool: vi.fn(async () => []),
    };
    window.cyberslots = new Proxy(bridge, {
      get: (target, key) => {
        if (key in target) return target[key as string];
        if (typeof key === 'string' && key.startsWith('on')) return () => () => {};
        return vi.fn(async () => undefined);
      },
    }) as unknown as typeof window.cyberslots;

    useChatStore.setState({
      sessions: [makeMeta('s1')],
      sidechats: {},
      activeSessionId: 's1',
      rightPanels: { s1: { open: false, activeTab: 'files' } },
      sending: {},
      dispatching: {},
      undoing: {},
      ui: { s1: emptyUi() },
      pendingMessages: {},
      cronTasks: [],
      webViews: {},
      terminals: {},
      settings: {
        language: 'zh',
        workspaces: [],
        engineOrder: ['codex'],
        browserUse: { enabled: false },
        computerUse: false,
        browser: { tabLimit: 20 },
      } as unknown as AppSettings,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host.remove();
    document.body.innerHTML = '';
    window.cyberslots = origCyberslots;
  });

  function railBtn(svgClass: string): HTMLButtonElement {
    const btn = [...host.querySelectorAll('button')].find(
      (b) => b.className.includes('h-8 w-8') && Boolean(b.querySelector(`svg.${svgClass}`)),
    );
    expect(btn, `应渲染 ${svgClass} RailButton`).toBeTruthy();
    return btn as HTMLButtonElement;
  }

  it('已载入网页时：折叠态与展开文件编辑器等非 web 页签均保持 glow 高亮，切回 web 页签转 active', async () => {
    useChatStore.setState({
      webViews: {
        s1: state({ status: 'ready', url: 'https://a.test', tabs: [tab('https://a.test')] }),
      },
      rightPanels: { s1: { open: false, activeTab: 'files' } },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(ChatView, { sessionId: 's1' }));
    });

    // 1. 折叠右侧栏：仅图标高亮（text-accent），无背景色
    const foldedWeb = railBtn('lucide-globe');
    expect(classTokens(foldedWeb)).toContain('text-accent');
    expect(classTokens(foldedWeb)).not.toContain('bg-accent-soft');

    // 2. 展开文件编辑器（files）：文件钮为 active（带背景色），浏览器钮仍保持 glow 高亮
    await act(async () => {
      useChatStore.setState({ rightPanels: { s1: { open: true, activeTab: 'files' } } });
    });
    const filesWhenOpen = railBtn('lucide-folder-tree');
    const webWhenFilesOpen = railBtn('lucide-globe');
    expect(classTokens(filesWhenOpen)).toContain('bg-accent-soft');
    expect(classTokens(filesWhenOpen)).toContain('text-accent');
    expect(classTokens(webWhenFilesOpen)).toContain('text-accent');
    expect(classTokens(webWhenFilesOpen)).not.toContain('bg-accent-soft');

    // 3. 切到变更等其他非 web 页签（changes）：浏览器钮同样保持 glow 高亮
    await act(async () => {
      useChatStore.setState({ rightPanels: { s1: { open: true, activeTab: 'changes' } } });
    });
    const changesWhenOpen = railBtn('lucide-file-diff');
    const webWhenChangesOpen = railBtn('lucide-globe');
    expect(classTokens(changesWhenOpen)).toContain('bg-accent-soft');
    expect(classTokens(webWhenChangesOpen)).toContain('text-accent');
    expect(classTokens(webWhenChangesOpen)).not.toContain('bg-accent-soft');

    // 4. 切回浏览器页签：浏览器钮转为 active（背景色 + 高亮图标），原激活钮熄灭
    await act(async () => {
      webWhenChangesOpen.click();
    });
    const webWhenFocused = railBtn('lucide-globe');
    const filesAfterSwitch = railBtn('lucide-folder-tree');
    const changesAfterSwitch = railBtn('lucide-file-diff');
    expect(classTokens(webWhenFocused)).toContain('bg-accent-soft');
    expect(classTokens(webWhenFocused)).toContain('text-accent');
    expect(classTokens(filesAfterSwitch)).not.toContain('bg-accent-soft');
    expect(classTokens(filesAfterSwitch)).not.toContain('text-accent');
    expect(classTokens(changesAfterSwitch)).not.toContain('bg-accent-soft');
    expect(classTokens(changesAfterSwitch)).not.toContain('text-accent');
  });

  it('未载入真实网页（空白页）时：折叠态与展开文件编辑器均不亮', async () => {
    useChatStore.setState({
      webViews: {
        s1: state({ status: 'ready', url: 'about:blank', tabs: [tab('about:blank')] }),
      },
      rightPanels: { s1: { open: true, activeTab: 'files' } },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(ChatView, { sessionId: 's1' }));
    });

    const webBtn = railBtn('lucide-globe');
    expect(classTokens(webBtn)).not.toContain('text-accent');
    expect(classTokens(webBtn)).not.toContain('bg-accent-soft');
  });
});
