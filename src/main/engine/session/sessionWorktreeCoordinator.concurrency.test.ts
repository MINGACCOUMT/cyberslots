import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { createTestLiveSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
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
    const host = {
      sessions,
      worktree: {
        pendingSummary: async (wt: { branch: string }) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight -= 1;
          return { branch: wt.branch, dirty: false, ahead: 0 };
        },
      },
    } as unknown as WorktreeHost;

    const coord = new SessionWorktreeCoordinator(host);
    const res = await coord.worktreePendingSummary();
    expect(Object.keys(res)).toHaveLength(12);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThanOrEqual(2);
  });
});
