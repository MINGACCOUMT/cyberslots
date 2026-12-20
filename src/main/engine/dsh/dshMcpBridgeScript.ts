/**
 * dshMcpBridgeScript — 写入 CyberSlots `userData/dsh/` 的薄 Cordis 插件脚本与 overlay YAML。
 *
 * 设计红线（严禁修改上游 DSH 源码或用户 `~/.dsh` 全局配置）：
 *   1. 通过 `dsh web --patch cs-mcp.patch.yml` 插入 `./cs-mcp-bridge.mjs`（`dsh-app-boot` 按 patch
 *      所在目录解析相对路径并转 `pathToFileURL`，Windows / Linux / macOS 与 npm / 源码树全兼容）；
 *   2. 插件通过 `ctx.loader.import(...)` 动态加载 `@deepseek-ai/dsh-typert-protocol` 与
 *      `@deepseek-ai/dsh-mcp-client`，不依赖用户数据目录下的 `node_modules`；
 *   3. 暴露 `csMcp/health(hostGen)` 与 `csMcp/syncSession(hostGen, adapterEpoch, revision, sessionId, servers)`
 *      两个 Typert Remote 端点（参数名严格为纯标识符以匹配 `dsh-api-gateway` 源码解析器）；
 *   4. 所有会话级 MCP 客户端均经 `agent.ctx.plugin(McpClient, config)` 挂载在 agent 作用域之下
 *      （复用官方 `dsh-acp/src/mcp.ts` 路径，零侵入根 `dsh-mcp-manager`，自动随 `agent/disposed` 释放）；
 *   5. 内部子代理（`origin === 'subagent' || delegationDepth > 0`）严格零挂载；
 *      全局已有同名 `mcp__<server>__` 工具或配置时拒挂并回报 `conflicts`（绝不覆盖用户全局 MCP）；
 *   6. `tools/pre-execute` 瀑布仅拦截本桥接所挂服务器前缀：
 *      · `disabledToolNames` 恒 `deny`；
 *      · `read-only` 沙箱恒 `deny`；
 *      · 内置 CyberSlots MCP 恒 `allow`（单点审批归 CyberSlots ApprovalGate）；
 *      · 外部受管 MCP 仅在 `danger-full-access` 且审批策略为 `never` 下 `allow`（避免 `auto` 预设误放行），其余返回 `ask` 走 DSH 原生审批；
 *      · 非受管工具（DSH 原生工具与用户全局 MCP）一律 `return next()`。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DSH_MCP_BRIDGE_VERSION } from './dshMcpConfig';

export const DSH_MCP_BRIDGE_FILENAME = 'cs-mcp-bridge.mjs';
export const DSH_MCP_PATCH_FILENAME = 'cs-mcp.patch.yml';

export const DSH_MCP_PATCH_YAML = `- insert:
    - id: cs-mcp
      name: ./${DSH_MCP_BRIDGE_FILENAME}
`;

export const DSH_MCP_BRIDGE_SCRIPT = `// Managed by CyberSlots — do not edit manually.
export const name = 'cs-mcp';
export const inject = ['agents', 'tools', 'loader'];

const BRIDGE_VERSION = ${DSH_MCP_BRIDGE_VERSION};
const MAX_PARALLEL_MOUNTS = 4;
const MAX_INACTIVE_SESSION_ENTRIES = 512;
const MAX_EVICTED_EPOCHS = 4096;
const MCP_PREFIX_RE = /^mcp__([A-Za-z0-9_-]+?)__/;
const VALID_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

function isStringArray(v) {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function isPlainStringMap(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const [k, item] of Object.entries(v)) {
    if (!k || /[\\r\\n]/.test(k) || typeof item !== 'string') return false;
  }
  return true;
}

function isValidServerSpec(spec) {
  if (!spec || typeof spec !== 'object') return false;
  if (typeof spec.serverName !== 'string' || !VALID_SERVER_NAME_RE.test(spec.serverName)) return false;
  if (typeof spec.specKey !== 'string' || !spec.specKey) return false;
  if (spec.kind !== 'builtin' && spec.kind !== 'external') return false;
  if (spec.approvalMode !== 'allow' && spec.approvalMode !== 'ask') return false;
  if (spec.disabledToolNames !== undefined && !isStringArray(spec.disabledToolNames)) return false;
  if (spec.failOnStartupError !== undefined && typeof spec.failOnStartupError !== 'boolean') return false;
  if (spec.startupTimeoutMs !== undefined && (typeof spec.startupTimeoutMs !== 'number' || !Number.isFinite(spec.startupTimeoutMs) || spec.startupTimeoutMs <= 0)) return false;
  if (spec.toolCallTimeoutMs !== undefined && (typeof spec.toolCallTimeoutMs !== 'number' || !Number.isFinite(spec.toolCallTimeoutMs) || spec.toolCallTimeoutMs <= 0)) return false;
  if (spec.transport === 'stdio') {
    if (typeof spec.command !== 'string' || !spec.command.trim()) return false;
    if (spec.args !== undefined && !isStringArray(spec.args)) return false;
    if (spec.env !== undefined && !isPlainStringMap(spec.env)) return false;
    if (spec.cwd !== undefined && typeof spec.cwd !== 'string') return false;
    return true;
  }
  if (spec.transport === 'streamable-http') {
    if (typeof spec.url !== 'string' || !/^https?:\\/\\//i.test(spec.url) || spec.url !== spec.url.trim()) return false;
    try {
      const parsed = new URL(spec.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    } catch {
      return false;
    }
    if (spec.headers !== undefined && !isPlainStringMap(spec.headers)) return false;
    return true;
  }
  return false;
}

function matchManagedServer(toolName, mountedMap) {
  let matchedName = '';
  let matchedEntry = null;
  let matchedLen = -1;
  for (const [serverName, entry] of mountedMap.entries()) {
    const prefix = 'mcp__' + serverName + '__';
    if (toolName.startsWith(prefix) && prefix.length > matchedLen) {
      matchedName = serverName;
      matchedEntry = entry;
      matchedLen = prefix.length;
    }
  }
  return matchedEntry ? { serverName: matchedName, entry: matchedEntry } : null;
}

function collectAllBridgeMountedNames(sessionsMap) {
  const names = new Set();
  for (const st of sessionsMap.values()) {
    for (const serverName of st.mounted.keys()) names.add(serverName);
  }
  return names;
}

function errMessage(err) {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function isEngineSubagent(agent) {
  const header = agent && agent.session ? agent.session.header : undefined;
  if (!header || typeof header !== 'object') return false;
  if (header.origin === 'subagent') return true;
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0;
}

function collectGlobalMcpServerNames(ctx, excludeToolServerNames, candidateServerNames) {
  const occupied = new Set();
  const mgrOccupied = new Set();
  try {
    const mgr = typeof ctx.get === 'function' ? ctx.get('mcpManager') : undefined;
    let readFromList = false;
    if (mgr && typeof mgr.list === 'function') {
      try {
        const listed = mgr.list();
        if (Array.isArray(listed)) {
          readFromList = true;
          for (const entry of listed) {
            if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !entry.name) continue;
            if (entry.status && entry.status.state === 'disabled') continue;
            mgrOccupied.add(entry.name);
          }
        }
      } catch {
        // Fall through to mgr.config.servers.get() when list() fails.
      }
    }
    if (!readFromList) {
      const rawServers = mgr && mgr.config && mgr.config.servers && typeof mgr.config.servers.get === 'function'
        ? mgr.config.servers.get()
        : undefined;
      if (Array.isArray(rawServers)) {
        for (const entry of rawServers) {
          if (entry && typeof entry === 'object' && entry.enabled !== false && typeof entry.serverName === 'string' && entry.serverName) {
            mgrOccupied.add(entry.serverName);
          }
        }
      } else if (rawServers && typeof rawServers === 'object') {
        for (const [key, entry] of Object.entries(rawServers)) {
          if (!entry || typeof entry !== 'object' || entry.enabled === false) continue;
          const sName = typeof entry.serverName === 'string' && entry.serverName ? entry.serverName : key;
          if (sName) mgrOccupied.add(sName);
        }
      }
    }
  } catch {
    // Optional mcpManager service absent or unreadable.
  }
  try {
    const tools = ctx.tools && typeof ctx.tools.getAll === 'function' ? ctx.tools.getAll() : [];
    if (Array.isArray(tools)) {
      for (const tool of tools) {
        const toolName = tool && typeof tool.name === 'string' ? tool.name : '';
        if (!toolName.startsWith('mcp__')) continue;
        let bestCand = '';
        let bestLen = -1;
        if (Array.isArray(candidateServerNames)) {
          for (const cand of candidateServerNames) {
            const p = 'mcp__' + cand + '__';
            if (toolName.startsWith(p) && p.length > bestLen) {
              bestCand = cand;
              bestLen = p.length;
            }
          }
        }
        if (excludeToolServerNames) {
          for (const owned of excludeToolServerNames) {
            const p = 'mcp__' + owned + '__';
            if (toolName.startsWith(p) && p.length > bestLen) {
              bestCand = owned;
              bestLen = p.length;
            }
          }
        }
        if (bestCand) {
          if (!excludeToolServerNames || !excludeToolServerNames.has(bestCand) || mgrOccupied.has(bestCand)) {
            occupied.add(bestCand);
          }
          continue;
        }
        const m = MCP_PREFIX_RE.exec(toolName);
        if (m && m[1]) {
          if (excludeToolServerNames && excludeToolServerNames.has(m[1]) && !mgrOccupied.has(m[1])) continue;
          occupied.add(m[1]);
        }
      }
    }
  } catch {
    // No unscoped root tool registry in this profile; fall through to manager inspection.
  }
  for (const name of mgrOccupied) occupied.add(name);
  return occupied;
}

async function runBounded(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const runners = [];
  for (let i = 0; i < count; i++) {
    runners.push((async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx], idx);
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

function toMcpClientConfig(McpClient, spec) {
  if (!spec || typeof spec !== 'object' || typeof spec.serverName !== 'string' || !spec.serverName) {
    throw new Error('invalid MCP server spec');
  }
  const base = {
    serverName: spec.serverName,
    expandTemplates: false,
    failOnStartupError: spec.failOnStartupError === true,
    startupTimeoutMs: typeof spec.startupTimeoutMs === 'number' && spec.startupTimeoutMs > 0 ? spec.startupTimeoutMs : 12000,
    toolCallTimeoutMs: typeof spec.toolCallTimeoutMs === 'number' && spec.toolCallTimeoutMs > 0 ? spec.toolCallTimeoutMs : 60000,
  };
  const raw = spec.transport === 'stdio'
    ? {
        ...base,
        transport: 'stdio',
        command: String(spec.command || ''),
        args: Array.isArray(spec.args) ? spec.args.map(String) : [],
        env: spec.env && typeof spec.env === 'object' ? { ...spec.env } : {},
        cwd: typeof spec.cwd === 'string' ? spec.cwd : '',
      }
    : spec.transport === 'streamable-http'
      ? {
          ...base,
          transport: 'streamable-http',
          url: String(spec.url || ''),
          headers: spec.headers && typeof spec.headers === 'object' ? { ...spec.headers } : {},
        }
      : null;
  if (!raw) throw new Error('unsupported MCP transport: ' + String(spec.transport));
  return typeof McpClient.Config === 'function' ? McpClient.Config(raw) : raw;
}

export async function apply(ctx) {
  const [typertMod, McpClient] = await Promise.all([
    ctx.loader.import('@deepseek-ai/dsh-typert-protocol'),
    ctx.loader.import('@deepseek-ai/dsh-mcp-client'),
  ]);
  const { TypertRemoteService, Remote } = typertMod;
  const parsedEnvGen = Number.parseInt(process.env.CS_DSH_MCP_HOST_GEN || '', 10);
  const expectedHostGen = Number.isInteger(parsedEnvGen) && parsedEnvGen >= 0 ? parsedEnvGen : -1;

  /** @type {Map<string, {
   *   latestEpoch: number,
   *   desired: { adapterEpoch: number, revision: string, servers: any[] } | null,
   *   mounted: Map<string, { specKey: string, kind: string, approvalMode: string, failOnStartupError: boolean, disabledToolNames: Set<string>, fiber: any }>,
   *   agentRef: any,
   *   inFlight: number,
   *   queue: Promise<any>,
   * }>} */
  const sessions = new Map();
  /** Bounded high-water mark of latestEpoch for LRU-evicted inactive sessions (prevents stale-epoch replay). */
  const evictedEpochs = new Map();

  function recordEvictedEpoch(sid, epoch) {
    if (epoch < 0) return;
    const prev = evictedEpochs.get(sid);
    if (prev !== undefined) {
      const keep = Math.max(prev, epoch);
      evictedEpochs.delete(sid);
      evictedEpochs.set(sid, keep);
      return;
    }
    if (evictedEpochs.size >= MAX_EVICTED_EPOCHS) {
      const oldestKey = evictedEpochs.keys().next().value;
      if (oldestKey !== undefined) evictedEpochs.delete(oldestKey);
    }
    evictedEpochs.set(sid, epoch);
  }

  function pruneInactiveSessions(targetMax = MAX_INACTIVE_SESSION_ENTRIES) {
    if (sessions.size <= targetMax) return;
    for (const [sid, st] of sessions.entries()) {
      if (sessions.size <= targetMax) break;
      if (
        !st.agentRef &&
        st.inFlight === 0 &&
        st.mounted.size === 0 &&
        (!st.desired || !Array.isArray(st.desired.servers) || st.desired.servers.length === 0)
      ) {
        recordEvictedEpoch(sid, st.latestEpoch);
        sessions.delete(sid);
      }
    }
    if (sessions.size <= targetMax) return;
    for (const [sid, st] of sessions.entries()) {
      if (sessions.size <= targetMax) break;
      if (!st.agentRef && st.inFlight === 0 && st.mounted.size === 0) {
        recordEvictedEpoch(sid, st.latestEpoch);
        sessions.delete(sid);
      }
    }
  }

  function getOrCreateState(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      pruneInactiveSessions(MAX_INACTIVE_SESSION_ENTRIES - 1);
      const rememberedEpoch = evictedEpochs.get(sessionId);
      if (rememberedEpoch !== undefined) evictedEpochs.delete(sessionId);
      state = {
        latestEpoch: rememberedEpoch !== undefined ? rememberedEpoch : -1,
        desired: null,
        mounted: new Map(),
        agentRef: null,
        inFlight: 0,
        queue: Promise.resolve(),
      };
      sessions.set(sessionId, state);
    } else {
      // Refresh LRU insertion order.
      sessions.delete(sessionId);
      sessions.set(sessionId, state);
    }
    return state;
  }

  function enqueue(state, fn) {
    state.inFlight++;
    const wrapped = async () => {
      try {
        return await fn();
      } finally {
        state.inFlight--;
      }
    };
    const next = state.queue.then(wrapped, wrapped);
    state.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  // Single root tools/pre-execute waterfall (matches dsh-tool-jobs & dsh-experimental-auto-review).
  // Intercepts ONLY servers mounted by this bridge on the exact Agent instance; DSH native tools and
  // user global MCP servers always pass through via next().
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec && exec.agent ? exec.agent : undefined;
    const toolName = exec && typeof exec.name === 'string' ? exec.name : '';
    if (!agent || typeof agent.id !== 'string' || !toolName) return next();
    const state = sessions.get(agent.id);
    if (!state || state.agentRef !== agent || state.mounted.size === 0) return next();
    const hit = matchManagedServer(toolName, state.mounted);
    if (!hit) return next();
    const matched = hit.entry;
    if (matched.disabledToolNames.has(toolName)) {
      return { kind: 'deny', reason: 'Tool "' + toolName + '" is disabled by CyberSlots MCP settings.' };
    }
    let sandboxMode;
    let sandboxError = false;
    try {
      const sp = typeof ctx.get === 'function' ? ctx.get('sandboxPolicy') : undefined;
      sandboxMode = sp && typeof sp.resolve === 'function' ? sp.resolve({ session: agent.session })?.mode : undefined;
    } catch {
      sandboxMode = undefined;
      sandboxError = true;
    }
    if (sandboxError) {
      return { kind: 'deny', reason: 'Sandbox policy lookup failed; MCP tool denied.' };
    }
    if (sandboxMode === 'read-only') {
      return { kind: 'deny', reason: 'MCP tools are disabled in read-only mode.' };
    }
    if (matched.kind === 'builtin') {
      return { kind: 'allow' };
    }
    let approvalPolicy;
    let approvalError = false;
    try {
      const approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined;
      approvalPolicy = approval && typeof approval.effectivePolicy === 'function'
        ? approval.effectivePolicy(agent.session)
        : undefined;
    } catch {
      approvalPolicy = undefined;
      approvalError = true;
    }
    if (approvalError) {
      return { kind: 'ask', reason: 'Approval policy lookup failed; external MCP tool "' + toolName + '" requires approval.' };
    }
    if (sandboxMode === 'danger-full-access' && approvalPolicy === 'never') {
      return { kind: 'allow' };
    }
    return { kind: 'ask', reason: 'External MCP tool "' + toolName + '" requires approval.' };
  });

  async function unmountAll(state) {
    const entries = [...state.mounted.entries()];
    state.mounted.clear();
    for (const [, entry] of entries) {
      if (entry && entry.fiber && typeof entry.fiber.dispose === 'function') {
        try {
          await entry.fiber.dispose();
        } catch {
          // best effort
        }
      }
    }
  }

  async function reconcileAgent(agent, state) {
    if (isEngineSubagent(agent)) {
      if (state.agentRef) {
        await unmountAll(state);
        state.agentRef = null;
      }
      return {
        ok: true,
        deferred: false,
        revision: state.desired ? state.desired.revision : '',
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: true },
      };
    }

    const ownedBeforeReconcile = collectAllBridgeMountedNames(sessions);
    if (state.agentRef && state.agentRef !== agent) {
      // Previous Agent instance was replaced; dispose stale fibers before mounting on new Agent.
      await unmountAll(state);
      state.agentRef = null;
    }
    if (ctx.agents.get(agent.id) !== agent) {
      state.agentRef = null;
      return {
        ok: true,
        deferred: false,
        revision: state.desired ? state.desired.revision : '',
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      };
    }
    state.agentRef = agent;

    const desiredServers = state.desired && Array.isArray(state.desired.servers) ? state.desired.servers : [];
    const desiredByName = new Map();
    for (const spec of desiredServers) {
      if (spec && typeof spec.serverName === 'string' && spec.serverName) {
        desiredByName.set(spec.serverName, spec);
      }
    }

    // Phase 1: unmount removed or specKey-changed servers first so serverName reservations release cleanly.
    const toUnmount = [];
    for (const [serverName, current] of state.mounted.entries()) {
      const target = desiredByName.get(serverName);
      if (!target || target.specKey !== current.specKey) {
        toUnmount.push([serverName, current]);
      }
    }
    for (const [serverName, current] of toUnmount) {
      state.mounted.delete(serverName);
      if (current && current.fiber && typeof current.fiber.dispose === 'function') {
        try {
          await current.fiber.dispose();
        } catch {
          // best effort
        }
      }
    }

    // Phase 2: update unchanged servers in place (disabledTools / approvalMode) and collect new mounts.
    const toMount = [];
    for (const [serverName, spec] of desiredByName.entries()) {
      const existing = state.mounted.get(serverName);
      if (existing && existing.specKey === spec.specKey) {
        existing.disabledToolNames = new Set(Array.isArray(spec.disabledToolNames) ? spec.disabledToolNames : []);
        existing.approvalMode = spec.approvalMode === 'allow' ? 'allow' : 'ask';
      } else {
        toMount.push(spec);
      }
    }

    // Phase 3: detect global MCP conflicts and mount remaining servers with bounded concurrency.
    if (ctx.agents.get(agent.id) !== agent) {
      if (state.agentRef === agent) {
        await unmountAll(state);
        state.agentRef = null;
      }
      return {
        ok: true,
        deferred: false,
        revision: state.desired ? state.desired.revision : '',
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      };
    }
    const globalOccupied = toMount.length > 0
      ? collectGlobalMcpServerNames(ctx, ownedBeforeReconcile, toMount.map((s) => s.serverName))
      : new Set();
    const conflicts = [];
    const mountable = [];
    for (const spec of toMount) {
      if (globalOccupied.has(spec.serverName)) {
        conflicts.push(spec.serverName);
      } else {
        mountable.push(spec);
      }
    }

    const failed = [];
    if (mountable.length > 0) {
      await runBounded(mountable, MAX_PARALLEL_MOUNTS, async (spec) => {
        if (ctx.agents.get(agent.id) !== agent) return;
        let fiber = null;
        try {
          const config = toMcpClientConfig(McpClient, spec);
          fiber = agent.ctx.plugin(McpClient, config);
          if (fiber && typeof fiber.await === 'function') {
            await fiber.await();
          } else {
            await fiber;
          }
          if (ctx.agents.get(agent.id) !== agent) {
            if (fiber && typeof fiber.dispose === 'function') {
              await fiber.dispose().catch(() => {});
            }
            return;
          }
          state.mounted.set(spec.serverName, {
            specKey: String(spec.specKey || ''),
            kind: spec.kind === 'builtin' ? 'builtin' : 'external',
            approvalMode: spec.approvalMode === 'allow' ? 'allow' : 'ask',
            failOnStartupError: spec.failOnStartupError === true,
            disabledToolNames: new Set(Array.isArray(spec.disabledToolNames) ? spec.disabledToolNames : []),
            fiber,
          });
        } catch (err) {
          if (fiber && typeof fiber.dispose === 'function') {
            try {
              await fiber.dispose();
            } catch {
              // best effort
            }
          }
          failed.push({ serverName: spec.serverName, error: errMessage(err) });
        }
      });
    }

    if (ctx.agents.get(agent.id) !== agent) {
      if (state.agentRef === agent) {
        await unmountAll(state);
        state.agentRef = null;
      }
      return {
        ok: true,
        deferred: false,
        revision: state.desired ? state.desired.revision : '',
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      };
    }

    let agentTools = null;
    try {
      if (agent.ctx && agent.ctx.tools && typeof agent.ctx.tools.getAll === 'function') {
        const list = agent.ctx.tools.getAll(agent);
        if (Array.isArray(list)) agentTools = list;
      }
    } catch {
      agentTools = null;
    }
    const allManagedNames = [...state.mounted.keys()].sort();
    const mountedNames = [];
    const pendingNames = [];
    for (const serverName of allManagedNames) {
      const entry = state.mounted.get(serverName);
      if (entry && !entry.failOnStartupError && agentTools !== null) {
        const hasTool = agentTools.some((t) => {
          if (!t || typeof t.name !== 'string') return false;
          const hit = matchManagedServer(t.name, state.mounted);
          return hit !== null && hit.serverName === serverName;
        });
        if (!hasTool) {
          pendingNames.push(serverName);
          continue;
        }
      }
      mountedNames.push(serverName);
    }
    return {
      ok: true,
      deferred: false,
      revision: state.desired ? state.desired.revision : '',
      mounted: mountedNames,
      pending: pendingNames,
      failed,
      conflicts,
      negativeAssertions: {
        managedCount: allManagedNames.length,
        mountedServers: allManagedNames,
        isEngineChild: false,
      },
    };
  }

  ctx.on('agent/created', async (payload) => {
    const agent = payload && payload.agent ? payload.agent : undefined;
    if (!agent || typeof agent.id !== 'string' || !agent.id) return;
    if (isEngineSubagent(agent)) return;
    const state = sessions.get(agent.id);
    if (!state || !state.desired) return;
    try {
      await enqueue(state, async () => {
        if (sessions.get(agent.id) !== state) return;
        if (ctx.agents.get(agent.id) !== agent) return;
        await reconcileAgent(agent, state);
      });
    } catch (err) {
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn('cs-mcp: agent/created reconcile failed for ' + agent.id + ': ' + errMessage(err));
      }
    }
  });

  ctx.on('agent/disposed', (payload) => {
    const agent = payload && payload.agent ? payload.agent : undefined;
    if (!agent || typeof agent.id !== 'string' || !agent.id) return;
    const state = sessions.get(agent.id);
    if (!state) return;
    if (state.agentRef === agent) {
      // Child MCP fibers under agent.ctx are disposed by Cordis alongside the Agent scope.
      // Retain desired specs in case DSH lazily restores the same session within the same hostGen,
      // while enforcing LRU eviction in pruneInactiveSessions().
      state.mounted.clear();
      state.agentRef = null;
      pruneInactiveSessions();
    }
  });

  const remoteInitializers = [];
  class CsMcpService extends TypertRemoteService {
    constructor(c) {
      super(c, 'csMcp');
      for (const init of remoteInitializers) init.call(this);
    }

    async health(hostGen) {
      const matched = Number.isInteger(hostGen) && hostGen >= 0 && hostGen === expectedHostGen;
      return {
        ok: matched,
        bridgeVersion: BRIDGE_VERSION,
        hostGen: expectedHostGen,
        matched,
      };
    }

    async syncSession(hostGen, adapterEpoch, revision, sessionId, servers) {
      if (!Number.isInteger(hostGen) || hostGen < 0 || hostGen !== expectedHostGen) {
        return {
          ok: false,
          error: 'host-gen-mismatch',
          deferred: false,
          revision: String(revision || ''),
          mounted: [],
          pending: [],
          failed: [],
          conflicts: [],
          negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
        };
      }
      if (
        typeof sessionId !== 'string' ||
        !sessionId ||
        !Number.isInteger(adapterEpoch) ||
        adapterEpoch < 0 ||
        !Array.isArray(servers) ||
        !servers.every(isValidServerSpec)
      ) {
        return {
          ok: false,
          error: 'invalid-args',
          deferred: false,
          revision: String(revision || ''),
          mounted: [],
          pending: [],
          failed: [],
          conflicts: [],
          negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
        };
      }
      const existing = sessions.get(sessionId);
      const knownHighWater = existing ? existing.latestEpoch : (evictedEpochs.get(sessionId) ?? -1);
      if (adapterEpoch < knownHighWater) {
        return {
          ok: false,
          error: 'stale-adapter-epoch',
          deferred: false,
          revision: String(revision || ''),
          mounted: existing ? [...existing.mounted.keys()].sort() : [],
          pending: [],
          failed: [],
          conflicts: [],
          negativeAssertions: {
            managedCount: existing ? existing.mounted.size : 0,
            mountedServers: existing ? [...existing.mounted.keys()].sort() : [],
            isEngineChild: false,
          },
        };
      }
      const state = getOrCreateState(sessionId);
      return enqueue(state, async () => {
        if (sessions.get(sessionId) !== state) {
          return {
            ok: false,
            error: 'stale-session-state',
            deferred: false,
            revision: String(revision || ''),
            mounted: [],
            pending: [],
            failed: [],
            conflicts: [],
            negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
          };
        }
        if (adapterEpoch < state.latestEpoch) {
          return {
            ok: false,
            error: 'stale-adapter-epoch',
            deferred: false,
            revision: String(revision || ''),
            mounted: [...state.mounted.keys()].sort(),
            pending: [],
            failed: [],
            conflicts: [],
            negativeAssertions: {
              managedCount: state.mounted.size,
              mountedServers: [...state.mounted.keys()].sort(),
              isEngineChild: false,
            },
          };
        }
        state.latestEpoch = adapterEpoch;
        state.desired = {
          adapterEpoch,
          revision: String(revision || ''),
          servers,
        };
        const agent = ctx.agents.get(sessionId);
        if (!agent) {
          const pending = servers
            .map((s) => (s && typeof s.serverName === 'string' ? s.serverName : ''))
            .filter(Boolean);
          if (state.mounted.size > 0 || state.agentRef) {
            await unmountAll(state);
            state.agentRef = null;
          }
          if (pending.length === 0) {
            pruneInactiveSessions();
          }
          return {
            ok: true,
            deferred: pending.length > 0,
            revision: state.desired.revision,
            mounted: [],
            pending,
            failed: [],
            conflicts: [],
            negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
          };
        }
        return reconcileAgent(agent, state);
      });
    }
  }

  for (const methodName of ['health', 'syncSession']) {
    Remote(CsMcpService.prototype[methodName], {
      kind: 'method',
      name: methodName,
      static: false,
      private: false,
      addInitializer(fn) {
        remoteInitializers.push(fn);
      },
    });
  }

  new CsMcpService(ctx);
}
`;

/** 将桥接插件脚本与 overlay YAML 写入指定目录（如 `userData/dsh/`）；返回 patch 文件路径。 */
export async function writeDshMcpBridgeFiles(dir: string): Promise<{ scriptPath: string; patchPath: string }> {
  await mkdir(dir, { recursive: true });
  const scriptPath = join(dir, DSH_MCP_BRIDGE_FILENAME);
  const patchPath = join(dir, DSH_MCP_PATCH_FILENAME);
  await Promise.all([
    writeFile(scriptPath, DSH_MCP_BRIDGE_SCRIPT, 'utf8'),
    writeFile(patchPath, DSH_MCP_PATCH_YAML, 'utf8'),
  ]);
  return { scriptPath, patchPath };
}
