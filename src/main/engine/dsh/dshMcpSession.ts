/**
 * dshMcpSession — DSH 单会话的 MCP 路由绑定、预登记与串行 `csMcp/syncSession` 对账控制器。
 *
 * 从 `DshAdapter` 拆出独立薄模块，保持适配器体量受控（`arch-budget`）且让
 * 两阶段预登记（fresh/conflict/replacement）、实时热对账、只读负向断言与
 * Router 生命周期可独立单测。
 */

import type { PermissionMode } from '@shared/types';
import type { BuiltinMcpHttpGateway } from '../../infra/builtinMcpHttpGateway';
import { log } from '../../log/logger';
import type { SessionMcpAccessSnapshot } from '../mcp/sessionMcpAccess';
import type { SessionMcpRouter } from '../mcp/SessionMcpRouter';
import {
  DSH_MCP_SYNC_ENDPOINT,
  buildDshMcpServers,
  parseDshMcpSyncResponse,
  type DshMcpServerWireSpec,
  type DshMcpSyncResponse,
} from './dshMcpConfig';
import { dshRpc, dshRpcFailureDetail, type DshConnection } from './protocol';

const DSH_MCP_SYNC_TIMEOUT_MS = 25_000;
const DSH_MCP_READONLY_ASSERT_TIMEOUT_MS = 10_000;
const SYNC_WARN_THROTTLE_MS = 10_000;

export interface DshMcpSessionBridge {
  readonly cyberslotsSessionId: string;
  readonly adapterEpoch: number;
  readonly router: SessionMcpRouter;
  readonly gateway: Pick<BuiltinMcpHttpGateway, 'ensure' | 'origin' | 'listRegisteredServers'>;
  readonly resolveAccess: () => SessionMcpAccessSnapshot;
  readonly isBridgeReady: () => boolean;
}

export interface DshMcpSyncInput {
  readonly hostGen: number;
  readonly getHostGen?: () => number;
  readonly engineSessionId: string;
  readonly getConn: () => DshConnection | undefined;
  readonly cwd: string;
  readonly permissionMode: PermissionMode;
  readonly isDisposed: () => boolean;
}

export class DshMcpSessionController {
  private syncChain: Promise<void> = Promise.resolve();
  private pendingLiveSync = false;
  private lastSyncWarnAt = 0;
  private lastAppliedSignature = '';
  private syncVersion = 0;
  private retired = false;
  private readonly candidateHostGens = new Map<string, number>();

  constructor(private readonly bridge: DshMcpSessionBridge) {}

  hasPendingSync(): boolean {
    return this.pendingLiveSync;
  }

  isBridgeActive(): boolean {
    return this.bridge.isBridgeReady();
  }

  /** 发送前按需补同步：桥接活跃时严格上抛 RPC 失败（防旧外部工具/旧 disabledTools 泄漏）。 */
  async syncIfDirty(input: DshMcpSyncInput): Promise<void> {
    if (!this.pendingLiveSync) return;
    if (this.bridge.isBridgeReady()) {
      await this.syncLiveAccess(input);
      return;
    }
    await this.syncLiveAccess(input).catch(() => undefined);
  }

  markSyncPending(): void {
    this.syncVersion++;
    this.pendingLiveSync = true;
    this.lastAppliedSignature = '';
  }

  /** 登记 `(dsh, hostGen, engineSessionId, adapterEpoch)` 路由绑定。 */
  registerBinding(hostGen: number, engineSessionId: string): void {
    if (this.retired || !engineSessionId || hostGen < 0) return;
    const access = this.bridge.resolveAccess();
    this.bridge.router.registerSession({
      engine: 'dsh',
      hostGen,
      engineSessionId,
      adapterEpoch: this.bridge.adapterEpoch,
      cyberslotsSessionId: this.bridge.cyberslotsSessionId,
      role: access.role,
      allowedBuiltinServers: access.allowedBuiltinServers,
      revision: access.revision,
    });
  }

  /**
   * 建会话前预登记候选 `sessionId`（`dshSessionCreate.onAttempt` 钩子）：
   *   1. 先在 `SessionMcpRouter` 登记候选会话，避免 `agent/created` 触发 MCP 建连瞬间撞 fail-closed；
   *   2. 若桥接插件已就绪，预下发 `csMcp/syncSession` 暂存 `desired`，使 `session/create` 触发
   *      `agent/created` 时直接在首轮前把工具与 instructions 挂到位。
   */
  async prebindCandidate(input: {
    readonly hostGen: number;
    readonly getHostGen?: () => number;
    readonly candidateSessionId: string;
    readonly conn: DshConnection | undefined;
    readonly cwd: string;
    readonly permissionMode: PermissionMode;
  }): Promise<void> {
    if (this.retired || !input.candidateSessionId || input.hostGen < 0) return;
    if (input.getHostGen && input.hostGen !== input.getHostGen()) return;
    this.registerBinding(input.hostGen, input.candidateSessionId);
    if (!input.conn || !this.bridge.isBridgeReady()) {
      this.pendingLiveSync = true;
      return;
    }
    const conn = input.conn;
    const run = async (): Promise<void> => {
      if (this.retired) return;
      if (input.getHostGen && input.hostGen !== input.getHostGen()) return;
      if (!this.bridge.isBridgeReady()) {
        this.pendingLiveSync = true;
        return;
      }
      const version = this.syncVersion;
      try {
        const built = await this.buildWirePayload({
          hostGen: input.hostGen,
          getHostGen: input.getHostGen,
          engineSessionId: input.candidateSessionId,
          cwd: input.cwd,
          permissionMode: input.permissionMode,
        });
        if (!built || this.retired || this.syncVersion !== version) return;
        if (input.getHostGen && input.hostGen !== input.getHostGen()) return;
        this.lastAppliedSignature = '';
        const resp = await this.sendSyncRpc(
          conn,
          input.hostGen,
          input.candidateSessionId,
          built.revision,
          built.servers,
          built.servers.length === 0 ? DSH_MCP_READONLY_ASSERT_TIMEOUT_MS : DSH_MCP_SYNC_TIMEOUT_MS,
        );
        this.logSyncIssues(input.candidateSessionId, resp);
        if (this.syncVersion === version && !this.retired && (!input.getHostGen || input.hostGen === input.getHostGen())) {
          if (resp.failed.length === 0) {
            this.lastAppliedSignature = `${input.hostGen}:${input.candidateSessionId}:${built.revision}`;
            this.pendingLiveSync = false;
          } else {
            this.lastAppliedSignature = '';
            this.pendingLiveSync = true;
          }
        }
      } catch (err) {
        if (this.syncVersion === version && !this.retired) {
          this.pendingLiveSync = true;
          this.lastAppliedSignature = '';
        }
        log.debug('dsh', 'prebind csMcp/syncSession failed — will reconcile after session creation', {
          sessionId: this.bridge.cyberslotsSessionId,
          candidateSessionId: input.candidateSessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    };
    const queued = this.syncChain.then(run, run);
    this.syncChain = queued.then(() => undefined, () => undefined);
    return queued;
  }

  /** 追踪候选 `sessionId` 对应的 `hostGen` 并预登记；禁止 `dispose()` 后再伪造当前代次。 */
  prebindTrackedCandidate(input: {
    readonly hostGen: number;
    readonly getHostGen?: () => number;
    readonly candidateSessionId: string;
    readonly conn: DshConnection | undefined;
    readonly cwd: string;
    readonly permissionMode: PermissionMode;
  }): Promise<void> {
    if (!this.retired && input.candidateSessionId && input.hostGen >= 0) {
      this.candidateHostGens.set(input.candidateSessionId, input.hostGen);
    }
    return this.prebindCandidate(input);
  }

  /** 建会话转正时移除候选台账。 */
  acceptTrackedCandidate(candidateSessionId: string): void {
    this.candidateHostGens.delete(candidateSessionId);
  }

  /** 消费并清理已追踪候选；若已被 `dispose()` 清理或从未登记则直接跳过，绝不伪造 `currentHostGen`。 */
  cleanupTrackedCandidate(candidateSessionId: string, currentHostGen: number, conn: DshConnection | undefined): void {
    const candGen = this.candidateHostGens.get(candidateSessionId);
    if (candGen === undefined) return;
    this.candidateHostGens.delete(candidateSessionId);
    this.unbindCandidate(candGen, candidateSessionId, candGen === currentHostGen ? conn : undefined);
  }

  /** 永久退役活跃绑定及全部尚未转正的候选绑定。 */
  retireWithCandidates(input: {
    readonly boundGen: number;
    readonly currentHostGen: number;
    readonly sessionId: string;
    readonly conn: DshConnection | undefined;
  }): void {
    const retireHostGen = input.boundGen >= 0 ? input.boundGen : undefined;
    const retireActive = input.sessionId && input.boundGen >= 0 && input.boundGen === input.currentHostGen;
    this.retire(
      retireHostGen,
      retireActive ? { engineSessionId: input.sessionId, conn: input.conn, permanent: true } : { permanent: true },
    );
    for (const [candidateSid, candGen] of [...this.candidateHostGens.entries()]) {
      this.candidateHostGens.delete(candidateSid);
      if (candidateSid !== input.sessionId || input.boundGen !== candGen) {
        this.unbindCandidate(candGen, candidateSid, candGen === input.currentHostGen ? input.conn : undefined);
      }
    }
  }

  /** 清理失败的候选 `sessionId`（如 `session/conflict` 换 UUID 重建前撤回旧候选）。 */
  unbindCandidate(hostGen: number, candidateSessionId: string, conn: DshConnection | undefined): void {
    if (!candidateSessionId || hostGen < 0) return;
    this.syncVersion++;
    this.lastAppliedSignature = '';
    this.bridge.router.retireSession({
      engine: 'dsh',
      hostGen,
      engineSessionId: candidateSessionId,
      adapterEpoch: this.bridge.adapterEpoch,
      cyberslotsSessionId: this.bridge.cyberslotsSessionId,
    });
    if (conn && this.bridge.isBridgeReady()) {
      const cleanup = async (): Promise<void> => {
        await dshRpc(
          conn,
          DSH_MCP_SYNC_ENDPOINT,
          {
            hostGen,
            adapterEpoch: this.bridge.adapterEpoch,
            revision: 'cleanup',
            sessionId: candidateSessionId,
            servers: [],
          },
          5_000,
        ).catch(() => undefined);
      };
      this.syncChain = this.syncChain.then(cleanup, cleanup).then(() => undefined, () => undefined);
    }
  }

  /** 仅中止当前会话在途内置 MCP 调用（保留绑定），供取消与回合收尾清理孤儿调用。 */
  abortInFlight(hostGen: number, engineSessionId: string): number {
    if (!engineSessionId || hostGen < 0) return 0;
    return this.bridge.router.abortInFlightForSession({
      engine: 'dsh',
      hostGen,
      engineSessionId,
      adapterEpoch: this.bridge.adapterEpoch,
    });
  }

  /** 退役当前会话路由绑定并立即 abort 全部在途内置调用；同代活跃时串行通知桥接清空 desired。 */
  retire(
    hostGen?: number,
    opts?: { readonly engineSessionId?: string; readonly conn?: DshConnection; readonly permanent?: boolean },
  ): void {
    this.syncVersion++;
    this.lastAppliedSignature = '';
    this.pendingLiveSync = false;
    if (opts?.permanent) this.retired = true;
    this.bridge.router.retireSession({
      engine: 'dsh',
      cyberslotsSessionId: this.bridge.cyberslotsSessionId,
      adapterEpoch: this.bridge.adapterEpoch,
      ...(hostGen !== undefined ? { hostGen } : {}),
    });
    if (opts?.engineSessionId && opts.conn && this.bridge.isBridgeReady() && hostGen !== undefined && hostGen >= 0) {
      const conn = opts.conn;
      const engineSessionId = opts.engineSessionId;
      const clearRemote = async (): Promise<void> => {
        await dshRpc(
          conn,
          DSH_MCP_SYNC_ENDPOINT,
          {
            hostGen,
            adapterEpoch: this.bridge.adapterEpoch,
            revision: 'retire',
            sessionId: engineSessionId,
            servers: [],
          },
          5_000,
        ).catch(() => undefined);
      };
      this.syncChain = this.syncChain.then(clearRemote, clearRemote).then(() => undefined, () => undefined);
    }
  }

  /**
   * 实时权限与服务列表热对账：
   *   1. 同步更新 Router 授权集并立即 abort 已撤销内置 server 的在途调用；
   *   2. 走串行队列调用 `csMcp/syncSession` 对账（支持增删/改参/改语言/改禁用工具即时热生效）；
   *   3. 失败保留 `pendingLiveSync` 标志，供下次发送前或回合边界自动补同步。
   */
  syncLiveAccess(input: DshMcpSyncInput): Promise<DshMcpSyncResponse | undefined> {
    if (this.retired || input.isDisposed()) return Promise.resolve(undefined);
    if (input.getHostGen && input.hostGen !== input.getHostGen()) {
      return Promise.resolve(undefined);
    }
    const access = this.bridge.resolveAccess();
    if (input.hostGen >= 0 && input.engineSessionId) {
      const updated = this.bridge.router.updateSessionAccess({
        engine: 'dsh',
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
    if (!input.engineSessionId || input.hostGen < 0) {
      return Promise.resolve(undefined);
    }
    if (!input.getConn() || !this.bridge.isBridgeReady()) {
      this.syncVersion++;
      this.lastAppliedSignature = '';
      this.pendingLiveSync = true;
      return Promise.resolve(undefined);
    }
    const version = ++this.syncVersion;
    this.pendingLiveSync = true;
    const run = async (): Promise<DshMcpSyncResponse | undefined> => {
      if (this.retired || input.isDisposed() || this.syncVersion !== version) return undefined;
      if (input.getHostGen && input.hostGen !== input.getHostGen()) return undefined;
      const conn = input.getConn();
      if (!conn || !this.bridge.isBridgeReady()) {
        this.pendingLiveSync = true;
        return undefined;
      }
      try {
        const built = await this.buildWirePayload({
          hostGen: input.hostGen,
          getHostGen: input.getHostGen,
          engineSessionId: input.engineSessionId,
          cwd: input.cwd,
          permissionMode: input.permissionMode,
          isDisposed: input.isDisposed,
        });
        if (!built || this.retired || input.isDisposed() || this.syncVersion !== version) return undefined;
        if (input.getHostGen && input.hostGen !== input.getHostGen()) return undefined;
        const signature = `${input.hostGen}:${input.engineSessionId}:${built.revision}`;
        if (signature === this.lastAppliedSignature) {
          this.pendingLiveSync = false;
          return undefined;
        }
        // 在发 RPC 前先清掉上一份已确认签名，防止本轮被后续旧签名调用（ABA）取代时误命中旧缓存。
        this.lastAppliedSignature = '';
        const resp = await this.sendSyncRpc(
          conn,
          input.hostGen,
          input.engineSessionId,
          built.revision,
          built.servers,
          built.servers.length === 0 ? DSH_MCP_READONLY_ASSERT_TIMEOUT_MS : DSH_MCP_SYNC_TIMEOUT_MS,
        );
        this.logSyncIssues(input.engineSessionId, resp);
        // deferred=true 代表目标 Agent 尚未在 DSH 内存实例化（由 agent/created 自动接续），
        // 已成功登记 desired，不置脏以免无意义的重复 RPC；只有 RPC 失败或部分 server 挂载失败才保留 pendingLiveSync。
        if (
          this.syncVersion === version &&
          !this.retired &&
          !input.isDisposed() &&
          (!input.getHostGen || input.hostGen === input.getHostGen())
        ) {
          if (resp.failed.length === 0) {
            this.lastAppliedSignature = signature;
            this.pendingLiveSync = false;
          } else {
            this.lastAppliedSignature = '';
            this.pendingLiveSync = true;
          }
        }
        return resp;
      } catch (err) {
        if (this.syncVersion === version && !this.retired && !input.isDisposed()) {
          this.pendingLiveSync = true;
          this.lastAppliedSignature = '';
        }
        const now = Date.now();
        if (now - this.lastSyncWarnAt >= SYNC_WARN_THROTTLE_MS) {
          this.lastSyncWarnAt = now;
          log.warn(
            'dsh',
            'live csMcp/syncSession failed — keeping dirty flag for retry',
            { sessionId: this.bridge.cyberslotsSessionId, engineSessionId: input.engineSessionId },
            err,
          );
        }
        throw err;
      }
    };
    const queued = this.syncChain.then(run, run);
    this.syncChain = queued.then(() => undefined, () => undefined);
    return queued;
  }

  /**
   * 只读 Sidechat 负向断言（供 `DshAdapter.assertReadOnlyEnforced` 调用）：
   *   · Router 侧强制零内置权限；
   *   · 若桥接插件未激活，DSH 宿主从未挂载 CyberSlots MCP（真空成立）；
   *   · 若桥接插件已激活，必须经 `csMcp/syncSession(..., servers: [])` 实证 `managedCount === 0`，
   *     任何失败或非零残留均 fail-closed 拒发。
   */
  async verifyReadOnlyZeroManaged(input: {
    readonly hostGen: number;
    readonly currentHostGen?: number;
    readonly getHostGen?: () => number;
    readonly engineSessionId: string;
    readonly getConn: () => DshConnection | undefined;
    readonly isDisposed?: () => boolean;
  }): Promise<{ ok: boolean; detail?: string }> {
    const resolveGen = (): number | undefined => input.getHostGen?.() ?? input.currentHostGen;
    if (this.retired || input.isDisposed?.()) {
      return { ok: false, detail: 'mcp-readonly-not-live' };
    }
    const expectedGen = resolveGen();
    if (expectedGen !== undefined && input.hostGen !== expectedGen) {
      return { ok: false, detail: 'mcp-readonly-not-live' };
    }
    this.syncVersion++;
    const version = this.syncVersion;
    this.lastAppliedSignature = '';
    if (input.hostGen >= 0 && input.engineSessionId) {
      const updated = this.bridge.router.updateSessionAccess({
        engine: 'dsh',
        hostGen: input.hostGen,
        engineSessionId: input.engineSessionId,
        adapterEpoch: this.bridge.adapterEpoch,
        allowedBuiltinServers: new Set(),
        revision: 'read-only-assert',
      });
      if (!updated) {
        this.bridge.router.registerSession({
          engine: 'dsh',
          hostGen: input.hostGen,
          engineSessionId: input.engineSessionId,
          adapterEpoch: this.bridge.adapterEpoch,
          cyberslotsSessionId: this.bridge.cyberslotsSessionId,
          role: this.bridge.resolveAccess().role,
          allowedBuiltinServers: new Set(),
          revision: 'read-only-assert',
        });
      }
    }
    if (!input.engineSessionId || input.hostGen < 0) {
      return { ok: false, detail: 'mcp-readonly-not-live' };
    }
    if (!this.bridge.isBridgeReady()) {
      this.pendingLiveSync = false;
      return { ok: true };
    }
    const run = async (): Promise<{ ok: boolean; detail?: string }> => {
      if (this.retired || input.isDisposed?.()) {
        return { ok: false, detail: 'mcp-readonly-not-live' };
      }
      const liveGen = resolveGen();
      if (liveGen !== undefined && input.hostGen !== liveGen) {
        return { ok: false, detail: 'mcp-readonly-not-live' };
      }
      const conn = input.getConn();
      if (!conn) return { ok: false, detail: 'mcp-readonly-not-live' };
      try {
        const resp = await this.sendSyncRpc(
          conn,
          input.hostGen,
          input.engineSessionId,
          'read-only-assert',
          [],
          DSH_MCP_READONLY_ASSERT_TIMEOUT_MS,
        );
        if (this.retired || input.isDisposed?.()) {
          return { ok: false, detail: 'mcp-readonly-not-live' };
        }
        const postGen = resolveGen();
        if (postGen !== undefined && input.hostGen !== postGen) {
          return { ok: false, detail: 'mcp-readonly-not-live' };
        }
        if (resp.negativeAssertionsValid !== true) {
          return { ok: false, detail: 'mcp-readonly-assert-invalid-shape' };
        }
        if (
          resp.revision !== 'read-only-assert' ||
          resp.mounted.length !== 0 ||
          resp.pending.length !== 0 ||
          resp.negativeAssertions.managedCount !== 0 ||
          resp.negativeAssertions.mountedServers.length !== 0
        ) {
          return {
            ok: false,
            detail: `mcp-readonly-managed-nonzero:${resp.negativeAssertions.mountedServers.join(',') || resp.mounted.join(',') || resp.pending.join(',') || resp.negativeAssertions.managedCount}`,
          };
        }
        if (this.syncVersion === version) {
          this.pendingLiveSync = false;
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          detail: `mcp-readonly-assert-failed:${err instanceof Error ? err.message : String(err)}`,
        };
      }
    };
    const queued = this.syncChain.then(run, run);
    this.syncChain = queued.then(() => undefined, () => undefined);
    return queued;
  }

  private logSyncIssues(engineSessionId: string, resp: DshMcpSyncResponse): void {
    if (resp.conflicts.length > 0) {
      log.warn('dsh', 'MCP server name conflicted with DSH global MCP and was skipped', {
        sessionId: this.bridge.cyberslotsSessionId,
        engineSessionId,
        conflicts: resp.conflicts,
      });
    }
    if (resp.failed.length > 0) {
      log.warn('dsh', 'some DSH MCP servers failed to mount during sync', {
        sessionId: this.bridge.cyberslotsSessionId,
        engineSessionId,
        failed: resp.failed,
      });
    }
  }

  private async buildWirePayload(input: {
    readonly hostGen: number;
    readonly getHostGen?: () => number;
    readonly engineSessionId: string;
    readonly cwd: string;
    readonly permissionMode: PermissionMode;
    readonly isDisposed?: () => boolean;
  }): Promise<{ readonly servers: readonly DshMcpServerWireSpec[]; readonly revision: string } | undefined> {
    const access = this.bridge.resolveAccess();
    let gatewayOrigin = '';
    let hostToken = '';
    if (!access.readOnly && access.allowedBuiltinServers.size > 0) {
      gatewayOrigin = this.bridge.gateway.origin || (await this.bridge.gateway.ensure());
      if (this.retired || input.isDisposed?.()) return undefined;
      if (input.getHostGen && input.hostGen !== input.getHostGen()) return undefined;
      const active = this.bridge.router.activeHostToken('dsh');
      if (active && input.hostGen < active.hostGen) return undefined;
      hostToken =
        active && active.hostGen === input.hostGen
          ? active.token
          : this.bridge.router.issueHostToken('dsh', input.hostGen);
    }
    const built = buildDshMcpServers({
      access,
      gatewayOrigin,
      hostToken,
      engineSessionId: input.engineSessionId,
      cwd: input.cwd,
      permissionMode: input.permissionMode,
      language: access.language,
      builtinServers: this.bridge.gateway.listRegisteredServers(),
    });
    return { servers: built.servers, revision: built.revision };
  }

  private async sendSyncRpc(
    conn: DshConnection,
    hostGen: number,
    engineSessionId: string,
    revision: string,
    servers: readonly DshMcpServerWireSpec[],
    timeoutMs: number,
  ): Promise<DshMcpSyncResponse> {
    const call = await dshRpc(
      conn,
      DSH_MCP_SYNC_ENDPOINT,
      {
        hostGen,
        adapterEpoch: this.bridge.adapterEpoch,
        revision,
        sessionId: engineSessionId,
        servers,
      },
      timeoutMs,
    );
    if (!call.ok) {
      throw new Error(`csMcp/syncSession failed: ${dshRpcFailureDetail(call)}`);
    }
    const parsed = parseDshMcpSyncResponse(call.value);
    if (!parsed) {
      throw new Error('csMcp/syncSession returned unrecognized response shape');
    }
    if (!parsed.ok) {
      throw new Error(`csMcp/syncSession rejected: ${parsed.error ?? 'unknown'}`);
    }
    return parsed;
  }
}
