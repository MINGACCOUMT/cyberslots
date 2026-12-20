/**
 * opencodeMcpNaming — OpenCode v2.6.5 MCP 工具命名与会话权限规则单一真源。
 *
 * 命名算法直接对齐 `@opencode/cli@2.6.5` 实测实现（`nC` / `z9` / `fo` / `eo`）：
 *   · `sanitize(s)` = `s.replace(/[^a-zA-Z0-9_-]/g, '_')`（保留连字符 `-`）
 *   · `namespace(server)` = `sanitize(server).replaceAll('.', '_')`
 *   · `action(server, tool)` = `${namespace(server)}_${sanitize(tool)}`
 *   · `wildcard(server)` = `${namespace(server)}_*`
 *
 * 权限规则契约（P0-3 / P0-4）：
 *   1. 只读 sidechat 绝不改写 `buildOpencodeReadOnlyRules`（其 `deny *` 打底已隐藏全部 MCP 工具，
 *      且保持逐字节只读 attestation 指纹完整）；
 *   2. 非只读会话：
 *      · 内置 server 若命中同名用户冲突（`conflictedBuiltinServers`），绝不生成 `allow`（防用户
 *        server 借内置名绕过审批）；
 *      · 允许的内置 server 生成 `allow`（交 CyberSlots ApprovalGate 单点审批，防双审）；
 *      · 禁用的内置 server 生成 `deny`（OpenCode `Tool.snapshot` 与 `core/mcp-guidance` 自动隐藏）；
 *      · 允许的外部 MCP **不加 `allow`**（复用 OpenCode 原生权限审批），仅把 `disabledTools` 投影为逐工具 `deny`；
 *      · 未授权/已停用的外部 MCP 生成整服 `deny`（即时隐藏并拒新调用）。
 */

import type { McpServerEntry } from '@shared/types';
import type { OpencodePermissionRule } from './subagentConfig';

/** 对齐 OpenCode `nC`：仅把 `[a-zA-Z0-9_-]` 之外的字符归一为 `_`。 */
export function opencodeMcpSanitize(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** 对齐 OpenCode `fo` + `z9` 命名空间段。 */
export function opencodeMcpNamespace(serverName: string): string {
  return opencodeMcpSanitize(serverName).replaceAll('.', '_');
}

/** 对齐 OpenCode `eo(server, tool)` 完整动作名（如 `cyberslots-browser_navigate_page`）。 */
export function opencodeMcpToolAction(serverName: string, toolName: string): string {
  return `${opencodeMcpNamespace(serverName)}_${opencodeMcpSanitize(toolName)}`;
}

/** OpenCode 针对整台 MCP server 的 wildcard 权限动作（如 `cyberslots-browser_*`）。 */
export function opencodeMcpServerWildcard(serverName: string): string {
  return `${opencodeMcpNamespace(serverName)}_*`;
}

export interface OpencodeMcpPermissionRulesInput {
  /** 只读会话不追加任何规则（`buildOpencodeReadOnlyRules` 的 `deny *` 已完全屏蔽全部 MCP）。 */
  readonly readOnly: boolean;
  /** 本宿主已注入或托管的全部内置 MCP server 名。 */
  readonly allManagedBuiltinServers: readonly string[];
  /** 当前会话被允许使用的内置 MCP server 名。 */
  readonly allowedBuiltinServers: ReadonlySet<string>;
  /** 与父环境/用户配置重名冲突的内置 server 名：严禁生成 `allow`（P0-3）。 */
  readonly conflictedBuiltinServers?: ReadonlySet<string>;
  /** 本宿主 `mcp.servers` 中投影的全部外部用户 server 名（用于停用/只读时即时 deny）。 */
  readonly allManagedExternalServerNames: readonly string[];
  /** 当前会话被允许使用的外部 MCP 条目（含 `disabledTools`）。 */
  readonly allowedExternalEntries: readonly McpServerEntry[];
}

export function buildOpencodeMcpPermissionRules(
  input: OpencodeMcpPermissionRulesInput,
): OpencodePermissionRule[] {
  if (input.readOnly) return [];
  const rules: OpencodePermissionRule[] = [];
  const conflicted = input.conflictedBuiltinServers ?? new Set<string>();

  for (const serverName of [...new Set(input.allManagedBuiltinServers)].sort()) {
    if (conflicted.has(serverName)) continue;
    const action = opencodeMcpServerWildcard(serverName);
    if (input.allowedBuiltinServers.has(serverName)) {
      rules.push({ action, resource: '*', effect: 'allow' });
    } else {
      rules.push({ action, resource: '*', effect: 'deny' });
    }
  }

  const allowedExtByName = new Map<string, McpServerEntry>();
  for (const entry of input.allowedExternalEntries) {
    if (!entry.builtin) allowedExtByName.set(entry.name, entry);
  }
  const allExternalNames = new Set<string>([
    ...input.allManagedExternalServerNames,
    ...allowedExtByName.keys(),
  ]);

  for (const serverName of [...allExternalNames].sort()) {
    const entry = allowedExtByName.get(serverName);
    if (!entry) {
      rules.push({ action: opencodeMcpServerWildcard(serverName), resource: '*', effect: 'deny' });
      continue;
    }
    // 允许的外部 MCP 不加 allow（复用 OpenCode 原生权限卡），仅投影 disabledTools 为逐工具 deny。
    for (const tool of [...new Set(entry.disabledTools ?? [])].sort()) {
      if (!tool.trim()) continue;
      rules.push({
        action: opencodeMcpToolAction(serverName, tool.trim()),
        resource: '*',
        effect: 'deny',
      });
    }
  }

  return rules;
}

/**
 * 收集本轮需要替换的 CyberSlots 托管权限动作集合，供 `mergeManagedOpencodePermissions`
 * 仅移除受管旧规则、保留他端/插件额外写入的非托管会话规则（P0-4）。
 */
export function managedOpencodeMcpActionMatcher(
  allManagedServerNames: readonly string[],
): (action: string) => boolean {
  const prefixes = [...new Set(allManagedServerNames)].map((s) => `${opencodeMcpNamespace(s)}_`);
  return (action: string): boolean => prefixes.some((prefix) => action.startsWith(prefix));
}

/**
 * 合并非只读会话的权威 permissions 数组：
 *   保留现有规则中非 CyberSlots 托管的第三方条目（如用户插件规则），用最新 `baseRules` +
 *   `mcpRules` 替换受管段，确保 `PATCH /api/session/:id` 幂等且不破坏第三方规则。
 */
export function mergeManagedOpencodePermissions(
  existing: unknown,
  baseRules: readonly OpencodePermissionRule[],
  mcpRules: readonly OpencodePermissionRule[],
  allManagedServerNames: readonly string[],
): OpencodePermissionRule[] {
  const isManagedMcp = managedOpencodeMcpActionMatcher(allManagedServerNames);
  const preserved: OpencodePermissionRule[] = [];
  if (Array.isArray(existing)) {
    for (const item of existing) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.action !== 'string' || typeof rec.resource !== 'string' || typeof rec.effect !== 'string') {
        continue;
      }
      if (rec.effect !== 'allow' && rec.effect !== 'deny' && rec.effect !== 'ask') continue;
      if (rec.action === 'external_directory') continue;
      if (isManagedMcp(rec.action)) continue;
      preserved.push({ action: rec.action, resource: rec.resource, effect: rec.effect });
    }
  }
  return [...preserved, ...baseRules, ...mcpRules];
}
