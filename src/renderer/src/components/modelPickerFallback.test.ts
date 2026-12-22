/**
 * @vitest-environment jsdom
 *
 * modelPickerFallback — Codex 官方订阅无 config.toml 懒启动时遵循目录 `isDefault`（P2-1）。
 */
import { describe, expect, it } from 'vitest';

import { modelPickerFallback } from './modelPickerFallback';

describe('modelPickerFallback — Codex 默认模型回落', () => {
  it('未启动会话（current 为空）优先采用 codexDefaultModel（config.toml model 或目录 isDefault），而非盲取 available[0]', () => {
    const res = modelPickerFallback({
      engine: 'codex',
      current: '',
      runtimeAvailable: [],
      codexSlugs: ['gpt-5.3-codex', 'gpt-5.4'],
      codexDefaultModel: 'gpt-5.4',
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.available).toEqual(['gpt-5.3-codex', 'gpt-5.4']);
    expect(res.active).toBe('gpt-5.4');
  });

  it('已显式选定 current 时优先返回 current，不被 codexDefaultModel 覆盖', () => {
    const res = modelPickerFallback({
      engine: 'codex',
      current: 'gpt-5.3-codex',
      runtimeAvailable: [],
      codexSlugs: ['gpt-5.3-codex', 'gpt-5.4'],
      codexDefaultModel: 'gpt-5.4',
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.active).toBe('gpt-5.3-codex');
  });
});

describe('modelPickerFallback — currentFallbackOnly 来源判定', () => {
  it('Claude 只有 current 兜底时才为 true', () => {
    const res = modelPickerFallback({
      engine: 'claude',
      current: 'sonnet',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.available).toEqual(['sonnet']);
    expect(res.currentFallbackOnly).toBe(true);
  });

  it('Pi 真实静态目录即使只有一项也不是 current 兜底', () => {
    const res = modelPickerFallback({
      engine: 'pi',
      current: 'anthropic/faux-chat',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [{ slug: 'anthropic/faux-chat', provider: 'anthropic', modelID: 'faux-chat', efforts: [] }],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.available).toEqual(['anthropic/faux-chat']);
    expect(res.currentFallbackOnly).toBe(false);
  });

  it('静态目录经隐藏过滤只剩 current 一项仍不冒充启动兜底', () => {
    const res = modelPickerFallback({
      engine: 'codex',
      current: 'gpt-5.3-codex',
      runtimeAvailable: [],
      codexSlugs: ['gpt-5.3-codex', 'gpt-5.4'],
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: ['gpt-5.4'],
    });
    expect(res.available).toEqual(['gpt-5.3-codex']);
    expect(res.currentFallbackOnly).toBe(false);
  });

  it('OMP 静态目录不冒充会话运行时候选，仍等待 models.update', () => {
    const res = modelPickerFallback({
      engine: 'omp',
      current: 'trae/glm-5.3',
      runtimeAvailable: [],
      codexSlugs: [],
      ompCatalog: { models: [{ slug: 'trae/glm-5.3', provider: 'trae', modelID: 'glm-5.3' }] },
      opencodeCatalog: null,
      piModels: [],
      antigravityModels: [],
      hidden: [],
    });
    expect(res.currentFallbackOnly).toBe(true);
  });
});
