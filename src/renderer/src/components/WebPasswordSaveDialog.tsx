/**
 * WebPasswordSaveDialog — 主窗密码管理器「保存密码？」确认气泡外壳（卡片实体在 WebPasswordSaveCard）。
 */

import { useEffect, useRef } from 'react';

import type { WebPasswordSaveAsk, WebViewState } from '@shared/webBrowser';

import { useEscClose } from '../hooks/useEscClose';
import { useAirspaceLayer, useAirspaceStore } from '../store/airspaceStore';
import { useWebPasswordStore } from '../store/webPasswordStore';
import { WebPasswordSaveCard, type WebPasswordSaveCardProps } from './WebPasswordSaveCard';

export { WebPasswordSaveCard, type WebPasswordSaveCardProps };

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

export default function WebPasswordSaveDialog({
  anchor = 'viewport',
  sessionId,
}: {
  anchor?: 'viewport' | 'global';
  sessionId?: string;
}): JSX.Element | null {
  const rawPending = useWebPasswordStore((s) => s.pending);
  const pending = sessionId && rawPending?.sessionId && rawPending.sessionId !== sessionId ? null : rawPending;
  const answer = useWebPasswordStore((s) => s.answer);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const otherOverlayActive = useAirspaceStore((s) => {
    for (const r of s.reasons.values()) {
      if (r.kind === 'overlay' && r.source !== 'web.passwordAsk') return true;
    }
    return false;
  });
  const close = (): void => {
    if (hasOtherModalOverlay()) return;
    answer('cancel');
  };
  useEscClose(!!pending && !otherOverlayActive, close);
  useAirspaceLayer(anchor !== 'global' && !!pending, 'overlay', 'web.passwordAsk');

  useEffect(() => {
    if (!pending || otherOverlayActive) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (hasOtherModalOverlay()) return;
      const target = e.target;
      if (target instanceof Node && !boxRef.current?.contains(target)) {
        useWebPasswordStore.getState().answer('cancel');
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [pending, otherOverlayActive]);

  if (!pending) return null;
  return (
    <WebPasswordSaveCard
      ask={pending}
      onAnswer={answer}
      boxRef={boxRef}
      className={anchor === 'global' ? 'fixed right-4 top-14 z-50' : 'absolute right-3 top-3 z-20'}
    />
  );
}
