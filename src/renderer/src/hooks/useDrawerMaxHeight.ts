/**
 * useDrawerMaxHeight — 底部抽屉（调试抽屉 / 下载抽屉）可用高度的物理上界。
 *
 * 背景（2026-09-23 实测定位「列表滚不到底」）：抽屉高度是 localStorage 偏好
 * （上限 600），而它插在网页面板底部、又在 DockReveal 的 `overflow-clip` 内。
 * flex 先压 flex-1 的网页区（可压到 0），仍放不下的部分被外层**裁掉** —— 抽屉根被切，
 * 内部 `overflow-y-auto` 却仍按抽屉自身高度滚动，落在可视区之外的那段列表永远滚不出来。
 * 真实 Chromium 探针实测：面板 420 高时被裁 312px、面板 688 高时被裁 44px。
 *
 * 收敛：算「面板高 − 固定兄弟行 − 网页区保底」作为上界并夹紧渲染高度，让列表滚动区
 * 整个落在可视范围内。上界只由**不随抽屉高度变化的量**推导，否则会与 flex-1 网页面
 * 形成自我引用的收缩死循环。
 *
 * 两个抽屉共用本 hook（同一份数学，禁止各写一份）。
 */

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';

/** 抽屉可用高上界推导时留给网页区（flex-1 兄弟）的保底高：抽屉不得把网页挤到不可见。 */
export const DRAWER_MIN_PAGE_H = 120;

export interface SiblingBox {
  /** 兄弟行占位高（px）。 */
  height: number;
  /** 是否为 flex-grow > 0 的自适应兄弟（网页面板占位：会吸收余量，不按固定占用计）。 */
  grow: boolean;
}

export interface SlotSiblingBox extends SiblingBox {
  /** 布局优先级层级（0=固定顶栏, 1=密码停靠卡, 2=待验收/批注列表, 3=底部抽屉）。 */
  tier: number;
  /** 同层级时是否位于当前节点之前（按 DOM 序扣减）。 */
  precedes: boolean;
}

export interface SlotMaxHeightOptions {
  /** 布局优先级层级（默认 2）：只扣减更低 tier 或同 tier 前驱兄弟，避免互相约束震荡。 */
  tier?: number;
  /** 固定像素上限（例如列表 max-h-44 = 176px）。 */
  maxCapPx?: number;
  /** 父容器高度比例上限（例如 0.45）。 */
  maxRatio?: number;
  /** 当前容器是否已挂载渲染（条件渲染场景下置 true 时启动量测）。 */
  active?: boolean;
}

/**
 * 纯数学：给定面板高与全部兄弟行，算抽屉可用高度的上界。
 * flex-grow > 0 的兄弟按 DRAWER_MIN_PAGE_H 保底计入（它吸收余量，不能用它的实际高）。
 */
export function computeDrawerMaxHeight(panelH: number, siblings: readonly SiblingBox[]): number {
  let fixed = 0;
  let hasGrower = false;
  for (const s of siblings) {
    if (s.grow) hasGrower = true;
    else fixed += s.height;
  }
  return Math.max(0, Math.round(panelH - fixed - (hasGrower ? DRAWER_MIN_PAGE_H : 0)));
}

/**
 * 纯数学：按优先级 DAG 计算受限停靠槽（密码条 / 待验收 / 批注列表）的最大高度，
 * 确保 flex-1 网页占位区至少保留 DRAWER_MIN_PAGE_H，且高低优先级之间不出现相互引用震荡。
 */
export function computeSlotMaxHeight(
  panelH: number,
  targetTier: number,
  siblings: readonly SlotSiblingBox[],
  opts?: Pick<SlotMaxHeightOptions, 'maxCapPx' | 'maxRatio'>,
): number {
  let fixed = 0;
  let hasGrower = false;
  for (const s of siblings) {
    if (s.grow) {
      hasGrower = true;
    } else if (s.tier < targetTier || (s.tier === targetTier && s.precedes)) {
      fixed += s.height;
    }
  }
  let limit = Math.max(0, Math.round(panelH - fixed - (hasGrower ? DRAWER_MIN_PAGE_H : 0)));
  if (opts?.maxCapPx !== undefined) limit = Math.min(limit, opts.maxCapPx);
  if (opts?.maxRatio !== undefined) limit = Math.min(limit, Math.round(panelH * opts.maxRatio));
  return Math.max(0, limit);
}

function isInFlowElement(el: Element): boolean {
  const pos = getComputedStyle(el).position;
  return pos !== 'absolute' && pos !== 'fixed';
}

function parseSlotTier(el: Element): number {
  const raw = el.getAttribute('data-panel-slot-tier');
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

function useMeasuredParentConstraint(
  rootRef: RefObject<HTMLElement | null>,
  active: boolean,
  measure: (el: HTMLElement, parent: HTMLElement) => number,
): number | null {
  const [maxH, setMaxH] = useState<number | null>(null);
  const measureRef = useRef(measure);
  measureRef.current = measure;

  useEffect(() => {
    if (!active) {
      setMaxH(null);
      return;
    }
    const el = rootRef.current;
    const parent = el?.parentElement;
    if (!el || !parent || typeof ResizeObserver !== 'function') return;
    const update = (): void => {
      const panelH = parent.getBoundingClientRect().height;
      // 面板未布局 / 已隐藏时不做夹紧（否则会把抽屉压成 0 高）。
      if (panelH <= 0) return;
      setMaxH(measureRef.current(el, parent));
    };
    const ro = new ResizeObserver(update);
    const observeAll = (): void => {
      ro.disconnect();
      ro.observe(parent);
      for (const child of Array.from(parent.children)) ro.observe(child);
    };
    update();
    observeAll();
    const mo = new MutationObserver(() => {
      observeAll();
      update();
    });
    mo.observe(parent, { childList: true });
    window.addEventListener('resize', update);
    return () => {
      mo.disconnect();
      window.removeEventListener('resize', update);
      ro.disconnect();
    };
  }, [rootRef, active]);

  return maxH;
}

/**
 * 量测抽屉可用高上界：观察父级尺寸与兄弟行增减（兄弟变更不改父级尺寸，RO 接不住，
 * 故叠加 MutationObserver 重挂观察列表）。返回 null = 尚未量到（调用方按偏好值渲染）。
 */
export function useDrawerMaxHeight(rootRef: RefObject<HTMLElement | null>): number | null {
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (el) el.setAttribute('data-panel-slot-tier', '3');
  }, [rootRef]);

  return useMeasuredParentConstraint(rootRef, true, (el, parent) => {
    const panelH = parent.getBoundingClientRect().height;
    const siblings: SiblingBox[] = Array.from(parent.children)
      .filter((c) => c !== el && isInFlowElement(c))
      .map((c) => ({
        height: (c as HTMLElement).offsetHeight,
        grow: getComputedStyle(c).flexGrow !== '0',
      }));
    return computeDrawerMaxHeight(panelH, siblings);
  });
}

/**
 * 量测非抽屉停靠槽（密码保存条 / 待验收 / 批注清单）的 maxHeight 样式；
 * 未布局或 jsdom 下返回 undefined，保持原有 CSS 类上限。
 */
export function useSlotMaxHeightStyle(
  rootRef: RefObject<HTMLElement | null>,
  opts: SlotMaxHeightOptions = {},
): CSSProperties | undefined {
  const tier = opts.tier ?? 2;
  const active = opts.active ?? true;
  const maxCapPx = opts.maxCapPx;
  const maxRatio = opts.maxRatio;
  const maxH = useMeasuredParentConstraint(rootRef, active, (el, parent) => {
    const panelH = parent.getBoundingClientRect().height;
    let seenSelf = false;
    const siblings: SlotSiblingBox[] = [];
    for (const c of Array.from(parent.children)) {
      if (c === el) {
        seenSelf = true;
        continue;
      }
      if (!isInFlowElement(c)) continue;
      siblings.push({
        height: (c as HTMLElement).offsetHeight,
        grow: getComputedStyle(c).flexGrow !== '0',
        tier: parseSlotTier(c),
        precedes: !seenSelf,
      });
    }
    return computeSlotMaxHeight(panelH, tier, siblings, { maxCapPx, maxRatio });
  });
  return maxH !== null ? { maxHeight: maxH } : undefined;
}
