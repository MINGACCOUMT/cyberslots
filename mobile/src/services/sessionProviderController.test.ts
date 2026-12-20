import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexProviderCatalog, SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const mockCall = vi.hoisted(() => vi.fn());
const mockSetRuntime = vi.hoisted(() => vi.fn());
const mockStoreState = vi.hoisted(() => ({
  sessions: [] as SessionSummary[],
  runtimeBySession: {} as Record<string, SessionRuntimeView>,
  metaBySession: {} as Record<string, Record<string, unknown>>,
}));

vi.mock('../store/remoteStore', () => ({
  client: { call: mockCall },
  useRemoteStore: {
    getState: () => ({
      ...mockStoreState,
      setRuntime: mockSetRuntime,
    }),
    setState: (updater: (s: typeof mockStoreState) => Partial<typeof mockStoreState>) => {
      Object.assign(mockStoreState, updater(mockStoreState));
    },
  },
}));

import {
  clearMobileProviderCatalogCache,
  fetchMobileProviderCatalog,
  switchMobileSessionProvider,
} from './sessionProviderController';

function baseSummary(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    engine: 'codex',
    title: 'Codex',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'wb/g:deepseek-flash',
    codexProviderId: 'custom',
    effort: 'high',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  } as SessionSummary;
}

describe('sessionProviderController', () => {
  beforeEach(() => {
    clearMobileProviderCatalogCache();
    mockCall.mockReset();
    mockSetRuntime.mockReset();
    mockStoreState.sessions = [baseSummary()];
    mockStoreState.runtimeBySession = {};
    mockStoreState.metaBySession = { s1: { modelId: 'wb/g:deepseek-flash', codexProviderId: 'custom', effort: 'high' } };
  });

  it('drops stale in-flight catalog responses after cache clear and returns null on failed force refresh', async () => {
    let resolveStale!: (v: CodexProviderCatalog) => void;
    mockCall.mockImplementationOnce(() => new Promise((res) => { resolveStale = res; }));

    const pending = fetchMobileProviderCatalog('s1', 'deepseek');
    clearMobileProviderCatalogCache();
    resolveStale({
      providerId: 'deepseek',
      providerLabel: 'DeepSeek',
      models: [{ slug: 'stale-model' }],
      source: 'endpoint',
      ready: true,
    });
    expect(await pending).toBeNull();

    // Seed cache then verify force=true rejection returns null instead of stale cache
    mockCall.mockResolvedValueOnce({
      providerId: 'deepseek',
      providerLabel: 'DeepSeek',
      models: [{ slug: 'fresh-model' }],
      source: 'endpoint',
      ready: true,
    });
    expect((await fetchMobileProviderCatalog('s1', 'deepseek'))?.models[0]?.slug).toBe('fresh-model');

    mockCall.mockRejectedValueOnce(new Error('offline'));
    expect(await fetchMobileProviderCatalog('s1', 'deepseek', true)).toBeNull();
  });

  it('applies accepted runtime via setRuntime with expectedPushGen/retry normalization, clears omitted fields, maps 4092, and rejects stale session overwrite', async () => {
    const newRuntime: SessionRuntimeView = {
      models: { current: 'deepseek-chat', available: ['deepseek-chat'] },
      modes: { current: 'default', available: ['default'], planMode: false },
      retry: { turnId: 1, attempt: 1, maxAttempts: 3, phase: 'waiting', remainingMs: 5000, message: 'retry' },
      producerEpoch: 2,
      runtimeSeq: 5,
    };
    const newSession = baseSummary({ codexProviderId: 'deepseek', modelId: 'deepseek-chat', effort: undefined });

    mockSetRuntime.mockImplementationOnce((sid: string, view: SessionRuntimeView) => {
      mockStoreState.runtimeBySession[sid] = view;
    });
    mockCall.mockResolvedValueOnce({
      result: { sessionId: 's1', providerId: 'deepseek', providerLabel: 'DeepSeek', modelId: 'deepseek-chat', rebuiltThread: true, pinned: true },
      session: newSession,
      runtime: newRuntime,
    });

    const ok = await switchMobileSessionProvider({
      sessionId: 's1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      confirmRebuild: true,
      onToast: vi.fn(),
    });
    expect(ok).toEqual({ ok: true });
    expect(mockSetRuntime).toHaveBeenCalledTimes(1);
    const [, appliedView, appliedOpts] = mockSetRuntime.mock.calls[0]!;
    expect(appliedOpts).toEqual({ expectedPushGen: 0 });
    expect((appliedView as SessionRuntimeView).retry?.remainingMs).toBeUndefined();
    expect(typeof (appliedView as SessionRuntimeView).retry?.nextAt).toBe('number');
    expect(mockStoreState.sessions[0]?.codexProviderId).toBe('deepseek');
    expect(mockStoreState.sessions[0]?.modelId).toBe('deepseek-chat');
    expect(mockStoreState.sessions[0]?.effort).toBeUndefined();
    expect(mockStoreState.metaBySession.s1?.effort).toBeUndefined();

    // When setRuntime rejects a stale response, sessions/metaBySession must NOT regress
    mockSetRuntime.mockImplementationOnce(() => undefined);
    mockCall.mockResolvedValueOnce({
      result: { sessionId: 's1', providerId: 'custom', providerLabel: 'Custom', modelId: 'old-m', rebuiltThread: true, pinned: true },
      session: baseSummary({ codexProviderId: 'custom', modelId: 'old-m', effort: 'low' }),
      runtime: { ...newRuntime, runtimeSeq: 1 },
    });
    await switchMobileSessionProvider({
      sessionId: 's1',
      providerId: 'custom',
      modelId: 'old-m',
      confirmRebuild: true,
      onToast: vi.fn(),
    });
    expect(mockStoreState.sessions[0]?.codexProviderId).toBe('deepseek');
    expect(mockStoreState.sessions[0]?.modelId).toBe('deepseek-chat');
    expect(mockStoreState.sessions[0]?.effort).toBeUndefined();
    expect(mockStoreState.metaBySession.s1?.codexProviderId).toBe('deepseek');
    expect(mockStoreState.metaBySession.s1?.modelId).toBe('deepseek-chat');
    expect(mockStoreState.metaBySession.s1?.effort).toBeUndefined();

    // Omitted codexProviderId clears back to undefined
    mockSetRuntime.mockImplementationOnce((sid: string, view: SessionRuntimeView) => {
      mockStoreState.runtimeBySession[sid] = view;
    });
    mockCall.mockResolvedValueOnce({
      result: { sessionId: 's1', providerId: 'custom', providerLabel: 'Custom', modelId: 'wb/a', rebuiltThread: false, pinned: false },
      session: baseSummary({ codexProviderId: undefined, modelId: 'wb/a', effort: undefined }),
      runtime: { ...newRuntime, runtimeSeq: 6 },
    });
    await switchMobileSessionProvider({
      sessionId: 's1',
      providerId: 'custom',
      modelId: 'wb/a',
      onToast: vi.fn(),
    });
    expect(mockStoreState.sessions[0]?.codexProviderId).toBeUndefined();
    expect(mockStoreState.metaBySession.s1?.codexProviderId).toBeUndefined();

    // 4092 / CONFIRM_REBUILD_REQUIRED maps cleanly without toast
    const onToast = vi.fn();
    mockCall.mockRejectedValueOnce(Object.assign(new Error('confirm rebuild'), { code: 4092, data: { code: 'CONFIRM_REBUILD_REQUIRED' } }));
    const needConfirm = await switchMobileSessionProvider({
      sessionId: 's1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      onToast,
    });
    expect(needConfirm).toEqual({ ok: false, confirmRequired: true });
    expect(onToast).not.toHaveBeenCalled();
  });
});
