/**
 * useDesktopVoiceInput.ts — 桌面端语音输入（STT）状态机。
 *
 * 与移动端 `useVoiceInput` 同构的两段式状态机（复用 `@shared/sttInsert` 与 `@shared/sttProtocol`）：
 *  - provider 键控客户端持有器（切换腾讯云 / Vertex 时自动中止并重建）；
 *  - 归属会话锁 + `beforeDraftFlushRef` 原子写回（卸载或无 key 切会话时同步结算进旧会话
 *    的纯文本与有序 `draftSegments`，绝不丢字或打乱胶囊拓扑）；
 *  - stop() 进入 600–800ms 收尾冲刷窗口，窗口结束（onStopped / 兜底超时）或点击发送时
 *    由 completeVoiceFinish 一次性同步结算落框；
 *  - 录音期间实时跟踪完整选区 `{ start, end }`，结算优先使用最新光标/选区（开始快照作失焦兜底），
 *    支持选区替换与行内胶囊两侧原位插字；
 *  - 启动失败统一 abort 清理连接与麦克风。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { sentenceDedupeKey, spliceVoiceText, type TextSelection } from '@shared/sttInsert';
import { resolveLiveOptions, type VoiceClientHolder } from '@shared/sttProtocol';
import type { ChipDraftSnapshot, ChipSegment } from '../chipMarkers';
import type { ChipInputHandle } from '../components/ChipInput';
import { translate } from '../i18n';
import { createDesktopVoiceClientHolder } from '../services/stt/voiceClient';
import { useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';

export interface DesktopVoiceInputApi {
  sttActive: boolean;
  sttFinishing: boolean;
  sttReady: boolean;
  sttVolume: number;
  sttLiveText: string;
  startVoiceInput(): Promise<void>;
  stopVoiceInput(): void;
  toggleVoiceInput(): void;
  completeVoiceFinish(explicitBase?: string, opts?: { forSend?: boolean; abort?: boolean }): string;
  resetVoiceInput(): void;
  isVoiceBusy(): boolean;
}

export interface TextSelectionAnchor extends TextSelection {
  startChips?: number;
  endChips?: number;
}

export type DraftFlushInterceptor = (
  ownerSessionId: string,
  plain: string,
  snapshot: ChipDraftSnapshot | undefined,
) => { text: string; segments?: ChipDraftSnapshot } | null;

export interface UseDesktopVoiceInputOptions {
  sessionId: string;
  disabled?: boolean;
  getText(): string;
  setText(next: string): void;
  chipRef: MutableRefObject<ChipInputHandle | null>;
  /** 注入 useComposerDraft 的写回拦截器，保证卸载/无 key 切会话时语音与胶囊拓扑原子落库。 */
  beforeDraftFlushRef?: MutableRefObject<DraftFlushInterceptor | null>;
  /** 禁用态结算兜底时同步更新权威草稿快照，防止同 tick 卸载覆盖刚落库的语音文本。 */
  draftSnapshotRef?: MutableRefObject<ChipDraftSnapshot | null>;
  /** 禁用态胶囊兜底后重置恢复标记，以便解除锁定后按权威快照重建 DOM 胶囊。 */
  restoredDraftRef?: MutableRefObject<boolean>;
}

/** 把语音识别文本按纯文本选区坐标原位拼入有序 ChipDraftSnapshot，完整保留所有胶囊顺序与两侧落点。 */
export function spliceVoiceIntoDraftSnapshot(
  snapshot: ChipDraftSnapshot,
  selection: TextSelectionAnchor | null | undefined,
  voiceText: string,
): { text: string; segments: ChipDraftSnapshot; cursor: number; cursorChips: number } {
  const base = snapshot.text;
  const spliceRes = spliceVoiceText(base, selection, voiceText);
  if (spliceRes.text === base) {
    return {
      text: base,
      segments: snapshot,
      cursor: spliceRes.cursor,
      cursorChips: selection?.startChips ?? 0,
    };
  }

  const rawStart = selection?.start ?? base.length;
  const rawEnd = selection?.end ?? base.length;
  const validStart = Math.max(0, Math.min(Math.min(rawStart, rawEnd), base.length));
  const validEnd = Math.max(validStart, Math.min(Math.max(rawStart, rawEnd), base.length));
  const isCollapsed = validStart === validEnd;
  const startChips = selection?.startChips;
  const inserted = spliceRes.text.slice(
    validStart,
    Math.max(validStart, spliceRes.text.length - (base.length - validEnd)),
  );

  const nextSegments: ChipSegment[] = [];
  let pos = 0;
  let chipsSeen = 0;
  let insertedDone = false;
  let cursorChips = startChips ?? 0;
  const markInserted = (): void => {
    insertedDone = true;
    cursorChips = chipsSeen;
  };

  for (let idx = 0; idx < snapshot.segments.length; idx++) {
    const seg = snapshot.segments[idx]!;
    if (seg.type !== 'text') {
      const shouldInsertBeforeChip =
        !insertedDone &&
        isCollapsed &&
        pos === validStart &&
        selection != null &&
        (startChips !== undefined
          ? chipsSeen >= startChips
          : validStart < base.length);
      if (shouldInsertBeforeChip) {
        if (inserted) nextSegments.push({ type: 'text', text: inserted });
        markInserted();
      }
      nextSegments.push(seg);
      chipsSeen += 1;
      continue;
    }
    const segStart = pos;
    const segEnd = pos + seg.text.length;
    pos = segEnd;

    if (segEnd < validStart || segStart > validEnd) {
      nextSegments.push(seg);
      continue;
    }
    // 光标/选区起点落在文本末尾但锚点明确落在后面的胶囊之后：跳过本段文本，等跨过目标胶囊后再插/替换。
    if (
      !insertedDone &&
      segEnd === validStart &&
      startChips !== undefined &&
      chipsSeen < startChips
    ) {
      nextSegments.push(seg);
      continue;
    }
    // 折叠光标位于文本末尾且无胶囊边侧锚点时，若后面还有胶囊则延后到文末追加（避免尾插跑到胶囊前）。
    if (
      !insertedDone &&
      isCollapsed &&
      validStart >= base.length &&
      segEnd === validStart &&
      startChips === undefined &&
      snapshot.segments.slice(idx + 1).some((s) => s.type !== 'text')
    ) {
      nextSegments.push(seg);
      continue;
    }
    const prefix = segStart <= validStart ? seg.text.slice(0, validStart - segStart) : '';
    const suffix = segEnd >= validEnd ? seg.text.slice(validEnd - segStart) : '';
    const merged = prefix + (!insertedDone ? inserted : '') + suffix;
    if (!insertedDone) markInserted();
    if (merged) nextSegments.push({ type: 'text', text: merged });
  }

  if (!insertedDone && inserted) {
    if (validStart === 0 && selection != null && (startChips === 0 || (startChips === undefined && base.length > 0))) {
      cursorChips = 0;
      nextSegments.unshift({ type: 'text', text: inserted });
    } else {
      cursorChips = chipsSeen;
      nextSegments.push({ type: 'text', text: inserted });
    }
  }

  return {
    text: spliceRes.text,
    segments: { text: spliceRes.text, segments: nextSegments },
    cursor: spliceRes.cursor,
    cursorChips,
  };
}

function writeSessionDraftFallback(ownerSessionId: string, next: string): void {
  if (!useChatStore.getState().sessions.some((m) => m.id === ownerSessionId)) return;
  useChatStore.setState((state) => ({
    drafts: { ...state.drafts, [ownerSessionId]: next },
  }));
}

export function useDesktopVoiceInput(options: UseDesktopVoiceInputOptions): DesktopVoiceInputApi {
  const [sttActive, setSttActive] = useState(false);
  const [sttFinishing, setSttFinishing] = useState(false);
  const [sttReady, setSttReady] = useState(false);
  const [sttFinalText, setSttFinalText] = useState('');
  const [sttInterim, setSttInterim] = useState('');
  const [sttVolume, setSttVolume] = useState(0);

  const clientRef = useRef<VoiceClientHolder | null>(null);
  const epochRef = useRef(0);
  const activeRef = useRef(false);
  const finishingRef = useRef(false);
  const flushTimerRef = useRef<number | null>(null);
  const ownerSessionRef = useRef(options.sessionId);
  const lastPromotedRef = useRef('');
  const finalTextRef = useRef('');
  const interimRef = useRef('');
  const selectionRef = useRef<TextSelectionAnchor | null>(null);
  const lastBaseTextRef = useRef('');
  const mountedRef = useRef(true);

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const sttLiveText = useMemo(() => {
    return [sttFinalText.trim(), sttInterim.trim()].filter(Boolean).join(' ');
  }, [sttFinalText, sttInterim]);

  const readLiveSelection = (): TextSelectionAnchor | null => {
    const chip = optionsRef.current.chipRef.current;
    if (!chip) return null;
    if (typeof chip.selectionTextAnchor === 'function') return chip.selectionTextAnchor();
    if (typeof chip.selectionTextRange === 'function') return chip.selectionTextRange();
    const caret = chip.caretTextOffset();
    return caret !== null ? { start: caret, end: caret } : null;
  };

  const clearVoiceText = useCallback((): void => {
    setSttActive(false);
    setSttFinishing(false);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    finalTextRef.current = '';
    interimRef.current = '';
    lastPromotedRef.current = '';
  }, []);

  const resetTransient = useCallback((): void => {
    activeRef.current = false;
    finishingRef.current = false;
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    clearVoiceText();
    selectionRef.current = null;
  }, [clearVoiceText]);

  /** 卸载/切会话原子拦截：把未结算文本直接合并进目标会话的 plain 与有序 segments，避免覆盖与胶囊位移。 */
  const flushForDraftStore = useCallback<DraftFlushInterceptor>(
    (targetSessionId, plain, snapshot) => {
      if (ownerSessionRef.current !== targetSessionId) return null;
      const voiceText = [finalTextRef.current.trim(), interimRef.current.trim()]
        .filter(Boolean)
        .join(' ');
      if (!activeRef.current && !finishingRef.current && !voiceText) return null;

      epochRef.current += 1;
      activeRef.current = false;
      finishingRef.current = false;
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      clientRef.current?.abort();

      if (!voiceText) {
        clearVoiceText();
        return null;
      }

      const sel = selectionRef.current;
      clearVoiceText();
      selectionRef.current = null;

      if (snapshot && snapshot.segments.some((seg) => seg.type !== 'text')) {
        const merged = spliceVoiceIntoDraftSnapshot(snapshot, sel, voiceText);
        return { text: merged.text, segments: merged.segments };
      }
      const spliceRes = spliceVoiceText(plain, sel, voiceText);
      return {
        text: spliceRes.text,
        segments: snapshot
          ? { text: spliceRes.text, segments: spliceRes.text ? [{ type: 'text', text: spliceRes.text }] : [] }
          : undefined,
      };
    },
    [clearVoiceText],
  );

  useEffect(() => {
    const ref = options.beforeDraftFlushRef;
    if (!ref) return;
    ref.current = flushForDraftStore;
    return () => {
      if (ref.current === flushForDraftStore) ref.current = null;
    };
  }, [options.beforeDraftFlushRef, flushForDraftStore]);

  const completeVoiceFinish = useCallback(
    (explicitBase?: string, finishOpts?: { forSend?: boolean; abort?: boolean }): string => {
      epochRef.current += 1;
      const wasActive = activeRef.current;
      activeRef.current = false;
      finishingRef.current = false;
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      if (finishOpts?.abort) {
        clientRef.current?.abort();
      } else if (wasActive) {
        clientRef.current?.stop();
      }

      const voiceText = [finalTextRef.current.trim(), interimRef.current.trim()]
        .filter(Boolean)
        .join(' ');
      const ownerSessionId = ownerSessionRef.current;
      const isSameActiveSession =
        mountedRef.current && ownerSessionId === optionsRef.current.sessionId;
      const base =
        explicitBase !== undefined
          ? explicitBase
          : isSameActiveSession
            ? optionsRef.current.getText()
            : (useChatStore.getState().drafts[ownerSessionId] ?? '');
      let next = base;

      if (voiceText) {
        const liveSel = isSameActiveSession ? readLiveSelection() : null;
        const textChangedExternally =
          isSameActiveSession && explicitBase === undefined && base !== lastBaseTextRef.current;
        const fallbackSel = textChangedExternally ? null : selectionRef.current;
        const latestSelection = liveSel ?? fallbackSel;
        const chip = isSameActiveSession ? optionsRef.current.chipRef.current : null;
        const snapshot = chip?.getDraftSnapshot();
        const hasChips = Boolean(snapshot?.segments.some((seg) => seg.type !== 'text'));

        if (isSameActiveSession && hasChips && chip && snapshot && explicitBase === undefined) {
          // 统一走有序分段合并 + setSegments；宿主 disabled/archived 时兜底回写 store 与 setText，防止丢字。
          const merged = spliceVoiceIntoDraftSnapshot(snapshot, latestSelection, voiceText);
          selectionRef.current = {
            start: merged.cursor,
            end: merged.cursor,
            startChips: merged.cursorChips,
            endChips: merged.cursorChips,
          };
          const applied = chip.setSegments(merged.segments.segments, false, !finishOpts?.forSend);
          if (applied === false) {
            if (optionsRef.current.draftSnapshotRef) {
              optionsRef.current.draftSnapshotRef.current = merged.segments;
            }
            if (optionsRef.current.restoredDraftRef) {
              optionsRef.current.restoredDraftRef.current = false;
            }
            optionsRef.current.setText(merged.text);
            if (useChatStore.getState().sessions.some((m) => m.id === ownerSessionId)) {
              useChatStore.setState((state) => ({
                drafts: { ...state.drafts, [ownerSessionId]: merged.text },
                draftSegments: { ...state.draftSegments, [ownerSessionId]: merged.segments },
              }));
            }
            next = merged.text;
          } else {
            next = finishOpts?.forSend ? chip.getSerializedText() : merged.text;
            if (!finishOpts?.forSend) {
              chip.restoreCaretAtOffset(merged.cursor, merged.cursorChips);
            }
          }
        } else {
          const spliceRes = spliceVoiceText(base, latestSelection, voiceText);
          next = spliceRes.text;
          selectionRef.current = { start: spliceRes.cursor, end: spliceRes.cursor };

          if (isSameActiveSession) {
            if (optionsRef.current.disabled) {
              if (optionsRef.current.draftSnapshotRef) {
                optionsRef.current.draftSnapshotRef.current = {
                  text: next,
                  segments: next ? [{ type: 'text', text: next }] : [],
                };
              }
              writeSessionDraftFallback(ownerSessionId, next);
            }
            optionsRef.current.setText(next);
            const targetCursor = spliceRes.cursor;
            if (explicitBase === undefined && !finishOpts?.forSend && chip) {
              requestAnimationFrame(() => chip.restoreCaretAtOffset(targetCursor));
            }
          } else {
            if (!useChatStore.getState().sessions.some((m) => m.id === ownerSessionId)) {
              clearVoiceText();
              return next;
            }
            const existingSnap = useChatStore.getState().draftSegments?.[ownerSessionId];
            if (existingSnap && existingSnap.segments.some((seg) => seg.type !== 'text')) {
              const merged = spliceVoiceIntoDraftSnapshot(existingSnap, latestSelection, voiceText);
              useChatStore.setState((state) => ({
                drafts: { ...state.drafts, [ownerSessionId]: merged.text },
                draftSegments: { ...state.draftSegments, [ownerSessionId]: merged.segments },
              }));
            } else {
              writeSessionDraftFallback(ownerSessionId, next);
            }
          }
        }
      } else if (finishOpts?.forSend && isSameActiveSession && explicitBase === undefined) {
        next = optionsRef.current.chipRef.current?.getSerializedText() ?? base;
      }

      clearVoiceText();
      return next;
    },
    [clearVoiceText],
  );

  const completeVoiceFinishRef = useRef(completeVoiceFinish);
  completeVoiceFinishRef.current = completeVoiceFinish;

  const stopVoiceInput = useCallback((): void => {
    if (finishingRef.current || !activeRef.current) {
      completeVoiceFinish();
      return;
    }
    activeRef.current = false;
    finishingRef.current = true;
    setSttFinishing(true);
    clientRef.current?.stop();
    if (finishingRef.current) {
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = null;
        completeVoiceFinishRef.current();
      }, 800);
    }
  }, [completeVoiceFinish]);

  const startVoiceInput = useCallback(async (): Promise<void> => {
    if (optionsRef.current.disabled) return;
    if (activeRef.current) return;
    if (finishingRef.current || finalTextRef.current.trim() || interimRef.current.trim()) {
      completeVoiceFinish();
    }

    activeRef.current = true;
    finishingRef.current = false;
    ownerSessionRef.current = optionsRef.current.sessionId;
    lastBaseTextRef.current = optionsRef.current.getText();
    selectionRef.current = readLiveSelection();

    const liveStt = useChatStore.getState().settings?.stt;
    if (!clientRef.current) clientRef.current = createDesktopVoiceClientHolder();
    const clientInstance = clientRef.current.acquire(liveStt?.provider);
    const epoch = ++epochRef.current;

    setSttActive(true);
    setSttFinishing(false);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    finalTextRef.current = '';
    interimRef.current = '';
    lastPromotedRef.current = '';

    try {
      await clientInstance.start(
        optionsRef.current.sessionId,
        {
          onReady: () => {
            if (epoch !== epochRef.current || optionsRef.current.disabled) return;
            setSttReady(true);
          },
          onInterim: (text: string, sliceType?: number) => {
            if (epoch !== epochRef.current || optionsRef.current.disabled) return;
            if (sliceType === 0 && interimRef.current.trim()) {
              const promoted = interimRef.current.trim();
              lastPromotedRef.current = promoted;
              const prevFinal = finalTextRef.current.trim();
              const nextFinal = prevFinal ? `${prevFinal} ${promoted}` : promoted;
              finalTextRef.current = nextFinal;
              setSttFinalText(nextFinal);
            }
            if (sliceType !== 0 && !text.trim() && interimRef.current.trim()) return;
            interimRef.current = text;
            setSttInterim(text);
          },
          onFinal: (text: string) => {
            if (epoch !== epochRef.current || optionsRef.current.disabled) return;
            const trimmed = text.trim();
            if (!trimmed) return;
            const promoted = lastPromotedRef.current;
            lastPromotedRef.current = '';
            if (promoted && sentenceDedupeKey(trimmed) === sentenceDedupeKey(promoted)) return;
            const prev = finalTextRef.current.trim();
            const next = prev ? `${prev} ${trimmed}` : trimmed;
            finalTextRef.current = next;
            setSttFinalText(next);
            interimRef.current = '';
            setSttInterim('');
          },
          onVolume: (vol: number) => {
            if (epoch !== epochRef.current || optionsRef.current.disabled) return;
            setSttVolume(vol);
          },
          onError: (err: Error) => {
            if (epoch !== epochRef.current) return;
            showToast({ message: err.message || translate('sttLiveError'), kind: 'error' });
            completeVoiceFinish();
          },
          onStopped: () => {
            if (epoch !== epochRef.current) return;
            completeVoiceFinish();
          },
        },
        resolveLiveOptions(liveStt),
      );
    } catch (err) {
      if (epoch !== epochRef.current) return;
      clientRef.current?.abort();
      const msg = err instanceof Error && err.message ? err.message : translate('sttStartFailed');
      showToast({ message: msg, kind: 'error' });
      activeRef.current = false;
      finishingRef.current = false;
      clearVoiceText();
    }
  }, [clearVoiceText, completeVoiceFinish]);

  const toggleVoiceInput = useCallback((): void => {
    if (finishingRef.current) {
      completeVoiceFinish();
    } else if (activeRef.current) {
      stopVoiceInput();
    } else {
      void startVoiceInput();
    }
  }, [completeVoiceFinish, startVoiceInput, stopVoiceInput]);

  const resetVoiceInput = useCallback((): void => {
    let aborted = false;
    try {
      completeVoiceFinish(undefined, { abort: true });
      aborted = true;
    } finally {
      if (!aborted) clientRef.current?.abort();
    }
  }, [completeVoiceFinish]);

  const resetVoiceInputRef = useRef(resetVoiceInput);
  resetVoiceInputRef.current = resetVoiceInput;

  const isVoiceBusy = useCallback((): boolean => activeRef.current || finishingRef.current, []);

  // 录音期间用户若持续打字或移动光标/选区，及时刷新最新落点快照。
  useEffect(() => {
    if (!sttActive && !sttFinishing) return;
    const onSelectionChange = (): void => {
      const live = readLiveSelection();
      if (live) {
        lastBaseTextRef.current = optionsRef.current.getText();
        selectionRef.current = live;
      }
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [sttActive, sttFinishing]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    resetTransient();
    return () => {
      resetVoiceInputRef.current();
    };
  }, [options.sessionId, resetTransient]);

  useEffect(() => {
    if (options.disabled && (activeRef.current || finishingRef.current)) {
      resetVoiceInputRef.current();
    }
  }, [options.disabled]);

  return {
    sttActive,
    sttFinishing,
    sttReady,
    sttVolume,
    sttLiveText,
    startVoiceInput,
    stopVoiceInput,
    toggleVoiceInput,
    completeVoiceFinish,
    resetVoiceInput,
    isVoiceBusy,
  };
}
