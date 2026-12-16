import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  dialog: { showMessageBox: vi.fn() },
  screen: { getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1280, height: 800 } }), getAllDisplays: () => [] },
  session: { fromPartition: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { handleBeforeInputEvent, reloadActiveWebContents } from './webSessionPartition';
import type { WebGroup, WebTab } from './webBrowserTypes';

function makeTab(overrides: Partial<WebTab> = {}): WebTab {
  return {
    id: 'tab-1',
    owner: 'user',
    sessionId: 's-1',
    view: null,
    frozen: false,
    keepAlive: true,
    zeroMounted: false,
    status: 'ready',
    url: 'https://example.com/',
    title: 'Example',
    ownership: 'external',
    annotating: false,
    recording: false,
    recordPaused: false,
    recordSteps: [],
    recordStartedAt: 0,
    recordPausedAt: 0,
    recordPausedMs: 0,
    recordDrainUntil: 0,
    recordSignals: [],
    recordCropDirs: new Set(),
    recordStopSeq: 0,
    agentInputUntil: 0,
    consoleErrors: [],
    consoleErrorEntries: [],
    netErrors: [],
    netErrorEntries: [],
    consoleLog: [],
    consoleSeq: 0,
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    netDisabledSessions: new Set(),
    netFinished: new Set(),
    netHop: new Map(),
    netBodyBytes: 0,
    netNavPending: false,
    blankNavIndexes: [],
    debugWatch: false,
    debugPreserve: false,
    debugPending: { console: [], network: [] },
    debugFlushTimer: null,
    captureReady: false,
    frameReady: false,
    layerReady: false,
    initPromise: null,
    captureEpoch: 0,
    captureWarmup: null,
    navSeq: 0,
    dead: false,
    devtoolsOpen: false,
    lastActiveAt: 0,
    dbg: null,
    debuggerDeferred: false,
    mainFrameId: null,
    isoContextId: null,
    layerContexts: new Map(),
    ...overrides,
  };
}

function makeInput(overrides: Partial<Electron.Input> = {}): Electron.Input {
  return {
    type: 'keyDown',
    key: 'F5',
    code: 'F5',
    isAutoRepeat: false,
    isComposing: false,
    shift: false,
    control: false,
    alt: false,
    meta: false,
    location: 0,
    modifiers: [],
    ...overrides,
  };
}

describe('handleBeforeInputEvent · 内置浏览器页面刷新快捷键', () => {
  it('页面聚焦时按下 F5 / Ctrl+R 触发常规刷新；Shift+F5 / Ctrl+F5 / Ctrl+Shift+R 触发硬刷新', () => {
    const cases: Array<[Partial<Electron.Input>, boolean]> = [
      [{ key: 'F5' }, false],
      [{ key: 'F5', shift: true }, true],
      [{ key: 'F5', control: true }, true],
      [{ key: 'F5', meta: true }, true],
      [{ key: 'r', control: true }, false],
      [{ key: 'R', meta: true }, false],
      [{ key: 'r', control: true, shift: true }, true],
      [{ key: 'r', meta: true, shift: true }, true],
    ];

    for (const [override, expectedHard] of cases) {
      const preventDefault = vi.fn();
      const reload = vi.fn();
      handleBeforeInputEvent({
        id: 's-1',
        tab: makeTab(),
        event: { preventDefault } as unknown as Electron.Event,
        input: makeInput(override),
        send: vi.fn(),
        toggleDevtools: vi.fn(),
        annotate: vi.fn(async () => undefined),
        setRecord: vi.fn(async () => undefined),
        reload,
      });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(reload).toHaveBeenCalledWith('s-1', expectedHard);
    }
  });

  it('长按 auto-repeat 只拦截默认行为、不连发重载；keyUp / Alt / IME 合成态放行', () => {
    const preventRepeat = vi.fn();
    const reloadRepeat = vi.fn();
    handleBeforeInputEvent({
      id: 's-1',
      tab: makeTab(),
      event: { preventDefault: preventRepeat } as unknown as Electron.Event,
      input: makeInput({ key: 'F5', isAutoRepeat: true }),
      send: vi.fn(),
      toggleDevtools: vi.fn(),
      annotate: vi.fn(async () => undefined),
      setRecord: vi.fn(async () => undefined),
      reload: reloadRepeat,
    });
    expect(preventRepeat).toHaveBeenCalledTimes(1);
    expect(reloadRepeat).not.toHaveBeenCalled();

    for (const ignored of [
      { type: 'keyUp', key: 'F5' },
      { key: 'F5', alt: true },
      { key: 'F5', isComposing: true },
      { key: 'r' },
    ] satisfies Array<Partial<Electron.Input>>) {
      const preventDefault = vi.fn();
      const reload = vi.fn();
      handleBeforeInputEvent({
        id: 's-1',
        tab: makeTab(),
        event: { preventDefault } as unknown as Electron.Event,
        input: makeInput(ignored),
        send: vi.fn(),
        toggleDevtools: vi.fn(),
        annotate: vi.fn(async () => undefined),
        setRecord: vi.fn(async () => undefined),
        reload,
      });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    }
  });
});

describe('reloadActiveWebContents · 刷新与错误页 pendingUrl 重试', () => {
  it('常规页面区分软/硬刷新：软刷新调 wc.reload，硬刷新先 clearCache 再调 wc.reloadIgnoringCache', async () => {
    const clearCache = vi.fn(async () => undefined);
    const reload = vi.fn();
    const reloadIgnoringCache = vi.fn();
    const loadTabUrl = vi.fn();
    const wc = {
      getURL: () => 'https://example.com/',
      isDestroyed: () => false,
      reload,
      reloadIgnoringCache,
      session: { clearCache },
    } as unknown as Electron.WebContents;
    const tab = makeTab();
    const g = { sessionId: 's-1', epoch: 1, tabs: [tab], activeTabId: tab.id } as unknown as WebGroup;

    reloadActiveWebContents({ g, tab, wc, hard: false, loadTabUrl });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(clearCache).not.toHaveBeenCalled();

    reloadActiveWebContents({ g, tab, wc, hard: true, loadTabUrl });
    expect(clearCache).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(reloadIgnoringCache).toHaveBeenCalledTimes(1);
    expect(loadTabUrl).not.toHaveBeenCalled();
  });

  it('错误页且停在 chrome-error:// 或空 URL 时改用 pendingUrl 重试，且销毁后不误调', async () => {
    const clearCache = vi.fn(async () => undefined);
    const reload = vi.fn();
    const reloadIgnoringCache = vi.fn();
    const loadTabUrl = vi.fn();
    const g = { sessionId: 's-1', epoch: 1, tabs: [], activeTabId: 'tab-1' } as unknown as WebGroup;

    const errTabChrome = makeTab({ status: 'error', pendingUrl: 'https://retry.example/a' });
    const wcChromeErr = {
      getURL: () => 'chrome-error://chromewebdata/',
      isDestroyed: () => false,
      reload,
      reloadIgnoringCache,
      session: { clearCache },
    } as unknown as Electron.WebContents;
    reloadActiveWebContents({ g, tab: errTabChrome, wc: wcChromeErr, hard: false, loadTabUrl });
    expect(loadTabUrl).toHaveBeenCalledWith(g, errTabChrome, 'https://retry.example/a');
    expect(reload).not.toHaveBeenCalled();

    const errTabEmpty = makeTab({ status: 'error', pendingUrl: 'https://retry.example/b' });
    let destroyed = false;
    const wcEmpty = {
      getURL: () => '',
      isDestroyed: () => destroyed,
      reload,
      reloadIgnoringCache,
      session: { clearCache },
    } as unknown as Electron.WebContents;
    reloadActiveWebContents({ g, tab: errTabEmpty, wc: wcEmpty, hard: true, loadTabUrl });
    expect(clearCache).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(loadTabUrl).toHaveBeenCalledWith(g, errTabEmpty, 'https://retry.example/b');

    destroyed = true;
    reloadActiveWebContents({ g, tab: errTabEmpty, wc: wcEmpty, hard: true, loadTabUrl });
    await Promise.resolve();
    await Promise.resolve();
    expect(loadTabUrl).toHaveBeenCalledTimes(2);
    expect(reloadIgnoringCache).not.toHaveBeenCalled();
  });
});
