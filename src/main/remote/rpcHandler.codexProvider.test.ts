import { describe, expect, it, vi } from 'vitest';
import type { CodexConfigSnapshot, SessionMeta } from '@shared/types';
import { RemoteCatalogFallbacks, resolveRemoteCatalogScope } from './remoteCatalogFallbacks';
import {
  sessionSwitchProvider,
  type RpcSessionControlHost,
} from './rpcSessionControlHandlers';
import { ProviderSwitchConfirmRequiredError } from '../engine/session/sessionProviderSwitch';

function makeCodexMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's-codex-1',
    engine: 'codex',
    title: 'Codex Session',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'wb/g:deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...overrides,
  };
}

describe('Remote Codex multi-provider RPC & catalog isolation', () => {
  it('isolates Codex fallback models/labels/thinking by session codexProviderId and projects providerScope', () => {
    const fallbacks = new RemoteCatalogFallbacks();
    const snap: CodexConfigSnapshot = {
      home: '/tmp/.codex',
      configPath: '/tmp/.codex/config.toml',
      exists: true,
      authMode: 'none',
      activeProvider: 'custom',
      model: 'wb/g:deepseek-flash',
      providers: [
        { id: 'custom', name: 'Custom GW', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', wireApi: 'responses', hasKey: true, ready: true },
        { id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'responses', hasKey: true, ready: true },
      ],
    };
    fallbacks.setCodexSnapshot(snap);

    const sDefault = makeCodexMeta();
    const sDeepseek = makeCodexMeta({ id: 's-codex-2', codexProviderId: 'deepseek', modelId: 'deepseek-chat' });
    const sMinimax = makeCodexMeta({ id: 's-codex-3', codexProviderId: 'minimax', modelId: 'MiniMax-M4' });

    const scopeDefault = resolveRemoteCatalogScope(sDefault);
    const scopeDs = resolveRemoteCatalogScope(sDeepseek);
    const scopeMm = resolveRemoteCatalogScope(sMinimax);
    expect(scopeDefault).toBe('provider:default');
    expect(scopeDs).toBe('provider:deepseek');
    expect(scopeMm).toBe('provider:minimax');

    fallbacks.setModels('codex', ['wb/g:deepseek-flash', 'minimax-m4'], scopeDefault);
    fallbacks.setModels('codex', ['wb/g:deepseek-flash'], 'provider:custom');
    fallbacks.setLabels('codex', { 'wb/g:deepseek-flash': 'DS Flash' }, 'provider:custom');
    fallbacks.setThinking('codex', 'wb/g:deepseek-flash', ['low', 'high'], 'high', 'provider:custom');
    fallbacks.setModels('codex', ['deepseek-chat', 'deepseek-reasoner'], scopeDs);
    fallbacks.setLabels('codex', { 'deepseek-chat': 'DeepSeek Chat' }, scopeDs);
    fallbacks.setModels('codex', ['MiniMax-M4'], scopeMm);

    expect(fallbacks.getModels('codex', scopeDefault)).toEqual(['wb/g:deepseek-flash', 'minimax-m4']);
    expect(fallbacks.getModels('codex', scopeDs)).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(fallbacks.getLabels('codex', scopeDefault)).toBeUndefined();
    expect(fallbacks.getLabels('codex', scopeDs)).toEqual({ 'deepseek-chat': 'DeepSeek Chat' });

    const projDefault = fallbacks.codexProviderScopeFor(sDefault);
    const projDs = fallbacks.codexProviderScopeFor(sDeepseek);
    expect(projDefault).toMatchObject({ current: 'custom', currentLabel: 'Custom GW', effectiveMultiProvider: true });
    expect(projDs).toMatchObject({ current: 'deepseek', currentLabel: 'DeepSeek', effectiveMultiProvider: true });

    // activeProvider 从 custom 切到 deepseek：清空 provider:default、prevActive(custom) 与 newActive(deepseek)，保留无关 provider:minimax
    fallbacks.setCodexSnapshot({ ...snap, activeProvider: 'deepseek' });
    expect(fallbacks.getModels('codex', scopeDefault)).toBeUndefined();
    expect(fallbacks.getModels('codex', 'provider:custom')).toBeUndefined();
    expect(fallbacks.getLabels('codex', 'provider:custom')).toBeUndefined();
    expect(fallbacks.getThinking('codex', 'wb/g:deepseek-flash', '', 'provider:custom')).toBeUndefined();
    expect(fallbacks.getModels('codex', scopeDs)).toBeUndefined();
    expect(fallbacks.getModels('codex', scopeMm)).toEqual(['MiniMax-M4']);

    // 同一 provider 的 baseUrl/model/profileModels 等配置变更时，精确失效其自身桶
    fallbacks.setModels('codex', ['deepseek-chat'], scopeDs);
    fallbacks.setCodexSnapshot({
      ...snap,
      activeProvider: 'deepseek',
      providers: snap.providers.map((p) => (p.id === 'deepseek' ? { ...p, baseUrl: 'https://new.deepseek.example' } : p)),
    });
    expect(fallbacks.getModels('codex', scopeDs)).toBeUndefined();
    expect(fallbacks.getModels('codex', scopeMm)).toEqual(['MiniMax-M4']);

    // activeProvider 名不变、删除该激活自定义 provider → 清空 provider:default、codex 裸键与该桶
    fallbacks.setModels('codex', ['ds-old'], scopeDefault);
    fallbacks.setModels('codex', ['ds-bare']);
    fallbacks.setModels('codex', ['ds-old'], scopeDs);
    fallbacks.setCodexSnapshot({
      ...snap,
      activeProvider: 'deepseek',
      providers: snap.providers.filter((p) => p.id !== 'deepseek'),
    });
    expect(fallbacks.getModels('codex', scopeDefault)).toBeUndefined();
    expect(fallbacks.getModels('codex')).toBeUndefined();
    expect(fallbacks.getModels('codex', scopeDs)).toBeUndefined();

    // 非激活态下内置 openai 的 authMode 或 requiresOpenaiAuth 变更 → 清空 provider:openai
    fallbacks.setModels('codex', ['gpt-old'], 'provider:openai');
    fallbacks.setCodexSnapshot({
      ...snap,
      activeProvider: 'minimax',
      authMode: 'chatgpt',
      requiresOpenaiAuth: true,
    });
    expect(fallbacks.getModels('codex', 'provider:openai')).toBeUndefined();

    // 内置 openai 作为 prevActive 切走 → 清空 provider:default 与 provider:openai
    const openAiSnap: CodexConfigSnapshot = { ...snap, activeProvider: 'openai', authMode: 'chatgpt', providers: snap.providers };
    fallbacks.setCodexSnapshot(openAiSnap);
    fallbacks.setModels('codex', ['gpt-old'], scopeDefault);
    fallbacks.setModels('codex', ['gpt-old'], 'provider:openai');
    fallbacks.setCodexSnapshot({ ...openAiSnap, activeProvider: 'minimax' });
    expect(fallbacks.getModels('codex', scopeDefault)).toBeUndefined();
    expect(fallbacks.getModels('codex', 'provider:openai')).toBeUndefined();

    // catalogModels 摘要变更会推进 provider:default 代次并清空旧桶，但不误推进无关非激活 provider:deepseek 代次
    fallbacks.setModels('codex', ['ds-keep'], scopeDs);
    fallbacks.setModels('codex', ['old-default'], scopeDefault);
    const defaultEpochBefore = fallbacks.codexEpoch(scopeDefault);
    const dsEpochBefore = fallbacks.codexEpoch(scopeDs);
    fallbacks.setCodexSnapshot({
      ...openAiSnap,
      activeProvider: 'minimax',
      catalogModels: [{ slug: 'mm-v2', efforts: ['low', 'high'], defaultEffort: 'high' }],
    });
    expect(fallbacks.codexEpoch(scopeDefault)).toBeGreaterThan(defaultEpochBefore);
    expect(fallbacks.getModels('codex', scopeDefault)).toBeUndefined();
    expect(fallbacks.codexEpoch(scopeDs)).toBe(dsEpochBefore);
    expect(fallbacks.getModels('codex', scopeDs)).toEqual(['ds-keep']);
    // 非激活新增 provider 会清掉旧同名桶，不误清无关已存在桶
    fallbacks.setModels('codex', ['stale-new'], 'provider:newprov');
    fallbacks.setCodexSnapshot({
      ...openAiSnap,
      activeProvider: 'minimax',
      catalogModels: [{ slug: 'mm-v2', efforts: ['low', 'high'], defaultEffort: 'high' }],
      providers: [
        ...openAiSnap.providers,
        { id: 'newprov', name: 'NewProv', baseUrl: 'https://np.example/v1', wireApi: 'responses', hasKey: true, ready: true },
      ],
    });
    expect(fallbacks.getModels('codex', 'provider:newprov')).toBeUndefined();
    expect(fallbacks.getModels('codex', scopeDs)).toEqual(['ds-keep']);

    // catalogModels 仅 displayName 变更也必须推进 provider:default 代次并清旧 labels 桶
    fallbacks.setLabels('codex', { 'mm-v2': 'MiniMax Old' }, scopeDefault);
    const labelEpochBefore = fallbacks.codexEpoch(scopeDefault);
    fallbacks.setCodexSnapshot({
      ...openAiSnap,
      activeProvider: 'minimax',
      catalogModels: [{ slug: 'mm-v2', displayName: 'MiniMax Renamed', efforts: ['low', 'high'], defaultEffort: 'high' }],
    });
    expect(fallbacks.codexEpoch(scopeDefault)).toBeGreaterThan(labelEpochBefore);
    expect(fallbacks.getLabels('codex', scopeDefault)).toBeUndefined();
  });

  it('maps ProviderSwitchConfirmRequiredError to RemoteError 4092 and broadcasts on confirmed switch', async () => {
    const meta = makeCodexMeta({ engineSessionId: 'thr_1' });
    let switchedMeta = meta;
    const switchProvider = vi.fn(async (req: { confirmRebuild?: boolean; providerId: string; modelId?: string }) => {
      if (!req.confirmRebuild) {
        throw new ProviderSwitchConfirmRequiredError('DeepSeek', req.modelId ?? 'deepseek-chat');
      }
      switchedMeta = { ...meta, codexProviderId: req.providerId, modelId: req.modelId ?? 'deepseek-chat', engineSessionId: undefined };
      return {
        sessionId: meta.id,
        providerId: req.providerId,
        providerLabel: 'DeepSeek',
        modelId: req.modelId ?? 'deepseek-chat',
        rebuiltThread: true,
      };
    });
    const push = vi.fn();
    const pushRuntime = vi.fn();
    const hydrateEngineCatalog = vi.fn(async () => undefined);
    const buildRuntimeView = vi.fn((m: SessionMeta) => ({
      models: { current: m.modelId, available: [m.modelId] },
      modes: { current: 'default' as const, available: ['default' as const], planMode: false },
    }));

    const getRuntimeCursor = vi.fn(() => ({ producerEpoch: 3, runtimeSeq: 12 }));
    const host = {
      deps: {
        sessions: {
          list: () => [switchedMeta],
          metaOf: (id: string) => (id === meta.id ? switchedMeta : undefined),
          isUndoing: () => false,
          switchProvider,
        },
        service: { push, buildRuntimeView, getRuntimeCursor },
      },
      apps: {},
      engineList: vi.fn(async () => []),
      hydrateEngineCatalog,
      pushRuntime,
    } as unknown as RpcSessionControlHost;

    await expect(
      sessionSwitchProvider(host, {
        sessionId: meta.id,
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      }),
    ).rejects.toMatchObject({ code: 4092, data: { code: 'CONFIRM_REBUILD_REQUIRED' } });

    const ok = await sessionSwitchProvider(host, {
      sessionId: meta.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      confirmRebuild: true,
    });
    expect(ok.result).toMatchObject({ providerId: 'deepseek', modelId: 'deepseek-chat', rebuiltThread: true });
    expect(ok.session.codexProviderId).toBe('deepseek');
    expect(ok.runtime).toMatchObject({ producerEpoch: 3, runtimeSeq: 12 });
    expect(push).toHaveBeenCalledWith('session.updated', expect.objectContaining({ id: meta.id, codexProviderId: 'deepseek' }));
    expect(hydrateEngineCatalog).toHaveBeenCalledWith(switchedMeta);
    expect(pushRuntime).toHaveBeenCalledWith(meta.id);
  });
});
