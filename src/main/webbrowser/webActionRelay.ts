/**
 * webActionRelay — 弹出窗与主窗之间的工作台动作中继 & 远程外发确认闸桥梁。
 *
 * 契约：
 *  - 弹出窗触发 `webPopupAction` 时严格通过 `webHostAuth` 鉴权并按 `(sessionId, requestId)` 幂等单飞；
 *  - 主窗不可用（已销毁 / 崩溃 / 重载中止）时显式返回 `outcome: 'failed'`（绝不静默超时或挂死）；
 *  - 弹出窗渲染进程崩溃或整页重载时立即按取消了结挂起远程闸与在途动作，绝不让主窗阻塞；
 *  - 脱敏确认闸逻辑仍在主窗渲染层，弹出态经 `relaySendGate` 把**纯摘要**送到弹出窗显示；
 *  - 日志仅记录 `{ requestId, sessionId, action, outcome }`，严禁记录备注正文/URL/附件路径。
 */

import { randomUUID } from 'node:crypto';
import type { BrowserWindow, WebContents } from 'electron';

import { IPC } from '../../shared/ipc';
import type {
  WebPopupActionRequest,
  WebPopupActionResponse,
  WebRemoteSendGateRequest,
} from '../../shared/webBrowser';
import { log } from '../log/logger';
import { sendToRenderer } from '../util/ipcSend';
import { assertPopupOf, type HostAuthContext } from './webHostAuth';

interface InFlightAction {
  readonly key: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly action: WebPopupActionRequest['action'];
  readonly promise: Promise<WebPopupActionResponse>;
  resolve: (res: WebPopupActionResponse) => void;
  settled: boolean;
  ackTimer?: ReturnType<typeof setTimeout>;
}

interface PendingGate {
  readonly gateId: string;
  readonly sessionId: string;
  readonly actionRequestId?: string;
  readonly payload: WebRemoteSendGateRequest;
  resolve: (ok: boolean) => void;
  settled: boolean;
}

const COMPLETED_CACHE_CAP = 64;

function actionKey(sessionId: string, requestId: string): string {
  return `${sessionId}\0${requestId}`;
}

export interface WebActionRelayEnv {
  authContext: () => HostAuthContext;
  focusSession: (sessionId: string) => void;
  sendMainAction?: (mainWin: { webContents: WebContents }, req: WebPopupActionRequest) => boolean | void;
  sendMainActionCancel?: (mainWin: { webContents: WebContents }, info: { sessionId: string; requestId: string }) => boolean | void;
  sendPopupGateAsk?: (popup: { webContents: WebContents }, ask: WebRemoteSendGateRequest | null) => boolean | void;
  ackTimeoutMs?: number;
}

export class WebActionRelay {
  private readonly inFlight = new Map<string, InFlightAction>();
  private readonly completed = new Map<string, WebPopupActionResponse>();
  private readonly pendingGates = new Map<string, PendingGate>();
  private readonly observedMainWebContents = new WeakSet<object>();
  private readonly observedPopupWebContents = new WeakSet<object>();
  private mainBridgeReady = true;

  constructor(private readonly env: WebActionRelayEnv) {}

  setMainBridgeReady(ready: boolean): void {
    this.mainBridgeReady = ready;
  }

  ackMainAction(requestId: string, sessionId: string): void {
    if (!requestId || !sessionId) return;
    const entry = this.inFlight.get(actionKey(sessionId, requestId));
    if (entry?.ackTimer) {
      clearTimeout(entry.ackTimer);
      entry.ackTimer = undefined;
    }
  }

  private cacheCompleted(sessionId: string, res: WebPopupActionResponse): void {
    const key = actionKey(sessionId, res.requestId);
    this.completed.delete(key);
    this.completed.set(key, res);
    if (this.completed.size > COMPLETED_CACHE_CAP) {
      const oldest = this.completed.keys().next().value;
      if (oldest !== undefined) this.completed.delete(oldest);
    }
  }

  private settleAction(entry: InFlightAction, res: WebPopupActionResponse): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.ackTimer) {
      clearTimeout(entry.ackTimer);
      entry.ackTimer = undefined;
    }
    this.inFlight.delete(entry.key);
    this.cacheCompleted(entry.sessionId, res);
    log.info('web.relay', 'popup action settled', {
      requestId: entry.requestId,
      sessionId: entry.sessionId,
      action: entry.action,
      outcome: res.outcome,
    });
    entry.resolve(res);
  }

  private settleGate(entry: PendingGate, ok: boolean, clearPopup: boolean): void {
    if (entry.settled) return;
    entry.settled = true;
    this.pendingGates.delete(entry.gateId);
    if (clearPopup) {
      const g = this.env.authContext().getGroup(entry.sessionId);
      if (g?.popup && !g.popup.isDestroyed()) {
        try {
          if (this.env.sendPopupGateAsk) this.env.sendPopupGateAsk(g.popup, null);
          else sendToRenderer(g.popup as BrowserWindow, IPC.webSendGatePopupAsk, null, { mode: 'ordered-stream' });
        } catch { /* popup closing race */ }
      }
    }
    entry.resolve(ok);
  }

  private attachMainGoneWatch(wc: WebContents): void {
    if (this.observedMainWebContents.has(wc)) return;
    this.observedMainWebContents.add(wc);
    const failAll = (): void => {
      this.mainBridgeReady = false;
      for (const entry of Array.from(this.inFlight.values())) {
        this.settleAction(entry, { requestId: entry.requestId, outcome: 'failed' });
      }
      for (const gate of Array.from(this.pendingGates.values())) {
        this.settleGate(gate, false, true);
      }
    };
    const onDestroyed = (): void => {
      this.observedMainWebContents.delete(wc);
      failAll();
    };
    try {
      wc.once('destroyed', onDestroyed);
      wc.on('render-process-gone', failAll);
      wc.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) failAll();
      });
    } catch { /* test doubles may omit EventEmitter.once/on */ }
  }

  private attachPopupGoneWatch(sessionId: string, wc: WebContents): void {
    if (this.observedPopupWebContents.has(wc)) return;
    this.observedPopupWebContents.add(wc);
    const cancelPopup = (): void => this.cancelSession(sessionId);
    const onDestroyed = (): void => {
      this.observedPopupWebContents.delete(wc);
      cancelPopup();
    };
    try {
      wc.once('destroyed', onDestroyed);
      wc.on('render-process-gone', cancelPopup);
      wc.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) cancelPopup();
      });
    } catch { /* test doubles may omit EventEmitter.once/on */ }
  }

  private notifyMainCancel(sessionId: string, requestId: string): void {
    const mainWin = this.env.authContext().getMainWin();
    if (!mainWin || mainWin.isDestroyed() || mainWin.webContents.isDestroyed()) return;
    try {
      if (this.env.sendMainActionCancel) {
        this.env.sendMainActionCancel(mainWin, { sessionId, requestId });
      } else {
        sendToRenderer(mainWin as BrowserWindow, IPC.webMainActionCancel, { sessionId, requestId }, { mode: 'ordered-stream' });
      }
    } catch { /* ignore */ }
  }

  dispatchAction(req: WebPopupActionRequest): Promise<WebPopupActionResponse> {
    if (!req?.requestId || !req.sessionId) {
      return Promise.resolve({ requestId: req?.requestId ?? '', outcome: 'failed' });
    }
    const key = actionKey(req.sessionId, req.requestId);
    const cached = this.completed.get(key);
    if (cached) return Promise.resolve(cached);

    const existing = this.inFlight.get(key);
    if (existing) return existing.promise;

    if (req.action === 'focusMain') {
      this.env.focusSession(req.sessionId);
      const res: WebPopupActionResponse = { requestId: req.requestId, outcome: 'sent' };
      this.cacheCompleted(req.sessionId, res);
      log.info('web.relay', 'popup action focused main', {
        requestId: req.requestId,
        sessionId: req.sessionId,
        action: req.action,
        outcome: res.outcome,
      });
      return Promise.resolve(res);
    }

    const mainWin = this.env.authContext().getMainWin();
    if (!mainWin || mainWin.isDestroyed() || mainWin.webContents.isDestroyed()) {
      log.warn('web.relay', 'popup action main window unavailable', {
        requestId: req.requestId,
        sessionId: req.sessionId,
        action: req.action,
      });
      return Promise.resolve({ requestId: req.requestId, outcome: 'failed' });
    }

    this.attachMainGoneWatch(mainWin.webContents);
    if (!this.mainBridgeReady) {
      log.warn('web.relay', 'popup action rejected while main bridge not ready', {
        requestId: req.requestId,
        sessionId: req.sessionId,
        action: req.action,
      });
      return Promise.resolve({ requestId: req.requestId, outcome: 'failed' });
    }
    const g = this.env.authContext().getGroup(req.sessionId);
    if (g?.popup && !g.popup.isDestroyed() && !g.popup.webContents.isDestroyed()) {
      this.attachPopupGoneWatch(req.sessionId, g.popup.webContents);
    }

    let resolveFn!: (res: WebPopupActionResponse) => void;
    const promise = new Promise<WebPopupActionResponse>((resolve) => {
      resolveFn = resolve;
    });
    const entry: InFlightAction = {
      key,
      requestId: req.requestId,
      sessionId: req.sessionId,
      action: req.action,
      promise,
      resolve: resolveFn,
      settled: false,
    };
    this.inFlight.set(key, entry);

    log.info('web.relay', 'popup action dispatched', {
      requestId: req.requestId,
      sessionId: req.sessionId,
      action: req.action,
    });
    try {
      const sent = this.env.sendMainAction
        ? this.env.sendMainAction(mainWin, req)
        : sendToRenderer(mainWin as BrowserWindow, IPC.webMainAction, req, { mode: 'ordered-stream' });
      if (sent === false) {
        this.settleAction(entry, { requestId: req.requestId, outcome: 'failed' });
      } else if ((this.env.ackTimeoutMs ?? 0) > 0 && !entry.settled) {
        entry.ackTimer = setTimeout(() => {
          this.settleAction(entry, { requestId: entry.requestId, outcome: 'failed' });
          this.notifyMainCancel(entry.sessionId, entry.requestId);
        }, this.env.ackTimeoutMs);
        entry.ackTimer.unref?.();
      }
    } catch {
      this.settleAction(entry, { requestId: req.requestId, outcome: 'failed' });
    }
    return promise;
  }

  resolveMainAction(res: WebPopupActionResponse): void {
    if (!res?.requestId) return;
    if (res.sessionId) {
      const exact = this.inFlight.get(actionKey(res.sessionId, res.requestId));
      if (exact) this.settleAction(exact, res);
      return;
    }
    for (const entry of this.inFlight.values()) {
      if (entry.requestId === res.requestId) {
        this.settleAction(entry, res);
        return;
      }
    }
  }

  cancelAction(sessionId: string, requestId: string): void {
    const entry = this.inFlight.get(actionKey(sessionId, requestId));
    if (entry) {
      this.settleAction(entry, { requestId, outcome: 'cancelled' });
      this.notifyMainCancel(sessionId, requestId);
    }
    for (const gate of Array.from(this.pendingGates.values())) {
      if (gate.sessionId === sessionId && gate.actionRequestId === requestId) {
        this.settleGate(gate, false, true);
      }
    }
  }

  relaySendGate(
    sessionId: string,
    req: Omit<WebRemoteSendGateRequest, 'gateId' | 'sessionId'>,
  ): Promise<boolean> {
    if (req.actionRequestId) {
      const action = this.inFlight.get(actionKey(sessionId, req.actionRequestId));
      if (!action || action.settled) {
        log.warn('web.relay', 'send gate rejected for stale action', {
          sessionId,
          actionRequestId: req.actionRequestId,
        });
        return Promise.resolve(false);
      }
    }
    const g = this.env.authContext().getGroup(sessionId);
    if (!g?.popped || !g.popup || g.popup.isDestroyed() || g.popup.webContents.isDestroyed()) {
      return Promise.resolve(false);
    }
    const mainWin = this.env.authContext().getMainWin();
    if (mainWin && !mainWin.isDestroyed() && !mainWin.webContents.isDestroyed()) {
      this.attachMainGoneWatch(mainWin.webContents);
    }
    this.attachPopupGoneWatch(sessionId, g.popup.webContents);
    for (const prev of Array.from(this.pendingGates.values())) {
      if (prev.sessionId === sessionId) this.settleGate(prev, false, false);
    }
    const gateId = randomUUID();
    const payload: WebRemoteSendGateRequest = {
      gateId,
      sessionId,
      kind: req.kind,
      n: req.n,
      n2: req.n2,
      url: req.url,
      ownership: req.ownership,
      hits: req.hits ?? [],
      ...(req.actionRequestId ? { actionRequestId: req.actionRequestId } : {}),
    };
    return new Promise<boolean>((resolve) => {
      const gate: PendingGate = {
        gateId,
        sessionId,
        actionRequestId: req.actionRequestId,
        payload,
        resolve,
        settled: false,
      };
      this.pendingGates.set(gateId, gate);
      try {
        const sent = this.env.sendPopupGateAsk
          ? this.env.sendPopupGateAsk(g.popup!, payload)
          : sendToRenderer(g.popup as BrowserWindow, IPC.webSendGatePopupAsk, payload, { mode: 'ordered-stream' });
        if (sent === false) this.settleGate(gate, false, false);
      } catch {
        this.settleGate(gate, false, false);
      }
    });
  }

  remigrateSessionGates(sessionId: string, popup: { isDestroyed(): boolean; webContents: WebContents }): void {
    if (popup.isDestroyed() || popup.webContents.isDestroyed()) return;
    this.attachPopupGoneWatch(sessionId, popup.webContents);
    for (const gate of this.pendingGates.values()) {
      if (gate.sessionId !== sessionId || gate.settled) continue;
      try {
        if (this.env.sendPopupGateAsk) this.env.sendPopupGateAsk(popup, gate.payload);
        else sendToRenderer(popup as BrowserWindow, IPC.webSendGatePopupAsk, gate.payload, { mode: 'ordered-stream' });
      } catch { /* ignore */ }
    }
  }

  answerSendGate(gateId: string, ok: boolean, sender: WebContents | undefined): void {
    const gate = this.pendingGates.get(gateId);
    if (!gate) return;
    if (!sender || !assertPopupOf(this.env.authContext(), sender, gate.sessionId, IPC.webSendGatePopupAnswer)) {
      return;
    }
    this.settleGate(gate, ok, true);
  }

  cancelSession(sessionId: string): void {
    for (const gate of Array.from(this.pendingGates.values())) {
      if (gate.sessionId === sessionId) this.settleGate(gate, false, true);
    }
    for (const entry of Array.from(this.inFlight.values())) {
      if (entry.sessionId === sessionId) {
        this.settleAction(entry, { requestId: entry.requestId, outcome: 'cancelled' });
        this.notifyMainCancel(sessionId, entry.requestId);
      }
    }
  }

  dispose(): void {
    for (const gate of Array.from(this.pendingGates.values())) {
      this.settleGate(gate, false, false);
    }
    for (const entry of Array.from(this.inFlight.values())) {
      this.settleAction(entry, { requestId: entry.requestId, outcome: 'failed' });
    }
    this.completed.clear();
  }
}
