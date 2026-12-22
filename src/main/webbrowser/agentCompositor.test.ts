import { describe, expect, it, vi } from 'vitest';

import { invalidateAgentTab } from './agentCompositor';
import type { WebGroup, WebTab } from './webBrowserTypes';

describe('invalidateAgentTab 目标与归属', () => {
  it('只刷新当前调用方可访问的目标 WCV（变异点：刷新同组其他 tab/其他 owner → 红）', () => {
    const invalidate = vi.fn();
    const target = {
      id: 'tab-b', owner: 'agent', sessionId: 'child',
      view: { webContents: { isDestroyed: () => false, invalidate } },
    } as unknown as WebTab;
    const other = {
      id: 'tab-a', owner: 'agent', sessionId: 'child',
      view: { webContents: { isDestroyed: () => false, invalidate: vi.fn() } },
    } as unknown as WebTab;
    const g = { sessionId: 'parent', tabs: [other, target] } as WebGroup;

    expect(invalidateAgentTab(g, 'child', 'tab-b')).toBe(true);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidateAgentTab(g, 'sibling', 'tab-b')).toBe(false);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidateAgentTab(g, 'child', 'missing')).toBe(false);
  });

  it('销毁视图不再调用 invalidate', () => {
    const invalidate = vi.fn();
    const tab = {
      id: 'tab-dead', owner: 'agent', sessionId: 'child',
      view: { webContents: { isDestroyed: () => true, invalidate } },
    } as unknown as WebTab;
    const g = { sessionId: 'parent', tabs: [tab] } as WebGroup;
    expect(invalidateAgentTab(g, 'child', 'tab-dead')).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
