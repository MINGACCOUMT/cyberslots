/**
 * engineConfigsRefresh — 引擎配置快照请求代际/in-flight 的叶子模块（契约 448）。
 *
 * 为什么单独成文件：chatStore 是体量棘轮在册的大文件；快照读取的代际/合流逻辑
 * 与 store 字段应用解耦后，store 只保留 apply 回调，避免迟到 A 快照清掉已完成的 B。
 */

import type { EngineConfigsSnapshot, PiConfigModelView } from '@shared/types';
import { getPiCatalogRevision, setPiCatalogRevision } from './piCatalogRevision';
import { resetEngineConfigsSnapshotForTest, setEngineConfigsSnapshot } from './engineConfigsSnapshot';

/** 配置快照的 Pi 目录段 → store 补丁（revision 对账，防旧快照清空新目录）。
 *
 *  空目录**不参与**覆盖：空值的生命周期由独立目录加载（`piCatalogLoader`）
 *  与 CLI 路径变更（设置页显式清空）拥有。非空目录只在「快照 revision 不旧于
 *  当前已加载目录」时生效：
 *   · 快照无 revision（旧主进程/旧缓存形态）→ 只在当前完全没有目录时接受；
 *   · 快照 revision 落后 → 保留当前目录（最新请求也可能带探针前的旧内容）；
 *   · 快照 revision 相同或更新 → 采用（同 revision 内容同源，不会倒退）。 */
export function piModelsPatchFromSnapshot(snap: EngineConfigsSnapshot | undefined): { piModels?: PiConfigModelView[] } {
  // 快照缺失（IPC 异常/旧代理返回 undefined）不是「空目录」：直接放弃本次补丁，
  // 由独立目录加载继续持有现值（下面空目录同样不参与覆盖）。
  const models = snap?.pi?.models ?? [];
  if (models.length === 0) return {};
  const currentRevision = getPiCatalogRevision();
  const incoming = snap?.pi?.modelsRevision;
  if (incoming === undefined) {
    return currentRevision > 0 ? {} : { piModels: models };
  }
  if (incoming < currentRevision) return {};
  setPiCatalogRevision(incoming);
  return { piModels: models };
}

export interface EngineConfigsRefreshResult {
  snap: EngineConfigsSnapshot;
  /** 该响应是否已被更新的请求超越（store 不应用，消费方也不应 setSnap）。 */
  stale: boolean;
}

export interface EngineConfigsRefreshDeps {
  force?: boolean;
  /** 快照档位：`fast` 仅供启动首拉，可被后续 `full` 超越且绝不覆写已落定的 `full` 快照。 */
  tier?: 'fast' | 'full';
  getSnap: () => Promise<EngineConfigsSnapshot>;
  /** 仅在当前代际时调用（旧响应不得覆盖新快照）；`piModelsPatch` 已按 revision 对账。 */
  apply: (snap: EngineConfigsSnapshot, piModelsPatch: { piModels?: PiConfigModelView[] }) => void;
}

let inflight: Promise<EngineConfigsRefreshResult> | null = null;
let inflightTier: 'fast' | 'full' | null = null;
let requestSeq = 0;
let fullCompletedSeq = 0;

export function refreshEngineConfigsTrackedAction({
  force,
  tier = 'full',
  getSnap,
  apply,
}: EngineConfigsRefreshDeps): Promise<EngineConfigsRefreshResult> {
  // 非 force 的并发调用：同档或已有 full 在途可安全合流；full 绝不合流 fast，避免设置页卡在未知认证态。
  if (!force && inflight && (tier === 'fast' || inflightTier === 'full')) return inflight;
  const seq = ++requestSeq;
  const fullCompletedBeforeStart = fullCompletedSeq;
  const promise = (async (): Promise<EngineConfigsRefreshResult> => {
    const snap = await getSnap();
    const supersededByFull = tier === 'fast' && fullCompletedSeq > fullCompletedBeforeStart;
    const stale = seq !== requestSeq || supersededByFull;
    // 快照缺失（IPC 异常 / 假代理返回 undefined）→ 本次刷新是 **no-op**：不调用
    // apply（生产 apply 会读满整个快照结构）、不推进 Pi 目录 revision、不写字段，
    // 但照常 resolve（stale 语义不变：被更新请求超越时仍为 true）。
    if (!stale && snap) {
      if (tier === 'full') fullCompletedSeq = seq;
      apply(snap, piModelsPatchFromSnapshot(snap));
      setEngineConfigsSnapshot(snap);
    }
    return { snap, stale };
  })();
  inflight = promise;
  inflightTier = tier;
  // 只有仍是当前 in-flight 时才清（旧请求的 finally 不得清掉新请求）。
  void promise
    .finally(() => {
      if (inflight === promise) {
        inflight = null;
        inflightTier = null;
      }
    })
    .catch(() => undefined);
  return promise;
}

/** 测试用：清空代际/in-flight 与快照单槽（模块级状态不随组件卸载重置）。 */
export function resetEngineConfigsRequestStateForTest(): void {
  inflight = null;
  inflightTier = null;
  requestSeq = 0;
  fullCompletedSeq = 0;
  resetEngineConfigsSnapshotForTest();
}
