// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  WebPasswordSaveAsk,
  WebPopupActionRequest,
  WebPopupActionResponse,
  WebRecordingStep,
  WebViewState,
} from '@shared/webBrowser';

import { isAnnotationSelection } from '../selections';

import { useChatStore } from './chatStore';
import { useToastStore } from './toastStore';
import { attachWebMainActionBridge } from './webActionMainHandler';
import { useWebPasswordStore } from './webPasswordStore';
import { gateWebSend, registerRemoteWebSendGatePresenter, useWebSendGateStore } from './webSendGateStore';

const step = (id: string): WebRecordingStep => ({
  id,
  createdAt: Date.now(),
  action: 'click',
  selector: `#${id}`,
  url: 'https://example.com/flow',
  title: 'Flow',
  ownership: 'local',
});

describe('deliverWebRecording · 复核弹层载荷', () => {
  beforeEach(() => {
    // 最小 IPC 面：录制补图（本用例步骤无 box，不会被调用）与裁图脱离登记。
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      // attach 回包 = { steps, evidence }：证据随消息输出，不能当成裸数组吞。
      webRecordAttach: vi.fn(async () => ({
        steps: [step('a'), step('b')],
        evidence: { from: 0, to: 1000, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
      })),
      webRecordClear: vi.fn(async () => undefined),
    };
    useChatStore.setState({
      sessions: [],
      selections: {},
      composerAppends: {},
      composerDrafts: {},
      webRecordings: { s1: [step('a'), step('b')] },
    });
  });

  it('tochat：备注/粘贴图走追加通道，且粘贴图绝不进 attachmentPaths（防重复上送）', async () => {
    await useChatStore
      .getState()
      .deliverWebRecording('s1', 'tochat', { note: '  照这个流程改  ', attachments: ['C:/tmp/paste.png'] });

    const st = useChatStore.getState();
    // 备注与粘贴图 → Composer 追加载荷（非破坏性回填）。
    expect(st.composerAppends.s1?.text).toBe('照这个流程改');
    expect(st.composerAppends.s1?.images).toEqual(['C:/tmp/paste.png']);
    // 录制本体 → 输入框胶囊（选区引用），清单镜像同帧清空。
    const ann = st.selections.s1?.[0];
    expect(ann && isAnnotationSelection(ann)).toBe(true);
    if (ann && isAnnotationSelection(ann)) {
      expect(ann.recording).toHaveLength(2);
      // 证据必须随选区落舱：tochat 要等用户真正发送才序列化，不存就永远缺
      expect(ann.evidence).toMatchObject({ requests: 0 });
      // 粘贴图只走附件行通道：写进 attachmentPaths 会被 Composer 再合并一次 → 重复附件。
      expect(ann.attachmentPaths ?? []).toEqual([]);
    }
    expect(st.webRecordings.s1).toEqual([]);
  });

  it('附带网络明细：显式勾选才把 includeNetwork 传给主进程', async () => {
    await useChatStore.getState().deliverWebRecording('s1', 'send', { includeNetwork: true });
    const attach = (window as unknown as { cyberslots: { webRecordAttach: ReturnType<typeof vi.fn> } }).cyberslots.webRecordAttach;
    expect(attach).toHaveBeenCalledWith('s1', expect.any(Array), true);
  });

  it('丢弃：清空镜像并调用主进程清空（未交付裁图一并回收）', async () => {
    await useChatStore.getState().discardWebRecording('s1');
    const st = useChatStore.getState();
    expect(st.webRecordings.s1).toEqual([]);
    expect(
      (window as unknown as { cyberslots: { webRecordClear: ReturnType<typeof vi.fn> } }).cyberslots.webRecordClear,
    ).toHaveBeenCalled();
  });

  it('并发双击带 tabId 交付时锁先于 webRecordSnapshot 生效，后台 tab 删除/丢弃不误伤当前页镜像', async () => {
    let resolveSnap!: (v: unknown) => void;
    const snapFn = vi.fn(
      () =>
        new Promise((r) => {
          resolveSnap = r;
        }),
    );
    const removeFn = vi.fn(async () => undefined);
    const clearFn = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      webRecordSnapshot: snapFn,
      webRecordAttach: vi.fn(async () => ({
        steps: [step('bg-1')],
        evidence: { from: 0, to: 1000, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
      })),
      webRecordClear: clearFn,
      webRecordRemoveStep: removeFn,
      webRecordMoveStep: vi.fn(async () => undefined),
    };
    useChatStore.setState({
      webViews: { s1: { activeTabId: 'tab-active', popped: true } as never },
      webRecordings: { s1: [step('active-1')] },
    });

    // 后台 tab 移除/丢弃不清空当前活动 tab 的 webRecordings 镜像，但会透传 tabId
    useChatStore.getState().removeWebRecordingStep('s1', 'bg-1', 'tab-bg');
    expect(removeFn).toHaveBeenCalledWith('s1', 'bg-1', 'tab-bg');
    expect(useChatStore.getState().webRecordings.s1?.map((x) => x.id)).toEqual(['active-1']);

    await useChatStore.getState().discardWebRecording('s1', 'tab-bg');
    expect(clearFn).toHaveBeenCalledWith('s1', false, 'tab-bg');
    expect(useChatStore.getState().webRecordings.s1?.map((x) => x.id)).toEqual(['active-1']);

    // 并发两次调用 deliverWebRecording('s1', 'tochat', { tabId: 'tab-bg' })，仅首次能越过入口锁
    const outcomes: string[] = [];
    const p1 = useChatStore.getState().deliverWebRecording('s1', 'tochat', {
      tabId: 'tab-bg',
      onOutcome: (r) => outcomes.push(r.outcome),
    });
    const p2 = useChatStore.getState().deliverWebRecording('s1', 'tochat', {
      tabId: 'tab-bg',
      onOutcome: (r) => outcomes.push(r.outcome),
    });
    resolveSnap({ sessionId: 's1', tabId: 'tab-bg', active: false, paused: false, startedAt: 1, steps: [step('bg-1')] });
    await Promise.all([p1, p2]);
    expect(snapFn).toHaveBeenCalledTimes(1);
    expect(outcomes).toContain('cancelled');
    expect(outcomes).toContain('tochat');
  });
});

describe('webActionMainHandler · 主窗桥接与密码迁移联动', () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it('声明桥接就绪、收到动作即 ack、转发所有 action 含 discard 失败态、支持 pre-commit cancel 与 remote gate', async () => {
    registerRemoteWebSendGatePresenter(null);
    useWebSendGateStore.setState({ pending: null });
    let onActionCb: ((req: WebPopupActionRequest) => void) | undefined;
    let onCancelCb: ((info: { sessionId: string; requestId: string }) => void) | undefined;
    const bridgeReady = vi.fn(async () => undefined);
    const actionAck = vi.fn(async () => undefined);
    const actionResult = vi.fn(async (_res: WebPopupActionResponse) => undefined);
    const gateRelay = vi.fn(async () => true);

    (window as unknown as { cyberslots: unknown }).cyberslots = {
      webMainBridgeReady: bridgeReady,
      webMainActionAck: actionAck,
      webMainActionResult: actionResult,
      webSendGateRelay: gateRelay,
      onWebMainAction: (cb: (req: WebPopupActionRequest) => void) => {
        onActionCb = cb;
        return () => undefined;
      },
      onWebMainActionCancel: (cb: (info: { sessionId: string; requestId: string }) => void) => {
        onCancelCb = cb;
        return () => undefined;
      },
      webRecordClear: vi.fn(async () => undefined),
      webErrorReport: vi.fn(async () => ({
        url: 'https://app.example/err',
        title: 'Err',
        ownership: 'external',
        consoleErrors: ['boom'],
        netErrors: [],
      })),
    };

    const origSendPrompt = useChatStore.getState().sendPromptTo;
    const origDiscard = useChatStore.getState().discardWebRecording;
    const sendPromptMock = vi.fn(async () => undefined);
    const discardMock = vi.fn(async () => false);

    useChatStore.setState({
      sessions: [{ id: 's1', archived: false, cwd: '/repo', engine: 'kimi' } as never],
      settings: { language: 'zh', browser: { envAnnotateConfirm: true } } as never,
      webViews: { s1: { sessionId: 's1', status: 'ready', popped: true } as WebViewState },
      webRecordings: { s1: [step('x')] },
      sendPromptTo: sendPromptMock as never,
      discardWebRecording: discardMock as never,
    });

    const detach = attachWebMainActionBridge(useChatStore.getState);
    expect(bridgeReady).toHaveBeenCalledTimes(1);

    // 1. remote sendGatePresenter forwards popped session gate to main IPC
    const gateOk = await gateWebSend({
      sessionId: 's1',
      kind: 'errorReport',
      n: 1,
      url: 'https://app.example',
      ownership: 'external',
      confirmEnabled: true,
    });
    expect(gateOk).toBe(true);
    expect(gateRelay).toHaveBeenCalledTimes(1);

    // 2. discard failure propagates outcome:'failed', cleared:false and sessionId
    onActionCb?.({ requestId: 'req-discard', sessionId: 's1', action: 'discardRecording', tabId: 't1' });
    await flush();
    expect(actionAck).toHaveBeenCalledWith('req-discard', 's1');
    expect(actionResult).toHaveBeenLastCalledWith({
      requestId: 'req-discard',
      sessionId: 's1',
      outcome: 'failed',
      cleared: false,
    });

    // 3. sendErrorReport pre-commit cancel aborts before sendPromptTo even if gate resolves true
    let resolveGateDelay!: (ok: boolean) => void;
    gateRelay.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveGateDelay = resolve; }),
    );
    onActionCb?.({ requestId: 'req-err-cancel', sessionId: 's1', action: 'sendErrorReport' });
    await flush();
    onCancelCb?.({ sessionId: 's1', requestId: 'req-err-cancel' });
    resolveGateDelay(true);
    await flush();
    expect(sendPromptMock).not.toHaveBeenCalled();
    expect(actionResult).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requestId: 'req-err-cancel',
        sessionId: 's1',
        outcome: 'cancelled',
      }),
    );

    // 4. sendDebugReport blocked (UNTRUSTED_WORKSPACE) fills non-empty message
    sendPromptMock.mockRejectedValueOnce(new Error('UNTRUSTED_WORKSPACE'));
    onActionCb?.({
      requestId: 'req-dbg-blk',
      sessionId: 's1',
      action: 'sendDebugReport',
      debugPayload: {
        kind: 'console',
        n: 1,
        url: 'https://app.example',
        ownership: 'external',
        hits: [],
        text: 'console err',
        webDebugCard: { kind: 'console', n: 1, url: 'https://app.example' },
      },
    });
    await flush();
    const lastRes = actionResult.mock.calls.at(-1)?.[0];
    expect(lastRes).toMatchObject({
      requestId: 'req-dbg-blk',
      sessionId: 's1',
      outcome: 'blocked',
    });
    expect(lastRes?.message).toBeTruthy();

    detach();
    useChatStore.setState({ sendPromptTo: origSendPrompt, discardWebRecording: origDiscard } as never);
    registerRemoteWebSendGatePresenter(null);
    useWebSendGateStore.setState({ pending: null });
  });

  it('popIn 时先迁移待决密码提示再推 state，使 hasPendingPw 命中并自动切回 web 面板', async () => {
    let webEventCb: ((s: WebViewState) => void) | undefined;
    let pwAskCb: ((ask: WebPasswordSaveAsk | null) => void) | undefined;
    const overrides: Record<string, unknown> = {
      sessionList: async () => [],
      settingsGet: async () => ({ language: 'zh', browserUse: { enabled: false }, computerUse: false }),
      outboxLoad: async () => ({}),
      onWebEvent: (cb: (s: WebViewState) => void) => {
        webEventCb = cb;
        return () => undefined;
      },
      onWebPasswordSaveAsk: (cb: (ask: WebPasswordSaveAsk | null) => void) => {
        pwAskCb = cb;
        return () => undefined;
      },
    };
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(overrides, {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop];
        return prop.startsWith('on') ? () => () => {} : async () => undefined;
      },
    });

    await useChatStore.getState().init();
    useWebPasswordStore.getState().setPending(null);

    const poppedView: WebViewState = {
      sessionId: 's-pw',
      status: 'ready',
      url: 'https://login.example',
      title: 'Login',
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
      visible: false,
      popped: true,
      ownership: 'external',
      annotateSupported: true,
      tabs: [{ id: 't1', title: 'Login', url: 'https://login.example', frozen: false, keepAlive: true, owner: 'user', sessionId: 's-pw' }],
      activeTabId: 't1',
      tabLimit: 8,
      devtoolsOpen: false,
      devtoolsMode: 'detach',
    };

    // 弹出态下用户把主窗右侧面板切到了 files 且收起
    webEventCb?.(poppedView);
    useChatStore.setState({
      rightPanels: { 's-pw': { open: false, activeTab: 'files' } },
    });

    // 模拟修正后的 popIn 顺序：先迁移密码提示，再推送 popped=false
    pwAskCb?.({ requestId: 'pw-req-1', sessionId: 's-pw', origin: 'https://login.example', username: 'alice' });
    webEventCb?.({ ...poppedView, popped: false, visible: true });

    expect(useChatStore.getState().rightPanels['s-pw']).toEqual({ open: true, activeTab: 'web' });
    useWebPasswordStore.getState().setPending(null);
  });

  it('防双发与持久化安全：epoch 校验、clear 失败批次幂等保护、报错/调试单飞锁与密码落盘失败回滚挂起', async () => {
    const sendPromptTo = vi.fn(async () => undefined);
    const recStep = step('idem-1');
    const webRecordClear = vi.fn(async () => {
      throw new Error('clear fail');
    });
    let resolveErr!: (v: unknown) => void;
    const webErrorReport = vi.fn(
      () =>
        new Promise((r) => {
          resolveErr = r;
        }),
    );
    const webPasswordSaveAnswer = vi.fn(async () => ({ ok: false as const, error: 'persist-failed' as const }));

    (window as unknown as { cyberslots: unknown }).cyberslots = {
      webRecordAttach: vi.fn(async () => ({
        steps: [recStep],
        evidence: { from: 0, to: 1000, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
      })),
      webRecordClear,
      webRecordSnapshot: vi.fn(async () => ({
        sessionId: 's-guard',
        epoch: 3,
        tabId: 't1',
        active: false,
        paused: false,
        startedAt: 1,
        steps: [recStep],
      })),
      webErrorReport,
      webPasswordSaveAnswer,
    };

    const origSend = useChatStore.getState().sendPromptTo;
    useChatStore.setState({
      sessions: [{ id: 's-guard', archived: false, status: 'idle' } as never],
      settings: { language: 'zh', browser: { envAnnotateConfirm: false } } as never,
      webViews: { 's-guard': { sessionId: 's-guard', epoch: 3, activeTabId: 't1' } as never },
      webRecordings: { 's-guard': [recStep] },
      sendPromptTo: sendPromptTo as never,
    });

    try {
      // 1) Stale epoch refuses delivery before touching sendPromptTo
      const staleOutcomes: string[] = [];
      await useChatStore.getState().deliverWebRecording('s-guard', 'send', {
        tabId: 't1',
        epoch: 2,
        onOutcome: (r) => staleOutcomes.push(r.outcome),
      });
      expect(staleOutcomes).toEqual(['cancelled']);
      expect(sendPromptTo).not.toHaveBeenCalled();

      // 2) Valid delivery where clear fails marks batch as already delivered -> blocks repeat delivery until discarded
      const firstOut: Array<{ outcome: string; cleared?: boolean }> = [];
      await useChatStore.getState().deliverWebRecording('s-guard', 'send', {
        tabId: 't1',
        epoch: 3,
        onOutcome: (r) => firstOut.push(r),
      });
      expect(firstOut).toEqual([{ outcome: 'sent', cleared: false }]);
      expect(sendPromptTo).toHaveBeenCalledTimes(1);

      const repeatOut: string[] = [];
      await useChatStore.getState().deliverWebRecording('s-guard', 'send', {
        tabId: 't1',
        epoch: 3,
        onOutcome: (r) => repeatOut.push(r.outcome),
      });
      expect(repeatOut).toEqual(['cancelled']);
      expect(sendPromptTo).toHaveBeenCalledTimes(1);

      // New recording starts (index 0) forgets failed-clear lock
      useChatStore.getState().appendWebRecordingStep('s-guard', recStep, 0);

      // 3) Single-flight lock on sendWebErrorReport
      const err1 = useChatStore.getState().sendWebErrorReport('s-guard', { tabId: 't1', epoch: 3 });
      const err2Out: string[] = [];
      const err2 = useChatStore.getState().sendWebErrorReport('s-guard', {
        tabId: 't1',
        epoch: 3,
        onOutcome: (r) => err2Out.push(r.outcome),
      });
      expect(webErrorReport).toHaveBeenCalledTimes(1);
      resolveErr({
        url: 'http://localhost:3000',
        title: 'Local',
        ownership: 'local',
        viewport: { width: 1280, height: 800 },
        consoleErrors: ['err'],
        netErrors: [],
      });
      expect(await err1).toBe(true);
      expect(await err2).toBe(false);
      expect(err2Out).toEqual(['cancelled']);

      // 4) webPasswordStore restores pending & pops error toast on persist-failed
      useToastStore.setState({ active: null });
      const pwAsk: WebPasswordSaveAsk = {
        requestId: 'pw-fail-1',
        sessionId: 's-guard',
        origin: 'https://login.example',
        username: 'bob',
      };
      useWebPasswordStore.getState().setPending(pwAsk);
      useWebPasswordStore.getState().answer('save');
      await flush();
      expect(useToastStore.getState().active?.kind).toBe('error');
      expect(useWebPasswordStore.getState().pending).toEqual(pwAsk);
    } finally {
      useWebPasswordStore.getState().setPending(null);
      useChatStore.setState({ sendPromptTo: origSend } as never);
    }
  });

  it('deliverWebRecording 在 webRecordAttach 期间被中止时不触达 gateWebSend；discardRecording 失败经 onToast 回传不泄主窗；popped 态忽略 dock 快捷请求', async () => {
    const origSend = useChatStore.getState().sendPromptTo;
    let resolveAttach!: (v: unknown) => void;
    let gateCalled = false;
    registerRemoteWebSendGatePresenter(async () => {
      gateCalled = true;
      return true;
    });

    const extStep: WebRecordingStep = { ...step('ext-1'), ownership: 'external' };
    const actionResult = vi.fn();
    let shortcutCb: ((e: { sessionId: string; key: string }) => void) | undefined;

    const overrides: Record<string, unknown> = {
      sessionList: async () => [],
      settingsGet: async () => ({ language: 'zh', browserUse: { enabled: false }, computerUse: false }),
      outboxLoad: async () => ({}),
      webRecordAttach: vi.fn(() => new Promise((r) => { resolveAttach = r; })),
      webRecordClear: vi.fn(async () => {
        throw new Error('clear boom');
      }),
      webMainBridgeReady: vi.fn(async () => undefined),
      webMainActionAck: vi.fn(async () => undefined),
      webMainActionResult: actionResult,
      onWebMainAction: () => () => undefined,
      onWebMainActionCancel: () => () => undefined,
      onWebShortcut: (cb: (e: { sessionId: string; key: string }) => void) => {
        shortcutCb = cb;
        return () => undefined;
      },
    };
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(overrides, {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop];
        return prop.startsWith('on') ? () => () => {} : async () => undefined;
      },
    });

    let aborted = false;
    const outcomes: string[] = [];
    try {
      await useChatStore.getState().init();
      useToastStore.setState({ active: null });
      useChatStore.setState({
        sessions: [{ id: 's-abort', archived: false, status: 'idle', cwd: '/repo', engine: 'kimi' } as never],
        settings: { language: 'zh', browser: { envAnnotateConfirm: true } } as never,
        webViews: {
          's-abort': { sessionId: 's-abort', status: 'ready', epoch: 1, activeTabId: 't1', popped: true } as WebViewState,
        },
        webRecordings: { 's-abort': [extStep] },
        rightPanels: { 's-abort': { open: false, activeTab: 'files' } },
        webErrorReportRequests: {},
        webDebugDrawerRequests: {},
        webDownloadDrawerRequests: {},
        sendPromptTo: vi.fn(async () => undefined) as never,
      });

      // 1) Pre-gate abort skips gateWebSend completely
      const deliverP = useChatStore.getState().deliverWebRecording('s-abort', 'send', {
        shouldAbort: () => aborted,
        onOutcome: (r) => outcomes.push(r.outcome),
      });
      await new Promise((r) => setTimeout(r, 0));
      aborted = true;
      resolveAttach({
        steps: [extStep],
        evidence: { from: 0, to: 10, consoleErrors: 0, consoleWarns: 0, requests: 0, posts: 0 },
      });
      await deliverP;
      expect(gateCalled).toBe(false);
      expect(outcomes).toEqual(['cancelled']);

      // 2) discardRecording failure forwards toast message/kind via capturedToast without popping main toast
      let mainActionCb: ((req: WebPopupActionRequest) => void) | undefined;
      overrides.onWebMainAction = (cb: (req: WebPopupActionRequest) => void) => {
        mainActionCb = cb;
        return () => undefined;
      };
      const detach = attachWebMainActionBridge(useChatStore.getState);
      mainActionCb?.({ requestId: 'req-d-fail', sessionId: 's-abort', action: 'discardRecording', tabId: 't1', epoch: 1 });
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      expect(useToastStore.getState().active).toBeNull();
      expect(actionResult).toHaveBeenLastCalledWith(
        expect.objectContaining({
          requestId: 'req-d-fail',
          sessionId: 's-abort',
          outcome: 'failed',
          cleared: false,
          toastKind: 'error',
        }),
      );
      expect(actionResult.mock.calls.at(-1)?.[0]?.message).toBeTruthy();
      detach();

      // 3) Popped state ignores dock workbench shortcuts (weberrorreport / debugdrawer / downloaddrawer / record-review)
      for (const key of ['weberrorreport', 'debugdrawer', 'downloaddrawer', 'record-review']) {
        shortcutCb?.({ sessionId: 's-abort', key });
      }
      const st = useChatStore.getState();
      expect(st.rightPanels['s-abort']).toEqual({ open: false, activeTab: 'files' });
      expect(st.webErrorReportRequests['s-abort']).toBeUndefined();
      expect(st.webDebugDrawerRequests['s-abort']).toBeUndefined();
      expect(st.webDownloadDrawerRequests['s-abort']).toBeUndefined();
    } finally {
      registerRemoteWebSendGatePresenter(null);
      useWebSendGateStore.setState({ pending: null });
      useToastStore.setState({ active: null });
      useChatStore.setState({ sendPromptTo: origSend } as never);
    }
  });
});
