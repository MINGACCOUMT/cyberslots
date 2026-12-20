import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import type { BuiltinMcpGatewayServer } from '../../infra/mcpLoopback';
import type { SessionMcpAccessSnapshot } from '../mcp/sessionMcpAccess';
import { SessionMcpRouter } from '../mcp/SessionMcpRouter';
import { DshMcpSessionController } from './dshMcpSession';

function rpcOk(rpcId: string, value: unknown): Response {
  return new Response(
    JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function rpcErr(rpcId: string, code: string, message: string): Response {
  return new Response(
    JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { code, message } } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function fakeBuiltin(id: string, serverName: string): BuiltinMcpGatewayServer {
  return {
    id,
    serverName,
    scope: 'browser',
    callTimeoutMs: 120_000,
    maxBodyBytes: 1024 * 1024,
    listTools: () => [],
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DshMcpSessionController', () => {
  it('prebindCandidate / unbindCandidate 正确管理候选路由与预下发，失败候选即时撤销', async () => {
    const syncCalls: Array<{ sessionId: string; servers: unknown[] }> = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as {
        rpcId: string;
        method: string;
        payload: { args: { sessionId: string; servers: unknown[] } };
      };
      syncCalls.push({ sessionId: req.payload.args.sessionId, servers: req.payload.args.servers });
      return rpcOk(req.rpcId, {
        ok: true,
        deferred: true,
        revision: 'r',
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      });
    });

    const router = new SessionMcpRouter();
    router.issueHostToken('dsh', 1);
    const ctrl = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-1',
      adapterEpoch: 0,
      router,
      gateway: {
        origin: 'http://127.0.0.1:41234',
        ensure: async () => 'http://127.0.0.1:41234',
        listRegisteredServers: () => [fakeBuiltin('browser', BUILTIN_MCP_SERVER_NAMES.browser)],
      },
      resolveAccess: () => ({
        role: 'root',
        readOnly: false,
        allowedBuiltinIds: new Set(['browser']),
        allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.browser]),
        externalEntries: [],
        language: 'zh',
        revision: 'rev-1',
      }),
      isBridgeReady: () => true,
    });

    const conn = { origin: 'http://127.0.0.1:3080', cookie: 'dsh-auth=ok' };
    await ctrl.prebindCandidate({
      hostGen: 1,
      candidateSessionId: 'cand-1',
      conn,
      cwd: '/repo',
      permissionMode: 'default',
    });
    expect(router.bindingFor('dsh', 1, 'cand-1')?.cyberslotsSessionId).toBe('cs-1');
    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0]!.sessionId).toBe('cand-1');
    expect(syncCalls[0]!.servers).toHaveLength(1);

    ctrl.unbindCandidate(1, 'cand-1', conn);
    expect(router.bindingFor('dsh', 1, 'cand-1')).toBeUndefined();
    await vi.waitFor(() => {
      expect(syncCalls).toHaveLength(2);
    });
    expect(syncCalls[1]).toEqual({ sessionId: 'cand-1', servers: [] });
  });

  it('syncLiveAccess 立即更新 Router 并 abort 被撤内置在途调用，RPC 失败保留 pendingLiveSync 并在重试成功后清零', async () => {
    let failNext = true;
    const syncPayloads: Array<{ revision: string; servers: unknown[] }> = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as {
        rpcId: string;
        payload: { args: { revision: string; servers: unknown[] } };
      };
      syncPayloads.push({ revision: req.payload.args.revision, servers: req.payload.args.servers });
      if (failNext) {
        failNext = false;
        return rpcErr(req.rpcId, 'gateway/internal', 'transient error');
      }
      return rpcOk(req.rpcId, {
        ok: true,
        deferred: false,
        revision: req.payload.args.revision,
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      });
    });

    const router = new SessionMcpRouter();
    const token = router.issueHostToken('dsh', 2);
    let browserAllowed = true;
    const ctrl = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-2',
      adapterEpoch: 1,
      router,
      gateway: {
        origin: 'http://127.0.0.1:41234',
        ensure: async () => 'http://127.0.0.1:41234',
        listRegisteredServers: () => [fakeBuiltin('browser', BUILTIN_MCP_SERVER_NAMES.browser)],
      },
      resolveAccess: (): SessionMcpAccessSnapshot => ({
        role: 'root',
        readOnly: false,
        allowedBuiltinIds: browserAllowed ? new Set(['browser']) : new Set(),
        allowedBuiltinServers: browserAllowed ? new Set([BUILTIN_MCP_SERVER_NAMES.browser]) : new Set(),
        externalEntries: [],
        language: 'zh',
        revision: browserAllowed ? 'r-on' : 'r-off',
      }),
      isBridgeReady: () => true,
    });

    ctrl.registerBinding(2, 'dsh-s2');
    const inFlight = router.beginCall({
      engine: 'dsh',
      token,
      claimedEngineSessionId: 'dsh-s2',
      serverName: BUILTIN_MCP_SERVER_NAMES.browser,
    });
    expect(inFlight.ok).toBe(true);

    // 关闭浏览器：即使 RPC 失败，Router 也必须已同步撤销并 abort 在途调用
    browserAllowed = false;
    const conn = { origin: 'http://127.0.0.1:3080', cookie: 'dsh-auth=ok' };
    await expect(
      ctrl.syncLiveAccess({
        hostGen: 2,
        engineSessionId: 'dsh-s2',
        getConn: () => conn,
        cwd: '/repo',
        permissionMode: 'default',
        isDisposed: () => false,
      }),
    ).rejects.toThrow(/transient error/);

    expect(inFlight.ok && inFlight.controller.signal.aborted).toBe(true);
    expect(ctrl.hasPendingSync()).toBe(true);

    // 重试成功 → pendingLiveSync 清零；同签名二次调用跳过冗余 RPC
    await ctrl.syncLiveAccess({
      hostGen: 2,
      engineSessionId: 'dsh-s2',
      getConn: () => conn,
      cwd: '/repo',
      permissionMode: 'default',
      isDisposed: () => false,
    });
    expect(ctrl.hasPendingSync()).toBe(false);
    expect(syncPayloads).toHaveLength(2);

    await ctrl.syncLiveAccess({
      hostGen: 2,
      engineSessionId: 'dsh-s2',
      getConn: () => conn,
      cwd: '/repo',
      permissionMode: 'default',
      isDisposed: () => false,
    });
    expect(syncPayloads).toHaveLength(2);
  });

  it('verifyReadOnlyZeroManaged 在桥接未就绪时放行，就绪时严格校验 managedCount===0（非零或 RPC 失败均 fail-closed）', async () => {
    let mode: 'zero' | 'nonzero' | 'err' = 'zero';
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as { rpcId: string };
      if (mode === 'err') return rpcErr(req.rpcId, 'internal', 'down');
      if (mode === 'nonzero') {
        return rpcOk(req.rpcId, {
          ok: true,
          deferred: false,
          revision: 'read-only-assert',
          mounted: ['leaked'],
          pending: [],
          failed: [],
          conflicts: [],
          negativeAssertions: { managedCount: 1, mountedServers: ['leaked'], isEngineChild: false },
        });
      }
      return rpcOk(req.rpcId, {
        ok: true,
        deferred: false,
        revision: 'read-only-assert',
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      });
    });

    const router = new SessionMcpRouter();
    let bridgeReady = false;
    const ctrl = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-ro',
      adapterEpoch: 0,
      router,
      gateway: {
        origin: '',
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
      isBridgeReady: () => bridgeReady,
    });
    const conn = { origin: 'http://127.0.0.1:3080', cookie: 'dsh-auth=ok' };

    await expect(ctrl.verifyReadOnlyZeroManaged({ hostGen: 1, engineSessionId: 'ro-1', getConn: () => conn })).resolves.toEqual({ ok: true });

    bridgeReady = true;
    await expect(ctrl.verifyReadOnlyZeroManaged({ hostGen: 1, engineSessionId: 'ro-1', getConn: () => conn })).resolves.toEqual({ ok: true });

    mode = 'nonzero';
    const leaked = await ctrl.verifyReadOnlyZeroManaged({ hostGen: 1, engineSessionId: 'ro-1', getConn: () => conn });
    expect(leaked.ok).toBe(false);
    expect(leaked.detail).toContain('leaked');

    mode = 'err';
    const failed = await ctrl.verifyReadOnlyZeroManaged({ hostGen: 1, engineSessionId: 'ro-1', getConn: () => conn });
    expect(failed.ok).toBe(false);
    expect(failed.detail).toContain('mcp-readonly-assert-failed');
  });

  it('prebindCandidate 命中缓存跳过重复首同步；unbindCandidate 串行排在 syncChain 上且清签名；retire 发送空清单；verifyReadOnlyZeroManaged 拦截错代与清签名', async () => {
    const events: Array<{ revision: string; sessionId: string; servers: number }> = [];
    let releaseFirstCleanup!: () => void;
    const firstCleanupStarted = new Promise<void>((resolve) => {
      releaseFirstCleanup = resolve;
    });
    let allowCleanupFinish!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      allowCleanupFinish = resolve;
    });

    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as {
        rpcId: string;
        payload: { args: { revision: string; sessionId: string; servers: unknown[] } };
      };
      const { revision, sessionId, servers } = req.payload.args;
      events.push({ revision, sessionId, servers: servers.length });
      if (revision === 'cleanup') {
        releaseFirstCleanup();
        await cleanupGate;
      }
      return rpcOk(req.rpcId, {
        ok: true,
        deferred: false,
        revision,
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      });
    });

    const router = new SessionMcpRouter();
    router.issueHostToken('dsh', 3);
    const ctrl = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-serial',
      adapterEpoch: 2,
      router,
      gateway: {
        origin: 'http://127.0.0.1:41234',
        ensure: async () => 'http://127.0.0.1:41234',
        listRegisteredServers: () => [fakeBuiltin('browser', BUILTIN_MCP_SERVER_NAMES.browser)],
      },
      resolveAccess: () => ({
        role: 'root',
        readOnly: false,
        allowedBuiltinIds: new Set(['browser']),
        allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.browser]),
        externalEntries: [],
        language: 'zh',
        revision: 'rev-s',
      }),
      isBridgeReady: () => true,
    });
    const conn = { origin: 'http://127.0.0.1:3080', cookie: 'dsh-auth=ok' };

    // P2-5: prebind 成功后立即 syncLiveAccess 命中缓存，不发重复全量 RPC
    await ctrl.prebindCandidate({ hostGen: 3, candidateSessionId: 'same-id', conn, cwd: '/repo', permissionMode: 'default' });
    expect(events).toHaveLength(1);
    await ctrl.syncLiveAccess({ hostGen: 3, engineSessionId: 'same-id', getConn: () => conn, cwd: '/repo', permissionMode: 'default', isDisposed: () => false });
    expect(events).toHaveLength(1);

    // P1-4: unbindCandidate cleanup 阻塞期间，后续同 id syncLiveAccess 必须排队在其后，不会被乱序覆盖
    ctrl.unbindCandidate(3, 'same-id', conn);
    const retrySync = ctrl.syncLiveAccess({
      hostGen: 3,
      engineSessionId: 'same-id',
      getConn: () => conn,
      cwd: '/repo',
      permissionMode: 'default',
      isDisposed: () => false,
    });
    await firstCleanupStarted;
    expect(events).toHaveLength(2);
    expect(events[1]?.revision).toBe('cleanup');
    const prebindRev = events[0]!.revision;
    allowCleanupFinish();
    await retrySync;
    expect(events.map((e) => `${e.revision}:${e.servers}`)).toEqual([
      `${prebindRev}:1`,
      'cleanup:0',
      `${prebindRev}:1`,
    ]);

    // P0-1: currentHostGen 不一致时立即返回 not-live，不发错代 RPC
    const beforeStale = events.length;
    await expect(
      ctrl.verifyReadOnlyZeroManaged({ hostGen: 2, currentHostGen: 3, engineSessionId: 'same-id', getConn: () => conn }),
    ).resolves.toEqual({ ok: false, detail: 'mcp-readonly-not-live' });
    expect(events).toHaveLength(beforeStale);

    // P1-5: verifyReadOnlyZeroManaged 清除签名缓存且缺绑定时补登记零权限绑定
    router.retireSession({ engine: 'dsh', hostGen: 3, engineSessionId: 'same-id' });
    await expect(
      ctrl.verifyReadOnlyZeroManaged({ hostGen: 3, currentHostGen: 3, engineSessionId: 'same-id', getConn: () => conn }),
    ).resolves.toEqual({ ok: true });
    expect(router.bindingFor('dsh', 3, 'same-id')?.allowedBuiltinServers.size).toBe(0);
    await ctrl.syncLiveAccess({
      hostGen: 3,
      engineSessionId: 'same-id',
      getConn: () => conn,
      cwd: '/repo',
      permissionMode: 'default',
      isDisposed: () => false,
    });
    expect(events.at(-1)?.servers).toBe(1);

    // P1-1: retire 同代活跃时串行发空清单清空桥接 desired
    ctrl.retire(3, { engineSessionId: 'same-id', conn, permanent: true });
    await vi.waitFor(() => {
      expect(events.at(-1)).toEqual({ revision: 'retire', sessionId: 'same-id', servers: 0 });
    });

    // P1-6: permanent retire 后，syncLiveAccess / verifyReadOnlyZeroManaged 不得复活 Router 绑定
    const countAfterRetire = events.length;
    await expect(
      ctrl.syncLiveAccess({
        hostGen: 3,
        getHostGen: () => 3,
        engineSessionId: 'same-id',
        getConn: () => conn,
        cwd: '/repo',
        permissionMode: 'default',
        isDisposed: () => false,
      }),
    ).resolves.toBeUndefined();
    await expect(
      ctrl.verifyReadOnlyZeroManaged({
        hostGen: 3,
        getHostGen: () => 3,
        engineSessionId: 'same-id',
        getConn: () => conn,
        isDisposed: () => false,
      }),
    ).resolves.toEqual({ ok: false, detail: 'mcp-readonly-not-live' });
    expect(router.bindingFor('dsh', 3, 'same-id')).toBeUndefined();
    expect(events).toHaveLength(countAfterRetire);
  });

  it('syncLiveAccess 在 isDisposed=true 或 stale hostGen 时绝不触碰 Router；resp.failed 非空时保留 pendingLiveSync', async () => {
    let returnFailed = true;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as { rpcId: string; payload: { args: { revision: string } } };
      return rpcOk(req.rpcId, {
        ok: true,
        deferred: false,
        revision: req.payload.args.revision,
        mounted: [],
        pending: [],
        failed: returnFailed ? [{ serverName: 'broken', error: 'down' }] : [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      });
    });

    const router = new SessionMcpRouter();
    router.issueHostToken('dsh', 4);
    const ctrl = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-guard',
      adapterEpoch: 1,
      router,
      gateway: {
        origin: 'http://127.0.0.1:41234',
        ensure: async () => 'http://127.0.0.1:41234',
        listRegisteredServers: () => [fakeBuiltin('browser', BUILTIN_MCP_SERVER_NAMES.browser)],
      },
      resolveAccess: () => ({
        role: 'root',
        readOnly: false,
        allowedBuiltinIds: new Set(['browser']),
        allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.browser]),
        externalEntries: [],
        language: 'zh',
        revision: 'r-g',
      }),
      isBridgeReady: () => true,
    });
    const conn = { origin: 'http://127.0.0.1:3080', cookie: 'dsh-auth=ok' };

    await ctrl.syncLiveAccess({ hostGen: 4, getHostGen: () => 4, engineSessionId: 'g-1', getConn: () => conn, cwd: '/repo', permissionMode: 'default', isDisposed: () => true });
    expect(router.bindingFor('dsh', 4, 'g-1')).toBeUndefined();

    await ctrl.syncLiveAccess({ hostGen: 3, getHostGen: () => 4, engineSessionId: 'g-1', getConn: () => conn, cwd: '/repo', permissionMode: 'default', isDisposed: () => false });
    expect(router.bindingFor('dsh', 3, 'g-1')).toBeUndefined();

    // resp.failed 非空 → 保留 pendingLiveSync，恢复后重发并清零
    await ctrl.syncLiveAccess({ hostGen: 4, getHostGen: () => 4, engineSessionId: 'g-1', getConn: () => conn, cwd: '/repo', permissionMode: 'default', isDisposed: () => false });
    expect(ctrl.hasPendingSync()).toBe(true);
    returnFailed = false;
    await ctrl.syncLiveAccess({ hostGen: 4, getHostGen: () => 4, engineSessionId: 'g-1', getConn: () => conn, cwd: '/repo', permissionMode: 'default', isDisposed: () => false });
    expect(ctrl.hasPendingSync()).toBe(false);
  });

  it('verifyReadOnlyZeroManaged 在 negativeAssertions 缺失/畸形或 revision/mounted/pending 异常时严格 fail-closed', async () => {
    let payload: unknown = { ok: true, deferred: false, revision: 'read-only-assert', mounted: [], pending: [], failed: [], conflicts: [] };
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as { rpcId: string };
      return rpcOk(req.rpcId, payload);
    });
    const router = new SessionMcpRouter();
    const ctrl = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-ro-shape',
      adapterEpoch: 0,
      router,
      gateway: { origin: '', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
      resolveAccess: () => ({ role: 'sidechat', readOnly: true, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'ro' }),
      isBridgeReady: () => true,
    });
    const conn = { origin: 'http://127.0.0.1:3080', cookie: 'dsh-auth=ok' };

    const missing = await ctrl.verifyReadOnlyZeroManaged({ hostGen: 1, getHostGen: () => 1, engineSessionId: 'ro-s', getConn: () => conn });
    expect(missing.ok).toBe(false);
    expect(missing.detail).toBe('mcp-readonly-assert-invalid-shape');

    payload = { ok: true, deferred: false, revision: 'read-only-assert', mounted: [], pending: [], failed: [], conflicts: [], negativeAssertions: { managedCount: '2', mountedServers: [], isEngineChild: false } };
    const badCount = await ctrl.verifyReadOnlyZeroManaged({ hostGen: 1, getHostGen: () => 1, engineSessionId: 'ro-s', getConn: () => conn });
    expect(badCount.ok).toBe(false);
    expect(badCount.detail).toBe('mcp-readonly-assert-invalid-shape');

    payload = { ok: true, deferred: false, revision: 'wrong-rev', mounted: [], pending: [], failed: [], conflicts: [], negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false } };
    const badRev = await ctrl.verifyReadOnlyZeroManaged({ hostGen: 1, getHostGen: () => 1, engineSessionId: 'ro-s', getConn: () => conn });
    expect(badRev.ok).toBe(false);

    // P2-3: 桥接未就绪时，empty engineSessionId 或 hostGen < 0 仍须 fail-closed
    const ctrlNoBridge = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-ro-nb',
      adapterEpoch: 0,
      router,
      gateway: { origin: '', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
      resolveAccess: () => ({ role: 'sidechat', readOnly: true, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'ro' }),
      isBridgeReady: () => false,
    });
    await expect(
      ctrlNoBridge.verifyReadOnlyZeroManaged({ hostGen: -1, engineSessionId: 'ro-s', getConn: () => conn }),
    ).resolves.toEqual({ ok: false, detail: 'mcp-readonly-not-live' });
    await expect(
      ctrlNoBridge.verifyReadOnlyZeroManaged({ hostGen: 1, engineSessionId: '', getConn: () => conn }),
    ).resolves.toEqual({ ok: false, detail: 'mcp-readonly-not-live' });
  });

  it('Kimi P1-1/P2：旧同步成功不得清掉新撤销脏标志、防 ABA 误命中旧签名、syncIfDirty 桥接活跃严格上抛、retireWithCandidates 本地解绑旧代候选', async () => {
    const revSent: string[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => {
      firstStarted = r;
    });
    let releaseSecond!: () => void;
    let secondStarted!: () => void;
    const secondStartedP = new Promise<void>((r) => {
      secondStarted = r;
    });
    let failNext = false;
    let callIdx = 0;

    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as {
        rpcId: string;
        payload: { args: { revision: string; servers: unknown[] } };
      };
      callIdx += 1;
      revSent.push(req.payload.args.revision);
      if (callIdx === 1) {
        firstStarted();
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      } else if (callIdx === 2) {
        secondStarted();
        await new Promise<void>((r) => {
          releaseSecond = r;
        });
      }
      if (failNext) {
        failNext = false;
        return rpcErr(req.rpcId, 'internal', 'sync failed');
      }
      return rpcOk(req.rpcId, {
        ok: true,
        deferred: false,
        revision: req.payload.args.revision,
        mounted: [],
        pending: [],
        failed: [],
        conflicts: [],
        negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
      });
    });

    const router = new SessionMcpRouter();
    router.issueHostToken('dsh', 1);
    let rev = 'rev-A';
    let bridgeReady = true;
    const ctrl = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-race',
      adapterEpoch: 0,
      router,
      gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
      resolveAccess: () => ({
        role: 'root',
        readOnly: false,
        allowedBuiltinIds: new Set(),
        allowedBuiltinServers: new Set(),
        externalEntries: [],
        language: 'zh',
        revision: rev,
      }),
      isBridgeReady: () => bridgeReady,
    });
    const conn = { origin: 'http://127.0.0.1:3080', cookie: 'dsh-auth=ok' };
    const input = { hostGen: 1, getHostGen: () => 1, engineSessionId: 'race-s', getConn: () => conn, cwd: '/repo', permissionMode: 'default' as const, isDisposed: () => false };

    // A 在途，B（撤销）入队；A 先完成不得清掉 pendingLiveSync
    const pA = ctrl.syncLiveAccess(input);
    await firstStartedP;
    rev = 'rev-B';
    const pB = ctrl.syncLiveAccess(input);
    expect(ctrl.hasPendingSync()).toBe(true);
    releaseFirst();
    await pA;
    expect(ctrl.hasPendingSync()).toBe(true);

    // B 在途期间 C（回到 rev-A）入队 → B 完成前已清缓存，C 必须真实下发防 ABA
    await secondStartedP;
    rev = 'rev-A';
    const pC = ctrl.syncLiveAccess(input);
    releaseSecond();
    await Promise.all([pB, pC]);
    expect(ctrl.hasPendingSync()).toBe(false);
    expect(revSent).toHaveLength(3);

    // syncIfDirty: 桥接活跃且 RPC 失败必须上抛；桥接未就绪则静默
    ctrl.markSyncPending();
    failNext = true;
    await expect(ctrl.syncIfDirty(input)).rejects.toThrow(/sync failed/);
    bridgeReady = false;
    await expect(ctrl.syncIfDirty(input)).resolves.toBeUndefined();

    // P2: retireWithCandidates 在宿主已换代（2 → 3）时仍本地解绑 gen-2 候选且不向 gen-3 误发 cleanup
    const router2 = new SessionMcpRouter();
    router2.issueHostToken('dsh', 2);
    const ctrl2 = new DshMcpSessionController({
      cyberslotsSessionId: 'cs-retire',
      adapterEpoch: 0,
      router: router2,
      gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
      resolveAccess: () => ({ role: 'root', readOnly: false, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'r' }),
      isBridgeReady: () => true,
    });
    const sentBefore = revSent.length;
    await ctrl2.prebindTrackedCandidate({ hostGen: 2, getHostGen: () => 2, candidateSessionId: 'cand-old', conn, cwd: '/repo', permissionMode: 'default' });
    expect(router2.bindingFor('dsh', 2, 'cand-old')).toBeDefined();
    ctrl2.retireWithCandidates({ boundGen: 1, currentHostGen: 3, sessionId: 's1', conn });
    expect(router2.bindingFor('dsh', 2, 'cand-old')).toBeUndefined();
    expect(revSent.length).toBe(sentBefore + 1);
  });
});
