// @vitest-environment jsdom
/**
 * layerStore — 纯函数/状态源单测（B+ 作用域方案）。
 *
 * 覆盖：scope 解析五条规则、zPriority、per-scope seq、root 幂等登记/清理、
 * surface 排序（W > C、priority > seq）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  anyOverlayOpen,
  clearRoot,
  compareLayerOrder,
  compareLayerRank,
  getRoot,
  getTopmostCriticalWindowSurface,
  hasActiveCriticalWindowLayer,
  nextLayerSeq,
  registerSurface,
  reset,
  resolveLayerPlacement,
  resolveZPriority,
  setLayerErrorReporter,
  setRoot,
  topmostSurface,
  unregisterSurface,
  updateSurface,
  zPriorityOf,
  type LayerRoots,
  type LayerSurfaceEntry,
} from './layerStore';

const emptyRoots: LayerRoots = { column: null, window: null };

function entry(overrides: Partial<LayerSurfaceEntry>): LayerSurfaceEntry {
  return {
    id: 'id',
    scope: 'column',
    priority: 40,
    seq: 1,
    active: true,
    source: 'test',
    ...overrides,
  };
}

beforeEach(() => {
  reset();
});

describe('resolveLayerPlacement', () => {
  it('显式 window 永远 window，即使父级是 column', () => {
    expect(resolveLayerPlacement('window', 'column', emptyRoots).scope).toBe('window');
  });

  it('column 子层在 window 父层里提升为 window', () => {
    const roots: LayerRoots = { column: document.createElement('div'), window: document.createElement('div') };
    expect(resolveLayerPlacement('column', 'window', roots).scope).toBe('window');
  });

  it('column 父层保持 column', () => {
    const roots: LayerRoots = { column: document.createElement('div'), window: document.createElement('div') };
    expect(resolveLayerPlacement('column', 'column', roots).scope).toBe('column');
  });

  it('无父级 + fallbackScope=window 走 window', () => {
    expect(resolveLayerPlacement('column', null, emptyRoots, 'window').scope).toBe('window');
  });

  it('无父级 + 无 fallback 走 legacy column（即使有 column root 也不跨树 portal）', () => {
    const roots: LayerRoots = { column: document.createElement('div'), window: null };
    const placement = resolveLayerPlacement('column', null, roots);
    expect(placement.scope).toBe('column');
    expect(placement.root).toBeNull();
    expect(placement.legacy).toBe(true);
  });

  it('目标 scope 无 root 时 legacy=true', () => {
    expect(resolveLayerPlacement('window', null, emptyRoots).legacy).toBe(true);
  });
});

describe('zPriorityOf', () => {
  it('解析规范 z-40 / z-50 / z-[60]，缺省/空串按 40，非规范/越界/非法令牌 fail-loud 抛错', () => {
    expect(zPriorityOf('z-0')).toBe(0);
    expect(zPriorityOf('z-40')).toBe(40);
    expect(zPriorityOf('z-50')).toBe(50);
    expect(zPriorityOf('z-[60]')).toBe(60);
    expect(zPriorityOf('z-[10000]')).toBe(10_000);
    expect(zPriorityOf(undefined)).toBe(40);
    expect(zPriorityOf('')).toBe(40);
    expect(() => zPriorityOf('z-auto')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('z-[60px]')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('z-[6O]')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf(' z-50')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('\u00a0z-40')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('z-040')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('z-[00060]')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('z-[1e2]')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('z-[-1]')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('z-[40.5]')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf('z-[10001]')).toThrow(/invalid z priority token/);
    expect(() => zPriorityOf(`z-[${'9'.repeat(309)}]`)).toThrow(/invalid z priority token/);
  });

  it('生产态非法令牌经 setLayerErrorReporter 记错并回退 40（不白屏）', () => {
    const reporter = vi.fn();
    setLayerErrorReporter(reporter);
    try {
      expect(resolveZPriority('z-[60px]', { prod: true })).toBe(40);
      expect(reporter).toHaveBeenCalledTimes(1);
      expect(reporter.mock.calls[0]?.[1]).toEqual({ token: 'z-[60px]' });
    } finally {
      setLayerErrorReporter(null);
    }
  });
});

describe('hasActiveCriticalWindowLayer & compareLayerRank', () => {
  it('仅当 window 作用域存在 active 且 priority >= 60 的 surface 时返回 true，且 compareLayerRank 不按 id 决胜', () => {
    expect(hasActiveCriticalWindowLayer()).toBe(false);
    const colId = registerSurface({ scope: 'column', priority: 60, seq: 1, active: true, source: 'col' });
    const win50Id = registerSurface({ scope: 'window', priority: 50, seq: 2, active: true, source: 'w50' });
    expect(hasActiveCriticalWindowLayer()).toBe(false);
    expect(getTopmostCriticalWindowSurface()).toBeNull();

    const critId = registerSurface({ scope: 'window', priority: 60, seq: 3, active: true, source: 'crit' });
    expect(hasActiveCriticalWindowLayer()).toBe(true);
    expect(getTopmostCriticalWindowSurface()?.id).toBe(critId);

    const a = entry({ id: 'layer-surface-1', scope: 'window', priority: 60, seq: 3 });
    const b = entry({ id: 'layer-escape-9', scope: 'window', priority: 60, seq: 3 });
    expect(compareLayerRank(a, b)).toBe(0);

    updateSurface(critId, { active: false });
    expect(hasActiveCriticalWindowLayer()).toBe(false);
    unregisterSurface(colId);
    unregisterSurface(win50Id);
    unregisterSurface(critId);
  });
});

describe('per-scope seq / roots / surfaces', () => {
  it('每个 scope 独立单调，互不影响', () => {
    expect(nextLayerSeq('column')).toBe(1);
    expect(nextLayerSeq('column')).toBe(2);
    expect(nextLayerSeq('window')).toBe(1);
    expect(nextLayerSeq('window')).toBe(2);
  });

  it('root 按元素身份幂等登记，迟到 cleanup 不误删新 root', () => {
    const a = document.createElement('div');
    const b = document.createElement('div');
    setRoot('window', a);
    setRoot('window', b);
    clearRoot('window', a);
    expect(getRoot('window')).toBe(b);
    clearRoot('window', b);
    expect(getRoot('window')).toBeNull();
  });

  it('W > C、priority > seq；active=false 不参与 topmost', () => {
    const c40 = entry({ id: 'c40', scope: 'column', priority: 40, seq: 9 });
    const w40 = entry({ id: 'w40', scope: 'window', priority: 40, seq: 1 });
    const w50 = entry({ id: 'w50', scope: 'window', priority: 50, seq: 2 });
    expect(compareLayerOrder(w40, c40)).toBeGreaterThan(0);
    expect(compareLayerOrder(w50, w40)).toBeGreaterThan(0);

    const id = registerSurface({ scope: 'column', priority: 40, seq: 1, active: true, source: 'test' });
    expect(anyOverlayOpen()).toBe(true);
    expect(topmostSurface()?.id).toBe(id);
    updateSurface(id, { active: false });
    expect(anyOverlayOpen()).toBe(false);
    expect(topmostSurface()).toBeNull();
    unregisterSurface(id);
  });
});
