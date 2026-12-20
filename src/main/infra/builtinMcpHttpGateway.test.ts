import { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionMcpRouter } from '../engine/mcp/SessionMcpRouter';
import { BuiltinMcpHttpGateway } from './builtinMcpHttpGateway';
import type { BuiltinMcpGatewayServer, McpToolCallMeta } from './mcpLoopback';

function makeServer(overrides: Partial<BuiltinMcpGatewayServer> = {}): BuiltinMcpGatewayServer {
  return {
    id: 'browser',
    serverName: 'cyberslots-browser',
    scope: 'browser',
    callTimeoutMs: 270_000,
    maxBodyBytes: 64 * 1024,
    listTools: () => [{ name: 'navigate_page', description: 'Navigate', inputSchema: { type: 'object', properties: {} } }],
    execute: async (sessionId, name, args) => ({
      content: [{ type: 'text', text: JSON.stringify({ sessionId, name, args }) }],
    }),
    ...overrides,
  };
}

describe('BuiltinMcpHttpGateway', () => {
  const gateways: BuiltinMcpHttpGateway[] = [];
  afterEach(async () => {
    for (const gw of gateways.splice(0)) {
      await gw.close();
    }
  });

  it('Streamable HTTP 握手：GET/DELETE 405、通知 202、initialize 带引擎专属 instructions、tools/list 正常返回', async () => {
    const router = new SessionMcpRouter();
    const token = router.issueHostToken('opencode', 1);
    const gw = new BuiltinMcpHttpGateway({
      router,
      renderInstructions: (id, engine) => `hint:${id}:${engine}`,
    });
    gateways.push(gw);
    gw.registerServer(makeServer());
    const origin = await gw.ensure();
    const url = `${origin}/mcp/opencode/cyberslots-browser`;

    // 无 token → 401
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401);

    // GET / DELETE → 405
    expect((await fetch(url, { method: 'GET', headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
    expect((await fetch(url, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status).toBe(405);

    // initialize → 200 + instructions
    const initRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { instructions?: string; serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe('cyberslots-browser');
    expect(initJson.result.instructions).toBe('hint:browser:opencode');

    // notifications/initialized → 202
    const notifRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // tools/list → 200
    const listRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.map((t) => t.name)).toEqual(['navigate_page']);
  });

  it('OpenCode tools/call 按 _meta["ai.opencode/sessionID"] 精确路由，未知/未授权会话 fail-closed，且外层独占 onDeliverySettled(true)', async () => {
    const router = new SessionMcpRouter();
    const token = router.issueHostToken('opencode', 1);
    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'ses_oc_1',
      adapterEpoch: 1,
      cyberslotsSessionId: 'cs_session_A',
      role: 'root',
      allowedBuiltinServers: new Set(['cyberslots-browser']),
      revision: 'r1',
    });

    const settledEvents: boolean[] = [];
    let observedCallId = '';
    const gw = new BuiltinMcpHttpGateway({ router });
    gateways.push(gw);
    gw.registerServer(
      makeServer({
        execute: async (sessionId, name, args, meta: McpToolCallMeta) => {
          observedCallId = meta.callId ?? '';
          meta.onDeliverySettled?.((ok) => settledEvents.push(ok));
          return { content: [{ type: 'text', text: `${sessionId}:${name}:${String(args.url ?? '')}` }] };
        },
      }),
    );
    const origin = await gw.ensure();
    const url = `${origin}/mcp/opencode/cyberslots-browser`;

    // 正常路由
    const okRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'navigate_page',
          arguments: '{"url":"https://example.com"}',
          _meta: { 'ai.opencode/sessionID': 'ses_oc_1' },
        },
      }),
    });
    const okJson = (await okRes.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(okJson.result.isError).toBeUndefined();
    expect(okJson.result.content[0]?.text).toBe('cs_session_A:navigate_page:https://example.com');
    expect(observedCallId).toBeTruthy();
    expect(settledEvents).toEqual([true]);

    // 未知会话 fail-closed
    const deniedRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'navigate_page',
          arguments: {},
          _meta: { 'ai.opencode/sessionID': 'ses_unknown' },
        },
      }),
    });
    const deniedJson = (await deniedRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(deniedJson.result.isError).toBe(true);
    expect(deniedJson.result.content[0]?.text).toContain('not registered');
  });

  it('客户端中途断连时 abort 下游 signal 并回调 onDeliverySettled(false)，且 close() 有界退出不卡死', async () => {
    const router = new SessionMcpRouter();
    const token = router.issueHostToken('opencode', 1);
    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'ses_wait',
      adapterEpoch: 1,
      cyberslotsSessionId: 'cs_wait',
      role: 'root',
      allowedBuiltinServers: new Set(['cyberslots-agents']),
      revision: 'r1',
    });

    const settled: boolean[] = [];
    const onAbort = vi.fn();
    let releaseWait!: () => void;
    const gw = new BuiltinMcpHttpGateway({ router, closeGraceMs: 50 });
    gateways.push(gw);
    gw.registerServer(
      makeServer({
        id: 'agents',
        serverName: 'cyberslots-agents',
        scope: 'xagent.call',
        callTimeoutMs: 3_660_000,
        execute: (_sessionId, _name, _args, meta) =>
          new Promise((resolve) => {
            meta.onDeliverySettled?.((ok) => settled.push(ok));
            meta.signal?.addEventListener('abort', () => {
              onAbort();
              resolve({ content: [{ type: 'text', text: 'cancelled' }] });
            });
            releaseWait = () => resolve({ content: [{ type: 'text', text: 'done' }] });
          }),
      }),
    );

    const origin = await gw.ensure();
    const url = `${origin}/mcp/opencode/cyberslots-agents`;
    const clientAbort = new AbortController();
    const reqPromise = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'agent_wait',
          arguments: { timeout_sec: 120 },
          _meta: { 'ai.opencode/sessionID': 'ses_wait' },
        },
      }),
      signal: clientAbort.signal,
    }).catch(() => undefined);

    // 等请求进入 execute
    await new Promise((r) => setTimeout(r, 40));
    expect(router.inFlightCount()).toBe(1);
    // 客户端断连
    clientAbort.abort();
    await reqPromise;
    await new Promise((r) => setTimeout(r, 40));
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(settled).toEqual([false]);
    expect(router.inFlightCount()).toBe(0);

    // 再发一个挂起请求测试 gw.close() 有界退出不卡死
    const hungPromise = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'agent_wait',
          arguments: { timeout_sec: 120 },
          _meta: { 'ai.opencode/sessionID': 'ses_wait' },
        },
      }),
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 40));
    const closeStart = Date.now();
    await gw.close();
    expect(Date.now() - closeStart).toBeLessThan(1_000);
    await hungPromise;
    releaseWait?.();
  });

  it('★ 真机回归：保活 HTTP 下收到 notifications/cancelled 立即 abort + 锁定 onDeliverySettled(false)，且多会话同 id 不误杀', async () => {
    const router = new SessionMcpRouter();
    const token = router.issueHostToken('opencode', 1);
    for (const [esid, csid] of [
      ['ses_a', 'cs_a'],
      ['ses_b', 'cs_b'],
    ] as const) {
      router.registerSession({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: esid,
        adapterEpoch: 1,
        cyberslotsSessionId: csid,
        role: 'root',
        allowedBuiltinServers: new Set(['cyberslots-agents']),
        revision: 'r1',
      });
    }

    const settledBySid: Record<string, boolean[]> = { cs_a: [], cs_b: [] };
    const abortedBySid: Record<string, number> = { cs_a: 0, cs_b: 0 };
    const releases = new Map<string, () => void>();
    const gw = new BuiltinMcpHttpGateway({ router });
    gateways.push(gw);
    gw.registerServer(
      makeServer({
        id: 'agents',
        serverName: 'cyberslots-agents',
        scope: 'xagent.call',
        callTimeoutMs: 3_660_000,
        execute: (csid, _name, _args, meta) =>
          new Promise((resolve) => {
            meta.onDeliverySettled?.((ok) => settledBySid[csid]!.push(ok));
            meta.signal?.addEventListener('abort', () => {
              abortedBySid[csid] = (abortedBySid[csid] ?? 0) + 1;
              resolve({ content: [{ type: 'text', text: 'cancelled' }] });
            });
            releases.set(csid, () => resolve({ content: [{ type: 'text', text: 'done' }] }));
          }),
      }),
    );

    const origin = await gw.ensure();
    const url = `${origin}/mcp/opencode/cyberslots-agents`;

    // 1) 单会话保活 POST + 独立 notifications/cancelled（模拟 OpenCode 2.6.5 用户点停止）
    const waitReq = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'agent_wait',
          arguments: { timeout_sec: 120 },
          _meta: { 'ai.opencode/sessionID': 'ses_a' },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(router.inFlightCount()).toBe(1);

    const cancelRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 42, reason: 'Tool execution interrupted' },
      }),
    });
    expect(cancelRes.status).toBe(202);

    const waitRes = await waitReq;
    const waitJson = (await waitRes.json()) as { error?: { code: number; message: string } };
    expect(waitJson.error?.code).toBe(-32800);
    expect(abortedBySid.cs_a).toBe(1);
    expect(settledBySid.cs_a).toEqual([false]);
    expect(router.inFlightCount()).toBe(0);

    // 2) 多会话并发使用相同 JSON-RPC id（无 _meta）：notifications/cancelled 不误杀；
    //    随后按 sessionID 精准 abortInFlightForSession 只取消 ses_a，ses_b 正常完成并结算 true。
    settledBySid.cs_a = [];
    abortedBySid.cs_a = 0;
    const reqA = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'agent_wait', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_a' } },
      }),
    });
    const reqB = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'agent_wait', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_b' } },
      }),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(router.inFlightCount()).toBe(2);

    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } }),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(abortedBySid.cs_a).toBe(0);
    expect(abortedBySid.cs_b).toBe(0);

    expect(router.abortInFlightForSession({ engine: 'opencode', hostGen: 1, engineSessionId: 'ses_a' })).toBe(1);
    const resA = (await (await reqA).json()) as { error?: { code: number } };
    expect(resA.error?.code).toBe(-32800);
    expect(settledBySid.cs_a).toEqual([false]);
    expect(abortedBySid.cs_b).toBe(0);

    releases.get('cs_b')?.();
    const resB = (await (await reqB).json()) as { result?: { content: Array<{ text: string }> } };
    expect(resB.result?.content[0]?.text).toBe('done');
    await new Promise((r) => setTimeout(r, 20));
    expect(settledBySid.cs_b).toEqual([true]);
  });

  it('★ P0 背压对抗：业务结果已返回、res.end 回调被延迟期间收到 notifications/cancelled，最终只能 settle(false) 且不残留追踪', async () => {
    const router = new SessionMcpRouter();
    const token = router.issueHostToken('opencode', 1);
    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'ses_bp',
      adapterEpoch: 1,
      cyberslotsSessionId: 'cs_bp',
      role: 'root',
      allowedBuiltinServers: new Set(['cyberslots-agents']),
      revision: 'r1',
    });

    const settledOutcomes: boolean[] = [];
    const gw = new BuiltinMcpHttpGateway({ router, closeGraceMs: 30 });
    gateways.push(gw);
    gw.registerServer(
      makeServer({
        id: 'agents',
        serverName: 'cyberslots-agents',
        execute: async (_sid, _tool, _args, meta) => {
          meta?.onDeliverySettled?.((ok) => settledOutcomes.push(ok));
          return { content: [{ type: 'text', text: 'xagent result payload' }] };
        },
      }),
    );

    const origin = await gw.ensure();
    const url = `${origin}/mcp/opencode/cyberslots-agents`;

    // 人为拦截 tools/call 的 res.end(json, cb)，模拟 HTTP 背压使 cb 延后触发
    const origEnd = ServerResponse.prototype.end;
    let heldEndCall: { self: ServerResponse; args: unknown[] } | undefined;
    let resolveEndIntercepted!: () => void;
    const endIntercepted = new Promise<void>((r) => {
      resolveEndIntercepted = r;
    });
    const endSpy = vi.spyOn(ServerResponse.prototype, 'end').mockImplementation(function (
      this: ServerResponse,
      ...args: unknown[]
    ) {
      const first = args[0];
      if (!heldEndCall && typeof first === 'string' && first.includes('xagent result payload')) {
        heldEndCall = { self: this, args };
        resolveEndIntercepted();
        return this;
      }
      return origEnd.apply(this, args as Parameters<ServerResponse['end']>);
    });

    try {
      const waitReq = fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 707,
          method: 'tools/call',
          params: { name: 'agent_wait', arguments: {}, _meta: { 'ai.opencode/sessionID': 'ses_bp' } },
        }),
      }).catch(() => undefined);

      await endIntercepted;
      // 响应已写出但尚未结算：Router 与撤单表必须仍在场
      expect(router.inFlightCount()).toBe(1);
      expect(settledOutcomes).toEqual([]);

      // 在 res.end 回调前到达 notifications/cancelled
      const cancelRes = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 707, _meta: { 'ai.opencode/sessionID': 'ses_bp' } },
        }),
      });
      expect(cancelRes.status).toBe(202);
      expect(settledOutcomes).toEqual([false]);
      expect(router.inFlightCount()).toBe(0);

      // 即使延迟的 res.end 随后尝试放行回调，latch 也已锁死 false，绝不二次结算为 true
      const cb = heldEndCall?.args.find((a) => typeof a === 'function') as (() => void) | undefined;
      cb?.();
      expect(settledOutcomes).toEqual([false]);
      await waitReq;
    } finally {
      endSpy.mockRestore();
    }
  });

  it('超大请求体真实返回 HTTP 413 JSON 错误并关闭连接，不影响后续正常请求', async () => {
    const router = new SessionMcpRouter();
    const token = router.issueHostToken('opencode', 1);
    const gw = new BuiltinMcpHttpGateway({ router, closeGraceMs: 30 });
    gateways.push(gw);
    gw.registerServer(
      makeServer({
        id: 'browser',
        serverName: 'cyberslots-browser',
        maxBodyBytes: 64,
        execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      }),
    );
    const origin = await gw.ensure();
    const url = `${origin}/mcp/opencode/cyberslots-browser`;

    const tooBig = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(200) } }),
    });
    expect(tooBig.status).toBe(413);
    const errJson = (await tooBig.json()) as { error?: string };
    expect(errJson.error).toContain('body too large');

    const okPing = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    expect(okPing.status).toBe(200);
  });

  it('DSH x-cyberslots-dsh-session 精确匹配 notifications/cancelled，不误杀同 requestId 的其他 DSH 会话', async () => {
    const router = new SessionMcpRouter();
    const token = router.issueHostToken('dsh', 1);
    for (const [sid, csid] of [
      ['dsh_a', 'cs_da'],
      ['dsh_b', 'cs_db'],
    ] as const) {
      router.registerSession({
        engine: 'dsh',
        hostGen: 1,
        engineSessionId: sid,
        adapterEpoch: 1,
        cyberslotsSessionId: csid,
        role: 'root',
        allowedBuiltinServers: new Set(['cyberslots-agents']),
        revision: 'r1',
      });
    }

    const settled: Record<string, boolean[]> = { cs_da: [], cs_db: [] };
    const releases = new Map<string, () => void>();
    const startedResolvers = new Map<string, () => void>();
    const startedA = new Promise<void>((r) => {
      startedResolvers.set('cs_da', r);
    });
    const startedB = new Promise<void>((r) => {
      startedResolvers.set('cs_db', r);
    });
    const gw = new BuiltinMcpHttpGateway({ router });
    gateways.push(gw);
    gw.registerServer(
      makeServer({
        id: 'agents',
        serverName: 'cyberslots-agents',
        scope: 'xagent.call',
        callTimeoutMs: 3_660_000,
        execute: (csid, _name, _args, meta) =>
          new Promise((resolve) => {
            meta.onDeliverySettled?.((ok) => settled[csid]!.push(ok));
            meta.signal?.addEventListener('abort', () => resolve({ content: [{ type: 'text', text: 'cancelled' }] }));
            releases.set(csid, () => resolve({ content: [{ type: 'text', text: 'done' }] }));
            startedResolvers.get(csid)?.();
          }),
      }),
    );

    const origin = await gw.ensure();
    const url = `${origin}/mcp/dsh/cyberslots-agents`;
    const reqA = fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-cyberslots-dsh-session': 'dsh_a',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'req-same', method: 'tools/call', params: { name: 'agent_wait', arguments: {} } }),
    });
    const reqB = fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-cyberslots-dsh-session': 'dsh_b',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'req-same', method: 'tools/call', params: { name: 'agent_wait', arguments: {} } }),
    });
    await Promise.all([startedA, startedB]);

    // P2-15: 缺 x-cyberslots-dsh-session 的 notifications/cancelled 绝不取消任何 DSH 在途调用（即使后续只剩 1 条）
    const cancelRes = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-cyberslots-dsh-session': 'dsh_a',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'req-same' } }),
    });
    expect(cancelRes.status).toBe(202);

    const resA = (await (await reqA).json()) as { error?: { code: number } };
    expect(resA.error?.code).toBe(-32800);
    expect(settled.cs_da).toEqual([false]);

    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'req-same' } }),
    });
    releases.get('cs_db')?.();
    const resB = (await (await reqB).json()) as { result?: { content: Array<{ text: string }> } };
    expect(resB.result?.content[0]?.text).toBe('done');
    await vi.waitFor(() => {
      expect(settled.cs_db).toEqual([true]);
    });

    // 跨引擎 token 隔离：opencode token 访问 /mcp/dsh/... 必须 401
    const ocToken = router.issueHostToken('opencode', 1);
    const crossEngine = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ocToken}`, 'x-cyberslots-dsh-session': 'dsh_a' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(crossEngine.status).toBe(401);

    // 缺 x-cyberslots-dsh-session header 调用 tools/call 必须 fail-closed 拒访
    const missingSid = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_wait', arguments: {} } }),
    });
    const missingSidJson = (await missingSid.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(missingSidJson.result?.isError).toBe(true);
    expect(missingSidJson.result?.content?.[0]?.text ?? '').toMatch(/session|missing/i);
  });
});
