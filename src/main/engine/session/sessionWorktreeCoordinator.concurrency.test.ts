import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

import { sessionPolicyFor } from '@shared/sessionPolicy';
import type { SessionMeta } from '@shared/types';
import { createTestLiveSession, makeTestAppSettings } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { WorktreeError } from '../../worktree/WorktreeService';
import { SessionWorktreeCoordinator, type WorktreeHost } from './sessionWorktreeCoordinator';

function makeWorktreeMeta(i: number): SessionMeta {
  return {
    id: `wt-${i}`,
    title: `wt-${i}`,
    engine: 'claude',
    modelId: 'm',
    cwd: `/tmp/wt-${i}`,
    status: 'idle',
    permissionMode: 'default',
    chatMode: 'chat',
    planMode: false,
    pinned: false,
    createdAt: i,
    updatedAt: i,
    worktree: {
      branch: `wt/b-${i}`,
      baseBranch: 'main',
      entries: [
        {
          repoRoot: `/tmp/repo-${i}`,
          sourceRepo: `/tmp/repo-${i}`,
          path: `/tmp/wt-${i}`,
          branch: `wt/b-${i}`,
          baseBranch: 'main',
          baseCommit: '0000000',
          managed: true,
        },
      ],
    },
  } as SessionMeta;
}

describe('SessionWorktreeCoordinator.worktreePendingSummary concurrency cap', () => {
  it('12 个未归档 worktree 会话并发上限不超过 4', async () => {
    const sessions = new Map(
      Array.from({ length: 12 }, (_, i) => {
        const meta = makeWorktreeMeta(i);
        return [meta.id, createTestLiveSession(meta)] as const;
      }),
    );
    let inFlight = 0;
    let peak = 0;
    let settings = makeTestAppSettings();
    const host: WorktreeHost = {
      sessions,
      settings: {
        get: () => settings,
        set: (patch) => {
          settings = { ...settings, ...patch };
          return settings;
        },
      },
      messageStore: { stamp: () => 'rev-1' },
      changes: { rebindRoot: async () => undefined, destroyRoot: async () => undefined },
      dispatchingCount: new Map(),
      worktreeOpsBusy: new Set(),
      rehomeTrimCache: new Map(),
      require: (id) => sessions.get(id)!,
      policyOf: (meta) => sessionPolicyFor(meta),
      getMessages: () => [],
      currentModelFor: () => 'm',
      isSessionBusy: () => false,
      dispatchingBegin: () => undefined,
      dispatchingEnd: () => undefined,
      pinEngineSessionCwd: () => undefined,
      retireAdapter: () => undefined,
      bumpAdapterEpoch: () => 0,
      cancelTurnRetry: () => undefined,
      prepareCwdRehome: async () => undefined,
      trackStarting: async (_s, p) => p,
      rehomeRuntime: async () => undefined,
      replaySeedBudgetFor: async () => 0,
      forward: () => undefined,
      persistMetas: () => undefined,
      appendSystemNote: async () => undefined,
      userDataDir: tmpdir(),
      trust: {
        isTrusted: async () => ({ trusted: true, source: 'store' as const }),
        confirm: async () => ({ propagated: false }),
      },
      worktree: {
        stashResidues: async () => [],
        findOrphanedCheckouts: async () => [],
        create: async () => ({ worktree: { mode: 'new', branch: 'b', entries: [] }, warnings: [] }),
        precheckDelete: async () => ({ dirty: false, hasCommits: false, entries: [] }),
        currentBranch: async () => 'main',
        mergePrecheck: async () => ({ dirty: false, mergeable: true, nothingToMerge: false, entries: [] }),
        pendingSummary: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight -= 1;
          return { dirty: false, ahead: 0, merging: false };
        },
        manageScanCheckouts: async () => [],
        manageScanBranches: async () => [],
        manageRemoveCheckout: async () => ({ branch: 'b', branchKept: false }),
        manageDeleteBranch: async () => undefined,
        quickCommit: async () => [],
        ensureAlive: async () => undefined,
        mergeApply: async () => ({ conflicted: false, readyToFinalize: true, entries: [] }),
        mergeAbort: async () => undefined,
        mergeFinalizeEntry: async () => ({ tip: 'abc' }),
        mergeCleanupEntry: async () => 'removed',
        carryChanges: async () => ({ warnings: [] }),
        cleanup: async () => undefined,
        markOwnership: async () => undefined,
      },
      notify: () => undefined,
      mapRootToWorktree: (_wt, root) => root,
      mapWorktreeToRoot: (_wt, root) => root,
      sharesWorktree: () => false,
      uniqueWorktreeEntries: () => [],
      isWorktreeError: (err): err is WorktreeError => err instanceof Error && 'code' in err,
      createWorktreeError: (code, message) => Object.assign(new Error(message), { code }),
    };

    const coord = new SessionWorktreeCoordinator(host);
    const res = await coord.worktreePendingSummary();
    expect(Object.keys(res)).toHaveLength(12);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThanOrEqual(2);
  });
});
