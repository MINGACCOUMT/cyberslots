/**
 * WebPasswordSaveDialog — 主窗密码管理器「保存密码？」确认外壳（卡片实体在 WebPasswordSaveCard）。
 * - `dock`：停靠在右侧「网页」面板内 `boxRef` 上方独立 flex 槽位，挤让占位矩形但不隐藏网页（零白屏）；
 *   按层高约束保证网页至少保留 120px；Esc 仅在焦点位于本区域内时响应，不抢占对话/地址栏按键。
 * - `global`：面板不可见（切换会话/全屏叠层/赛马/收起右栏/加载故障页）时在 App 根部兜底浮动：
 *   避让右侧可见 dock 占位（极窄左栏时才走 airspace 交集兜底）；点击外部只收起成小钥匙图标，
 *   保留待保存请求供切回或点击图标再确认，直到用户显式关闭或 5 分钟过期。
 */

import { KeyRound } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

import type { WebPasswordSaveAsk, WebViewState } from '@shared/webBrowser';

import { dockRect, useAirspaceIntersection, useLayoutWake } from '../hooks/useAirspaceIntersection';
import { useSlotMaxHeightStyle } from '../hooks/useDrawerMaxHeight';
import { useEscClose } from '../hooks/useEscClose';
import { useT } from '../i18n';
import { useAirspaceStore } from '../store/airspaceStore';
import { useWebPasswordStore } from '../store/webPasswordStore';
import { Z_INDEX } from '../layers/zIndex';
import { Tip } from './Tip';
import { WebPasswordSaveCard, type WebPasswordSaveCardProps } from './WebPasswordSaveCard';

export { WebPasswordSaveCard, type WebPasswordSaveCardProps };

const DOCK_POLL_MS = 250;
const MIN_LEFT_FOR_CARD_PX = 280;
const MIN_LEFT_FOR_PILL_PX = 64;

export function shouldShowGlobalPasswordPrompt(opts: {
  pending: WebPasswordSaveAsk | null;
  activeSessionId: string | null;
  activeRaceId: string | null;
  windowOverlayOpen: boolean;
  view?: Pick<WebViewState, 'popped' | 'status'>;
  rightPanel?: { open: boolean; activeTab: string };
  hasSession: boolean;
}): boolean {
  if (!opts.pending) return false;
  const sid = opts.pending.sessionId;
  if (!sid) return true;
  if (opts.view?.popped) return false;
  const blocking =
    !opts.view ||
    opts.view.status === 'off' ||
    opts.view.status === 'crashed' ||
    opts.view.status === 'unresponsive' ||
    opts.view.status === 'error';
  const viewportHosted =
    !opts.activeRaceId &&
    opts.activeSessionId === sid &&
    !opts.windowOverlayOpen &&
    !blocking &&
    opts.rightPanel?.open === true &&
    opts.rightPanel?.activeTab === 'web' &&
    opts.hasSession;
  return !viewportHosted;
}

function hasOtherModalOverlay(): boolean {
  for (const r of useAirspaceStore.getState().reasons.values()) {
    if (r.kind === 'overlay' && r.source !== 'web.passwordAsk') return true;
  }
  return false;
}

function globalPositionStyle(dock: { left: number } | null, collapsed: boolean): CSSProperties {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
  if (collapsed) {
    const right = dock && dock.left >= MIN_LEFT_FOR_PILL_PX ? Math.max(16, vw - dock.left + 12) : 16;
    return { right };
  }
  if (dock) {
    if (dock.left >= MIN_LEFT_FOR_CARD_PX) {
      return {
        right: Math.max(16, vw - dock.left + 12),
        maxWidth: Math.min(380, dock.left - 24),
      };
    }
    return {
      left: 16,
      maxWidth: Math.max(220, vw - 32),
    };
  }
  return {
    right: 16,
    maxWidth: Math.max(240, vw - 32),
  };
}

export default function WebPasswordSaveDialog({
  anchor = 'dock',
  sessionId,
}: {
  anchor?: 'dock' | 'global';
  sessionId?: string;
}): JSX.Element | null {
  const t = useT();
  const rawPending = useWebPasswordStore((s) => s.pending);
  const pending = sessionId && rawPending?.sessionId !== sessionId ? null : rawPending;
  const answer = useWebPasswordStore((s) => s.answer);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const dockRegionRef = useRef<HTMLDivElement | null>(null);
  const [dockFocused, setDockFocused] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [expandNonce, setExpandNonce] = useState(0);
  const [dockBox, setDockBox] = useState<{ left: number } | null>(null);
  const wake = useLayoutWake();

  const otherOverlayActive = useAirspaceStore((s) => {
    for (const r of s.reasons.values()) {
      if (r.kind === 'overlay' && r.source !== 'web.passwordAsk') return true;
    }
    return false;
  });

  const dockSlotStyle = useSlotMaxHeightStyle(dockRegionRef, {
    tier: 1,
    maxRatio: 0.45,
    active: anchor === 'dock' && Boolean(pending),
  });

  // 正常情况已用 dockRect() 避开右栏；仅当极窄/放大态下真实相交时才按 popover 保护可见性。
  useAirspaceIntersection(
    boxRef,
    anchor === 'global' && Boolean(pending) && !otherOverlayActive,
    'popover',
    'web.passwordAsk',
  );

  useEffect(() => {
    setCollapsed(false);
    setDockFocused(false);
  }, [pending?.requestId, anchor]);

  useEffect(() => {
    if (!pending || otherOverlayActive) setDockFocused(false);
  }, [pending, otherOverlayActive]);

  useLayoutEffect(() => {
    if (anchor !== 'global' || !pending) {
      setDockBox(null);
      return;
    }
    const measure = (): void => {
      const r = dockRect();
      const nextLeft = r ? Math.round(r.left) : null;
      setDockBox((prev) => {
        if (nextLeft === null) return prev === null ? prev : null;
        return prev && prev.left === nextLeft ? prev : { left: nextLeft };
      });
    };
    measure();
    const timer = window.setInterval(measure, DOCK_POLL_MS);
    return () => window.clearInterval(timer);
  }, [anchor, pending, wake, collapsed]);

  const close = (): void => {
    if (hasOtherModalOverlay()) return;
    if (anchor === 'dock' && !dockRegionRef.current?.contains(document.activeElement)) return;
    answer('cancel');
  };

  const escEnabled =
    anchor === 'dock'
      ? Boolean(pending) && !otherOverlayActive && dockFocused
      : Boolean(pending) && !otherOverlayActive && !collapsed;
  useEscClose(escEnabled, close);

  useEffect(() => {
    const el = dockRegionRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (!el) return;
    const blocked = anchor === 'dock' && Boolean(pending) && otherOverlayActive;
    el.inert = blocked;
    if (blocked) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }, [anchor, pending, otherOverlayActive]);

  useEffect(() => {
    if (anchor === 'dock' || !pending || collapsed || otherOverlayActive) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (hasOtherModalOverlay()) return;
      const target = e.target;
      if (target instanceof Node && !boxRef.current?.contains(target)) {
        setCollapsed(true);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [anchor, pending, collapsed, otherOverlayActive]);

  if (!pending) return null;
  if (anchor === 'dock') {
    return (
      <div
        ref={dockRegionRef}
        role="region"
        aria-label={t('webPwSaveTitle')}
        data-web-password-dock
        data-panel-slot-tier="1"
        style={dockSlotStyle}
        onFocusCapture={() => setDockFocused(true)}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDockFocused(false);
        }}
        className="relative z-20 max-h-[45%] shrink-0 overflow-y-auto border-b border-line bg-bg-panel/95 px-2.5 py-2 scroll-quiet"
      >
        <WebPasswordSaveCard ask={pending} onAnswer={answer} docked className="shadow-sm" />
      </div>
    );
  }

  const posStyle: CSSProperties = { ...globalPositionStyle(dockBox, collapsed), zIndex: Z_INDEX.shellPopover };
  if (collapsed) {
    return (
      <div
        ref={boxRef}
        data-web-password-collapsed
        style={posStyle}
        className="fixed top-14 pop-in"
      >
        <Tip content={t('webPwSaveCollapsedTip', { origin: pending.origin })} side="bottom" align="end">
          <button
            type="button"
            aria-label={t('webPwSaveTitle')}
            onClick={() => {
              setCollapsed(false);
              setExpandNonce((n) => n + 1);
            }}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-line bg-bg-panel text-accent shadow-lg transition hover:bg-bg-hover active:scale-95"
          >
            <KeyRound size={16} />
          </button>
        </Tip>
      </div>
    );
  }

  return (
    <WebPasswordSaveCard
      ask={pending}
      onAnswer={answer}
      boxRef={boxRef}
      guardKey={expandNonce}
      style={posStyle}
      className="fixed top-14"
    />
  );
}
