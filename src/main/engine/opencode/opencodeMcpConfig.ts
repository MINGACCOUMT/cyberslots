/**
 * opencodeMcpConfig — 将 CyberSlots 4 路内置 MCP 网关端点与用户外部 MCP 注册表
 * 投影为 OpenCode v2 canonical `Config.MCP`（`mcp.servers`）配置。
 *
 * 契约要点（均经本机 `@opencode/cli@2.6.5` 实核）：
 *   1. canonical 键为 `mcp.servers`（不是顶层 `mcp.<name>`），使用 `disabled: false`（非 v1 `enabled`）
 *      与结构化 `timeout: { startup, catalog, execution }`（非裸数字）；
 *   2. 内置 4 路走 `type: 'remote'` 指向 `BuiltinMcpHttpGateway`，显式声明：
 *      · `codemode: false`（直接工具暴露，同时使 `core/mcp-guidance` 按会话 `Tool.snapshot` 精准过滤）；
 *      · `oauth: false`（使用宿主代次 Bearer token）；
 *      · `protocol: 'legacy'`、`pool: false`（锁死每 Location 隔离语义不受未来 2026 池化影响）；
 *      · `timeout.execution = server.callTimeoutMs + 15_000`（严守契约 750，覆盖审批与长 `agent_wait`）；
 *   3. 用户外部 MCP 直连 OpenCode 原生客户端（`stdio → type:'local'`、`streamableHttp → type:'remote'`），
 *      零双跳代理；带 `Authorization` 请求头的 remote 项自动设 `oauth: false` 防 OAuth 自动探测冲突；
 *   4. `@opencode/cli@2.6.5` 仅内嵌 `StreamableHTTPClientTransport`、不支持旧式 `sse` 传输，
 *      因此 `transport.type === 'sse'` 条目显式跳过并记告警，绝不静默伪装成 Streamable HTTP。
 */

import type { AppSettings, McpServerEntry, McpTransport } from '@shared/types';
import type { BuiltinMcpGatewayServer } from '../../infra/mcpLoopback';
import { log } from '../../log/logger';
import { mcpGuidanceRevision } from '../mcpToolHints';

const OPENCODE_MCP_STARTUP_TIMEOUT_MS = 15_000;
const OPENCODE_MCP_CATALOG_TIMEOUT_MS = 15_000;
/** OpenCode 客户端执行超时在宿主脚本预算之上加 15s 余量（契约 750）。 */
export const OPENCODE_MCP_TIMEOUT_SLACK_MS = 15_000;

/** OpenCode v2.6.5 原生 MCP 客户端支持的传输类型（不支持旧式 `sse`）。 */
export function isOpencodeSupportedTransport(type: McpTransport['type']): boolean {
  return type === 'stdio' || type === 'streamableHttp';
}

export interface OpencodeMcpConfigOverlay {
  readonly servers: Record<string, Record<string, unknown>>;
  readonly builtinServerNames: ReadonlySet<string>;
  readonly externalServerNames: readonly string[];
  /** 用户勾选了 OpenCode 但传输协议不受支持（如旧式 `sse`）而被跳过的外部条目名。 */
  readonly skippedUnsupportedExternal?: readonly string[];
}

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
}

/** 构造注入 `OPENCODE_CONFIG_CONTENT` 的 `mcp.servers` 覆盖映射。 */
export function buildOpencodeMcpOverlay(input: {
  readonly gatewayOrigin: string;
  readonly hostToken: string;
  readonly builtinServers: readonly BuiltinMcpGatewayServer[];
  readonly settings: Pick<AppSettings, 'mcpManager' | 'mcpServers'>;
}): OpencodeMcpConfigOverlay {
  const servers: Record<string, Record<string, unknown>> = {};
  const builtinServerNames = new Set<string>();
  const externalServerNames: string[] = [];
  const skippedUnsupportedExternal: string[] = [];

  if (input.gatewayOrigin && input.hostToken) {
    for (const srv of input.builtinServers) {
      builtinServerNames.add(srv.serverName);
      servers[srv.serverName] = {
        type: 'remote',
        url: `${input.gatewayOrigin}/mcp/opencode/${encodeURIComponent(srv.serverName)}`,
        headers: { Authorization: `Bearer ${input.hostToken}` },
        oauth: false,
        disabled: false,
        codemode: false,
        protocol: 'legacy',
        pool: false,
        timeout: {
          startup: OPENCODE_MCP_STARTUP_TIMEOUT_MS,
          catalog: OPENCODE_MCP_CATALOG_TIMEOUT_MS,
          execution: srv.callTimeoutMs + OPENCODE_MCP_TIMEOUT_SLACK_MS,
        },
      };
    }
  }

  if (input.settings.mcpManager) {
    for (const entry of input.settings.mcpServers) {
      if (entry.builtin || entry.engines?.opencode !== true) continue;
      // 外部用户条目不得覆盖 4 个内置保留名（保留内置网关路径）
      if (builtinServerNames.has(entry.name)) continue;
      if (!isOpencodeSupportedTransport(entry.transport.type)) {
        skippedUnsupportedExternal.push(entry.name);
        log.warn('host.opencode', 'skipping external MCP server with unsupported transport', {
          server: entry.name,
          transport: entry.transport.type,
        });
        continue;
      }
      const spec = projectExternalEntryForOpencode(entry);
      if (!spec) continue;
      servers[entry.name] = spec;
      externalServerNames.push(entry.name);
    }
  }

  return { servers, builtinServerNames, externalServerNames, skippedUnsupportedExternal };
}

function projectExternalEntryForOpencode(entry: McpServerEntry): Record<string, unknown> | undefined {
  const t = entry.transport;
  if (t.type === 'stdio') {
    const env = Object.keys(t.env ?? {}).length > 0 ? { ...t.env } : undefined;
    return {
      type: 'local',
      command: [t.command, ...t.args],
      ...(env ? { environment: env } : {}),
      disabled: false,
      codemode: false,
    };
  }
  if (t.type === 'streamableHttp') {
    const headers = Object.keys(t.headers ?? {}).length > 0 ? { ...t.headers } : undefined;
    return {
      type: 'remote',
      url: t.url,
      ...(headers ? { headers } : {}),
      ...(headers && hasAuthorizationHeader(headers) ? { oauth: false } : {}),
      disabled: false,
      codemode: false,
    };
  }
  return undefined;
}

/**
 * 需要宿主空闲重建才能生效的结构化 MCP 指纹：
 *   · 覆盖外部 MCP（仅受支持传输）的增删与连接规格（command/args/env/url/headers）及 `guidanceRevision`（语言切换）；
 *   · 刻意排除 `disabledTools` 与内置开关 —— 它们通过 Router + `PATCH /api/session/:id` 即时热生效，
 *     不需要重启正在跑的共享 `opencode serve`。
 */
export function opencodeMcpStructuralKey(
  settings: Pick<AppSettings, 'mcpManager' | 'mcpServers' | 'language'>,
  builtinServerNames: readonly string[],
): string {
  const external = settings.mcpManager
    ? settings.mcpServers
        .filter((e) => !e.builtin && e.engines?.opencode === true && isOpencodeSupportedTransport(e.transport.type))
        .map((e) => ({ name: e.name, transport: e.transport }))
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  return JSON.stringify({
    guidance: mcpGuidanceRevision(settings.language),
    builtin: [...new Set(builtinServerNames)].sort(),
    external,
  });
}

/**
 * OpenCode 宿主结构化 MCP 配置同步状态机（审查 P1-3）：
 *   · 严格拆分「期望指纹 `desiredKey`」「在途 spawn 指纹 `inFlightByGen`」与「已就绪指纹 `appliedKey`」；
 *   · 仅在宿主真正 `onReady` 后才确认 `appliedKey`，避免在 `await gateway.ensure()` 或 spawn 期间
 *     修改设置因 `running === false` 而永久漏重启；
 *   · `gateway.ensure()` 失败时不推进 `appliedKey`，保留有界重试标志待空闲边界恢复。
 */
export class OpencodeMcpHostSyncState {
  private desiredKey = '';
  private readonly inFlightByGen = new Map<number, string>();
  private appliedGen: number | undefined;
  private appliedKey: string | undefined;
  private pendingConfigRestart = false;
  private pendingFailureRetry = false;
  private consecutiveFailures = 0;

  constructor(private readonly maxFailureRetries = 3) {}

  /** 更新期望指纹；若已运行宿主需立即空闲重启返回 `true`（启动中变更只置 pending 待 ready 冲刷）。 */
  setDesiredKey(key: string): boolean {
    if (!key) return false;
    const changed = this.desiredKey !== key;
    this.desiredKey = key;
    if (changed) {
      this.consecutiveFailures = 0;
    }
    if (this.appliedGen === undefined && this.inFlightByGen.size === 0) {
      return false;
    }
    const inFlightMismatch = [...this.inFlightByGen.values()].some((k) => k !== key);
    const appliedMismatch = this.appliedGen !== undefined && this.appliedKey !== key;
    if (inFlightMismatch || appliedMismatch) {
      this.pendingConfigRestart = true;
      return this.appliedGen !== undefined;
    }
    this.pendingConfigRestart = false;
    return false;
  }

  /** 在 `await gateway.ensure()` 成功并按最新 settings 构造 overlay 后调用。 */
  recordSpawnOverlay(hostGen: number, overlayKey: string): void {
    this.inFlightByGen.set(hostGen, overlayKey);
    if (!this.desiredKey) this.desiredKey = overlayKey;
    this.pendingFailureRetry = false;
    this.consecutiveFailures = 0;
  }

  /** `gateway.ensure()` 或 overlay 构造失败时调用：不伪造 applied，按有界上限登记恢复重试。 */
  recordSpawnFailure(hostGen: number): void {
    this.inFlightByGen.delete(hostGen);
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures <= this.maxFailureRetries) {
      this.pendingFailureRetry = true;
    }
  }

  /** 宿主就绪后提交该代次实际应用的指纹；若启动期间配置已漂移，返回 `true` 表示空闲即可立即重启。 */
  markHostReady(hostGen: number): boolean {
    const spawnedKey = this.inFlightByGen.get(hostGen);
    this.inFlightByGen.delete(hostGen);
    this.appliedGen = hostGen;
    this.appliedKey = spawnedKey;
    if (spawnedKey !== undefined) {
      this.consecutiveFailures = 0;
      this.pendingFailureRetry = false;
      if (this.desiredKey && spawnedKey !== this.desiredKey) {
        this.pendingConfigRestart = true;
        return true;
      }
      this.pendingConfigRestart = false;
      return false;
    }
    // 未携带受管 MCP overlay 的宿主（如 ensure 失败）不立即自杀循环，留待空闲边界或设置变更恢复。
    return false;
  }

  /** 宿主退出/换代时清理该代次状态。 */
  markHostRetired(hostGen: number): void {
    this.inFlightByGen.delete(hostGen);
    if (this.appliedGen === hostGen) {
      this.appliedGen = undefined;
      this.appliedKey = undefined;
    }
  }

  hasPendingRestart(): boolean {
    return this.pendingConfigRestart || this.pendingFailureRetry;
  }

  /** 消费一次重启触发，防止重复调用 `stop()`。 */
  consumeRestartTrigger(): boolean {
    if (!this.pendingConfigRestart && !this.pendingFailureRetry) return false;
    this.pendingConfigRestart = false;
    this.pendingFailureRetry = false;
    return true;
  }
}
