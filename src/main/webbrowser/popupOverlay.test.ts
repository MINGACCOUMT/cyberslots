/**
 * popupOverlay 单测（S6 零白屏契约）：
 * 1. 纯几何：正常让位 / 传 overlayOpen=true 时也不归零 / 夹取负高度；
 * 2. WebBrowserService 真实行为接线：permissions 停靠右侧槽并保持 WCV 非零可视，同时沿用
 *    popupOverlayOpen 阻断 Agent 误操作；settlePermPending 先清弹窗再释阻断；
 *    popIn 先拒绝了结挂起权限再摘 view、重置阻断/让位并先迁密码后推 state；
 *    popOut 重置陈旧阻断态，fitPopup 先 setBounds 再重放 applyViewport。
 */

import { describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc';

const { fakeWins, fakeViews, FakeWindow, FakeView } = vi.hoisted(() => {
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
  const wins: HoistedWindow[] = [];
  const views: HoistedView[] = [];
  class HoistedWebContents extends MiniEmitter {
    private static nextId = 500;
    readonly id = HoistedWebContents.nextId++;
    destroyed = false;
    navigationHistory = { canGoBack: () => false, canGoForward: () => false, getActiveIndex: () => 0, getAllEntries: () => [], removeEntryAtIndex: () => undefined };
    debugger = { isAttached: () => false, attach: () => undefined, detach: () => undefined, sendCommand: async () => ({}), on: () => undefined };
    session = { clearCache: async () => undefined };
    isDestroyed() { return this.destroyed; }
    getZoomFactor() { return 1; }
    getURL() { return 'https://example.com'; }
    getTitle() { return ''; }
    isFocused() { return true; }
    focus = vi.fn();
    setWindowOpenHandler() {}
    setBackgroundThrottling() {}
    isDevToolsOpened() { return false; }
    enableDeviceEmulation = vi.fn();
    disableDeviceEmulation = vi.fn();
    send = vi.fn();
    loadURL = vi.fn(async () => undefined);
    close = vi.fn(() => { this.destroyed = true; });
  }
  class HoistedWindow extends MiniEmitter {
    readonly webContents = new HoistedWebContents();
    readonly contentView = { children: [] as unknown[], addChildView: vi.fn(), removeChildView: vi.fn() };
    destroyed = false;
    bounds = { x: 0, y: 0, width: 900, height: 640 };
    constructor() { super(); wins.push(this); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return true; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    isFocused() { return true; }
    isAlwaysOnTop() { return false; }
    setAlwaysOnTop() {}
    setTitle() {}
    setIcon() {}
    setBackgroundColor() {}
    setTitleBarOverlay() {}
    getBounds() { return { ...this.bounds }; }
    getContentBounds() { return { x: 0, y: 0, width: this.bounds.width, height: this.bounds.height }; }
    getNormalBounds() { return { ...this.bounds }; }
    loadURL = vi.fn(async () => undefined);
    loadFile = vi.fn(async () => undefined);
    show() {}
    maximize() {}
    focus() {}
    destroy() { this.destroyed = true; this.webContents.destroyed = true; this.emit('closed'); }
  }
  class HoistedView {
    readonly webContents = new HoistedWebContents();
    currentBounds = { x: 0, y: 0, width: 0, height: 0 };
    constructor() { views.push(this); }
    setBackgroundColor() {}
    setBounds(rect: Electron.Rectangle) { this.currentBounds = { ...rect }; }
    getBounds() { return { ...this.currentBounds }; }
  }
  return { fakeWins: wins, fakeViews: views, FakeWindow: HoistedWindow, FakeView: HoistedView };
});

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/tmp', getName: () => 'cyberslots', getVersion: () => '0.0.0', isPackaged: false, userAgentFallback: 'Mozilla/5.0', on: () => undefined },
  nativeTheme: { shouldUseDarkColors: false },
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })), showOpenDialog: vi.fn(async () => ({ canceled: true })), showSaveDialog: vi.fn(async () => ({ canceled: true })) },
  shell: { openExternal: vi.fn(async () => undefined) },
  ipcMain: { handle: () => undefined, on: () => undefined },
  clipboard: { writeText: () => undefined },
  Menu: { buildFromTemplate: () => ({ popup: () => undefined }) },
  net: { fetch: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() },
  screen: { getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }), getAllDisplays: () => [], getDisplayNearestPoint: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  session: { fromPartition: () => ({ getUserAgent: () => 'Mozilla/5.0', setUserAgent: () => undefined, setPermissionRequestHandler: () => undefined, setPermissionCheckHandler: () => undefined, setDevicePermissionHandler: () => undefined, on: () => undefined, webRequest: { onErrorOccurred: () => undefined, onCompleted: () => undefined } }) },
}));

vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { popupViewBounds } from './popupOverlay';
import { WebBrowserService } from './WebBrowserService';

describe('popupViewBounds（绝不因 UI 浮层归零空白）', () => {
  it('默认与传入 overlayOpen=true 时均保持 chrome 以下完整非零视口', () => {
    const expected = {
      x: 0,
      y: 74,
      width: 900,
      height: 566,
    };
    expect(popupViewBounds({ width: 900, height: 640 }, 74, false)).toEqual(expected);
    expect(popupViewBounds({ width: 900, height: 640 }, 74, true)).toEqual(expected);
  });

  it('内容区高度小于等于 chrome 时仍保留至少 1 DIP 网页高度，绝不 0×0 白屏', () => {
    expect(popupViewBounds({ width: 500, height: 40 }, 74, false)).toEqual({
      x: 0,
      y: 39,
      width: 500,
      height: 1,
    });
  });
});

function createTestService() {
  fakeWins.length = 0;
  fakeViews.length = 0;
  const settings = {
    get: () => ({
      language: 'zh',
      themeMode: 'light',
      browser: {
        urlOpenPreference: 'internal',
        partitionScope: 'session',
        ownershipRules: [],
        trustedCerts: [],
        tabLimit: 8,
        viewLruLimit: 3,
        viewportDefault: 'iphone14',
        devtoolsMode: 'detach',
        annotateDefaultAction: 'send',
        envAnnotateConfirm: true,
        ntlmWhitelist: '',
        passwordManager: false,
        permissions: { geolocation: 'ask', notifications: 'ask', media: 'ask', pointerLock: 'ask', fullscreen: 'allow', openExternal: 'ask' },
      },
    }),
    set: vi.fn(),
  };
  const service = new WebBrowserService(settings as never);
  const mainWin = new FakeWindow();
  service.attach(mainWin as never);
  return { service, mainWin };
}

describe('WebBrowserService 弹出窗零白屏与权限阻断 Agent 行为验证', () => {
  it('fitPopup 先更新 bounds 再重放 applyViewport（iphone14 deviceEmulation）', async () => {
    const { service } = createTestService();
    await service.open('s1', 'https://example.com/', '/proj');
    const view = fakeViews.at(-1)!;
    const order: string[] = [];
    const origSetBounds = view.setBounds.bind(view);
    view.setBounds = (r) => { order.push('setBounds'); origSetBounds(r); };
    view.webContents.enableDeviceEmulation.mockImplementation(() => { order.push('applyViewport'); });

    service.popToggle('s1', '会话');
    const popup = fakeWins.at(-1)!;
    popup.webContents.emit('did-finish-load');

    expect(view.currentBounds.width).toBeGreaterThan(0);
    expect(view.currentBounds.height).toBeGreaterThan(0);
    expect(order.indexOf('setBounds')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('applyViewport')).toBeGreaterThan(order.indexOf('setBounds'));
  });

  it('gatePermission 在 popup 保持非零网页并先阻断 Agent 再推 ask；settle 先清弹窗再恢复 Agent；popIn 先拒绝挂起请求再清状态', async () => {
    const { service } = createTestService();
    await service.open('s1', 'https://example.com/', '/proj');
    const view = fakeViews.at(-1)!;
    service.popToggle('s1', '会话');
    const popup = fakeWins.at(-1)!;
    popup.webContents.emit('did-finish-load');

    const askEvents: string[] = [];
    const origSend = popup.webContents.send.bind(popup.webContents);
    popup.webContents.send = vi.fn((ch: string, payload: unknown) => {
      if (ch === IPC.webPermissionAsk) askEvents.push(payload ? 'ask' : 'clear');
      return origSend(ch, payload);
    });

    const p1 = new Promise<boolean>((resolve) => {
      void service['gatePermission'](view.webContents as never, 'geolocation', (ok: boolean) => resolve(ok), {});
    });
    await Promise.resolve();
    expect(askEvents).toEqual(['ask']);
    expect(view.currentBounds.width).toBeGreaterThan(0);
    expect(service.agentViewReady('s1')).toBe(false);

    const reqId = (popup.webContents.send.mock.calls.find((c) => c[0] === IPC.webPermissionAsk)?.[1] as { requestId: string }).requestId;
    service.answerPermission(reqId, 'allow');
    await expect(p1).resolves.toBe(true);
    expect(askEvents).toEqual(['ask', 'clear']);
    expect(service.agentViewReady('s1')).toBe(true);

    // 新挂起权限 + 右侧让位期间直接 popIn：必须先按拒绝了结并复位让位与阻断态
    service.setPopupLayoutInsets('s1', { rightCss: 400, bottomCss: 0 });
    const p2 = new Promise<boolean>((resolve) => {
      void service['gatePermission'](view.webContents as never, 'notifications', (ok: boolean) => resolve(ok), {});
    });
    await Promise.resolve();
    expect(service.agentViewReady('s1')).toBe(false);

    popup.emit('close');
    await expect(p2).resolves.toBe(false);
    const groups = (service as unknown as { groups: Map<string, { popped: boolean; popupOverlayOpen: boolean; popupLayoutInsets?: unknown }> }).groups;
    const g = groups.get('s1')!;
    expect(g.popped).toBe(false);
    expect(g.popupOverlayOpen).toBe(false);
    expect(g.popupLayoutInsets).toBeUndefined();
  });
});
