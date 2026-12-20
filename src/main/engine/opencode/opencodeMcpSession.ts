/**
 * opencodeMcpSession — OpenCode 单会话的 MCP 路由绑定、权限构建与串行热对账控制器。
 *
 * 从 `OpencodeAdapter` 拆出独立薄模块，保持适配器主体精简（`arch-budget`）且让
 * 权限串行 PATCH 队列与 Router 生命周期可独立单测。
 */

import { log } from '../../log/logger';
import type { SessionMcpAccessSnapshot } from '../mcp/sessionMcpAccess';
import type { SessionMcpRouter } from '../mcp/SessionMcpRouter';
import { isOpencodeSupportedTransport } from './opencodeMcpConfig';
import {
  buildOpencodeMcpPermissionRules,
  managedOpencodeMcpActionMatcher,
  mergeManagedOpencodePermissions,
} from './opencodeMcpNaming';
import type { OpencodePermissionRule } from './subagentConfig';

const SYNC_WARN_THROTTLE_MS = 10_000;

export interface OpencodeHostMcpInventory {
  readonly builtinServerNames: readonly string[];
  readonly externalServerNames: readonly string[];
  readonly conflictedBuiltinServers: ReadonlySet<string>;
}

export interface OpencodeMcpSessionBridge {
  readonly cyberslotsSessionId: string;
  readonly adapterEpoch: number;
  readonly router: SessionMcpRouter;
  readonly resolveAccess: () => SessionMcpAccessSnapshot;
  readonly hostMcpInventory: () => OpencodeHostMcpInventory;
}

export class OpencodeMcpSessionController {
  private syncChain: Promise<void> = Promise.resolve();
  private pendingLiveSync = false;
  private lastSyncWarnAt = 0;

  constructor(private readonly bridge: OpencodeMcpSessionBridge) {}

  hasPendingSync(): boolean {
    return this.pendingLiveSync;
  }

  markSyncPending(): void {
    this.pendingLiveSync = true;
  }

  /** 判断工具名是否属于本宿主托管的内置或外部 MCP server 命名空间。 */
  isManagedMcpTool(toolName: string): boolean {
    const inv = this.bridge.hostMcpInventory();
    const all = [...inv.builtinServerNames, ...inv.externalServerNames];
    if (all.length === 0) return false;
    return managedOpencodeMcpActionMatcher(all)(toolName);
  }

  /** 计算非只读会话新建时的完整权限列表（baseRules + 受管 MCP 规则）。 */
  buildCreateRules(baseRules: readonly OpencodePermissionRule[]): OpencodePermissionRule[] {
    const access = this.bridge.resolveAccess();
    const inv = this.bridge.hostMcpInventory();
    const mcpRules = buildOpencodeMcpPermissionRules({
      readOnly: access.readOnly,
      allManagedBuiltinServers: inv.builtinServerNames,
      allowedBuiltinServers: access.allowedBuiltinServers,
      conflictedBuiltinServers: inv.conflictedBuiltinServers,
      allManagedExternalServerNames: inv.externalServerNames,
      allowedExternalEntries: access.externalEntries.filter((e) =>
        isOpencodeSupportedTransport(e.transport.type),
      ),
    });
    return [...baseRules, ...mcpRules];
  }

  /** 计算非只读会话 PATCH 合并后的权限列表（保留第三方非受管规则，P0-4）。 */
  buildPatchRules(
    existingPermissions: unknown,
    baseRules: readonly OpencodePermissionRule[],
  ): OpencodePermissionRule[] {
    const access = this.bridge.resolveAccess();
    const inv = this.bridge.hostMcpInventory();
    const mcpRules = buildOpencodeMcpPermissionRules({
      readOnly: access.readOnly,
      allManagedBuiltinServers: inv.builtinServerNames,
      allowedBuiltinServers: access.allowedBuiltinServers,
      conflictedBuiltinServers: inv.conflictedBuiltinServers,
      allManagedExternalServerNames: inv.externalServerNames,
      allowedExternalEntries: access.externalEntries.filter((e) =>
        isOpencodeSupportedTransport(e.transport.type),
      ),
    });
    const allManagedServers = [...inv.builtinServerNames, ...inv.externalServerNames];
    return mergeManagedOpencodePermissions(existingPermissions, baseRules, mcpRules, allManagedServers);
  }

  /** 登记 `(opencode, hostGen, engineSessionId, adapterEpoch)` 路由绑定。 */
  registerBinding(hostGen: number, engineSessionId: string): void {
    if (!engineSessionId || hostGen < 0) return;
    const access = this.bridge.resolveAccess();
    this.bridge.router.registerSession({
      engine: 'opencode',
      hostGen,
      engineSessionId,
      adapterEpoch: this.bridge.adapterEpoch,
      cyberslotsSessionId: this.bridge.cyberslotsSessionId,
      role: access.role,
      allowedBuiltinServers: access.allowedBuiltinServers,
      revision: access.revision,
    });
  }

  /** 登记 OpenCode 内部子会话（`session.created.parentID`）为 `engine-child`（零 MCP 权限），绑定父代次以便退役清理。 */
  registerEngineChild(hostGen: number, childEngineSessionId: string): void {
    if (!childEngineSessionId || hostGen < 0) return;
    this.bridge.router.registerEngineChild(
      'opencode',
      hostGen,
      childEngineSessionId,
      this.bridge.cyberslotsSessionId,
      this.bridge.adapterEpoch,
    );
  }

  /** 仅中止当前会话在途内置 MCP 调用（保留路由绑定），用于用户停止或回合收尾清理孤儿调用。 */
  abortInFlight(hostGen: number, engineSessionId: string): number {
    if (!engineSessionId || hostGen < 0) return 0;
    return this.bridge.router.abortInFlightForSession({
      engine: 'opencode',
      hostGen,
      engineSessionId,
      adapterEpoch: this.bridge.adapterEpoch,
    });
  }

  /** 退役当前会话路由绑定并立即 abort 全部在途内置调用。 */
  retire(hostGen?: number): void {
    this.bridge.router.retireSession({
      engine: 'opencode',
      cyberslotsSessionId: this.bridge.cyberslotsSessionId,
      adapterEpoch: this.bridge.adapterEpoch,
      ...(hostGen !== undefined ? { hostGen } : {}),
    });
  }

  /**
   * 实时权限热对账（P0-1 / P0-2 / P0-4 / 审查 P1-1 & P1-2）：
   *   1. 同步更新 Router 授权集并立即 abort 已撤销内置 server 的在途调用；
   *   2. 非只读会话走串行队列执行 `GET → merge → PATCH`，严格 fail-closed：
   *      · GET 非 2xx 或响应无合法权限数组时直接抛错中止，绝不按空表 PATCH 抹除第三方规则；
   *      · PATCH 非 2xx 抛错并保留 `pendingLiveSync` 供下次安全边界自动重试。
   */
  syncLiveAccess(input: {
    readonly hostGen: number;
    readonly engineSessionId: string;
    readonly readOnly: boolean;
    readonly baseRules: readonly OpencodePermissionRule[];
    readonly isDisposed: () => boolean;
    readonly readSessionPermissions: (sid: string) => Promise<OpencodePermissionRule[]>;
    readonly patchSessionPermissions: (sid: string, rules: OpencodePermissionRule[]) => Promise<void>;
  }): Promise<void> {
    const access = this.bridge.resolveAccess();
    if (input.hostGen >= 0 && input.engineSessionId) {
      const updated = this.bridge.router.updateSessionAccess({
        engine: 'opencode',
        hostGen: input.hostGen,
        engineSessionId: input.engineSessionId,
        adapterEpoch: this.bridge.adapterEpoch,
        allowedBuiltinServers: access.allowedBuiltinServers,
        revision: access.revision,
      });
      if (!updated) {
        this.registerBinding(input.hostGen, input.engineSessionId);
      }
    }
    if (input.readOnly || !input.engineSessionId || input.hostGen < 0) {
      return Promise.resolve();
    }
    this.pendingLiveSync = true;
    const run = async (): Promise<void> => {
      if (input.isDisposed()) return;
      try {
        const current = await input.readSessionPermissions(input.engineSessionId);
        if (input.isDisposed()) return;
        if (!Array.isArray(current)) {
          throw new Error('GET /api/session permissions did not return a valid permissions array');
        }
        const next = this.buildPatchRules(current, input.baseRules);
        if (JSON.stringify(current) === JSON.stringify(next)) {
          this.pendingLiveSync = false;
          return;
        }
        await input.patchSessionPermissions(input.engineSessionId, next);
        this.pendingLiveSync = false;
      } catch (err) {
        this.pendingLiveSync = true;
        const now = Date.now();
        if (now - this.lastSyncWarnAt >= SYNC_WARN_THROTTLE_MS) {
          this.lastSyncWarnAt = now;
          log.warn(
            'engine.opencode',
            'live MCP permission sync failed — keeping dirty flag for retry',
            { sessionId: this.bridge.cyberslotsSessionId, engineSessionId: input.engineSessionId },
            err,
          );
        }
        throw err;
      }
    };
    const queued = this.syncChain.then(run, run);
    this.syncChain = queued.catch(() => undefined);
    return queued;
  }
}
