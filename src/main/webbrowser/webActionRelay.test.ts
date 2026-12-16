// @vitest-environment node
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi, afterEach } from 'vitest';

import { IPC } from '../../shared/ipc';
import type { WebPopupActionRequest, WebPopupActionResponse } from '../../shared/webBrowser';
import { log } from '../log/logger';
import { WebActionRelay, type WebActionRelayEnv } from './webActionRelay';
import type { WebGroup } from './webBrowserTypes';

class FakeWebContents extends EventEmitter {
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  destroyed = false;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  send(channel: string, payload: unknown): void {
    if (this.destroyed) throw new Error('destroyed');
    this.sent.push({ channel, payload });
  }
}

function makeHarness(opts?: {
  mainWin?: 'missing' | 'ok' | 'destroyed' | 'wc-destroyed';
  groups?: Record<string, { popped: boolean; popup?: FakeWebContents | null }>;
}) {
  const mainMode = opts?.mainWin ?? 'ok';
  const mainWc = new FakeWebContents(1);
  const mainWin =
    mainMode === 'missing'
      ? null
      : {
          isDestroyed: () => mainMode === 'destroyed',
          webContents: mainWc,
        };
  if (mainMode === 'wc-destroyed') mainWc.destroyed = true;

  const groups = new Map<string, WebGroup>();
  for (const [sessionId, g] of Object.entries(opts?.groups ?? {})) {
    groups.set(sessionId, {
      sessionId,
      popped: g.popped,
      popup: g.popup
        ? { isDestroyed: () => g.popup!.isDestroyed(), webContents: g.popup }
        : null,
    } as unknown as WebGroup);
  }

  const focusSession = vi.fn();
  const env: WebActionRelayEnv = {
    authContext: () => ({
      getMainWin: () => mainWin as unknown as { isDestroyed(): boolean; webContents: Electron.WebContents } | null,
      getGroup: (sessionId) => groups.get(sessionId),
    }),
    focusSession,
  };
  const relay = new WebActionRelay(env);

  const makeAction = (over: Partial<WebPopupActionRequest> = {}): WebPopupActionRequest => ({
    requestId: 'req-1',
    sessionId: 's1',
    action: 'deliverRecording',
    mode: 'send',
    ...over,
  });

  return { relay, env, mainWc, mainWin, groups, focusSession, makeAction };
}

function installLogSpies() {
  const info = vi.spyOn(log, 'info').mockImplementation(() => {});
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(log, 'error').mockImplementation(() => {});
  const debug = vi.spyOn(log, 'debug').mockImplementation(() => {});
  return { info, warn, error, debug };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WebActionRelay.dispatchAction', () => {
  it('single-flights duplicate in-flight requestId and caches settled result', async () => {
    installLogSpies();
    const { relay, mainWc } = makeHarness();
    const req = {
      requestId: 'req-1',
      sessionId: 's1',
      action: 'deliverRecording',
      mode: 'send',
    } satisfies WebPopupActionRequest;

    const p1 = relay.dispatchAction(req);
    const p2 = relay.dispatchAction(req);

    // forwarded only once while in-flight
    const mainSends = mainWc.sent.filter((s) => s.channel === IPC.webMainAction);
    expect(mainSends).toHaveLength(1);
    expect(mainSends[0]!.payload).toEqual(req);

    const resolved: WebPopupActionResponse = {
      requestId: 'req-1',
      outcome: 'sent',
      cleared: true,
    };
    relay.resolveMainAction(resolved);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(resolved);
    expect(r2).toBe(resolved);
    expect(r1.outcome).toBe('sent');

    // already-settled requestId returns cached outcome without re-sending
    const r3 = await relay.dispatchAction(req);
    expect(r3).toBe(resolved);
    expect(mainWc.sent.filter((s) => s.channel === IPC.webMainAction)).toHaveLength(1);
  });

  it('focusMain invokes focusSession locally and resolves sent without touching mainWin', async () => {
    installLogSpies();
    const { relay, mainWc, focusSession } = makeHarness();
    const res = await relay.dispatchAction({
      requestId: 'req-focus',
      sessionId: 's1',
      action: 'focusMain',
    });
    expect(focusSession).toHaveBeenCalledTimes(1);
    expect(focusSession).toHaveBeenCalledWith('s1');
    expect(res).toEqual({ requestId: 'req-focus', outcome: 'sent' });
    expect(mainWc.sent).toHaveLength(0);
  });

  it('returns failed immediately when main window is unavailable', async () => {
    installLogSpies();
    for (const mode of ['missing', 'destroyed', 'wc-destroyed'] as const) {
      const { relay } = makeHarness({ mainWin: mode });
      const res = await relay.dispatchAction({
        requestId: `req-${mode}`,
        sessionId: 's1',
        action: 'sendErrorReport',
      });
      expect(res).toEqual({ requestId: `req-${mode}`, outcome: 'failed' });
    }
  });

  it('fails pending actions and gates when main window emits destroyed', async () => {
    installLogSpies();
    const popupWc = new FakeWebContents(10);
    const { relay, mainWc, makeAction } = makeHarness({
      groups: { s1: { popped: true, popup: popupWc } },
    });
    const actionP = relay.dispatchAction(makeAction({ requestId: 'req-destroyed' }));
    const gateP = relay.relaySendGate('s1', {
      kind: 'network',
      n: 1,
      n2: 1,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
    });
    expect(popupWc.sent.some((s) => s.channel === IPC.webSendGatePopupAsk)).toBe(true);

    mainWc.emit('destroyed');

    await expect(actionP).resolves.toEqual({ requestId: 'req-destroyed', outcome: 'failed' });
    await expect(gateP).resolves.toBe(false);
    expect(popupWc.sent[popupWc.sent.length - 1]).toEqual({
      channel: IPC.webSendGatePopupAsk,
      payload: null,
    });
  });

  it('fails pending actions and gates when main window emits render-process-gone', async () => {
    installLogSpies();
    const popupWc = new FakeWebContents(10);
    const { relay, mainWc, makeAction } = makeHarness({
      groups: { s1: { popped: true, popup: popupWc } },
    });
    const actionP = relay.dispatchAction(makeAction({ requestId: 'req-gone' }));
    const gateP = relay.relaySendGate('s1', {
      kind: 'console',
      n: 1,
      n2: 0,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
    });

    mainWc.emit('render-process-gone');

    await expect(actionP).resolves.toEqual({ requestId: 'req-gone', outcome: 'failed' });
    await expect(gateP).resolves.toBe(false);
  });
});

describe('WebActionRelay remote send gate', () => {
  it('sends gate ask to popup and resolves true/false on valid popup reply, clearing card', async () => {
    installLogSpies();
    const popupWc = new FakeWebContents(10);
    const { relay } = makeHarness({
      groups: { s1: { popped: true, popup: popupWc } },
    });

    const gate1 = relay.relaySendGate('s1', {
      kind: 'annotations',
      n: 2,
      n2: 1,
      url: 'https://example.com/a',
      ownership: 'env',
      hits: ['hit1'],
    });
    const ask1 = popupWc.sent.find((s) => s.channel === IPC.webSendGatePopupAsk);
    expect(ask1).toBeDefined();
    const payload1 = ask1!.payload as { gateId: string; sessionId: string };
    expect(payload1.sessionId).toBe('s1');
    expect(typeof payload1.gateId).toBe('string');

    relay.answerSendGate(payload1.gateId, true, popupWc as unknown as Electron.WebContents);
    await expect(gate1).resolves.toBe(true);
    expect(popupWc.sent[popupWc.sent.length - 1]).toEqual({
      channel: IPC.webSendGatePopupAsk,
      payload: null,
    });

    const gate2 = relay.relaySendGate('s1', {
      kind: 'storage',
      n: 1,
      n2: 0,
      url: 'https://example.com/b',
      ownership: 'env',
      hits: [],
    });
    const ask2 = popupWc.sent.filter(
      (s) => s.channel === IPC.webSendGatePopupAsk && s.payload !== null,
    )[1];
    const payload2 = ask2!.payload as { gateId: string };
    relay.answerSendGate(payload2.gateId, false, popupWc as unknown as Electron.WebContents);
    await expect(gate2).resolves.toBe(false);
  });

  it('rejects spoofed senders (wrong popup wc or main window)', async () => {
    installLogSpies();
    const popupWc = new FakeWebContents(10);
    const wrongWc = new FakeWebContents(99);
    const { relay, mainWc } = makeHarness({
      groups: { s1: { popped: true, popup: popupWc } },
    });
    const gateP = relay.relaySendGate('s1', {
      kind: 'network',
      n: 1,
      n2: 1,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
    });
    const ask = popupWc.sent.find((s) => s.channel === IPC.webSendGatePopupAsk)!;
    const { gateId } = ask.payload as { gateId: string };

    relay.answerSendGate(gateId, true, wrongWc as unknown as Electron.WebContents);
    relay.answerSendGate(gateId, true, mainWc as unknown as Electron.WebContents);

    // gate still pending — resolve only via valid popup sender
    let settled = false;
    void gateP.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    relay.answerSendGate(gateId, true, popupWc as unknown as Electron.WebContents);
    await expect(gateP).resolves.toBe(true);
  });

  it('resolves prior un-answered gate false when a new gate is relayed on same session', async () => {
    installLogSpies();
    const popupWc = new FakeWebContents(10);
    const { relay } = makeHarness({
      groups: { s1: { popped: true, popup: popupWc } },
    });
    const gate1 = relay.relaySendGate('s1', {
      kind: 'console',
      n: 1,
      n2: 0,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
    });
    const gate2 = relay.relaySendGate('s1', {
      kind: 'console',
      n: 2,
      n2: 0,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
    });

    await expect(gate1).resolves.toBe(false);

    const asks = popupWc.sent.filter((s) => s.channel === IPC.webSendGatePopupAsk);
    expect(asks).toHaveLength(2);
    const payload2 = asks[1]!.payload as { gateId: string };
    relay.answerSendGate(payload2.gateId, true, popupWc as unknown as Electron.WebContents);
    await expect(gate2).resolves.toBe(true);
  });

  it('cancelSession settles in-flight actions cancelled and pending gates false + clears popup', async () => {
    installLogSpies();
    const popupWc = new FakeWebContents(10);
    const { relay, makeAction } = makeHarness({
      groups: { s1: { popped: true, popup: popupWc } },
    });
    const actionP = relay.dispatchAction(makeAction({ requestId: 'req-s1' }));
    const otherActionP = relay.dispatchAction(
      makeAction({ requestId: 'req-s2', sessionId: 's2' }),
    );
    const gateP = relay.relaySendGate('s1', {
      kind: 'mixed',
      n: 1,
      n2: 1,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
    });

    relay.cancelSession('s1');

    await expect(actionP).resolves.toEqual({ requestId: 'req-s1', outcome: 'cancelled' });
    await expect(gateP).resolves.toBe(false);
    expect(popupWc.sent[popupWc.sent.length - 1]).toEqual({
      channel: IPC.webSendGatePopupAsk,
      payload: null,
    });

    // other session unaffected
    let otherSettled = false;
    void otherActionP.then(() => {
      otherSettled = true;
    });
    await Promise.resolve();
    expect(otherSettled).toBe(false);
    relay.resolveMainAction({ requestId: 'req-s2', outcome: 'sent' });
    await expect(otherActionP).resolves.toEqual({ requestId: 'req-s2', outcome: 'sent' });
  });

  it('cancelAction cancels matching action and session gates cleanly', async () => {
    installLogSpies();
    const popupWc = new FakeWebContents(10);
    const { relay, makeAction } = makeHarness({
      groups: { s1: { popped: true, popup: popupWc } },
    });
    const actionP = relay.dispatchAction(makeAction({ requestId: 'req-a' }));
    const gateP = relay.relaySendGate('s1', {
      kind: 'errorReport',
      n: 1,
      n2: 0,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
      actionRequestId: 'req-a',
    });

    relay.cancelAction('s1', 'req-a');

    await expect(actionP).resolves.toEqual({ requestId: 'req-a', outcome: 'cancelled' });
    await expect(gateP).resolves.toBe(false);
    expect(popupWc.sent[popupWc.sent.length - 1]).toEqual({
      channel: IPC.webSendGatePopupAsk,
      payload: null,
    });

    // Mode A: 并发另一动作在途时，取消带 actionRequestId 的动作仍关闭其对应闸
    const recP = relay.dispatchAction(makeAction({ requestId: 'req-rec' }));
    const dbgP = relay.dispatchAction(makeAction({ requestId: 'req-dbg', action: 'sendDebugReport' }));
    const dbgGate = relay.relaySendGate('s1', {
      kind: 'network',
      n: 1,
      n2: 0,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
      actionRequestId: 'req-dbg',
    });
    relay.cancelAction('s1', 'req-dbg');
    await expect(dbgP).resolves.toEqual({ requestId: 'req-dbg', outcome: 'cancelled' });
    await expect(dbgGate).resolves.toBe(false);
    relay.resolveMainAction({ requestId: 'req-rec', sessionId: 's1', outcome: 'sent' });
    await expect(recP).resolves.toEqual({ requestId: 'req-rec', sessionId: 's1', outcome: 'sent' });

    // Mode B: 无 actionRequestId 的页内批注闸不被未知或无关 cancelAction 误杀
    const annGate = relay.relaySendGate('s1', {
      kind: 'annotations',
      n: 1,
      n2: 0,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
    });
    relay.cancelAction('s1', 'never-existed');
    const annAsk = popupWc.sent.filter((s) => s.channel === IPC.webSendGatePopupAsk && s.payload !== null).at(-1)!;
    relay.answerSendGate((annAsk.payload as { gateId: string }).gateId, true, popupWc as unknown as Electron.WebContents);
    await expect(annGate).resolves.toBe(true);
  });

  it('settles actions failed on main reload, cancels gates on popup crash/reload, isolates requestIds per session, and rejects missing sender in answerSendGate', async () => {
    installLogSpies();
    const popup1 = new FakeWebContents(10);
    const popup2 = new FakeWebContents(20);
    const { relay, mainWc, makeAction } = makeHarness({
      groups: {
        s1: { popped: true, popup: popup1 },
        s2: { popped: true, popup: popup2 },
      },
    });

    // Cross-session identical requestId stays isolated
    const p1 = relay.dispatchAction(makeAction({ sessionId: 's1', requestId: 'dup-id' }));
    const p2 = relay.dispatchAction(makeAction({ sessionId: 's2', requestId: 'dup-id' }));
    relay.resolveMainAction({ requestId: 'dup-id', outcome: 'sent' });
    await expect(p1).resolves.toEqual({ requestId: 'dup-id', outcome: 'sent' });

    // Missing sender on answerSendGate is rejected; popup crash settles gate false
    const gateP = relay.relaySendGate('s1', {
      kind: 'console',
      n: 1,
      n2: 0,
      url: 'https://example.com',
      ownership: 'env',
      hits: [],
    });
    const gateAsk = popup1.sent.find((s) => s.channel === IPC.webSendGatePopupAsk)!;
    relay.answerSendGate((gateAsk.payload as { gateId: string }).gateId, true, undefined);
    popup1.emit('render-process-gone');
    await expect(gateP).resolves.toBe(false);

    // Main window reload fails fast all remaining in-flight actions
    mainWc.emit('did-start-navigation', {}, 'http://localhost', false, true);
    await expect(p2).resolves.toEqual({ requestId: 'dup-id', outcome: 'failed' });
  });
});

describe('WebActionRelay privacy logging', () => {
  it('never logs note text, url, hits, or attachment paths', async () => {
    const spies = installLogSpies();
    const popupWc = new FakeWebContents(10);
    const { relay, mainWc } = makeHarness({
      groups: { s1: { popped: true, popup: popupWc } },
    });
    const SECRET_NOTE = 'secret-note-body-xyz';
    const SECRET_URL = 'https://secret.example/token=abc';
    const SECRET_HIT = 'secret-hit-selector-123';

    const actionP = relay.dispatchAction({
      requestId: 'req-priv',
      sessionId: 's1',
      action: 'sendDebugReport',
      note: SECRET_NOTE,
      attachments: ['/secret/path/file.png'],
      debugPayload: {
        kind: 'mixed',
        n: 1,
        url: SECRET_URL,
        ownership: 'env',
        hits: [SECRET_HIT],
        text: 'secret-capture-text',
        webDebugCard: {} as never,
      },
    });
    relay.resolveMainAction({ requestId: 'req-priv', outcome: 'sent' });
    await actionP;

    const gateP = relay.relaySendGate('s1', {
      kind: 'network',
      n: 1,
      n2: 1,
      url: SECRET_URL,
      ownership: 'env',
      hits: [SECRET_HIT],
    });
    const ask = popupWc.sent.find((s) => s.channel === IPC.webSendGatePopupAsk)!;
    relay.answerSendGate(
      (ask.payload as { gateId: string }).gateId,
      false,
      popupWc as unknown as Electron.WebContents,
    );
    await gateP;

    // also cover failure path logging
    const unavailable = makeHarness({ mainWin: 'missing' });
    const failRes = await unavailable.relay.dispatchAction({
      requestId: 'req-priv-unavailable',
      sessionId: 's1',
      action: 'sendErrorReport',
      note: SECRET_NOTE,
    });
    expect(failRes.outcome).toBe('failed');
    expect(spies.warn).toHaveBeenCalled();

    const logged = JSON.stringify([
      spies.info.mock.calls,
      spies.warn.mock.calls,
      spies.error.mock.calls,
      spies.debug.mock.calls,
    ]);
    expect(logged).not.toContain(SECRET_NOTE);
    expect(logged).not.toContain(SECRET_URL);
    expect(logged).not.toContain(SECRET_HIT);
    expect(logged).not.toContain('secret-capture-text');
    expect(logged).not.toContain('/secret/path/file.png');
    expect(mainWc.sent.length).toBeGreaterThanOrEqual(1);
  });

  it('uses composite sessionId matching on resolveMainAction, forwards cancel, watches popup lifecycle on dispatchAction, and fails fast while main reloads or times out without ack', async () => {
    vi.useFakeTimers();
    const popupWc = new FakeWebContents(42);
    const { relay, mainWc, makeAction, env } = makeHarness({
      groups: {
        s1: { popped: true, popup: popupWc },
        s2: { popped: true, popup: new FakeWebContents(43) },
      },
    });
    (env as { ackTimeoutMs?: number }).ackTimeoutMs = 2500;

    // 1. Cross-session resolve with explicit sessionId targets s2 even if s1 shares requestId
    const pS1 = relay.dispatchAction(makeAction({ sessionId: 's1', requestId: 'same-id' }));
    const pS2 = relay.dispatchAction(makeAction({ sessionId: 's2', requestId: 'same-id' }));
    relay.ackMainAction('same-id', 's1');
    relay.ackMainAction('same-id', 's2');
    relay.resolveMainAction({ requestId: 'same-id', sessionId: 's2', outcome: 'queued' });
    await expect(pS2).resolves.toEqual({ requestId: 'same-id', sessionId: 's2', outcome: 'queued' });

    // Cancel s1 forwards webMainActionCancel to mainWin and settles cancelled
    relay.cancelAction('s1', 'same-id');
    await expect(pS1).resolves.toEqual({ requestId: 'same-id', outcome: 'cancelled' });
    expect(mainWc.sent.some((m) => m.channel === IPC.webMainActionCancel)).toBe(true);

    // 2. Un-acked action expires after ackTimeoutMs and notifies main window cancel
    const unacked = relay.dispatchAction(makeAction({ sessionId: 's1', requestId: 'no-ack' }));
    vi.advanceTimersByTime(2600);
    await expect(unacked).resolves.toEqual({ requestId: 'no-ack', outcome: 'failed' });
    expect(
      mainWc.sent.some(
        (m) =>
          m.channel === IPC.webMainActionCancel &&
          (m.payload as { requestId?: string }).requestId === 'no-ack',
      ),
    ).toBe(true);

    // 3. dispatchAction installs popup gone watch (survives repeated render-process-gone)
    const pGone = relay.dispatchAction(makeAction({ sessionId: 's1', requestId: 'watch-pop' }));
    relay.ackMainAction('watch-pop', 's1');
    popupWc.emit('render-process-gone');
    await expect(pGone).resolves.toEqual({ requestId: 'watch-pop', outcome: 'cancelled' });

    const pGone2 = relay.dispatchAction(makeAction({ sessionId: 's1', requestId: 'watch-pop-2' }));
    relay.ackMainAction('watch-pop-2', 's1');
    popupWc.emit('render-process-gone');
    await expect(pGone2).resolves.toEqual({ requestId: 'watch-pop-2', outcome: 'cancelled' });

    // 4. main did-start-navigation marks bridge unready -> fail fast until setMainBridgeReady(true)
    mainWc.emit('did-start-navigation', {}, 'http://localhost', false, true);
    await expect(relay.dispatchAction(makeAction({ sessionId: 's1', requestId: 'mid-reload' }))).resolves.toEqual({
      requestId: 'mid-reload',
      outcome: 'failed',
    });
    relay.setMainBridgeReady(true);
    const afterReady = relay.dispatchAction(makeAction({ sessionId: 's1', requestId: 'after-ready' }));
    relay.ackMainAction('after-ready', 's1');
    relay.resolveMainAction({ requestId: 'after-ready', sessionId: 's1', outcome: 'sent' });
    await expect(afterReady).resolves.toEqual({ requestId: 'after-ready', sessionId: 's1', outcome: 'sent' });

    // 5. cancelAction 对未知或已终结的 requestId 不转发多余取消信号
    mainWc.sent.length = 0;
    relay.cancelAction('s1', 'never-dispatched');
    relay.cancelAction('s1', 'after-ready');
    expect(mainWc.sent.some((m) => m.channel === IPC.webMainActionCancel)).toBe(false);

    // 6. relaySendGate 携带已取消/已终结/未知 actionRequestId 时直接拒绝，不弹出陈旧发送闸
    popupWc.sent.length = 0;
    await expect(
      relay.relaySendGate('s1', {
        kind: 'annotations',
        n: 1,
        n2: 0,
        url: 'https://x.test',
        ownership: 'external',
        hits: [],
        actionRequestId: 'same-id',
      }),
    ).resolves.toBe(false);
    await expect(
      relay.relaySendGate('s1', {
        kind: 'errorReport',
        n: 1,
        n2: 0,
        url: 'https://x.test',
        ownership: 'external',
        hits: [],
        actionRequestId: 'after-ready',
      }),
    ).resolves.toBe(false);
    expect(popupWc.sent).toHaveLength(0);
    vi.useRealTimers();
  });
});
