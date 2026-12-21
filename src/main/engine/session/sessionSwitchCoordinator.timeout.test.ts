import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cs-switch-timeout' } }));

import type { SessionMeta } from '@shared/types';
import { createTestLiveSession, makeTestAppSettings } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { MessageStore } from '../messageStore';
import {
  PLAN_SWITCH_WINDOW_TIMEOUT_MS,
  SessionSwitchCoordinator,
  type SwitchHost,
} from './sessionSwitchCoordinator';

function makeMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    title: 'test',
    engine: 'claude',
    modelId: 'claude-sonnet-4',
    cwd: '/tmp/repo',
    status: 'idle',
    permissionMode: 'default',
    createdAt: 1,
    updatedAt: 1,
    contextWindow: 120_000,
    ...overrides,
  } as SessionMeta;
}

describe('SessionSwitchCoordinator.planEngineSwitch timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolveModelContextWindow 挂死时按超时回落已知窗口，不拖死 IPC', async () => {
    vi.useFakeTimers();
    const meta = makeMeta();
    const live = createTestLiveSession(meta);
    const sessions = new Map([[meta.id, live]]);
    const host: SwitchHost = {
      sessions,
      settings: { get: () => makeTestAppSettings() },
      messageStore: new MessageStore(() => '/tmp/cs-switch-timeout'),
      resolveModelContextWindow: () => new Promise<number>(() => undefined),
      handoverReceipts: new Map(),
      forkEngineInflight: new Map(),
      compactingSessions: new Set(),
      runtimeSnaps: new Map(),
      lastUsageSnapshot: new Map(),
      usageSeedCache: new Map(),
      seedInflight: new Map(),
      worktree: {
        forkFrom: async () => ({ worktree: { mode: 'new', branch: 'b', entries: [] }, warnings: [], pathMap: [] }),
        markOwnership: async () => undefined,
        cleanup: async () => undefined,
      },
      supportsAgentPreset: () => true,
      checkTargetModelIssue: () => new Promise<undefined>(() => undefined),
      require: (id: string) => {
        const s = sessions.get(id);
        if (!s) throw new Error(`missing ${id}`);
        return s;
      },
      hasPendingWork: () => false,
      ensureRuntime: async () => undefined,
      usageSnapshotFor: () => undefined,
      persistMetas: () => undefined,
      getMessages: () => [],
      saveMessages: async () => undefined,
      deliverSessionSystemNote: () => undefined,
      appendSystemNote: async () => undefined,
      applySidechatDefaults: async (m) => m,
      close: async () => undefined,
      forward: () => undefined,
      forwardPatchedMessage: () => undefined,
      documentPlan: () => ({ nativeExtensions: new Set(), forcedExtractExtensions: new Set() }),
    };

    const coord = new SessionSwitchCoordinator(host);
    const promise = coord.planEngineSwitch('s1', 'claude', { modelId: 'claude-sonnet-4' });
    await vi.advanceTimersByTimeAsync(PLAN_SWITCH_WINDOW_TIMEOUT_MS + 50);
    const plan = await promise;
    expect(plan.window).toBe(120_000);
    expect(plan.targetModelIssue).toBe('catalog-unavailable');
  });
});
