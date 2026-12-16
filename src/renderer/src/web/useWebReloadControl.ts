import { useCallback, useEffect, useRef, useState, type AnimationEvent } from 'react';

export const WEB_RELOAD_SPIN_ANIMATION = 'web-reload-spin';
const WEB_RELOAD_SPIN_FALLBACK_MS = 450;

export interface WebReloadShortcutCustomDetail {
  sessionId?: string;
  hard?: boolean;
  handled?: boolean;
}

export interface UseWebReloadControlOptions {
  sessionId: string;
  loading: boolean;
  listenShortcut: boolean;
  onReload: (hard: boolean) => void;
}

export interface WebReloadControlState {
  showSpinner: boolean;
  spinning: boolean;
  iconKey: number;
  spinClassName: string | undefined;
  triggerReload: (hard?: boolean) => void;
  onReloadClick: () => void;
  onAnimationEnd: (e: AnimationEvent<HTMLElement>) => void;
}

/**
 * 协调内置浏览器刷新按钮的动画与刷新动作：
 * - 点击按钮或按 F5/Ctrl+R 时先播一次 420ms 360° 顺时针旋转微交互（避免无视口或快刷一闪而过）；
 * - 旋转结束后若页面仍在 loading，平滑交由 BrandSpinner 脉冲直到加载完成；
 * - 外部导航（点链/地址栏输入/页面内 F5）直接进入 loading 时立即显示 BrandSpinner。
 */
export function useWebReloadControl({
  sessionId,
  loading,
  listenShortcut,
  onReload,
}: UseWebReloadControlOptions): WebReloadControlState {
  const [spinning, setSpinning] = useState(false);
  const [spinSeq, setSpinSeq] = useState(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const spinningRef = useRef(spinning);
  spinningRef.current = spinning;
  const onReloadRef = useRef(onReload);
  onReloadRef.current = onReload;

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  const stopSpin = useCallback((): void => {
    clearTimer();
    spinningRef.current = false;
    setSpinning(false);
  }, [clearTimer]);

  const pulseSpin = useCallback((): void => {
    if (loadingRef.current && !spinningRef.current) return;
    clearTimer();
    spinningRef.current = true;
    setSpinning(true);
    setSpinSeq((n) => n + 1);
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      spinningRef.current = false;
      setSpinning(false);
    }, WEB_RELOAD_SPIN_FALLBACK_MS);
  }, [clearTimer]);

  const triggerReload = useCallback((hard = false): void => {
    pulseSpin();
    onReloadRef.current(hard);
  }, [pulseSpin]);

  const onReloadClick = useCallback((): void => {
    triggerReload(false);
  }, [triggerReload]);

  const onAnimationEnd = useCallback((e: AnimationEvent<HTMLElement>): void => {
    if (e.animationName === WEB_RELOAD_SPIN_ANIMATION) stopSpin();
  }, [stopSpin]);

  useEffect(() => {
    stopSpin();
    return clearTimer;
  }, [sessionId, stopSpin, clearTimer]);

  useEffect(() => {
    if (!listenShortcut) return;
    const onShortcutReload = (e: Event): void => {
      const detail = (e as CustomEvent<WebReloadShortcutCustomDetail>).detail;
      if (!detail || detail.sessionId !== sessionId) return;
      detail.handled = true;
      triggerReload(Boolean(detail.hard));
    };
    window.addEventListener('cs:web-reload', onShortcutReload);
    return () => window.removeEventListener('cs:web-reload', onShortcutReload);
  }, [sessionId, listenShortcut, triggerReload]);

  return {
    showSpinner: loading && !spinning,
    spinning,
    iconKey: spinSeq,
    spinClassName: spinning ? WEB_RELOAD_SPIN_ANIMATION : undefined,
    triggerReload,
    onReloadClick,
    onAnimationEnd,
  };
}
