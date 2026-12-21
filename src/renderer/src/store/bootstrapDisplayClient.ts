/**
 * bootstrapDisplayClient — 独立于 chatStore 的 Display-Only 模型展示名兜底缓存。
 *
 * 硬红线（契约 173 / 336 / 477 + H5 零字节）：
 * - 独立模块存储，不向 chatStore / SessionUiState 写入任何字段；
 * - 仅在模型目录尚未水合时为展示组件提供历史显示名兜底，绝不进入模型选项枚举或可用性判定。
 */

import { useSyncExternalStore } from 'react';
import {
  bootstrapCliIdentityOf,
  bootstrapDisplayLabel,
  type BootstrapCliPathHint,
  type BootstrapDisplayEntry,
} from '@shared/bootstrapDisplay';
import type { EngineId } from '@shared/types';

type DisplayEntries = Readonly<Record<string, BootstrapDisplayEntry>>;

const EMPTY_ENTRIES: DisplayEntries = Object.freeze({});
let cachedEntries: DisplayEntries = EMPTY_ENTRIES;
let hydratePromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getEntriesSnapshot(): DisplayEntries {
  return cachedEntries;
}

/** 启动期异步水合 Display-Only 兜底表（只读一次、异常静默忽略）。 */
export function hydrateBootstrapDisplayCache(): Promise<void> {
  if (hydratePromise) return hydratePromise;
  hydratePromise = refreshBootstrapDisplayCache();
  return hydratePromise;
}

/** 强制重拉主进程 Display-Only 兜底表（full 刷新写回新目录后调用，不修改任何权威 store）。 */
export function refreshBootstrapDisplayCache(): Promise<void> {
  const fn = typeof window !== 'undefined' ? window.cyberslots?.engineBootstrapDisplayGet : undefined;
  if (typeof fn !== 'function') return Promise.resolve();
  return fn()
    .then((entries) => {
      if (entries && typeof entries === 'object') {
        cachedEntries = entries;
        notify();
      }
    })
    .catch(() => undefined);
}

/** 仅供展示层读取兜底显示名（必须显式传 engine + modelId + cliPathHint）。 */
export function useBootstrapDisplayLabel(
  engine: EngineId | string | undefined,
  modelId: string | undefined,
  cliPaths?: BootstrapCliPathHint,
  slot?: string,
): string | undefined {
  const entries = useSyncExternalStore(subscribe, getEntriesSnapshot, getEntriesSnapshot);
  if (!engine || !modelId) return undefined;
  const cliIdentity = bootstrapCliIdentityOf(engine, cliPaths);
  return bootstrapDisplayLabel(entries, { engine, cliIdentity, modelId, slot });
}

export function resetBootstrapDisplayClientForTest(): void {
  cachedEntries = EMPTY_ENTRIES;
  hydratePromise = null;
  notify();
}
