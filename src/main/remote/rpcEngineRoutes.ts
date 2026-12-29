import { requireRemoteSession,assertNotUndoing } from './rpcShared';
import { officialChatGPT } from '@shared/codexPool';
import { readCodexConfigAsync } from '../config/engineConfigs';
import { codexAccounts } from '../engine/codex/accountPool';
/**
 * Engine discovery, catalog, Antigravity account pool/warmup, usage & quota RPC route definitions.
 */

import { hostManagement } from './hostManagement';
import { market } from './market';
import { extensions } from './extensionManager';
import { cliAccounts, CliProfileUserError } from '../providers/cliAccounts';
import type { EngineInfo, RemoteEngineSettingsCatalog } from '@shared/remote';
import { ENGINE_IDS } from '@shared/engines';
import type { EngineId } from '@shared/types';
import { queryOmpQuota } from '../usage/ompQuota';
import { getProviderQuotas } from '../usage/providerQuota';
import { antigravityAccountRpc } from './antigravityAccounts';
import { antigravityWarmupRpc } from './antigravityWarmupRpc';
import { RemoteError } from './deviceRegistry';
import * as deviceHandlers from './rpcDeviceHandlers';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';
import type { RpcCtx, RpcDeps } from './rpcShared';

const VALID_ENGINE_IDS = new Set<string>(ENGINE_IDS);

export interface RpcEngineRouteHost {
  deps: RpcDeps;
  deviceHost: () => deviceHandlers.RpcDeviceHost;
  engineList: (force: boolean) => Promise<EngineInfo[]>;
  // refresh=true 只绕聚合缓存（手机端「重试」按钮）；force 仍走全量重探。
  engineSettingsCatalog: (
    force: boolean,
    ctx?: RpcCtx,
    refresh?: boolean,
    engines?: EngineId[],
  ) => Promise<RemoteEngineSettingsCatalog>;
}

export function createEngineRoutes(host: RpcEngineRouteHost): RpcRouteTable {
  const accountRpc = (method: string) => (params: Record<string, unknown>) =>
    antigravityAccountRpc(method, params, host.deps.settings.get().antigravityCliPath);
  const warmupRpc = (method: string) => (params: Record<string, unknown>, ctx?: RpcCtx) => antigravityWarmupRpc(method, params, ctx);

  return defineRpcRoutes({
    'engine.listAvailable': (params) => host.engineList(params.force === true),
    'engine.settingsCatalog': (params, ctx) => {
      let engines: EngineId[] | undefined;
      if (params.engines !== undefined) {
        if (!Array.isArray(params.engines)) {
          throw new RemoteError(-32602, 'invalid_params: engines');
        }
        engines = params.engines.filter((x): x is EngineId => typeof x === 'string' && VALID_ENGINE_IDS.has(x));
      }
      return host.engineSettingsCatalog(params.force === true, ctx, params.refresh === true, engines);
    },
    'usage.stats': (params) => deviceHandlers.usageStats(host.deviceHost(), params),
    'usage.providerQuota': (params) => getProviderQuotas(params.force === true),
    'usage.ompQuota': (params) => queryOmpQuota(params.force === true),
    'codex.accounts': async params => {
      const sessions=host.deps.sessions;
      if(params.session && params.action==='select'){
        const meta=requireRemoteSession(sessions,params.session);
        assertNotUndoing(sessions,meta);
        if(typeof params.slot!=='number')throw new RemoteError(-32602,'invalid slot');
        await sessions.switchCodexAccount(meta.id,params.slot);
        return codexAccounts({action:'list'});
      }
      if(params.sessionId){
        const meta=requireRemoteSession(sessions,params.sessionId);
        const cfg=await readCodexConfigAsync({skipRuntimeProbe:true});
        if(meta.engine!=='codex'||!officialChatGPT(cfg,meta.codexProviderId))return null;
        if(!['list','stale','refresh'].includes(String(params.action)))throw new RemoteError(-32602,'invalid action');
        const {active,auto,pins,rows,refreshing}=await codexAccounts(params);
        return {active,auto,rows,refreshing,pins:{[meta.id]:pins[meta.id]??active}};
      }
      return codexAccounts(params);
    },
    'engine.management': params => hostManagement(host.deps, params),
    'engine.market': params => market(host.deps, params),
    'engine.extensions': params => extensions(host.deps, params),
    'engine.cliAccounts': async params => {
      if (params.sessionId !== undefined) {
        const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
        assertNotUndoing(host.deps.sessions, meta);
        if (meta.engine !== params.engine || (meta.engine !== 'dsh' && meta.engine !== 'kimi')) {
          throw new RemoteError(-32602, 'invalid session engine');
        }
      }
      try {
        return await cliAccounts(params);
      } catch (err) {
        if (err instanceof CliProfileUserError) throw new RemoteError(-32000, err.message);
        throw err;
      }
    },
    'antigravity.accounts': accountRpc('antigravity.accounts'),
    'antigravity.accountRefresh': accountRpc('antigravity.accountRefresh'),
    'antigravity.accountAdd': accountRpc('antigravity.accountAdd'),
    'antigravity.accountRemove': accountRpc('antigravity.accountRemove'),
    'antigravity.accountSelect': accountRpc('antigravity.accountSelect'),
    'antigravity.accountLogin': accountRpc('antigravity.accountLogin'),
    'antigravity.accountAuthSubmit': accountRpc('antigravity.accountAuthSubmit'),
    'antigravity.accountLoginCancel': accountRpc('antigravity.accountLoginCancel'),
    'antigravity.accountLogout': accountRpc('antigravity.accountLogout'),
    'antigravity.warmupStatus': warmupRpc('antigravity.warmupStatus'),
    'antigravity.warmupRun': warmupRpc('antigravity.warmupRun'),
    'session.usageCost': (params) => deviceHandlers.sessionUsageCost(host.deviceHost(), params),
    'session.turnUsageCosts': (params) => deviceHandlers.sessionTurnUsageCosts(host.deviceHost(), params),
  });
}
