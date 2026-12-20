/**
 * sessionMcpAccess — 无副作用的会话级 MCP 实时策略派生函数。
 *
 * 为什么单独存在（P0-4 / 契约 202）：
 *   · 既有 `resolveAdapterMcpAccess()` + `collectBuiltinMcp()` 会为每个 provider 立刻
 *     物化 ACP/Codex/OMP 规格，仅适合会话启动期调用；
 *   · 共享宿主引擎（OpenCode / DSH）在运行期配置变更与热对账时需要反复求值会话当前
 *     允许的内置与外部 MCP 集合，因此提炼本纯函数：策略仍 100% 派生自 `sessionPolicyFor`
 *     与各 `BuiltinMcpProvider.isEnabled`，绝不维护第二份策略真源。
 */

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import type { AppSettings, McpEngineId, McpServerEntry, SessionMeta } from '@shared/types';
import type { BuiltinMcpProvider } from '../builtinMcp';

/** 显式五态会话角色：引擎内部子代理与派生/只读会话严格分流。 */
export type SessionMcpRole = 'root' | 'sidechat' | 'xagent' | 'raceRole' | 'engine-child';

export interface SessionMcpAccessSnapshot {
  readonly role: SessionMcpRole;
  readonly readOnly: boolean;
  readonly allowedBuiltinIds: ReadonlySet<string>;
  readonly allowedBuiltinServers: ReadonlySet<string>;
  readonly externalEntries: readonly McpServerEntry[];
  readonly language?: string;
  readonly revision: string;
}

const SERVER_NAME_BY_PROVIDER_ID: Readonly<Record<string, string>> = BUILTIN_MCP_SERVER_NAMES;

/** 根据会话元数据派生角色（`engine-child` 由宿主事件显式登记，不经 meta 推断）。 */
export function sessionMcpRoleOf(
  meta: Pick<SessionMeta, 'sidechat' | 'raceId' | 'derivedKind'>,
): Exclude<SessionMcpRole, 'engine-child'> {
  if (meta.sidechat) return 'sidechat';
  if (meta.derivedKind === 'xagent') return 'xagent';
  if (meta.raceId || meta.derivedKind === 'raceRole') return 'raceRole';
  return 'root';
}

export function serverNameOfBuiltinProvider(provider: BuiltinMcpProvider): string | undefined {
  return provider.gatewayMcpServer?.().serverName ?? SERVER_NAME_BY_PROVIDER_ID[provider.id];
}

/**
 * 纯函数实时策略派生（零写盘 / 零子进程 / 零 token 分配）：
 *   1. `readOnly` 与 `allowBuiltinMcp` / `allowExternalMcp` 唯一真源为 `sessionPolicyFor(meta)`；
 *   2. 内置 provider 逐项执行 `provider.isEnabled(ctx)`；
 *   3. 外部条目仅在 `allowExternalMcp && settings.mcpManager` 且 `entry.engines[engine] === true` 时放行。
 */
export function resolveSessionMcpAccess(
  meta: SessionMeta,
  settings: AppSettings,
  providers: Iterable<BuiltinMcpProvider>,
): SessionMcpAccessSnapshot {
  const role = sessionMcpRoleOf(meta);
  const policy = sessionPolicyFor(meta);
  const readOnly = policy.accessMode === 'read-only';

  const allowedBuiltinIds = new Set<string>();
  const allowedBuiltinServers = new Set<string>();
  if (policy.allowBuiltinMcp) {
    const ctx = { sessionId: meta.id, meta, settings, engine: meta.engine };
    for (const provider of providers) {
      if (!provider.isEnabled(ctx)) continue;
      allowedBuiltinIds.add(provider.id);
      const serverName = serverNameOfBuiltinProvider(provider);
      if (serverName) allowedBuiltinServers.add(serverName);
    }
  }

  const externalEntries: McpServerEntry[] = [];
  if (policy.allowExternalMcp && settings.mcpManager) {
    const engineFlagKey = meta.engine as McpEngineId;
    for (const entry of settings.mcpServers) {
      if (entry.builtin) continue;
      if (entry.engines?.[engineFlagKey] === true) externalEntries.push(entry);
    }
  }

  const revision = JSON.stringify({
    role,
    readOnly,
    builtin: [...allowedBuiltinServers].sort(),
    external: externalEntries
      .map((e) => ({ name: e.name, disabledTools: [...(e.disabledTools ?? [])].sort() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  });

  return {
    role,
    readOnly,
    allowedBuiltinIds,
    allowedBuiltinServers,
    externalEntries,
    ...(settings.language !== undefined ? { language: settings.language } : {}),
    revision,
  };
}
