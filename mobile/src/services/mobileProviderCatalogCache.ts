/**
 * mobileProviderCatalogCache — 手机端 Codex Provider 目录缓存与代次守卫（零反向依赖叶子）。
 *
 * 从 `sessionProviderController.ts` 拆出，打破 `remoteStore.ts ⇄ sessionProviderController.ts`
 * 静态依赖环（D7），使 `remoteStore.ts` 在切宿主 / 解绑 / 撤销配对时可单向清空缓存。
 */

import type { CodexProviderCatalog } from '../rpc/protocol';

export const MOBILE_PROVIDER_CATALOG_TTL_MS = 5 * 60_000;
export const MOBILE_PROVIDER_CATALOG_FAIL_TTL_MS = 30_000;

export const mobileProviderCatalogCache = new Map<string, { catalog: CodexProviderCatalog; at: number }>();
export const mobileProviderCatalogInflight = new Map<
  string,
  { gen: number; promise: Promise<CodexProviderCatalog | null> }
>();
export const mobileProviderCatalogGen = new Map<string, number>();

export function nextMobileProviderCatalogGen(pid: string): number {
  const next = (mobileProviderCatalogGen.get(pid) ?? 0) + 1;
  mobileProviderCatalogGen.set(pid, next);
  return next;
}

/** 切宿主 / 解除配对 / 撤销配对时清空移动端 Codex Provider 目录缓存与在途写回代数。 */
export function clearMobileProviderCatalogCache(): void {
  for (const k of [...mobileProviderCatalogGen.keys()]) nextMobileProviderCatalogGen(k);
  for (const k of [...mobileProviderCatalogCache.keys()]) nextMobileProviderCatalogGen(k);
  for (const k of [...mobileProviderCatalogInflight.keys()]) nextMobileProviderCatalogGen(k);
  mobileProviderCatalogCache.clear();
  mobileProviderCatalogInflight.clear();
}
