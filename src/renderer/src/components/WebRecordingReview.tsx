/**
 * WebRecordingReview — 录制完成后的复核弹层（停录即弹）。
 *
 * 为什么不再放面板底条：底条会挤压 WebContentsView 视口高度，而录制期间用户的
 * 注意力与操作都在页面里（页内控制条已给计数/计时/暂停/完成）。停录后把「步骤
 * 清单 + 意图输入 + 粘贴图片」集中到复核弹层：录制只说「发生了什么」，用户补充
 * 的一句话才说「要 Agent 做什么」，确认后再决定发送 / 放入输入框 / 丢弃。
 *
 * 步骤清单仍以主进程为权威 SSOT（增删/排序同调 recordRemoveStep/recordMoveStep），
 * 交付闸（工程环境脱敏确认）与裁图脱离登记仍在 chatStore.deliverWebRecording 内完成。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Circle, Copy, Send, Trash2, X } from 'lucide-react';

import type { WebRecordingStep } from '@shared/webBrowser';
import { generatePlaywrightScript } from '@shared/webRecordingDigest';
import type { MsgKey } from '../i18n';
import { useT } from '../i18n';
import { Z_CLASS } from '../layers/zIndex';
import { usePasteImages } from '../hooks/usePasteImages';
import { useScrollPositionRestore } from '../hooks/useScrollPositionRestore';
import { useSendKeyHandler } from '../hooks/useSendKeyHandler';
import { useHostWebView, useWebWorkbenchHost, useWorkbenchEsc } from '../web/host/WebWorkbenchHost';
import {
  bumpWebSurfaceDraftRev,
  bumpWebSurfacePasteEpoch,
  getOrCreateWebTabMemory,
  getWebSurfaceDraftRev,
  isSessionMemoryDeleted,
  peekWebTabMemory,
  resolveWebTabKey,
} from '../store/rightPanelMemoryStore';
import { formatShortcutText } from '../web/shortcutFormat';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';

/** 录制动作 → i18n 键（与面板工具栏同表；弹层独立持有，避免跨组件导出内部表）。 */
const REC_ACTION_KEY: Record<WebRecordingStep['action'], MsgKey> = {
  click: 'webRecClick',
  dblclick: 'webRecDblClick',
  fill: 'webRecFill',
  select: 'webRecSelect',
  press: 'webRecPress',
  check: 'webRecCheck',
  uncheck: 'webRecUncheck',
  setInputFiles: 'webRecSetInputFiles',
  navigate: 'webRecNavigate',
};

export default function WebRecordingReview({ sessionId, tabId: propTabId, steps, archived = false, focusNonce = 0, docked = false, onClose }: {
  sessionId: string;
  tabId?: string;
  steps: WebRecordingStep[];
  archived?: boolean;
  focusNonce?: number;
  docked?: boolean;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const host = useWebWorkbenchHost(sessionId);
  const webView = useHostWebView(host);
  const resolvedTabKey = resolveWebTabKey(webView);
  const epoch = resolvedTabKey.epoch;
  const tabId = propTabId ?? resolvedTabKey.tabId;
  const explicitTabId = propTabId ?? webView?.activeTabId;
  const explicitEpoch = webView?.epoch && webView.epoch > 0 ? webView.epoch : undefined;
  const startedAt = steps[0]?.createdAt ?? 1;

  const ensureRecMem = useCallback(() => {
    const tm = getOrCreateWebTabMemory(sessionId, epoch, tabId);
    if (!tm) return null;
    if (!tm.recordingReview) {
      tm.recordingReview = {
        startedAt,
        includeNet: false,
        draft: '',
        pastedImagePaths: [],
        stepsScrollTop: 0,
      };
    }
    return tm.recordingReview;
  }, [sessionId, epoch, tabId, startedAt]);

  const initialRec = peekWebTabMemory(sessionId, epoch, tabId)?.recordingReview;
  const [noteState, setNoteState] = useState(() => initialRec?.draft ?? '');
  // 网络明细默认**不附**：它把整轮请求/响应体（脱敏后）落到本机临时文件，属于显式选择
  const [includeNetState, setIncludeNetState] = useState(() => initialRec?.includeNet ?? false);
  const [busy, setBusy] = useState<'send' | 'tochat' | 'discard' | null>(null);
  const [copiedPw, setCopiedPw] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stepsScrollRef = useRef<HTMLDivElement | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const epochRef = useRef(epoch);
  epochRef.current = epoch;
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;
  const opGenRef = useRef(0);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const pasteOwner = useMemo(
    () => ({
      sessionId,
      epoch,
      tabId,
      surface: 'recording-review' as const,
      getPaths: () => peekWebTabMemory(sessionId, epoch, tabId)?.recordingReview?.pastedImagePaths ?? [],
      setPaths: (next: string[]) => {
        if (next.length === 0 && !peekWebTabMemory(sessionId, epoch, tabId)?.recordingReview) return;
        const rec = ensureRecMem();
        if (rec) {
          rec.pastedImagePaths = next;
          bumpWebSurfaceDraftRev(sessionId, epoch, tabId, 'recording-review');
        }
      },
    }),
    [sessionId, epoch, tabId, ensureRecMem],
  );
  const paste = usePasteImages({ owner: pasteOwner });

  const setNote = useCallback((next: string): void => {
    setNoteState(next);
    const rec = ensureRecMem();
    if (rec) rec.draft = next;
    bumpWebSurfaceDraftRev(sessionId, epoch, tabId, 'recording-review');
  }, [sessionId, epoch, tabId, ensureRecMem]);

  const setIncludeNet = useCallback((next: boolean): void => {
    setIncludeNetState(next);
    const rec = ensureRecMem();
    if (rec) rec.includeNet = next;
    bumpWebSurfaceDraftRev(sessionId, epoch, tabId, 'recording-review');
  }, [sessionId, epoch, tabId, ensureRecMem]);

  const mountedKeyRef = useRef('');
  useLayoutEffect(() => {
    const nextKey = `${sessionId}\0${epoch}\0${tabId}`;
    // 复核层就位即预创建 recordingReview 桶（P1-12：直接按 Ctrl+V 贴图时不得因尚未打字/滚动而丢弃）；
    // 切换 (sessionId, epoch, tabId) 时同步载入对应 tab 的草稿与开关。
    if (steps.length > 0) ensureRecMem();
    if (mountedKeyRef.current === nextKey) return;
    mountedKeyRef.current = nextKey;
    opGenRef.current += 1;
    setBusy(null);
    const rec = peekWebTabMemory(sessionId, epoch, tabId)?.recordingReview;
    setNoteState(rec?.draft ?? '');
    setIncludeNetState(rec?.includeNet ?? false);
  }, [sessionId, epoch, tabId, steps.length, ensureRecMem]);

  // 仅由「停录弹层 / 快捷键 / 点徽标」显式新开时聚焦备注框，切回记忆态时不抢焦点。
  useEffect(() => {
    if (focusNonce <= 0) return;
    noteInputRef.current?.focus();
  }, [focusNonce]);

  const savedStepsScroll = peekWebTabMemory(sessionId, epoch, tabId)?.recordingReview?.stepsScrollTop ?? null;
  const stepsScroll = useScrollPositionRestore({
    enabled: true,
    restoreKey: `${sessionId}\0${epoch}\0${tabId}\0${steps.length}`,
    scrollRef: stepsScrollRef,
    savedPosition: savedStepsScroll !== null ? { top: savedStepsScroll } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const rec = ensureRecMem();
      if (rec) rec.stepsScrollTop = pos.top;
    },
  });

  const note = noteState;
  const includeNet = includeNetState;

  const dirty = note.length > 0 || paste.paths.length > 0;
  useEffect(() => {
    host.reportDirtyDraft?.('recording-review', dirty);
    return () => host.reportDirtyDraft?.('recording-review', false);
  }, [host, dirty]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const copyPlaywright = (): void => {
    if (steps.length === 0) return;
    const script = generatePlaywrightScript(steps);
    void navigator.clipboard?.writeText(script).catch(() => undefined);
    setCopiedPw(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedPw(false), 1800);
  };

  useWorkbenchEsc(true, () => { if (!busy) onClose(); });

  const isCurrentTarget = (s: string, e: number, tId: string): boolean =>
    aliveRef.current && sessionRef.current === s && epochRef.current === e && tabIdRef.current === tId;

  const clearDeliveredTab = (
    targetSession: string,
    targetEpoch: number,
    targetTabId: string,
    opGen: number,
    capturedDraftRev: number,
  ): void => {
    const draftUnchanged =
      getWebSurfaceDraftRev(targetSession, targetEpoch, targetTabId, 'recording-review') === capturedDraftRev;
    if (draftUnchanged) {
      bumpWebSurfacePasteEpoch(targetSession, targetEpoch, targetTabId, 'recording-review');
      const tm = peekWebTabMemory(targetSession, targetEpoch, targetTabId);
      if (tm) tm.recordingReview = null;
      if (opGenRef.current === opGen && isCurrentTarget(targetSession, targetEpoch, targetTabId)) {
        paste.clear();
        setNoteState('');
        setIncludeNetState(false);
      }
    }
    if (opGenRef.current === opGen && isCurrentTarget(targetSession, targetEpoch, targetTabId)) {
      onClose();
    }
  };

  const submit = async (mode: 'send' | 'tochat'): Promise<void> => {
    if (busy || archived || steps.length === 0 || paste.saving) return;
    const targetSession = sessionId;
    const targetEpoch = epoch;
    const targetTabId = tabId;
    const opGen = ++opGenRef.current;
    const draftRev = getWebSurfaceDraftRev(targetSession, targetEpoch, targetTabId, 'recording-review');
    setBusy(mode);
    try {
      const res = await host.deliverRecording(mode, {
        note,
        attachments: paste.paths,
        includeNetwork: includeNet,
        ...(explicitTabId ? { tabId: explicitTabId } : {}),
        ...(explicitEpoch ? { epoch: explicitEpoch } : {}),
      });
      if (isSessionMemoryDeleted(targetSession)) return;
      const delivered =
        res.cleared || res.outcome === 'sent' || res.outcome === 'queued' || res.outcome === 'tochat';
      if (delivered) {
        clearDeliveredTab(targetSession, targetEpoch, targetTabId, opGen, draftRev);
      }
    } finally {
      if (opGenRef.current === opGen && isCurrentTarget(targetSession, targetEpoch, targetTabId)) setBusy(null);
    }
  };

  const handleDiscard = async (): Promise<void> => {
    if (busy !== null) return;
    const targetSession = sessionId;
    const targetEpoch = epoch;
    const targetTabId = tabId;
    const opGen = ++opGenRef.current;
    const draftRev = getWebSurfaceDraftRev(targetSession, targetEpoch, targetTabId, 'recording-review');
    setBusy('discard');
    try {
      const cleared = await (
        explicitEpoch
          ? host.discardRecording(explicitTabId, explicitEpoch)
          : host.discardRecording(explicitTabId)
      );
      if (!cleared || isSessionMemoryDeleted(targetSession)) return;
      clearDeliveredTab(targetSession, targetEpoch, targetTabId, opGen, draftRev);
    } finally {
      if (opGenRef.current === opGen && isCurrentTarget(targetSession, targetEpoch, targetTabId)) setBusy(null);
    }
  };

  const onKeyDown = useSendKeyHandler<HTMLTextAreaElement>({
    mode: 'ctrl-enter',
    onSend: () => void submit('send'),
  });

  const shotCount = steps.filter((s) => s.thumbDataUrl).length;
  return (
    <div
      className={
        docked
          ? 'flex h-full min-h-0 flex-col bg-bg-panel'
          : `absolute inset-0 ${Z_CLASS.shellPopoverBackdrop} flex flex-col bg-bg-panel/95 backdrop-blur-sm`
      }
      role={docked ? 'region' : 'dialog'}
      aria-label={docked ? t('webRecordReviewTitle') : undefined}
      aria-modal={docked ? undefined : 'true'}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-line/60 px-3 py-2">
        <Circle size={9} className="shrink-0 text-warn" fill="currentColor" />
        <span className="shrink-0 text-[12px] font-medium text-ink">{t('webRecordReviewTitle')}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">{t('webRecordCount', { n: steps.length, m: shotCount })}</span>
        <Tip content={copiedPw ? t('webRecordCopiedPlaywright') : t('webRecordCopyPlaywright')} side="bottom">
          <button
            data-copy-playwright="true"
            className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
            disabled={steps.length === 0}
            onClick={copyPlaywright}
          >
            {copiedPw ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
          </button>
        </Tip>
        <Tip content={t('webRecordDiscard')} side="bottom">
          <button
            className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-err disabled:opacity-30"
            disabled={busy !== null}
            onClick={() => void handleDiscard()}
          >
            <Trash2 size={12} />
          </button>
        </Tip>
        <Tip content={t('webRecordKeep')} side="bottom">
          <button
            className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
            disabled={busy !== null}
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </Tip>
      </div>

      <div ref={stepsScrollRef} onScroll={() => stepsScroll.onScroll()} className="min-h-0 flex-1 divide-y divide-line/40 overflow-y-auto">
        {steps.map((s, i) => (
          <div key={s.id} className="group/step flex items-start gap-2 px-3 py-1.5">
            <span className="mt-0.5 shrink-0 rounded bg-accent/15 px-1 text-[10px] font-medium text-accent">{i + 1}</span>
            {s.thumbDataUrl && (
              <img src={s.thumbDataUrl} alt="" className="mt-0.5 h-10 w-14 shrink-0 rounded border border-line object-cover" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="shrink-0 text-[12px] font-medium text-ink">{t(REC_ACTION_KEY[s.action])}</span>
                {s.byAgent && (
                  <span className="shrink-0 rounded bg-warn/15 px-1 text-[10px] text-warn">{t('webRecordByAgent')}</span>
                )}
              </div>
              <div className="truncate font-mono text-[11px] text-ink-soft">{s.selector || s.url || ''}</div>
              <div className="truncate text-[10.5px] text-ink-faint">{s.redacted ? t('webRecordRedacted') : s.value || s.componentPath || ''}</div>
            </div>
            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover/step:opacity-100">
              <button
                className="rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                disabled={busy !== null || i === 0}
                onClick={() => host.moveRecordingStep(s.id, -1, explicitTabId)}
              >
                <ChevronUp size={13} />
              </button>
              <button
                className="rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                disabled={busy !== null || i === steps.length - 1}
                onClick={() => host.moveRecordingStep(s.id, 1, explicitTabId)}
              >
                <ChevronDown size={13} />
              </button>
              <Tip content={t('webRecordRemoveStep')}>
                <button
                  className="rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-err disabled:opacity-30"
                  disabled={busy !== null}
                  onClick={() => host.removeRecordingStep(s.id, explicitTabId)}
                >
                  <Trash2 size={13} />
                </button>
              </Tip>
            </div>
          </div>
        ))}
      </div>

      {/* mini composer：与主输入框同规格（圆角/字号/内距/按钮尺寸），pb-5 与底缘对齐，无顶部分隔线 */}
      <div className="shrink-0 px-3 pb-5 pt-2">
        <div className="relative rounded-modal border border-line/70 bg-bg-input shadow-sm transition-colors focus-within:border-accent/60">
          {paste.images.length > 0 && (
            <div className="flex flex-wrap gap-2 px-3 pb-1 pt-3">
              {paste.images.map((s) => (
                <div key={s.id} className="group/shot relative">
                  <img src={s.preview} alt="" className="h-12 w-12 rounded-md border border-line object-cover" />
                  <button
                    className="absolute -right-1 -top-1 hidden rounded-full bg-err p-0.5 text-white group-hover/shot:block"
                    onClick={() => paste.remove(s.id)}
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <label className="flex cursor-pointer items-center gap-1.5 px-3.5 pt-2 text-[11px] text-ink-soft">
            <input
              type="checkbox"
              checked={includeNet}
              disabled={busy !== null}
              onChange={(e) => setIncludeNet(e.target.checked)}
              className="h-3 w-3 accent-accent"
            />
            {t('webRecordNetDetails')}
          </label>
          <textarea
            ref={noteInputRef}
            rows={Math.min(4, Math.max(1, note.split('\n').length))}
            value={note}
            placeholder={t('webRecordNotePlaceholder')}
            className="no-scrollbar block max-h-32 min-h-[3.25rem] w-full resize-none overflow-y-auto bg-transparent px-3.5 pb-1 pt-2.5 text-body outline-none placeholder:text-ink-faint"
            onChange={(e) => setNote(e.target.value)}
            onPaste={paste.paste}
            onKeyDown={onKeyDown}
          />
          <div className="flex flex-wrap items-center justify-end gap-1.5 px-2 pb-2">
            {archived ? (
              <span className="min-w-0 truncate pl-1 text-[10.5px] text-ink-faint">
                {t('webRecordArchived')}
              </span>
            ) : null}
            <div className="flex-1" />
            <button
              className="flex shrink-0 items-center gap-1 rounded-lg border border-line/70 px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
              disabled={busy !== null || archived || paste.saving}
              onClick={() => void submit('tochat')}
            >
              {busy === 'tochat' && <BrandSpinner size={11} />}
              {t('webRecordToChat')}
            </button>
            <Tip content={formatShortcutText(`${t('webRecordSend')} (Ctrl+Enter)`)} side="top">
              <button
                className="flex shrink-0 items-center gap-1 rounded-lg bg-accent px-3 py-1 text-[12px] font-medium text-white transition hover:opacity-90 disabled:opacity-40"
                disabled={busy !== null || archived || paste.saving}
                onClick={() => void submit('send')}
              >
                {busy === 'send' ? <BrandSpinner size={11} /> : <Send size={11} />}
                {t('webRecordSend')}
              </button>
            </Tip>
          </div>
        </div>
      </div>
    </div>
  );
}
