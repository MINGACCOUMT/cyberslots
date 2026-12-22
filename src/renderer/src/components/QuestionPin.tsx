/**
 * QuestionPin — 滚动时把「当前提问」钉在消息区顶部（截图同款交互）：
 * 当某条提问气泡完全滚出视口上缘后，顶部浮出一颗右对齐的提问胶囊
 * （与用户气泡同色系，单行摘要），点击平滑回跳到该提问；下一条提问
 * 滚近顶缘时按 sticky 分组头手感把胶囊顶出去，越过顶缘后接棒换字，
 * 两者永不重叠。纯只读浮层——不改消息流布局与数据，
 * offsetTop 测量方式与 TurnRail 一致（scroller 为 relative 定位父）。
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { formatPinnedQuestionDocuments, formatPinnedQuestionSelections, isPinnableQuestion } from '@shared/questionPin';
import { escapeCssAttrValue } from '@shared/turnOutline';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import type { UnifiedMessage } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { resolveChatColumnLayout, type ChatColumnMode } from './chatColumnLayout';
import { useConversationSurfaceState } from './stream/ConversationColumnShell';
import { SURFACE_PROFILES } from './stream/conversationSurface';
import { uploadedDocumentNames } from './UserDocumentChips';

const RESIZE_THROTTLE_MS = 200;

interface QuestionOffsetEntry {
  id: string;
  text: string;
  offsetTop: number;
  offsetHeight: number;
}

function QuestionPin({
  sessionId,
  scrollRef,
  messages: messagesProp,
  columnLayout: columnLayoutProp,
  onBeforeJump,
  onJumpToTop,
}: {
  sessionId: string;
  scrollRef: React.RefObject<HTMLDivElement>;
  /** 可选显式消息源（供 SideChatPanel 传入跳过 forkSeedCount 且含 pending 的可见切片）。 */
  messages?: readonly UnifiedMessage[];
  /** 列宽几何宿主（缺省时自动读取 ConversationColumnShell；独立单测无壳时回落 chat）。 */
  columnLayout?: ChatColumnMode;
  /** 跳转前回调：置粘性打断，防止落点被在途推流（drip + ResizeObserver）拽回底部。 */
  onBeforeJump?: () => void;
  /** 可选统一滚动端口（收口到 useStickToBottom.jumpToTop，遵守契约 856）。 */
  onJumpToTop?: (top: number, behavior?: ScrollBehavior) => void;
}): JSX.Element | null {
  const t = useT();
  const { surface, isPortalReset } = useConversationSurfaceState();
  if (isPortalReset && !columnLayoutProp) {
    throw new Error(
      'QuestionPin cannot read an inherited surface across a portal boundary; wrap this portal subtree in <ConversationColumnShell>',
    );
  }
  const columnLayout: ChatColumnMode =
    columnLayoutProp ?? (surface ? SURFACE_PROFILES[surface].columnMode : 'chat');
  const storeMessages = useChatStore((s) => (messagesProp ? undefined : s.ui[sessionId]?.messages));
  const messages = messagesProp ?? storeMessages;
  const [pinned, setPinned] = useState<{ id: string; text: string } | null>(null);
  // 下一条提问逼近顶缘时把胶囊往上推出去的位移（≤0，sticky 分组头手感）。
  const [push, setPush] = useState(0);
  // 滚动条占宽 — 浮层盖在含滚动条的全宽上，而消息列在客户区内居中；
  // 右缘扣掉它才能和气泡同轴。
  const [sbw, setSbw] = useState(0);
  const pinRef = useRef<HTMLButtonElement>(null);

  // 判据（含「纯图片提问也算一问」「赛马结果不算提问」）唯一真源是 @shared/questionPin；
  // 仅当可钉住用户提问的 (id, text) 列表真正变化时才换数组引用，避免流式 assistant delta
  // 每 16ms 触发 useEffect 同步 querySelector + offsetTop 强制回流。
  const offsetTableRef = useRef<QuestionOffsetEntry[]>([]);
  const cachedMetricsRef = useRef<{ pinH: number; sbw: number }>({ pinH: 32, sbw: 0 });
  const prevUserMsgsRef = useRef<Array<Extract<UnifiedMessage, { kind: 'user' }>>>([]);
  const userMsgs = useMemo(() => {
    const next = (messages ?? []).filter(
      (m): m is Extract<UnifiedMessage, { kind: 'user' }> => isPinnableQuestion(m),
    );
    const prev = prevUserMsgsRef.current;
    if (
      prev.length === next.length &&
      prev.every(
        (p, idx) =>
          p.id === next[idx]!.id &&
          p.text === next[idx]!.text &&
          p.attachments === next[idx]!.attachments &&
          p.selections === next[idx]!.selections &&
          p.sessionLinks === next[idx]!.sessionLinks,
      )
    ) {
      return prev;
    }
    return next;
  }, [messages]);
  // 契约 856：跨渲染快照仅在提交后的 useLayoutEffect 同步（严禁 render/useMemo 期写 ref）。
  useLayoutEffect(() => {
    prevUserMsgsRef.current = userMsgs;
  }, [userMsgs]);

  // 200ms 节流重建偏移表 + 缓存 pinH/sbw（消除 rAF 滚动帧内的 querySelector 与布局回流）。
  const rebuildTable = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) {
      offsetTableRef.current = [];
      return;
    }
    const table: QuestionOffsetEntry[] = [];
    for (const m of userMsgs) {
      const node = scroller.querySelector(`[data-msg-id="${escapeCssAttrValue(m.id)}"]`);
      if (!(node instanceof HTMLElement)) continue;
      const label = formatSessionLinkPlainText(m.text, m.sessionLinks).replace(/\s+/g, ' ').trim();
      const docLabel = formatPinnedQuestionDocuments(
        uploadedDocumentNames(m.attachments),
        undefined,
        t('pinnedQuestionDocument'),
      );
      table.push({
        id: m.id,
        text: label || formatPinnedQuestionSelections(m.selections) || docLabel || t('pinnedQuestionImage'),
        offsetTop: node.offsetTop,
        offsetHeight: node.offsetHeight,
      });
    }
    offsetTableRef.current = table;
    const pinH = pinRef.current?.offsetHeight ?? cachedMetricsRef.current.pinH;
    const nextSbw = scroller.offsetWidth - scroller.clientWidth;
    cachedMetricsRef.current = { pinH: pinH > 0 ? pinH : 32, sbw: nextSbw };
    setSbw((prev) => (prev === nextSbw ? prev : nextSbw));
  }, [userMsgs, scrollRef, t]);

  const zeroRebuildCountRef = useRef(0);

  // rAF 滚动帧仅二分查偏移表（零 DOM querySelector / 零 offsetTop 强制回流）。
  const updateFromTable = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let table = offsetTableRef.current;
    // 首帧未排完版（或 jsdom 挂载后才注入 offsetTop/offsetHeight）时惰性补建；隐藏容器连续 2 帧全 0 熔断防空扫。
    if (
      table.length > 0 &&
      zeroRebuildCountRef.current < 2 &&
      table.every((e) => e.offsetTop === 0 && e.offsetHeight === 0)
    ) {
      zeroRebuildCountRef.current += 1;
      rebuildTable();
      table = offsetTableRef.current;
      if (table.some((e) => e.offsetTop !== 0 || e.offsetHeight !== 0)) {
        zeroRebuildCountRef.current = 0;
      }
    }
    // 挂载首帧 / 隐藏容器 / jsdom 尚未注入布局时全部条目为 0×0：不能把「未测量」误判为
    // 已滚出顶缘（offsetTop+offsetHeight=0 < scrollTop+8），否则会在顶部闪出幽灵提问胶囊。
    if (table.length > 0 && table.every((e) => e.offsetTop === 0 && e.offsetHeight === 0)) {
      setPinned(null);
      setPush(0);
      return;
    }
    const line = scroller.scrollTop + 8;
    let lo = 0;
    let hi = table.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const entry = table[mid]!;
      if ((entry.offsetTop !== 0 || entry.offsetHeight !== 0) && entry.offsetTop + entry.offsetHeight < line) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const cur = idx >= 0 ? { id: table[idx]!.id, text: table[idx]!.text } : null;
    const nextEntry = table[idx + 1];
    const nextTop = nextEntry ? nextEntry.offsetTop - scroller.scrollTop : undefined;
    setPinned((prev) => (prev?.id === cur?.id && prev?.text === cur?.text ? prev : cur));
    const livePinH = pinRef.current?.offsetHeight;
    if (livePinH && livePinH > 0 && Math.abs(livePinH - cachedMetricsRef.current.pinH) > 1) {
      cachedMetricsRef.current.pinH = livePinH;
    }
    const pinH = cachedMetricsRef.current.pinH;
    setPush(cur && nextTop != null ? Math.min(0, nextTop - (8 + pinH + 6)) : 0);
  }, [scrollRef, rebuildTable]);

  const update = useCallback(() => {
    zeroRebuildCountRef.current = 0;
    rebuildTable();
    updateFromTable();
  }, [rebuildTable, updateFromTable]);

  const updateRef = useRef(update);
  updateRef.current = update;
  const updateFromTableRef = useRef(updateFromTable);
  updateFromTableRef.current = updateFromTable;

  // 滚动（rAF 查表）+ 内容高度变化（200ms 节流重建偏移表）+ 换会话强制重建。
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let raf = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const runScrollRaf = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => updateFromTableRef.current());
    };
    const runResize = (): void => {
      if (resizeTimer !== undefined) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = undefined;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => updateRef.current());
      }, RESIZE_THROTTLE_MS);
    };
    updateRef.current();
    scroller.addEventListener('scroll', runScrollRaf, { passive: true });
    const content = scroller.firstElementChild;
    const ro = new ResizeObserver(runResize);
    if (content) ro.observe(content);
    return () => {
      scroller.removeEventListener('scroll', runScrollRaf);
      ro.disconnect();
      cancelAnimationFrame(raf);
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    };
  }, [scrollRef, sessionId]);

  // 消息增删（新提问/回退截断）立即重建偏移表并重算，不等下一次滚动。
  useEffect(() => {
    updateRef.current();
  }, [userMsgs]);

  // 胶囊挂载/换文案后刷新 cachedMetricsRef.pinH（不阻塞滚动热路径）。
  useLayoutEffect(() => {
    const h = pinRef.current?.offsetHeight;
    if (h && h > 0) cachedMetricsRef.current.pinH = h;
  }, [pinned?.id, pinned?.text]);

  if (!pinned) return null;

  const jump = (): void => {
    const scroller = scrollRef.current;
    const node = scroller?.querySelector(`[data-msg-id="${escapeCssAttrValue(pinned.id)}"]`);
    if (scroller && node instanceof HTMLElement) {
      const top = Math.max(0, node.offsetTop - 14);
      if (onJumpToTop) {
        onJumpToTop(top, 'smooth');
      } else {
        // 先打断跟随再跳：回看本轮提问是「用户明确要看历史」的意图，落点不得被拽回。
        onBeforeJump?.();
        scroller.scrollTo({ top, behavior: 'smooth' });
      }
    }
  };

  const layout = resolveChatColumnLayout(columnLayout);

  return (
    // 与消息列同轴：外层 scrollOverlayGutter + right: sbw 与 scrollRef 客户区包络完全同构，
    // 内层 contentColumn 与 contentRef 完全同构，宽/窄列及 Quick Zoom 下胶囊右缘均严格对齐用户气泡右缘。
    // overflow-hidden 裁掉上推时露出顶缘的部分（推出 = 滑出视口）。
    <div data-question-pin="" style={{ right: sbw }} className={`pointer-events-none absolute left-0 top-0 z-10 flex justify-center overflow-hidden ${layout.scrollOverlayGutter}`}>
      {/* push===0（常态钉住）不输出 transform——常驻 transform 会让胶囊进合成层、
          文字丢 LCD 亚像素抗锯齿发虚（dpr=1）；上推接棒是瞬态，保留 transform 并取整
          （scrollTop/offsetTop 本即整数，round 仅防平滑滚动中途的分数位移残影）。 */}
      <div
        className={`flex justify-end ${layout.contentColumn}`}
        style={push ? { transform: `translateY(${Math.round(push)}px)` } : undefined}
      >
        <button
          key={pinned.id}
          ref={pinRef}
          onClick={jump}
          title={t('pinnedQuestionJump')}
          // 被上推时关掉入场动画（question-pin）——接棒时 key 变化会重播
          // 「从上滑入」，与正在进行的推出位移叠加会闪跳。
          className={`${push === 0 ? 'question-pin ' : ''}pointer-events-auto mt-2 max-w-[80%] truncate rounded-full border border-line bg-bg-active px-4 py-1.5 text-left text-[12.5px] text-ink-soft shadow-md transition-colors hover:text-ink`}
        >
          {pinned.text}
        </button>
      </div>
    </div>
  );
}

export default memo(QuestionPin);
