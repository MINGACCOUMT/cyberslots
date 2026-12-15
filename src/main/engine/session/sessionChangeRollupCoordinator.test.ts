import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { SessionChangeRollupCoordinator } from './sessionChangeRollupCoordinator';

function meta(over: Partial<SessionMeta> & { id: string; cwd: string }): SessionMeta {
  return {
    engine: 'codex',
    title: over.id,
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

function makeHarness() {
  const root1 = '/repo/a';
  const root2 = '/repo/b';
  const host = meta({ id: 'host', cwd: root1, workspaceRoots: [root1, root2] });
  const builder = meta({
    id: 'builder',
    cwd: root2,
    workspaceRoots: [root1, root2],
    raceId: 'race-1',
    derivedKind: 'raceRole',
    parentId: 'host',
  });
  const xagent = meta({
    id: 'xagent',
    cwd: root2,
    workspaceRoots: [root1, root2],
    derivedKind: 'xagent',
    parentId: 'builder',
  });
  const worktreeXagent = meta({
    id: 'wt-xagent',
    cwd: '/wt/isolated',
    workspaceRoots: ['/wt/isolated'],
    derivedKind: 'xagent',
    parentId: 'host',
    worktree: {
      branch: 'feat/x',
      entries: [
        {
          repoRoot: root1,
          path: '/wt/isolated',
          branch: 'feat/x',
          sourceRepo: root1,
          managed: true,
          baseCommit: 'HEAD',
        },
      ],
    },
  });
  const fork = meta({ id: 'fork', cwd: root1, parentId: 'host' });
  const sidechat = meta({ id: 'sidechat', cwd: root1, parentId: 'host', sidechat: true });
  const metas = new Map<string, SessionMeta>(
    [host, builder, xagent, worktreeXagent, fork, sidechat].map((m) => [m.id, m]),
  );
  const changes = {
    link: vi.fn(),
    absorb: vi.fn(),
    linkedSessionIds: vi.fn(() => []),
  };
  const emitted: string[] = [];
  const scanSettle = new Map<string, Promise<void>>();
  const coordinator = new SessionChangeRollupCoordinator({
    getSessionMeta: (id) => metas.get(id),
    listSessionIds: () => metas.keys(),
    policyOf: (m) => sessionPolicyFor(m),
    effectiveWorkspaceRoots: (m) => m.workspaceRoots ?? [m.cwd],
    changes,
    scanSettle,
    emitChangesInvalidated: (id) => emitted.push(id),
  });
  return { root1, root2, metas, changes, emitted, scanSettle, coordinator };
}

describe('SessionChangeRollupCoordinator', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('派生会话按策略与父会话有效工作区根自动挂接，多根兼容、worktree/普通 fork/sidechat 不误挂', () => {
    const h = makeHarness();
    expect(h.coordinator.linkDerivedSession('builder')).toBe(true);
    expect(h.coordinator.linkDerivedSession('xagent')).toBe(true);
    expect(h.coordinator.linkDerivedSession('wt-xagent')).toBe(false);
    expect(h.coordinator.linkDerivedSession('fork')).toBe(false);
    expect(h.coordinator.linkDerivedSession('sidechat')).toBe(false);
    expect(h.changes.link).toHaveBeenCalledWith('host', 'builder', h.root2);
    expect(h.changes.link).toHaveBeenCalledWith('builder', 'xagent', h.root2);
    expect(h.changes.link).toHaveBeenCalledTimes(2);
    // 幂等：同进程重复 autoLinkAll 不再重复落盘挂接
    expect(h.coordinator.autoLinkAll()).toBe(0);
    expect(h.changes.link).toHaveBeenCalledTimes(2);
  });

  it('resolveChangeFamilyRoot 沿 changesRollupToParent 链追溯顶层宿主并防环', () => {
    const h = makeHarness();
    expect(h.coordinator.resolveChangeFamilyRoot('xagent')).toBe('host');
    expect(h.coordinator.resolveChangeFamilyRoot('builder')).toBe('host');
    expect(h.coordinator.resolveChangeFamilyRoot('host')).toBe('host');
    expect(h.coordinator.resolveChangeFamilyRoot('fork')).toBe('fork');
    expect(h.coordinator.resolveChangeFamilyRoot('sidechat')).toBe('sidechat');
    // 环：两张派生会话互相指向对方也能终止
    h.metas.set(
      'loop-a',
      meta({ id: 'loop-a', cwd: h.root1, raceId: 'r', derivedKind: 'raceRole', parentId: 'loop-b' }),
    );
    h.metas.set(
      'loop-b',
      meta({ id: 'loop-b', cwd: h.root1, raceId: 'r', derivedKind: 'raceRole', parentId: 'loop-a' }),
    );
    expect(['loop-a', 'loop-b']).toContain(h.coordinator.resolveChangeFamilyRoot('loop-a'));
  });

  it('删除前吸纳：先串行等在途 scanSettle 落盘，再物理合并移除旧 link', async () => {
    const h = makeHarness();
    let release!: () => void;
    const scan = new Promise<void>((resolve) => {
      release = resolve;
    });
    let scanDone = false;
    h.scanSettle.set('xagent', scan);
    const absorbOrder: string[] = [];
    h.changes.absorb.mockImplementation((hostId: string, srcId: string) => {
      absorbOrder.push(`absorb:${hostId}:${srcId}:${scanDone ? 'after-scan' : 'before-scan'}`);
    });
    const pending = h.coordinator.absorbDerivedBeforeDelete('xagent');
    await Promise.resolve();
    expect(h.changes.absorb).not.toHaveBeenCalled();
    scanDone = true;
    release();
    await pending;
    expect(absorbOrder).toEqual(['absorb:builder:xagent:after-scan']);
    // worktree 隔离会话不向父会话吸纳
    await h.coordinator.absorbDerivedBeforeDelete('wt-xagent');
    expect(h.changes.absorb).toHaveBeenCalledTimes(1);
  });

  it('台账可见变化上卷到家族根并按 250ms 尾沿节流合并', () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.coordinator.onChangesVisible('xagent');
    vi.advanceTimersByTime(200);
    h.coordinator.onChangesVisible('builder');
    vi.advanceTimersByTime(249);
    expect(h.emitted).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(h.emitted).toEqual(['host']);
    // 窗口结束后再次变化单独合并
    h.coordinator.onChangesVisible('xagent');
    vi.advanceTimersByTime(250);
    expect(h.emitted).toEqual(['host', 'host']);
  });
});
