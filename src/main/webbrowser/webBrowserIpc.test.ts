// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from 'vitest';

const registeredHandlers = new Map<string, (e: unknown, arg?: unknown) => unknown>();
const onListeners = new Map<string, (e: unknown, arg?: unknown) => void>();

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn((wc: unknown) => ({ id: 99, wc })) },
  ipcMain: {
    handle: vi.fn((ch: string, fn: (e: unknown, arg?: unknown) => unknown) => {
      registeredHandlers.set(ch, fn);
    }),
    on: vi.fn((ch: string, fn: (e: unknown, arg?: unknown) => void) => {
      onListeners.set(ch, fn);
    }),
  },
}));

import { IPC } from '../../shared/ipc';
import { registerWebBrowserIpc } from './webBrowserIpc';

function fakeWc(id: number) {
  return { id, isDestroyed: () => false } as unknown as Electron.WebContents;
}

describe('registerWebBrowserIpc · 发送方归属鉴权与拒绝返回契约', () => {
  const mainWc = fakeWc(1);
  const popupS1Wc = fakeWc(10);
  const foreignWc = fakeWc(999);

  let service: Record<string, unknown>;
  let relay: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    registeredHandlers.clear();
    onListeners.clear();
    relay = {
      dispatchAction: vi.fn(async () => ({ requestId: 'r1', outcome: 'sent' })),
      cancelAction: vi.fn(),
      setMainBridgeReady: vi.fn(),
      ackMainAction: vi.fn(),
      resolveMainAction: vi.fn(),
      relaySendGate: vi.fn(async () => true),
      answerSendGate: vi.fn(),
    };
    service = {
      authContext: () => ({
        getMainWin: () => ({ isDestroyed: () => false, webContents: mainWc }),
        getGroup: (id: string) =>
          id === 's1'
            ? {
                sessionId: 's1',
                popped: true,
                popup: { isDestroyed: () => false, webContents: popupS1Wc },
              }
            : undefined,
        listGroups: () => [
          {
            sessionId: 's1',
            popped: true,
            popup: { isDestroyed: () => false, webContents: popupS1Wc },
          },
        ],
      }),
      relay,
      open: vi.fn(() => ({ ok: true })),
      navigate: vi.fn(() => ({ ok: true })),
      tabNew: vi.fn(() => ({ ok: true })),
      getState: vi.fn(() => ({ sessionId: 's1', status: 'ready', viewportPreset: 'adaptive' })),
      bookmarkSnapshot: vi.fn(() => ({ entries: [], folders: [], showBar: true, lastFolderId: 'bar' })),
      bookmarkCreate: vi.fn(() => ({ ok: true, snapshot: { entries: [], folders: [], showBar: true, lastFolderId: 'bar' } })),
      urlPool: vi.fn(() => [{ url: 'https://a.test', sessionId: 's1', lastSeen: 1 }]),
      chromeHistory: vi.fn(() => [{ url: 'https://hist.test', title: 'Hist', lastVisitTime: 1 }]),
      importChrome: vi.fn(async () => ({ ok: true, profileName: 'Default', historyImported: 1, bookmarksImported: 0, errors: [] })),
      localStorageEntries: vi.fn(async () => ({ entries: [['k', 'v']] })),
      setPopupLayoutInsets: vi.fn(),
      downloadOpenFolder: vi.fn(() => true),
      setBounds: vi.fn(),
      freezeFrame: vi.fn(async () => 'data:image/jpeg;base64,ZmFrZQ=='),
      touch: vi.fn(),
      syncTheme: vi.fn(),
      sessionIdForWebContents: vi.fn((wc: unknown) => (wc === popupS1Wc ? 's1' : undefined)),
      passwords: {
        pendingSessionId: vi.fn((rid?: string) => (rid === 'pw-1' ? 's1' : undefined)),
        answer: vi.fn(),
        capture: vi.fn(),
        fill: vi.fn(),
        snapshot: vi.fn(),
        remove: vi.fn(),
        clearAll: vi.fn(),
        blacklistRemove: vi.fn(),
      },
      permissionPendingSessionId: vi.fn((rid?: string) => (rid === 'perm-1' ? 's1' : undefined)),
      answerPermission: vi.fn(),
    };
    registerWebBrowserIpc(service as never, () => '/repo');
  });

  it('assertAnyHost 放行主窗与存活 popup 操控书签/下载目录，拒绝未知渲染进程', async () => {
    const bmSnap = registeredHandlers.get(IPC.webBookmarkSnapshot)!;
    const bmCreate = registeredHandlers.get(IPC.webBookmarkCreate)!;
    const openFolder = registeredHandlers.get(IPC.webDownloadOpenFolder)!;

    expect(await bmSnap({ sender: mainWc })).toHaveProperty('showBar', true);
    expect(await bmCreate({ sender: popupS1Wc }, { url: 'https://b.test' })).toHaveProperty('ok', true);
    expect(await openFolder({ sender: popupS1Wc })).toBe(true);

    expect(await bmCreate({ sender: foreignWc }, { url: 'https://evil.test' })).toEqual({
      ok: false,
      snapshot: { entries: [], folders: [], showBar: true, lastFolderId: 'bar' },
    });
    expect(await openFolder({ sender: foreignWc })).toBe(false);
    expect((service.bookmarkCreate as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((service.downloadOpenFolder as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it('urlPool / chromeHistory / webMainBridgeReady / webMainActionAck 仅限主窗调用', async () => {
    const urlPool = registeredHandlers.get(IPC.webUrlPool)!;
    const chromeHist = registeredHandlers.get(IPC.webChromeHistory)!;
    const bridgeReady = registeredHandlers.get(IPC.webMainBridgeReady)!;
    const actionAck = registeredHandlers.get(IPC.webMainActionAck)!;

    expect(await urlPool({ sender: popupS1Wc }, { root: '/repo' })).toEqual([]);
    expect(await chromeHist({ sender: popupS1Wc })).toEqual([]);
    expect(await urlPool({ sender: mainWc }, { root: '/repo' })).toHaveLength(1);
    expect(await chromeHist({ sender: mainWc })).toHaveLength(1);

    await bridgeReady({ sender: popupS1Wc });
    await actionAck({ sender: popupS1Wc }, { requestId: 'r1', sessionId: 's1' });
    expect(relay.setMainBridgeReady).not.toHaveBeenCalled();
    expect(relay.ackMainAction).not.toHaveBeenCalled();

    await bridgeReady({ sender: mainWc });
    await actionAck({ sender: mainWc }, { requestId: 'r1', sessionId: 's1' });
    expect(relay.setMainBridgeReady).toHaveBeenCalledWith(true);
    expect(relay.ackMainAction).toHaveBeenCalledWith('r1', 's1');
  });

  it('越权调用 webOpen/webNavigate/webTabNew/webGetState/webChromeImport/webLocalStorage 返回符合 Shared 类型的拒绝值且 null-safe 处理 gateAnswer', async () => {
    const open = registeredHandlers.get(IPC.webOpen)!;
    const nav = registeredHandlers.get(IPC.webNavigate)!;
    const tabNew = registeredHandlers.get(IPC.webTabNew)!;
    const getState = registeredHandlers.get(IPC.webGetState)!;
    const chromeImport = registeredHandlers.get(IPC.webChromeImport)!;
    const localStorage = registeredHandlers.get(IPC.webLocalStorage)!;
    const gateAns = registeredHandlers.get(IPC.webSendGatePopupAnswer)!;

    expect(await open({ sender: foreignWc }, { sessionId: 's1', url: 'https://x.test' })).toEqual({
      ok: false,
      reason: 'invalid-url',
    });
    expect(await nav({ sender: foreignWc }, { sessionId: 's1', url: 'https://x.test' })).toEqual({
      ok: false,
      sessionId: 's1',
      reason: 'missing',
    });
    expect(await tabNew({ sender: foreignWc }, { sessionId: 's1' })).toEqual({
      ok: false,
      reason: 'tab-limit',
      limit: 0,
    });
    expect(await getState({ sender: foreignWc }, { sessionId: 's1' })).toMatchObject({
      status: 'off',
      viewportPreset: 'adaptive',
    });
    expect(await chromeImport({ sender: popupS1Wc }, { profileId: 'p', kinds: ['history'] })).toEqual({
      ok: false,
      profileName: '',
      historyImported: 0,
      bookmarksImported: 0,
      errors: ['unauthorized'],
    });
    expect(await localStorage({ sender: foreignWc }, { sessionId: 's1' })).toBeNull();

    await gateAns({ sender: popupS1Wc }, undefined);
    await gateAns({ sender: popupS1Wc }, { gateId: '' });
    expect(relay.answerSendGate).not.toHaveBeenCalled();
  });

  it('校验 webPopupAction / Cancel / LayoutInsets / MainActionResult / SendGateRelay / PasswordAnswer / PermissionAnswer 鉴权路由', async () => {
    const popupAction = registeredHandlers.get(IPC.webPopupAction)!;
    const popupCancel = registeredHandlers.get(IPC.webPopupActionCancel)!;
    const popupInsets = registeredHandlers.get(IPC.webPopupLayoutInsets)!;
    const mainResult = registeredHandlers.get(IPC.webMainActionResult)!;
    const gateRelay = registeredHandlers.get(IPC.webSendGateRelay)!;
    const pwAnswer = registeredHandlers.get(IPC.webPasswordSaveAnswer)!;
    const permAnswer = registeredHandlers.get(IPC.webPermissionAnswer)!;

    // 主窗无权伪造 popup 专用通道
    await expect(popupAction({ sender: mainWc }, { requestId: 'a1', sessionId: 's1', action: 'deliverRecording' })).resolves.toEqual({
      requestId: 'a1',
      outcome: 'failed',
    });
    await popupCancel({ sender: mainWc }, { sessionId: 's1', requestId: 'a1' });
    await popupInsets({ sender: mainWc }, { sessionId: 's1', insets: { rightCss: 360, bottomCss: 0 } });
    expect(relay.dispatchAction).not.toHaveBeenCalled();
    expect(relay.cancelAction).not.toHaveBeenCalled();
    expect(service.setPopupLayoutInsets).not.toHaveBeenCalled();

    // 存活 popup S1 合法调 popup 通道
    await expect(popupAction({ sender: popupS1Wc }, { requestId: 'a1', sessionId: 's1', action: 'deliverRecording' })).resolves.toEqual({
      requestId: 'r1',
      outcome: 'sent',
    });
    await popupCancel({ sender: popupS1Wc }, { sessionId: 's1', requestId: 'a1' });
    await popupInsets({ sender: popupS1Wc }, { sessionId: 's1', insets: { rightCss: 360, bottomCss: 0 } });
    expect(relay.dispatchAction).toHaveBeenCalledTimes(1);
    expect(relay.cancelAction).toHaveBeenCalledWith('s1', 'a1');
    expect(service.setPopupLayoutInsets).toHaveBeenCalledWith('s1', { rightCss: 360, bottomCss: 0 });

    // 仅主窗可调用 mainActionResult / webSendGateRelay
    await mainResult({ sender: popupS1Wc }, { requestId: 'r1', sessionId: 's1', outcome: 'sent' });
    expect(await gateRelay({ sender: popupS1Wc }, { sessionId: 's1', req: { kind: 'errorReport', n: 1, n2: 0, url: 'https://x.test', ownership: 'external', hits: [] } })).toBe(false);
    expect(relay.resolveMainAction).not.toHaveBeenCalled();
    expect(relay.relaySendGate).not.toHaveBeenCalled();

    await mainResult({ sender: mainWc }, { requestId: 'r1', sessionId: 's1', outcome: 'sent' });
    await expect(gateRelay({ sender: mainWc }, { sessionId: 's1', req: { kind: 'errorReport', n: 1, n2: 0, url: 'https://x.test', ownership: 'external', hits: [] } })).resolves.toBe(true);
    expect(relay.resolveMainAction).toHaveBeenCalledTimes(1);
    expect(relay.relaySendGate).toHaveBeenCalledTimes(1);

    // 密码与权限答复拒绝未知 sender，放行所属 popup/main
    await expect(pwAnswer({ sender: foreignWc }, { requestId: 'pw-1', decision: 'save' })).resolves.toEqual({
      ok: false,
      error: 'unauthorized',
    });
    await permAnswer({ sender: foreignWc }, { requestId: 'perm-1', decision: 'allow' });
    expect((service.passwords as { answer: ReturnType<typeof vi.fn> }).answer).not.toHaveBeenCalled();
    expect(service.answerPermission).not.toHaveBeenCalled();

    await pwAnswer({ sender: popupS1Wc }, { requestId: 'pw-1', decision: 'save' });
    await permAnswer({ sender: popupS1Wc }, { requestId: 'perm-1', decision: 'allow' });
    expect((service.passwords as { answer: ReturnType<typeof vi.fn> }).answer).toHaveBeenCalledWith('pw-1', 'save');
    expect(service.answerPermission).toHaveBeenCalledWith('perm-1', 'allow');

    // webRecordClear 越权显式 reject，webRecapture 越权返回符合契约的 { ok: false, reason: 'no-view' }
    const recordClear = registeredHandlers.get(IPC.webRecordClear)!;
    const recapture = registeredHandlers.get(IPC.webRecapture)!;
    await expect(recordClear({ sender: foreignWc }, { sessionId: 's1', keepCrops: true })).rejects.toThrow('unauthorized');
    await expect(recapture({ sender: foreignWc }, { sessionId: 's1', box: { x: 0, y: 0, width: 10, height: 10 } })).resolves.toEqual({
      ok: false,
      reason: 'no-view',
    });
  });

  it('webPasswordCapture 拒绝无归属会话视图的孤立投递，且 null-safe 处理 webSetBounds / webSendGateRelay / webThemeSync', async () => {
    const capture = onListeners.get(IPC.webPasswordCapture)!;
    const setBounds = registeredHandlers.get(IPC.webSetBounds)!;
    const gateRelay = registeredHandlers.get(IPC.webSendGateRelay)!;
    const themeSync = registeredHandlers.get(IPC.webThemeSync)!;

    // sender 不属于任何 WebGroup（sessionIdForWebContents 返回 undefined）时不得落入 capture
    capture(
      { sender: foreignWc, senderFrame: { url: 'https://login.example/form' } },
      { origin: 'https://login.example', username: 'alice', password: 'pw' },
    );
    expect((service.passwords as { capture: ReturnType<typeof vi.fn> }).capture).not.toHaveBeenCalled();

    // 归属会话 s1 且 origin 匹配才转发并显式传入 sid
    capture(
      { sender: popupS1Wc, senderFrame: { url: 'https://login.example/form' } },
      { origin: 'https://login.example', username: 'alice', password: 'pw' },
    );
    expect((service.passwords as { capture: ReturnType<typeof vi.fn> }).capture).toHaveBeenCalledWith(
      { origin: 'https://login.example', username: 'alice', password: 'pw' },
      's1',
    );

    // undefined / 缺参时 null-safe 不抛错
    await expect(setBounds({ sender: mainWc }, undefined)).resolves.toBeUndefined();
    await expect(gateRelay({ sender: mainWc }, undefined)).resolves.toBe(false);
    await expect(themeSync({ sender: mainWc }, undefined)).resolves.toBeUndefined();

    // webFreezeFrame 只允许主窗调用且 null-safe
    const freezeFrame = registeredHandlers.get(IPC.webFreezeFrame)!;
    await expect(freezeFrame({ sender: foreignWc }, { sessionId: 's1' })).resolves.toBeNull();
    await expect(freezeFrame({ sender: popupS1Wc }, { sessionId: 's1' })).resolves.toBeNull();
    await expect(freezeFrame({ sender: mainWc }, undefined)).resolves.toBeNull();
    await expect(freezeFrame({ sender: mainWc }, { sessionId: 's1' })).resolves.toBe('data:image/jpeg;base64,ZmFrZQ==');
    expect(service.freezeFrame).toHaveBeenCalledWith('s1');
  });
});
