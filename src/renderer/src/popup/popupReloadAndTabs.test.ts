// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebViewState } from '@shared/webBrowser';

vi.mock('./PopupWorkbench', () => ({
  mountPopupWorkbench: vi.fn(() => () => undefined),
}));

const POPUP_HTML = readFileSync(resolve(process.cwd(), 'src/renderer/popup.html'), 'utf8');

function extractPopupBodyHtml(): string {
  const match = POPUP_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (!match) throw new Error('Expected <body> in popup.html');
  return match[1]!.replace(/<script[\s\S]*?<\/script>/gi, '');
}

function makeState(overrides: Partial<WebViewState> = {}): WebViewState {
  return {
    sessionId: 's-pop',
    status: 'ready',
    url: 'https://google.com/',
    title: 'Google',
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
    popped: true,
    ownership: 'external',
    annotateSupported: true,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
    tabs: [
      { id: 'tab-1', title: 'Google gjpqy', url: 'https://google.com/', frozen: false, keepAlive: true, owner: 'user', sessionId: 's-pop' },
    ],
    activeTabId: 'tab-1',
    tabLimit: 20,
    ...overrides,
  };
}

describe('popup.html 页签降部保护与弹出窗刷新交互', () => {
  let stateCb: ((s: WebViewState) => void) | null = null;
  let permCb: ((ask: unknown) => void) | null = null;
  const mockReload = vi.fn(async () => ({ ok: true }));
  const windowListeners: Array<[string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined]> = [];
  let origAddEventListener: typeof window.addEventListener;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    mockReload.mockClear();
    stateCb = null;
    permCb = null;
    origAddEventListener = window.addEventListener.bind(window);
    window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      windowListeners.push([type, listener, options]);
      origAddEventListener(type, listener, options);
    }) as typeof window.addEventListener;
    history.replaceState(null, '', '/popup.html?sessionId=s-pop&sessionTitle=google-session&lang=zh&theme=light');
    document.body.innerHTML = extractPopupBodyHtml();
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      platform: 'linux',
      onWebTheme: vi.fn(() => () => undefined),
      onWebChromeLocale: vi.fn(() => () => undefined),
      onWindowChromeStateChanged: vi.fn(() => () => undefined),
      windowChromeState: vi.fn(async () => ({ focused: true, maximized: false })),
      onWebEvent: vi.fn((cb: (s: WebViewState) => void) => {
        stateCb = cb;
        return () => undefined;
      }),
      onWebDownloadEvent: vi.fn(() => () => undefined),
      onWebRecordingEvent: vi.fn(() => () => undefined),
      webDownloadSnapshot: vi.fn(async () => []),
      onWebPasswordSaveAsk: vi.fn(() => () => undefined),
      onWebPermissionAsk: vi.fn((cb: (ask: unknown) => void) => {
        permCb = cb;
        return () => undefined;
      }),
      onWebSendGatePopupAsk: vi.fn(() => () => undefined),
      onWebShortcut: vi.fn(() => () => undefined),
      onWebBookmarksChanged: vi.fn(() => () => undefined),
      onWebPopupBookmarkAction: vi.fn(() => () => undefined),
      webBookmarkSnapshot: vi.fn(async () => ({ entries: [], folders: [], showBar: false, showBarExplicit: true })),
      webGetState: vi.fn(async () => makeState()),
      webReload: mockReload,
      webGoBack: vi.fn(async () => ({ ok: true })),
      webGoForward: vi.fn(async () => ({ ok: true })),
      webPopupLayoutInsets: vi.fn(async () => undefined),
      webPermissionAnswer: vi.fn(async () => undefined),
    } as unknown as typeof window.cyberslots;

    await import('./main');
    await Promise.resolve();
    await Promise.resolve();
  });

  afterEach(() => {
    window.addEventListener = origAddEventListener;
    for (const [type, listener, options] of windowListeners.splice(0)) {
      window.removeEventListener(type, listener, options);
    }
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('popup.html 样式对页签标题、会话胶囊与书签文字启用轴向解耦且不收紧行高，含刷新旋转关键帧', () => {
    const labelBlock = POPUP_HTML.match(/#tabs\s+\.tab\s+\.label\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(labelBlock).toContain('overflow-x: clip');
    expect(labelBlock).toContain('overflow-y: visible');
    expect(labelBlock).not.toMatch(/overflow:\s*hidden/);
    expect(labelBlock).toMatch(/line-height:\s*1\.45/);

    const pillBlock = POPUP_HTML.match(/\.session-pill\s+\.session-title\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(pillBlock).toContain('overflow-x: clip');
    expect(pillBlock).toContain('overflow-y: visible');
    expect(pillBlock).not.toMatch(/line-height:\s*1\s*;/);

    const bmBlock = POPUP_HTML.match(/#bookmarks-bar\s+\.bm-lbl\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(bmBlock).toContain('overflow-x: clip');
    expect(bmBlock).toContain('overflow-y: visible');

    expect(POPUP_HTML).toContain('@keyframes btn-reload-spin');
    expect(POPUP_HTML).toContain('#btn-reload.is-spinning svg');
  });

  it('点击刷新按钮播 360° 旋转动画，旋转完成后仍在加载则切换品牌三星脉冲，快刷结束不闪烁截断', () => {
    const btnReload = document.getElementById('btn-reload') as HTMLButtonElement;
    expect(btnReload).toBeTruthy();

    btnReload.click();
    expect(mockReload).toHaveBeenCalledWith('s-pop', false);
    expect(btnReload.classList.contains('is-spinning')).toBe(true);
    expect(btnReload.querySelector('.brand-sparkle')).toBeNull();

    // 加载态到达时若 360° 旋转尚未结束，应先完整播完旋转，不瞬间打断闪没
    stateCb?.(makeState({ status: 'loading' }));
    expect(btnReload.classList.contains('is-spinning')).toBe(true);
    expect(btnReload.querySelector('.brand-sparkle')).toBeNull();

    const endEv = new Event('animationend', { bubbles: true }) as Event & { animationName: string };
    Object.defineProperty(endEv, 'animationName', { value: 'btn-reload-spin' });
    btnReload.dispatchEvent(endEv);
    expect(btnReload.classList.contains('is-spinning')).toBe(false);
    expect(btnReload.querySelector('.brand-sparkle')).not.toBeNull();

    stateCb?.(makeState({ status: 'ready' }));
    expect(btnReload.querySelector('.brand-sparkle')).toBeNull();
  });

  it('未由按钮/F5 触发而直接进入 loading（如网页内点击链接）立即显示品牌三星脉冲', () => {
    const btnReload = document.getElementById('btn-reload') as HTMLButtonElement;
    stateCb?.(makeState({ status: 'loading' }));
    expect(btnReload.querySelector('.brand-sparkle')).not.toBeNull();
    stateCb?.(makeState({ status: 'ready' }));
    expect(btnReload.querySelector('.brand-sparkle')).toBeNull();
  });

  it('弹出窗内按 F5 / Shift+F5 / Ctrl+R / Ctrl+Shift+R 刷新页面并触发旋转；repeat 与权限模态期间不误触发', () => {
    const btnReload = document.getElementById('btn-reload') as HTMLButtonElement;

    const f5 = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
    window.dispatchEvent(f5);
    expect(f5.defaultPrevented).toBe(true);
    expect(mockReload).toHaveBeenLastCalledWith('s-pop', false);
    expect(btnReload.classList.contains('is-spinning')).toBe(true);

    vi.advanceTimersByTime(460);
    expect(btnReload.classList.contains('is-spinning')).toBe(false);

    const shiftF5 = new KeyboardEvent('keydown', { key: 'F5', shiftKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(shiftF5);
    expect(shiftF5.defaultPrevented).toBe(true);
    expect(mockReload).toHaveBeenLastCalledWith('s-pop', true);

    const ctrlR = new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(ctrlR);
    expect(ctrlR.defaultPrevented).toBe(true);
    expect(mockReload).toHaveBeenLastCalledWith('s-pop', false);

    const ctrlShiftR = new KeyboardEvent('keydown', { key: 'R', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(ctrlShiftR);
    expect(ctrlShiftR.defaultPrevented).toBe(true);
    expect(mockReload).toHaveBeenLastCalledWith('s-pop', true);

    // auto-repeat 阻止默认但不重刷
    const callsBeforeRepeat = mockReload.mock.calls.length;
    const f5Repeat = new KeyboardEvent('keydown', { key: 'F5', repeat: true, bubbles: true, cancelable: true });
    window.dispatchEvent(f5Repeat);
    expect(f5Repeat.defaultPrevented).toBe(true);
    expect(mockReload).toHaveBeenCalledTimes(callsBeforeRepeat);

    // 权限模态期间屏蔽 F5
    permCb?.({ requestId: 'perm-1', sessionId: 's-pop', permission: 'notifications', origin: 'https://google.com' });
    const f5DuringModal = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
    window.dispatchEvent(f5DuringModal);
    expect(f5DuringModal.defaultPrevented).toBe(false);
    expect(mockReload).toHaveBeenCalledTimes(callsBeforeRepeat);
  });
});
