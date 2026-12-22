import { describe, expect, it } from 'vitest';

import {
  isEngineCatalogLoading,
  resolveModelListLoading,
  type EngineCatalogLoadingSnapshot,
} from './modelLoading';
import type { EngineId } from './types';

const allSettled = (
  over: EngineCatalogLoadingSnapshot = {},
): EngineCatalogLoadingSnapshot => ({
  'omp-catalog': { loaded: true, loading: false },
  'opencode-catalog': { loaded: true, loading: false },
  'dsh-catalog': { loaded: true, loading: false },
  'kimi-catalog': { loading: false },
  'pi-probe': { loading: false },
  'antigravity-probe': { loading: false },
  'codex-config': { loading: false },
  ...over,
});

describe('isEngineCatalogLoading', () => {
  it('覆盖全部 8 引擎的异步目录加载判据与未知引擎兜底', () => {
    const engines: readonly EngineId[] = [
      'claude',
      'codex',
      'kimi',
      'opencode',
      'omp',
      'pi',
      'dsh',
      'antigravity',
    ];
    for (const engine of engines) {
      expect(isEngineCatalogLoading(engine, allSettled()), engine).toBe(false);
    }
    expect(isEngineCatalogLoading(undefined, allSettled({ 'omp-catalog': { loaded: false, loading: false } }))).toBe(false);
    expect(isEngineCatalogLoading('unknown' as EngineId, allSettled({ 'omp-catalog': { loaded: false, loading: true } }))).toBe(false);

    // 显式 loading=true 无论 treatUnloadedAsLoading 开关如何都为 true。
    expect(isEngineCatalogLoading('omp', allSettled({ 'omp-catalog': { loaded: true, loading: true } }))).toBe(true);
    expect(isEngineCatalogLoading('opencode', allSettled({ 'opencode-catalog': { loaded: true, loading: true } }))).toBe(true);
    expect(isEngineCatalogLoading('dsh', allSettled({ 'dsh-catalog': { loaded: true, loading: true } }))).toBe(true);
    expect(isEngineCatalogLoading('kimi', allSettled({ 'kimi-catalog': { loading: true } }))).toBe(true);
    expect(isEngineCatalogLoading('pi', allSettled({ 'pi-probe': { loading: true } }))).toBe(true);
    expect(isEngineCatalogLoading('antigravity', allSettled({ 'antigravity-probe': { loading: true } }))).toBe(true);
    expect(isEngineCatalogLoading('codex', allSettled({ 'codex-config': { loading: true } }))).toBe(true);
    expect(isEngineCatalogLoading('codex', allSettled({ 'codex-config': undefined }))).toBe(false);

    // 静态 claude-aliases 永不等待异步目录。
    expect(
      isEngineCatalogLoading(
        'claude',
        allSettled({
          'claude-aliases': { loaded: false, loading: true },
          'omp-catalog': { loaded: false, loading: true },
        }),
        { treatUnloadedAsLoading: true },
      ),
    ).toBe(false);
  });

  it('treatUnloadedAsLoading 默认关闭（非拉取视图不恒亮），开启后仅对自动拉取源的首帧置真', () => {
    const unloaded = allSettled({
      'omp-catalog': { loaded: false, loading: false },
      'opencode-catalog': { loaded: false, loading: false },
      'dsh-catalog': { loaded: false, loading: false },
      'kimi-catalog': { loaded: false, loading: false },
      'pi-probe': { loaded: false, loading: false },
      'antigravity-probe': { loaded: false, loading: false },
      'codex-config': { loaded: false, loading: false },
    });
    expect(isEngineCatalogLoading('omp', unloaded)).toBe(false);
    expect(isEngineCatalogLoading('opencode', unloaded)).toBe(false);
    expect(isEngineCatalogLoading('dsh', unloaded)).toBe(false);

    expect(isEngineCatalogLoading('omp', unloaded, { treatUnloadedAsLoading: true })).toBe(true);
    expect(isEngineCatalogLoading('opencode', unloaded, { treatUnloadedAsLoading: true })).toBe(true);
    expect(isEngineCatalogLoading('dsh', unloaded, { treatUnloadedAsLoading: true })).toBe(true);
    expect(isEngineCatalogLoading('kimi', unloaded, { treatUnloadedAsLoading: true })).toBe(false);
    expect(isEngineCatalogLoading('pi', unloaded, { treatUnloadedAsLoading: true })).toBe(false);
    expect(isEngineCatalogLoading('antigravity', unloaded, { treatUnloadedAsLoading: true })).toBe(false);
    expect(isEngineCatalogLoading('codex', unloaded, { treatUnloadedAsLoading: true })).toBe(false);
  });
});

describe('resolveModelListLoading', () => {
  it('local：starting 且无运行时候选 → 全引擎统一进入 runtime-starting，即使 current 为空', () => {
    expect(
      resolveModelListLoading({
        mode: 'local',
        sessionStatus: 'starting',
        runtimeAvailableCount: 0,
        catalogLoading: false,
        currentFallbackOnly: true,
        hasCurrent: false,
      }),
    ).toEqual({
      showLoading: true,
      runtimePending: true,
      catalogLoading: false,
      disableChoices: false,
      phase: 'runtime-starting',
    });

    expect(
      resolveModelListLoading({
        mode: 'local',
        sessionStatus: 'starting',
        runtimeAvailableCount: 0,
        catalogLoading: false,
        currentFallbackOnly: true,
        hasCurrent: true,
      }),
    ).toEqual({
      showLoading: true,
      runtimePending: true,
      catalogLoading: false,
      disableChoices: true,
      phase: 'runtime-starting',
    });
  });

  it('local：starting 且已有运行时候选 → runtimePending 必须为 false（防假亮）', () => {
    expect(
      resolveModelListLoading({
        mode: 'local',
        sessionStatus: 'starting',
        runtimeAvailableCount: 2,
        catalogLoading: false,
        currentFallbackOnly: false,
        hasCurrent: true,
      }),
    ).toEqual({
      showLoading: false,
      runtimePending: false,
      catalogLoading: false,
      disableChoices: false,
      phase: 'ready',
    });
  });

  it('local：非 starting 态仅 catalogLoading 时不得禁用 current 兜底项', () => {
    for (const status of ['idle', 'closed', 'error', undefined] as const) {
      expect(
        resolveModelListLoading({
          mode: 'local',
          sessionStatus: status,
          runtimeAvailableCount: 0,
          catalogLoading: true,
          currentFallbackOnly: true,
          hasCurrent: true,
        }),
        String(status),
      ).toEqual({
        showLoading: true,
        runtimePending: false,
        catalogLoading: true,
        disableChoices: false,
        phase: 'catalog-loading',
      });
    }
  });

  it('local：runtime + catalog 双在途 → both，完成后 ready', () => {
    expect(
      resolveModelListLoading({
        mode: 'local',
        sessionStatus: 'starting',
        runtimeAvailableCount: 0,
        catalogLoading: true,
        currentFallbackOnly: true,
        hasCurrent: true,
      }),
    ).toEqual({
      showLoading: true,
      runtimePending: true,
      catalogLoading: true,
      disableChoices: true,
      phase: 'both',
    });

    expect(
      resolveModelListLoading({
        mode: 'local',
        sessionStatus: 'starting',
        runtimeAvailableCount: 0,
        catalogLoading: false,
        currentFallbackOnly: false,
        hasCurrent: true,
      }),
    ).toEqual({
      showLoading: true,
      runtimePending: true,
      catalogLoading: false,
      disableChoices: false,
      phase: 'runtime-starting',
    });
  });

  it('remote（契约 380）：只消费 remotePending，catalogLoading 单独置真时不禁用占位项', () => {
    expect(
      resolveModelListLoading({
        mode: 'remote',
        remotePending: true,
        catalogLoading: true,
      }),
    ).toEqual({
      showLoading: true,
      runtimePending: true,
      catalogLoading: true,
      disableChoices: false,
      phase: 'both',
    });

    expect(
      resolveModelListLoading({
        mode: 'remote',
        remotePending: true,
        disableProvisional: true,
      }).disableChoices,
    ).toBe(true);

    expect(
      resolveModelListLoading({
        mode: 'remote',
        remotePending: false,
        catalogLoading: true,
        disableProvisional: true,
      }),
    ).toEqual({
      showLoading: true,
      runtimePending: false,
      catalogLoading: true,
      disableChoices: false,
      phase: 'catalog-loading',
    });

    expect(
      resolveModelListLoading({
        mode: 'remote',
        remotePending: false,
      }),
    ).toEqual({
      showLoading: false,
      runtimePending: false,
      catalogLoading: false,
      disableChoices: false,
      phase: 'ready',
    });
  });
});
