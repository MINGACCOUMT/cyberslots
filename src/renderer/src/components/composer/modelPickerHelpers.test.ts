/**
 * modelPickerHelpers — slug → provider 分组解析与选择器「当前模型」标题的纯函数契约。
 *
 * 钉住四条用户可见口径：
 *  ① 多 provider 引擎（目录自带 provider 维度）标题恒为 `<provider 友好名>/<短名>`，
 *     不随可见集 / 隐藏黑名单抖动；无 provider 维度引擎（codex / claude / antigravity）不加；
 *  ② 短名已带 provider 前缀（大小写不敏感，认技术 id 与友好名两个候选）或与友好名同字符串时不重复拼；
 *  ③ 组头按 provider 统一（首条为准），同 provider 多条目 `providerName` 不一致也不分裂；
 *  ④ 目录缺当前 slug 时回落 slug 首段（仅 omp / opencode / dsh / pi，kimi 不回落）。
 */
import { describe, expect, it } from 'vitest';

import type { KimiCatalogModel, OmpCatalog, OpencodeCatalog } from '@shared/types';

import {
  activeModelHeading,
  buildModelChoices,
  createModelGroupResolver,
  resolveSessionModelPresentation,
  type ModelGroupSource,
} from './modelPickerHelpers';

const src = (over: Partial<ModelGroupSource> = {}): ModelGroupSource => ({
  engine: undefined,
  piCatalogEngine: false,
  codexCatalog: [],
  ompCatalog: null,
  opencodeCatalog: null,
  dshCatalog: null,
  piModels: [],
  kimiCatalog: undefined,
  ...over,
});

const OMP: OmpCatalog = {
  models: [
    { slug: 'trae/minimax-m4', provider: 'trae', providerName: 'TRAEWORK', modelID: 'minimax-m4', displayName: 'MiniMax M4' },
    { slug: 'qoder/ultimate', provider: 'qoder', providerName: 'QODER', modelID: 'ultimate', displayName: 'Ultimate' },
  ],
};
const OC: OpencodeCatalog = {
  models: [
    // 友好名与技术 id **实质不同**（非大小写变体）：去重必须同时认两个候选，否则拼出 `WB Studio/WB Studio/…`。
    { slug: 'wb/a', providerID: 'wb', providerName: 'WB Studio', modelID: 'a', displayName: 'WB Studio/gpt-5' },
    { slug: 'wb/b', providerID: 'wb', providerName: 'WB Alt', modelID: 'b', displayName: 'Claude' },
    // 短名带的是技术 id 前缀，友好名另一回事：去重同样要拦住，否则拼出 `Qoder Cloud/qoder/ultimate`。
    { slug: 'qoder/two', providerID: 'qoder', providerName: 'Qoder Cloud', modelID: 'two', displayName: 'qoder/ultimate' },
    { slug: 'zen/one', providerID: 'zen', providerName: 'Zen', modelID: 'one', displayName: 'Zen' },
  ],
  defaults: {},
};

describe('activeModelHeading — 前缀口径', () => {
  it('★ omp：静态品牌表优先于目录 providerName（trae → Trae）', () => {
    expect(activeModelHeading(src({ engine: 'omp', ompCatalog: OMP }), 'trae/minimax-m4', 'MiniMax M4')).toBe(
      'Trae/MiniMax M4',
    );
  });

  it('★ 短名已带 provider 前缀：技术 id 与友好名两个候选都认，且大小写不敏感', () => {
    const s = src({ engine: 'opencode', opencodeCatalog: OC });
    // 友好名前缀（与技术 id 实质不同）+ 大小写变体。
    expect(activeModelHeading(s, 'wb/a', 'WB Studio/gpt-5')).toBe('WB Studio/gpt-5');
    expect(activeModelHeading(s, 'wb/a', 'wb studio/gpt-5')).toBe('wb studio/gpt-5');
    // 技术 id 前缀（与友好名实质不同）。
    expect(activeModelHeading(s, 'qoder/two', 'qoder/ultimate')).toBe('qoder/ultimate');
    // 只认其中一个候选就会拼出 `Trae/trae/foo` / `Trae/Trae/foo`。
    expect(activeModelHeading(src({ engine: 'omp', ompCatalog: OMP }), 'trae/minimax-m4', 'trae/minimax-m4')).toBe(
      'trae/minimax-m4',
    );
    expect(activeModelHeading(src({ engine: 'omp', ompCatalog: OMP }), 'trae/minimax-m4', 'Trae/minimax-m4')).toBe(
      'Trae/minimax-m4',
    );
  });

  it('★ 短名与 provider 友好名同字符串（含大小写不同）→ 不拼 `Zen/Zen`', () => {
    const s = src({ engine: 'opencode', opencodeCatalog: OC });
    expect(activeModelHeading(s, 'zen/one', 'Zen')).toBe('Zen');
    expect(activeModelHeading(s, 'zen/one', 'zen')).toBe('zen');
  });

  it('★ 目录缺当前 slug：omp 回落 slug 首段；kimi 不回落（model 键本身即真值）', () => {
    expect(activeModelHeading(src({ engine: 'omp', ompCatalog: OMP }), 'codebuddy/new-model', 'New Model')).toBe(
      'CodeBuddy/New Model',
    );
    const kimiCatalog: KimiCatalogModel[] = [{ model: 'kimi-k3', provider: 'kimi' }] as KimiCatalogModel[];
    const kimi = src({ engine: 'kimi', kimiCatalog });
    expect(activeModelHeading(kimi, 'kimi-k3', 'kimi-k3')).toBe('Kimi/kimi-k3');
    expect(activeModelHeading(kimi, 'p2/ghost', 'Ghost')).toBe('Ghost');
  });

  it('★ 无 provider 维度引擎（codex / claude / antigravity）：带 `/` 的 slug 不加前缀', () => {
    for (const engine of ['codex', 'claude', 'antigravity'] as const) {
      expect(activeModelHeading(src({ engine }), 'vendor/model-x', 'Model X')).toBe('Model X');
    }
    expect(activeModelHeading(src({ engine: 'claude' }), 'sonnet', 'wb/g:deepseek-flash（Sonnet）')).toBe(
      'wb/g:deepseek-flash（Sonnet）',
    );
  });

  it('activeId 或 label 为空 → 原样返回', () => {
    const s = src({ engine: 'omp', ompCatalog: OMP });
    expect(activeModelHeading(s, '', 'MiniMax M4')).toBe('MiniMax M4');
    expect(activeModelHeading(s, 'trae/minimax-m4', '')).toBe('');
  });
});

describe('createModelGroupResolver — 组头口径', () => {
  it('★ opencode：组头按 provider 统一（首条为准），同 provider 多条目 providerName 不一致也不分裂', () => {
    const groupOf = createModelGroupResolver(src({ engine: 'opencode', opencodeCatalog: OC }));
    expect(groupOf('wb/a')).toEqual({ group: 'wb', groupLabel: 'WB Studio' });
    expect(groupOf('wb/b')).toEqual({ group: 'wb', groupLabel: 'WB Studio' });
    expect(groupOf('zen/one')).toEqual({ group: 'zen', groupLabel: 'Zen' });
  });

  it('★ 同 slug 重复条目：provider 取首条为准', () => {
    const groupOf = createModelGroupResolver(
      src({
        engine: 'omp',
        ompCatalog: {
          models: [
            { slug: 'dup/x', provider: 'alpha', modelID: 'x' },
            { slug: 'dup/x', provider: 'beta', modelID: 'x' },
          ],
        },
      }),
    );
    expect(groupOf('dup/x').group).toBe('alpha');
  });

  it('★ 条目 provider 为空串：不误触发 slug 首段回落（上游正规化保证 omp/opencode 不可达）', () => {
    const groupOf = createModelGroupResolver(
      src({ engine: 'omp', ompCatalog: { models: [{ slug: 'x/y', provider: '', modelID: 'y' }] } }),
    );
    expect(groupOf('x/y')).toEqual({ group: '', groupLabel: '' });
  });

  it('无 provider 维度引擎恒返回空组', () => {
    const groupOf = createModelGroupResolver(src({ engine: 'codex' }));
    expect(groupOf('openai/gpt-5')).toEqual({ group: '', groupLabel: '' });
  });
});

describe('buildModelChoices — 列表行口径', () => {
  it('★ 二级列表 `label` 恒为短名（契约 102）：前缀只进仪表盘标题行，不得污染列表行', () => {
    const shortNames: Record<string, string> = { 'wb/a': 'GPT-5', 'wb/b': 'Claude', 'zen/one': 'Zen' };
    const choices = buildModelChoices({
      ...src({ engine: 'opencode', opencodeCatalog: OC }),
      available: ['wb/a', 'wb/b', 'zen/one'],
      labelFor: (slug) => shortNames[slug] ?? slug,
    });
    // label 与 labelFor 逐字一致（不拼 provider 前缀）；provider 只由 group/groupLabel 表达。
    expect(choices.map((o) => o.label)).toEqual(['GPT-5', 'Claude', 'Zen']);
    expect(choices.map((o) => o.value)).toEqual(['wb/a', 'wb/b', 'zen/one']);
    expect(choices.map((o) => o.group)).toEqual(['wb', 'wb', 'zen']);
    // 同 provider 多条目组头统一（首条为准），不随条目 providerName 分裂。
    expect(choices.map((o) => o.groupLabel)).toEqual(['WB Studio', 'WB Studio', 'Zen']);
  });
});

describe('resolveSessionModelPresentation — 三态 multiProvider', () => {
  it('多 provider 返回 multiProvider=true 与带前缀 parts；单 provider 返回 false 与无前缀 parts', () => {
    const multi = resolveSessionModelPresentation({
      ...src({ engine: 'omp', ompCatalog: OMP }),
      available: ['trae/minimax-m4', 'qoder/ultimate'],
      activeId: 'trae/minimax-m4',
      labelFor: (s) => (s === 'trae/minimax-m4' ? 'MiniMax M4' : 'Ultimate'),
      shortLabelFor: (s) => (s === 'trae/minimax-m4' ? 'MiniMax M4' : 'Ultimate'),
      showModelProvider: true,
    });
    expect(multi.multiProvider).toBe(true);
    expect(multi.activeShortParts.combined).toBe('Trae/MiniMax M4');

    const single = resolveSessionModelPresentation({
      ...src({ engine: 'omp', ompCatalog: OMP }),
      available: ['trae/minimax-m4'],
      activeId: 'trae/minimax-m4',
      labelFor: () => 'MiniMax M4',
      shortLabelFor: () => 'MiniMax M4',
      showModelProvider: true,
    });
    expect(single.multiProvider).toBe(false);
    expect(single.activeShortParts.combined).toBe('MiniMax M4');
  });

  it('Kimi 缺少目录/providers 映射且已知 provider < 2 时返回 multiProvider=undefined（待水合）', () => {
    const unknown = resolveSessionModelPresentation({
      ...src({ engine: 'kimi' }),
      available: ['GLM 5.3', 'Kimi K3'],
      activeId: 'GLM 5.3',
      labelFor: (s) => s,
      shortLabelFor: (s) => s,
      showModelProvider: true,
    });
    expect(unknown.multiProvider).toBeUndefined();
    expect(unknown.activeShortParts.combined).toBe('GLM 5.3');
  });

  it('无 provider 维度引擎（claude）恒 multiProvider=false 且不拼前缀', () => {
    const claude = resolveSessionModelPresentation({
      ...src({ engine: 'claude' }),
      available: ['sonnet', 'opus'],
      activeId: 'sonnet',
      labelFor: () => 'wb/g:deepseek-flash（Sonnet）',
      shortLabelFor: () => 'wb/g:deepseek-flash（Sonnet）',
      showModelProvider: true,
    });
    expect(claude.multiProvider).toBe(false);
    expect(claude.activeShortParts.combined).toBe('wb/g:deepseek-flash（Sonnet）');
  });

  it('Codex 会话级 providerScope：场景 A 单 provider 零改动；场景 B 多 provider 显示 provider 且保留 wb/ 模型前缀', () => {
    const sceneA = resolveSessionModelPresentation({
      ...src({ engine: 'codex' }),
      available: ['wb/g:deepseek-flash', 'minimax-m4'],
      activeId: 'wb/g:deepseek-flash',
      labelFor: (s) => s,
      shortLabelFor: (s) => s,
      showModelProvider: true,
      providerScope: {
        kind: 'codex-provider',
        current: 'custom',
        currentLabel: 'custom',
        providers: [{ id: 'custom', label: 'custom', ready: true }],
        effectiveMultiProvider: false,
      },
    });
    expect(sceneA.multiProvider).toBe(false);
    expect(sceneA.activeParts.combined).toBe('wb/g:deepseek-flash');
    expect(sceneA.activeShortParts.provider).toBeUndefined();
    expect(sceneA.activeShortParts.model).toBe('wb/g:deepseek-flash');

    const sceneB = resolveSessionModelPresentation({
      ...src({ engine: 'codex' }),
      available: ['wb/g:deepseek-flash', 'minimax-m4'],
      activeId: 'wb/g:deepseek-flash',
      labelFor: (s) => s,
      shortLabelFor: (s) => s,
      showModelProvider: true,
      providerScope: {
        kind: 'codex-provider',
        current: 'custom',
        currentLabel: 'wb',
        providers: [
          { id: 'custom', label: 'wb', ready: true },
          { id: 'deepseek', label: 'DeepSeek', ready: true },
        ],
        effectiveMultiProvider: true,
      },
    });
    expect(sceneB.multiProvider).toBe(true);
    expect(sceneB.activeParts.combined).toBe('wb / wb/g:deepseek-flash');
    expect(sceneB.activeShortParts.provider).toBe('wb');
    expect(sceneB.activeShortParts.model).toBe('wb/g:deepseek-flash');
    expect(sceneB.activeShortParts.alreadyPrefixed).toBe(false);
  });

  it('方案 Y（1B 口径）：always 放开单 Provider、never 隐藏、Claude 自定义端点按 showProviderHost 决定是否露 host', () => {
    // 1. Codex 单自定义表（CCS 覆写场景）：1B 原样显示 custom，但 activeEndpointHost 暴露脱敏 host
    const codexSingleAlways = resolveSessionModelPresentation({
      ...src({ engine: 'codex' }),
      available: ['gpt-6.3-astra'],
      activeId: 'gpt-6.3-astra',
      labelFor: (s) => s,
      shortLabelFor: (s) => s,
      showModelProvider: true,
      modelProviderMode: 'always',
      showProviderHost: true,
      providerScope: {
        kind: 'codex-provider',
        current: 'custom',
        currentLabel: 'custom',
        currentBaseUrl: 'https://user:pass@relay-a.example.com/v1?k=1',
        providers: [{ id: 'custom', label: 'custom', baseUrl: 'https://relay-a.example.com/v1', ready: true }],
        effectiveMultiProvider: false,
      },
    });
    expect(codexSingleAlways.pillShouldShowProvider).toBe(true);
    expect(codexSingleAlways.activeParts.provider).toBe('custom');
    expect(codexSingleAlways.activeShortParts.provider).toBe('custom');
    expect(codexSingleAlways.activeEndpointHost).toBe('relay-a.example.com');
    expect(codexSingleAlways.activeEndpointBaseUrl).toBe('https://relay-a.example.com');

    // Codex 显式写官方 api.openai.com（含尾随点）不视为自定义中转站
    const codexOfficial = resolveSessionModelPresentation({
      ...src({ engine: 'codex' }),
      available: ['gpt-5'],
      activeId: 'gpt-5',
      labelFor: (s) => s,
      shortLabelFor: (s) => s,
      showModelProvider: true,
      modelProviderMode: 'always',
      showProviderHost: true,
      providerScope: {
        kind: 'codex-provider',
        current: 'openai-custom',
        currentLabel: 'OpenAI',
        currentBaseUrl: 'https://api.openai.com./v1',
        providers: [{ id: 'openai-custom', label: 'OpenAI', baseUrl: 'https://api.openai.com./v1', ready: true }],
        effectiveMultiProvider: false,
      },
    });
    expect(codexOfficial.activeEndpointHost).toBeUndefined();
    expect(codexOfficial.activeEndpointBaseUrl).toBeUndefined();

    // 2. Claude 自定义 ANTHROPIC_BASE_URL：always + Host 关 → 自定义（不泄域名）；always + Host 开 → host
    const claudeAlwaysNoHost = resolveSessionModelPresentation({
      ...src({ engine: 'claude' }),
      available: ['sonnet'],
      activeId: 'sonnet',
      labelFor: () => 'glm-5.3-flash（Sonnet）',
      shortLabelFor: () => 'glm-5.3-flash',
      showModelProvider: true,
      modelProviderMode: 'always',
      showProviderHost: false,
      claudeCustomBaseUrl: 'https://user:secret@relay-a.example.com/v1/sk-token?token=x',
      customFallbackLabel: '自定义',
    });
    expect(claudeAlwaysNoHost.pillShouldShowProvider).toBe(true);
    expect(claudeAlwaysNoHost.activeParts.provider).toBe('自定义');
    expect(claudeAlwaysNoHost.activeShortParts.provider).toBe('自定义');
    expect(claudeAlwaysNoHost.activeEndpointHost).toBe('relay-a.example.com');
    expect(claudeAlwaysNoHost.activeEndpointBaseUrl).toBe('https://relay-a.example.com');

    const claudeAlwaysWithHost = resolveSessionModelPresentation({
      ...src({ engine: 'claude' }),
      available: ['sonnet'],
      activeId: 'sonnet',
      labelFor: () => 'glm-5.3-flash（Sonnet）',
      shortLabelFor: () => 'glm-5.3-flash',
      showModelProvider: true,
      modelProviderMode: 'always',
      showProviderHost: true,
      claudeCustomBaseUrl: 'https://relay-a.example.com/v1',
      customFallbackLabel: '自定义',
    });
    expect(claudeAlwaysWithHost.pillShouldShowProvider).toBe(true);
    expect(claudeAlwaysWithHost.activeParts.provider).toBe('relay-a.example.com');
    expect(claudeAlwaysWithHost.activeShortParts.provider).toBe('relay-a.example.com');

    // 3. Claude 官方端点（含尾随点）：always 显示 Anthropic，无 activeEndpointHost / activeEndpointBaseUrl
    const claudeOfficialAlways = resolveSessionModelPresentation({
      ...src({ engine: 'claude' }),
      available: ['sonnet'],
      activeId: 'sonnet',
      labelFor: () => 'Claude Sonnet',
      shortLabelFor: () => 'Sonnet',
      showModelProvider: true,
      modelProviderMode: 'always',
      showProviderHost: true,
      claudeCustomBaseUrl: 'https://api.anthropic.com./v1',
    });
    expect(claudeOfficialAlways.activeParts.provider).toBe('Anthropic');
    expect(claudeOfficialAlways.activeShortParts.provider).toBe('Anthropic');
    expect(claudeOfficialAlways.activeEndpointHost).toBeUndefined();
    expect(claudeOfficialAlways.activeEndpointBaseUrl).toBeUndefined();

    // 4. 单 Provider omp 在 always 模式下仪表盘与胶囊同显 provider；never 模式下 activeShortParts 不含 provider
    const ompAlways = resolveSessionModelPresentation({
      ...src({ engine: 'omp', ompCatalog: OMP }),
      available: ['trae/minimax-m4'],
      activeId: 'trae/minimax-m4',
      labelFor: () => 'MiniMax M4',
      shortLabelFor: () => 'MiniMax M4',
      showModelProvider: true,
      modelProviderMode: 'always',
    });
    expect(ompAlways.pillShouldShowProvider).toBe(true);
    expect(ompAlways.activeParts.provider).toBe('Trae');
    expect(ompAlways.activeShortParts.provider).toBe('Trae');

    const ompNever = resolveSessionModelPresentation({
      ...src({ engine: 'omp', ompCatalog: OMP }),
      available: ['trae/minimax-m4', 'qoder/cantus'],
      activeId: 'trae/minimax-m4',
      labelFor: () => 'MiniMax M4',
      shortLabelFor: () => 'MiniMax M4',
      showModelProvider: false,
      modelProviderMode: 'never',
    });
    expect(ompNever.pillShouldShowProvider).toBe(false);
    expect(ompNever.activeShortParts.provider).toBeUndefined();
    expect(ompNever.activeShortParts.combined).toBe('MiniMax M4');
    expect(ompNever.activeParts.provider).toBe('Trae');
  });

  it('★ 跨引擎 Host 隔离（P1-1）与 OMP/OpenCode/Kimi 模型级 baseUrl 生效', () => {
    const kimiProviders = [
      {
        id: 'openai',
        baseUrl: 'https://kimi-secret.example.com/v1',
        models: [
          { alias: 'm-prov', model: 'm-prov' },
          { alias: 'm-override', model: 'm-override', baseUrl: 'https://kimi-model-override.example.org/v1/sk-hide' },
        ],
      },
    ];

    // 1. OpenCode / OMP / Pi 存在同名 provider "openai" 时绝不得串台读取 Kimi 的 baseUrl
    const ocRes = resolveSessionModelPresentation({
      ...src({
        engine: 'opencode',
        opencodeCatalog: {
          models: [{ slug: 'openai/gpt-5', providerID: 'openai', providerName: 'OpenAI', modelID: 'gpt-5' }],
          defaults: {},
        },
        kimiProviders,
      }),
      available: ['openai/gpt-5'],
      activeId: 'openai/gpt-5',
      labelFor: () => 'GPT-5',
      shortLabelFor: () => 'GPT-5',
      showModelProvider: true,
    });
    expect(ocRes.activeEndpointHost).toBeUndefined();
    expect(ocRes.options[0]?.groupHost).toBeUndefined();

    // 2. OMP 与 OpenCode 自身目录的 baseUrl 正常生效且仅保留 origin
    const ompWithUrl = resolveSessionModelPresentation({
      ...src({
        engine: 'omp',
        ompCatalog: {
          models: [
            {
              slug: 'openai/gpt-5',
              provider: 'openai',
              modelID: 'gpt-5',
              baseUrl: 'https://omp-relay.example.com/v1/sk-secret',
            },
          ],
        },
        kimiProviders,
      }),
      available: ['openai/gpt-5'],
      activeId: 'openai/gpt-5',
      labelFor: () => 'GPT-5',
      shortLabelFor: () => 'GPT-5',
      showModelProvider: true,
    });
    expect(ompWithUrl.activeEndpointHost).toBe('omp-relay.example.com');
    expect(ompWithUrl.activeEndpointBaseUrl).toBe('https://omp-relay.example.com');

    // 3. Kimi 优先使用模型级 baseUrl，缺省回退 provider 级 baseUrl（均仅保留 origin）
    const kimiRes = resolveSessionModelPresentation({
      ...src({ engine: 'kimi', kimiProviders }),
      available: ['m-prov', 'm-override'],
      activeId: 'm-override',
      labelFor: (s) => s,
      shortLabelFor: (s) => s,
      showModelProvider: true,
    });
    expect(kimiRes.options.find((o) => o.value === 'm-prov')?.groupBaseUrl).toBe('https://kimi-secret.example.com');
    expect(kimiRes.options.find((o) => o.value === 'm-override')?.groupBaseUrl).toBe(
      'https://kimi-model-override.example.org',
    );
    expect(kimiRes.activeEndpointHost).toBe('kimi-model-override.example.org');
  });
});
