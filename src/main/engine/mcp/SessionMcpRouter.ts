/**
 * SessionMcpRouter — 共享宿主引擎（OpenCode / DSH）的纯代次路由与准入索引。
 *
 * 状态所有权（唯一）：
 *   1. 按 `(engine, hostGen)` 签发并轮换宿主级 Bearer token（宿主机换代即刻失效旧代 token，
 *      并 abort 全部旧代在途调用，防旧宿主进程借新绑定串台，P0-7 / Blocker 10）；
 *   2. 维护四元组 `(engine, hostGen, engineSessionId, adapterEpoch)` → `cyberslotsSessionId`
 *      与当前允许的内置 MCP server 集合（策略全由外部 `resolveSessionMcpAccess` 派生，
 *      本类绝不做第二份策略真源）；
 *   3. 维护全部在途工具调用的 `AbortController`，权限撤销、会话退役、宿主换代、应用退出时
 *      同步 abort，确保「拒新调用 + 撤在途调用」原子落地；
 *   4. 严格 fail-closed：未知 token、未知会话、只读 `sidechat`、`engine-child` 或未授权
 *      server 一律拒绝，绝不放行。
 *
 * 安全定位（P0-7）：`(engine, hostGen)` token 仅证明来自受管宿主连接，`_meta` / header 中的
 * `engineSessionId` 由诚实引擎透传；本路由层守住会话边界与代次隔离，不伪称防本机恶意进程伪造。
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type { SessionMcpRole } from './sessionMcpAccess';

export type SharedMcpEngineId = 'opencode' | 'dsh';

export interface SessionMcpKey {
  readonly engine: SharedMcpEngineId;
  readonly hostGen: number;
  readonly engineSessionId: string;
  readonly adapterEpoch: number;
}

export interface SessionMcpBinding extends SessionMcpKey {
  readonly cyberslotsSessionId: string;
  readonly role: SessionMcpRole;
  readonly allowedBuiltinServers: ReadonlySet<string>;
  readonly revision: string;
}

export type RouterBeginCallResult =
  | {
      readonly ok: true;
      readonly binding: SessionMcpBinding;
      readonly callId: string;
      readonly controller: AbortController;
      readonly release: () => void;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code: 'unauthorized' | 'missing_session_id' | 'session_not_registered' | 'server_denied';
      readonly message: string;
    };

interface InFlightCall {
  readonly callId: string;
  readonly engine: SharedMcpEngineId;
  readonly hostGen: number;
  readonly engineSessionId: string;
  readonly adapterEpoch: number;
  readonly cyberslotsSessionId: string;
  readonly serverName: string;
  readonly controller: AbortController;
}

function bindingMapKey(engine: SharedMcpEngineId, hostGen: number, engineSessionId: string): string {
  return `${engine}\0${hostGen}\0${engineSessionId}`;
}

export class SessionMcpRouter {
  /** `engine → { hostGen, token }`（每个引擎同一时刻仅允许最新一代宿主 token 有效）。 */
  private readonly hostTokens = new Map<SharedMcpEngineId, { hostGen: number; token: string }>();
  /** `engine\0hostGen\0engineSessionId → binding`。 */
  private readonly bindings = new Map<string, SessionMcpBinding>();
  /** `callId → InFlightCall`。 */
  private readonly inFlight = new Map<string, InFlightCall>();

  /** 为 `(engine, hostGen)` 签发（或复用当前代次）宿主 token；换代立即失效旧代并 abort 旧代在途。 */
  issueHostToken(engine: SharedMcpEngineId, hostGen: number): string {
    const existing = this.hostTokens.get(engine);
    if (existing && existing.hostGen === hostGen) return existing.token;
    if (existing && hostGen < existing.hostGen) {
      throw new Error(`stale hostGen ${hostGen} < active ${existing.hostGen} for ${engine}`);
    }
    if (existing) {
      this.purgeHostBindingsAndCalls(engine, (gen) => gen < hostGen);
    }
    const token = randomBytes(16).toString('hex');
    this.hostTokens.set(engine, { hostGen, token });
    return token;
  }

  /** 读取当前活跃代次的 hostGen 与 token（供配置投影使用）。 */
  activeHostToken(engine: SharedMcpEngineId): { hostGen: number; token: string } | undefined {
    return this.hostTokens.get(engine);
  }

  /** 校验宿主 Bearer token，命中返回对应 `hostGen`，无效/过代返回 undefined。 */
  validateHostToken(engine: SharedMcpEngineId, token: string): number | undefined {
    if (!token) return undefined;
    const entry = this.hostTokens.get(engine);
    if (!entry || entry.token !== token) return undefined;
    return entry.hostGen;
  }

  /**
   * 登记或升级会话路由绑定：
   *   · 拒绝过期（更小）的 `adapterEpoch`；
   *   · 若同键已有旧代绑定，先 abort 旧代全部在途调用再原子替换。
   */
  registerSession(binding: SessionMcpBinding): boolean {
    if (!binding.engineSessionId || !binding.cyberslotsSessionId) return false;
    const key = bindingMapKey(binding.engine, binding.hostGen, binding.engineSessionId);
    const prev = this.bindings.get(key);
    if (prev && prev.role !== 'engine-child' && binding.adapterEpoch < prev.adapterEpoch) {
      return false;
    }
    if (prev && prev.adapterEpoch !== binding.adapterEpoch) {
      this.abortMatchingCalls(
        (c) =>
          c.engine === binding.engine &&
          c.hostGen === binding.hostGen &&
          c.engineSessionId === binding.engineSessionId &&
          c.adapterEpoch === prev.adapterEpoch,
      );
    }
    this.bindings.set(key, {
      ...binding,
      allowedBuiltinServers: new Set(binding.allowedBuiltinServers),
    });
    return true;
  }

  /** 显式登记引擎内部子会话（如 OpenCode `session.created.parentID`）：一期最小权限 = 零内置 MCP。 */
  registerEngineChild(
    engine: SharedMcpEngineId,
    hostGen: number,
    childEngineSessionId: string,
    parentCyberslotsSessionId: string,
    parentAdapterEpoch = 0,
  ): void {
    if (!childEngineSessionId) return;
    const key = bindingMapKey(engine, hostGen, childEngineSessionId);
    const existing = this.bindings.get(key);
    if (existing && existing.role !== 'engine-child') return;
    this.bindings.set(key, {
      engine,
      hostGen,
      engineSessionId: childEngineSessionId,
      adapterEpoch: parentAdapterEpoch,
      cyberslotsSessionId: parentCyberslotsSessionId,
      role: 'engine-child',
      allowedBuiltinServers: new Set(),
      revision: 'engine-child',
    });
  }

  /**
   * 热更新已登记会话的允许内置 MCP 集合：
   *   · 仅匹配当前 `adapterEpoch`（拒收迟到旧代更新）；
   *   · 立即 abort 已被撤销的 server 上的全部在途调用。
   */
  updateSessionAccess(input: {
    engine: SharedMcpEngineId;
    hostGen: number;
    engineSessionId: string;
    adapterEpoch: number;
    allowedBuiltinServers: ReadonlySet<string>;
    revision: string;
  }): boolean {
    const key = bindingMapKey(input.engine, input.hostGen, input.engineSessionId);
    const prev = this.bindings.get(key);
    if (!prev || prev.role === 'engine-child' || prev.adapterEpoch !== input.adapterEpoch) return false;
    const nextAllowed = new Set(input.allowedBuiltinServers);
    this.bindings.set(key, {
      ...prev,
      allowedBuiltinServers: nextAllowed,
      revision: input.revision,
    });
    this.abortMatchingCalls(
      (c) =>
        c.engine === input.engine &&
        c.hostGen === input.hostGen &&
        c.engineSessionId === input.engineSessionId &&
        c.adapterEpoch === input.adapterEpoch &&
        !nextAllowed.has(c.serverName),
    );
    return true;
  }

  /** 退役匹配的会话绑定并立即 abort 其全部在途调用。 */
  retireSession(filter: {
    engine?: SharedMcpEngineId;
    hostGen?: number;
    engineSessionId?: string;
    adapterEpoch?: number;
    cyberslotsSessionId?: string;
  }): void {
    const matchesBinding = (b: SessionMcpBinding): boolean =>
      (filter.engine === undefined || b.engine === filter.engine) &&
      (filter.hostGen === undefined || b.hostGen === filter.hostGen) &&
      (filter.engineSessionId === undefined || b.engineSessionId === filter.engineSessionId) &&
      (filter.adapterEpoch === undefined ||
        (b.role === 'engine-child'
          ? b.adapterEpoch <= filter.adapterEpoch
          : b.adapterEpoch === filter.adapterEpoch)) &&
      (filter.cyberslotsSessionId === undefined || b.cyberslotsSessionId === filter.cyberslotsSessionId);

    for (const [k, b] of [...this.bindings]) {
      if (matchesBinding(b)) this.bindings.delete(k);
    }
    this.abortMatchingCalls(
      (c) =>
        (filter.engine === undefined || c.engine === filter.engine) &&
        (filter.hostGen === undefined || c.hostGen === filter.hostGen) &&
        (filter.engineSessionId === undefined || c.engineSessionId === filter.engineSessionId) &&
        (filter.adapterEpoch === undefined || c.adapterEpoch === filter.adapterEpoch) &&
        (filter.cyberslotsSessionId === undefined || c.cyberslotsSessionId === filter.cyberslotsSessionId),
    );
  }

  /** 宿主退出/停机换代：立即吊销该代次（或全部代次）token、清绑定、abort 在途调用。 */
  retireHost(engine: SharedMcpEngineId, hostGen?: number): void {
    const entry = this.hostTokens.get(engine);
    if (hostGen === undefined || (entry && entry.hostGen === hostGen)) {
      this.hostTokens.delete(engine);
    }
    this.purgeHostBindingsAndCalls(engine, (gen) => hostGen === undefined || gen === hostGen);
  }

  /**
   * 工具调用准入与追踪登记（fail-closed）：
   *   1. 校验宿主代次 token；
   *   2. 校验 `claimedEngineSessionId` 在当前代次已登记；
   *   3. 校验非只读/非内部子会话且目标 `serverName` 在允许集内；
   *   4. 分配 `callId` 与可随时被撤单的 `AbortController`。
   */
  beginCall(input: {
    engine: SharedMcpEngineId;
    token: string;
    claimedEngineSessionId?: string;
    serverName: string;
  }): RouterBeginCallResult {
    const hostGen = this.validateHostToken(input.engine, input.token);
    if (hostGen === undefined) {
      return { ok: false, status: 401, code: 'unauthorized', message: 'Invalid or retired MCP gateway token' };
    }
    const sid = input.claimedEngineSessionId?.trim() ?? '';
    if (!sid) {
      return {
        ok: false,
        status: 403,
        code: 'missing_session_id',
        message: 'Missing engine session identifier for MCP tool call',
      };
    }
    const binding = this.bindings.get(bindingMapKey(input.engine, hostGen, sid));
    if (!binding) {
      return {
        ok: false,
        status: 403,
        code: 'session_not_registered',
        message: `Session "${sid}" is not registered for ${input.engine} MCP routing (fail-closed)`,
      };
    }
    if (binding.role === 'sidechat' || binding.role === 'engine-child' || !binding.allowedBuiltinServers.has(input.serverName)) {
      return {
        ok: false,
        status: 403,
        code: 'server_denied',
        message: `MCP server "${input.serverName}" is not permitted for this session (${binding.role})`,
      };
    }
    const callId = randomUUID();
    const controller = new AbortController();
    const record: InFlightCall = {
      callId,
      engine: input.engine,
      hostGen,
      engineSessionId: sid,
      adapterEpoch: binding.adapterEpoch,
      cyberslotsSessionId: binding.cyberslotsSessionId,
      serverName: input.serverName,
      controller,
    };
    this.inFlight.set(callId, record);
    let released = false;
    return {
      ok: true,
      binding,
      callId,
      controller,
      release: () => {
        if (released) return;
        released = true;
        this.inFlight.delete(callId);
      },
    };
  }

  /**
   * 仅中止某会话当前在途的内置 MCP 调用（保留会话路由绑定）：
   * 用于回合中断/收尾兜底 —— 防止引擎放弃工具结果但未断开 HTTP 长连接时，
   * 孤儿 `agent_wait` 延迟写回并误将 `returnedToParent` 置真（契约 641 / 714）。
   */
  abortInFlightForSession(filter: {
    readonly engine: SharedMcpEngineId;
    readonly hostGen: number;
    readonly engineSessionId: string;
    readonly adapterEpoch?: number;
  }): number {
    if (!filter.engineSessionId || filter.hostGen < 0) return 0;
    return this.abortMatchingCalls(
      (c) =>
        c.engine === filter.engine &&
        c.hostGen === filter.hostGen &&
        c.engineSessionId === filter.engineSessionId &&
        (filter.adapterEpoch === undefined || c.adapterEpoch === filter.adapterEpoch),
    );
  }

  /** 应用关停：立即 abort 全部在途调用。 */
  abortAllInFlight(): void {
    for (const call of [...this.inFlight.values()]) {
      this.inFlight.delete(call.callId);
      call.controller.abort();
    }
  }

  inFlightCount(): number {
    return this.inFlight.size;
  }

  bindingFor(engine: SharedMcpEngineId, hostGen: number, engineSessionId: string): SessionMcpBinding | undefined {
    return this.bindings.get(bindingMapKey(engine, hostGen, engineSessionId));
  }

  private purgeHostBindingsAndCalls(engine: SharedMcpEngineId, matchGen: (gen: number) => boolean): void {
    for (const [k, b] of [...this.bindings]) {
      if (b.engine === engine && matchGen(b.hostGen)) this.bindings.delete(k);
    }
    this.abortMatchingCalls((c) => c.engine === engine && matchGen(c.hostGen));
  }

  private abortMatchingCalls(pred: (call: InFlightCall) => boolean): number {
    let aborted = 0;
    for (const call of [...this.inFlight.values()]) {
      if (!pred(call)) continue;
      this.inFlight.delete(call.callId);
      call.controller.abort();
      aborted++;
    }
    return aborted;
  }
}
