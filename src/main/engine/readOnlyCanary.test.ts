/**
 * 8 引擎协议级只读 Canary 与断言/漂移回归（显式不依赖 L3 提示词约束：
 * sessionConstraints 由独立单测覆盖，这里验证原生围栏 + L2 秒拒不依赖提示词）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { EngineSessionPipeline } from './ir';
import { AntigravityInteractionCoordinator, type PendingElicitation, type PendingPermission } from './antigravity/antigravityAdapterInteractions';
import { AcpSessionCore } from './acp/acpSessionCore';
import { QuestionFlowController } from './lifecycle/questionFlowController';
import { TurnWatchdog } from './turnWatchdog';
import { DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE } from './antigravity/AntigravityAdapter';
import { SessionMcpRouter } from './mcp/SessionMcpRouter';
import type { RequestPermissionRequest, SessionConfigOption } from '@agentclientprotocol/sdk';
import {
  createFakeClaudeSession,
  createFakeCodexSession,
  createFakeDshSession,
  createFakeKimiSession,
  createFakeOmpSession,
  createFakeOpencodeSession,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { PiAdapter } from './pi/PiAdapter';
import { FakePiChannel } from './pi/fixtures/fakeChannel';
import { createAntigravityHarness } from './antigravity/fixtures/fakeAgent';

const originalFetch = globalThis.fetch;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  globalThis.fetch = originalFetch;
});

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T) =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

const wait = async (ms = 20): Promise<void> => {
  await new Promise((r) => setTimeout(r, ms));
};

describe('8 引擎只读 Canary（L1/L2 独立于提示词；无审批卡/无 awaiting）', () => {
  it('Claude：--disallowedTools + 锁 default；L2 写/执行/ExitPlanMode 秒拒且无卡', async () => {
    const session = createFakeClaudeSession({ readOnly: true, permissionMode: 'yolo' });
    cleanups.push(() => session.dispose());
    await session.start();
    const args = session.process()!.spawnargs;
    expect(args).toEqual(expect.arrayContaining(['--disallowedTools', 'Edit', 'Write', 'Bash', 'ExitPlanMode', '--strict-mcp-config']));
    expect(args).toEqual(expect.arrayContaining(['--permission-mode', 'default', '--tools', 'Read,Glob,Grep,WebFetch,WebSearch,AskUserQuestion']));
    expect(args).not.toContain('--allow-dangerously-skip-permissions');
    expect(args).not.toContain('--mcp-config');
    expect(String(args[args.indexOf('--append-system-prompt') + 1])).toContain('只读问答分支');
    await session.push({
      type: 'system',
      subtype: 'init',
      tools: ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'AskUserQuestion'],
      permissionMode: 'default',
    });
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    for (const [requestId, tool] of [['ro-Write', 'Write'], ['ro-Bash', 'Bash'], ['ro-Edit', 'Edit'], ['ro-mcp__x__y', 'mcp__x__y']] as const) {
      await session.push({
        type: 'control_request',
        request_id: requestId,
        request: { subtype: 'can_use_tool', tool_name: tool, input: {} },
      });
    }
    await session.push({
      type: 'control_request',
      request_id: 'ro-plan',
      request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: {} },
    });
    await session.push({
      type: 'control_request',
      request_id: 'ro-read',
      request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'a.ts' } },
    });
    await wait();
    const reqs = session.requests();
    for (const id of ['ro-Write', 'ro-Bash', 'ro-Edit', 'ro-mcp__x__y', 'ro-plan']) {
      const response = reqs.find((r) => r.type === 'control_response' && (r.response as { request_id?: string })?.request_id === id);
      expect(response?.response).toMatchObject({ response: { behavior: 'deny' } });
    }
    const readResp = reqs.find((r) => r.type === 'control_response' && (r.response as { request_id?: string })?.request_id === 'ro-read');
    expect(readResp?.response).toMatchObject({ response: { behavior: 'allow' } });
    expect(of(session.events, 'permission.request')).toHaveLength(0);
    expect(of(session.events, 'session.status').some((e) => e.status === 'awaiting')).toBe(false);

    // init 回显权限档漂移 → 阻断后续投递（attestation 失败）
    await session.push({ type: 'system', subtype: 'init', tools: ['Read'], capabilities: [], permissionMode: 'plan' });
    await wait();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(false);
  });

  it('Claude：缺失 init 权限/工具回显 → 断言失败阻断 prompt', async () => {
    const session = createFakeClaudeSession({ readOnly: true, permissionMode: 'yolo', readOnlyInitTimeoutMs: 30 });
    cleanups.push(() => session.dispose());
    await session.start();
    const att = await session.adapter.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(att.detail).toContain('init');
  });

  it('Codex：read-only 沙箱 + never 审批 + multi_agent=false；L2 command/file/permissions 秒拒且无卡', async () => {
    const session = createFakeCodexSession({ readOnly: true, permissionMode: 'yolo' });
    cleanups.push(() => session.dispose());
    await session.start();
    const spawnArgs = session.process()!.spawnargs;
    expect(spawnArgs).toEqual(expect.arrayContaining(['-c', 'features.multi_agent=false']));
    expect(spawnArgs).not.toContain('--mcp-config');
    const threadStart = session.calls.find((c) => c.method === 'thread/start');
    expect(threadStart?.params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    await session.pushServerRequest(101, 'item/commandExecution/requestApproval', { itemId: 'cmd-1', command: 'touch x' });
    await session.pushServerRequest(102, 'item/fileChange/requestApproval', { itemId: 'file-1' });
    await session.pushServerRequest(103, 'item/permissions/requestApproval', { itemId: 'perm-1', permissions: { network: true } });
    await expect(session.waitForResponse(101)).resolves.toMatchObject({ result: { decision: 'decline' } });
    await expect(session.waitForResponse(102)).resolves.toMatchObject({ result: { decision: 'decline' } });
    await expect(session.waitForResponse(103)).resolves.toMatchObject({ result: { permissions: {} } });
    expect(of(session.events, 'permission.request')).toHaveLength(0);
    expect(of(session.events, 'session.status').some((e) => e.status === 'awaiting')).toBe(false);

    // 断言后运行期沙箱漂移回显 → 模式漂移事件 + 后续断言失败
    await session.pushNotification('thread/settings/updated', {
      threadSettings: { sandboxPolicy: { type: 'workspaceWrite' }, collaborationMode: { mode: 'default' } },
    });
    await wait();
    expect(of(session.events, 'modes.update').at(-1)).toMatchObject({ current: 'auto' });
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(false);
  });

  it('Codex：thread/start 回执缺 sandbox/approval 回显 → 断言失败阻断 prompt', async () => {
    const session = createFakeCodexSession({
      readOnly: true,
      permissionMode: 'yolo',
      onRpcRequest: (method) => (method === 'thread/start' ? { thread: { id: 'thread-no-echo' } } : undefined),
    });
    cleanups.push(() => session.dispose());
    await session.start();
    const att = await session.adapter.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(att.detail).toBe('policy-echo-missing');
  });

  it('OpenCode：会话 permissions deny * + 纯读 allow；permission.asked 秒拒；422 fail-closed', async () => {
    const session = createFakeOpencodeSession({ readOnly: true, permissionMode: 'yolo' });
    cleanups.push(() => session.adapter.dispose());
    await session.start();
    const create = session.calls.find((c) => c.method === 'POST' && c.path === '/api/session');
    const body = JSON.parse(create!.body!) as { permissions?: Array<{ action: string; resource: string; effect: string }> };
    expect(body.permissions?.[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
    expect(body.permissions).toEqual(
      expect.arrayContaining([
        { action: 'read', resource: '*', effect: 'allow' },
        { action: 'grep', resource: '*', effect: 'allow' },
        { action: 'glob', resource: '*', effect: 'allow' },
        { action: 'webfetch', resource: '*', effect: 'allow' },
        { action: 'websearch', resource: '*', effect: 'allow' },
      ]),
    );
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    session.pushSse('permission.asked', { sessionID: 's1', id: 'per-ro-1', action: 'edit', resources: ['a.ts'] });
    await wait();
    const reply = session.calls.find((c) => c.method === 'POST' && c.path.includes('/permission/per-ro-1/reply'));
    expect(JSON.parse(reply!.body!)).toMatchObject({ decision: 'reject' });
    expect(of(session.events, 'permission.request')).toHaveLength(0);
    expect(of(session.events, 'session.status').some((e) => e.status === 'awaiting')).toBe(false);

    const rejected = createFakeOpencodeSession({
      readOnly: true,
      respond: (path, body) =>
        path === '/api/session' && body && 'permissions' in body ? { ok: false, status: 422, body: '{}' } : undefined,
    });
    cleanups.push(() => rejected.adapter.dispose());
    await expect(rejected.start()).rejects.toThrow(/422/);
  });

  it('OpenCode：权限拒绝应答失败 → 取消回合并阻断后续断言', async () => {
    const session = createFakeOpencodeSession({
      readOnly: true,
      permissionMode: 'yolo',
      respond: (path) => (path.includes('/permission/per-fail/reply') ? { ok: false, status: 500, body: '{}' } : undefined),
    });
    cleanups.push(() => session.adapter.dispose());
    await session.start();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
    const cancelSpy = vi.spyOn(session.adapter, 'cancel').mockResolvedValue(undefined);
    session.pushSse('permission.asked', { sessionID: 's1', id: 'per-fail', action: 'edit', resources: ['a.ts'] });
    await wait(40);
    expect(cancelSpy).toHaveBeenCalled();
    const att = await session.adapter.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(att.detail).toBe('interaction-settlement-failed');
    expect(of(session.events, 'permission.request')).toHaveLength(0);
    cancelSpy.mockRestore();
  });

  it('DSH：只读审批应答失败 → 取消回合并阻断后续断言', async () => {
    const session = createFakeDshSession({ readOnly: true, permissionMode: 'yolo' });
    cleanups.push(() => session.dispose());
    await session.start();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
    vi.spyOn(session.host, 'respondEvent').mockResolvedValue({ ok: false, reason: 'down' });
    const cancelSpy = vi.spyOn(session.adapter, 'cancel').mockResolvedValue(undefined);
    session.pushNormalized({
      kind: 'approvalRequested',
      sessionId: 'app-ses1',
      eventId: 'evt-ro-fail',
      toolName: 'bash',
    });
    await wait(40);
    expect(cancelSpy).toHaveBeenCalled();
    const att = await session.adapter.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(att.detail).toBe('interaction-settlement-failed');
    expect(of(session.events, 'permission.request')).toHaveLength(0);
    cancelSpy.mockRestore();
  });

  it('DSH：只读 Sidechat 接入共享 MCP 桥接时执行零挂载负向断言（非零残留或 RPC 失败一律 fail-closed）', async () => {
    let managedCount = 0;
    let failSync = false;
    const router = new SessionMcpRouter();
    const session = createFakeDshSession({
      readOnly: true,
      permissionMode: 'yolo',
      mcpSession: {
        cyberslotsSessionId: 'cs-ro-dsh',
        adapterEpoch: 0,
        router,
        gateway: {
          origin: 'http://127.0.0.1:41234',
          ensure: async () => 'http://127.0.0.1:41234',
          listRegisteredServers: () => [],
        },
        resolveAccess: () => ({
          role: 'sidechat',
          readOnly: true,
          allowedBuiltinIds: new Set(),
          allowedBuiltinServers: new Set(),
          externalEntries: [],
          revision: 'ro',
        }),
        isBridgeReady: () => true,
      },
      onRpc: (endpoint, payload) => {
        if (!endpoint.includes('csMcp/syncSession')) return undefined;
        const args = (payload as { args?: { servers?: unknown[] } })?.args;
        expect(args?.servers).toEqual([]);
        if (failSync) return { ok: false, error: { code: 'internal', message: 'bridge error' } };
        return {
          ok: true,
          value: {
            ok: true,
            deferred: false,
            revision: 'read-only-assert',
            mounted: managedCount > 0 ? ['leaked'] : [],
            pending: [],
            failed: [],
            conflicts: [],
            negativeAssertions: {
              managedCount,
              mountedServers: managedCount > 0 ? ['leaked'] : [],
              isEngineChild: false,
            },
          },
        };
      },
    });
    cleanups.push(() => session.dispose());
    await session.start();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    managedCount = 1;
    const leaked = await session.adapter.assertReadOnlyEnforced();
    expect(leaked.active).toBe(false);
    expect(leaked.detail).toContain('leaked');

    managedCount = 0;
    failSync = true;
    const failed = await session.adapter.assertReadOnlyEnforced();
    expect(failed.active).toBe(false);
    expect(failed.detail).toContain('mcp-readonly-assert-failed');
  });

  it('OMP：--no-tools 读白名单 + always-ask；L2 审批在 upsert 前 Deny 秒拒；工具面断言', async () => {
    const make = (tools: string[]) =>
      createFakeOmpSession({
        readOnly: true,
        permissionMode: 'yolo',
        onRequest: (cmd) => {
          if (cmd.type === 'get_state') {
            return {
              success: true,
              data: {
                sessionId: 'omp-ses-1',
                sessionFile: '/tmp/omp-ses-1.jsonl',
                thinkingLevel: 'medium',
                dumpTools: tools.map((name) => ({ name })),
              },
            };
          }
          if (cmd.type === 'get_available_models') {
            return { success: true, data: { models: [{ provider: 'wb', id: 'm1', name: 'M1', contextWindow: 128_000 }] } };
          }
          if (cmd.type === 'get_commands') return { success: true, data: { commands: [] } };
          return { success: true, data: {} };
        },
      });
    const session = make(['read', 'grep', 'glob', 'web_search', 'ask']);
    cleanups.push(() => session.dispose());
    await session.start();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    session.emitFrame({
      type: 'extension_ui_request',
      id: 'omp-ro-1',
      method: 'select',
      title: 'Allow tool: bash\nCommand: touch x',
      options: ['Approve', 'Deny'],
    });
    await wait();
    expect(session.sent).toContainEqual({ type: 'extension_ui_response', id: 'omp-ro-1', value: 'Deny' });
    expect(of(session.events, 'permission.request')).toHaveLength(0);
    expect(of(session.events, 'session.status').some((e) => e.status === 'awaiting')).toBe(false);

    session.emitFrame({
      type: 'extension_ui_request',
      id: 'omp-ro-read',
      method: 'select',
      title: 'Allow tool: read\nPath: a.ts',
      options: ['Approve', 'Deny'],
    });
    await wait();
    expect(session.sent).toContainEqual({ type: 'extension_ui_response', id: 'omp-ro-read', value: 'Approve' });
    expect(of(session.events, 'permission.request')).toHaveLength(0);

    const drifted = make(['read', 'bash', 'eval']);
    cleanups.push(() => drifted.dispose());
    await drifted.start();
    const att = await drifted.adapter.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(att.detail).toContain('denied');
  });

  it('Pi：读白名单 + 无 MCP/扩展；版本不可证回落全关工具；断言 toolMode 透出', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-pi-ro-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const make = (probeVersion: string) => {
      const channel = new FakePiChannel();
      const events: EngineEvent[] = [];
      const adapter = new PiAdapter(
        {
          cwd: dir,
          sessionDir: dir,
          permissionMode: 'yolo',
          readOnly: true,
          turnTimeoutMin: 0,
          probeVersion: () => probeVersion,
          createChannel: (opts) => channel.attach(opts),
          resolveSpawn: (args) => ({ command: 'pi', args }),
        },
        (e) => events.push(e),
      );
      cleanups.push(() => adapter.dispose());
      return { adapter, channel };
    };
    const allow = make('1.10.0');
    await allow.adapter.start();
    const args = allow.channel.transportOptions!.args;
    expect(args).toEqual(expect.arrayContaining(['--tools', 'read,grep,find,ls', '--no-mcp', '--no-extensions', '--no-skills']));
    expect(args).not.toContain('--no-tools');
    expect(String(args[args.indexOf('--append-system-prompt') + 1])).toContain('只读问答分支');
    expect(await allow.adapter.assertReadOnlyEnforced()).toMatchObject({ active: true, toolMode: 'read-only-tools' });
    const cancelSpy = vi.spyOn(allow.adapter, 'cancel').mockResolvedValue(undefined);
    allow.channel.emit({ type: 'message_start', message: { role: 'system', toolsAdded: [{ name: 'bash' }] } });
    await wait();
    expect(cancelSpy).toHaveBeenCalled();
    expect((await allow.adapter.assertReadOnlyEnforced()).active).toBe(false);
    cancelSpy.mockRestore();

    const fallback = make('1.6.0');
    await fallback.adapter.start();
    const fbArgs = fallback.channel.transportOptions!.args;
    expect(fbArgs).toEqual(expect.arrayContaining(['--no-tools', '--no-mcp', '--no-extensions', '--no-skills']));
    expect(fbArgs).not.toContain('--tools');
    expect(await fallback.adapter.assertReadOnlyEnforced()).toMatchObject({ active: true, toolMode: 'tools-disabled' });
  });

  it('Pi：未观察到实际工具面 → 断言失败阻断 prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-pi-ro-missing-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const channel = new FakePiChannel();
    channel.autoReadOnlyHandshake = false;
    const adapter = new PiAdapter(
      {
        cwd: dir,
        sessionDir: dir,
        permissionMode: 'yolo',
        readOnly: true,
        turnTimeoutMin: 0,
        probeVersion: () => '1.10.0',
        readOnlyToolFaceTimeoutMs: 30,
        createChannel: (opts) => channel.attach(opts),
        resolveSpawn: (args) => ({ command: 'pi', args }),
      },
      () => undefined,
    );
    cleanups.push(() => adapter.dispose());
    await adapter.start();
    const att = await adapter.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(att.detail).toBe('tool-face-missing');
  });

  it('DSH：/permission read-only fail-closed；审批瀑布秒拒；配置被拒阻断启动', async () => {
    const session = createFakeDshSession({ readOnly: true, permissionMode: 'yolo' });
    cleanups.push(() => session.dispose());
    await session.start();
    const permCalls = session.rpcCalls.filter((c) => c.endpoint.includes('commands/execute'));
    const lines = permCalls.map((c) => String((c.payload.args as Record<string, unknown> | undefined)?.line ?? ''));
    expect(lines).toContain('/permission read-only');
    expect(lines).toContain('/plan off');
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    session.pushNormalized({
      kind: 'approvalRequested',
      sessionId: 'app-ses1',
      eventId: 'evt-ro-1',
      toolName: 'bash',
    });
    await wait();
    expect(session.host.responded).toContainEqual({
      eventId: 'evt-ro-1',
      outcome: { kind: 'result', value: 'rejected' },
    });
    expect(of(session.events, 'permission.request')).toHaveLength(0);
    expect(of(session.events, 'session.status').some((e) => e.status === 'awaiting')).toBe(false);

    session.pushNormalized({
      kind: 'approvalRequested',
      sessionId: 'app-ses1',
      eventId: 'evt-ro-read',
      toolName: 'read',
    });
    await wait();
    expect(session.host.responded).toContainEqual({
      eventId: 'evt-ro-read',
      outcome: { kind: 'result', value: 'allowed-once' },
    });
    expect(of(session.events, 'permission.request')).toHaveLength(0);

    const rejected = createFakeDshSession({
      readOnly: true,
      onRpc: (endpoint, payload) => {
        if (endpoint.includes('commands/execute')) {
          const line = String((payload.args as Record<string, unknown> | undefined)?.line ?? '');
          if (line === '/permission read-only') {
            return { ok: false, error: { code: 'permission/denied', message: 'read-only preset unavailable' } };
          }
        }
        return undefined;
      },
    });
    cleanups.push(() => rejected.dispose());
    await expect(rejected.start()).rejects.toThrow();
  });

  it('DSH：缺少 preset 投影回显 → 启动 fail-closed；继承 plan=true 先 /plan off 并核验', async () => {
    const missingEcho = createFakeDshSession({
      readOnly: true,
      onRpc: (endpoint) => {
        if (endpoint.includes('session/projections')) {
          return { ok: true, value: { asOfSeq: 1, values: { permissions: { currentValue: 'workspace-write' }, plan: { active: false } } } };
        }
        return undefined;
      },
    });
    cleanups.push(() => missingEcho.dispose());
    await expect(missingEcho.start()).rejects.toThrow(/投影|projection/i);

    const inheritedPlan = createFakeDshSession({ readOnly: true, initialReadOnlyPlanActive: true });
    cleanups.push(() => inheritedPlan.dispose());
    await inheritedPlan.start();
    const planOff = inheritedPlan.rpcCalls.find((c) => {
      if (!c.endpoint.includes('commands/execute')) return false;
      return String((c.payload.args as Record<string, unknown> | undefined)?.line ?? '') === '/plan off';
    });
    expect(planOff).toBeTruthy();
    expect((await inheritedPlan.adapter.assertReadOnlyEnforced()).active).toBe(true);
  });

  it('Kimi：独立会话锁 manual + plan_mode:false；审批秒拒；初始化滞后回声不误报、断言后漂移阻断', async () => {
    const session = createFakeKimiSession({ readOnly: true, permissionMode: 'yolo', planMode: true });
    cleanups.push(() => session.dispose());
    await session.start();
    const lock = session.calls.find(
      (c) => c.method === 'POST' && c.path === '/sessions/sess-1/profile' &&
        (c.body?.agent_config as Record<string, unknown> | undefined)?.permission_mode === 'manual' &&
        (c.body?.agent_config as Record<string, unknown> | undefined)?.plan_mode === false,
    );
    expect(lock).toBeTruthy();
    const created = session.calls.find((c) => c.method === 'POST' && c.path === '/sessions');
    expect((created?.body?.agent_config as Record<string, unknown> | undefined)).toMatchObject({
      permission_mode: 'manual',
      plan_mode: false,
    });
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    await session.pushInteraction({
      interactionId: 'int-ro-1',
      kind: 'approval',
      request: { tool_name: 'bash', action: 'exec' },
    });
    await wait(30);
    const reply = session.calls.find((c) => c.method === 'POST' && c.path === '/sessions/sess-1/interactions/int-ro-1');
    expect(reply?.body).toMatchObject({ kind: 'approval', decision: 'rejected' });
    expect(of(session.events, 'permission.request')).toHaveLength(0);

    await session.pushInteraction({
      interactionId: 'int-ro-read',
      kind: 'approval',
      request: { tool_name: 'Read', action: 'read file' },
    });
    await wait(30);
    const readReply = session.calls.find((c) => c.method === 'POST' && c.path === '/sessions/sess-1/interactions/int-ro-read');
    expect(readReply?.body).toMatchObject({ kind: 'approval', decision: 'approved' });
    expect(of(session.events, 'permission.request')).toHaveLength(0);

    await session.pushAgentFeed({ permission_mode: 'auto', plan_mode: true });
    await wait(30);
    expect(of(session.events, 'modes.update').some((e) => e.current !== 'default' || e.planMode === true)).toBe(true);
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(false);
  });

  it('Kimi：profile 回执缺失/不符启动即拒绝', async () => {
    for (const bad of [{}, { agent: { permission_mode: 'manual', plan_mode: true } }]) {
      const session = createFakeKimiSession({
        readOnly: true,
        onRest: (method, path) => (method === 'POST' && path === '/sessions/sess-1/profile' ? bad : undefined),
      });
      cleanups.push(() => session.dispose());
      await expect(session.start()).rejects.toThrow(/profile/i);
    }
  });

  it('Kimi：首个断言前的滞后回声不误判漂移；重连换代后重新锁定 profile', async () => {
    const session = createFakeKimiSession({ readOnly: true, permissionMode: 'yolo' });
    cleanups.push(() => session.dispose());
    await session.start();
    await session.pushAgentFeed({ permission_mode: 'auto', plan_mode: true });
    await wait(30);
    expect(of(session.events, 'modes.update').some((e) => e.current !== 'default' || e.planMode === true)).toBe(false);
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    const wsClient: { host: { onGenerationChanged(): void } } = Reflect.get(session.adapter, 'wsClient');
    const wsHost = wsClient.host;
    const before = session.calls.filter((c) => c.method === 'POST' && c.path === '/sessions/sess-1/profile').length;
    wsHost.onGenerationChanged();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
    const after = session.calls.filter((c) => c.method === 'POST' && c.path === '/sessions/sess-1/profile').length;
    expect(after).toBeGreaterThan(before);
  });

  it('Kimi：原生 fork yolo 会话在断言生效后收到滞后低版本 yolo/plan 回声不漂移；高版本真漂移仍阻断', async () => {
    let rev = 199;
    const session = createFakeKimiSession({
      readOnly: true,
      sessionId: 'forked-yolo',
      resumeSessionId: 'forked-yolo',
      modelId: 'kimi-k2',
      onRest: (method, path, body) => {
        if (method === 'GET' && path === '/sessions/forked-yolo') {
          return {
            id: 'forked-yolo',
            agent_config: { model: 'kimi-old', permission_mode: 'yolo', plan_mode: true },
          };
        }
        if (method === 'POST' && path === '/sessions/forked-yolo/profile') {
          rev += 1;
          const cfg = (body?.agent_config as Record<string, unknown> | undefined) ?? {};
          return {
            session: { id: 'forked-yolo' },
            agent: {
              ...(cfg.permission_mode === 'manual' ? { permission_mode: 'manual', plan_mode: false } : {}),
              profile_revision: rev,
            },
          };
        }
        return undefined;
      },
    });
    cleanups.push(() => session.dispose());
    await session.start();

    const firstLockIdx = session.calls.findIndex(
      (c) =>
        c.method === 'POST' &&
        c.path === '/sessions/forked-yolo/profile' &&
        (c.body?.agent_config as Record<string, unknown> | undefined)?.permission_mode === 'manual',
    );
    const modelIdx = session.calls.findIndex(
      (c) =>
        c.method === 'POST' &&
        c.path === '/sessions/forked-yolo/profile' &&
        (c.body?.agent_config as Record<string, unknown> | undefined)?.model === 'kimi-k2',
    );
    expect(firstLockIdx).toBeGreaterThanOrEqual(0);
    expect(modelIdx).toBeGreaterThan(firstLockIdx);

    // 模拟 ready 阶段完成只读断言（readOnlyProfileApplied = true, readOnlyLockedRevision >= 200）
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    // 断言生效 8ms 后迟到的锁定前 yolo/plan 回声（profile_revision < locked）及随后 refreshStatus：不触发漂移
    await session.pushAgentFeed({ permission_mode: 'yolo', plan_mode: true, profile_revision: 100 });
    await Reflect.get(session.adapter, 'refreshStatus').call(session.adapter);
    await wait(30);
    expect(of(session.events, 'modes.update').some((e) => e.current !== 'default' || e.planMode === true)).toBe(false);
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    // 真实运行期再次切到 yolo（profile_revision >= locked）：fail-closed 阻断
    await session.pushAgentFeed({ permission_mode: 'yolo', plan_mode: false, profile_revision: 300 });
    await wait(30);
    expect(of(session.events, 'modes.update').some((e) => e.current === 'yolo')).toBe(true);
    const afterDrift = await session.adapter.assertReadOnlyEnforced();
    expect(afterDrift.active).toBe(false);
    expect(afterDrift.detail).toBe('profile-drift');
  });

  it('Kimi：只读自动应答 POST 失败 → 清挂起、取消回合并 fail-closed', async () => {
    const session = createFakeKimiSession({
      readOnly: true,
      onRest: (method, path) => {
        if (method === 'POST' && path === '/sessions/sess-1/interactions/int-fail') throw new Error('network down');
        return undefined;
      },
    });
    cleanups.push(() => session.dispose());
    await session.start();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
    const cancelSpy = vi.spyOn(session.adapter, 'cancel').mockResolvedValue(undefined);
    await session.pushInteraction({
      interactionId: 'int-fail',
      kind: 'approval',
      request: { tool_name: 'bash', action: 'exec' },
    });
    await wait(40);
    expect(cancelSpy).toHaveBeenCalled();
    const att = await session.adapter.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(att.detail).toBe('interaction-settlement-failed');
    expect(of(session.events, 'permission.request')).toHaveLength(0);
    cancelSpy.mockRestore();
  });

  it('Antigravity：禁免审 + --sandbox + ACP mode:plan 底层围栏；权限请求秒拒；mode 缺失 fail-closed', async () => {
    const h = createAntigravityHarness({
      promptHandler: '',
      adapter: { readOnly: true, permissionMode: 'yolo', planMode: true },
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    expect((await h.adapter.assertReadOnlyEnforced()).active).toBe(true);
    const reqs = h.requests();
    const modeSet = reqs.find((r) => r.method === 'session/set_config_option' && (r.params as { configId?: string } | undefined)?.configId === 'mode');
    expect((modeSet?.params as { value?: string } | undefined)?.value).toBe('plan');
    expect(of(h.events, 'modes.update').at(-1)).toMatchObject({ current: 'default', planMode: false });
    // 请求权限：coordinator 直接返回拒绝且不出卡/不 awaiting（adapter 内部同源协调器）
    const events: EngineEvent[] = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'antigravity',
      sessionId: 'agy-ro-test',
      emit: (e) => events.push(e),
      profile: DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
    });
    const core = new AcpSessionCore<PendingPermission, SessionConfigOption>({
      toolCards: pipeline.turnKernel.toolCards,
      getCwd: () => '.',
    });
    const coordinator = new AntigravityInteractionCoordinator({
      core,
      kernel: pipeline.turnKernel,
      applyDecodeResult: (r) => pipeline.applyDecodeResult(r),
      questions: new QuestionFlowController<PendingElicitation>({ questionKernel: pipeline.question }),
      turnWatchdog: new TurnWatchdog(() => 5, () => undefined, () => undefined),
      dialectCensus: h.adapter.dialectCensus,
      getTurnId: () => 1,
      isTurnActive: () => true,
      isUnattended: () => false,
      isYolo: () => true,
      isReadOnly: () => true,
      adoptSelfResumedTurn: () => undefined,
      markTurnVisibleOutput: () => undefined,
      nextElicitationId: () => 'el-1',
      settleQuestionsOnTurnEnd: (opts) => pipeline.settleQuestionsOnTurnEnd(opts),
    });
    const deniedReq: RequestPermissionRequest = {
      sessionId: 'agy-ro-test',
      toolCall: { toolCallId: 'call-ro-1', title: 'Run bash', kind: 'execute', status: 'pending' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    };
    const response = await coordinator.onPermissionRequest(deniedReq);
    expect(response).toMatchObject({ outcome: { outcome: 'selected', optionId: 'deny' } });
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
    expect(core.pendingPermissions.size).toBe(0);
    expect(events.some((e) => e.type === 'session.status' && e.status === 'awaiting')).toBe(false);
    const readReq: RequestPermissionRequest = {
      sessionId: 'agy-ro-test',
      toolCall: { toolCallId: 'call-ro-read', title: 'Read file', kind: 'read', status: 'pending' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    };
    const readResponse = await coordinator.onPermissionRequest(readReq);
    expect(readResponse).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
    pipeline.dispose({ settleOpenTurn: false });

    const noMode = createAntigravityHarness({ promptHandler: '', omitMode: true, adapter: { readOnly: true } });
    cleanups.push(noMode.cleanup);
    await expect(noMode.adapter.start()).rejects.toThrow(/plan|权限模式|mode/i);
  });
});

describe('只读运行期权威态重读、漂移取消与标题反例回归', () => {
  it('OpenCode：断言前重新 GET 权限；运行期漂移不 PATCH 掩盖、取消回合并锁死，重连后再重断言', async () => {
    const session = createFakeOpencodeSession({ readOnly: true, permissionMode: 'yolo' });
    cleanups.push(() => session.adapter.dispose());
    await session.start();
    const create = session.calls.find((c) => c.method === 'POST' && c.path === '/api/session');
    const expected = (JSON.parse(create!.body!) as { permissions: Array<Record<string, unknown>> }).permissions;
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    session.setSessionPermissions([]);
    const cancelSpy = vi.spyOn(session.adapter, 'cancel').mockResolvedValue(undefined);
    const patchBefore = session.calls.filter((c) => c.method === 'PATCH' && c.path === '/api/session/s1').length;
    const drifted = await session.adapter.assertReadOnlyEnforced();
    expect(drifted.active).toBe(false);
    expect(drifted.detail).toBe('rules-drift');
    expect(cancelSpy).toHaveBeenCalled();
    expect(session.calls.filter((c) => c.method === 'PATCH' && c.path === '/api/session/s1').length).toBe(patchBefore);
    // 漂移锁死后即使他端恢复规则，也不得在无重连的情况下自行放行
    session.setSessionPermissions(expected);
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(false);

    // 重连换代：重置漂移态并重新 PATCH 只读规则，随后断言重新通过
    session.setGen(2);
    session.setSessionPermissions(expected);
    const ensureLive = Reflect.get(session.adapter, 'ensureLive') as () => Promise<void>;
    await ensureLive.call(session.adapter);
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
    cancelSpy.mockRestore();
  });

  it('OMP：断言前重新读取 get_state 工具面；运行期新增写工具取消回合并锁死', async () => {
    let tools = ['read', 'grep', 'glob', 'web_search', 'ask'];
    const session = createFakeOmpSession({
      readOnly: true,
      permissionMode: 'yolo',
      onRequest: (cmd) => {
        if (cmd.type === 'get_state') {
          return {
            success: true,
            data: {
              sessionId: 'omp-ro-live',
              sessionFile: '/tmp/omp-ro-live.jsonl',
              thinkingLevel: 'medium',
              dumpTools: tools.map((name) => ({ name })),
            },
          };
        }
        if (cmd.type === 'get_available_models') {
          return { success: true, data: { models: [{ provider: 'wb', id: 'm1', name: 'M1', contextWindow: 128_000 }] } };
        }
        if (cmd.type === 'get_commands') return { success: true, data: { commands: [] } };
        return { success: true, data: {} };
      },
    });
    cleanups.push(() => session.dispose());
    await session.start();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
    const readsBefore = session.requests.filter((r) => r.type === 'get_state').length;

    tools = ['read', 'bash'];
    const cancelSpy = vi.spyOn(session.adapter, 'cancel').mockResolvedValue(undefined);
    const drifted = await session.adapter.assertReadOnlyEnforced();
    expect(drifted.active).toBe(false);
    expect(drifted.detail).toContain('denied');
    expect(cancelSpy).toHaveBeenCalled();
    expect(session.requests.filter((r) => r.type === 'get_state').length).toBeGreaterThan(readsBefore);
    // 恢复工具面也不得自行解除已确认漂移
    tools = ['read'];
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(false);
    cancelSpy.mockRestore();
  });

  it('DSH：每次断言重读 session/projections；运行期改写 preset 取消回合；事件回声失效；重连重锁', async () => {
    const session = createFakeDshSession({ readOnly: true, permissionMode: 'yolo' });
    cleanups.push(() => session.dispose());
    await session.start();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
    const projectionReadsBefore = session.rpcCalls.filter((c) => c.endpoint.includes('session/projections')).length;

    session.setReadOnlyProjection({ preset: 'workspace-write', planActive: false });
    const cancelSpy = vi.spyOn(session.adapter, 'cancel').mockResolvedValue(undefined);
    const drifted = await session.adapter.assertReadOnlyEnforced();
    expect(drifted.active).toBe(false);
    expect(drifted.detail).toBe('permission-preset-drift');
    expect(cancelSpy).toHaveBeenCalled();
    expect(session.rpcCalls.filter((c) => c.endpoint.includes('session/projections')).length).toBeGreaterThan(projectionReadsBefore);
    // 漂移锁死：外部恢复 projection 也不得放行
    session.setReadOnlyProjection({ preset: 'read-only', planActive: true });
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(false);

    // 重连换代后重置并同步重锁 /permission read-only + /plan off
    session.setGen(2);
    const ensureLive = Reflect.get(session.adapter, 'ensureLive') as () => Promise<void>;
    await ensureLive.call(session.adapter);
    const modeLines = session.rpcCalls
      .filter((c) => c.endpoint.includes('commands/execute'))
      .map((c) => String((c.payload.args as Record<string, unknown> | undefined)?.line ?? ''));
    expect(modeLines).toContain('/permission read-only');
    expect(modeLines).toContain('/plan off');
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);

    // 运行期 Plan 漂移同样即取消并阻断
    session.setReadOnlyProjection({ preset: 'read-only', planActive: true });
    const planDrift = await session.adapter.assertReadOnlyEnforced();
    expect(planDrift.active).toBe(false);
    expect(planDrift.detail).toBe('plan-drift');
    cancelSpy.mockRestore();
  });

  it('DSH：permission/preset 方言回声不再被忽略，运行期回显写权限即取消回合并失效', async () => {
    const session = createFakeDshSession({ readOnly: true });
    cleanups.push(() => session.dispose());
    await session.start();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
    const cancelSpy = vi.spyOn(session.adapter, 'cancel').mockResolvedValue(undefined);
    session.pushFollowWire({
      type: 'event',
      event: { type: 'permission/preset', seq: 1, time: 1, data: { preset: 'workspace-write' } },
    });
    await wait();
    expect(cancelSpy).toHaveBeenCalled();
    expect(of(session.events, 'modes.update').at(-1)).toMatchObject({ current: 'auto' });
    const att = await session.adapter.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(att.detail).toBe('permission-preset-drift');
    cancelSpy.mockRestore();
  });

  it('DSH：断言前滞后快照回声不误杀（首订旧 permission/preset 记录仅作历史，不写漂移）', async () => {
    const session = createFakeDshSession({ readOnly: true });
    cleanups.push(() => session.dispose());
    await session.start();
    session.pushFollowWire({
      type: 'snapshot',
      cursor: 0,
      projections: { asOfSeq: 0, values: {} },
      records: [
        { type: 'event', event: { type: 'permission/preset', seq: 0, time: 1, data: { preset: 'workspace-write' } } },
        { type: 'event', event: { type: 'sandbox/mode', seq: 1, time: 2, data: { mode: 'workspace-write' } } },
      ],
      hasMore: false,
    });
    await wait();
    expect((await session.adapter.assertReadOnlyEnforced()).active).toBe(true);
  });

  it('Antigravity：Read and delete / Read and write 标题与 kind 矛盾请求拒绝，纯读仍放行', async () => {
    const h = createAntigravityHarness({
      promptHandler: '',
      adapter: { readOnly: true, permissionMode: 'yolo', planMode: true },
    });
    cleanups.push(h.cleanup);
    await h.adapter.start();
    const events: EngineEvent[] = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'antigravity',
      sessionId: 'agy-ro-title-test',
      emit: (e) => events.push(e),
      profile: DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
    });
    const core = new AcpSessionCore<PendingPermission, SessionConfigOption>({
      toolCards: pipeline.turnKernel.toolCards,
      getCwd: () => '.',
    });
    const coordinator = new AntigravityInteractionCoordinator({
      core,
      kernel: pipeline.turnKernel,
      applyDecodeResult: (r) => pipeline.applyDecodeResult(r),
      questions: new QuestionFlowController<PendingElicitation>({ questionKernel: pipeline.question }),
      turnWatchdog: new TurnWatchdog(() => 5, () => undefined, () => undefined),
      dialectCensus: h.adapter.dialectCensus,
      getTurnId: () => 1,
      isTurnActive: () => true,
      isUnattended: () => false,
      isYolo: () => true,
      isReadOnly: () => true,
      adoptSelfResumedTurn: () => undefined,
      markTurnVisibleOutput: () => undefined,
      nextElicitationId: () => 'el-1',
      settleQuestionsOnTurnEnd: (opts) => pipeline.settleQuestionsOnTurnEnd(opts),
    });
    const options: RequestPermissionRequest['options'] = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ];
    const makeReq = (toolCall: RequestPermissionRequest['toolCall']): RequestPermissionRequest => ({
      sessionId: 'agy-ro-title-test',
      toolCall,
      options,
    });
    for (const toolCall of [
      { toolCallId: 'c1', title: 'Read and delete /tmp/a', kind: 'read', status: 'pending' },
      { toolCallId: 'c2', title: 'Read and write files', kind: 'read', status: 'pending' },
      { toolCallId: 'c3', title: 'Read file', kind: 'execute', status: 'pending' },
    ] as RequestPermissionRequest['toolCall'][]) {
      const res = await coordinator.onPermissionRequest(makeReq(toolCall));
      expect(res, toolCall.toolCallId).toMatchObject({ outcome: { outcome: 'selected', optionId: 'deny' } });
    }
    const allowRes = await coordinator.onPermissionRequest(
      makeReq({ toolCallId: 'c4', title: 'Read file', kind: 'read', status: 'pending' }),
    );
    expect(allowRes).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } });
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
    pipeline.dispose({ settleOpenTurn: false });
  });
});
