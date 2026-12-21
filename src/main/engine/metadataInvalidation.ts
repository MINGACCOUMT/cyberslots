/**
 * metadataInvalidation — 无业务静态依赖的元数据缓存失效回调注册总线。
 *
 * 设计约束（防 D3 core-no-feature 与 D7 值依赖环，见 check-deps）：
 * - 本模块严禁静态 import 任何 `src/main/ipc/*`、`src/main/config/*` 或引擎适配器；
 * - 由组合根 `src/main/index.ts` 集中注册各层失效器；
 * - 任一失效事件（CLI 路径变更、darwin 登录环境就绪、CLI 升级完成、切号/登出等）
 *   经 `emitMetadataInvalidated(reason)` 统一广播。
 */

export type MetadataInvalidationReason =
  | 'settings-changed'
  | 'darwin-login-env'
  | 'cli-update-done'
  | 'antigravity-account'
  | 'opencode-watcher'
  | 'manual';

export type MetadataInvalidatorFn = (reason: MetadataInvalidationReason) => void;

const invalidators = new Map<string, MetadataInvalidatorFn>();

export function registerMetadataInvalidator(id: string, fn: MetadataInvalidatorFn): () => void {
  invalidators.set(id, fn);
  return () => {
    if (invalidators.get(id) === fn) invalidators.delete(id);
  };
}

export function emitMetadataInvalidated(reason: MetadataInvalidationReason): void {
  for (const fn of [...invalidators.values()]) {
    try {
      fn(reason);
    } catch {
      /* 单个失效器异常不得阻断其余缓存清理 */
    }
  }
}

export function clearMetadataInvalidatorsForTest(): void {
  invalidators.clear();
}
