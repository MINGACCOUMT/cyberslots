/**
 * DockedOverlay — 弹出窗停靠槽内浮层容器（替代主窗 OverlaySurface mode="window"）。
 *
 * 原生 WebContentsView 恒在 HTML 之上且只给网页让出物理插槽，因此在 popup 内严禁
 * 使用覆盖全窗的 `fixed inset-0` 或 `document.body` portal。本组件仅覆盖其所在
 * 停靠槽父容器（`absolute inset-0`，需外层提供 `relative` 上下文），禁止底下面板再点。
 */

import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useWorkbenchEsc } from './host/WebWorkbenchHost';
import { POPUP_Z } from '../popup/popupZIndex';

export interface DockedOverlayProps {
  open: boolean;
  onClose?: () => void;
  ariaLabel?: string;
  children: ReactNode;
  className?: string;
}

const FOCUSABLE_SEL = 'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function DockedOverlay({
  open,
  onClose,
  ariaLabel,
  children,
  className,
}: DockedOverlayProps): JSX.Element | null {
  useWorkbenchEsc(open && !!onClose, () => onClose?.(), 'overlay');
  const cardRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = cardRef.current;
    if (container) {
      const first = container.querySelector<HTMLElement>(FOCUSABLE_SEL);
      (first ?? container).focus();
    }
    return () => {
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) prev.focus();
    };
  }, [open]);

  if (!open) return null;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Tab' || !cardRef.current) return;
    const list = Array.from(cardRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SEL));
    if (list.length === 0) {
      e.preventDefault();
      cardRef.current.focus();
      return;
    }
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const cur = document.activeElement;
    if (e.shiftKey && (cur === first || cur === cardRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && cur === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={`absolute inset-0 flex items-center justify-center bg-bg/75 p-3 backdrop-blur-sm modal-backdrop ${className ?? ''}`}
      style={{ zIndex: POPUP_Z.dockedOverlay }}
      onClick={() => onClose?.()}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        className="flex max-h-full w-full justify-center overflow-y-auto outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
