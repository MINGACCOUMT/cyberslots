/**
 * useEngineCatalogLoading — 桌面端引擎异步模型目录加载态的统一订阅 hook。
 *
 * 以**单一**原始布尔选择器订阅 `chatStore`，避免无关引擎加载状态抖动触发当前
 * 选择器重渲染；状态判定完全委托 `@shared/modelLoading` 的穷举查表。
 */

import type { EngineModelCatalogSource } from '@shared/engines';
import { isEngineCatalogLoading, type EngineCatalogEntryState } from '@shared/modelLoading';
import type { EngineId } from '@shared/types';

import { antigravityCatalogTargetKey } from '@shared/antigravity';
import { useChatStore } from '../store/chatStore';

export interface UseEngineCatalogLoadingOptions {
  /** 目录作用域：`session` 读单槽/活跃槽，`pool` 读跨账号总集。默认 `session`。 */
  scope?: 'session' | 'pool';
  /** 会话绑定的账号槽（仅 `scope !== 'pool'` 时生效）。 */
  slot?: number;
  /** 会话级 Provider ID（如 Codex 非默认 `[model_providers.*]`）。 */
  providerId?: string;
  /** 挂载即自动拉取的宿主显式开启：首帧未落地时即返回 true。 */
  treatUnloadedAsLoading?: boolean;
}

export function useEngineCatalogLoading(
  engine: EngineId | undefined,
  opts?: UseEngineCatalogLoadingOptions,
): boolean {
  const scope = opts?.scope ?? 'session';
  const slot = opts?.slot;
  const providerId = opts?.providerId;
  const treatUnloadedAsLoading = opts?.treatUnloadedAsLoading === true;

  return useChatStore((s) => {
    const agyKey =
      scope === 'pool'
        ? antigravityCatalogTargetKey(undefined)
        : antigravityCatalogTargetKey(slot ?? 'active');
    return isEngineCatalogLoading(
      engine,
      {
        'omp-catalog': { loaded: s.ompCatalog != null, loading: s.ompCatalogLoading === true },
        'opencode-catalog': {
          loaded: s.opencodeCatalog != null,
          loading: s.opencodeCatalogLoading === true,
        },
        'dsh-catalog': { loaded: s.dshCatalog != null, loading: s.dshCatalogLoading === true },
        'kimi-catalog': scope === 'pool' ? { loading: s.kimiCatalogLoading === true } : undefined,
        'pi-probe': { loading: s.piCatalogLoading === true },
        'antigravity-probe': { loading: s.antigravityCatalogLoading?.[agyKey] === true },
        'codex-config': {
          loading: Boolean(providerId && s.codexProviderCatalogLoading?.[providerId]),
        },
        'claude-aliases': undefined,
      } satisfies Record<EngineModelCatalogSource, EngineCatalogEntryState | undefined>,
      { treatUnloadedAsLoading },
    );
  });
}
