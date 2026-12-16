/**
 * useHorizontalWheelScroll — 悬浮横向溢出条带（如浏览器标签栏）时，
 * 将鼠标纵向滚轮（deltaY）映射为横向滚动（scrollLeft），等效于拖动横向滚动条滑块。
 *
 * 原生监听 `{ passive: false }` 以在溢出且纵向滚轮主导时 `preventDefault()` 阻止纵向穿透；
 * 未溢出、纯横向/横向主导手势（`deltaY === 0` 或 `|deltaX| > |deltaY|`）或禁用时放行原生滚动。
 */
import { useEffect, type RefObject } from 'react';

export function useHorizontalWheelScroll(
  scrollRef: RefObject<HTMLElement | null>,
  enabled = true,
): void {
  useEffect(() => {
    if (!enabled) return;
    const el = scrollRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY === 0) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientWidth : e.deltaY;
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      el.scrollLeft = Math.max(0, Math.min(maxScroll, el.scrollLeft + delta));
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scrollRef, enabled]);
}

/**
 * 将溢出横向条带内的目标子项（如刚新建/激活的页签）滚入可见范围，
 * 避免被视口左/右边缘裁切；已在可见范围内或无需滚动时返回 false。
 */
export function revealHorizontalChild(
  strip: HTMLElement | null,
  child: HTMLElement | null,
  padPx = 0,
): boolean {
  if (!strip || !child) return false;
  const sr = strip.getBoundingClientRect();
  const cr = child.getBoundingClientRect();
  if (sr.width <= 0 && cr.width <= 0) return false;
  const minLeft = sr.left + padPx;
  const maxRight = sr.right - padPx;
  const delta = cr.left < minLeft ? cr.left - minLeft : cr.right > maxRight ? cr.right - maxRight : 0;
  if (delta === 0) return false;
  const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
  strip.scrollLeft = Math.max(0, Math.min(maxScroll, strip.scrollLeft + delta));
  return true;
}
