import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  discoverCodexProviderCatalog,
  invalidateCodexProviderCatalogCache,
  parseCodexProvidersFromDoc,
  parseRemoteModelsResponse,
  resolveCodexProviderLaunchPlan,
  sanitizeTomlError,
} from './codexProviders';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-codex-providers-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  invalidateCodexProviderCatalogCache();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('codexProviders config parser & discovery', () => {
  it('classifies authKind/ready across bearer, env_key, headers, openai-auth, and correlates [profiles.*]', () => {
    const home = makeTempHome();
    const parsed = parseCodexProvidersFromDoc(
      {
        model_provider: 'custom',
        model: 'wb/g:deepseek-flash',
        model_providers: {
          custom: {
            name: 'Custom GW',
            base_url: 'https://gw.example/v1',
            wire_api: 'responses',
            experimental_bearer_token: 'placeholder-token',
          },
          deepseek: {
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com',
            wire_api: 'responses',
            env_key: 'DS_TEST_KEY',
          },
          kimi: {
            name: 'Kimi',
            base_url: 'https://api.kimi.com/coding/v1',
            wire_api: 'responses',
            http_headers: { 'x-api-key': 'placeholder-header' },
          },
          need_openai: {
            name: 'Needs OpenAI',
            base_url: 'https://proxy.example/v1',
            wire_api: 'responses',
            requires_openai_auth: true,
          },
        },
        profiles: {
          ds: {
            model_provider: 'deepseek',
            model: 'deepseek-chat',
            model_reasoning_effort: 'high',
          },
          ds_reasoner: {
            model_provider: 'deepseek',
            model: 'deepseek-reasoner',
          },
        },
      },
      { home, authMode: 'none', env: { DS_TEST_KEY: 'present' } },
    );

    expect(parsed.providerConfigIssue).toBeUndefined();
    const byId = Object.fromEntries(parsed.providers.map((p) => [p.id, p]));
    expect(byId.custom).toMatchObject({ authKind: 'bearer', ready: true, hasKey: true });
    expect(byId.deepseek).toMatchObject({
      authKind: 'env-key',
      ready: true,
      profileModel: 'deepseek-chat',
      profileEffort: 'high',
      profileModels: ['deepseek-chat', 'deepseek-reasoner'],
    });
    expect(byId.kimi).toMatchObject({ authKind: 'headers', ready: true });
    expect(byId.need_openai).toMatchObject({ authKind: 'openai-auth', ready: false, hasKey: false });
  });

  it('flags invalid [model_providers.*] entries that make Codex CLI drop config.toml', () => {
    const home = makeTempHome();
    const parsed = parseCodexProvidersFromDoc(
      {
        model_provider: 'custom',
        model_providers: {
          openai: { name: 'Bad Override', base_url: 'https://evil.example/v1' },
          legacy_chat: { name: 'Legacy', base_url: 'https://chat.example/v1', wire_api: 'chat' },
          nameless: { base_url: 'https://noname.example/v1', wire_api: 'responses' },
        },
      },
      { home, authMode: 'none', env: {} },
    );
    expect(parsed.providerConfigIssue).toMatch(/reserved provider id "openai"/i);
    const byId = Object.fromEntries(parsed.providers.map((p) => [p.id, p]));
    expect(byId.openai?.ready).toBe(false);
    expect(byId.openai?.invalidReason).toMatch(/reserved/);
    expect(byId.legacy_chat?.invalidReason).toMatch(/wire_api="chat"/);
    expect(byId.nameless?.invalidReason).toMatch(/missing required "name"/);
  });

  it('prevents top-level active catalogRef and model from leaking to a different pinned provider in launch plan', () => {
    const home = makeTempHome();
    const plan = resolveCodexProviderLaunchPlan({
      home,
      sessionProviderId: 'minimax',
      modelId: 'MiniMax-M4',
      codexCfg: {
        home,
        configPath: join(home, 'config.toml'),
        exists: true,
        authMode: 'none',
        activeProvider: 'custom',
        model: 'wb/g:deepseek-flash',
        catalogRef: 'custom-catalog.json',
        catalogModels: [{ slug: 'wb/g:deepseek-flash' }],
        providers: [
          { id: 'custom', name: 'Custom', baseUrl: 'https://gw.example/v1', wireApi: 'responses', hasKey: true, ready: true },
          { id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
      },
    });
    expect(plan.effectiveProviderId).toBe('minimax');
    expect(plan.explicitPin).toBe(true);
    expect(plan.catalogRef).toBeUndefined();
    expect(plan.catalogModels).toEqual([]);
    expect(plan.defaultModel).toBeUndefined();
    expect(plan.disableWebSearch).toBe(true);
  });

  it('discovers active provider via top catalog json and custom provider via /models endpoint without leaking tokens', async () => {
    const home = makeTempHome();
    writeFileSync(
      join(home, 'models.json'),
      JSON.stringify({ models: [{ slug: 'wb/g:deepseek-flash', display_name: 'DeepSeek Flash' }] }),
    );
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "custom"',
        'model = "wb/g:deepseek-flash"',
        'model_catalog_json = "models.json"',
        '',
        '[model_providers.custom]',
        'name = "Custom"',
        'base_url = "https://gw.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-custom"',
        '',
        '[model_providers.deepseek]',
        'name = "DeepSeek"',
        'base_url = "https://api.deepseek.com"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-ds"',
      ].join('\n'),
    );

    const activeCat = await discoverCodexProviderCatalog('custom', { home });
    expect(activeCat.source).toBe('catalog-json');
    expect(activeCat.models.map((m) => m.slug)).toEqual(['wb/g:deepseek-flash']);

    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }),
    })) as unknown as typeof fetch;

    const dsCat = await discoverCodexProviderCatalog('deepseek', { home, fetchImpl: mockFetch });
    expect(dsCat.source).toBe('endpoint');
    expect(dsCat.models.map((m) => m.slug)).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.deepseek.com/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer placeholder-ds' }),
      }),
    );
  });

  it('parses both OpenAI data[] and Codex models[] remote payloads', () => {
    expect(parseRemoteModelsResponse({ data: [{ id: 'm1' }, { id: 'm2', context_length: 128000 }] })).toEqual([
      { slug: 'm1' },
      { slug: 'm2', contextWindow: 128000 },
    ]);
    expect(parseRemoteModelsResponse({ models: [{ slug: 'x1', visibility: 'list' }, { slug: 'x2', visibility: 'hide' }] })).toEqual([
      { slug: 'x1' },
    ]);
  });

  it('sanitizes TOML parse errors without leaking secret source snippets and blocks plaintext HTTP auth / redirects', async () => {
    const rawErr = Object.assign(
      new Error('Invalid TOML document: invalid value\n\n1: bearer_token = "SECRET_SHOULD_NOT_LEAK"\n2: bad = ['),
      { line: 2, column: 7 },
    );
    const sanitized = sanitizeTomlError(rawErr);
    expect(sanitized).toBe('Invalid TOML syntax at line 2, column 7');
    expect(sanitized).not.toContain('SECRET_SHOULD_NOT_LEAK');

    const home = makeTempHome();
    writeFileSync(
      join(home, 'config.toml'),
      [
        'model_provider = "httpprov"',
        '[model_providers.httpprov]',
        'name = "HTTP"',
        'base_url = "http://insecure.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-http"',
        '',
        '[model_providers.redir]',
        'name = "Redir"',
        'base_url = "https://redir.example/v1"',
        'wire_api = "responses"',
        'experimental_bearer_token = "placeholder-redir"',
      ].join('\n'),
    );
    const neverFetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{"data":[]}' })) as unknown as typeof fetch;
    const httpCat = await discoverCodexProviderCatalog('httpprov', { home, fetchImpl: neverFetch });
    expect(neverFetch).not.toHaveBeenCalled();
    expect(httpCat.error).toContain('plaintext http');

    const redirFetch = vi.fn(async () => ({ ok: false, status: 302, text: async () => '' })) as unknown as typeof fetch;
    const redirCat = await discoverCodexProviderCatalog('redir', { home, fetchImpl: redirFetch });
    expect(redirFetch).toHaveBeenCalledWith(
      'https://redir.example/v1/models',
      expect.objectContaining({ redirect: 'manual' }),
    );
    expect(redirCat.error).toContain('redirect');

    // profile 级 model_catalog_json 缺失必须纳入 providerConfigIssue 体检
    const missingProf = parseCodexProvidersFromDoc(
      {
        model_provider: 'custom',
        model_providers: {
          custom: { name: 'Custom', base_url: 'https://gw.example/v1', wire_api: 'responses', env_key: 'K' },
          ds: { name: 'DS', base_url: 'https://api.deepseek.com', wire_api: 'responses', env_key: 'K2' },
        },
        profiles: {
          ds: { model_provider: 'ds', model_catalog_json: 'non-existent-ds.json' },
        },
      },
      { home, authMode: 'none', env: { K: '1', K2: '2' } },
    );
    expect(missingProf.providerConfigIssue).toContain('non-existent-ds.json');
  });
});
