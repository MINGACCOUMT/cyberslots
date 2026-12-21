import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cs-switch-timeout' } }));

import type { SessionMeta } from '@shared/types';
import { createTestLiveSession, makeTestAppSettings } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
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
    const host = {
      sessions,
      settings: { get: () => makeTestAppSettings() },
      require: (id: string) => {
        const s = sessions.get(id);
        if (!s) throw new Error(`missing ${id}`);
        return s;
      },
      getMessages: () => [],
      supportsAgentPreset: () => true,
      resolveModelContextWindow: () => new Promise<number>(() => undefined),
      resolveMaxEngineContextWindow: () => new Promise<number>(() => undefined),
      checkTargetModelIssue: () => new Promise<undefined>(() => undefined),
    } as unknown as SwitchHost;

    const coord = new SessionSwitchCoordinator(host);
    const promise = coord.planEngineSwitch('s1', 'claude', { modelId: 'claude-sonnet-4' });
    await vi.advanceTimersByTimeAsync(PLAN_SWITCH_WINDOW_TIMEOUT_MS + 50);
    const plan = await promise;
    expect(plan.window).toBe(120_000);
    expect(plan.targetModelIssue).toBe('catalog-unavailable');
  });
});
