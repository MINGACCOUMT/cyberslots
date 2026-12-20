import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DSH_MCP_BRIDGE_FILENAME,
  DSH_MCP_PATCH_FILENAME,
  writeDshMcpBridgeFiles,
} from './dshMcpBridgeScript';

interface MockAgent {
  id: string;
  session: { header?: { origin?: string; delegationDepth?: number } };
  ctx: {
    plugin: (plugin: unknown, config: Record<string, unknown>) => {
      await: () => Promise<void>;
      dispose: () => Promise<void>;
    };
    tools?: {
      getAll: (agent?: unknown) => Array<{ name: string }>;
    };
  };
}

interface MountedRecord {
  serverName: string;
  config: Record<string, unknown>;
  disposed: boolean;
}

const tempDirs: string[] = [];
const prevHostGen = process.env.CS_DSH_MCP_HOST_GEN;

afterEach(() => {
  if (prevHostGen === undefined) delete process.env.CS_DSH_MCP_HOST_GEN;
  else process.env.CS_DSH_MCP_HOST_GEN = prevHostGen;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function bootBridgeHarness(opts?: {
  hostGen?: number;
  globalTools?: Array<{ name: string }>;
  mcpManagerList?: Array<{ name: string; status?: { state: string } }>;
  mcpManagerListThrows?: boolean;
  mcpManagerConfigServers?: Record<string, { enabled?: boolean; serverName?: string }>;
  sandboxModeBySession?: Record<string, string>;
  sandboxThrows?: boolean;
  approvalPolicyBySession?: Record<string, string>;
  approvalThrows?: boolean;
  failingServers?: Set<string>;
  agentToolsBySession?: Record<string, Array<{ name: string }>>;
  onDisposeHook?: (serverName: string) => Promise<void> | void;
  onMountHook?: (serverName: string) => Promise<void> | void;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-bridge-'));
  tempDirs.push(dir);
  const { scriptPath, patchPath } = await writeDshMcpBridgeFiles(dir);
  process.env.CS_DSH_MCP_HOST_GEN = String(opts?.hostGen ?? 3);

  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const agents = new Map<string, MockAgent>();
  const mountedByAgent = new Map<string, MountedRecord[]>();
  const disposedOrder: string[] = [];
  const mountedOrder: string[] = [];
  const remoteMarkers = new Map<object, string[]>();
  interface CsMcpServiceHandle {
    health: (hostGen: number) => Promise<unknown>;
    syncSession: (
      hostGen: number,
      adapterEpoch: number,
      revision: string,
      sessionId: string,
      servers: unknown[],
    ) => Promise<unknown>;
  }
  let registeredService: object | undefined;

  class MockTypertRemoteService {
    readonly ctx: unknown;
    readonly name: string;
    constructor(c: unknown, serviceKey: string) {
      this.ctx = c;
      this.name = serviceKey;
      registeredService = this;
    }
  }

  function mockRemote(
    _method: unknown,
    context: { name: string; addInitializer: (fn: () => void) => void },
  ): void {
    context.addInitializer(function (this: object) {
      const proto = Object.getPrototypeOf(this) as object;
      const list = remoteMarkers.get(proto) ?? [];
      list.push(context.name);
      remoteMarkers.set(proto, list);
    });
  }

  const mockMcpClient = {
    name: 'mcp-client',
    Config: (raw: Record<string, unknown>) => ({ ...raw }),
  };

  const ctx = {
    loader: {
      import: async (spec: string) => {
        if (spec === '@deepseek-ai/dsh-typert-protocol') {
          return { TypertRemoteService: MockTypertRemoteService, Remote: mockRemote };
        }
        if (spec === '@deepseek-ai/dsh-mcp-client') {
          return mockMcpClient;
        }
        throw new Error(`unexpected import: ${spec}`);
      },
    },
    agents: {
      get: (id: string) => agents.get(id),
    },
    tools: {
      getAll: () => opts?.globalTools ?? [],
    },
    logger: { warn: vi.fn(), info: vi.fn() },
    get: (key: string) => {
      if (key === 'sandboxPolicy') {
        return {
          resolve: ({ session }: { session?: { id?: string } }) => {
            if (opts?.sandboxThrows) throw new Error('sandbox unavailable');
            return {
              mode: session?.id ? opts?.sandboxModeBySession?.[session.id] : undefined,
            };
          },
        };
      }
      if (key === 'approval' && (opts?.approvalPolicyBySession || opts?.approvalThrows)) {
        return {
          effectivePolicy: (session?: { id?: string }) => {
            if (opts?.approvalThrows) throw new Error('approval unavailable');
            return session?.id ? opts.approvalPolicyBySession?.[session.id] : undefined;
          },
        };
      }
      if (key === 'mcpManager' && (opts?.mcpManagerList || opts?.mcpManagerListThrows || opts?.mcpManagerConfigServers)) {
        return {
          ...(opts?.mcpManagerList || opts?.mcpManagerListThrows
            ? {
                list: () => {
                  if (opts?.mcpManagerListThrows) throw new Error('list boom');
                  return opts.mcpManagerList;
                },
              }
            : {}),
          ...(opts?.mcpManagerConfigServers
            ? {
                config: {
                  servers: {
                    get: () => opts.mcpManagerConfigServers,
                  },
                },
              }
            : {}),
        };
      }
      return undefined;
    },
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(fn);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
  };

  const mod = (await import(`${pathToFileURL(scriptPath).href}?t=${Date.now()}-${Math.random()}`)) as {
    name: string;
    inject: string[];
    apply: (c: unknown) => Promise<void>;
  };
  await mod.apply(ctx);

  function createAgent(id: string, header?: { origin?: string; delegationDepth?: number }): MockAgent {
    const records: MountedRecord[] = [];
    mountedByAgent.set(id, records);
    const agent: MockAgent = {
      id,
      session: { ...(header ? { header } : {}), id } as MockAgent['session'],
      ctx: {
        ...(opts?.agentToolsBySession
          ? {
              tools: {
                getAll: () => opts.agentToolsBySession?.[id] ?? [],
              },
            }
          : {}),
        plugin: (_plugin: unknown, config: Record<string, unknown>) => {
          const serverName = String(config.serverName);
          const rec: MountedRecord = { serverName, config, disposed: false };
          return {
            await: async () => {
              await opts?.onMountHook?.(serverName);
              if (opts?.failingServers?.has(serverName)) {
                throw new Error(`connect failed for ${serverName}`);
              }
              mountedOrder.push(serverName);
              records.push(rec);
            },
            dispose: async () => {
              await opts?.onDisposeHook?.(serverName);
              rec.disposed = true;
              disposedOrder.push(serverName);
            },
          };
        },
      },
    };
    agents.set(id, agent);
    return agent;
  }

  async function emitCreated(agent: MockAgent): Promise<void> {
    for (const fn of listeners.get('agent/created') ?? []) {
      await fn({ agent });
    }
  }

  function emitDisposed(agent: MockAgent): void {
    agents.delete(agent.id);
    for (const fn of listeners.get('agent/disposed') ?? []) {
      fn({ agent });
    }
  }

  async function runPreExecute(agent: MockAgent, toolName: string): Promise<unknown> {
    const chain = listeners.get('tools/pre-execute') ?? [];
    const next = async () => ({ kind: 'next-passthrough' });
    let result: unknown = { kind: 'next-passthrough' };
    for (const fn of chain) {
      result = await fn({ agent, name: toolName }, next);
    }
    return result;
  }

  const serviceHandle: CsMcpServiceHandle = {
    health: (hostGen) => {
      const fn = Reflect.get(registeredService!, 'health') as CsMcpServiceHandle['health'];
      return Reflect.apply(fn, registeredService, [hostGen]);
    },
    syncSession: (hostGen, adapterEpoch, revision, sessionId, servers) => {
      const fn = Reflect.get(registeredService!, 'syncSession') as CsMcpServiceHandle['syncSession'];
      return Reflect.apply(fn, registeredService, [hostGen, adapterEpoch, revision, sessionId, servers]);
    },
  };

  return {
    mod,
    scriptPath,
    patchPath,
    service: serviceHandle,
    rawService: registeredService!,
    remoteMarkers,
    createAgent,
    removeAgentWithoutEvent: (id: string) => {
      agents.delete(id);
    },
    emitCreated,
    emitDisposed,
    runPreExecute,
    mountedByAgent,
    mountedOrder,
    disposedOrder,
  };
}

function builtinSpec(serverName: string, specKey = `k-${serverName}`) {
  return {
    serverName,
    sourceName: serverName,
    kind: 'builtin',
    transport: 'streamable-http',
    specKey,
    disabledToolNames: [],
    approvalMode: 'allow',
    failOnStartupError: true,
    startupTimeoutMs: 10_000,
    toolCallTimeoutMs: 120_000,
    url: `http://127.0.0.1:41234/mcp/dsh/${serverName}`,
    headers: { Authorization: 'Bearer tok', 'x-cyberslots-dsh-session': 's1' },
  };
}

function externalSpec(
  serverName: string,
  overrides?: { specKey?: string; disabledToolNames?: string[]; approvalMode?: 'allow' | 'ask' },
) {
  return {
    serverName,
    sourceName: serverName,
    kind: 'external',
    transport: 'stdio',
    specKey: overrides?.specKey ?? `k-${serverName}`,
    disabledToolNames: overrides?.disabledToolNames ?? [],
    approvalMode: overrides?.approvalMode ?? 'ask',
    failOnStartupError: false,
    startupTimeoutMs: 12_000,
    toolCallTimeoutMs: 120_000,
    command: 'npx',
    args: ['-y', serverName],
    env: {},
    cwd: '/repo',
  };
}

describe('dshMcpBridgeScript（Cordis 桥接插件端到端单测）', () => {
  it('writeDshMcpBridgeFiles 写出合法 overlay YAML 与导出完整且参数名符合 dsh-api-gateway 纯标识符要求', async () => {
    const h = await bootBridgeHarness({ hostGen: 7 });
    const yaml = readFileSync(h.patchPath, 'utf8');
    expect(h.scriptPath.endsWith(DSH_MCP_BRIDGE_FILENAME)).toBe(true);
    expect(h.patchPath.endsWith(DSH_MCP_PATCH_FILENAME)).toBe(true);
    expect(yaml).toContain(`name: ./${DSH_MCP_BRIDGE_FILENAME}`);
    expect(h.mod.name).toBe('cs-mcp');
    expect(h.mod.inject).toEqual(['agents', 'tools', 'loader']);

    // 校验 dsh-api-gateway 的 srcDescriptor 参数名提取要求（纯标识符，无解构/默认值）
    const healthSrc = Function.prototype.toString.call(Reflect.get(h.rawService, 'health'));
    const syncSrc = Function.prototype.toString.call(Reflect.get(h.rawService, 'syncSession'));
    expect(healthSrc).toMatch(/health\s*\(\s*hostGen\s*\)/);
    expect(syncSrc).toMatch(
      /syncSession\s*\(\s*hostGen\s*,\s*adapterEpoch\s*,\s*revision\s*,\s*sessionId\s*,\s*servers\s*\)/,
    );

    const proto = Object.getPrototypeOf(h.rawService) as object;
    expect(h.remoteMarkers.get(proto)).toEqual(['health', 'syncSession']);

    await expect(h.service.health(7)).resolves.toEqual({
      ok: true,
      bridgeVersion: 1,
      hostGen: 7,
      matched: true,
    });
    await expect(h.service.health(6)).resolves.toEqual({
      ok: false,
      bridgeVersion: 1,
      hostGen: 7,
      matched: false,
    });
  });

  it('两阶段预登记：Agent 尚未创建时 syncSession 返回 deferred=true，agent/created 触发时自动挂载', async () => {
    const h = await bootBridgeHarness({ hostGen: 2 });
    const pre = await h.service.syncSession(2, 0, 'rev-1', 'ses-1', [builtinSpec('cyberslots-browser')]);
    expect(pre).toMatchObject({
      ok: true,
      deferred: true,
      mounted: [],
      pending: ['cyberslots-browser'],
    });

    const agent = h.createAgent('ses-1');
    await h.emitCreated(agent);
    expect(h.mountedOrder).toEqual(['cyberslots-browser']);

    // 后续再次以相同 specKey 对账：零卸载、零重连
    const post = await h.service.syncSession(2, 0, 'rev-1', 'ses-1', [builtinSpec('cyberslots-browser')]);
    expect(post).toMatchObject({
      ok: true,
      deferred: false,
      mounted: ['cyberslots-browser'],
      negativeAssertions: { managedCount: 1, mountedServers: ['cyberslots-browser'], isEngineChild: false },
    });
    expect(h.disposedOrder).toEqual([]);
    expect(h.mountedOrder).toEqual(['cyberslots-browser']);
  });

  it('拒绝错代 hostGen 与陈旧 adapterEpoch', async () => {
    const h = await bootBridgeHarness({ hostGen: 5 });
    const wrongGen = await h.service.syncSession(4, 0, 'r1', 'ses-1', []);
    expect(wrongGen).toMatchObject({ ok: false, error: 'host-gen-mismatch' });

    await h.service.syncSession(5, 3, 'r1', 'ses-1', []);
    const staleEpoch = await h.service.syncSession(5, 2, 'r2', 'ses-1', [builtinSpec('cyberslots-browser')]);
    expect(staleEpoch).toMatchObject({ ok: false, error: 'stale-adapter-epoch' });
  });

  it('内部子代理（origin=subagent 或 delegationDepth>0）严格零挂载', async () => {
    const h = await bootBridgeHarness({ hostGen: 1 });
    const sub1 = h.createAgent('child-1', { origin: 'subagent' });
    const sub2 = h.createAgent('child-2', { delegationDepth: 1 });

    const r1 = await h.service.syncSession(1, 0, 'r1', 'child-1', [builtinSpec('cyberslots-browser')]);
    const r2 = await h.service.syncSession(1, 0, 'r1', 'child-2', [builtinSpec('cyberslots-browser')]);

    expect(r1).toMatchObject({
      ok: true,
      mounted: [],
      negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: true },
    });
    expect(r2).toMatchObject({
      ok: true,
      mounted: [],
      negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: true },
    });
    expect(h.mountedByAgent.get(sub1.id)).toEqual([]);
    expect(h.mountedByAgent.get(sub2.id)).toEqual([]);
  });

  it('检测全局 MCP 同名冲突并跳过，隔离失败外部服务，且支持热更新（in-place disabledTools / specKey 变更先卸后挂 / 清空归零）', async () => {
    const h = await bootBridgeHarness({
      hostGen: 1,
      globalTools: [{ name: 'mcp__global-db__query' }],
      failingServers: new Set(['broken-ext']),
    });
    h.createAgent('ses-hot');

    const r1 = await h.service.syncSession(1, 0, 'r1', 'ses-hot', [
      builtinSpec('cyberslots-browser', 'k-b1'),
      externalSpec('global-db'),
      externalSpec('broken-ext'),
      externalSpec('ok-ext', { specKey: 'k-ok-1', disabledToolNames: ['mcp__ok-ext__danger'] }),
    ]);
    expect(r1).toMatchObject({
      ok: true,
      mounted: ['cyberslots-browser', 'ok-ext'],
      conflicts: ['global-db'],
      failed: [{ serverName: 'broken-ext', error: 'connect failed for broken-ext' }],
    });
    // 失败服务 fiber 已即时 dispose 释放占位
    expect(h.disposedOrder).toEqual(['broken-ext']);
    h.disposedOrder.length = 0;

    // 仅改 disabledToolNames（specKey 不变）→ 不触发 dispose/remount
    await h.service.syncSession(1, 0, 'r2', 'ses-hot', [
      builtinSpec('cyberslots-browser', 'k-b1'),
      externalSpec('ok-ext', { specKey: 'k-ok-1', disabledToolNames: ['mcp__ok-ext__other'] }),
    ]);
    expect(h.disposedOrder).toEqual([]);

    // 改 builtin specKey（模拟语言切换）并移除 ok-ext → 先卸载再重挂 builtin
    await h.service.syncSession(1, 0, 'r3', 'ses-hot', [builtinSpec('cyberslots-browser', 'k-b2')]);
    expect(h.disposedOrder).toEqual(['cyberslots-browser', 'ok-ext']);
    expect(h.mountedOrder).toEqual(['cyberslots-browser', 'ok-ext', 'cyberslots-browser']);

    // 清空（只读/全关）→ managedCount === 0
    const cleared = await h.service.syncSession(1, 0, 'r4', 'ses-hot', []);
    expect(cleared).toMatchObject({
      ok: true,
      mounted: [],
      negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
    });
  });

  it('tools/pre-execute 瀑布：内置 allow、外部按沙箱档+审批策略 ask/allow（auto 预设不放行）、disabledTools 与 read-only 恒 deny、非受管工具透传 next()', async () => {
    const sandboxModeBySession: Record<string, string> = { 'ses-pol': 'workspace-write' };
    const approvalPolicyBySession: Record<string, string> = { 'ses-pol': 'ask' };
    const h = await bootBridgeHarness({ hostGen: 1, sandboxModeBySession, approvalPolicyBySession });
    const agent = h.createAgent('ses-pol');

    await h.service.syncSession(1, 0, 'r1', 'ses-pol', [
      builtinSpec('cyberslots-browser'),
      externalSpec('ext-srv', { disabledToolNames: ['mcp__ext-srv__rm'] }),
    ]);

    // 1. 内置走 CyberSlots 单点审批 → allow
    await expect(h.runPreExecute(agent, 'mcp__cyberslots-browser__navigate_page')).resolves.toEqual({ kind: 'allow' });
    // 2. 外部在 workspace-write → ask（DSH 原生审批）
    await expect(h.runPreExecute(agent, 'mcp__ext-srv__read')).resolves.toMatchObject({ kind: 'ask' });
    // 3. 禁用工具恒 deny
    await expect(h.runPreExecute(agent, 'mcp__ext-srv__rm')).resolves.toMatchObject({ kind: 'deny' });
    // 4. DSH 原生工具与用户全局 MCP 一律 next()
    await expect(h.runPreExecute(agent, 'bash')).resolves.toEqual({ kind: 'next-passthrough' });
    await expect(h.runPreExecute(agent, 'mcp__user-global__ping')).resolves.toEqual({ kind: 'next-passthrough' });

    // 5a. DSH auto 预设（danger-full-access + approval='ask'）绝不误放行
    sandboxModeBySession['ses-pol'] = 'danger-full-access';
    approvalPolicyBySession['ses-pol'] = 'ask';
    await expect(h.runPreExecute(agent, 'mcp__ext-srv__read')).resolves.toMatchObject({ kind: 'ask' });

    // 5b. 真正的 yolo（danger-full-access + approval='never'）：外部自动 allow，但 disabledTools 仍 deny
    approvalPolicyBySession['ses-pol'] = 'never';
    await expect(h.runPreExecute(agent, 'mcp__ext-srv__read')).resolves.toEqual({ kind: 'allow' });
    await expect(h.runPreExecute(agent, 'mcp__ext-srv__rm')).resolves.toMatchObject({ kind: 'deny' });

    // 6. read-only 沙箱防线：即使尚有挂载，全部受管 MCP 工具一律 deny
    sandboxModeBySession['ses-pol'] = 'read-only';
    await expect(h.runPreExecute(agent, 'mcp__cyberslots-browser__navigate_page')).resolves.toMatchObject({ kind: 'deny' });
    await expect(h.runPreExecute(agent, 'mcp__ext-srv__read')).resolves.toMatchObject({ kind: 'deny' });

    // 7. 内部子代理即使复用父 sessionId，tools/pre-execute 亦短路 next()
    const subReuse = h.createAgent('ses-pol', { origin: 'subagent' });
    await expect(h.runPreExecute(subReuse, 'mcp__ext-srv__rm')).resolves.toEqual({ kind: 'next-passthrough' });
  });

  it('approval 服务缺失时 danger-full-access 亦 fail-closed 为 ask；最长前缀匹配优先（foo vs foo_）', async () => {
    const h = await bootBridgeHarness({
      hostGen: 1,
      sandboxModeBySession: { 'ses-prefix': 'danger-full-access' },
    });
    const agent = h.createAgent('ses-prefix');
    await h.service.syncSession(1, 0, 'r1', 'ses-prefix', [
      externalSpec('foo', { disabledToolNames: [], approvalMode: 'allow' }),
      externalSpec('foo_', { disabledToolNames: ['mcp__foo___rm'], approvalMode: 'allow' }),
    ]);
    await expect(h.runPreExecute(agent, 'mcp__foo___rm')).resolves.toMatchObject({ kind: 'deny' });
    await expect(h.runPreExecute(agent, 'mcp__foo___ok')).resolves.toMatchObject({ kind: 'ask' });
  });

  it('failOnStartupError=false 外部服务无可见工具时归入 pending 且 negativeAssertions 仍计入 managedCount', async () => {
    const agentToolsBySession: Record<string, Array<{ name: string }>> = { 'ses-ext': [] };
    const h = await bootBridgeHarness({ hostGen: 1, agentToolsBySession });
    h.createAgent('ses-ext');

    const r1 = await h.service.syncSession(1, 0, 'r1', 'ses-ext', [
      builtinSpec('cyberslots-browser'),
      externalSpec('slow-ext'),
    ]);
    expect(r1).toMatchObject({
      ok: true,
      mounted: ['cyberslots-browser'],
      pending: ['slow-ext'],
      negativeAssertions: { managedCount: 2, mountedServers: ['cyberslots-browser', 'slow-ext'], isEngineChild: false },
    });

    agentToolsBySession['ses-ext'] = [{ name: 'mcp__slow-ext__ping' }];
    const r2 = await h.service.syncSession(1, 0, 'r2', 'ses-ext', [
      builtinSpec('cyberslots-browser'),
      externalSpec('slow-ext'),
    ]);
    expect(r2).toMatchObject({
      ok: true,
      mounted: ['cyberslots-browser', 'slow-ext'],
      pending: [],
    });
  });

  it('agent/disposed 清理旧挂载句柄并在同代重开 Agent 时自动恢复 desired 挂载；Agent 替换与静默移出均 dispose 旧 fiber', async () => {
    const h = await bootBridgeHarness({ hostGen: 1 });
    const a1 = h.createAgent('ses-reopen');
    await h.service.syncSession(1, 0, 'r1', 'ses-reopen', [builtinSpec('cyberslots-browser')]);
    expect(h.mountedOrder).toEqual(['cyberslots-browser']);

    h.emitDisposed(a1);
    const a2 = h.createAgent('ses-reopen');
    await h.emitCreated(a2);
    expect(h.mountedOrder).toEqual(['cyberslots-browser', 'cyberslots-browser']);

    // 不经 agent/disposed 直接替换同 sessionId 的 Agent 实例：旧 fiber 必须被 dispose
    const a3 = h.createAgent('ses-reopen');
    await h.service.syncSession(1, 0, 'r2', 'ses-reopen', [builtinSpec('cyberslots-browser')]);
    expect(h.disposedOrder).toEqual(['cyberslots-browser']);

    // Agent 被静默移出 ctx.agents 且收到空 servers：仍必须 dispose 残留 fiber
    h.removeAgentWithoutEvent(a3.id);
    await h.service.syncSession(1, 0, 'r3', 'ses-reopen', []);
    expect(h.disposedOrder).toEqual(['cyberslots-browser', 'cyberslots-browser']);
  });

  it('collectGlobalMcpServerNames 优先读 mcpManager.list()（忽略 disabled），并排除桥接自身在 tools.getAll 中的重挂自冲突', async () => {
    const globalTools: Array<{ name: string }> = [];
    const h = await bootBridgeHarness({
      hostGen: 1,
      globalTools,
      mcpManagerList: [
        { name: 'plugin-global', status: { state: 'connected' } },
        { name: 'disabled-global', status: { state: 'disabled' } },
      ],
    });
    h.createAgent('ses-mgr');

    const r1 = await h.service.syncSession(1, 0, 'r1', 'ses-mgr', [
      externalSpec('self-srv', { specKey: 'k1' }),
      externalSpec('plugin-global', { specKey: 'k2' }),
      externalSpec('disabled-global', { specKey: 'k3' }),
    ]);
    expect(r1).toMatchObject({
      ok: true,
      mounted: ['disabled-global', 'self-srv'],
      conflicts: ['plugin-global'],
    });

    // 模拟未来 DSH 版本把 agent 作用域工具暴露进 ctx.tools.getAll()：变更 self-srv specKey 重挂不得自冲突
    globalTools.push({ name: 'mcp__self-srv__old_tool' });
    const r2 = await h.service.syncSession(1, 0, 'r2', 'ses-mgr', [
      externalSpec('self-srv', { specKey: 'k1-v2' }),
    ]);
    expect(r2).toMatchObject({
      ok: true,
      mounted: ['self-srv'],
      conflicts: [],
    });
  });

  it('syncSession 逐条校验 server spec；超过 512 个非活跃会话时真正 LRU 淘汰 desired 且保留高水位防陈旧 epoch 重放', async () => {
    const h = await bootBridgeHarness({ hostGen: 1 });
    await expect(
      h.service.syncSession(1, 0, 'bad', 'ses-bad', [{ serverName: 'bad name!', specKey: 'k', kind: 'external', approvalMode: 'ask', transport: 'stdio', command: 'npx' }]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });
    await expect(
      h.service.syncSession(1, 0, 'bad', 'ses-bad', [{ serverName: 'ok', specKey: '', kind: 'external', approvalMode: 'ask', transport: 'stdio', command: 'npx' }]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });
    await expect(
      h.service.syncSession(1, 0, 'bad', 'ses-bad', [{ serverName: 'ok', specKey: 'k', kind: 'external', approvalMode: 'ask', transport: 'stdio', command: '   ' }]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });
    await expect(
      h.service.syncSession(1, 0, 'bad', 'ses-bad', [{ serverName: 'ok', specKey: 'k', kind: 'external', approvalMode: 'ask', transport: 'streamable-http', url: '' }]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });
    await expect(
      h.service.syncSession(1, 0, 'bad', 'ses-bad', [{ ...externalSpec('ok'), disabledToolNames: 'not-an-array' }]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });
    await expect(
      h.service.syncSession(1, 0, 'bad', 'ses-bad', [{ ...externalSpec('ok'), env: ['bad'] }]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });
    await expect(
      h.service.syncSession(1, 0, 'bad', 'ses-bad', [{ ...externalSpec('ok'), startupTimeoutMs: Number.POSITIVE_INFINITY }]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });

    // 全部以 epoch=5 插入 515 个 deferred（非空 desired、无 agentRef）会话，验证最旧 lru-0 的 desired 真被淘汰
    for (let i = 0; i < 515; i++) {
      await h.service.syncSession(1, 5, 'r', `lru-${i}`, [externalSpec('ext-x')]);
    }
    const evictedAgent = h.createAgent('lru-0');
    await h.emitCreated(evictedAgent);
    expect(h.mountedByAgent.get('lru-0')).toEqual([]);

    // 但 lru-0 的高水位 epoch=5 仍保留，旧 epoch=2 重放必须拒收 stale-adapter-epoch
    await expect(h.service.syncSession(1, 2, 'stale', 'lru-0', [externalSpec('ext-x')])).resolves.toMatchObject({
      ok: false,
      error: 'stale-adapter-epoch',
    });

    // 热尾部 lru-514 仍在册：agent/created 自动挂载 ext-x，且拒绝旧 epoch=1
    const hotAgent = h.createAgent('lru-514');
    await h.emitCreated(hotAgent);
    expect(h.mountedByAgent.get('lru-514')?.map((m) => m.serverName)).toEqual(['ext-x']);
    await expect(h.service.syncSession(1, 1, 'stale', 'lru-514', [])).resolves.toMatchObject({
      ok: false,
      error: 'stale-adapter-epoch',
    });
  });

  it('贪婪正则回归（mcp__global-db__get__all）、mgr.list() 抛错回退 config.servers、多 Agent 自冲突排除与异常 fail-closed', async () => {
    const h = await bootBridgeHarness({
      hostGen: 1,
      globalTools: [{ name: 'mcp__global-db__get__all' }],
      mcpManagerListThrows: true,
      mcpManagerConfigServers: { 'cfg-global': { enabled: true } },
    });
    const a1 = h.createAgent('ses-m1');
    const a2 = h.createAgent('ses-m2');

    const r1 = await h.service.syncSession(1, 0, 'r1', 'ses-m1', [
      externalSpec('global-db'),
      externalSpec('cfg-global'),
      externalSpec('shared-bridge'),
    ]);
    expect(r1).toMatchObject({
      ok: true,
      mounted: ['shared-bridge'],
      conflicts: ['global-db', 'cfg-global'],
    });

    // 即使未来 DSH 把 agent1 的工具暴露进 root tools.getAll()，agent2 挂载同名桥接服务不自冲突
    const hMulti = await bootBridgeHarness({ hostGen: 1, globalTools: [{ name: 'mcp__shared-bridge__ping' }] });
    const hCleanTools: Array<{ name: string }> = [];
    const hm = await bootBridgeHarness({ hostGen: 1, globalTools: hCleanTools });
    hm.createAgent(a1.id);
    hm.createAgent(a2.id);
    await hm.service.syncSession(1, 0, 'r1', a1.id, [externalSpec('shared-bridge')]);
    hCleanTools.push({ name: 'mcp__shared-bridge__ping' });
    const r2 = await hm.service.syncSession(1, 0, 'r1', a2.id, [externalSpec('shared-bridge')]);
    expect(r2).toMatchObject({ ok: true, mounted: ['shared-bridge'], conflicts: [] });
    // sanity: single-agent with live agent sees unowned global tool as conflict
    hMulti.createAgent('solo');
    const hSingle = await hMulti.service.syncSession(1, 0, 'r1', 'solo', [externalSpec('shared-bridge')]);
    expect(hSingle).toMatchObject({ ok: true, deferred: false, mounted: [], conflicts: ['shared-bridge'] });

    // sandboxPolicy / approval 抛错时均 fail-closed（deny / ask），绝不 fail-open
    const hSbErr = await bootBridgeHarness({ hostGen: 1, sandboxThrows: true });
    const agSb = hSbErr.createAgent('ses-err');
    await hSbErr.service.syncSession(1, 0, 'r1', 'ses-err', [builtinSpec('cyberslots-browser')]);
    await expect(hSbErr.runPreExecute(agSb, 'mcp__cyberslots-browser__ping')).resolves.toMatchObject({ kind: 'deny' });

    const hApErr = await bootBridgeHarness({
      hostGen: 1,
      sandboxModeBySession: { 'ses-ap': 'danger-full-access' },
      approvalThrows: true,
    });
    const agAp = hApErr.createAgent('ses-ap');
    await hApErr.service.syncSession(1, 0, 'r1', 'ses-ap', [externalSpec('ext-ap', { approvalMode: 'allow' })]);
    await expect(hApErr.runPreExecute(agAp, 'mcp__ext-ap__ping')).resolves.toMatchObject({ kind: 'ask' });
  });

  it('agentRef 替换 unmountAll 期间新 Agent 被销毁不钉死且保留 ownedBeforeReconcile 自冲突排除；hasTool 遵循最长前缀', async () => {
    let releaseDispose!: () => void;
    let disposeStarted!: () => void;
    const disposeStartedP = new Promise<void>((r) => {
      disposeStarted = r;
    });
    const disposeGate = new Promise<void>((r) => {
      releaseDispose = r;
    });
    const globalTools: Array<{ name: string }> = [];
    const h = await bootBridgeHarness({
      hostGen: 1,
      globalTools,
      onDisposeHook: async (serverName) => {
        if (serverName === 'self-swap') {
          disposeStarted();
          await disposeGate;
        }
      },
    });
    const oldAgent = h.createAgent('ses-swap');
    await h.service.syncSession(1, 0, 'r1', 'ses-swap', [externalSpec('self-swap', { specKey: 'k1' })]);
    globalTools.push({ name: 'mcp__self-swap__old' });

    // 替换为 newAgent 并在 unmountAll(oldAgent) 等待期间把 newAgent 销毁
    const newAgent = h.createAgent('ses-swap');
    const syncP = h.service.syncSession(1, 0, 'r2', 'ses-swap', [externalSpec('self-swap', { specKey: 'k2' })]);
    await disposeStartedP;
    h.emitDisposed(newAgent);
    releaseDispose();
    const res = await syncP;
    expect(res).toMatchObject({ ok: true, mounted: [], conflicts: [] });
    // 不得钉死已销毁 newAgent：tools/pre-execute 必须放行 next()
    await expect(h.runPreExecute(oldAgent, 'mcp__self-swap__old')).resolves.toEqual({ kind: 'next-passthrough' });
    await expect(h.runPreExecute(newAgent, 'mcp__self-swap__old')).resolves.toEqual({ kind: 'next-passthrough' });

    // 最长前缀回归：仅 mcp__foo___ping 存在时，foo 仍应归为 pending 而非被误判 mounted
    const hPref = await bootBridgeHarness({
      hostGen: 1,
      agentToolsBySession: { 'ses-pref': [{ name: 'mcp__foo___ping' }] },
    });
    hPref.createAgent('ses-pref');
    const prefRes = await hPref.service.syncSession(1, 0, 'r1', 'ses-pref', [
      externalSpec('foo'),
      externalSpec('foo_'),
    ]);
    expect(prefRes).toMatchObject({ ok: true, mounted: ['foo_'], pending: ['foo'] });
  });

  it('Round 2 回归：runBounded 并发挂载途中静默移出不漏卸 srvA；非空 servers 静默移出也卸载；双服务缺失外部 fail-closed ask；URL/Header/hostGen=-1 校验', async () => {
    // 1) P0-2: srvA 已挂载，srvB 等待挂载期间 agent 被静默移出 → 必须仍 unmountAll(srvA) 且清除 agentRef
    let srvBMounting!: () => void;
    const srvBMountingP = new Promise<void>((r) => {
      srvBMounting = r;
    });
    let releaseSrvB!: () => void;
    const srvBGate = new Promise<void>((r) => {
      releaseSrvB = r;
    });
    const hRace = await bootBridgeHarness({
      hostGen: 1,
      onMountHook: async (serverName) => {
        if (serverName === 'srv-b') {
          srvBMounting();
          await srvBGate;
        }
      },
    });
    const raceAgent = hRace.createAgent('ses-race');
    await hRace.service.syncSession(1, 0, 'r1', 'ses-race', [externalSpec('srv-a')]);
    expect(hRace.mountedOrder).toEqual(['srv-a']);

    const raceP = hRace.service.syncSession(1, 0, 'r2', 'ses-race', [externalSpec('srv-a'), externalSpec('srv-b')]);
    await srvBMountingP;
    hRace.removeAgentWithoutEvent(raceAgent.id);
    releaseSrvB();
    const raceRes = await raceP;
    expect(raceRes).toMatchObject({ ok: true, mounted: [], negativeAssertions: { managedCount: 0 } });
    expect(hRace.disposedOrder).toContain('srv-a');
    expect(hRace.disposedOrder).toContain('srv-b');

    // 2) P1-1: agent 静默移出后收到非空 servers，仍须卸载既有 fiber
    const hNonEmpty = await bootBridgeHarness({ hostGen: 1 });
    const neAgent = hNonEmpty.createAgent('ses-ne');
    await hNonEmpty.service.syncSession(1, 0, 'r1', 'ses-ne', [externalSpec('old-srv')]);
    hNonEmpty.removeAgentWithoutEvent(neAgent.id);
    const neRes = await hNonEmpty.service.syncSession(1, 0, 'r2', 'ses-ne', [externalSpec('new-srv')]);
    expect(neRes).toMatchObject({ ok: true, deferred: true, pending: ['new-srv'], negativeAssertions: { managedCount: 0 } });
    expect(hNonEmpty.disposedOrder).toEqual(['old-srv']);

    // 3) P1-2: sandboxPolicy 与 approval 均无值时，外部 MCP 仍 fail-closed 为 ask（不信任缓存 approvalMode='allow'）
    const hNoPol = await bootBridgeHarness({ hostGen: 1 });
    const npAgent = hNoPol.createAgent('ses-nopol');
    await hNoPol.service.syncSession(1, 0, 'r1', 'ses-nopol', [externalSpec('ext-allow', { approvalMode: 'allow' })]);
    await expect(hNoPol.runPreExecute(npAgent, 'mcp__ext-allow__run')).resolves.toMatchObject({ kind: 'ask' });

    // 4) P2-1 / P2-2 / P2-3: 含 __ 的全局 server 名冲突、非 http(s) URL、CRLF header key、未设 CS_DSH_MCP_HOST_GEN 拒绝 -1
    const hDunder = await bootBridgeHarness({
      hostGen: 1,
      globalTools: [{ name: 'mcp__foo__bar__ping' }],
    });
    hDunder.createAgent('ses-dd');
    const ddRes = await hDunder.service.syncSession(1, 0, 'r1', 'ses-dd', [
      externalSpec('foo'),
      externalSpec('foo__bar'),
    ]);
    expect(ddRes).toMatchObject({ ok: true, mounted: ['foo'], conflicts: ['foo__bar'] });

    await expect(
      hDunder.service.syncSession(1, 0, 'bad', 'ses-dd', [
        { serverName: 'ok', specKey: 'k', kind: 'external', approvalMode: 'ask', transport: 'streamable-http', url: 'https://a b' },
      ]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });

    // P2-6: 桥接会话 A 已挂载 foo__bar 且暴露 mcp__foo__bar__ping 时，会话 B 挂载 foo 不得被误判全局冲突
    const sharedTools: Array<{ name: string }> = [];
    const hOwned = await bootBridgeHarness({ hostGen: 1, globalTools: sharedTools });
    hOwned.createAgent('ses-oa');
    hOwned.createAgent('ses-ob');
    await hOwned.service.syncSession(1, 0, 'r1', 'ses-oa', [externalSpec('foo__bar')]);
    sharedTools.push({ name: 'mcp__foo__bar__ping' });
    const obRes = await hOwned.service.syncSession(1, 0, 'r1', 'ses-ob', [externalSpec('foo')]);
    expect(obRes).toMatchObject({ ok: true, mounted: ['foo'], conflicts: [] });

    await expect(
      hDunder.service.syncSession(1, 0, 'bad', 'ses-dd', [
        { serverName: 'ok', specKey: 'k', kind: 'external', approvalMode: 'ask', transport: 'streamable-http', url: 'file:///etc/passwd' },
      ]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });
    await expect(
      hDunder.service.syncSession(1, 0, 'bad', 'ses-dd', [
        { serverName: 'ok', specKey: 'k', kind: 'external', approvalMode: 'ask', transport: 'streamable-http', url: 'https://example.com', headers: { 'X-Bad\r\nInject': '1' } },
      ]),
    ).resolves.toMatchObject({ ok: false, error: 'invalid-args' });

    const dir = mkdtempSync(join(tmpdir(), 'cs-dsh-bridge-noenv-'));
    tempDirs.push(dir);
    const { scriptPath } = await writeDshMcpBridgeFiles(dir);
    delete process.env.CS_DSH_MCP_HOST_GEN;
    const mod = (await import(`${pathToFileURL(scriptPath).href}?noenv=${Date.now()}`)) as { apply: (c: unknown) => Promise<void> };
    let noEnvSvc: object | undefined;
    class StubSvc {
      constructor() {
        noEnvSvc = this;
      }
    }
    await mod.apply({
      loader: {
        import: async (s: string) =>
          s === '@deepseek-ai/dsh-typert-protocol'
            ? { TypertRemoteService: StubSvc, Remote: () => undefined }
            : { name: 'mcp-client' },
      },
      agents: { get: () => undefined },
      tools: { getAll: () => [] },
      on: () => () => undefined,
    });
    const callNoEnv = (method: 'health' | 'syncSession', ...args: unknown[]): Promise<unknown> => {
      const fn = Reflect.get(noEnvSvc!, method) as (...a: unknown[]) => Promise<unknown>;
      return Reflect.apply(fn, noEnvSvc, args);
    };
    await expect(callNoEnv('health', -1)).resolves.toMatchObject({ ok: false, matched: false });
    await expect(callNoEnv('syncSession', -1, 0, 'r', 's', [])).resolves.toMatchObject({ ok: false, error: 'host-gen-mismatch' });
  });
});
