/**
 * dshMcpConfig — 将 CyberSlots 会话级 MCP 授权快照投影为 DSH Cordis 桥接插件
 * `csMcp/syncSession` 接受的线协议规格，并严格对齐 `@deepseek-ai/dsh-mcp-client`
 *（v0.3.0-rc.4）真实命名与传输约束。
 *
 * 契约要点（均经本机 `@deepseek-ai/dsh@0.3.0-rc.4` 源码实核）：
 *   1. `dsh-mcp-client` 仅支持 `stdio` 与 `streamable-http` 两种传输，不支持旧式 `sse`：
 *      `transport.type === 'sse'` 条目显式跳过并记告警；
 *   2. `serverName` 必须满足 `/^[A-Za-z0-9_-]{1,32}$/`：4 路内置服务名均 ≤19 字符直接保留，
 *      超长外部服务名采用与官方 `dsh-acp/src/mcp.ts` 同构的确定性截断 + SHA-256 哈希；
 *   3. 工具公开名 `dshPublicToolName(serverName, rawName)` 与 `dsh-mcp-client/src/tools.ts:155-160`
 *      逐字对齐（>64 字符或含非法字符时截断并附 12 位 SHA-256 摘要），确保 `disabledTools` 精准命中；
 *   4. `specKey` 区分「连接级变更」与「策略级变更」：
 *      · 内置服务 `specKey` 包含 `guidanceRevision`（语言切换触发重挂刷新 `initialize.instructions`）；
 *      · 外部服务 `specKey` 刻意排除 `disabledToolNames` 与 `approvalMode`，仅改禁用工具或权限档时
 *        原位更新不重启外部 MCP 连接；
 *   5. `readOnly === true` 时恒返回空数组，绝不向只读 Sidechat 下发任何 CyberSlots MCP 服务。
 */

import { createHash } from 'node:crypto';
import type { McpServerEntry, McpTransport, PermissionMode } from '@shared/types';
import type { BuiltinMcpGatewayServer } from '../../infra/mcpLoopback';
import { log } from '../../log/logger';
import type { SessionMcpAccessSnapshot } from '../mcp/sessionMcpAccess';
import { mcpGuidanceRevision } from '../mcpToolHints';

export const DSH_MCP_BRIDGE_VERSION = 1;
export const DSH_MCP_HEALTH_ENDPOINT = 'csMcp/health';
export const DSH_MCP_SYNC_ENDPOINT = 'csMcp/syncSession';

export const DSH_MCP_STARTUP_TIMEOUT_BUILTIN_MS = 10_000;
export const DSH_MCP_STARTUP_TIMEOUT_EXTERNAL_MS = 12_000;
/** DSH MCP 单次工具调用超时在宿主预算上预留 15s 余量（契约 750）。 */
export const DSH_MCP_TIMEOUT_SLACK_MS = 15_000;
export const DSH_MCP_EXTERNAL_TOOL_TIMEOUT_MS = 120_000;

const DSH_VALID_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const DSH_MAX_PUBLIC_TOOL_NAME_LEN = 64;
const DSH_INVALID_TOOL_NAME_CHARS = /[^A-Za-z0-9_-]/g;
const DSH_PUBLIC_TOOL_HASH_LEN = 12;

/** DSH `dsh-mcp-client` 原生支持的传输类型（不支持旧式 `sse`）。 */
export function isDshSupportedTransport(type: McpTransport['type']): boolean {
  return type === 'stdio' || type === 'streamableHttp';
}

/**
 * 归一外部/内置服务名到 `dsh-mcp-client` 要求的 `/^[A-Za-z0-9_-]{1,32}$/`：
 *   · 4 个内置服务名与所有 ≤32 字符的合法名原样保留；
 *   · 超长名称沿用官方 `dsh-acp/src/mcp.ts` 确定性 `slug_sha256(8)` 规则。
 */
export function normalizeDshServerName(name: string): string {
  if (DSH_VALID_SERVER_NAME_RE.test(name)) return name;
  const slug =
    name
      .normalize('NFKD')
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 20) || 'server';
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 8);
  return `${slug}_${digest}`.slice(0, 32);
}

/**
 * 推导 `dsh-mcp-client` 注册到 `ToolRuntime` 的模型可见工具名。
 * 与 `@deepseek-ai/dsh-mcp-client/src/tools.ts:155-160` 逐字一致。
 */
export function dshPublicToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`;
  const normalized = joined.replace(DSH_INVALID_TOOL_NAME_CHARS, '_');
  if (normalized === joined && normalized.length <= DSH_MAX_PUBLIC_TOOL_NAME_LEN) {
    return normalized;
  }
  const hash = createHash('sha256')
    .update(`${serverName}\0${rawName}`)
    .digest('hex')
    .slice(0, DSH_PUBLIC_TOOL_HASH_LEN);
  return `${normalized.slice(0, DSH_MAX_PUBLIC_TOOL_NAME_LEN - DSH_PUBLIC_TOOL_HASH_LEN - 1)}_${hash}`;
}

export interface DshMcpServerWireSpec {
  readonly serverName: string;
  readonly sourceName: string;
  readonly kind: 'builtin' | 'external';
  readonly transport: 'stdio' | 'streamable-http';
  readonly specKey: string;
  readonly disabledToolNames: readonly string[];
  /** `sandboxPolicy` 不可用时的审批回退策略（内置恒 allow；外部按 permissionMode 派生）。 */
  readonly approvalMode: 'allow' | 'ask';
  readonly failOnStartupError: boolean;
  readonly startupTimeoutMs: number;
  readonly toolCallTimeoutMs: number;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly cwd?: string;
}

export interface DshMcpBuildResult {
  readonly servers: readonly DshMcpServerWireSpec[];
  readonly revision: string;
  readonly skippedUnsupportedExternal: readonly string[];
}

export interface DshMcpHealthResponse {
  readonly ok: boolean;
  readonly bridgeVersion: number;
  readonly hostGen: number;
  readonly matched: boolean;
}

export interface DshMcpSyncFailure {
  readonly serverName: string;
  readonly error: string;
}

export interface DshMcpSyncResponse {
  readonly ok: boolean;
  readonly error?: string;
  readonly deferred: boolean;
  readonly revision: string;
  readonly mounted: readonly string[];
  readonly pending: readonly string[];
  readonly failed: readonly DshMcpSyncFailure[];
  readonly conflicts: readonly string[];
  readonly negativeAssertions: {
    readonly managedCount: number;
    readonly mountedServers: readonly string[];
    readonly isEngineChild: boolean;
  };
  readonly negativeAssertionsValid?: boolean;
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const DSH_VALID_PUBLIC_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function projectDisabledTools(
  serverName: string,
  disabledTools: readonly string[] | undefined,
  sourceName?: string,
): string[] {
  if (!disabledTools || disabledTools.length === 0) return [];
  const prefix = `mcp__${serverName}__`;
  const sourcePrefix = sourceName && sourceName !== serverName ? `mcp__${sourceName}__` : undefined;
  const out = new Set<string>();
  for (const raw of disabledTools) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(prefix)) {
      if (DSH_VALID_PUBLIC_TOOL_NAME_RE.test(trimmed)) {
        out.add(trimmed);
      } else {
        out.add(dshPublicToolName(serverName, trimmed.slice(prefix.length)));
      }
    } else if (sourcePrefix && trimmed.startsWith(sourcePrefix)) {
      out.add(dshPublicToolName(serverName, trimmed.slice(sourcePrefix.length)));
    } else {
      out.add(dshPublicToolName(serverName, trimmed));
    }
  }
  return [...out].sort();
}

function sortedDictEntries(dict: Record<string, string> | undefined): Array<[string, string]> {
  if (!dict) return [];
  return Object.entries(dict).sort(([a], [b]) => a.localeCompare(b));
}

function projectExternalServerForDsh(
  entry: McpServerEntry,
  serverName: string,
  cwd: string,
  approvalMode: 'allow' | 'ask',
): DshMcpServerWireSpec | undefined {
  const t = entry.transport;
  const disabledToolNames = projectDisabledTools(serverName, entry.disabledTools, entry.name);
  if (t.type === 'stdio') {
    const args = [...(t.args ?? [])];
    const env = { ...(t.env ?? {}) };
    const specKey = sha256Json({
      kind: 'external',
      serverName,
      transport: 'stdio',
      command: t.command,
      args,
      env: sortedDictEntries(env),
      cwd,
      toolCallTimeoutMs: DSH_MCP_EXTERNAL_TOOL_TIMEOUT_MS,
    });
    return {
      serverName,
      sourceName: entry.name,
      kind: 'external',
      transport: 'stdio',
      specKey,
      disabledToolNames,
      approvalMode,
      failOnStartupError: false,
      startupTimeoutMs: DSH_MCP_STARTUP_TIMEOUT_EXTERNAL_MS,
      toolCallTimeoutMs: DSH_MCP_EXTERNAL_TOOL_TIMEOUT_MS,
      command: t.command,
      args,
      env,
      cwd,
    };
  }
  if (t.type === 'streamableHttp') {
    const headers = { ...(t.headers ?? {}) };
    const specKey = sha256Json({
      kind: 'external',
      serverName,
      transport: 'streamable-http',
      url: t.url,
      headers: sortedDictEntries(headers),
      toolCallTimeoutMs: DSH_MCP_EXTERNAL_TOOL_TIMEOUT_MS,
    });
    return {
      serverName,
      sourceName: entry.name,
      kind: 'external',
      transport: 'streamable-http',
      specKey,
      disabledToolNames,
      approvalMode,
      failOnStartupError: false,
      startupTimeoutMs: DSH_MCP_STARTUP_TIMEOUT_EXTERNAL_MS,
      toolCallTimeoutMs: DSH_MCP_EXTERNAL_TOOL_TIMEOUT_MS,
      url: t.url,
      headers,
    };
  }
  return undefined;
}

/** 构造单会话 `csMcp/syncSession` 的完整目标服务清单与 revision。 */
export function buildDshMcpServers(input: {
  readonly access: SessionMcpAccessSnapshot;
  readonly gatewayOrigin: string;
  readonly hostToken: string;
  readonly engineSessionId: string;
  readonly cwd: string;
  readonly permissionMode: PermissionMode;
  readonly language: string | undefined;
  readonly builtinServers: readonly BuiltinMcpGatewayServer[];
}): DshMcpBuildResult {
  const guidance = mcpGuidanceRevision(input.language);
  const skippedUnsupportedExternal: string[] = [];
  if (input.access.readOnly) {
    return {
      servers: [],
      revision: sha256Json({ readOnly: true, access: input.access.revision }),
      skippedUnsupportedExternal,
    };
  }

  const servers: DshMcpServerWireSpec[] = [];
  const usedNames = new Set<string>();

  if (input.gatewayOrigin && input.hostToken && input.engineSessionId) {
    for (const srv of input.builtinServers) {
      if (!input.access.allowedBuiltinServers.has(srv.serverName)) continue;
      const serverName = normalizeDshServerName(srv.serverName);
      if (usedNames.has(serverName)) continue;
      usedNames.add(serverName);
      const url = `${input.gatewayOrigin}/mcp/dsh/${encodeURIComponent(srv.serverName)}`;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${input.hostToken}`,
        'x-cyberslots-dsh-session': input.engineSessionId,
      };
      const toolCallTimeoutMs = srv.callTimeoutMs + DSH_MCP_TIMEOUT_SLACK_MS;
      const specKey = sha256Json({
        kind: 'builtin',
        serverName,
        url,
        hostToken: input.hostToken,
        engineSessionId: input.engineSessionId,
        guidance,
        toolCallTimeoutMs,
      });
      servers.push({
        serverName,
        sourceName: srv.serverName,
        kind: 'builtin',
        transport: 'streamable-http',
        specKey,
        disabledToolNames: [],
        approvalMode: 'allow',
        failOnStartupError: true,
        startupTimeoutMs: DSH_MCP_STARTUP_TIMEOUT_BUILTIN_MS,
        toolCallTimeoutMs,
        url,
        headers,
      });
    }
  }

  const externalApproval: 'allow' | 'ask' = input.permissionMode === 'yolo' ? 'allow' : 'ask';
  for (const entry of input.access.externalEntries) {
    if (entry.builtin) continue;
    if (!isDshSupportedTransport(entry.transport.type)) {
      skippedUnsupportedExternal.push(entry.name);
      log.warn('dsh', 'skipping external MCP server with unsupported transport', {
        server: entry.name,
        transport: entry.transport.type,
      });
      continue;
    }
    const serverName = normalizeDshServerName(entry.name);
    if (usedNames.has(serverName)) {
      log.warn('dsh', 'skipping external MCP server due to normalized name collision', {
        server: entry.name,
        normalized: serverName,
      });
      continue;
    }
    const spec = projectExternalServerForDsh(entry, serverName, input.cwd, externalApproval);
    if (!spec) continue;
    usedNames.add(serverName);
    servers.push(spec);
  }

  servers.sort((a, b) => a.serverName.localeCompare(b.serverName));
  const revision = sha256Json({
    access: input.access.revision,
    guidance,
    permissionMode: input.permissionMode,
    servers: servers.map((s) => ({
      serverName: s.serverName,
      specKey: s.specKey,
      disabledToolNames: s.disabledToolNames,
      approvalMode: s.approvalMode,
    })),
  });

  return { servers, revision, skippedUnsupportedExternal };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** 宽容窄化 `csMcp/health` 响应；形状不合法返回 `undefined`。 */
export function parseDshMcpHealthResponse(raw: unknown): DshMcpHealthResponse | undefined {
  if (!isObj(raw)) return undefined;
  if (typeof raw.ok !== 'boolean' || typeof raw.bridgeVersion !== 'number' || typeof raw.hostGen !== 'number') {
    return undefined;
  }
  return {
    ok: raw.ok,
    bridgeVersion: raw.bridgeVersion,
    hostGen: raw.hostGen,
    matched: raw.matched === true,
  };
}

/** 宽容窄化 `csMcp/syncSession` 响应；形状不合法返回 `undefined`。 */
export function parseDshMcpSyncResponse(raw: unknown): DshMcpSyncResponse | undefined {
  if (!isObj(raw) || typeof raw.ok !== 'boolean') return undefined;
  const negRaw = isObj(raw.negativeAssertions) ? raw.negativeAssertions : undefined;
  const rawMountedServers = negRaw?.mountedServers;
  const mountedServersValid =
    Array.isArray(rawMountedServers) && rawMountedServers.every((x) => typeof x === 'string');
  const managedCountValid =
    !!negRaw && typeof negRaw.managedCount === 'number' && Number.isInteger(negRaw.managedCount) && negRaw.managedCount >= 0;
  const mountedValid = Array.isArray(raw.mounted) && raw.mounted.every((x) => typeof x === 'string');
  const pendingValid = Array.isArray(raw.pending) && raw.pending.every((x) => typeof x === 'string');
  const isEngineChildValid = !!negRaw && typeof negRaw.isEngineChild === 'boolean';
  const negativeAssertionsValid = !!negRaw && mountedServersValid && managedCountValid && mountedValid && pendingValid && isEngineChildValid;
  const mountedServers = negRaw ? strArray(negRaw.mountedServers) : [];
  const managedCount =
    managedCountValid && negRaw
      ? (negRaw.managedCount as number)
      : mountedServers.length;
  const failed: DshMcpSyncFailure[] = [];
  if (Array.isArray(raw.failed)) {
    for (const item of raw.failed) {
      if (!isObj(item) || typeof item.serverName !== 'string') continue;
      failed.push({
        serverName: item.serverName,
        error: typeof item.error === 'string' ? item.error : 'unknown error',
      });
    }
  }
  return {
    ok: raw.ok,
    ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
    deferred: raw.deferred === true,
    revision: typeof raw.revision === 'string' ? raw.revision : '',
    mounted: strArray(raw.mounted),
    pending: strArray(raw.pending),
    failed,
    conflicts: strArray(raw.conflicts),
    negativeAssertions: {
      managedCount,
      mountedServers,
      isEngineChild: negRaw?.isEngineChild === true,
    },
    negativeAssertionsValid,
  };
}
