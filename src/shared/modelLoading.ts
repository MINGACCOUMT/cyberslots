/**
 * modelLoading — 全引擎模型列表加载态单一真源（纯函数，双端共用）。
 *
 * 将「会话启动期运行时候选未到（runtimePending）」与「引擎异步目录拉取在途
 * （catalogLoading）」正交拆解，并按 `EngineModelCatalogSource` 穷举查表驱动
 * （新增引擎只登记 manifest 与表项，严禁再在 UI 里散写引擎专属 loading 判据）：
 *   - `mode: 'local'`（桌面端）：持有 runtime 列表与本地目录缓存，可按
 *     `sessionStatus === 'starting' && runtimeAvailableCount === 0` 推导 `runtimePending`；
 *   - `mode: 'remote'`（手机端）：严守契约 380，只信主进程投影的 `remotePending`，
 *     类型层面杜绝消费端用 `sessionStatus === 'starting'` 本地复算。
 *
 * 依赖纪律（R2）：仅依赖 `./engines` 与 `./types` 的纯数据/类型，零 React/DOM/Node。
 */

import { engineManifest, type EngineModelCatalogSource } from './engines';
import type { EngineId, SessionStatus } from './types';

export type ModelListLoadingPhase =
  | 'ready'
  | 'runtime-starting'
  | 'catalog-loading'
  | 'both';

export interface ModelListLoadingState {
  /** 是否应展示模型加载指示（紧凑转圈胶囊 / 仪表盘提示行 / 列表加载行）。 */
  readonly showLoading: boolean;
  /** 会话运行时候选列表尚未到达（桌面：starting 且无运行时候选；远端：主进程 `models.pending`）。 */
  readonly runtimePending: boolean;
  /** 当前引擎的异步目录拉取仍未完成或正在请求中。 */
  readonly catalogLoading: boolean;
  /** 是否仅因「唯一候选由 current 兜底合成且仍在启动」而禁用候选行。 */
  readonly disableChoices: boolean;
  /** 结构化阶段，便于测试、诊断与未来扩展。 */
  readonly phase: ModelListLoadingPhase;
}

export type ModelListLoadingInput =
  | {
      /** 桌面 / 本地宿主：持有运行时候选集与目录缓存。 */
      readonly mode: 'local';
      readonly sessionStatus: SessionStatus | undefined;
      readonly runtimeAvailableCount: number;
      readonly catalogLoading: boolean;
      readonly currentFallbackOnly: boolean;
      readonly hasCurrent: boolean;
    }
  | {
      /** 远程消费端（手机 PWA）：严格消费主进程投影的 `models.pending`（契约 380）。 */
      readonly mode: 'remote';
      readonly remotePending: boolean;
      readonly catalogLoading?: boolean;
      readonly disableProvisional?: boolean;
    };

/** 单个目录源的加载状态（按 `EngineModelCatalogSource` 索引，新增引擎无需改结构）。 */
export interface EngineCatalogEntryState {
  /** 是否已完成至少一次加载尝试（成功或失败落盘均算 true）。 */
  readonly loaded?: boolean;
  /** 当前是否有请求正在途。 */
  readonly loading: boolean;
}

export type EngineCatalogLoadingSnapshot = Partial<
  Record<EngineModelCatalogSource, EngineCatalogEntryState>
>;

export interface IsEngineCatalogLoadingOptions {
  /** 是否把「挂载即自动拉取的异步目录尚未首次落地」视作加载中（默认 false，防非拉取视图恒亮）。 */
  readonly treatUnloadedAsLoading?: boolean;
}

/** 哪些目录源在自动拉取宿主的首帧（loaded===false）应视作待加载。 */
const UNLOADED_COUNTS_AS_LOADING: Record<EngineModelCatalogSource, boolean> = {
  'omp-catalog': true,
  'opencode-catalog': true,
  'dsh-catalog': true,
  'kimi-catalog': false,
  'pi-probe': false,
  'antigravity-probe': false,
  'codex-config': false,
  'claude-aliases': false,
};

/** 穷举判断某引擎对应的异步模型目录当前是否仍在加载（未知引擎安全返回 false）。 */
export function isEngineCatalogLoading(
  engine: EngineId | undefined,
  snapshot: EngineCatalogLoadingSnapshot,
  opts?: IsEngineCatalogLoadingOptions,
): boolean {
  const source = engine ? engineManifest(engine)?.modelCatalogSource : undefined;
  if (!source || source === 'claude-aliases') return false;
  const entry = snapshot[source];
  if (!entry) return false;
  if (entry.loading) return true;
  return opts?.treatUnloadedAsLoading === true && UNLOADED_COUNTS_AS_LOADING[source] && entry.loaded === false;
}

/** 统一推导模型选择器加载状态与兜底禁用位。 */
export function resolveModelListLoading(input: ModelListLoadingInput): ModelListLoadingState {
  const runtimePending =
    input.mode === 'remote'
      ? input.remotePending === true
      : input.sessionStatus === 'starting' && input.runtimeAvailableCount === 0;
  const catalogLoading = input.catalogLoading === true;
  const showLoading = runtimePending || catalogLoading;
  const disableChoices =
    input.mode === 'remote'
      ? input.disableProvisional === true && runtimePending
      : runtimePending && input.hasCurrent && input.currentFallbackOnly;
  const phase: ModelListLoadingPhase =
    runtimePending && catalogLoading
      ? 'both'
      : runtimePending
        ? 'runtime-starting'
        : catalogLoading
          ? 'catalog-loading'
          : 'ready';
  return {
    showLoading,
    runtimePending,
    catalogLoading,
    disableChoices,
    phase,
  };
}
