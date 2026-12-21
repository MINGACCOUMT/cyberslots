import { describe, expect, it } from 'vitest';
import {
  CONFIRM_REBUILD_ERROR_TAG,
  CONFIRM_REBUILD_REQUIRED_CODE,
  buildCodexSessionProviderScope,
  codexHostMatchesAny,
  codexProviderDisplayLabel,
  extractCodexHost,
  isConfirmRebuildError,
  resolveCodexCatalogForSession,
  resolveCodexEffectiveProviderId,
  resolveSessionProviderDisplayParts,
  shouldDisableCodexWebSearch,
} from './codexProvider';

describe('codexProvider shared helpers', () => {
  it('resolves effective provider id with session pin priority', () => {
    expect(resolveCodexEffectiveProviderId('deepseek', 'custom')).toBe('deepseek');
    expect(resolveCodexEffectiveProviderId('  kimi  ', 'custom')).toBe('kimi');
    expect(resolveCodexEffectiveProviderId(undefined, 'custom')).toBe('custom');
    expect(resolveCodexEffectiveProviderId('', undefined)).toBe('openai');
  });

  it('keeps Scene A single-provider snapshot as effectiveMultiProvider=false', () => {
    const scope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'none',
        model: 'wb/g:deepseek-flash',
        providers: [
          {
            id: 'custom',
            name: 'custom',
            baseUrl: 'https://gateway.example/v1',
            wireApi: 'responses',
            hasKey: true,
            authKind: 'bearer',
            ready: true,
          },
        ],
      },
    });
    expect(scope).toBeDefined();
    expect(scope?.current).toBe('custom');
    expect(scope?.currentBaseUrl).toBe('https://gateway.example');
    expect(scope?.effectiveMultiProvider).toBe(false);
    expect(scope?.providers.map((p) => p.id)).toEqual(['custom']);
    expect(scope?.providers[0]?.baseUrl).toBe('https://gateway.example');

    // 官方 api.openai.com（含尾随点）不视作自定义中转站，不暴露 baseUrl/currentBaseUrl
    const officialScope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'official-alias',
        authMode: 'none',
        providers: [
          {
            id: 'official-alias',
            name: 'Official',
            baseUrl: 'https://api.openai.com./v1/sk-secret',
            wireApi: 'responses',
            hasKey: true,
            ready: true,
          },
        ],
      },
    });
    expect(officialScope?.currentBaseUrl).toBeUndefined();
    expect(officialScope?.providers[0]?.baseUrl).toBeUndefined();
  });

  it('activates effectiveMultiProvider when >= 2 [model_providers.*] exist and preserves ghost missing pin', () => {
    const scope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'none',
        model: 'wb/g:deepseek-flash',
        providers: [
          { id: 'custom', name: 'Custom Gateway', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
          { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', wireApi: 'responses', hasKey: true, ready: true, profileModel: 'deepseek-chat' },
          { id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
      sessionProviderId: 'deleted-provider',
    });
    expect(scope?.effectiveMultiProvider).toBe(true);
    expect(scope?.current).toBe('deleted-provider');
    expect(scope?.providers[0]).toMatchObject({
      id: 'deleted-provider',
      ready: false,
      unavailableReason: 'provider-not-found',
    });
    expect(scope?.providers.find((p) => p.id === 'deepseek')?.defaultModel).toBe('deepseek-chat');

    // 单真实 Provider + 1 个已删幽灵 pin：effectiveMultiProvider 必须保持 false，避免把场景 A 误翻成多 Provider
    const singlePlusGhost = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'none',
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
      sessionProviderId: 'deleted-provider',
    });
    expect(singlePlusGhost?.effectiveMultiProvider).toBe(false);
    expect(singlePlusGhost?.providers.map((p) => p.id)).toEqual(['deleted-provider', 'custom']);
  });

  it('includes built-in openai when authenticated alongside a custom provider', () => {
    const scope = buildCodexSessionProviderScope({
      snapshot: {
        activeProvider: 'custom',
        authMode: 'chatgpt',
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
    });
    expect(scope?.effectiveMultiProvider).toBe(true);
    expect(scope?.providers.map((p) => p.id)).toEqual(['openai', 'custom']);
    expect(scope?.providers[0]?.ready).toBe(true);
  });

  it('formats session-scoped provider pill WITHOUT stripping slash prefixes like wb/', () => {
    const scope = { effectiveMultiProvider: true, currentLabel: 'wb' };
    expect(resolveSessionProviderDisplayParts('wb/g:deepseek-flash', scope)).toEqual({
      provider: 'wb',
      model: 'wb/g:deepseek-flash',
      combined: 'wb / wb/g:deepseek-flash',
      alreadyPrefixed: false,
    });
    expect(resolveSessionProviderDisplayParts('wb/g:deepseek-flash', { effectiveMultiProvider: false, currentLabel: 'custom' })).toEqual({
      model: 'wb/g:deepseek-flash',
      combined: 'wb/g:deepseek-flash',
      alreadyPrefixed: false,
    });
  });

  it('matches web_search reject hosts on DNS label boundaries without substring false positives', () => {
    expect(extractCodexHost('https://api.minimaxi.com/v1')).toBe('api.minimaxi.com');
    expect(codexHostMatchesAny('https://api.z.ai/v1', ['z.ai'])).toBe(true);
    expect(codexHostMatchesAny('https://api.xyz.ai/v1', ['z.ai'])).toBe(false);
    expect(shouldDisableCodexWebSearch('https://api.minimaxi.com/v1', 'MiniMax-M4')).toBe(true);
    expect(shouldDisableCodexWebSearch('https://api.deepseek.com', 'deepseek-chat')).toBe(false);
    expect(shouldDisableCodexWebSearch('https://relay.example/v1', 'MiniMaxAI/MiniMax-M4')).toBe(true);
    expect(shouldDisableCodexWebSearch('https://api.openai.com/v1', 'gpt-5.4')).toBe(false);
  });

  it('resolves friendly display labels for known and custom providers', () => {
    expect(codexProviderDisplayLabel('openai')).toBe('OpenAI');
    expect(codexProviderDisplayLabel('deepseek')).toBe('DeepSeek');
    expect(codexProviderDisplayLabel('custom', [{ id: 'custom', name: 'My Relay' }])).toBe('My Relay');
  });

  it('recognizes CONFIRM_REBUILD_REQUIRED across object code, rpc data, and IPC tag', () => {
    expect(isConfirmRebuildError({ code: CONFIRM_REBUILD_REQUIRED_CODE })).toBe(true);
    expect(isConfirmRebuildError({ data: { code: CONFIRM_REBUILD_REQUIRED_CODE } })).toBe(true);
    expect(isConfirmRebuildError(new Error(`Error invoking remote method: ${CONFIRM_REBUILD_ERROR_TAG} confirm`))).toBe(true);
    expect(isConfirmRebuildError(new Error('network error'))).toBe(false);
  });

  it('keeps scene A single-provider when default openai is unauthenticated alongside one custom provider', () => {
    const baseSnap = {
      activeProvider: 'openai',
      authMode: 'none' as const,
      providers: [{ id: 'wb', name: 'WB', baseUrl: 'https://wb.example/v1', wireApi: 'responses', hasKey: true, ready: true }],
    };
    const scopeUnauthed = buildCodexSessionProviderScope({ snapshot: baseSnap });
    expect(scopeUnauthed?.effectiveMultiProvider).toBe(false);
    expect(scopeUnauthed?.providers.find((p) => p.id === 'openai')?.unavailableReason).toBe('openai-auth-missing');

    const scopeAuthed = buildCodexSessionProviderScope({ snapshot: { ...baseSnap, authMode: 'chatgpt' } });
    expect(scopeAuthed?.effectiveMultiProvider).toBe(true);

    const scopeNoAuthNeeded = buildCodexSessionProviderScope({
      snapshot: { ...baseSnap, requiresOpenaiAuth: false },
    });
    expect(scopeNoAuthNeeded?.effectiveMultiProvider).toBe(true);
  });

  it('selects pinned non-default provider catalog without falling back to global default efforts', () => {
    const snap = {
      activeProvider: 'custom',
      authMode: 'none' as const,
      providers: [
        { id: 'custom', name: 'Custom', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://d.example/v1', wireApi: 'responses', hasKey: true, ready: true },
      ],
    };
    const globalCatalog = [{ slug: 'global-model', efforts: ['low', 'max'], defaultEffort: 'max' }];
    const dsCatalog = [{ slug: 'ds-model', efforts: ['low', 'medium'], defaultEffort: 'medium' }];

    expect(
      resolveCodexCatalogForSession({
        engine: 'codex',
        sessionProviderId: 'deepseek',
        codexSnap: snap,
        codexProviderCatalogs: {
          deepseek: { providerId: 'deepseek', providerLabel: 'DeepSeek', models: dsCatalog, defaultEffort: 'medium', source: 'endpoint', ready: true },
        },
        globalCatalog,
        globalDefaultEffort: 'max',
        globalDefaultModel: 'global-model',
      }),
    ).toEqual({ catalog: dsCatalog, defaultEffort: 'medium', defaultModel: undefined, catalogReady: true });

    expect(
      resolveCodexCatalogForSession({
        engine: 'codex',
        sessionProviderId: 'deepseek',
        codexSnap: snap,
        codexProviderCatalogs: {},
        globalCatalog,
        globalDefaultEffort: 'max',
        globalDefaultModel: 'global-model',
      }),
    ).toEqual({ catalog: [], defaultEffort: undefined, defaultModel: undefined, catalogReady: false });

    expect(
      resolveCodexCatalogForSession({
        engine: 'codex',
        sessionProviderId: 'custom',
        codexSnap: snap,
        codexProviderCatalogs: {},
        globalCatalog,
        globalDefaultEffort: 'max',
        globalDefaultModel: 'global-model',
      }),
    ).toEqual({ catalog: globalCatalog, defaultEffort: 'max', defaultModel: 'global-model', catalogReady: true });
  });
});
