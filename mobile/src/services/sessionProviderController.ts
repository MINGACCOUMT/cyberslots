/**
 * sessionProviderController — 手机端会话级 Codex Provider 目录发现与切换控制器。
 *
 * 独立于 `remoteStore.ts`（避免撑爆 store 分支预算），通过 `client.call` 与主进程
 * `session.getProviderCatalog` / `session.switchProvider` 通信，并在切换成功后原子刷新会话与 runtime。
 */

import type {
  CodexProviderCatalog,
  SessionRuntimeView,
  SessionSummary,
  SwitchProviderResult,
} from '../rpc/protocol';
import { translate } from '../i18n';
import { getRuntimePushGen, normalizeMobileRuntimeRetry } from '../store/remoteRuntimePush';
import { client, useRemoteStore } from '../store/remoteStore';
import {
  MOBILE_PROVIDER_CATALOG_FAIL_TTL_MS,
  MOBILE_PROVIDER_CATALOG_TTL_MS,
  clearMobileProviderCatalogCache,
  mobileProviderCatalogCache,
  mobileProviderCatalogGen,
  mobileProviderCatalogInflight,
  nextMobileProviderCatalogGen,
} from './mobileProviderCatalogCache';
import type { MobileToastFn } from './sessionSettingController';

export { clearMobileProviderCatalogCache };

const CONFIRM_REBUILD_ERROR_CODE = 4092;

export function resetMobileProviderControllerForTest(): void {
  clearMobileProviderCatalogCache();
}

export async function fetchMobileProviderCatalog(
  sessionId: string,
  providerId: string,
  force = false,
): Promise<CodexProviderCatalog | null> {
  const pid = providerId.trim();
  if (!pid) return null;
  const cached = mobileProviderCatalogCache.get(pid);
  if (!force) {
    if (cached) {
      const ttl =
        cached.catalog.error || !cached.catalog.models?.length
          ? MOBILE_PROVIDER_CATALOG_FAIL_TTL_MS
          : MOBILE_PROVIDER_CATALOG_TTL_MS;
      if (Date.now() - cached.at < ttl) return cached.catalog;
    }
    const inflight = mobileProviderCatalogInflight.get(pid);
    if (inflight) return inflight.promise;
  }
  const gen = nextMobileProviderCatalogGen(pid);
  const run = (async (): Promise<CodexProviderCatalog | null> => {
    try {
      const res = await client.call<CodexProviderCatalog>('session.getProviderCatalog', {
        sessionId,
        providerId: pid,
        ...(force ? { force: true } : {}),
      });
      if (res && typeof res === 'object') {
        if (mobileProviderCatalogGen.get(pid) === gen) {
          mobileProviderCatalogCache.set(pid, { catalog: res, at: Date.now() });
          return res;
        }
        return null;
      }
      return null;
    } catch {
      if (force) return null;
      return mobileProviderCatalogGen.get(pid) === gen ? (cached?.catalog ?? null) : null;
    }
  })();
  const entry = { gen, promise: run };
  mobileProviderCatalogInflight.set(pid, entry);
  void run.finally(() => {
    if (mobileProviderCatalogInflight.get(pid) === entry) mobileProviderCatalogInflight.delete(pid);
  });
  return run;
}

export async function switchMobileSessionProvider(input: {
  sessionId: string;
  providerId: string;
  modelId: string;
  confirmRebuild?: boolean;
  onToast: MobileToastFn;
}): Promise<{ ok: boolean; confirmRequired?: boolean }> {
  try {
    const expectedPushGen = getRuntimePushGen(input.sessionId);
    const res = await client.call<{
      result: SwitchProviderResult;
      session: SessionSummary;
      runtime: SessionRuntimeView;
    }>('session.switchProvider', {
      sessionId: input.sessionId,
      providerId: input.providerId,
      modelId: input.modelId,
      ...(input.confirmRebuild ? { confirmRebuild: true } : {}),
    });
    if (res?.session || res?.runtime) {
      let runtimeAccepted = true;
      if (res.runtime) {
        const normalized = normalizeMobileRuntimeRetry(res.runtime);
        const viewToStore = normalized === res.runtime ? { ...normalized } : normalized;
        useRemoteStore.getState().setRuntime(input.sessionId, viewToStore, { expectedPushGen });
        runtimeAccepted = useRemoteStore.getState().runtimeBySession[input.sessionId] === viewToStore;
      }
      if (res.session && runtimeAccepted) {
        useRemoteStore.setState((s) => ({
          sessions: s.sessions.map((item) =>
            item.id === input.sessionId
              ? {
                  ...item,
                  ...res.session,
                  codexProviderId: res.session.codexProviderId,
                  effort: res.session.effort,
                }
              : item,
          ),
          ...(s.metaBySession[input.sessionId]
            ? {
                metaBySession: {
                  ...s.metaBySession,
                  [input.sessionId]: {
                    ...s.metaBySession[input.sessionId]!,
                    modelId: res.session.modelId,
                    codexProviderId: res.session.codexProviderId,
                    effort: res.session.effort,
                  },
                },
              }
            : {}),
        }));
      }
    }
    input.onToast(
      translate('codexProviderSwitchedToast', {
        provider: res?.result?.providerLabel || input.providerId,
        model: res?.result?.modelId || input.modelId,
      }),
    );
    return { ok: true };
  } catch (err) {
    const code = (err as { code?: number; data?: { code?: string } } | null)?.code;
    const dataCode = (err as { data?: { code?: string } } | null)?.data?.code;
    if (code === CONFIRM_REBUILD_ERROR_CODE || dataCode === 'CONFIRM_REBUILD_REQUIRED') {
      return { ok: false, confirmRequired: true };
    }
    const msg = err instanceof Error ? err.message : String(err);
    input.onToast(translate('codexProviderSwitchFailed', { msg }));
    return { ok: false };
  }
}
