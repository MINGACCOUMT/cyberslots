/**
 * WebBrowserService 弹出独立窗唤回前台回归测试。
 *
 * 覆盖：
 *   1. 弹出后被最小化（或隐藏/压在主窗后面）时，点击对话链接调用 open() 必须
 *      导航目标 URL 并把弹出窗 show/restore/moveTop/focus 唤回最前端；
 *   2. 传入空 URL（如网页通知跳转）时，已弹出最小化的窗口同样必须唤回最前端；
 *   3. 窗口未最小化（如仅被主窗遮挡）时，不得误调 restore()（防止误还原最大化态），
 *      但仍须 moveTop + focus；
 *   4. 从主窗面板地址栏调用 navigate() 时，若弹出窗处于最小化/隐藏/失焦态，同步唤回前台；
 *      若弹出窗本身已聚焦且可见，不重复打扰；
 *   5. 弹出窗注册了 `restore` 监听，从最小化恢复时重算并重设页面 WebContentsView bounds；
 *   6. 极端异常兜底：若 `g.popped` 为 true 但 popup 已被销毁，open() 必须回嵌自愈并聚焦主窗。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPC } from '../../shared/ipc';

const { fakeWins, fakeViews, fakeDisplays, FakeWindow, FakeView, mockShowOpenDialog, mockShowSaveDialog, mockImportChromeData, mockOpenExternal, fsHook, menuCapture } = vi.hoisted(() => {
  type Listener = ((...args: unknown[]) => void) & { listener?: Listener };

  class MiniEmitter {
    private map = new Map<string, Listener[]>();
    on(event: string, fn: Listener): this {
      const list = this.map.get(event) ?? [];
      list.push(fn);
      this.map.set(event, list);
      return this;
    }
    once(event: string, fn: Listener): this {
      const wrap: Listener = (...args) => {
        this.off(event, wrap);
        fn(...args);
      };
      wrap.listener = fn;
      return this.on(event, wrap);
    }
    off(event: string, fn: Listener): this {
      const list = this.map.get(event);
      if (list) this.map.set(event, list.filter((x) => x !== fn && x.listener !== fn));
      return this;
    }
    emit(event: string, ...args: unknown[]): boolean {
      const list = [...(this.map.get(event) ?? [])];
      for (const fn of list) fn(...args);
      return list.length > 0;
    }
  }

  class HoistedWebContents extends MiniEmitter {
    private static nextId = 100;
    readonly id = HoistedWebContents.nextId++;
    destroyed = false;
    zoomFactor = 1;
    currentUrl = '';
    loadedUrls: string[] = [];
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      getActiveIndex: () => 0,
      getAllEntries: () => [],
      removeEntryAtIndex: () => undefined,
    };
    debugger = {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: async () => ({}),
      on: () => undefined,
    };
    session = {
      clearCache: async () => undefined,
    };

    isDestroyed(): boolean { return this.destroyed; }
    getZoomFactor(): number { return this.zoomFactor; }
    getURL(): string { return this.currentUrl; }
    getTitle(): string { return ''; }
    focused = false;
    isFocused(): boolean { return this.focused; }
    focus = vi.fn(() => { this.focused = true; });
    windowOpenHandler: ((details: { url: string; features: string; disposition: string; postBody?: unknown }) => Electron.WindowOpenHandlerResponse) | null = null;
    setWindowOpenHandler(fn: (details: { url: string; features: string; disposition: string; postBody?: unknown }) => Electron.WindowOpenHandlerResponse): void {
      this.windowOpenHandler = fn;
    }
    setBackgroundThrottling(): void {}
    isDevToolsOpened(): boolean { return false; }
    enableDeviceEmulation = vi.fn();
    disableDeviceEmulation = vi.fn();
    send = vi.fn();
    loadURL = vi.fn(async (url: string) => {
      this.currentUrl = url;
      this.loadedUrls.push(url);
    });
    loadFile = vi.fn(async () => undefined);
    close = vi.fn(() => { this.destroyed = true; });
  }

  const wins: HoistedWindow[] = [];
  const views: HoistedView[] = [];
  const displays = [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];

  class HoistedWindow extends MiniEmitter {
    readonly webContents = new HoistedWebContents();
    readonly contentView = {
      children: [] as unknown[],
      addChildView: vi.fn((v: unknown) => { this.contentView.children.push(v); }),
      removeChildView: vi.fn((v: unknown) => {
        this.contentView.children = this.contentView.children.filter((x) => x !== v);
      }),
    };
    destroyed = false;
    visible: boolean;
    hidden: boolean;
    minimized = false;
    maximized = false;
    fullScreen = false;
    asyncRestore = false;
    focused = false;
    alwaysOnTop = false;
    titleText = '';
    calls: string[] = [];
    bounds = { x: 100, y: 100, width: 1120, height: 800 };
    normalBounds = { x: 100, y: 100, width: 1120, height: 800 };
    contentBoundsOverride: Electron.Rectangle | null = null;

    constructor(opts?: { show?: boolean; title?: string; width?: number; height?: number; x?: number; y?: number }) {
      super();
      this.visible = opts?.show !== false;
      this.hidden = !this.visible;
      this.titleText = opts?.title ?? '';
      if (opts?.width && opts?.height) {
        this.bounds = {
          x: opts.x ?? 100,
          y: opts.y ?? 100,
          width: opts.width,
          height: opts.height,
        };
        this.normalBounds = { ...this.bounds };
      }
      wins.push(this);
    }

    isDestroyed(): boolean { return this.destroyed; }
    isVisible(): boolean { return this.visible; }
    isMinimized(): boolean { return this.minimized; }
    isMaximized(): boolean { return this.maximized; }
    isFullScreen(): boolean { return this.fullScreen; }
    isFocused(): boolean { return this.focused; }
    isAlwaysOnTop(): boolean { return this.alwaysOnTop; }
    setAlwaysOnTop(v: boolean): void { this.alwaysOnTop = v; }
    getTitle(): string { return this.titleText; }
    setTitle(t: string): void { this.titleText = t; }
    setIcon(): void {}
    setBackgroundColor(): void {}
    setTitleBarOverlay(): void {}
    getBounds(): Electron.Rectangle { return { ...this.bounds }; }
    getContentBounds(): Electron.Rectangle {
      return this.contentBoundsOverride
        ? { ...this.contentBoundsOverride }
        : { x: 0, y: 0, width: this.bounds.width, height: this.bounds.height };
    }
    getNormalBounds(): Electron.Rectangle { return { ...this.normalBounds }; }
    loadURL = vi.fn(async (url: string) => { await this.webContents.loadURL(url); });
    loadFile = vi.fn(async () => undefined);

    show(): void {
      this.calls.push('show');
      this.hidden = false;
      this.visible = true;
      this.focused = true;
    }
    showInactive(): void {
      this.calls.push('showInactive');
      this.hidden = false;
      this.visible = true;
    }
    hide(): void {
      this.calls.push('hide');
      this.hidden = true;
      this.visible = false;
      this.focused = false;
    }
    minimize(): void {
      this.calls.push('minimize');
      this.minimized = true;
      this.focused = false;
      this.emit('minimize');
    }
    maximize(): void {
      this.calls.push('maximize');
      if (this.maximized) return;
      this.maximized = true;
      this.bounds = { ...fakeDisplays[0]!.workArea };
      this.emit('maximize');
      this.emit('resize');
    }
    unmaximize(): void {
      this.calls.push('unmaximize');
      if (!this.maximized) return;
      this.maximized = false;
      this.bounds = { ...this.normalBounds };
      this.emit('resize');
      this.emit('unmaximize');
    }
    restore(): void {
      this.calls.push('restore');
      if (this.asyncRestore) return;
      this.minimized = false;
      if (!this.hidden) this.visible = true;
      this.emit('restore');
    }
    completeAsyncRestore(): void {
      this.minimized = false;
      if (!this.hidden) this.visible = true;
      this.emit('restore');
    }
    moveTop(): void {
      this.calls.push('moveTop');
    }
    focus(): void {
      this.calls.push('focus');
      this.focused = true;
    }
    destroy(): void {
      this.calls.push('destroy');
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.emit('closed');
    }
  }

  class HoistedView {
    readonly webContents = new HoistedWebContents();
    readonly constructorOptions: Electron.WebContentsViewConstructorOptions | undefined;
    boundsHistory: Electron.Rectangle[] = [];
    currentBounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };

    constructor(opts?: Electron.WebContentsViewConstructorOptions) {
      this.constructorOptions = opts;
      views.push(this);
    }

    setBackgroundColor(): void {}
    setBounds(rect: Electron.Rectangle): void {
      this.currentBounds = { ...rect };
      this.boundsHistory.push({ ...rect });
    }
    getBounds(): Electron.Rectangle { return { ...this.currentBounds }; }
  }

  return {
    fakeWins: wins,
    fakeViews: views,
    fakeDisplays: displays,
    FakeWindow: HoistedWindow,
    FakeView: HoistedView,
    mockShowOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    mockShowSaveDialog: vi.fn(async () => ({ canceled: true })),
    mockImportChromeData: vi.fn(),
    mockOpenExternal: vi.fn(async () => undefined),
    fsHook: { onWriteFile: null as ((filePath: string) => void | Promise<void>) | null },
    menuCapture: { lastTemplate: [] as Array<{ label?: string; click?: () => void }> },
  };
});

let testUserDataDir = '/tmp';

vi.mock('electron', () => ({
  app: {
    getPath: () => testUserDataDir,
    getAppPath: () => '/tmp',
    getName: () => 'cyberslots',
    getVersion: () => '0.0.0',
    isPackaged: false,
    userAgentFallback: 'Mozilla/5.0 Electron/33.0.0',
    on: () => undefined,
  },
  nativeTheme: { shouldUseDarkColors: false },
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  dialog: {
    showMessageBox: vi.fn(async () => ({ response: 1 })),
    showOpenDialog: mockShowOpenDialog,
    showSaveDialog: mockShowSaveDialog,
  },
  shell: { openExternal: mockOpenExternal },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
  ipcMain: { handle: () => undefined, on: () => undefined },
  clipboard: { writeText: () => undefined },
  Menu: {
    buildFromTemplate: (tpl: Array<{ label?: string; click?: () => void }>) => {
      menuCapture.lastTemplate = tpl;
      return { popup: () => undefined };
    },
  },
  net: { fetch: vi.fn() },
  screen: {
    getPrimaryDisplay: () => fakeDisplays[0],
    getAllDisplays: () => fakeDisplays,
    getDisplayNearestPoint: () => fakeDisplays[0],
  },
  session: {
    fromPartition: () => ({
      getUserAgent: () => 'Mozilla/5.0',
      setUserAgent: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setDevicePermissionHandler: () => undefined,
      on: () => undefined,
      webRequest: { onErrorOccurred: () => undefined, onCompleted: () => undefined },
    }),
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...orig,
    writeFile: async (filePath: Parameters<typeof orig.writeFile>[0], data: Parameters<typeof orig.writeFile>[1], opts?: Parameters<typeof orig.writeFile>[2]) => {
      if (fsHook.onWriteFile && typeof filePath === 'string') {
        await fsHook.onWriteFile(filePath);
      }
      return orig.writeFile(filePath, data, opts);
    },
  };
});

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('./chromeImport', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./chromeImport')>();
  return {
    ...orig,
    importChromeData: (...args: Parameters<typeof orig.importChromeData>) => mockImportChromeData(...args),
  };
});

import { WebBrowserService } from './WebBrowserService';
import { resetBookmarksCache } from './bookmarks';

type TestWin = InstanceType<typeof FakeWindow>;
type TestView = InstanceType<typeof FakeView>;

function createService(
  popupBounds: { x: number; y: number; width: number; height: number } | null = null,
  tabLimit = 20,
): { service: WebBrowserService; mainWin: TestWin; settingsSet: ReturnType<typeof vi.fn> } {
  const settingsSet = vi.fn();
  const settings = {
    get: () => ({
      language: 'zh',
      themeMode: 'light',
      browser: {
        urlOpenPreference: 'internal',
        partitionScope: 'session',
        ownershipRules: [],
        trustedCerts: [],
        tabLimit,
        viewLruLimit: 3,
        viewportDefault: 'adaptive',
        devtoolsMode: 'detach',
        annotateDefaultAction: 'send',
        envAnnotateConfirm: true,
        ntlmWhitelist: '',
        passwordManager: false,
        permissions: {
          geolocation: 'ask',
          notifications: 'ask',
          media: 'ask',
          pointerLock: 'ask',
          fullscreen: 'allow',
          openExternal: 'ask',
        },
        popupBounds,
      },
    }),
    set: settingsSet,
  };
  const service = new WebBrowserService(settings as never);
  const mainWin = new FakeWindow({ show: true });
  service.attach(mainWin as unknown as Electron.BrowserWindow);
  return { service, mainWin, settingsSet };
}

async function openAndPopOut(service: WebBrowserService, sessionId = 's1'): Promise<{ popup: TestWin; view: TestView }> {
  await service.open(sessionId, 'https://example.com/', '/proj');
  service.popToggle(sessionId, '我的会话');
  const popup = fakeWins.at(-1)!;
  // 模拟 popup.html 加载完毕后 attachAndShow
  popup.webContents.emit('did-finish-load');
  popup.calls = [];
  const view = fakeViews.at(-1)!;
  view.boundsHistory = [];
  return { popup, view };
}

describe('WebBrowserService · 弹出窗最小化/遮挡后打开链接唤回最前端', () => {
  beforeEach(() => {
    fakeWins.length = 0;
    fakeViews.length = 0;
  });

  it('弹出并最小化后，点击对话链接调用 open()：恢复最小化、置顶并聚焦', async () => {
    const { service, mainWin } = createService();
    const { popup, view } = await openAndPopOut(service);

    // 切回主窗后最小化弹出窗
    popup.minimize();
    mainWin.focus();
    popup.calls = [];

    await service.open('s1', 'https://example.org/docs', '/proj');
    await new Promise((r) => setTimeout(r, 0));

    expect(popup.isMinimized()).toBe(false);
    expect(popup.isVisible()).toBe(true);
    expect(popup.isFocused()).toBe(true);
    expect(popup.calls).toEqual(['restore', 'moveTop', 'focus']);
    const newView = fakeViews.at(-1)!;
    expect(newView).not.toBe(view);
    expect(newView.webContents.loadURL).toHaveBeenCalledWith('https://example.org/docs');
    expect(view.webContents.loadURL).not.toHaveBeenCalledWith('https://example.org/docs');
    expect(service.getState('s1').tabs).toHaveLength(2);
    // restore 事件同步重排了 WebContentsView bounds
    expect(newView.boundsHistory.length).toBeGreaterThanOrEqual(1);
    expect(newView.currentBounds.width).toBeGreaterThan(0);
    expect(newView.currentBounds.height).toBeGreaterThan(0);
  });

  it('弹出并最小化且隐藏时，空 URL open()（如通知激活）也先恢复再显示并唤到最前端', async () => {
    const { service } = createService();
    const { popup } = await openAndPopOut(service);

    popup.hide();
    popup.minimize();
    popup.calls = [];

    await service.open('s1', '', '/proj');

    expect(popup.isVisible()).toBe(true);
    expect(popup.isMinimized()).toBe(false);
    expect(popup.isFocused()).toBe(true);
    expect(popup.calls).toEqual(['restore', 'show', 'moveTop', 'focus']);
  });

  it('异步 WM restore（真实 X11/Win32 行为）：restore 事件到达后补一拍置顶聚焦且不残留监听', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    popup.asyncRestore = true;
    popup.minimize();
    mainWin.focus();
    popup.calls = [];

    await service.open('s1', 'https://example.org/async', '/proj');
    expect(popup.calls).toEqual(['restore', 'moveTop', 'focus']);

    popup.calls = [];
    popup.completeAsyncRestore();
    expect(popup.calls).toEqual(['moveTop', 'focus']);

    // 后续再次手动恢复不应再触发上一次留下的一次性监听
    popup.calls = [];
    popup.emit('restore');
    expect(popup.calls).toEqual([]);
  });

  it('弹出但未最小化（仅被主窗遮挡）时，open() 只置顶聚焦而不误调 restore()', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    popup.focused = false;
    mainWin.focus();
    popup.calls = [];

    await service.open('s1', 'https://example.org/page', '/proj');

    expect(popup.calls).toEqual(['moveTop', 'focus']);
    expect(popup.calls).not.toContain('restore');
  });

  it('主窗面板地址栏调用 navigate() 时：弹出窗最小化/失焦会唤回前台，已聚焦时不重复触发', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    // 场景 A：已在弹出窗里聚焦输入 → 不无谓调 moveTop/focus
    popup.focused = true;
    popup.calls = [];
    service.navigate('s1', 'https://example.com/a', '/proj');
    expect(popup.calls).toEqual([]);

    // 场景 B：切回主窗并最小化弹出窗，在面板地址栏输入 → 唤回弹出窗
    popup.minimize();
    mainWin.focus();
    popup.calls = [];
    service.navigate('s1', 'https://example.com/b', '/proj');
    expect(popup.isMinimized()).toBe(false);
    expect(popup.calls).toEqual(['restore', 'moveTop', 'focus']);
  });

  it('popupFocus()：最小化时恢复置顶聚焦，弹出窗意外失效时回嵌自愈', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    popup.minimize();
    mainWin.focus();
    popup.calls = [];

    service.popupFocus('s1');
    expect(popup.calls).toEqual(['restore', 'moveTop', 'focus']);

    popup.destroyed = true;
    mainWin.calls = [];
    service.popupFocus('s1');
    expect(service.getState('s1').popped).toBe(false);
    expect(mainWin.calls).toContain('focus');
  });

  it('focusSession()：主窗最小化时点击弹出窗会话胶囊同样唤回并置顶主窗', async () => {
    const { service, mainWin } = createService();
    await openAndPopOut(service);

    mainWin.minimize();
    mainWin.calls = [];

    service.focusSession('s1');

    expect(mainWin.isMinimized()).toBe(false);
    expect(mainWin.calls).toEqual(['restore', 'moveTop', 'focus']);
  });

  it('downloadDrawerToggle() / debugDrawerToggle()：弹出态原地转发到 popup 且不唤回主窗；内嵌态才唤回主窗', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    mainWin.minimize();
    mainWin.calls = [];
    mainWin.webContents.send.mockClear();
    popup.webContents.send.mockClear();

    service.downloadDrawerToggle('s1');
    service.debugDrawerToggle('s1');

    // 弹出态原地切换底栏页签，不打扰主窗
    expect(mainWin.isMinimized()).toBe(true);
    expect(mainWin.calls).toEqual([]);
    expect(mainWin.webContents.send).not.toHaveBeenCalled();
    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webShortcut, {
      sessionId: 's1',
      key: 'downloaddrawer',
    });
    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webShortcut, {
      sessionId: 's1',
      key: 'debugdrawer',
    });

    // 回嵌后走主窗 Dock 并唤回主窗
    service.popToggle('s1');
    mainWin.minimize();
    mainWin.calls = [];
    mainWin.webContents.send.mockClear();

    service.downloadDrawerToggle('s1');
    expect(mainWin.isMinimized()).toBe(false);
    expect(mainWin.calls).toEqual(['restore', 'moveTop', 'focus']);
    expect(mainWin.webContents.send).toHaveBeenCalledWith(IPC.webShortcut, {
      sessionId: 's1',
      key: 'downloaddrawer',
    });
  });

  it('异常自愈：g.popped 为 true 但 popup 已销毁时，open() 自动回嵌并推送 popped=false', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    // 模拟未走 close 事件的意外销毁
    popup.destroyed = true;
    mainWin.calls = [];

    await service.open('s1', 'https://example.com/fallback', '/proj');

    expect(service.getState('s1').popped).toBe(false);
    expect(mainWin.calls).toContain('focus');
  });
});

describe('WebBrowserService · 弹出独立窗口自动最大化与还原', () => {
  beforeEach(() => {
    fakeWins.length = 0;
    fakeViews.length = 0;
    testUserDataDir = mkdtempSync(join(tmpdir(), 'cs-webpopup-test-'));
    resetBookmarksCache();
  });
  afterEach(() => {
    resetBookmarksCache();
    rmSync(testUserDataDir, { recursive: true, force: true });
  });

  it('弹出后自动最大化并铺满工作区 chrome 以下区域；手动还原回到正常尺寸；再弹出仍自动最大化', async () => {
    const saved = { x: 120, y: 80, width: 960, height: 680 };
    const { service } = createService(saved);
    await service.open('s1', 'https://example.com/', '/proj');
    service.popToggle('s1', '我的会话');
    const popup = fakeWins.at(-1)!;
    const view = fakeViews.at(-1)!;

    popup.webContents.emit('did-finish-load');

    expect(popup.isMaximized()).toBe(true);
    expect(popup.calls).toEqual(['show', 'maximize']);
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 1920, height: 1080 - 102 });

    // 用户点击还原按钮：窗口回到记忆正常尺寸，页面 view 同步缩回
    popup.unmaximize();
    expect(popup.isMaximized()).toBe(false);
    expect(popup.getBounds()).toEqual(saved);
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 960, height: 680 - 102 });

    // 回嵌后再次弹出：固定每次弹出自动最大化（不继承上次还原态）
    service.popToggle('s1');
    expect(service.getState('s1').popped).toBe(false);
    service.popToggle('s1', '我的会话');
    const popup2 = fakeWins.at(-1)!;
    popup2.webContents.emit('did-finish-load');
    expect(popup2.isMaximized()).toBe(true);
    expect(popup2.calls).toEqual(['show', 'maximize']);
  });

  it('异步最大化瞬间 getContentBounds() 滞后时，延时收口仍能把页面 view 撑满最大化尺寸', async () => {
    vi.useFakeTimers();
    try {
      const { service } = createService({ x: 100, y: 100, width: 1120, height: 800 });
      await service.open('s1', 'https://example.com/', '/proj');
      service.popToggle('s1', '我的会话');
      const popup = fakeWins.at(-1)!;
      const view = fakeViews.at(-1)!;

      // 模拟 X11 WM：maximize/resize 触发瞬间 getContentBounds() 仍滞后在 1120×800
      popup.maximize = function () {
        this.calls.push('maximize');
        this.maximized = true;
        this.bounds = { ...fakeDisplays[0]!.workArea };
        this.contentBoundsOverride = { x: 0, y: 0, width: 1120, height: 800 };
        this.emit('maximize');
        this.emit('resize');
      };
      popup.webContents.emit('did-finish-load');
      expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 1120, height: 800 - 102 });

      // 10ms 后 WM 更新了真实 contentBounds 且不再补发 resize
      vi.advanceTimersByTime(10);
      popup.contentBoundsOverride = null;
      vi.advanceTimersByTime(50);

      expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 1920, height: 1080 - 102 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('最大化与全屏态下的 resize 不覆盖 popupBounds 正常尺寸记忆；手动还原后调整尺寸才落盘', async () => {
    vi.useFakeTimers();
    try {
      const saved = { x: 120, y: 80, width: 960, height: 680 };
      const { service, settingsSet } = createService(saved);
      await service.open('s1', 'https://example.com/', '/proj');
      service.popToggle('s1', '我的会话');
      const popup = fakeWins.at(-1)!;
      popup.webContents.emit('did-finish-load');

      // 自动最大化引发的 resize 经 600ms 防抖后不得覆盖 popupBounds
      vi.advanceTimersByTime(700);
      expect(settingsSet).not.toHaveBeenCalled();

      // 手动还原并调整正常尺寸后 600ms 才落盘新 normalBounds
      popup.unmaximize();
      popup.normalBounds = { x: 160, y: 90, width: 1000, height: 700 };
      popup.bounds = { ...popup.normalBounds };
      popup.emit('resize');
      vi.advanceTimersByTime(650);
      expect(settingsSet).toHaveBeenCalledTimes(1);
      expect(settingsSet).toHaveBeenCalledWith({
        browser: expect.objectContaining({ popupBounds: { x: 160, y: 90, width: 1000, height: 700 } }),
      });

      // 全屏态下的 resize 同样不得覆盖 popupBounds
      settingsSet.mockClear();
      popup.fullScreen = true;
      popup.emit('resize');
      vi.advanceTimersByTime(650);
      expect(settingsSet).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WebBrowserService · 对话链接开新页签与上限提示', () => {
  beforeEach(() => {
    fakeWins.length = 0;
    fakeViews.length = 0;
  });

  async function settleNav(view: TestView): Promise<void> {
    await new Promise((r) => setTimeout(r, 0));
    view.webContents.emit('did-stop-loading');
  }

  it('连续打开 3 个不同链接时依次新建并激活 3 个页签，绝不覆盖前两个页签', async () => {
    const { service } = createService();

    expect(await service.open('s1', 'https://a.example/1', '/proj')).toEqual({ ok: true });
    const v1 = fakeViews.at(-1)!;
    await settleNav(v1);

    expect(await service.open('s1', 'https://b.example/2', '/proj')).toEqual({ ok: true });
    const v2 = fakeViews.at(-1)!;
    await settleNav(v2);

    expect(await service.open('s1', 'https://c.example/3', '/proj')).toEqual({ ok: true });
    const v3 = fakeViews.at(-1)!;
    await settleNav(v3);

    const state = service.getState('s1');
    expect(state.tabs.map((t) => t.url)).toEqual([
      'https://a.example/1',
      'https://b.example/2',
      'https://c.example/3',
    ]);
    expect(state.activeTabId).toBe(state.tabs[2]!.id);
    expect(v1.webContents.loadURL).not.toHaveBeenCalledWith('https://b.example/2');
    expect(v1.webContents.loadURL).not.toHaveBeenCalledWith('https://c.example/3');
    expect(v2.webContents.loadURL).not.toHaveBeenCalledWith('https://c.example/3');
  });

  it('当前活动页签为空白用户页签时直接复用；点击已有同 URL 用户页签时直接切换激活不重复开', async () => {
    const { service } = createService();

    await service.open('s1', 'https://a.example/1', '/proj');
    await settleNav(fakeViews.at(-1)!);

    // 点「+」建空白用户页签后再点对话链接 → 原位复用该空白页签
    expect(service.tabNew('s1')).toEqual({ ok: true });
    const blankView = fakeViews.at(-1)!;
    expect(service.getState('s1').tabs).toHaveLength(2);

    await service.open('s1', 'https://b.example/2', '/proj');
    await settleNav(blankView);
    let state = service.getState('s1');
    expect(state.tabs).toHaveLength(2);
    expect(state.tabs.map((t) => t.url)).toEqual(['https://a.example/1', 'https://b.example/2']);

    // 再次点击第一个链接 → 切回 tab-1 而不开第 3 个页签
    const callsBefore = fakeViews[0]!.webContents.loadURL.mock.calls.length;
    expect(await service.open('s1', 'https://a.example/1', '/proj')).toEqual({ ok: true });
    state = service.getState('s1');
    expect(state.tabs).toHaveLength(2);
    expect(state.activeTabId).toBe(state.tabs[0]!.id);
    expect(fakeViews[0]!.webContents.loadURL.mock.calls.length).toBe(callsBefore);
  });

  it('达到页签上限时返回 tab-limit 且不覆盖既有与冻结页签；切回已开链接仍放行', async () => {
    const { service } = createService(null, 2);

    await service.open('s1', 'https://a.example/1', '/proj');
    await settleNav(fakeViews.at(-1)!);
    await service.open('s1', 'https://b.example/2', '/proj');
    await settleNav(fakeViews.at(-1)!);
    const firstTabId = service.getState('s1').tabs[0]!.id;
    service.setTabFrozen('s1', firstTabId, true);

    expect(await service.open('s1', 'https://c.example/3', '/proj')).toEqual({
      ok: false,
      reason: 'tab-limit',
      limit: 2,
    });
    expect(service.tabNew('s1')).toEqual({ ok: false, reason: 'tab-limit', limit: 2 });

    let state = service.getState('s1');
    expect(state.tabs.map((t) => t.url)).toEqual(['https://a.example/1', 'https://b.example/2']);
    expect(state.tabs[0]!.frozen).toBe(true);

    // 满上限时点击已打开的冻结页签仍能切换唤醒
    expect(await service.open('s1', 'https://a.example/1', '/proj')).toEqual({ ok: true });
    state = service.getState('s1');
    expect(state.activeTabId).toBe(firstTabId);
    expect(state.tabs[0]!.frozen).toBe(false);
  });

  it('focusOnNavigation:false + 按 openerActive 分流 popup showInactive/聚焦与 new-tab 焦点接力及客窗闭窗回收', async () => {
    const { service, mainWin } = createService();

    // 1. 用户页签 WebContentsView 默认禁 focusOnNavigation；仅当 opener 持焦时才出聚焦弹窗 & new-tab 接力焦点
    await service.open('s1', 'https://a.example/1', '/proj');
    const userView = fakeViews.at(-1)!;
    expect(userView.constructorOptions?.webPreferences?.focusOnNavigation).toBe(false);

    mainWin.focused = true;
    userView.webContents.focused = true;
    const focusedPopupRes = userView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/oauth',
      features: 'popup,width=500,height=600',
      disposition: 'new-window',
    });
    expect(focusedPopupRes).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: {
        webPreferences: { focusOnNavigation: false },
      },
    });
    expect((focusedPopupRes as { overrideBrowserWindowOptions?: { show?: boolean } }).overrideBrowserWindowOptions?.show).toBeUndefined();

    // 1b. 用户自己持焦时点 <a target="_blank"> / 同源 new-tab → 新建 tab 同步+首帧提交后接力 focus()；
    //     若等待首帧期间主窗已失焦，did-finish-load 不得跨窗补焦点
    userView.webContents.windowOpenHandler?.({
      url: 'https://a.example/tab-from-user',
      features: '',
      disposition: 'foreground-tab',
    });
    const newTabByUser = fakeViews.at(-1)!;
    expect(newTabByUser).not.toBe(userView);
    expect(newTabByUser.webContents.focus).toHaveBeenCalledTimes(1);
    newTabByUser.webContents.focused = false;
    newTabByUser.webContents.focus.mockClear();
    newTabByUser.webContents.emit('did-finish-load');
    expect(newTabByUser.webContents.focus).toHaveBeenCalledTimes(1);

    userView.webContents.focused = true;
    userView.webContents.windowOpenHandler?.({
      url: 'https://a.example/tab-main-blurred',
      features: '',
      disposition: 'foreground-tab',
    });
    const blurredBeforeCommitTab = fakeViews.at(-1)!;
    blurredBeforeCommitTab.webContents.focused = false;
    blurredBeforeCommitTab.webContents.focus.mockClear();
    mainWin.focused = false;
    blurredBeforeCommitTab.webContents.emit('did-finish-load');
    expect(blurredBeforeCommitTab.webContents.focus).not.toHaveBeenCalled();

    // 2. 用户页签失焦（例如用户在 Composer 打字，agent 自动化点击该 user 页）→ 必须 show:false 且 new-tab 不抢焦
    userView.webContents.focused = false;
    const unfocusedUserPopupRes = userView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/oauth',
      features: 'popup,width=500,height=600',
      disposition: 'new-window',
    });
    expect(unfocusedUserPopupRes).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: false,
        webPreferences: { focusOnNavigation: false },
      },
    });
    userView.webContents.windowOpenHandler?.({
      url: 'https://a.example/tab-by-agent',
      features: '',
      disposition: 'foreground-tab',
    });
    const newTabWithoutOpenerFocus = fakeViews.at(-1)!;
    expect(newTabWithoutOpenerFocus.webContents.focus).not.toHaveBeenCalled();

    // 3. did-create-window 接入 show:false 客窗 → 调 showInactive() 显窗但不抢焦；已可见客窗（show:true）绝不多调 showInactive()
    const visibleGuest = new FakeWindow({ show: true });
    userView.webContents.emit('did-create-window', visibleGuest);
    expect(visibleGuest.calls).not.toContain('showInactive');

    const guest1 = new FakeWindow({ show: false });
    userView.webContents.emit('did-create-window', guest1);
    expect(guest1.calls).toEqual(['showInactive']);
    expect(guest1.isVisible()).toBe(true);

    // 可见但失焦的 guest 客窗再开子弹窗 → 同样 show:false；聚焦态 guest 则正常聚焦
    const nestedUnfocusedRes = guest1.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/child',
      features: 'popup,width=420,height=520',
      disposition: 'new-window',
    });
    expect(nestedUnfocusedRes).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: { show: false },
    });
    guest1.focused = true;
    const nestedFocusedRes = guest1.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/child2',
      features: 'popup,width=420,height=520',
      disposition: 'new-window',
    });
    expect((nestedFocusedRes as { overrideBrowserWindowOptions?: { show?: boolean } }).overrideBrowserWindowOptions?.show).toBeUndefined();

    // 配额占用与关闭回收验证（POPUP_LIMIT = 4：visibleGuest + guest1 + 2 个 extraGuests = 4）
    const extraGuests = [new FakeWindow({ show: false }), new FakeWindow({ show: false })];
    for (const gw of extraGuests) userView.webContents.emit('did-create-window', gw);
    const blockedWhenFull = userView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/5th',
      features: 'popup,width=400,height=400',
      disposition: 'new-window',
    });
    expect(blockedWhenFull).toEqual({ action: 'deny' });
    guest1.destroy(); // closed 从 popupGuests 摘除后名额恢复
    const allowedAfterClose = userView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/reopen',
      features: 'popup,width=400,height=400',
      disposition: 'new-window',
    });
    expect(allowedAfterClose).toMatchObject({ action: 'allow' });

    // 4. 后台 agent 页签同样禁用 focusOnNavigation 且未聚焦触发 popup 强制 show: false
    await service.agentNewTab('s1', '/proj');
    const agentView = fakeViews.at(-1)!;
    expect(agentView.constructorOptions?.webPreferences?.focusOnNavigation).toBe(false);
    agentView.webContents.focused = false;
    const agentPopupRes = agentView.webContents.windowOpenHandler?.({
      url: 'https://accounts.example/oauth',
      features: 'popup,width=500,height=600',
      disposition: 'new-window',
    });
    expect(agentPopupRes).toMatchObject({
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: false,
        webPreferences: { focusOnNavigation: false },
      },
    });
  });
});

describe('WebBrowserService · 弹出窗书签栏显隐高度联动与快捷键路由', () => {
  beforeEach(() => {
    fakeWins.length = 0;
    fakeViews.length = 0;
    testUserDataDir = mkdtempSync(join(tmpdir(), 'cs-webbm-test-'));
    resetBookmarksCache();
  });
  afterEach(() => {
    resetBookmarksCache();
    rmSync(testUserDataDir, { recursive: true, force: true });
  });

  it('切换书签栏显示立即重算 popup view bounds 并向主窗与弹出窗广播快照', async () => {
    const saved = { x: 100, y: 80, width: 1000, height: 700 };
    const { service, mainWin } = createService(saved);
    const { popup, view } = await openAndPopOut(service);
    popup.unmaximize();
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 1000, height: 700 - 102 });

    mainWin.webContents.send.mockClear();
    popup.webContents.send.mockClear();

    service.bookmarkSetBarVisible(false);
    expect(view.currentBounds).toEqual({ x: 0, y: 74, width: 1000, height: 700 - 74 });
    expect(mainWin.webContents.send).toHaveBeenCalledWith(
      IPC.webBookmarksChanged,
      expect.objectContaining({ showBar: false }),
    );
    expect(popup.webContents.send).toHaveBeenCalledWith(
      IPC.webBookmarksChanged,
      expect.objectContaining({ showBar: false }),
    );

    service.bookmarkSetBarVisible(true);
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 1000, height: 700 - 102 });
  });

  it('弹出窗页面内按下 Ctrl+D / Ctrl+Shift+B / Ctrl+Shift+O 路由到 popup 而非主窗', async () => {
    const { service, mainWin } = createService();
    const { popup, view } = await openAndPopOut(service);
    mainWin.webContents.send.mockClear();
    popup.webContents.send.mockClear();

    for (const [key, shift, expected] of [
      ['d', false, 'bookmark-add'],
      ['b', true, 'bookmark-bar-toggle'],
      ['o', true, 'bookmark-manager'],
    ] as const) {
      view.webContents.emit(
        'before-input-event',
        { preventDefault: () => undefined },
        { type: 'keyDown', key, control: true, meta: false, shift, alt: false },
      );
      expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webShortcut, {
        sessionId: 's1',
        key: expected,
      });
    }
    expect(mainWin.webContents.send).not.toHaveBeenCalledWith(
      IPC.webShortcut,
      expect.objectContaining({ key: 'bookmark-add' }),
    );
  });

  it('权限/停靠浮层交错开关时按来源阻断 Agent，但绝不 0×0 遮蔽网页，let-insets 让位保持非零', async () => {
    const saved = { x: 100, y: 80, width: 1000, height: 700 };
    const { service } = createService(saved);
    const { popup, view } = await openAndPopOut(service);
    popup.unmaximize();
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 1000, height: 700 - 102 });

    // 先标记书签浮层，再触发权限弹窗并上报右侧槽让位
    service.popupOverlay('s1', true);
    service.setPopupLayoutInsets('s1', { rightCss: 400, bottomCss: 0 });
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 600, height: 700 - 102 });
    expect(service.agentViewReady('s1')).toBe(false);

    const permPromise = new Promise<boolean>((resolve) => {
      void service['gatePermission'](
        view.webContents as never,
        'geolocation',
        (ok: boolean) => resolve(ok),
        {},
      );
    });
    await Promise.resolve();
    const askCall = popup.webContents.send.mock.calls.find((c) => c[0] === IPC.webPermissionAsk)?.[1] as {
      requestId: string;
    };
    expect(askCall?.requestId).toBeTruthy();
    // 网页保持 600px 非零可见，Agent 仍被阻断
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 600, height: 700 - 102 });
    expect(service.agentViewReady('s1')).toBe(false);

    // 答复权限后，因书签浮层仍在，Agent 保持阻断、网页照常显示
    service.answerPermission(askCall.requestId, 'deny');
    await expect(permPromise).resolves.toBe(false);
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 600, height: 700 - 102 });
    expect(service.agentViewReady('s1')).toBe(false);

    // 全部浮层关闭后，Agent 恢复就绪、网页归位全宽
    service.popupOverlay('s1', false);
    service.setPopupLayoutInsets('s1', { rightCss: 0, bottomCss: 0 });
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 1000, height: 700 - 102 });
    expect(service.agentViewReady('s1')).toBe(true);
  });

  it('只读锁定时拒绝导出 HTML 与切换书签栏广播，Chrome 导入仅变更标题时仍广播', async () => {
    const saved = { x: 100, y: 80, width: 1000, height: 700 };
    const { service, mainWin } = createService(saved);
    const { popup, view } = await openAndPopOut(service);
    popup.unmaximize();

    writeFileSync(
      join(testUserDataDir, 'web-bookmarks.json'),
      JSON.stringify({ version: 99, showBar: true, showBarExplicit: true, lastFolderId: 'bar', folders: [], entries: [] }),
    );
    resetBookmarksCache();

    mainWin.webContents.send.mockClear();
    popup.webContents.send.mockClear();
    mockShowSaveDialog.mockClear();

    const exportLocked = await service.bookmarkExportHtml(popup as never);
    expect(exportLocked).toEqual({ ok: false, error: 'locked' });
    expect(mockShowSaveDialog).not.toHaveBeenCalled();

    const barLocked = service.bookmarkSetBarVisible(false);
    expect(barLocked.locked).toBe(true);
    expect(barLocked.error).toBe('locked');
    expect(view.currentBounds).toEqual({ x: 0, y: 102, width: 1000, height: 700 - 102 });
    expect(mainWin.webContents.send).not.toHaveBeenCalledWith(IPC.webBookmarksChanged, expect.anything());
    expect(popup.webContents.send).not.toHaveBeenCalledWith(IPC.webBookmarksChanged, expect.anything());

    mockImportChromeData.mockResolvedValueOnce({
      ok: true,
      profileName: 'Default',
      historyImported: 0,
      bookmarksImported: 0,
      bookmarksChanged: true,
      errors: [],
    });
    const chromeRes = await service.importChrome({ profileId: 'chrome-Default', kinds: ['bookmarks'] });
    expect(chromeRes.bookmarksChanged).toBe(true);
    expect(mainWin.webContents.send).toHaveBeenCalledWith(IPC.webBookmarksChanged, expect.anything());
    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webBookmarksChanged, expect.anything());
  });

  it('原生菜单直接动作在锁定/失败时下发错误动作，HTML 导出期间并发修改仍保持文件与计数单快照一致', async () => {
    const saved = { x: 100, y: 80, width: 1000, height: 700 };
    const { service } = createService(saved);
    const { popup } = await openAndPopOut(service);

    // 1) 正常库下先放 1 条书签，模拟导出 writeFile 过程中并发新增第 2 条书签：返回 count 必须等于写入文件的 1 条
    const firstBm = service.bookmarkCreate({ url: 'https://first.example/', title: 'First' });
    const exportPath = join(testUserDataDir, 'exported.html');
    mockShowSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: exportPath } as never);
    fsHook.onWriteFile = async () => {
      service.bookmarkCreate({ url: 'https://concurrent.example/', title: 'Concurrent' });
    };
    try {
      const exportRes = await service.bookmarkExportHtml(popup as never);
      expect(exportRes).toEqual({ ok: true, count: 1 });
      const html = readFileSync(exportPath, 'utf8');
      expect(html).toContain('https://first.example/');
      expect(html).not.toContain('https://concurrent.example/');
    } finally {
      fsHook.onWriteFile = null;
    }

    // 2) 写盘失败时，右键原生菜单点击「删除」下发 mutation-error: persist-failed
    const storeFile = join(testUserDataDir, 'web-bookmarks.json');
    rmSync(storeFile, { recursive: true, force: true });
    mkdirSync(storeFile, { recursive: true });
    popup.webContents.send.mockClear();
    service.popupBookmarkMenu({
      sessionId: 's1',
      kind: 'context',
      targetType: 'bookmark',
      targetId: firstBm.createdId!,
      x: 10,
      y: 10,
    });
    const delItem = menuCapture.lastTemplate.find((item) => item.label === '删除');
    expect(delItem?.click).toBeTypeOf('function');
    delItem!.click!();
    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webPopupBookmarkAction, {
      sessionId: 's1',
      action: 'mutation-error',
      error: 'persist-failed',
    });

    // 3) 高版本锁下通过「更多」原生菜单点击 toggle-bar / export-html 均下发显式锁定错误
    rmSync(storeFile, { recursive: true, force: true });
    writeFileSync(
      storeFile,
      JSON.stringify({ version: 99, showBar: true, showBarExplicit: true, lastFolderId: 'bar', folders: [], entries: [] }),
    );
    resetBookmarksCache();
    popup.webContents.send.mockClear();

    service.popupBookmarkMenu({ sessionId: 's1', kind: 'more', x: 10, y: 10 });
    const toggleItem = menuCapture.lastTemplate.find((item) => item.label === '显示书签栏');
    const exportItem = menuCapture.lastTemplate.find((item) => item.label === '导出书签 (HTML)…');
    expect(toggleItem?.click).toBeTypeOf('function');
    expect(exportItem?.click).toBeTypeOf('function');
    toggleItem!.click!();
    exportItem!.click!();
    await Promise.resolve();
    await Promise.resolve();

    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webPopupBookmarkAction, {
      sessionId: 's1',
      action: 'mutation-error',
      error: 'locked',
    });
    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webPopupBookmarkAction, {
      sessionId: 's1',
      action: 'html-export-result',
      result: { ok: false, error: 'locked' },
    });

    // 4) 对话框 Promise reject 时：直接调用与原生菜单入口均兜底返回 read-failed / write-failed，不出现未捕获 rejection
    rmSync(storeFile, { recursive: true, force: true });
    resetBookmarksCache();
    mockShowOpenDialog.mockRejectedValueOnce(new Error('open dialog exploded'));
    await expect(service.bookmarkImportHtml(popup as never)).resolves.toMatchObject({
      ok: false,
      error: 'read-failed',
      added: 0,
    });
    mockShowSaveDialog.mockRejectedValueOnce(new Error('save dialog exploded'));
    await expect(service.bookmarkExportHtml(popup as never)).resolves.toEqual({
      ok: false,
      error: 'write-failed',
    });

    popup.webContents.send.mockClear();
    service.popupBookmarkMenu({ sessionId: 's1', kind: 'more', x: 10, y: 10 });
    const importMenu = menuCapture.lastTemplate.find((item) => item.label === '导入书签 (HTML)…')!;
    const exportMenu = menuCapture.lastTemplate.find((item) => item.label === '导出书签 (HTML)…')!;
    mockShowOpenDialog.mockRejectedValueOnce(new Error('menu open dialog exploded'));
    mockShowSaveDialog.mockRejectedValueOnce(new Error('menu save dialog exploded'));
    importMenu.click!();
    exportMenu.click!();
    await new Promise((r) => setTimeout(r, 0));

    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webPopupBookmarkAction, {
      sessionId: 's1',
      action: 'html-import-result',
      result: expect.objectContaining({ ok: false, error: 'read-failed', added: 0 }),
    });
    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webPopupBookmarkAction, {
      sessionId: 's1',
      action: 'html-export-result',
      result: { ok: false, error: 'write-failed' },
    });
  });
});

describe('WebBrowserService · 弹出窗安全守卫 / 1.5x 缩放布局 / 密码回嵌时序 / 调试租约生命周期', () => {
  beforeEach(() => {
    fakeWins.length = 0;
    fakeViews.length = 0;
    mockOpenExternal.mockClear();
  });

  it('popOut 真实挂载导航守卫与 window.open 拦截，外部跳转交 shell.openExternal', async () => {
    const { service } = createService();
    const { popup } = await openAndPopOut(service);

    const preventDefault = vi.fn();
    popup.webContents.emit('will-navigate', { preventDefault, url: 'https://evil.example/phish' });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(mockOpenExternal).toHaveBeenCalledWith('https://evil.example/phish');

    mockOpenExternal.mockClear();
    const openRes = popup.webContents.windowOpenHandler?.({
      url: 'https://outside.example/',
      features: '',
      disposition: 'foreground-tab',
    });
    expect(openRes).toEqual({ action: 'deny' });
    expect(mockOpenExternal).toHaveBeenCalledWith('https://outside.example/');
  });

  it('fitPopup 与 refitPopups 在 zoomFactor=1.5 与书签栏/右底槽让位下同步精确 DIP 视口和 IPC.webZoom', async () => {
    const { service } = createService({ x: 50, y: 50, width: 1000, height: 700 });
    const { popup, view } = await openAndPopOut(service);
    popup.unmaximize();
    popup.bounds = { x: 50, y: 50, width: 1000, height: 700 };
    popup.webContents.zoomFactor = 1.5;
    popup.webContents.send.mockClear();

    service.setPopupLayoutInsets('s1', { rightCss: 400, bottomCss: 200 });
    // chrome 102*1.5=153 DIP；1.5x 下网页保底宽 280*1.5=420 DIP，right=400*1.5=600 被夹至 1000-420=580 => w=420；bottom=200*1.5=300 => h=700-153-300=247
    expect(view.currentBounds).toEqual({ x: 0, y: 153, width: 420, height: 247 });

    await new Promise((r) => setTimeout(r, 0));
    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webZoom, {
      zoom: 1.5,
      contentWidthDip: 1000,
      contentHeightDip: 700,
    });
  });

  it('首帧 did-finish-load 仅迁移一次密码，popIn 严格先于 pushState(popped=false) 迁回待决密码', async () => {
    const { service, mainWin } = createService();
    const cfgObj = (service as unknown as { settings: { get: () => { browser: { passwordManager: boolean } } } }).settings.get();
    cfgObj.browser.passwordManager = true;

    await service.open('s1', 'https://login.example/', '/proj');
    const migrateSpy = vi.spyOn(service.passwords, 'migrateSession');
    const events: string[] = [];
    migrateSpy.mockImplementation((sid) => {
      events.push(`migrate:${sid}`);
      return Object.getPrototypeOf(service.passwords).migrateSession.call(service.passwords, sid);
    });
    const origMainSend = mainWin.webContents.send;
    mainWin.webContents.send = vi.fn((ch: string, payload: unknown) => {
      const evt = payload as { sessionId?: string; popped?: boolean } | undefined;
      if (ch === IPC.webEvent && evt?.sessionId === 's1') {
        events.push(`webEvent:${String(evt.popped)}`);
      }
      return origMainSend(ch, payload);
    });

    // 1. 弹出后首次 did-finish-load 只触发一次 syncPopupOverlaysOnReady / migrateSession
    events.length = 0;
    service.popToggle('s1', '登录页');
    const popup = fakeWins.at(-1)!;
    events.length = 0;
    popup.webContents.emit('did-finish-load');
    expect(events.filter((x) => x === 'migrate:s1')).toHaveLength(1);

    // 2. 弹出期间捕获待决密码 -> 回嵌 popIn 时必须先 migrateSession 再推 popped:false
    service.passwords.capture({ origin: 'https://login.example', username: 'alice', password: 'pw' }, 's1');
    events.length = 0;
    popup.emit('close');
    const migIdx = events.indexOf('migrate:s1');
    const evtIdx = events.indexOf('webEvent:false');
    expect(migIdx).toBeGreaterThanOrEqual(0);
    expect(evtIdx).toBeGreaterThan(migIdx);
  });

  it('debugWatch 在弹出窗跨切新 tab 与 popIn 保持租约，popup 崩溃自动释放观察者并按当前宿主路由调试流', async () => {
    const { service, mainWin } = createService();
    const { popup } = await openAndPopOut(service);

    await service.debugWatch('s1', true, true, popup.webContents.id, popup.webContents as never);
    const groups = (service as unknown as { groups: Map<string, { debugWatchWanted: boolean; activeTabId: string; tabs: Array<{ id: string; debugWatch: boolean }> }> }).groups;
    const g = groups.get('s1')!;
    expect(g.debugWatchWanted).toBe(true);
    expect(g.tabs[0]!.debugWatch).toBe(true);

    // 弹出期间开新 tab：旧 tab 停采，新活动 tab 继承 debugWatchWanted
    service.tabNew('s1', 'https://two.example/');
    expect(g.tabs[0]!.debugWatch).toBe(false);
    expect(g.tabs[1]!.debugWatch).toBe(true);

    // 弹出期间调试事件路由给 popup 而非主窗
    mainWin.webContents.send.mockClear();
    popup.webContents.send.mockClear();
    (service as unknown as { sendDebugAware: (ch: string, pl: unknown) => void }).sendDebugAware(
      IPC.webDebugEvent,
      { sessionId: 's1', console: [], network: [], reset: true },
    );
    expect(popup.webContents.send).toHaveBeenCalledWith(IPC.webDebugEvent, expect.objectContaining({ sessionId: 's1' }));
    expect(mainWin.webContents.send).not.toHaveBeenCalledWith(IPC.webDebugEvent, expect.anything());

    // popup 崩溃触发租约释放并清理 debugWatchWanted 与活动 tab debugWatch，回嵌后改推主窗
    popup.webContents.emit('render-process-gone');
    expect(g.debugWatchWanted).toBe(false);
    expect(g.tabs[1]!.debugWatch).toBe(false);

    service.popToggle('s1');
    mainWin.webContents.send.mockClear();
    (service as unknown as { sendDebugAware: (ch: string, pl: unknown) => void }).sendDebugAware(
      IPC.webDebugEvent,
      { sessionId: 's1', console: [], network: [], reset: true },
    );
    expect(mainWin.webContents.send).toHaveBeenCalledWith(IPC.webDebugEvent, expect.objectContaining({ sessionId: 's1' }));
  });

  it('did-finish-load 与 800ms 兜底挂载都抛错时自动 popIn，且 errorReport 校验 epoch/tabId', async () => {
    vi.useFakeTimers();
    try {
      const { service } = createService();
      await service.open('s1', 'https://example.com', '/proj');
      const groups = (service as unknown as { groups: Map<string, { epoch: number; activeTabId: string; popped: boolean; tabs: Array<{ consoleErrors: string[] }> }> }).groups;
      const g = groups.get('s1')!;
      g.tabs[0]!.consoleErrors.push('boom');

      // epoch 校验：错误 epoch 拒绝，当前 epoch 放行
      expect(await service.errorReport('s1', g.activeTabId, g.epoch + 99)).toBeNull();
      const validRep = await service.errorReport('s1', g.activeTabId, g.epoch);
      expect(validRep?.consoleErrors).toEqual(['boom']);

      // 弹出后 contentView.addChildView 持续抛错 → 800ms 兜底失败触发 popIn 恢复 dock
      service.popToggle('s1', 'Test');
      const popup = fakeWins.at(-1)!;
      popup.contentView.addChildView.mockImplementation(() => {
        throw new Error('compositor attach failed');
      });
      popup.webContents.emit('did-finish-load');
      expect(g.popped).toBe(true);
      await vi.advanceTimersByTimeAsync(850);
      expect(g.popped).toBe(false);

      // 打开原生书签菜单后销毁组（模拟会话关闭/归档），再点击「打开/全部打开」绝不复活僵尸组
      const bm = service.bookmarkCreate({ url: 'https://bm.example/', title: 'BM' });
      expect(bm.ok).toBe(true);
      service.popToggle('s1', 'Test');
      const popup2 = fakeWins.at(-1)!;
      expect(popup2).not.toBe(popup);
      service.popupBookmarkMenu({ sessionId: 's1', kind: 'context', targetType: 'bookmark', targetId: bm.createdId!, x: 10, y: 10 });
      const openItem = menuCapture.lastTemplate.find((item) => item.label === '打开');
      expect(openItem?.click).toBeTypeOf('function');
      service.close('s1');
      expect(groups.has('s1')).toBe(false);
      openItem!.click!();
      expect(groups.has('s1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('弹出窗最小化期间 resize/refitPopups/bookmarkSetBarVisible 不覆盖 0×0 bounds，did-start-navigation 清陈旧 insets/overlay，销毁窗答复权限仍通知 agentTargetsListener', async () => {
    const { service } = createService({ x: 100, y: 80, width: 1000, height: 700 });
    const { popup, view } = await openAndPopOut(service);
    popup.unmaximize();
    const settledBounds = { ...view.currentBounds };
    expect(settledBounds.width).toBeGreaterThan(0);

    // 1. 最小化期间 contentBounds 变 0×0，resize / refitPopups / bookmarkSetBarVisible 均不得改坏 bounds
    const beforeMinBoundsCount = view.boundsHistory.length;
    popup.minimize();
    popup.contentBoundsOverride = { x: 0, y: 0, width: 0, height: 0 };
    popup.emit('resize');
    service.refitPopups();
    service.bookmarkSetBarVisible(false);
    expect(view.boundsHistory.length).toBe(beforeMinBoundsCount);
    expect(view.currentBounds).toEqual(settledBounds);

    // 2. 还原并启用右侧停靠让位与书签浮层，再发生主帧 navigation 重载时必须立即清掉陈旧 insets 与 overlay
    popup.contentBoundsOverride = null;
    popup.restore();
    service.bookmarkSetBarVisible(true);
    service.setPopupLayoutInsets('s1', { rightCss: 360, bottomCss: 180 });
    service.popupOverlay('s1', true);
    expect(view.currentBounds.width).toBe(640);
    expect(service.agentViewReady('s1')).toBe(false);

    popup.webContents.emit('did-start-navigation', {}, 'file:///popup.html', false, true);
    expect(view.currentBounds.width).toBe(1000);
    expect(service.agentViewReady('s1')).toBe(true);

    // 3. 挂起权限期间 popup 被销毁后，answerPermission 走兜底分支仍清除 overlay 并触发 agentTargetsListener
    const targetNotify = vi.fn();
    service.setAgentTargetsListener(targetNotify);
    const permP = new Promise<boolean>((resolve) => {
      void service['gatePermission'](view.webContents as never, 'geolocation', (ok: boolean) => resolve(ok), {});
    });
    await Promise.resolve();
    const askCall = popup.webContents.send.mock.calls.find((c) => c[0] === IPC.webPermissionAsk)?.[1] as { requestId: string };
    expect(askCall?.requestId).toBeTruthy();

    targetNotify.mockClear();
    popup.destroyed = true;
    service.answerPermission(askCall.requestId, 'deny');
    await expect(permP).resolves.toBe(false);
    expect(targetNotify).toHaveBeenCalled();
  });
});
