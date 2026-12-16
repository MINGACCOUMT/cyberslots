/**
 * useWebFreezeFrame — 主窗网页面板 airspace 隐藏时的瞬时冻帧截图协调 Hook。
 *
 * 仅在「视图本就可见 + 非弹出态 + 非故障态 + 因 airspace 临时让位」时触发一次
 * `webFreezeFrame(sessionId)` 抓取内存静态图；若 120ms 超时、失败、无该方法（测试桩）
 * 或期间后台切页，自动退回 `airspaceHiddenHint` 文字提示。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface UseWebFreezeFrameOptions {
  sessionId: string;
  hasView: boolean;
  popped: boolean;
  hidden: boolean;
  blocking: boolean;
  /** 会话 / 组代次 / 活动 tab 键：任一变更即作废旧冻帧。 */
  resetKey: string;
}

export function useWebFreezeFrame({
  sessionId,
  hasView,
  popped,
  hidden,
  blocking,
  resetKey,
}: UseWebFreezeFrameOptions): {
  freezeSrc: string | null;
  capturing: boolean;
  hideBounds: (isBlocking: boolean) => void;
} {
  const active = hasView && !popped && hidden && !blocking;
  const [freezeSrc, setFreezeSrc] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);

  const genRef = useRef(0);
  const startedCycleRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    if (!active) {
      genRef.current += 1;
      startedCycleRef.current = false;
      setFreezeSrc(null);
      setCapturing(false);
    }
  }, [active]);

  useLayoutEffect(() => {
    genRef.current += 1;
    startedCycleRef.current = false;
    setFreezeSrc(null);
    setCapturing(false);
  }, [resetKey]);

  const hideBounds = useCallback(
    (isBlocking: boolean) => {
      const freezeFn = window.cyberslots?.webFreezeFrame;
      if (isBlocking || !activeRef.current || startedCycleRef.current || typeof freezeFn !== 'function') {
        void window.cyberslots?.webSetBounds(sessionId, null).catch(() => undefined);
        return;
      }
      startedCycleRef.current = true;
      const gen = genRef.current;
      setCapturing(true);
      void Promise.resolve()
        .then(() => freezeFn(sessionId))
        .then((src) => {
          if (!mountedRef.current || genRef.current !== gen || !activeRef.current) return;
          setCapturing(false);
          if (src) setFreezeSrc(src);
        })
        .catch(() => {
          if (!mountedRef.current || genRef.current !== gen || !activeRef.current) return;
          setCapturing(false);
        })
        .finally(() => {
          if (!mountedRef.current || genRef.current !== gen || !activeRef.current) return;
          setCapturing(false);
          void window.cyberslots?.webSetBounds(sessionId, null).catch(() => undefined);
        });
    },
    [sessionId],
  );

  return { freezeSrc, capturing, hideBounds };
}
