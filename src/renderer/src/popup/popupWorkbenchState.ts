/**
 * popupWorkbenchState — 弹出窗工作台状态与布局协调器（零 chatStore/airspaceStore 依赖）。
 *
 * 管理：
 *  - T1 安全区 Chrome Toast 状态与错误详情侧栏展开；
 *  - 书签模态 / 复核 / 底部抽屉的停靠槽尺寸计算与 IPC 上报（绝不 0×0 隐藏网页）；
 *  - 统一的 LIFO Esc 栈（供原生 keydown 在书签 / 地址栏 / 批注前优先消费）；
 *  - 未发送草稿期间推迟语言切换刷新，避免清掉用户正在输入的内容；
 *  - 向 `Tip` 注入实时 WebContentsView CSS 矩形避让边界。
 */

import {
  POPUP_DEFAULT_BASE_CHROME_CSS_H,
  resolvePopupLayout,
} from '@shared/popupLayout';
import type {
  PopupLayoutInsets,
  WebDownloadEvent,
  WebDownloadItem,
  WebPasswordSaveAsk,
  WebPasswordSaveDecision,
  WebPopupActionKind,
  WebPopupActionOutcome,
  WebPopupActionRequest,
  WebPopupActionResponse,
  WebPopupZoomState,
  WebRecordingEvent,
  WebRecordingStep,
  WebRemoteSendGateRequest,
  WebViewState,
} from '@shared/webBrowser';
import { setTipAvoidRectProvider } from '../components/Tip';
import type {
  PopupEscTier,
  PopupEscUnregister,
  WebActionOutcome,
  WebDebugSendPayload,
  WebWorkbenchHost,
  WebWorkbenchToast,
} from '../web/host/WebWorkbenchHost';

const BOOKMARKS_BAR_EXTRA_CSS_H = 28; // matches POPUP_BOOKMARKS_BAR_H
const EMPTY_DOWNLOADS: WebDownloadItem[] = [];

export type PopupLang = 'zh' | 'en';
export type PopupRightPanel = 'none' | 'toast-detail' | 'recording-review' | 'error-review';
export type PopupBottomPanel = 'debug' | 'downloads';
export interface PopupBottomPanelState {
  open: boolean;
  heightCss: number;
}
export type PopupBookmarkModalKind = 'form' | 'manager' | null;

export interface PopupToastItem {
  id: number;
  message: string;
  kind: 'info' | 'warn' | 'error' | 'loading';
  detail?: string;
  actionLabel?: string;
  onAction?: () => void;
}

export interface PopupWorkbenchSnapshot {
  sessionId: string;
  lang: PopupLang;
  webView: WebViewState | undefined;
  downloads: WebDownloadItem[];
  toast: PopupToastItem | null;
  toastDetail: { message: string; kind: 'info' | 'warn' | 'error' } | null;
  rightPanel: PopupRightPanel;
  bottomPanels: Record<PopupBottomPanel, PopupBottomPanelState>;
  bookmarkModal: PopupBookmarkModalKind;
  permissionOpen: boolean;
  remoteSendGate: WebRemoteSendGateRequest | null;
  passwordAsk: WebPasswordSaveAsk | null;
  recordingSteps: WebRecordingStep[];
  recordingTabId: string | null;
  recordingEpoch: number | null;
  recordingFocusNonce: number;
  recordingLoading: boolean;
  recordingError: string | null;
  errorReviewFocusNonce: number;
  barVisible: boolean;
  effectiveRightCss: number;
  effectiveBottomCss: number;
  chromeTopCss: number;
}

export class PopupWorkbenchController {
  private snap: PopupWorkbenchSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly webViewListeners = new Set<() => void>();
  private readonly downloadListeners = new Set<() => void>();
  private readonly escStack: Array<{ id: number; tier: PopupEscTier; handler: () => void }> = [];
  private readonly dirtyKeys = new Set<string>();
  private readonly seenAutoStopKeys = new Set<string>();
  private escSeq = 0;
  private toastSeq = 0;
  private toastTimer = 0;
  private pendingLocale: PopupLang | null = null;
  private onLocaleFlush: ((next: PopupLang) => void) | null = null;
  private layoutRaf = 0;
  private lastSentLayoutKey = '';
  private destroyed = false;
  private recordSnapGen = 0;
  private hasPushedWebView = false;
  private mainViewport: WebPopupZoomState | null = null;
  private activeDebugRequestId: string | null = null;

  constructor(sessionId: string, initialLang: PopupLang) {
    this.snap = {
      sessionId,
      lang: initialLang,
      webView: undefined,
      downloads: EMPTY_DOWNLOADS,
      toast: null,
      toastDetail: null,
      rightPanel: 'none',
      bottomPanels: {
        debug: { open: false, heightCss: 260 },
        downloads: { open: false, heightCss: 240 },
      },
      bookmarkModal: null,
      permissionOpen: false,
      remoteSendGate: null,
      passwordAsk: null,
      recordingSteps: [],
      recordingTabId: null,
      recordingEpoch: null,
      recordingFocusNonce: 0,
      recordingLoading: false,
      recordingError: null,
      errorReviewFocusNonce: 0,
      barVisible: true,
      effectiveRightCss: 0,
      effectiveBottomCss: 0,
      chromeTopCss: POPUP_DEFAULT_BASE_CHROME_CSS_H + BOOKMARKS_BAR_EXTRA_CSS_H,
    };
  }

  getSnapshot = (): PopupWorkbenchSnapshot => this.snap;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(): void {
    for (const l of Array.from(this.listeners)) l();
  }

  private patch(partial: Partial<PopupWorkbenchSnapshot>): void {
    this.snap = { ...this.snap, ...partial };
    this.emit();
  }

  initLayoutBridge(onLocaleFlush: (next: PopupLang) => void): () => void {
    this.onLocaleFlush = onLocaleFlush;
    setTipAvoidRectProvider(() => {
      const s = this.snap;
      const vp = this.mainViewport;
      const z = vp && vp.zoom > 0 ? vp.zoom : 1;
      const winW = vp && vp.contentWidthDip > 0 ? vp.contentWidthDip / z : (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280);
      const winH = vp && vp.contentHeightDip > 0 ? vp.contentHeightDip / z : (typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800);
      const right = Math.max(1, winW - s.effectiveRightCss);
      const bottom = Math.max(s.chromeTopCss + 1, winH - s.effectiveBottomCss);
      return { left: 0, top: s.chromeTopCss, right, bottom };
    });
    const onResize = (): void => {
      if (this.mainViewport) {
        this.mainViewport = { ...this.mainViewport, contentWidthDip: 0, contentHeightDip: 0 };
      }
      this.scheduleLayoutSync();
    };
    if (typeof window !== 'undefined') window.addEventListener('resize', onResize);
    const offZoom = window.cyberslots?.onWebZoom?.((state) => {
      this.mainViewport = state;
      this.syncLayoutNow();
    });
    this.syncLayoutNow();
    return () => {
      this.destroyed = true;
      setTipAvoidRectProvider(null);
      if (typeof window !== 'undefined') window.removeEventListener('resize', onResize);
      offZoom?.();
      if (this.layoutRaf) window.cancelAnimationFrame(this.layoutRaf);
      if (this.toastTimer) window.clearTimeout(this.toastTimer);
    };
  }

  setLang(next: PopupLang): void {
    if (this.snap.lang === next) return;
    this.patch({ lang: next });
  }

  private isLocaleBlocked(): boolean {
    return (
      this.dirtyKeys.size > 0 ||
      this.snap.permissionOpen ||
      !!this.snap.passwordAsk ||
      !!this.snap.remoteSendGate ||
      this.snap.bookmarkModal !== null
    );
  }

  private maybeFlushLocale(): void {
    if (!this.isLocaleBlocked() && this.pendingLocale && this.onLocaleFlush) {
      const next = this.pendingLocale;
      this.pendingLocale = null;
      this.onLocaleFlush(next);
    }
  }

  clearPendingLocale(expected?: PopupLang): void {
    if (!expected || this.pendingLocale === expected) {
      this.pendingLocale = null;
    }
  }

  requestLocaleSwitch(next: PopupLang): boolean {
    if (this.isLocaleBlocked()) {
      this.pendingLocale = next;
      return false;
    }
    this.pendingLocale = null;
    return true;
  }

  reportDirtyDraft(key: string, dirty: boolean): void {
    if (dirty) this.dirtyKeys.add(key);
    else this.dirtyKeys.delete(key);
    this.maybeFlushLocale();
  }

  seedInitialWebView(next: WebViewState | undefined): boolean {
    if (!next || this.hasPushedWebView) return false;
    if (
      next.status !== 'off' &&
      !next.recording.active &&
      next.recording.stopReason === 'user' &&
      (next.recording.stepCount ?? 0) > 0 &&
      (next.recording.stopSeq ?? 0) > 0
    ) {
      const stopTabId = next.recording.stoppedTabId ?? next.activeTabId;
      this.seenAutoStopKeys.add(`${next.epoch ?? 0}:${stopTabId}:${next.recording.stopSeq}`);
    }
    this.setWebView(next);
    return true;
  }

  setWebView(next: WebViewState | undefined): void {
    this.hasPushedWebView = true;
    const cur = this.snap.webView;
    if (cur === next) return;
    if (
      cur &&
      cur.status !== 'off' &&
      next &&
      next.status !== 'off' &&
      (next.epoch ?? 0) > 0 &&
      (cur.epoch ?? 0) > (next.epoch ?? 0)
    ) {
      return;
    }
    const prevPanel = this.snap.rightPanel;
    const patch: Partial<PopupWorkbenchSnapshot> = { webView: next };
    const epochChanged = Boolean(
      cur && cur.status !== 'off' && next && next.status !== 'off' && (cur.epoch ?? 0) !== (next.epoch ?? 0),
    );
    const targetTabMissing = Boolean(
      prevPanel === 'recording-review' &&
        this.snap.recordingTabId &&
        Array.isArray(next?.tabs) &&
        next.tabs.length > 0 &&
        !next.tabs.some((t) => t.id === this.snap.recordingTabId),
    );

    if (!next || next.status === 'off' || next.recording.active || epochChanged || targetTabMissing) {
      this.recordSnapGen += 1;
      patch.recordingSteps = [];
      patch.recordingTabId = null;
      patch.recordingEpoch = null;
      patch.recordingLoading = false;
      patch.recordingError = null;
      if (prevPanel === 'recording-review') patch.rightPanel = 'none';
      this.dirtyKeys.delete('recording-review');
      if (!next || next.status === 'off') {
        if (this.activeDebugRequestId) {
          void window.cyberslots?.webPopupActionCancel?.(this.snap.sessionId, this.activeDebugRequestId).catch(() => undefined);
          this.activeDebugRequestId = null;
        }
        if (this.snap.passwordAsk) patch.passwordAsk = null;
        if (this.snap.permissionOpen) patch.permissionOpen = false;
        if (this.snap.remoteSendGate) patch.remoteSendGate = null;
        if (prevPanel === 'error-review') patch.rightPanel = 'none';
        if (this.snap.bottomPanels.debug.open || this.snap.bottomPanels.downloads.open) {
          patch.bottomPanels = {
            debug: { ...this.snap.bottomPanels.debug, open: false },
            downloads: { ...this.snap.bottomPanels.downloads, open: false },
          };
        }
        this.dirtyKeys.delete('error-review');
        this.dirtyKeys.delete('debug-compose');
      }
    } else if (
      prevPanel === 'recording-review' &&
      !this.snap.recordingLoading &&
      !this.snap.recordingError &&
      (next.recording.stepCount ?? 0) === 0 &&
      (!this.snap.recordingTabId || this.snap.recordingTabId === next.activeTabId)
    ) {
      patch.rightPanel = 'none';
      patch.recordingSteps = [];
      patch.recordingTabId = null;
      patch.recordingEpoch = null;
    }

    this.snap = { ...this.snap, ...patch };
    this.emit();
    for (const l of Array.from(this.webViewListeners)) l();

    const layoutAffected =
      patch.rightPanel !== undefined ||
      patch.bottomPanels !== undefined ||
      patch.passwordAsk !== undefined ||
      patch.permissionOpen !== undefined ||
      patch.remoteSendGate !== undefined;
    if (layoutAffected) {
      this.syncLayoutNow();
    }

    if (
      next &&
      next.status !== 'off' &&
      !next.recording.active &&
      next.recording.stopReason === 'user' &&
      (next.recording.stepCount ?? 0) > 0 &&
      (next.recording.stopSeq ?? 0) > 0
    ) {
      const stopTabId = next.recording.stoppedTabId ?? next.activeTabId;
      const stopKey = `${next.epoch ?? 0}:${stopTabId}:${next.recording.stopSeq}`;
      if (!this.seenAutoStopKeys.has(stopKey)) {
        this.seenAutoStopKeys.add(stopKey);
        void this.openRecordingReview(stopTabId);
      }
    }
  }

  openManualRecordingReview(): Promise<void> {
    const targetTabId = this.snap.webView?.recording.stoppedTabId ?? this.snap.webView?.activeTabId;
    return this.openRecordingReview(targetTabId);
  }

  onRecordingStep(evt: WebRecordingEvent): void {
    if (evt.sessionId !== this.snap.sessionId) return;
    if (this.snap.rightPanel !== 'recording-review') return;
    const targetEpoch = this.snap.recordingEpoch ?? this.snap.webView?.epoch;
    if (evt.epoch && targetEpoch && evt.epoch !== targetEpoch) return;
    const targetTab = this.snap.recordingTabId ?? this.snap.webView?.activeTabId;
    if (targetTab && evt.tabId && evt.tabId !== targetTab) return;
    const list = [...this.snap.recordingSteps];
    const existingIdx = list.findIndex((s) => s.id === evt.step.id);
    if (existingIdx >= 0) {
      list[existingIdx] = evt.step;
    } else {
      const idx = Math.max(0, Math.min(list.length, evt.index));
      list.splice(idx, 0, evt.step);
    }
    this.patch({ recordingSteps: list, recordingError: null });
  }

  async openRecordingReview(tabId?: string): Promise<void> {
    const gen = ++this.recordSnapGen;
    const targetTabId = tabId ?? this.snap.webView?.activeTabId ?? null;
    const reqEpoch = this.snap.webView?.epoch ?? 0;
    this.patch({
      rightPanel: 'recording-review',
      toastDetail: null,
      recordingSteps: [],
      recordingTabId: targetTabId,
      recordingEpoch: reqEpoch > 0 ? reqEpoch : null,
      recordingLoading: true,
      recordingError: null,
      recordingFocusNonce: this.snap.recordingFocusNonce + 1,
    });
    this.syncLayoutNow();
    const fn = window.cyberslots?.webRecordSnapshot;
    if (typeof fn !== 'function') {
      if (this.destroyed || this.recordSnapGen !== gen) return;
      this.patch({
        recordingLoading: false,
        recordingError: this.snap.lang === 'en' ? 'Recording snapshot API unavailable' : '录制快照接口不可用',
      });
      return;
    }
    try {
      const snap = reqEpoch > 0
        ? await fn(this.snap.sessionId, targetTabId ?? undefined, reqEpoch)
        : await fn(this.snap.sessionId, targetTabId ?? undefined);
      if (this.destroyed || this.recordSnapGen !== gen) return;
      const liveEpoch = this.snap.webView?.epoch ?? 0;
      if (reqEpoch > 0 && ((liveEpoch > 0 && liveEpoch !== reqEpoch) || (snap?.epoch && snap.epoch !== reqEpoch))) {
        this.patch({
          rightPanel: 'none',
          recordingSteps: [],
          recordingTabId: null,
          recordingEpoch: null,
          recordingLoading: false,
          recordingError: null,
        });
        this.syncLayoutNow();
        return;
      }
      if (!snap || !Array.isArray(snap.steps)) {
        // 保留复核请求态以供用户手动重试，绝不静默丢弃
        this.patch({
          recordingLoading: false,
          recordingSteps: [],
          recordingError: this.snap.lang === 'en' ? 'Failed to load recording snapshot' : '加载录制步骤失败，请重试',
        });
        return;
      }
      if (snap.steps.length === 0) {
        this.patch({
          rightPanel: 'none',
          recordingSteps: [],
          recordingTabId: snap.tabId ?? targetTabId,
          recordingEpoch: null,
          recordingLoading: false,
          recordingError: null,
        });
        this.syncLayoutNow();
        return;
      }
      this.patch({
        rightPanel: 'recording-review',
        recordingSteps: snap.steps,
        recordingTabId: snap.tabId ?? targetTabId,
        recordingEpoch: snap.epoch ?? (reqEpoch > 0 ? reqEpoch : null),
        recordingLoading: false,
        recordingError: null,
        recordingFocusNonce: this.snap.recordingFocusNonce + 1,
      });
      this.syncLayoutNow();
    } catch {
      if (this.destroyed || this.recordSnapGen !== gen) return;
      this.patch({
        recordingLoading: false,
        recordingSteps: [],
        recordingError: this.snap.lang === 'en' ? 'Failed to load recording snapshot' : '加载录制步骤失败，请重试',
      });
      this.syncLayoutNow();
    }
  }

  setDownloads(items: WebDownloadItem[]): void {
    this.snap = { ...this.snap, downloads: items };
    this.emit();
    for (const l of Array.from(this.downloadListeners)) l();
  }

  onDownloadEvent(evt: WebDownloadEvent): void {
    if (evt.sessionId !== this.snap.sessionId) return;
    let list = [...this.snap.downloads];
    if (evt.removed?.length) {
      const drop = new Set(evt.removed);
      list = list.filter((d) => !drop.has(d.id));
    }
    if (evt.item) {
      const item = evt.item;
      const idx = list.findIndex((d) => d.id === item.id);
      if (idx >= 0) list[idx] = item;
      else list.unshift(item);
    }
    this.setDownloads(list);
  }

  toggleBottomPanel(panel: PopupBottomPanel): void {
    this.setBottomPanelOpen(panel, !this.snap.bottomPanels[panel].open);
  }

  closeBottomPanel(panel: PopupBottomPanel): void {
    this.setBottomPanelOpen(panel, false);
  }

  private setBottomPanelOpen(panel: PopupBottomPanel, open: boolean): void {
    const current = this.snap.bottomPanels[panel];
    if (current.open === open) return;
    if (panel === 'debug' && !open) {
      this.dirtyKeys.delete('debug-compose');
      this.abortActiveDebugSend();
    }
    this.patch({
      bottomPanels: {
        debug: { ...this.snap.bottomPanels.debug, open: panel === 'debug' ? open : false },
        downloads: { ...this.snap.bottomPanels.downloads, open: panel === 'downloads' ? open : false },
      },
    });
    this.syncLayoutNow();
    if (panel === 'debug' && !open) this.maybeFlushLocale();
  }

  private abortActiveDebugSend(): void {
    if (!this.activeDebugRequestId) return;
    const reqId = this.activeDebugRequestId;
    this.activeDebugRequestId = null;
    void window.cyberslots?.webPopupActionCancel?.(this.snap.sessionId, reqId)?.catch(() => undefined);
  }

  setBottomPanelHeightCss(panel: PopupBottomPanel, nextHeight: number): void {
    const clamped = Math.max(160, Math.min(560, Math.round(nextHeight)));
    const current = this.snap.bottomPanels[panel];
    if (current.heightCss === clamped) return;
    this.patch({
      bottomPanels: {
        ...this.snap.bottomPanels,
        [panel]: { ...current, heightCss: clamped },
      },
    });
    this.syncLayoutNow();
  }

  setBookmarkBarVisible(visible: boolean): void {
    if (this.snap.barVisible === visible) return;
    this.patch({ barVisible: visible });
    this.scheduleLayoutSync();
  }

  setBookmarkModal(kind: PopupBookmarkModalKind): void {
    if (this.snap.bookmarkModal === kind) return;
    this.patch({ bookmarkModal: kind });
    this.syncLayoutNow();
    if (kind === null) this.maybeFlushLocale();
  }

  setPermissionOpen(open: boolean): void {
    if (this.snap.permissionOpen === open) return;
    this.patch({ permissionOpen: open });
    this.syncLayoutNow();
    if (!open) this.maybeFlushLocale();
  }

  openToastDetail(detail: { message: string; kind: 'info' | 'warn' | 'error' }): void {
    this.dismissToast();
    this.patch({ rightPanel: 'toast-detail', toastDetail: detail });
    this.syncLayoutNow();
  }

  closeRightPanel(): void {
    if (this.snap.rightPanel === 'none') return;
    this.recordSnapGen += 1;
    this.dirtyKeys.delete('recording-review');
    this.dirtyKeys.delete('error-review');
    this.patch({
      rightPanel: 'none',
      toastDetail: null,
      recordingSteps: [],
      recordingTabId: null,
      recordingEpoch: null,
      recordingLoading: false,
      recordingError: null,
    });
    this.syncLayoutNow();
    this.maybeFlushLocale();
  }

  openErrorReview(): void {
    this.recordSnapGen += 1;
    this.patch({
      rightPanel: 'error-review',
      toastDetail: null,
      errorReviewFocusNonce: this.snap.errorReviewFocusNonce + 1,
    });
    this.syncLayoutNow();
  }

  setPasswordAsk(ask: WebPasswordSaveAsk | null): void {
    if (ask && ask.sessionId && ask.sessionId !== this.snap.sessionId) return;
    if (this.snap.passwordAsk === ask) return;
    this.patch({ passwordAsk: ask });
    this.syncLayoutNow();
    if (!ask) this.maybeFlushLocale();
  }

  answerPasswordSave(decision: WebPasswordSaveDecision): void {
    const cur = this.snap.passwordAsk;
    if (!cur) return;
    this.patch({ passwordAsk: null });
    this.syncLayoutNow();
    const fn = window.cyberslots?.webPasswordSaveAnswer;
    if (typeof fn !== 'function') {
      this.maybeFlushLocale();
      return;
    }
    void fn(cur.requestId, decision)
      .then((res) => {
        if (this.destroyed) return;
        if (!res || res.ok || res.error === 'missing') {
          this.maybeFlushLocale();
          return;
        }
        const msg =
          res.error === 'unavailable' || res.error === 'disabled'
            ? this.snap.lang === 'en'
              ? 'Secure encrypted storage unavailable; password manager disabled'
              : '当前系统不支持安全加密存储，密码管理器已禁用'
            : this.snap.lang === 'en'
              ? 'Failed to save password. Please try again.'
              : '保存密码失败，请重试';
        this.showToast({ message: msg, kind: 'error' });
        if ((res.error === 'encrypt-failed' || res.error === 'persist-failed') && !this.snap.passwordAsk) {
          this.patch({ passwordAsk: cur });
          this.syncLayoutNow();
        } else {
          this.maybeFlushLocale();
        }
      })
      .catch(() => {
        if (this.destroyed) return;
        this.showToast({
          message: this.snap.lang === 'en' ? 'Failed to save password. Please try again.' : '保存密码失败，请重试',
          kind: 'error',
        });
        this.maybeFlushLocale();
      });
  }

  setRemoteSendGate(req: WebRemoteSendGateRequest | null): void {
    if (req && req.sessionId !== this.snap.sessionId) return;
    if (this.snap.remoteSendGate === req) return;
    this.patch({ remoteSendGate: req });
    this.syncLayoutNow();
    if (!req) this.maybeFlushLocale();
  }

  answerRemoteSendGate(ok: boolean): void {
    const cur = this.snap.remoteSendGate;
    if (!cur) return;
    this.patch({ remoteSendGate: null });
    this.syncLayoutNow();
    void window.cyberslots?.webSendGatePopupAnswer?.(cur.gateId, ok)?.catch(() => undefined);
    this.maybeFlushLocale();
  }

  private async invokeRelayAction(
    action: WebPopupActionKind,
    payload: Omit<WebPopupActionRequest, 'requestId' | 'sessionId' | 'action'> = {},
    explicitRequestId?: string,
  ): Promise<WebPopupActionResponse> {
    const requestId =
      explicitRequestId ??
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
    const fn = window.cyberslots?.webPopupAction;
    if (typeof fn !== 'function') return { requestId, outcome: 'failed' };
    try {
      const res = await fn({ requestId, sessionId: this.snap.sessionId, action, ...payload });
      if (res.outcome === 'tochat') {
        const msg = this.snap.lang === 'en' ? 'Added to main window input' : '已放入主窗输入框';
        const actLabel = this.snap.lang === 'en' ? 'Go' : '前往';
        this.showToast({
          message: res.message ?? msg,
          kind: 'info',
          action: {
            label: actLabel,
            onClick: () => void this.invokeRelayAction('focusMain'),
          },
        });
      } else if (res.message) {
        const actLabel = this.snap.lang === 'en' ? 'Go' : '前往';
        this.showToast({
          message: res.message,
          kind: res.toastKind ?? (res.outcome === 'failed' || res.outcome === 'archived' || res.outcome === 'blocked' ? 'error' : 'info'),
          ...(res.outcome === 'blocked'
            ? { action: { label: actLabel, onClick: () => void this.invokeRelayAction('focusMain') } }
            : {}),
        });
      } else if (res.outcome === 'failed') {
        const isDiscard = action === 'discardRecording';
        this.showToast({
          message: this.snap.lang === 'en'
            ? (isDiscard ? 'Discard failed (main window unavailable)' : 'Action failed (main window unavailable)')
            : (isDiscard ? '丢弃失败（主窗暂不可用）' : '操作失败（主窗暂不可用）'),
          kind: 'error',
        });
      }
      return res;
    } catch {
      const isDiscard = action === 'discardRecording';
      this.showToast({
        message: this.snap.lang === 'en'
          ? (isDiscard ? 'Discard failed (main window unavailable)' : 'Action failed (main window unavailable)')
          : (isDiscard ? '丢弃失败（主窗暂不可用）' : '操作失败（主窗暂不可用）'),
        kind: 'error',
      });
      return { requestId, outcome: 'failed' };
    }
  }

  showToast(opts: WebWorkbenchToast & { detail?: string }): void {
    if (typeof window !== 'undefined' && this.toastTimer) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = 0;
    }
    const kind = opts.kind ?? 'info';
    const isLong = opts.message.length > 52 || opts.message.includes('\n');
    const detail = opts.detail ?? (isLong ? opts.message : undefined);
    const id = ++this.toastSeq;
    this.patch({
      toast: {
        id,
        message: opts.message,
        kind,
        detail,
        actionLabel: opts.action?.label,
        onAction: opts.action?.onClick,
      },
    });
    const ms = kind === 'error' ? 5000 : kind === 'warn' ? 4000 : 2600;
    if (typeof window !== 'undefined') {
      this.toastTimer = window.setTimeout(() => {
        if (this.snap.toast?.id === id) this.dismissToast();
      }, ms);
    }
  }

  dismissToast(): void {
    if (typeof window !== 'undefined' && this.toastTimer) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = 0;
    }
    if (!this.snap.toast) return;
    this.patch({ toast: null });
  }

  registerPopupEsc = (handler: () => void, tier: PopupEscTier = 'panel'): PopupEscUnregister => {
    const id = ++this.escSeq;
    this.escStack.push({ id, tier, handler });
    return () => {
      const idx = this.escStack.findIndex((e) => e.id === id);
      if (idx >= 0) this.escStack.splice(idx, 1);
    };
  };

  runEscTier(tier: PopupEscTier): boolean {
    for (let i = this.escStack.length - 1; i >= 0; i -= 1) {
      const entry = this.escStack[i];
      if (entry && entry.tier === tier) {
        entry.handler();
        return true;
      }
    }
    return false;
  }

  runTopEsc(): boolean {
    if (this.runEscTier('overlay')) return true;
    if (this.runEscTier('interrupt')) return true;
    return this.runEscTier('panel');
  }

  scheduleLayoutSync(): void {
    if (this.destroyed || typeof window === 'undefined') return;
    if (this.layoutRaf) return;
    this.layoutRaf = window.requestAnimationFrame(() => {
      this.layoutRaf = 0;
      this.syncLayoutNow();
    });
  }

  syncLayoutNow(): void {
    if (this.destroyed || typeof document === 'undefined') return;
    const vp = this.mainViewport;
    const useMainDip = Boolean(vp && vp.contentWidthDip > 0 && vp.contentHeightDip > 0);
    const winW = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const winH = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800;
    const chromeTopCss =
      POPUP_DEFAULT_BASE_CHROME_CSS_H + (this.snap.barVisible ? BOOKMARKS_BAR_EXTRA_CSS_H : 0);

    let reqRight = 0;
    const refCssW = useMainDip ? vp!.contentWidthDip / (vp!.zoom > 0 ? vp!.zoom : 1) : winW;
    if (this.snap.bookmarkModal === 'manager') {
      reqRight = Math.min(540, Math.max(360, Math.round(refCssW * 0.45)));
    } else if (this.snap.bookmarkModal === 'form') {
      reqRight = 360;
    } else if (this.snap.rightPanel === 'recording-review' || this.snap.rightPanel === 'error-review') {
      reqRight = 400;
    } else if (this.snap.rightPanel === 'toast-detail') {
      reqRight = 380;
    } else if (this.snap.rightPanel !== 'none') {
      reqRight = 420;
    }
    if ((this.snap.remoteSendGate || this.snap.passwordAsk || this.snap.permissionOpen) && reqRight < 400) {
      reqRight = 400;
    }
    const reqBottom =
      (this.snap.bottomPanels.debug.open ? Math.max(160, Math.round(this.snap.bottomPanels.debug.heightCss)) : 0) +
      (this.snap.bottomPanels.downloads.open ? Math.max(160, Math.round(this.snap.bottomPanels.downloads.heightCss)) : 0);

    const sol = resolvePopupLayout({
      contentWidthDip: useMainDip ? vp!.contentWidthDip : winW,
      contentHeightDip: useMainDip ? vp!.contentHeightDip : winH,
      zoom: useMainDip && vp!.zoom > 0 ? vp!.zoom : 1,
      baseChromeCssH: chromeTopCss,
      insets: { rightCss: reqRight, bottomCss: reqBottom },
    });
    const effRight = Math.round(sol.effectiveCss.rightWidth);
    const effBottom = Math.round(sol.effectiveCss.bottomHeight);

    const docEl = document.documentElement;
    docEl.style.setProperty('--chrome-top-h', `${chromeTopCss}px`);
    docEl.style.setProperty('--right-slot-w', `${effRight}px`);
    docEl.style.setProperty('--bottom-slot-h', `${effBottom}px`);

    const rightSlot = document.getElementById('workbench-right');
    if (rightSlot) rightSlot.dataset.open = effRight > 0 ? 'true' : 'false';
    const bottomSlot = document.getElementById('workbench-bottom');
    if (bottomSlot) bottomSlot.dataset.open = effBottom > 0 ? 'true' : 'false';

    if (
      this.snap.chromeTopCss !== chromeTopCss ||
      this.snap.effectiveRightCss !== effRight ||
      this.snap.effectiveBottomCss !== effBottom
    ) {
      this.patch({
        chromeTopCss,
        effectiveRightCss: effRight,
        effectiveBottomCss: effBottom,
      });
    }

    const key = `${reqRight}:${reqBottom}`;
    if (key !== this.lastSentLayoutKey) {
      this.lastSentLayoutKey = key;
      const insets: PopupLayoutInsets = { rightCss: reqRight, bottomCss: reqBottom };
      const p = window.cyberslots?.webPopupLayoutInsets?.(this.snap.sessionId, insets);
      if (p) {
        void p.catch(() => {
          if (this.lastSentLayoutKey === key) this.lastSentLayoutKey = '';
        });
      }
    }
  }

  createHost(): WebWorkbenchHost {
    return {
      mode: 'popup',
      sessionId: this.snap.sessionId,
      getWebView: () => this.snap.webView,
      subscribeWebView: (listener) => {
        this.webViewListeners.add(listener);
        return () => { this.webViewListeners.delete(listener); };
      },
      getDownloads: () => this.snap.downloads,
      subscribeDownloads: (listener) => {
        this.downloadListeners.add(listener);
        return () => { this.downloadListeners.delete(listener); };
      },
      setDownloads: (items) => this.setDownloads(items),
      removeRecordingStep: (stepId, tabId) => {
        const tId = tabId ?? this.snap.recordingTabId ?? this.snap.webView?.activeTabId ?? undefined;
        const nextSteps = this.snap.recordingSteps.filter((s) => s.id !== stepId);
        if (nextSteps.length !== this.snap.recordingSteps.length) {
          this.patch({
            recordingSteps: nextSteps,
            ...(nextSteps.length === 0 && this.snap.rightPanel === 'recording-review'
              ? { rightPanel: 'none' as const, recordingTabId: null }
              : {}),
          });
          if (nextSteps.length === 0) this.syncLayoutNow();
        }
        const p = window.cyberslots.webRecordRemoveStep?.(this.snap.sessionId, stepId, tId);
        if (p) void p.catch(() => { void this.openRecordingReview(tId); });
      },
      moveRecordingStep: (stepId, delta, tabId) => {
        const tId = tabId ?? this.snap.recordingTabId ?? this.snap.webView?.activeTabId ?? undefined;
        const list = [...this.snap.recordingSteps];
        const i = list.findIndex((s) => s.id === stepId);
        const j = i + delta;
        const a = list[i];
        const b = list[j];
        if (a && b) {
          list[i] = b;
          list[j] = a;
          this.patch({ recordingSteps: list });
        }
        const p = window.cyberslots.webRecordMoveStep?.(this.snap.sessionId, stepId, delta, tId);
        if (p) void p.catch(() => { void this.openRecordingReview(tId); });
      },
      deliverRecording: async (mode, opts): Promise<{ cleared: boolean; outcome?: WebActionOutcome }> => {
        const tabId = opts?.tabId ?? this.snap.recordingTabId ?? this.snap.webView?.activeTabId ?? undefined;
        const epochBefore =
          opts?.epoch ??
          (this.snap.recordingEpoch && this.snap.recordingEpoch > 0
            ? this.snap.recordingEpoch
            : this.snap.webView?.epoch && this.snap.webView.epoch > 0
              ? this.snap.webView.epoch
              : undefined);
        const res = await this.invokeRelayAction('deliverRecording', {
          mode,
          tabId,
          ...(epochBefore ? { epoch: epochBefore } : {}),
          note: opts?.note,
          attachments: opts?.attachments,
          includeNetwork: opts?.includeNetwork,
        });
        const cleared = res.cleared ?? false;
        const delivered =
          cleared || res.outcome === 'sent' || res.outcome === 'queued' || res.outcome === 'tochat';
        const liveEpoch = this.snap.webView?.epoch ?? 0;
        const stillSameTab =
          (!epochBefore || liveEpoch === 0 || liveEpoch === epochBefore) &&
          (this.snap.recordingTabId ?? null) === (tabId ?? null);
        if (delivered && stillSameTab) {
          this.dirtyKeys.delete('recording-review');
          this.patch({
            recordingSteps: [],
            recordingTabId: null,
            recordingEpoch: null,
            recordingLoading: false,
            recordingError: null,
            ...(this.snap.rightPanel === 'recording-review' ? { rightPanel: 'none' as const } : {}),
          });
          this.syncLayoutNow();
          this.maybeFlushLocale();
        }
        return { cleared, outcome: res.outcome };
      },
      discardRecording: async (explicitTabId, explicitEpoch): Promise<boolean> => {
        const tabId = explicitTabId ?? this.snap.recordingTabId ?? this.snap.webView?.activeTabId ?? undefined;
        const epochBefore =
          explicitEpoch ??
          (this.snap.recordingEpoch && this.snap.recordingEpoch > 0
            ? this.snap.recordingEpoch
            : this.snap.webView?.epoch && this.snap.webView.epoch > 0
              ? this.snap.webView.epoch
              : undefined);
        const res = await this.invokeRelayAction('discardRecording', {
          tabId,
          ...(epochBefore ? { epoch: epochBefore } : {}),
        });
        const cleared =
          res.cleared ??
          (res.outcome !== 'failed' &&
            res.outcome !== 'blocked' &&
            res.outcome !== 'archived' &&
            res.outcome !== 'cancelled');
        if (!cleared) return false;
        const liveEpoch = this.snap.webView?.epoch ?? 0;
        const stillSameTab =
          (!epochBefore || liveEpoch === 0 || liveEpoch === epochBefore) &&
          (this.snap.recordingTabId ?? null) === (tabId ?? null);
        if (stillSameTab) {
          this.dirtyKeys.delete('recording-review');
          this.patch({
            recordingSteps: [],
            recordingTabId: null,
            recordingEpoch: null,
            recordingLoading: false,
            recordingError: null,
            ...(this.snap.rightPanel === 'recording-review' ? { rightPanel: 'none' as const } : {}),
          });
          this.syncLayoutNow();
          this.maybeFlushLocale();
        }
        return true;
      },
      sendErrorReport: async (opts) => {
        const tabId = opts?.tabId ?? this.snap.webView?.activeTabId ?? undefined;
        const epoch =
          opts?.epoch ??
          (this.snap.webView?.epoch && this.snap.webView.epoch > 0 ? this.snap.webView.epoch : undefined);
        const res = await this.invokeRelayAction('sendErrorReport', {
          note: opts?.note,
          attachments: opts?.attachments,
          ...(tabId ? { tabId } : {}),
          ...(epoch ? { epoch } : {}),
        });
        return res.outcome === 'sent' || res.outcome === 'queued';
      },
      sendDebugReport: async (payload: WebDebugSendPayload): Promise<WebPopupActionOutcome> => {
        if (payload.shouldAbort?.()) return 'cancelled';
        const tabId = payload.tabId ?? this.snap.webView?.activeTabId ?? undefined;
        const epoch =
          payload.epoch ??
          (this.snap.webView?.epoch && this.snap.webView.epoch > 0 ? this.snap.webView.epoch : undefined);
        const requestId =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        this.abortActiveDebugSend();
        this.activeDebugRequestId = requestId;
        try {
          const res = await this.invokeRelayAction(
            'sendDebugReport',
            {
              ...(tabId ? { tabId } : {}),
              ...(epoch ? { epoch } : {}),
              attachments: payload.attachments,
              debugPayload: {
                kind: payload.kind,
                n: payload.n,
                url: payload.url,
                ownership: payload.ownership,
                hits: payload.hits,
                text: payload.text,
                webDebugCard: payload.webDebugCard,
              },
            },
            requestId,
          );
          if (res.outcome !== 'sent' && res.outcome !== 'queued' && payload.shouldAbort?.()) {
            return 'cancelled';
          }
          return res.outcome;
        } finally {
          if (this.activeDebugRequestId === requestId) this.activeDebugRequestId = null;
        }
      },
      cancelDebugSend: () => this.abortActiveDebugSend(),
      isSessionArchived: () => false,
      toast: (opts) => this.showToast(opts),
      registerPopupEsc: this.registerPopupEsc,
      reportDirtyDraft: (key, dirty) => this.reportDirtyDraft(key, dirty),
    };
  }
}
