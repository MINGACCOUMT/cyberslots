// @vitest-environment jsdom
/**
 * WebBrowserPanel 标签栏滚轮横向滑动与新建页签地址栏交互回归测试：
 * 1. 标签溢出时，悬浮标签栏滚轮将纵向滚轮映射为横向 scrollLeft（等效拖动横向滑块）；
 *    未溢出、纯横向手势不拦截；空态→有视图态动态挂载后仍生效。
 * 2. 点击「+」新建页签（及 Ctrl+L）仅聚焦 URL 输入框而不弹出地址联想下拉；
 *    再次鼠标点击 URL 输入框时才展开下拉（外部直接点击聚焦仍照常展开）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import type { WebTabInfo, WebUrlPoolEntry, WebViewState } from '@shared/webBrowser';
import { translate } from '../i18n';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { resetAllRightPanelMemoryForTest } from '../store/rightPanelMemoryStore';
import { resetUiPreferenceStoreForTest } from '../store/uiPreferenceStore';
import WebBrowserPanel from './WebBrowserPanel';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const SID = 's-web-tab-addr';
const meta: SessionMeta = {
  id: SID,
  engine: 'kimi',
  title: '内置浏览器测试',
  cwd: '/repo',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
};

function makeTab(id: string, title: string, url: string): WebTabInfo {
  return { id, title, url, frozen: false, keepAlive: true, owner: 'user', sessionId: SID };
}

function makeView(overrides: Partial<WebViewState> = {}): WebViewState {
  return {
    sessionId: SID,
    status: 'ready',
    url: 'https://current.example/',
    title: 'Current',
    canBack: false,
    canForward: false,
    annotating: false,
    recording: { active: false, paused: false, stepCount: 0 },
    consoleErrorCount: 0,
    netErrorCount: 0,
    downloadActive: 0,
    downloadUnread: 0,
    downloadFailed: 0,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    visible: true,
    popped: false,
    ownership: 'local',
    annotateSupported: true,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
    tabs: [makeTab('tab-1', 'Current', 'https://current.example/')],
    activeTabId: 'tab-1',
    tabLimit: 20,
    ...overrides,
  };
}

const roots: Root[] = [];
const mockTabNew = vi.fn(async () => ({ ok: true, tabId: 'tab-new' }));
const mockReload = vi.fn(async () => ({ ok: true }));
const mockUrlPool = vi.fn<() => Promise<WebUrlPoolEntry[]>>(async () => [
  { url: 'https://pool-a.example/', sessionId: SID, lastSeen: 10 },
  { url: 'https://pool-b.example/', sessionId: SID, lastSeen: 9 },
]);
const mockChromeHistory = vi.fn(async () => [
  { url: 'https://chrome-c.example/', title: 'Chrome C', visitCount: 3, lastVisitTime: 8 },
]);

async function mountPanel(view: WebViewState | undefined): Promise<void> {
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh', browser: { tabLimit: 20 } } as unknown as AppSettings,
      activeSessionId: SID,
      webViews: view ? { [SID]: view } : {},
      rightPanels: { [SID]: { open: true, activeTab: 'web' } },
      webShortcut: undefined,
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<WebBrowserPanel sessionId={SID} meta={meta} width={420} />);
  });
}

function getAddrInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(
    `input[placeholder="${translate('webAddressPlaceholder')}"]`,
  );
  if (!input) throw new Error('Expected address input to be rendered');
  return input;
}

function getNewTabButton(): HTMLButtonElement {
  const btns = [...document.querySelectorAll('button')];
  const btn = btns.find((b) => b.querySelector('.lucide-plus'));
  if (!btn) throw new Error('Expected new tab (+) button to be rendered');
  return btn;
}

function getReloadButton(): HTMLButtonElement {
  const btns = [...document.querySelectorAll('button')];
  const btn = btns.find((b) => b.querySelector('.lucide-rotate-cw, .brand-sparkle'));
  if (!btn) throw new Error('Expected reload button to be rendered');
  return btn;
}

function getTabStrip(): HTMLDivElement {
  const strip = document.querySelector<HTMLDivElement>('[data-web-tab-strip]');
  if (!strip) throw new Error('Expected tab strip container');
  return strip;
}

function setStripMetrics(el: HTMLElement, clientWidth: number, scrollWidth: number, scrollLeft = 0): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
  el.scrollLeft = scrollLeft;
}

function dispatchWheel(target: EventTarget, init: WheelEventInit): WheelEvent {
  const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  resetAllRightPanelMemoryForTest();
  resetUiPreferenceStoreForTest();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  mockTabNew.mockClear();
  mockReload.mockClear();
  mockUrlPool.mockClear();
  mockChromeHistory.mockClear();
  window.cyberslots = {
    ...window.cyberslots,
    webTabNew: mockTabNew,
    webReload: mockReload,
    webSetBounds: vi.fn(async () => undefined),
    webPopToggle: vi.fn(async () => undefined),
    webRecordSnapshot: vi.fn(async () => ({ sessionId: SID, tabId: 'tab-1', steps: [], active: false, paused: false, startedAt: 0 })),
    webAnnotationsSnapshot: vi.fn(async () => []),
    webChromeHistory: mockChromeHistory,
    webBookmarkList: vi.fn(async () => []),
    webUrlPool: mockUrlPool,
    webDebugWatch: vi.fn(async () => undefined),
    webDownloadSnapshot: vi.fn(async () => []),
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  resetAllRightPanelMemoryForTest();
  resetUiPreferenceStoreForTest();
  act(() => useAirspaceStore.getState().clear());
  vi.unstubAllGlobals();
  useChatStore.setState({ activeSessionId: null, webViews: {}, rightPanels: {}, webShortcut: undefined });
});

describe('WebBrowserPanel 标签栏滚轮横向滑动', () => {
  it('标签溢出时，悬浮在标签项或条带上滚动纵向滚轮等效横向滑动并正确夹紧边界', async () => {
    const manyTabs = Array.from({ length: 12 }, (_, i) => makeTab(`t-${i}`, `Tab ${i}`, `https://example.com/${i}`));
    await mountPanel(makeView({ tabs: manyTabs, activeTabId: 't-0' }));

    const strip = getTabStrip();
    setStripMetrics(strip, 300, 900, 0);
    const firstTabBtn = strip.querySelector('button')!;

    // 向下滚轮（deltaY > 0）从子按钮冒泡到 strip，应拦截纵向滚动并向右滑
    const down1 = dispatchWheel(firstTabBtn, { deltaY: 120 });
    expect(down1.defaultPrevented).toBe(true);
    expect(strip.scrollLeft).toBe(120);

    // 继续向下滚轮至超出最大范围时夹紧到 maxScroll (900 - 300 = 600)
    const down2 = dispatchWheel(strip, { deltaY: 700 });
    expect(down2.defaultPrevented).toBe(true);
    expect(strip.scrollLeft).toBe(600);

    // 向上滚轮（deltaY < 0）向左滑，超界夹紧到 0
    const up1 = dispatchWheel(firstTabBtn, { deltaY: -250 });
    expect(up1.defaultPrevented).toBe(true);
    expect(strip.scrollLeft).toBe(350);

    const up2 = dispatchWheel(strip, { deltaY: -500 });
    expect(up2.defaultPrevented).toBe(true);
    expect(strip.scrollLeft).toBe(0);
  });

  it('标签未溢出或纯横向触摸板手势时不拦截默认滚轮行为', async () => {
    await mountPanel(makeView());
    const strip = getTabStrip();

    // 未溢出：不拦截也不改 scrollLeft
    setStripMetrics(strip, 300, 300, 0);
    const noOverflowEv = dispatchWheel(strip, { deltaY: 120 });
    expect(noOverflowEv.defaultPrevented).toBe(false);
    expect(strip.scrollLeft).toBe(0);

    // 溢出但纯横向 / 横向主导手势：放行原生横向滚动
    setStripMetrics(strip, 300, 900, 50);
    const pureHoriz = dispatchWheel(strip, { deltaX: 60, deltaY: 0 });
    expect(pureHoriz.defaultPrevented).toBe(false);
    expect(strip.scrollLeft).toBe(50);

    const horizDominant = dispatchWheel(strip, { deltaX: 80, deltaY: 12 });
    expect(horizDominant.defaultPrevented).toBe(false);
    expect(strip.scrollLeft).toBe(50);
  });

  it('面板从无视图空态切换到有视图后，新建的标签栏同样支持滚轮横向滑动', async () => {
    await mountPanel({ ...makeView(), status: 'off', tabs: [] });
    expect(document.querySelector('.lucide-plus')).toBeNull();

    await act(async () => {
      useChatStore.setState({
        webViews: { [SID]: makeView() },
      });
    });

    const strip = getTabStrip();
    setStripMetrics(strip, 260, 760, 0);
    const ev = dispatchWheel(strip, { deltaY: 140 });
    expect(ev.defaultPrevented).toBe(true);
    expect(strip.scrollLeft).toBe(140);
  });

  it('加号按钮独立于可滚动标签条外并固定在右侧（不因标签多被顶出视野），新建激活标签自动滚入视野', async () => {
    const manyTabs = Array.from({ length: 10 }, (_, i) => makeTab(`t-${i}`, `Tab ${i}`, `https://example.com/${i}`));
    await mountPanel(makeView({ tabs: manyTabs, activeTabId: 't-0' }));

    const strip = getTabStrip();
    const plusBtn = getNewTabButton();
    const row = strip.parentElement!;

    // 「+」按钮不位于 overflow-x-auto 的 strip 内部，而是固定在行尾 shrink-0 槽位
    expect(strip.contains(plusBtn)).toBe(false);
    expect(row.contains(plusBtn)).toBe(true);
    expect(strip.className).toContain('min-w-0');
    expect(strip.className).toContain('overflow-x-auto');
    expect(strip.className).not.toContain('flex-1');
    const plusSlot = plusBtn.closest('div.shrink-0');
    expect(plusSlot).toBeTruthy();

    // 模拟溢出的 strip 与位于右侧视口外的待激活新标签：新建并激活后应自动滚入视野
    setStripMetrics(strip, 300, 900, 0);
    strip.getBoundingClientRect = () =>
      ({ left: 100, right: 400, top: 0, bottom: 32, width: 300, height: 32, x: 100, y: 0, toJSON: () => ({}) }) as DOMRect;
    await act(async () => {
      const prev = useChatStore.getState().webViews[SID]!;
      const newTab = makeTab('t-new', '', '');
      useChatStore.setState({
        webViews: {
          [SID]: {
            ...prev,
            url: '',
            title: '',
            activeTabId: 't-new',
            tabs: [...prev.tabs, newTab],
          },
        },
      });
    });
    // 让 activeEl 在下一拍具备右侧超界 rect 时验证滚入视野逻辑：直接在第二次切换时挂定 rect
    const newTabEl = strip.querySelector<HTMLElement>('[data-web-tab-active="true"]')!;
    expect(newTabEl).toBeTruthy();
    newTabEl.getBoundingClientRect = () =>
      ({ left: 480, right: 580, top: 6, bottom: 30, width: 100, height: 24, x: 480, y: 6, toJSON: () => ({}) }) as DOMRect;
    // 切回 t-0 再激活 t-new（携带真实 rect），验证自动向右滚动让 t-new 贴齐 strip 右缘
    await act(async () => {
      const prev = useChatStore.getState().webViews[SID]!;
      useChatStore.setState({ webViews: { [SID]: { ...prev, activeTabId: 't-0' } } });
    });
    const tabNewDiv = [...strip.children].at(-1) as HTMLElement;
    tabNewDiv.getBoundingClientRect = () =>
      ({ left: 480, right: 580, top: 6, bottom: 30, width: 100, height: 24, x: 480, y: 6, toJSON: () => ({}) }) as DOMRect;
    await act(async () => {
      const prev = useChatStore.getState().webViews[SID]!;
      useChatStore.setState({ webViews: { [SID]: { ...prev, activeTabId: 't-new' } } });
    });
    expect(strip.scrollLeft).toBe(182);
  });
});

describe('WebBrowserPanel 新建页签地址栏聚焦与联想下拉时序（Chrome 交互）', () => {
  it('点「+」新建页签仅聚焦 URL 输入框但不弹出联想列表，再次鼠标点击才出现', async () => {
    await mountPanel(makeView());
    const input = getAddrInput();
    const plusBtn = getNewTabButton();

    mockUrlPool.mockClear();
    mockChromeHistory.mockClear();

    await act(async () => {
      plusBtn.click();
      await Promise.resolve();
    });

    expect(mockTabNew).toHaveBeenCalledWith(SID);
    expect(document.activeElement).toBe(input);
    // 不弹地址联想列表，也不提前触发 pool/history 拉取或 airspace 隐藏
    expect(document.body.textContent).not.toContain('https://pool-a.example/');
    expect(document.body.textContent).not.toContain('https://chrome-c.example/');
    expect(mockUrlPool).not.toHaveBeenCalled();
    expect([...useAirspaceStore.getState().reasons.values()]).toEqual([]);

    // 主进程随后推送新空白页签：输入框清空为 ''，保持聚焦且联想列表仍不弹出
    await act(async () => {
      const prev = useChatStore.getState().webViews[SID]!;
      useChatStore.setState({
        webViews: {
          [SID]: {
            ...prev,
            url: '',
            title: '',
            activeTabId: 'tab-new',
            tabs: [...prev.tabs, makeTab('tab-new', '', '')],
          },
        },
      });
      await Promise.resolve();
    });
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(document.body.textContent).not.toContain('https://pool-a.example/');

    // 再次鼠标点击已聚焦的 URL 输入框时，弹出地址联想列表
    await act(async () => {
      input.click();
      await Promise.resolve();
    });
    expect(mockUrlPool).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('https://pool-a.example/');
    expect(document.body.textContent).toContain('https://chrome-c.example/');
  });

  it('联想列表已展开时点击「+」新建页签，会收起旧下拉并保持聚焦；再点输入框重新展开', async () => {
    await mountPanel(makeView());
    const input = getAddrInput();
    const plusBtn = getNewTabButton();

    // 外部直接点击/聚焦输入框：正常展开联想列表
    await act(async () => {
      input.focus();
      input.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('https://pool-a.example/');

    // 点击「+」：收起旧下拉并保持聚焦（模拟真实点击先 blur 后 click，或已聚焦态直接 click）
    await act(async () => {
      input.blur();
      plusBtn.click();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(input);
    expect(document.body.textContent).not.toContain('https://pool-a.example/');

    // 再次点击输入框恢复联想列表
    await act(async () => {
      input.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('https://pool-a.example/');
  });

  it('Ctrl+L 聚焦地址栏同样不主动弹联想列表，再次点击才出现；Esc 收起聚焦与列表', async () => {
    await mountPanel(makeView());
    const input = getAddrInput();

    await act(async () => {
      useChatStore.setState({
        webShortcut: { sessionId: SID, key: 'addressbar', nonce: 1 },
      });
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(input);
    expect(document.body.textContent).not.toContain('https://pool-a.example/');

    await act(async () => {
      input.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('https://pool-a.example/');

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(document.activeElement).not.toBe(input);
    expect(document.body.textContent).not.toContain('https://pool-a.example/');
  });
});

describe('WebBrowserPanel 刷新按钮动画与快捷键联动', () => {
  it('点击刷新按钮给图标挂 web-reload-spin 旋转动画；动画完成后若仍在加载则切到 BrandSpinner', async () => {
    vi.useFakeTimers();
    try {
      await mountPanel(makeView());
      const reloadBtn = getReloadButton();

      await act(async () => {
        reloadBtn.click();
        await Promise.resolve();
      });
      expect(mockReload).toHaveBeenCalledWith(SID, false);
      const spinningIcon = reloadBtn.querySelector('svg');
      expect(spinningIcon?.getAttribute('class')).toContain('web-reload-spin');
      expect(reloadBtn.querySelector('.brand-sparkle')).toBeNull();

      // 旋转进行中收到 loading 推送：先保完整 360° 旋转不闪断
      await act(async () => {
        const prev = useChatStore.getState().webViews[SID]!;
        useChatStore.setState({ webViews: { [SID]: { ...prev, status: 'loading' } } });
      });
      expect(reloadBtn.querySelector('svg')?.getAttribute('class')).toContain('web-reload-spin');
      expect(reloadBtn.querySelector('.brand-sparkle')).toBeNull();

      // 旋转动画结束后仍在 loading -> 平滑切换 BrandSpinner；回到 ready -> 恢复静态 RotateCw
      await act(async () => {
        const eventType = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
        const ev = new Event(eventType, { bubbles: true }) as Event & { animationName: string };
        Object.defineProperty(ev, 'animationName', { value: 'web-reload-spin' });
        reloadBtn.dispatchEvent(ev);
      });
      expect(reloadBtn.querySelector('.brand-sparkle')).not.toBeNull();

      await act(async () => {
        const prev = useChatStore.getState().webViews[SID]!;
        useChatStore.setState({ webViews: { [SID]: { ...prev, status: 'ready' } } });
      });
      expect(reloadBtn.querySelector('.brand-sparkle')).toBeNull();
      expect(reloadBtn.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('web-reload-spin');
    } finally {
      vi.useRealTimers();
    }
  });

  it('空态（无 view）点击刷新或触发 cs:web-reload 快捷键仍播放旋转动画并调用 webReload', async () => {
    vi.useFakeTimers();
    try {
      await mountPanel(undefined);
      const reloadBtn = getReloadButton();

      await act(async () => {
        reloadBtn.click();
        await Promise.resolve();
      });
      expect(mockReload).toHaveBeenCalledWith(SID, false);
      expect(reloadBtn.querySelector('svg')?.getAttribute('class')).toContain('web-reload-spin');

      await act(async () => {
        vi.advanceTimersByTime(460);
      });
      expect(reloadBtn.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('web-reload-spin');

      const detail = { sessionId: SID, hard: true, handled: false };
      await act(async () => {
        window.dispatchEvent(new CustomEvent('cs:web-reload', { detail }));
        await Promise.resolve();
      });
      expect(detail.handled).toBe(true);
      expect(mockReload).toHaveBeenLastCalledWith(SID, true);
      expect(reloadBtn.querySelector('svg')?.getAttribute('class')).toContain('web-reload-spin');
    } finally {
      vi.useRealTimers();
    }
  });

  it('外部导航直接进入 loading 时立即显示 BrandSpinner', async () => {
    await mountPanel(makeView({ status: 'loading' }));
    const reloadBtn = getReloadButton();
    expect(reloadBtn.querySelector('.brand-sparkle')).not.toBeNull();
  });
});
