import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react';

import { sliceRecentTurns, type TurnSliceResult } from '@shared/turnSlice';
import type { UnifiedMessage } from '@shared/types';
import { useStickToBottom } from '../../hooks/useStickToBottom';
import { useT } from '../../i18n';
import { BrandSpinner } from '../brand';
import { StreamNavigateContext } from '../stream/StreamFoldContext';
import { StreamViewport } from '../stream/StreamViewport';
import {
  applyPrependSnapshot,
  capturePrependSnapshot,
  findScrollableAncestor,
  isPrependedMessages,
  type PrependSnapshot,
} from './prependScrollAnchor';

/** 接近顶部自动续加载的默认触发阈值下限（px）。 */
const TOP_LOAD_MIN_PX = 80;
/** 接近顶部自动续加载的触发阈值上限（px）。 */
const TOP_LOAD_MAX_PX = 160;
const LOAD_EARLIER_RETRY_BASE_MS = 900;
const LOAD_EARLIER_RETRY_MAX_MS = 8_000;

function topPrefetchThresholdPx(el: HTMLElement): number {
  if (el.clientHeight <= 0) return TOP_LOAD_MIN_PX;
  return Math.min(TOP_LOAD_MAX_PX, Math.max(TOP_LOAD_MIN_PX, Math.round(el.clientHeight * 0.35)));
}

interface PrependAnchorGuardProps {
  enabled: boolean;
  sessionId: string;
  messages: readonly UnifiedMessage[];
  scrollRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  onAfterPrepend: (wasNotScrollable: boolean) => void;
  children: ReactNode;
}

/** 在 React 提交头部前插 DOM 前抓拍锚点行位置，提交后同帧归位避免阅读位置跳变。 */
class PrependAnchorGuard extends Component<PrependAnchorGuardProps> {
  override getSnapshotBeforeUpdate(prevProps: PrependAnchorGuardProps): PrependSnapshot | null {
    if (
      !this.props.enabled ||
      prevProps.sessionId !== this.props.sessionId ||
      !isPrependedMessages(prevProps.messages, this.props.messages)
    ) {
      return null;
    }
    return capturePrependSnapshot(this.props.scrollRef.current, this.props.contentRef.current);
  }

  override componentDidUpdate(
    _prevProps: PrependAnchorGuardProps,
    _prevState: unknown,
    snapshot: PrependSnapshot | null,
  ): void {
    if (!snapshot) return;
    const result = applyPrependSnapshot(
      this.props.scrollRef.current,
      this.props.contentRef.current,
      snapshot,
    );
    if (result.applied) {
      this.props.onAfterPrepend(result.wasNotScrollable);
    }
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

export interface SessionStreamBodyProps {
  sessionId: string;
  messages: UnifiedMessage[];
  /** 流区宿主语义档：'mission-card' 实况网格紧凑卡片；'mission-zoom' 对齐详情弹窗内嵌输入框/TopRails 列边界。 */
  surface: 'mission-card' | 'mission-zoom';
  maxTurns?: number;
  fetchTurnCosts?: boolean;
  disableTranscriptHost?: boolean;
  suppressPermissionSheet?: boolean;
  hidePermissionSheet?: boolean;
  onNavigateToSession?: (sessionId: string) => void;
  onOpenQuickZoom?: () => void;
  /** 滚到卡片顶部或点击顶部提示时在卡内原地续加载更早轮次；返回 false 记入退避冷却。 */
  onLoadEarlier?: (trigger: 'scroll' | 'manual') => Promise<boolean | void> | void;
  loadingEarlier?: boolean;
  earlierError?: string;
  emptyText?: string;
  emptyAction?: ReactNode;
  /** 替换默认空态占位（供 Quick Zoom 复用 ChatStreamEmptyState）。 */
  emptyContent?: ReactNode;
  omittedTurnsOverride?: number | null;
  hasEarlierOverride?: boolean;
  footerOverlay?: ReactNode;
  className?: string;
}

/**
 * SessionStreamBody — 总控台实况卡片与 Quick Zoom 弹窗共用的流式消息壳。
 *
 * 复用桌面唯一 `useStickToBottom` 与 `MessageList`：
 * - 按闭合 `turn_end` 边界切片（`sliceRecentTurns`）并用 `useMemo` 保持引用稳定；
 * - 滚动容器刻意不挂 `data-chat-scroll`，隔离全局 ChatView 的 Esc 焦点乒乓；
 * - 支持卡内滚到顶部自动续加载更早轮次与前插锚点零跳变归位；
 * - 注入 `StreamNavigateContext`，使流内文件/变更/链接在点击预览前先切回完整会话。
 */
export function SessionStreamBody({
  sessionId,
  messages,
  surface,
  maxTurns,
  fetchTurnCosts = true,
  disableTranscriptHost = true,
  suppressPermissionSheet = false,
  hidePermissionSheet = false,
  onNavigateToSession,
  onOpenQuickZoom,
  onLoadEarlier,
  loadingEarlier = false,
  earlierError,
  emptyText,
  emptyAction,
  emptyContent,
  omittedTurnsOverride,
  hasEarlierOverride,
  footerOverlay,
  className,
}: SessionStreamBodyProps): JSX.Element {
  const t = useT();

  const sliced = useMemo<TurnSliceResult>(
    () =>
      maxTurns != null
        ? sliceRecentTurns(messages, maxTurns)
        : { messages, omittedCount: 0, omittedTurns: 0 },
    [messages, maxTurns],
  );

  // resetKey 仅取 sessionId：卡内续加载递增 maxTurns 时不得被 useStickToBottom 误判为切换会话而重置到底部。
  const stick = useStickToBottom(sliced.messages, sessionId);
  const stickInterruptRef = useRef(stick.interrupt);
  stickInterruptRef.current = stick.interrupt;
  const stickAckPrependRef = useRef(stick.acknowledgePrependScroll);
  stickAckPrependRef.current = stick.acknowledgePrependScroll;

  const effectiveOmittedTurns =
    omittedTurnsOverride === undefined
      ? sliced.omittedTurns
      : omittedTurnsOverride === null
        ? null
        : omittedTurnsOverride + sliced.omittedTurns;
  const hasMoreEarlier =
    (effectiveOmittedTurns != null && effectiveOmittedTurns > 0) ||
    Boolean(hasEarlierOverride) ||
    sliced.omittedTurns > 0;
  const showEarlierHint = hasMoreEarlier || loadingEarlier || Boolean(earlierError);
  const earlierHintLabel = loadingEarlier
    ? t('mcLoadingEarlier')
    : earlierError
      ? t('mcLoadEarlierFailed')
      : onLoadEarlier
        ? effectiveOmittedTurns != null && effectiveOmittedTurns > 0
          ? t('mcLoadEarlierTurnsHint', { n: effectiveOmittedTurns })
          : t('mcLoadEarlierHint')
        : effectiveOmittedTurns != null && effectiveOmittedTurns > 0
          ? t('mcOmittedTurnsHint', { n: effectiveOmittedTurns })
          : t('mcOmittedEarlierHint');

  const hasEarlierRef = useRef(hasMoreEarlier);
  hasEarlierRef.current = hasMoreEarlier;
  const loadingEarlierRef = useRef(loadingEarlier);
  loadingEarlierRef.current = loadingEarlier;
  const onLoadEarlierRef = useRef(onLoadEarlier);
  onLoadEarlierRef.current = onLoadEarlier;
  const triggerLockRef = useRef(false);
  const failStreakRef = useRef(0);
  const cooldownUntilRef = useRef(0);
  const prevScrollTopRef = useRef<number | null>(null);
  const programmaticTopRef = useRef<number | null>(null);

  const clearRetry = useCallback((): void => {
    failStreakRef.current = 0;
    cooldownUntilRef.current = 0;
  }, []);

  useLayoutEffect(() => {
    prevScrollTopRef.current = stick.scrollRef.current?.scrollTop ?? null;
    programmaticTopRef.current = null;
    triggerLockRef.current = false;
    clearRetry();
  }, [sessionId, stick.scrollRef, clearRetry]);

  const triggerLoadEarlier = useCallback(
    (trigger: 'scroll' | 'manual'): void => {
      const fn = onLoadEarlierRef.current;
      if (!fn || !hasEarlierRef.current || loadingEarlierRef.current || triggerLockRef.current) return;
      if (trigger === 'manual') {
        clearRetry();
      } else if (performance.now() < cooldownUntilRef.current) {
        return;
      }
      // 主动触顶或点击续加载：先打断自动贴底，避免前插期间 ResizeObserver 把视口强行拽回底部。
      stickInterruptRef.current();
      triggerLockRef.current = true;
      void Promise.resolve(fn(trigger))
        .then((ok) => {
          if (ok === false) {
            failStreakRef.current += 1;
            cooldownUntilRef.current =
              performance.now() +
              Math.min(LOAD_EARLIER_RETRY_MAX_MS, LOAD_EARLIER_RETRY_BASE_MS * Math.pow(2, Math.min(3, failStreakRef.current - 1)));
          } else {
            clearRetry();
          }
        })
        .catch(() => {
          failStreakRef.current += 1;
          cooldownUntilRef.current =
            performance.now() +
            Math.min(LOAD_EARLIER_RETRY_MAX_MS, LOAD_EARLIER_RETRY_BASE_MS * Math.pow(2, Math.min(3, failStreakRef.current - 1)));
        })
        .finally(() => {
          triggerLockRef.current = false;
        });
    },
    [clearRetry],
  );

  const handleAfterPrepend = useCallback(
    (wasNotScrollable: boolean): void => {
      const el = stick.scrollRef.current;
      if (el) {
        programmaticTopRef.current = el.scrollTop;
        prevScrollTopRef.current = el.scrollTop;
      }
      stickAckPrependRef.current({ wasNotScrollable });
    },
    [stick.scrollRef],
  );

  useEffect(() => {
    if (!onLoadEarlier) return;
    const el = stick.scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY >= 0 || !hasEarlierRef.current) return;
      if (el.scrollHeight > el.clientHeight + 1) {
        if (el.scrollTop <= 2 && (failStreakRef.current === 0 || e.deltaY < -2)) {
          triggerLoadEarlier('scroll');
        }
        return;
      }
      // 短卡片尚无内部滚动条时，仅当外层看板也在顶部（或无外层可滚祖先）才响应上滚续加载，避免扫过卡片误加载。
      const outer = findScrollableAncestor(el);
      if (!outer || outer.scrollTop <= 1) {
        triggerLoadEarlier('scroll');
      }
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onLoadEarlier, sessionId, stick.scrollRef, triggerLoadEarlier]);

  const handleScroll = (): void => {
    stick.onScroll();
    const el = stick.scrollRef.current;
    if (!el) return;
    const prevTop = prevScrollTopRef.current;
    const step = prevTop == null ? 0 : el.scrollTop - prevTop;
    prevScrollTopRef.current = el.scrollTop;
    const isProgrammatic =
      programmaticTopRef.current != null && Math.abs(el.scrollTop - programmaticTopRef.current) < 1;
    if (isProgrammatic) {
      programmaticTopRef.current = null;
      return;
    }
    if (!onLoadEarlierRef.current || !hasEarlierRef.current || loadingEarlierRef.current) return;
    const thresholdPx = topPrefetchThresholdPx(el);
    if (el.scrollTop > thresholdPx + 40) {
      if (failStreakRef.current > 0) clearRetry();
      return;
    }
    if (el.scrollTop > thresholdPx) return;
    const movingToTop =
      prevTop == null
        ? el.scrollHeight > el.clientHeight + 1 && el.scrollHeight - el.scrollTop - el.clientHeight >= 12
        : step < 0;
    if (!movingToTop) return;
    if (failStreakRef.current > 0 && step >= -2) return;
    triggerLoadEarlier('scroll');
  };

  const earlierHintNode = showEarlierHint ? (
    <div className="flex justify-center">
      {onLoadEarlier ? (
        <button
          type="button"
          disabled={loadingEarlier}
          data-mc-load-earlier=""
          onClick={(e) => {
            e.stopPropagation();
            triggerLoadEarlier('manual');
          }}
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition disabled:cursor-default disabled:opacity-80 ${
            earlierError
              ? 'border-err/40 bg-err/10 text-err hover:bg-err/15'
              : 'border-line/70 bg-bg-canvas/80 text-ink-faint hover:border-line hover:bg-bg-hover hover:text-ink'
          }`}
        >
          {loadingEarlier && <BrandSpinner size={11} className="shrink-0 text-accent" />}
          <span>{earlierHintLabel}</span>
        </button>
      ) : onOpenQuickZoom ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenQuickZoom();
          }}
          className="inline-flex items-center gap-1 rounded-full border border-line/70 bg-bg-canvas/80 px-2.5 py-1 text-[11px] text-ink-faint transition hover:border-line hover:bg-bg-hover hover:text-ink"
        >
          {earlierHintLabel}
        </button>
      ) : (
        <span className="inline-flex items-center rounded-full border border-line/70 bg-bg-canvas/80 px-2.5 py-1 text-[11px] text-ink-faint">
          {earlierHintLabel}
        </span>
      )}
    </div>
  ) : null;

  const resolvedEmptyContent = emptyContent ?? (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 py-6 text-center text-[12px] text-ink-faint">
      <span>{emptyText ?? t('mcEmptyLiveStream')}</span>
      {emptyAction}
    </div>
  );

  const wrapList = useCallback(
    (list: ReactNode) => (
      <PrependAnchorGuard
        enabled={Boolean(onLoadEarlier)}
        sessionId={sessionId}
        messages={sliced.messages}
        scrollRef={stick.scrollRef}
        contentRef={stick.contentRef}
        onAfterPrepend={handleAfterPrepend}
      >
        {list}
      </PrependAnchorGuard>
    ),
    [onLoadEarlier, sessionId, sliced.messages, stick.scrollRef, stick.contentRef, handleAfterPrepend],
  );

  return (
    <StreamNavigateContext.Provider value={onNavigateToSession}>
      <div className={`flex min-h-0 flex-1 flex-col ${className ?? ''}`.trim()}>
        <StreamViewport
          surface={surface}
          sessionId={sessionId}
          messages={sliced.messages}
          stick={stick}
          onScroll={handleScroll}
          scrollerStyle={onLoadEarlier ? { overflowAnchor: 'none' } : undefined}
          fetchTurnCosts={fetchTurnCosts}
          disableTranscriptHost={disableTranscriptHost}
          prependBefore={earlierHintNode}
          emptyContent={resolvedEmptyContent}
          wrapList={wrapList}
          footerOverlay={footerOverlay}
          suppressPermissionSheet={suppressPermissionSheet}
          hidePermissionSheet={hidePermissionSheet}
          permissionFallbackMessages={messages}
        />
      </div>
    </StreamNavigateContext.Provider>
  );
}

export default SessionStreamBody;
