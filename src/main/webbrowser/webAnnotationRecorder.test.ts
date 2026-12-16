/**
 * @vitest-environment node
 *
 * WebAnnotationRecorder 单测：
 * 1. 本地裁剪计算（computeLocalCropRect）与无 captureBeyondViewport / clip 截图路径（去闪动）；
 * 2. 主进程批注清单 SSOT：collect 累加与真实序号闪标、exit 不丢清单、增删改清、切 tab/导航同步与快捷翻转。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname } from 'node:path';
import { rmSync } from 'node:fs';

const dirsToClean: string[] = [];
const mockCropCalls: Array<{ x: number; y: number; width: number; height: number }> = [];
const mockResizeCalls: Array<{ width: number; height: number; quality?: string }> = [];
let mockSurfaceSize = { width: 800, height: 600 };

function makeMockImg(size: { width: number; height: number }) {
  return {
    isEmpty: () => false,
    getSize: () => size,
    crop: (rect: { x: number; y: number; width: number; height: number }) => {
      mockCropCalls.push(rect);
      return makeMockImg({ width: rect.width, height: rect.height });
    },
    resize: (opts: { width: number; height: number; quality?: string }) => {
      mockResizeCalls.push(opts);
      return makeMockImg({ width: opts.width, height: opts.height });
    },
    toPNG: () => Buffer.from('PNG'),
    toBitmap: () => Buffer.from([10, 20, 30, 255, 220, 180, 40, 255, 40, 80, 160, 255, 250, 250, 250, 255]),
    toDataURL: () => 'data:image/png;base64,CROP',
  };
}

vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => makeMockImg(mockSurfaceSize),
    createFromDataURL: () => makeMockImg({ width: 2, height: 2 }),
    createFromBitmap: () => ({ toDataURL: () => 'data:image/png;base64,DIFF' }),
  },
}));

vi.mock('../fs/fsService', () => ({ saveTempAttachment: vi.fn(() => '/tmp/pasted.png') }));
vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { IPC } = await import('../../shared/ipc');
const { computeLocalCropRect, WebAnnotationRecorder } = await import('./webAnnotationRecorder');

beforeEach(() => {
  mockCropCalls.length = 0;
  mockResizeCalls.length = 0;
  mockSurfaceSize = { width: 800, height: 600 };
});

afterEach(() => {
  for (const d of dirsToClean.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* noop */ }
  }
});

describe('computeLocalCropRect（本地视口截图裁剪几何）', () => {
  it('1x 缩放直接映射并钳位边界', () => {
    expect(computeLocalCropRect({
      box: { x: 100, y: 50, width: 80, height: 40 },
      pad: 16,
      bounds: { width: 800, height: 600 },
      imageSize: { width: 800, height: 600 },
      zoomFactor: 1,
    })).toEqual({
      crop: { x: 84, y: 34, width: 112, height: 72 },
      targetSize: { width: 112, height: 72 },
    });
  });

  it('2x HiDPI + page zoom：按 zoom 转 DIP 再按 surface/bounds 换算像素，targetSize 为 DIP 尺寸', () => {
    const out = computeLocalCropRect({
      box: { x: 80, y: 80, width: 40, height: 20 },
      pad: 0,
      bounds: { width: 500, height: 400 },
      imageSize: { width: 1000, height: 800 },
      zoomFactor: 1.25,
    });
    expect(out).toEqual({
      crop: { x: 200, y: 200, width: 100, height: 50 },
      targetSize: { width: 50, height: 25 },
    });
    // dpr=2 (crop=100, target=100 dip? wait: dip=100 at 2x scale means targetSize.width=100 and crop=200!)
    const hiDpi = computeLocalCropRect({
      box: { x: 50, y: 50, width: 100, height: 40 },
      pad: 0,
      bounds: { width: 400, height: 300 },
      imageSize: { width: 800, height: 600 },
      zoomFactor: 1,
    });
    expect(hiDpi).toEqual({
      crop: { x: 100, y: 100, width: 200, height: 80 },
      targetSize: { width: 100, height: 40 },
    });
  });

  it('部分超出视口钳位、完全超出视口返回 null', () => {
    expect(computeLocalCropRect({
      box: { x: -10, y: -5, width: 30, height: 20 },
      pad: 0,
      bounds: { width: 400, height: 300 },
      imageSize: { width: 400, height: 300 },
    })).toEqual({
      crop: { x: 0, y: 0, width: 20, height: 15 },
      targetSize: { width: 20, height: 15 },
    });
    expect(computeLocalCropRect({
      box: { x: 450, y: 100, width: 40, height: 40 },
      pad: 0,
      bounds: { width: 400, height: 300 },
      imageSize: { width: 400, height: 300 },
    })).toBeNull();
  });
});

function createHarness(opts: { annotateSupported?: boolean; zoom?: number; effectiveViewport?: { width: number; height: number } } = {}) {
  const evalExprs: string[] = [];
  const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const focusMainWindow = vi.fn();
  const pushState = vi.fn();

  const dbg = {
    isAttached: () => true,
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      cdpCalls.push({ method, params });
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('SCREENSHOT').toString('base64') };
      }
      if (method === 'Runtime.evaluate') {
        evalExprs.push(String(params.expression ?? ''));
        if (String(params.expression ?? '').includes('toggleList')) return { result: { value: true } };
        return { result: { value: true } };
      }
      return {};
    }),
  };

  const tab = {
    id: 't1',
    owner: 'user' as const,
    sessionId: 's1',
    dead: false,
    frozen: false,
    keepAlive: true,
    ownership: 'local' as const,
    url: 'http://localhost:5173',
    title: 'App',
    annotating: true,
    recording: false,
    recordPaused: false,
    recordSteps: [],
    recordStartedAt: 0,
    recordPausedAt: 0,
    recordPausedMs: 0,
    recordDrainUntil: 0,
    recordSignals: [],
    recordCropDirs: new Set<string>(),
    agentInputUntil: 0,
    consoleErrors: [],
    netErrors: [],
    consoleLog: [],
    consoleSeq: 0,
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    isoContextId: 42,
    mainFrameId: 'frame-1',
    dbg,
    view: {
      getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      webContents: {
        debugger: dbg,
        isDestroyed: () => false,
        getZoomFactor: () => opts.zoom ?? 1,
      },
    },
  };

  const group = { sessionId: 's1', root: '/tmp', activeTabId: 't1', tabs: [tab], annotations: [] as unknown[] };
  const recorder = new WebAnnotationRecorder({
    groups: new Map([['s1', group as never]]),
    activeTab: () => tab as never,
    annotateSupported: () => opts.annotateSupported ?? true,
    lang: () => 'zh',
    theme: () => 'dark',
    cfg: () => ({ annotateDefaultAction: 'send' }) as never,
    ensureDebugger: async () => dbg as never,
    ensureCapture: async () => undefined,
    ...(opts.effectiveViewport ? { effectiveViewportSize: () => opts.effectiveViewport! } : {}),
    focusMainWindow,
    pushState,
    send: (channel, payload) => {
      sent.push({ channel, payload });
    },
  });

  return { recorder, group, tab, evalExprs, cdpCalls, sent, focusMainWindow, pushState };
}

describe('WebAnnotationRecorder 批注 SSOT 与无闪烁截图', () => {
  it('collect 累加清单、使用纯视口 fromSurface 截图、回显真实序号徽标，且按 Esc(exit) 不丢清单', async () => {
    mockSurfaceSize = { width: 1600, height: 1200 }; // 2x Retina
    const h = createHarness();
    const makeSubmit = (instruction: string) => JSON.stringify({
      type: 'submit',
      action: 'collect',
      instruction,
      includeConsoleErrors: false,
      includeDomInfo: true,
      info: {
        selector: '#btn',
        box: { x: 100, y: 100, width: 80, height: 40 },
        viewport: { width: 800, height: 600, dpr: 2 },
        scroll: { x: 0, y: 0 },
      },
      frameHash: 'h1',
      enableHash: 'h1',
    });

    await h.recorder.onLayerMessage(h.group as never, h.tab as never, makeSubmit('第1条'));
    await h.recorder.onLayerMessage(h.group as never, h.tab as never, makeSubmit('第2条'));

    // 清理临时裁剪目录
    for (const a of h.recorder.annotationsSnapshot('s1')) {
      if (a.attachmentPath) dirsToClean.push(dirname(a.attachmentPath));
    }

    // 截图不得传 captureBeyondViewport / clip，必须保持 fromSurface: true 并走本地裁剪 + 缩放
    const shots = h.cdpCalls.filter((c) => c.method === 'Page.captureScreenshot');
    expect(shots).toHaveLength(2);
    expect(shots[0]!.params).toEqual({ format: 'png', fromSurface: true });
    expect(mockCropCalls[0]).toEqual({ x: 168, y: 168, width: 224, height: 144 });
    expect(mockResizeCalls[0]).toMatchObject({ width: 112, height: 72 });

    // 主进程 SSOT 持有 2 条；flashBadge 分别闪 1 和 2；collect 不再补发 IPC.webAnnotation（防与清空竞态复活）
    expect(h.recorder.annotationsSnapshot('s1')).toHaveLength(2);
    expect(h.evalExprs.some((e) => e.includes('flashBadge(1,'))).toBe(true);
    expect(h.evalExprs.some((e) => e.includes('flashBadge(2,'))).toBe(true);
    expect(h.evalExprs.some((e) => e.includes('restoreOverlay'))).toBe(true);
    expect(h.evalExprs.filter((e) => e.includes('window.__cyberAnnotate.setList'))).toHaveLength(2);
    expect(h.sent.filter((m) => m.channel === IPC.webAnnotationsSync)).toHaveLength(2);
    expect(h.sent.filter((m) => m.channel === IPC.webAnnotation)).toHaveLength(0);

    // 按 Esc 退出批注：tab.annotating = false，但 SSOT 清单丝毫不丢
    await h.recorder.onLayerMessage(h.group as never, h.tab as never, JSON.stringify({ type: 'exit' }));
    expect(h.tab.annotating).toBe(false);
    expect(h.recorder.annotationsSnapshot('s1')).toHaveLength(2);

    // 更新拒绝纯空白；有效更新 / 按 ids 精确清除（保留未指定项）/ 删除 / 全清同步三通道
    const [a1, a2] = h.recorder.annotationsSnapshot('s1');
    h.recorder.annotationUpdate('s1', a1!.id, '   ');
    expect(h.recorder.annotationsSnapshot('s1')[0]!.instruction).toBe('第1条');
    h.recorder.annotationUpdate('s1', a1!.id, ' 改第1条 ');
    expect(h.recorder.annotationsSnapshot('s1')[0]!.instruction).toBe('改第1条');
    h.recorder.annotationClear('s1', [a1!.id]);
    expect(h.recorder.annotationsSnapshot('s1').map((a) => a.id)).toEqual([a2!.id]);
    h.recorder.annotationClear('s1');
    expect(h.recorder.annotationsSnapshot('s1')).toEqual([]);

    // 主题同步通知已挂载 Shadow DOM
    h.recorder.syncThemeToAll('light');
    await new Promise((r) => setTimeout(r, 0));
    expect(h.evalExprs.some((e) => e.includes('setTheme("light")'))).toBe(true);
  });

  it('固定视口预设下使用 effectiveViewportSize 计算裁剪比例，避免按宿主面板大尺寸偏移', async () => {
    // 宿主面板 800x600，但模拟手机视口 390x600 @2x → 截图 surface 为 780x1200
    mockSurfaceSize = { width: 780, height: 1200 };
    const h = createHarness({ effectiveViewport: { width: 390, height: 600 } });
    await h.recorder.onLayerMessage(h.group as never, h.tab as never, JSON.stringify({
      type: 'submit',
      action: 'send',
      instruction: '手机按钮',
      includeConsoleErrors: false,
      includeDomInfo: true,
      info: {
        selector: '#m-btn',
        box: { x: 100, y: 100, width: 50, height: 20 },
        region: true,
        viewport: { width: 390, height: 600, dpr: 2 },
        scroll: { x: 0, y: 0 },
      },
      frameHash: 'h1',
      enableHash: 'h1',
    }));
    const sendEvt = h.sent.find((m) => m.channel === IPC.webAnnotation)?.payload as { annotation?: { attachmentPath?: string } } | undefined;
    if (sendEvt?.annotation?.attachmentPath) dirsToClean.push(dirname(sendEvt.annotation.attachmentPath));
    // 780 / 390 = 2x，故 x=100*2=200, w=50*2=100（若错按宿主 800 计算会偏移成 98/49）
    expect(mockCropCalls[0]).toEqual({ x: 200, y: 200, width: 100, height: 40 });
  });

  it('annotateListToggle：注入支持时切换页内列表；不支持时聚焦主窗并发 annotate-list 快捷信号', async () => {
    const supported = createHarness({ annotateSupported: true });
    await supported.recorder.annotateListToggle('s1');
    expect(supported.evalExprs.some((e) => e.includes('toggleList()'))).toBe(true);
    expect(supported.focusMainWindow).not.toHaveBeenCalled();

    const fallback = createHarness({ annotateSupported: false });
    await fallback.recorder.annotateListToggle('s1');
    expect(fallback.focusMainWindow).toHaveBeenCalledTimes(1);
    expect(fallback.sent).toContainEqual({
      channel: IPC.webShortcut,
      payload: { sessionId: 's1', key: 'annotate-list' },
    });
  });

  it('onLayerMessage submit：工程环境保留并安全截断 html，外部站点一律剥离 html', async () => {
    const localH = createHarness();
    const oversized = 'x'.repeat(99999) + '\uD83D\uDE00tail';
    await localH.recorder.onLayerMessage(localH.group as never, localH.tab as never, JSON.stringify({
      type: 'submit',
      action: 'send',
      instruction: '带 HTML',
      includeDomInfo: true,
      html: oversized,
      info: { selector: '#card', box: { x: 0, y: 0, width: 20, height: 20 } },
    }));
    const localEvt = localH.sent.find((m) => m.channel === IPC.webAnnotation)?.payload as {
      annotation?: { html?: string; htmlTruncated?: boolean; attachmentPath?: string };
    } | undefined;
    if (localEvt?.annotation?.attachmentPath) dirsToClean.push(dirname(localEvt.annotation.attachmentPath));
    expect(localEvt?.annotation?.htmlTruncated).toBe(true);
    expect(localEvt?.annotation?.html?.length).toBe(99999);

    const extH = createHarness();
    (extH.tab as { ownership: string }).ownership = 'external';
    await extH.recorder.onLayerMessage(extH.group as never, extH.tab as never, JSON.stringify({
      type: 'submit',
      action: 'send',
      instruction: '外站框选',
      includeDomInfo: true,
      html: '<div id="secret">token</div>',
      info: { selector: '#secret', box: { x: 0, y: 0, width: 20, height: 20 } },
    }));
    const extEvt = extH.sent.find((m) => m.channel === IPC.webAnnotation)?.payload as {
      annotation?: { html?: string; attachmentPath?: string };
    } | undefined;
    if (extEvt?.annotation?.attachmentPath) dirsToClean.push(dirname(extEvt.annotation.attachmentPath));
    expect(extEvt?.annotation?.html).toBeUndefined();
  });
});

describe('WebAnnotationRecorder S3 停录即裁与 tab 绑定', () => {
  it('用户主动停录（record-stop）在 pushState 缩窄网页前先固化裁图并递增值守 stopSeq/stopReason', async () => {
    mockSurfaceSize = { width: 800, height: 600 };
    let vpWidth = 800;
    const h = createHarness();
    h.tab.annotating = false;
    (h.group as { epoch?: number; tabs?: unknown[] }).epoch = 3;
    (h.group as { epoch?: number; tabs?: unknown[] }).tabs = [h.tab];

    let cropPathAtPushState: string | undefined;
    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', h.group as never]]),
      activeTab: () => h.tab as never,
      annotateSupported: () => true,
      lang: () => 'zh',
      theme: () => 'dark',
      cfg: () => ({ annotateDefaultAction: 'send' }) as never,
      ensureDebugger: async () => h.tab.dbg as never,
      ensureCapture: async () => undefined,
      effectiveViewportSize: () => ({ width: vpWidth, height: 600 }),
      focusMainWindow: h.focusMainWindow,
      pushState: () => {
        if (!h.tab.recording && (h.tab.recordSteps as unknown[]).length > 0) {
          cropPathAtPushState = (h.tab.recordSteps as Array<{ attachmentPath?: string }>)[0]?.attachmentPath;
          // 模拟复核栏展开后网页被缩窄
          vpWidth = 400;
        }
        h.pushState(h.group);
      },
      send: (channel, payload) => h.sent.push({ channel, payload }),
    });

    await recorder.setRecord('s1', true);
    await recorder.onRecordStep(h.group as never, h.tab as never, {
      action: 'click',
      selector: '#save-btn',
      url: 'http://localhost:5173/edit',
      box: { x: 100, y: 120, width: 80, height: 32 },
    });
    expect(mockCropCalls).toHaveLength(1); // 仅缩略图

    await recorder.applyRecordState(h.group as never, h.tab as never, { recording: false }, 'user');

    // pushState（收窄 WCV）之前全分辨率裁图已经落盘绑定到 step
    expect(cropPathAtPushState).toBeTruthy();
    if (cropPathAtPushState) dirsToClean.push(dirname(cropPathAtPushState));
    expect(mockCropCalls).toHaveLength(2);
    expect(recorder.recordingState(h.tab as never)).toEqual({
      active: false,
      paused: false,
      stepCount: 1,
      stopSeq: 1,
      stopReason: 'user',
      stoppedTabId: 't1',
    });
  });

  it('非用户停录（如切换批注 annotate(true)）记 stopReason="other" 且不预先全量裁图；宽度偏移时拒绝重裁旧坐标', async () => {
    mockSurfaceSize = { width: 800, height: 600 };
    let vpWidth = 800;
    const h = createHarness();
    h.tab.annotating = false;
    (h.group as { tabs?: unknown[] }).tabs = [h.tab];

    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', h.group as never]]),
      activeTab: () => h.tab as never,
      annotateSupported: () => true,
      lang: () => 'zh',
      theme: () => 'dark',
      cfg: () => ({ annotateDefaultAction: 'send' }) as never,
      ensureDebugger: async () => h.tab.dbg as never,
      ensureCapture: async () => undefined,
      effectiveViewportSize: () => ({ width: vpWidth, height: 600 }),
      focusMainWindow: h.focusMainWindow,
      pushState: h.pushState,
      send: (channel, payload) => h.sent.push({ channel, payload }),
    });

    await recorder.setRecord('s1', true);
    await recorder.onRecordStep(h.group as never, h.tab as never, {
      action: 'click',
      selector: '#btn',
      box: { x: 20, y: 20, width: 40, height: 20 },
    });
    const cropsBeforeAnnotate = mockCropCalls.length;
    await recorder.annotate('s1', true);

    expect(mockCropCalls.length).toBe(cropsBeforeAnnotate); // stopReason='other' 不预先重裁
    expect(recorder.recordingState(h.tab as never).stopReason).toBe('other');

    // 假设复核栏收窄网页宽度，recordAttach 拒绝按旧坐标重裁，改为回退 thumbDataUrl 落盘
    vpWidth = 420;
    const stepId = (h.tab.recordSteps as Array<{ id: string }>)[0]!.id;
    const res = await recorder.recordAttach('s1', [stepId]);
    if (res.steps[0]?.attachmentPath) dirsToClean.push(dirname(res.steps[0].attachmentPath));
    expect(mockCropCalls.length).toBe(cropsBeforeAnnotate);
    expect(res.steps[0]?.attachmentPath).toBeTruthy();
  });

  it('recordSnapshot / recordClear 支持指定非活动 tabId；recordReviewOpen 弹出态路由至 popup', async () => {
    const h = createHarness();
    const tab2 = {
      ...h.tab,
      id: 't2',
      recordSteps: [{ id: 's-tab2', createdAt: 2, action: 'click', selector: '#t2', ownership: 'local' }],
      recordCropDirs: new Set<string>(),
    };
    const popupShortcutMock = vi.fn();
    (h.group as { tabs?: unknown[]; popped?: boolean; popup?: unknown }).tabs = [h.tab, tab2];
    (h.group as { popped?: boolean }).popped = true;
    (h.group as { popup?: unknown }).popup = { isDestroyed: () => false, webContents: {} };

    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', h.group as never]]),
      activeTab: () => h.tab as never,
      annotateSupported: () => true,
      lang: () => 'zh',
      theme: () => 'dark',
      cfg: () => ({ annotateDefaultAction: 'send' }) as never,
      ensureDebugger: async () => h.tab.dbg as never,
      ensureCapture: async () => undefined,
      focusMainWindow: h.focusMainWindow,
      pushState: h.pushState,
      send: (channel, payload) => h.sent.push({ channel, payload }),
      sendPopupShortcut: popupShortcutMock as never,
    });

    const snap2 = recorder.recordSnapshot('s1', 't2');
    expect(snap2.tabId).toBe('t2');
    expect(snap2.steps.map((s) => s.id)).toEqual(['s-tab2']);

    await recorder.recordClear('s1', false, 't2');
    expect(tab2.recordSteps).toEqual([]);

    recorder.recordReviewOpen('s1');
    expect(popupShortcutMock).toHaveBeenCalledWith(expect.anything(), { sessionId: 's1', key: 'record-review' });
    expect(h.sent).toEqual([]);
  });

  it('多 tab 切换后新 tab 起录保留原 tab 合法视口，显式不存在 tabId 拒绝回退 activeTab，且停录单飞+清零防步骤复活', async () => {
    const h = createHarness();
    const tab2 = {
      ...h.tab,
      id: 't2',
      recording: false,
      recordPaused: false,
      recordSteps: [] as Array<{ id: string }>,
      recordSignals: [] as unknown[],
      recordCropDirs: new Set<string>(),
      layerContexts: new Map<string, number>(),
      mainFrameId: null,
      isoContextId: null,
      recordStartedAt: 0,
      recordPausedAt: 0,
      recordPausedMs: 0,
      recordDrainUntil: 0,
      view: { getBounds: () => ({ x: 0, y: 0, width: 900, height: 600 }) },
    };
    let activeTab = h.tab as unknown as typeof tab2;
    (h.group as { tabs?: unknown[] }).tabs = [h.tab, tab2];

    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', h.group as never]]),
      activeTab: () => activeTab as never,
      annotateSupported: () => true,
      lang: () => 'zh',
      theme: () => 'dark',
      cfg: () => ({ annotateDefaultAction: 'send' }) as never,
      ensureDebugger: async () => h.tab.dbg as never,
      ensureCapture: async () => undefined,
      // 模拟切走后旧 tab unmounted，effectiveViewportSize 返回 null 且 getBounds()=0×0
      effectiveViewportSize: (_g, t) => ((t as unknown) === activeTab ? { width: 900, height: 600 } : null),
      focusMainWindow: h.focusMainWindow,
      pushState: h.pushState,
      send: (channel, payload) => h.sent.push({ channel, payload }),
    });

    await recorder.setRecord('s1', true);
    expect((h.tab as { recordViewport?: { width: number } }).recordViewport?.width).toBe(900);

    // 切到 t2 并把 h.tab 模拟卸载 bounds=0x0；t2 起录停止 h.tab 时绝不能把 h.tab.recordViewport 覆写为 0x0
    (h.tab as { view: { getBounds: () => { width: number; height: number } } }).view = {
      getBounds: () => ({ width: 0, height: 0 }),
    };
    activeTab = tab2;
    await recorder.setRecord('s1', true);
    expect((h.tab as { recordViewport?: { width: number } }).recordViewport?.width).toBe(900);

    // 显式传已关闭/不存在 tabId 不得误删 activeTab(t2) 步骤
    await recorder.onRecordStep(h.group as never, tab2 as never, { action: 'click', selector: '#keep' });
    await recorder.recordClear('s1', false, 'closed-tab-id');
    expect(tab2.recordSteps).toHaveLength(1);

    // 并发双停录：单飞串行，stopSeq 只递增一次且保留首次 'user' 原因
    await Promise.all([
      recorder.setRecord('s1', false, undefined, 'user'),
      recorder.setRecord('s1', false, undefined, 'other'),
    ]);
    expect(recorder.recordingState(tab2 as never).stopSeq).toBe(1);
    expect(recorder.recordingState(tab2 as never).stopReason).toBe('user');

    // recordClear 后必须清零 drainUntil，迟到 step 不得复活
    await recorder.recordClear('s1', false, 't2');
    await recorder.onRecordStep(h.group as never, tab2 as never, { action: 'click', selector: '#ghost' });
    expect(tab2.recordSteps).toHaveLength(0);
  });

  it('setRecord(true) 与停录/recordAttach 同一 tab 串行，停录排空裁图期间重启录制不踩踏上一轮状态', async () => {
    mockSurfaceSize = { width: 800, height: 600 };
    const h = createHarness();
    let releaseEval!: (ok: boolean) => void;
    let pausedStopOnce = false;
    const origSendCommand = h.tab.dbg.sendCommand;
    h.tab.dbg.sendCommand = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('setRecord(false') && !pausedStopOnce) {
        pausedStopOnce = true;
        const ok = await new Promise<boolean>((resolve) => {
          releaseEval = resolve;
        });
        return { result: { value: ok } };
      }
      return origSendCommand(method, params);
    });

    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', h.group as never]]),
      activeTab: () => h.tab as never,
      annotateSupported: () => true,
      lang: () => 'zh',
      theme: () => 'dark',
      cfg: () => ({ annotateDefaultAction: 'send' }) as never,
      ensureDebugger: async () => h.tab.dbg as never,
      ensureCapture: async () => undefined,
      effectiveViewportSize: () => ({ width: 800, height: 600 }),
      focusMainWindow: h.focusMainWindow,
      pushState: h.pushState,
      send: (channel, payload) => h.sent.push({ channel, payload }),
    });

    await recorder.setRecord('s1', true);
    await recorder.onRecordStep(h.group as never, h.tab as never, { action: 'click', selector: '#first' });

    // 开始停录（卡在 eval setRecord(false) 等待窗口）
    const stopP = recorder.setRecord('s1', false, undefined, 'user');
    // 等待 eval 挂起后再立即发起下一轮 setRecord(true)
    await new Promise((r) => setTimeout(r, 10));
    const restartP = recorder.setRecord('s1', true);
    await new Promise((r) => setTimeout(r, 10));

    // 在停录结束前，下一轮不得绕过锁把 tab.recording 与 recordSteps 提前清空
    expect(h.tab.recordSteps).toHaveLength(1);
    releaseEval(true);
    await stopP;
    await restartP;

    // 停录完整完成过一次后，重启生效：新一轮步骤从 0 起步
    expect(recorder.recordingState(h.tab as never).active).toBe(true);
    expect(recorder.recordingState(h.tab as never).stopSeq).toBe(1);
    expect(h.tab.recordSteps).toHaveLength(0);
  });

  it('带 epoch 调用在代次推进后对旧代次 fail-closed（stale-epoch）', async () => {
    const h = createHarness();
    (h.group as unknown as { epoch: number }).epoch = 2;
    (h.tab as unknown as { recordSteps: unknown[] }).recordSteps = [
      { id: 's-ep2', createdAt: 2, action: 'click', selector: '#ok', ownership: 'local' },
    ];

    const recorder = new WebAnnotationRecorder({
      groups: new Map([['s1', h.group as never]]),
      activeTab: () => h.tab as never,
      annotateSupported: () => true,
      lang: () => 'zh',
      theme: () => 'dark',
      cfg: () => ({ annotateDefaultAction: 'send' }) as never,
      ensureDebugger: async () => h.tab.dbg as never,
      ensureCapture: async () => undefined,
      focusMainWindow: h.focusMainWindow,
      pushState: h.pushState,
      send: (channel, payload) => h.sent.push({ channel, payload }),
    });

    const staleSnap = recorder.recordSnapshot('s1', 't1', 1);
    expect(staleSnap.epoch).toBe(2);
    expect(staleSnap.steps).toEqual([]);
    await expect(recorder.recordClear('s1', false, 't1', 1)).rejects.toThrow('stale-epoch');
    await expect(recorder.recordAttach('s1', ['s-ep2'], false, 't1', 1)).resolves.toEqual({ steps: [] });
    expect(h.tab.recordSteps).toHaveLength(1);

    recorder.recordRemoveStep('s1', 's-ep2', 't1', 1);
    expect(h.tab.recordSteps).toHaveLength(1);

    const freshSnap = recorder.recordSnapshot('s1', 't1', 2);
    expect(freshSnap.steps.map((s) => s.id)).toEqual(['s-ep2']);
    await expect(recorder.recordClear('s1', false, 't1', 2)).resolves.toBeUndefined();
    expect(h.tab.recordSteps).toHaveLength(0);
  });
});
