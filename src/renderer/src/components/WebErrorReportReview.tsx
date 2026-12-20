/**
 * WebErrorReportReview — 「一键反馈报错」的发送前复核层。
 *
 * 为什么补这一层：报错按钮此前直接发送，用户没有机会补一句「期望是什么」，
 * 也无法把截图/设计稿贴进同一条消息。这里复用 Composer 粘贴管线与调试抽屉的
 * 复核语义：报错数据仍是主进程快照，用户确认后才过脱敏闸并发送。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Send, TriangleAlert, X } from 'lucide-react';

import type { WebErrorReport } from '@shared/webBrowser';
import { usePasteImages } from '../hooks/usePasteImages';
import { useScrollPositionRestore } from '../hooks/useScrollPositionRestore';
import { useSendKeyHandler } from '../hooks/useSendKeyHandler';
import { useT } from '../i18n';
import { Z_CLASS } from '../layers/zIndex';
import { formatShortcutText } from '../web/shortcutFormat';
import { useHostWebView, useWebWorkbenchHost, useWorkbenchEsc } from '../web/host/WebWorkbenchHost';
import {
  bumpWebSurfaceDraftRev,
  bumpWebSurfacePasteEpoch,
  getOrCreateWebTabMemory,
  getWebSurfaceDraftRev,
  getWebTabCoord,
  isSessionMemoryDeleted,
  peekWebTabMemory,
  resolveWebTabKey,
} from '../store/rightPanelMemoryStore';
import { BrandSpinner } from './brand';
import { PastedImageTray } from './PastedImageTray';

export default function WebErrorReportReview({ sessionId, focusNonce = 0, docked = false, onClose }: {
  sessionId: string;
  focusNonce?: number;
  docked?: boolean;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const host = useWebWorkbenchHost(sessionId);
  const webView = useHostWebView(host);
  const { epoch, tabId } = resolveWebTabKey(webView);
  const explicitTabId = webView?.activeTabId;
  const explicitEpoch = webView?.epoch && webView.epoch > 0 ? webView.epoch : undefined;
  const initialTabMem = peekWebTabMemory(sessionId, epoch, tabId)?.errorReview;
  const [report, setReport] = useState<WebErrorReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [noteState, setNoteState] = useState(() => initialTabMem?.draft ?? '');
  const [sending, setSending] = useState(false);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const epochRef = useRef(epoch);
  epochRef.current = epoch;
  const tabRef = useRef(tabId);
  tabRef.current = tabId;
  const opGenRef = useRef(0);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useEffect(() => {
    if (focusNonce <= 0) return;
    noteInputRef.current?.focus();
  }, [focusNonce]);

  const pasteOwner = useMemo(
    () => ({
      sessionId,
      epoch,
      tabId,
      surface: 'error-review' as const,
      getPaths: () => peekWebTabMemory(sessionId, epoch, tabId)?.errorReview.pastedImagePaths ?? [],
      setPaths: (next: string[]) => {
        const m = getOrCreateWebTabMemory(sessionId, epoch, tabId);
        if (m) {
          m.errorReview.pastedImagePaths = next;
          bumpWebSurfaceDraftRev(sessionId, epoch, tabId, 'error-review');
        }
      },
    }),
    [sessionId, epoch, tabId],
  );
  const paste = usePasteImages({ owner: pasteOwner });

  const setNote = useCallback(
    (next: string): void => {
      setNoteState(next);
      const m = getOrCreateWebTabMemory(sessionId, epoch, tabId);
      if (m) m.errorReview.draft = next;
      bumpWebSurfaceDraftRev(sessionId, epoch, tabId, 'error-review');
    },
    [sessionId, epoch, tabId],
  );

  // 切会话 / 切 tab 时从对应 (epoch, tabId) 恢复备注草稿，并复位发送锁防跨 tab 假死。
  const mountedKeyRef = useRef(`${sessionId}\0${epoch}\0${tabId}`);
  useLayoutEffect(() => {
    const k = `${sessionId}\0${epoch}\0${tabId}`;
    if (mountedKeyRef.current === k) return;
    mountedKeyRef.current = k;
    opGenRef.current += 1;
    setSending(false);
    const mem = peekWebTabMemory(sessionId, epoch, tabId)?.errorReview;
    setNoteState(mem?.draft ?? '');
  }, [sessionId, epoch, tabId]);

  const dismissAndReset = useCallback((): void => {
    paste.clear();
    const m = peekWebTabMemory(sessionId, epoch, tabId);
    if (m) {
      m.errorReview.draft = '';
      m.errorReview.pastedImagePaths = [];
      m.errorReview.scrollTop = 0;
    }
    bumpWebSurfacePasteEpoch(sessionId, epoch, tabId, 'error-review');
    onClose();
  }, [paste, sessionId, epoch, tabId, onClose]);

  useWorkbenchEsc(true, () => { if (!sending) dismissAndReset(); });

  useEffect(() => {
    let alive = true;
    const targetSession = sessionId;
    const targetEpoch = epoch;
    const targetTabId = tabId;
    const coord = getWebTabCoord(targetSession, targetEpoch, targetTabId);
    const gen = coord ? ++coord.errorReportGen : 0;
    setLoading(true);
    setFailed(false);
    void (
      explicitEpoch
        ? window.cyberslots.webErrorReport(targetSession, explicitTabId, explicitEpoch)
        : explicitTabId
          ? window.cyberslots.webErrorReport(targetSession, explicitTabId)
          : window.cyberslots.webErrorReport(targetSession)
    )
      .then((next) => {
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.errorReportGen !== gen) return;
        if (!alive || sessionRef.current !== targetSession || epochRef.current !== targetEpoch || tabRef.current !== targetTabId) return;
        setReport(next);
        setLoading(false);
      })
      .catch(() => {
        if (isSessionMemoryDeleted(targetSession)) return;
        if (coord && coord.errorReportGen !== gen) return;
        if (!alive || sessionRef.current !== targetSession || epochRef.current !== targetEpoch || tabRef.current !== targetTabId) return;
        setFailed(true);
        setLoading(false);
      });
    return () => { alive = false; };
  }, [sessionId, epoch, tabId, explicitTabId, explicitEpoch]);

  const dirty = noteState.length > 0 || paste.paths.length > 0;
  useEffect(() => {
    host.reportDirtyDraft?.('error-review', dirty);
    return () => host.reportDirtyDraft?.('error-review', false);
  }, [host, dirty]);

  const savedScroll = peekWebTabMemory(sessionId, epoch, tabId)?.errorReview.scrollTop ?? null;
  const bodyScroll = useScrollPositionRestore({
    enabled: !loading,
    restoreKey: `${sessionId}\0${epoch}\0${tabId}\0${report ? 1 : 0}`,
    scrollRef: bodyScrollRef,
    savedPosition: savedScroll !== null ? { top: savedScroll } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const m = getOrCreateWebTabMemory(sessionId, epoch, tabId);
      if (m) m.errorReview.scrollTop = pos.top;
    },
  });

  const note = noteState;
  const errorCount = (report?.consoleErrors.length ?? 0) + (report?.netErrors.length ?? 0);
  const canSend = !!report && errorCount > 0 && !sending && !loading && !paste.saving;

  const submit = async (): Promise<void> => {
    if (!canSend) return;
    const targetSession = sessionId;
    const targetEpoch = epoch;
    const targetTabId = tabId;
    const opGen = ++opGenRef.current;
    const draftRev = getWebSurfaceDraftRev(targetSession, targetEpoch, targetTabId, 'error-review');
    setSending(true);
    try {
      const ok = await host.sendErrorReport({
        note: note.trim() || undefined,
        attachments: paste.paths,
        ...(explicitTabId ? { tabId: explicitTabId } : {}),
        ...(explicitEpoch ? { epoch: explicitEpoch } : {}),
      });
      if (isSessionMemoryDeleted(targetSession)) return;
      const isCurrent =
        aliveRef.current &&
        opGenRef.current === opGen &&
        sessionRef.current === targetSession &&
        epochRef.current === targetEpoch &&
        tabRef.current === targetTabId;
      // 脱敏闸取消时保留复核层与用户草稿；发送/入队成功才清理草稿与糊图并关闭。
      if (!ok) return;
      if (getWebSurfaceDraftRev(targetSession, targetEpoch, targetTabId, 'error-review') === draftRev) {
        bumpWebSurfacePasteEpoch(targetSession, targetEpoch, targetTabId, 'error-review');
        if (isCurrent) paste.clear();
        const m = peekWebTabMemory(targetSession, targetEpoch, targetTabId);
        if (m) m.errorReview = { draft: '', pastedImagePaths: [], scrollTop: 0 };
      }
      if (isCurrent) onClose();
    } finally {
      if (
        aliveRef.current &&
        opGenRef.current === opGen &&
        sessionRef.current === targetSession &&
        epochRef.current === targetEpoch &&
        tabRef.current === targetTabId
      ) {
        setSending(false);
      }
    }
  };
  const onKeyDown = useSendKeyHandler<HTMLTextAreaElement>({
    mode: 'ctrl-enter',
    onSend: () => void submit(),
  });

  return (
    <div
      className={
        docked
          ? 'flex h-full min-h-0 flex-col bg-bg-panel'
          : `absolute inset-0 ${Z_CLASS.shellPopoverBackdrop} flex items-center justify-center modal-backdrop p-3`
      }
    >
      <div
        role={docked ? 'region' : 'dialog'}
        aria-modal={docked ? undefined : 'true'}
        aria-label={t('webErrReviewTitle')}
        className={
          docked
            ? 'flex h-full min-h-0 flex-col overflow-hidden bg-bg-panel'
            : 'flex max-h-full w-[min(560px,100%)] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl'
        }
      >
        <div className="flex shrink-0 items-center gap-2 px-4 pt-3.5 pb-2">
          <TriangleAlert size={15} className="shrink-0 text-err" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-ink">{t('webErrReviewTitle')}</div>
            <div className="truncate text-[10.5px] text-ink-faint">{formatShortcutText(t('webErrReviewHint'))}</div>
          </div>
          <button
            type="button"
            aria-label={t('cancel')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
            disabled={sending}
            onClick={dismissAndReset}
          >
            <X size={15} />
          </button>
        </div>

        <div ref={bodyScrollRef} onScroll={() => bodyScroll.onScroll()} className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-ink-faint">
              <BrandSpinner size={14} />
              {t('webErrReviewLoading')}
            </div>
          ) : failed || !report ? (
            <div className="rounded-lg border border-line bg-bg-input px-3 py-3 text-[12px] text-ink-faint">
              {t('webErrReviewLoadFailed')}
            </div>
          ) : errorCount === 0 ? (
            <div className="rounded-lg border border-line bg-bg-input px-3 py-3 text-[12px] text-ink-faint">
              {t('webErrReviewEmpty')}
            </div>
          ) : (
            <div className="mb-2.5 rounded-lg border border-line bg-bg-input px-3 py-2.5">
              <div className="text-[12px] font-medium text-ink">
                {t('webErrReviewCounts', { c: report.consoleErrors.length, n: report.netErrors.length })}
              </div>
              <div className="mt-1 truncate text-[11px] text-ink-soft">
                {report.title || report.url}
              </div>
              <div className="mt-0.5 truncate text-[10.5px] text-ink-faint">
                {report.url}
              </div>
            </div>
          )}

          <textarea
            ref={noteInputRef}
            rows={3}
            value={note}
            disabled={loading || failed || errorCount === 0}
            placeholder={t('webErrReviewPlaceholder')}
            className="w-full resize-none rounded-lg border border-line bg-bg-input px-2.5 py-2 text-[12px] leading-5 text-ink outline-none focus:border-accent disabled:opacity-50"
            onChange={(e) => setNote(e.target.value)}
            onPaste={paste.paste}
            onKeyDown={onKeyDown}
          />
          <div className="mt-2">
            <PastedImageTray images={paste.images} onRemove={paste.remove} />
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 px-4 pb-3.5 pt-2">
          <button
            type="button"
            disabled={sending}
            className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
            onClick={dismissAndReset}
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            disabled={!canSend}
            className="flex items-center gap-1.5 rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
            onClick={() => void submit()}
          >
            {sending ? <BrandSpinner size={12} color="#fff" /> : <Send size={12} />}
            {t('dbgPromptSend')}
          </button>
        </div>
      </div>
    </div>
  );
}
