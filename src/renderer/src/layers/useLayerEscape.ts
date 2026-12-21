/**
 * useLayerEscape — 全局 Escape 单 dispatcher（window bubble，契约 445）。
 *
 * 为什么是 bubble：Settings/Archived 搜索框、Select、TimePicker 等局部 handler
 * 必须在全局层之前拿到 Esc，并可用 stopPropagation 让位。capture 会抢在它们前面，
 * 直接把整页关掉（2026-10 红队 P0-1）。
 *
 * 栈顶键：scope（window=2 > column=1）→ zPriority → seq。一次 Esc 只调用一个
 * onClose；随后 preventDefault + stopImmediatePropagation，避免同一事件被其它
 * 全局监听二次消费。
 *
 * StrictMode 用稳定 id 删除（绝不盲 pop）；active=false 立即出栈，离场动画期间
 * 不再响应 Esc。
 */

import { useLayoutEffect, useRef } from 'react';

import {
  compareLayerOrder,
  compareLayerRank,
  getTopmostCriticalWindowSurface,
  nextLayerSeq,
  type LayerScope,
  type LayerSurfaceEntry,
} from './layerStore';
import { latestLegacyEscapeOrder, latestOwnedLegacyEscapeOrder, nextEscapeOrder } from './escapeOrder';
import { useLayerParentSeq } from './LayerScope';
import { LAYER_PRIORITY } from './zIndex';

export interface LayerEscapeOptions {
  scope?: LayerScope;
  priority?: number;
  /** 通常由 LayerSurface 的 seq 透传；独立局部层可省略，由本模块补一个。 */
  seq?: number;
}

interface EscapeEntry extends LayerSurfaceEntry {
  readonly order: number;
  readonly onClose: () => void;
}

const entries = new Map<string, EscapeEntry>();
let entryCounter = 0;
let listening = false;

function topmostEscapeEntry(): EscapeEntry | null {
  const active = [...entries.values()].filter((entry) => entry.active);
  if (active.length === 0) return null;
  active.sort(compareLayerOrder);
  return active[active.length - 1] ?? null;
}

/** 返回当前 active layer Esc 栈顶条目元数据（不含回调），供 useEscClose 对称判定归属。 */
export function getTopmostLayerEscapeMeta(): Pick<EscapeEntry, 'scope' | 'priority' | 'seq' | 'order'> | null {
  const top = topmostEscapeEntry();
  if (!top) return null;
  return { scope: top.scope, priority: top.priority, seq: top.seq, order: top.order };
}

/** 当前视觉最顶部的 window 作用域 critical 层（合并 LayerSurface 与独立 useLayerEscape）。 */
export function getEffectiveBlockingCriticalWindow(): Pick<LayerSurfaceEntry, 'scope' | 'priority' | 'seq'> | null {
  const critSurface = getTopmostCriticalWindowSurface();
  const topEscape = topmostEscapeEntry();
  const critEscape =
    topEscape && topEscape.scope === 'window' && topEscape.priority >= LAYER_PRIORITY.critical
      ? topEscape
      : null;
  if (critSurface && critEscape) {
    return compareLayerRank(critSurface, critEscape) >= 0 ? critSurface : critEscape;
  }
  return critSurface ?? critEscape;
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  if (event.isComposing || event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
  // 局部 React handler / 原生 listener 已处理：让位。
  if (event.defaultPrevented || event.cancelBubble) return;

  const top = topmostEscapeEntry();
  const critSurface = getTopmostCriticalWindowSurface();
  // 若栈顶存在 active 的 window critical surface 且它自身未注册 onEscape（严格高于 top），
  // 仅允许归属于该 critical 的子 legacy 浮层处理，其余情况必须吞掉 Esc，严禁穿透到背景低层。
  if (critSurface && (!top || compareLayerRank(critSurface, top) > 0)) {
    if (latestOwnedLegacyEscapeOrder(critSurface) !== null) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }

  if (!top) return;

  const topIsCriticalWindow = top.scope === 'window' && top.priority >= LAYER_PRIORITY.critical;
  if (topIsCriticalWindow) {
    // 归属对象取栈顶 critical LayerSurface（若 top 是该 critical 内的局部 picker，则与 picker 挂载序比较）；
    // 外部晚挂载 legacy 一律让位。
    const ownerLayer = critSurface ?? top;
    const ownedLegacyOrder = latestOwnedLegacyEscapeOrder(ownerLayer);
    const topIsOwnerLayer = critSurface !== null && compareLayerRank(critSurface, top) === 0;
    if (ownedLegacyOrder !== null && (topIsOwnerLayer || ownedLegacyOrder > top.order)) return;
  } else {
    // 叠在普通 layer 栈之上的 legacy 对话框（无 onEscape，走 useEscClose）优先：
    // 它比当前栈顶更晚挂载时，本次 Esc 交给它，否则背景层会被误关（MF-3）。
    const legacyTop = latestLegacyEscapeOrder();
    if (legacyTop !== null && legacyTop > top.order) return;
  }

  top.onClose();
  event.preventDefault();
  event.stopImmediatePropagation();
}

function ensureListener(): void {
  if (listening || typeof window === 'undefined') return;
  window.addEventListener('keydown', onWindowKeyDown);
  listening = true;
}

function releaseListenerIfIdle(): void {
  if (!listening || entries.size > 0 || typeof window === 'undefined') return;
  window.removeEventListener('keydown', onWindowKeyDown);
  listening = false;
}

export function hasActiveLayerEscape(): boolean {
  for (const entry of entries.values()) {
    if (entry.active) return true;
  }
  return false;
}

/** 当前 layer Esc 栈顶是否为 window 作用域 critical（>= LAYER_PRIORITY.critical）。 */
export function hasActiveCriticalWindowEscape(): boolean {
  const top = topmostEscapeEntry();
  return top !== null && top.scope === 'window' && top.priority >= LAYER_PRIORITY.critical;
}

/**
 * 当前 active layer 栈顶 entry 的挂载序号；没有则 null。
 * 必须与 onWindowKeyDown 使用同一视觉栈顶判据（topmostEscapeEntry），
 * 否则出现「A(z-50 layer) < B(legacy) < C(z-40 layer 且晚挂载)」三层叠加时，
 * dispatcher 选 A 让给 B、B 又拿 C 的挂载序号让给 layer，导致 Esc 死锁无人响应。
 */
export function latestLayerEscapeOrder(): number | null {
  return topmostEscapeEntry()?.order ?? null;
}

export function useLayerEscape(
  active: boolean,
  onClose: () => void,
  opts?: LayerEscapeOptions,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const fallbackSeqRef = useRef<number | null>(null);

  const scope = opts?.scope ?? 'window';
  const priority = opts?.priority ?? 40;
  const explicitSeq = opts?.seq;
  const parentSeq = useLayerParentSeq();
  const prevParentSeqRef = useRef<number | null>(parentSeq);

  useLayoutEffect(() => {
    if (!active) {
      fallbackSeqRef.current = null;
      prevParentSeqRef.current = parentSeq;
      return;
    }
    // 祖先 LayerSurface 尚未提交取号（seq === 0）时延后分配，避免子 picker 拿到更小 seq 被父层反压。
    if (explicitSeq === undefined && parentSeq === 0) {
      prevParentSeqRef.current = parentSeq;
      return;
    }
    // 祖先 seq 从 N 升到 N+1 时清空旧 fallback seq，确保保持打开的子 picker 同步重排到父层之上。
    if (explicitSeq === undefined && parentSeq !== null && prevParentSeqRef.current !== parentSeq) {
      fallbackSeqRef.current = null;
    }
    prevParentSeqRef.current = parentSeq;

    const seq = explicitSeq ?? fallbackSeqRef.current ?? nextLayerSeq(scope);
    fallbackSeqRef.current = seq;
    const id = `layer-escape-${++entryCounter}`;
    entries.set(id, {
      id,
      scope,
      priority,
      seq,
      order: nextEscapeOrder(),
      active: true,
      source: 'escape',
      onClose: () => onCloseRef.current(),
    });
    ensureListener();

    return () => {
      entries.delete(id);
      releaseListenerIfIdle();
    };
  }, [active, explicitSeq, parentSeq, priority, scope]);
}
