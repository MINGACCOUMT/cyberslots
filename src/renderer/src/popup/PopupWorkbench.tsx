/**
 * PopupWorkbench — 弹出窗 React 工作台根节点（承载 T1 安全区 Toast 与停靠右侧/底部工作面）。
 *
 * 严格隔离约束（由 popup-airspace-guard 守卫）：
 *  - 零 import chatStore / airspaceStore / OverlaySurface / styles/index.css；
 *  - 浮层仅通过 createPortal 挂载到预分配的非 WCV 槽位 DOM（#popup-toast-host / #workbench-right-react），
 *    严禁 createPortal 到 document.body，严禁 fixed inset-0 与 dangerouslySetInnerHTML。
 */

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { AlertCircle, AlertTriangle, Circle, Info, RotateCw, X } from 'lucide-react';

import { WebWorkbenchHostProvider, useWorkbenchEsc } from '../web/host/WebWorkbenchHost';
import { WebSendConfirmCard } from '../components/WebSendConfirmCard';
import { WebPasswordSaveCard } from '../components/WebPasswordSaveCard';
import WebRecordingReview from '../components/WebRecordingReview';
import WebErrorReportReview from '../components/WebErrorReportReview';
import { PopupBottomWorkbench } from './PopupBottomWorkbench';
import { BrandSpinner } from '../components/brand';
import { DockedOverlay } from '../web/DockedOverlay';
import type { PopupLang, PopupWorkbenchController } from './popupWorkbenchState';

const WORKBENCH_COPY: Record<
  PopupLang,
  { details: string; detailTitle: string; close: string; recTitle: string; loading: string; retry: string }
> = {
  zh: { details: '详情', detailTitle: '提示详情', close: '关闭', recTitle: '录制复核', loading: '正在加载录制步骤…', retry: '重试' },
  en: { details: 'Details', detailTitle: 'Notice Details', close: 'Close', recTitle: 'Review Recording', loading: 'Loading recorded steps…', retry: 'Retry' },
};

function ToastIcon({ kind }: { kind: 'info' | 'warn' | 'error' | 'loading' }): JSX.Element {
  if (kind === 'error') return <AlertCircle size={13} className="shrink-0 text-err" />;
  if (kind === 'warn') return <AlertTriangle size={13} className="shrink-0 text-warn" />;
  return <Info size={13} className="shrink-0 text-accent" />;
}

function PopupRecordingFallbackPanel({
  controller,
  lang,
  loading,
  error,
  onRetry,
}: {
  controller: PopupWorkbenchController;
  lang: PopupLang;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}): JSX.Element {
  const copy = WORKBENCH_COPY[lang];
  useWorkbenchEsc(true, () => controller.closeRightPanel());
  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-panel text-ink" role="region" aria-label={copy.recTitle}>
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <Circle size={9} className="shrink-0 text-warn" fill="currentColor" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{copy.recTitle}</span>
        <button
          type="button"
          aria-label={copy.close}
          className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          onClick={() => controller.closeRightPanel()}
        >
          <X size={14} />
        </button>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-[12px] text-ink-soft">
        {loading ? (
          <>
            <BrandSpinner size={18} />
            <span>{copy.loading}</span>
          </>
        ) : (
          <>
            <AlertCircle size={18} className="text-err" />
            <p className="max-w-[260px] break-words text-ink">{error}</p>
            <button
              type="button"
              className="flex items-center gap-1.5 rounded-lg border border-line bg-bg-input px-3 py-1.5 text-[12px] font-medium text-ink transition hover:bg-bg-hover"
              onClick={onRetry}
            >
              <RotateCw size={12} />
              {copy.retry}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function PopupPasswordInterruptSlot({
  controller,
  activeEsc,
  ask,
}: {
  controller: PopupWorkbenchController;
  activeEsc: boolean;
  ask: NonNullable<ReturnType<PopupWorkbenchController['getSnapshot']>['passwordAsk']>;
}): JSX.Element {
  useWorkbenchEsc(activeEsc, () => controller.answerPasswordSave('cancel'), 'interrupt');
  return (
    <div className="relative z-[42] shrink-0 border-b border-line bg-bg-panel/95 p-2.5" role="region">
      <WebPasswordSaveCard
        ask={ask}
        onAnswer={(decision) => controller.answerPasswordSave(decision)}
        docked
        className="shadow-md"
      />
    </div>
  );
}

function PopupRightDetailPanel({
  controller,
  lang,
  detail,
}: {
  controller: PopupWorkbenchController;
  lang: PopupLang;
  detail: { message: string; kind: 'info' | 'warn' | 'error' };
}): JSX.Element {
  const copy = WORKBENCH_COPY[lang];
  useWorkbenchEsc(true, () => controller.closeRightPanel());
  return (
    <div className="flex h-full flex-col bg-bg-panel text-ink" role="region" aria-label={copy.detailTitle}>
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <ToastIcon kind={detail.kind} />
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold">{copy.detailTitle}</span>
        <button
          type="button"
          aria-label={copy.close}
          className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          onClick={() => controller.closeRightPanel()}
        >
          <X size={14} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words px-3 py-3 text-[12px] leading-5 text-ink-soft scroll-quiet">
        {detail.message}
      </div>
    </div>
  );
}

function PopupWorkbenchView({
  controller,
  toastHost,
  rightHost,
  bottomHost,
}: {
  controller: PopupWorkbenchController;
  toastHost: HTMLElement | null;
  rightHost: HTMLElement | null;
  bottomHost: HTMLElement | null;
}): JSX.Element {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const host = useMemo(() => controller.createHost(), [controller]);
  const rightBgRef = useRef<HTMLDivElement | null>(null);
  const passwordSlotRef = useRef<HTMLDivElement | null>(null);
  const copy = WORKBENCH_COPY[snap.lang];
  const toast = snap.toast;

  useEffect(() => {
    const active = !!snap.remoteSendGate;
    const chromeActive = active || !!snap.permissionOpen;
    const rightTargets: Array<HTMLElement | null> = [rightBgRef.current, passwordSlotRef.current];
    const chromeTargets: Array<HTMLElement | null> = [
      document.getElementById('tabs'),
      document.getElementById('bar'),
      document.getElementById('bookmarks-bar'),
      document.getElementById('workbench-bottom'),
      document.getElementById('bm-overlay'),
    ];
    for (const el of rightTargets) {
      if (el) (el as HTMLElement & { inert?: boolean }).inert = active;
    }
    for (const el of chromeTargets) {
      if (el) (el as HTMLElement & { inert?: boolean }).inert = chromeActive;
    }
    return () => {
      for (const el of rightTargets) {
        if (el) (el as HTMLElement & { inert?: boolean }).inert = false;
      }
      for (const el of chromeTargets) {
        if (el) (el as HTMLElement & { inert?: boolean }).inert = false;
      }
    };
  }, [snap.remoteSendGate, snap.permissionOpen, snap.passwordAsk, snap.bottomTab]);

  const toastNode = toast && toastHost
    ? createPortal(
        <div
          role={toast.kind === 'error' ? 'alert' : 'status'}
          className="pop-in pointer-events-auto flex h-7 max-w-full items-center gap-2 rounded-full border border-line bg-bg-input px-3 text-[12px] text-ink shadow-md"
        >
          <ToastIcon kind={toast.kind} />
          <span className="min-w-0 truncate">{toast.message}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent transition hover:bg-bg-hover"
              onClick={() => {
                toast.onAction?.();
                controller.dismissToast();
              }}
            >
              {toast.actionLabel}
            </button>
          )}
          {toast.detail && (
            <button
              type="button"
              className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent transition hover:bg-bg-hover"
              onClick={() => controller.openToastDetail({ message: toast.detail!, kind: toast.kind === 'loading' ? 'info' : toast.kind })}
            >
              {copy.details}
            </button>
          )}
          <button
            type="button"
            aria-label={copy.close}
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            onClick={() => controller.dismissToast()}
          >
            <X size={11} />
          </button>
        </div>,
        toastHost,
      )
    : null;

  const rightNode = rightHost && (snap.rightPanel !== 'none' || !!snap.remoteSendGate || !!snap.passwordAsk)
    ? createPortal(
        <div className="flex h-full min-h-0 flex-col">
          {snap.passwordAsk && (
            <div ref={passwordSlotRef}>
              <PopupPasswordInterruptSlot
                controller={controller}
                activeEsc={!snap.remoteSendGate}
                ask={snap.passwordAsk}
              />
            </div>
          )}
          <div ref={rightBgRef} className="relative min-h-0 flex-1">
            {snap.rightPanel === 'toast-detail' && snap.toastDetail && (
              <PopupRightDetailPanel controller={controller} lang={snap.lang} detail={snap.toastDetail} />
            )}
            {snap.rightPanel === 'recording-review' && !snap.recordingLoading && snap.recordingSteps.length > 0 && (
              <WebRecordingReview
                sessionId={snap.sessionId}
                tabId={snap.recordingTabId ?? undefined}
                steps={snap.recordingSteps}
                archived={host.isSessionArchived()}
                focusNonce={snap.recordingFocusNonce}
                docked
                onClose={() => controller.closeRightPanel()}
              />
            )}
            {snap.rightPanel === 'recording-review' && (snap.recordingLoading || snap.recordingSteps.length === 0) && (
              <PopupRecordingFallbackPanel
                controller={controller}
                lang={snap.lang}
                loading={snap.recordingLoading}
                error={snap.recordingError}
                onRetry={() => void controller.openRecordingReview(snap.recordingTabId ?? undefined)}
              />
            )}
            {snap.rightPanel === 'error-review' && (
              <WebErrorReportReview
                sessionId={snap.sessionId}
                focusNonce={snap.errorReviewFocusNonce}
                docked
                onClose={() => controller.closeRightPanel()}
              />
            )}
          </div>
          <DockedOverlay
            open={!!snap.remoteSendGate}
            onClose={() => controller.answerRemoteSendGate(false)}
          >
            {snap.remoteSendGate && (
              <WebSendConfirmCard
                req={snap.remoteSendGate}
                onAnswer={(ok) => controller.answerRemoteSendGate(ok)}
                docked
              />
            )}
          </DockedOverlay>
        </div>,
        rightHost,
      )
    : null;

  const bottomNode = bottomHost && snap.bottomTab
    ? createPortal(
        <PopupBottomWorkbench
          controller={controller}
          sessionId={snap.sessionId}
          lang={snap.lang}
          activeTab={snap.bottomTab}
          heightCss={snap.effectiveBottomCss || snap.bottomHeightCss}
          debugHasError={(snap.webView?.consoleErrorCount ?? 0) + (snap.webView?.netErrorCount ?? 0) > 0}
          downloadActiveCount={snap.webView?.downloadActive ?? 0}
          downloadUnreadCount={snap.webView?.downloadUnread ?? 0}
        />,
        bottomHost,
      )
    : null;

  return (
    <WebWorkbenchHostProvider host={host}>
      {toastNode}
      {bottomNode}
      {rightNode}
    </WebWorkbenchHostProvider>
  );
}

export function mountPopupWorkbench(controller: PopupWorkbenchController): () => void {
  const mountEl = document.getElementById('workbench-react-mount');
  const toastHost = document.getElementById('popup-toast-host');
  const rightHost = document.getElementById('workbench-right-react');
  const bottomHost = document.getElementById('workbench-bottom');
  if (!mountEl) return () => undefined;
  const root: Root = createRoot(mountEl);
  root.render(
    <PopupWorkbenchView
      controller={controller}
      toastHost={toastHost}
      rightHost={rightHost}
      bottomHost={bottomHost}
    />,
  );
  return () => root.unmount();
}
