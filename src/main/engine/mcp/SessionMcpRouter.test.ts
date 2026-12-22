import { describe, expect, it } from 'vitest';
import { SessionMcpRouter } from './SessionMcpRouter';

describe('SessionMcpRouter', () => {
  it('宿主换代轮换 token 并立即吊销旧代绑定与在途调用（P0-7 / B10）', () => {
    const router = new SessionMcpRouter();
    const tok1 = router.issueHostToken('opencode', 1);
    expect(router.validateHostToken('opencode', tok1)).toBe(1);

    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'oc_1',
      adapterEpoch: 1,
      cyberslotsSessionId: 'cs_1',
      role: 'root',
      allowedBuiltinServers: new Set(['cyberslots-browser']),
      revision: 'r1',
    });

    const call1 = router.beginCall({
      engine: 'opencode',
      token: tok1,
      claimedEngineSessionId: 'oc_1',
      serverName: 'cyberslots-browser',
    });
    expect(call1.ok).toBe(true);
    if (!call1.ok) return;
    expect(call1.controller.signal.aborted).toBe(false);

    // 换代到 gen=2：旧 token 失效、旧代在途立即 abort、旧代绑定清除
    const tok2 = router.issueHostToken('opencode', 2);
    expect(tok2).not.toBe(tok1);
    expect(router.validateHostToken('opencode', tok1)).toBeUndefined();
    expect(router.validateHostToken('opencode', tok2)).toBe(2);
    expect(call1.controller.signal.aborted).toBe(true);
    expect(router.inFlightCount()).toBe(0);

    // 旧宿主尝试继续调新绑定：被 401 拒绝
    router.registerSession({
      engine: 'opencode',
      hostGen: 2,
      engineSessionId: 'oc_1',
      adapterEpoch: 2,
      cyberslotsSessionId: 'cs_1',
      role: 'root',
      allowedBuiltinServers: new Set(['cyberslots-browser']),
      revision: 'r2',
    });
    const staleRes = router.beginCall({
      engine: 'opencode',
      token: tok1,
      claimedEngineSessionId: 'oc_1',
      serverName: 'cyberslots-browser',
    });
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) expect(staleRes.status).toBe(401);
  });

  it('未知会话、只读 sidechat、engine-child、未授权 server 一律 fail-closed', () => {
    const router = new SessionMcpRouter();
    const tok = router.issueHostToken('opencode', 1);

    // 未登记会话
    const unknown = router.beginCall({
      engine: 'opencode',
      token: tok,
      claimedEngineSessionId: 'oc_unknown',
      serverName: 'cyberslots-browser',
    });
    expect(unknown).toMatchObject({ ok: false, status: 403, code: 'session_not_registered' });

    // sidechat 即使错误塞入 server 集也强制拒绝
    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'oc_side',
      adapterEpoch: 1,
      cyberslotsSessionId: 'cs_side',
      role: 'sidechat',
      allowedBuiltinServers: new Set(['cyberslots-browser']),
      revision: 'r1',
    });
    expect(
      router.beginCall({
        engine: 'opencode',
        token: tok,
        claimedEngineSessionId: 'oc_side',
        serverName: 'cyberslots-browser',
      }),
    ).toMatchObject({ ok: false, status: 403, code: 'server_denied' });

    // engine-child 零权限
    router.registerEngineChild('opencode', 1, 'oc_child', 'cs_root');
    expect(
      router.beginCall({
        engine: 'opencode',
        token: tok,
        claimedEngineSessionId: 'oc_child',
        serverName: 'cyberslots-browser',
      }),
    ).toMatchObject({ ok: false, status: 403, code: 'server_denied' });

    // xagent 允许 browser 但禁 agents
    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'oc_xa',
      adapterEpoch: 1,
      cyberslotsSessionId: 'cs_xa',
      role: 'xagent',
      allowedBuiltinServers: new Set(['cyberslots-browser']),
      revision: 'r1',
    });
    expect(
      router.beginCall({
        engine: 'opencode',
        token: tok,
        claimedEngineSessionId: 'oc_xa',
        serverName: 'cyberslots-agents',
      }),
    ).toMatchObject({ ok: false, status: 403, code: 'server_denied' });
  });

  it('热撤销权限立即拒新调用并 abort 对应 server 在途调用，同时保留未撤销 server', () => {
    const router = new SessionMcpRouter();
    const tok = router.issueHostToken('opencode', 1);
    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'oc_1',
      adapterEpoch: 3,
      cyberslotsSessionId: 'cs_1',
      role: 'root',
      allowedBuiltinServers: new Set(['cyberslots-browser', 'cyberslots-agents']),
      revision: 'r1',
    });

    const browserCall = router.beginCall({
      engine: 'opencode',
      token: tok,
      claimedEngineSessionId: 'oc_1',
      serverName: 'cyberslots-browser',
    });
    const agentsCall = router.beginCall({
      engine: 'opencode',
      token: tok,
      claimedEngineSessionId: 'oc_1',
      serverName: 'cyberslots-agents',
    });
    expect(browserCall.ok && agentsCall.ok).toBe(true);
    if (!browserCall.ok || !agentsCall.ok) return;

    // 迟到旧 epoch 更新必须被拒
    expect(
      router.updateSessionAccess({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: 'oc_1',
        adapterEpoch: 2,
        allowedBuiltinServers: new Set(),
        revision: 'old',
      }),
    ).toBe(false);
    expect(browserCall.controller.signal.aborted).toBe(false);

    // 当前 epoch 撤销 browser、保留 agents
    expect(
      router.updateSessionAccess({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: 'oc_1',
        adapterEpoch: 3,
        allowedBuiltinServers: new Set(['cyberslots-agents']),
        revision: 'r2',
      }),
    ).toBe(true);
    expect(browserCall.controller.signal.aborted).toBe(true);
    expect(agentsCall.controller.signal.aborted).toBe(false);
    agentsCall.release();
  });

  it('低 adapterEpoch 不能覆盖新 adapterEpoch 注册', () => {
    const router = new SessionMcpRouter();
    router.issueHostToken('opencode', 1);
    expect(
      router.registerSession({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: 'oc_1',
        adapterEpoch: 5,
        cyberslotsSessionId: 'cs_new',
        role: 'root',
        allowedBuiltinServers: new Set(['cyberslots-browser']),
        revision: 'r5',
      }),
    ).toBe(true);
    expect(
      router.registerSession({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: 'oc_1',
        adapterEpoch: 4,
        cyberslotsSessionId: 'cs_old',
        role: 'root',
        allowedBuiltinServers: new Set(),
        revision: 'r4',
      }),
    ).toBe(false);
    expect(router.bindingFor('opencode', 1, 'oc_1')?.cyberslotsSessionId).toBe('cs_new');
  });

  it('terminal server 允许 root 调用，未授权拒绝，热撤销后立即 abort 在途调用', () => {
    const router = new SessionMcpRouter();
    const tok = router.issueHostToken('opencode', 1);
    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'oc_terminal',
      adapterEpoch: 1,
      cyberslotsSessionId: 'cs_terminal',
      role: 'root',
      allowedBuiltinServers: new Set(['cyberslots-terminal']),
      revision: 'r1',
    });
    const call = router.beginCall({
      engine: 'opencode',
      token: tok,
      claimedEngineSessionId: 'oc_terminal',
      serverName: 'cyberslots-terminal',
    });
    expect(call.ok).toBe(true);
    if (!call.ok) return;

    expect(
      router.updateSessionAccess({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: 'oc_terminal',
        adapterEpoch: 1,
        allowedBuiltinServers: new Set(),
        revision: 'r2',
      }),
    ).toBe(true);
    expect(call.controller.signal.aborted).toBe(true);
    expect(
      router.beginCall({
        engine: 'opencode',
        token: tok,
        claimedEngineSessionId: 'oc_terminal',
        serverName: 'cyberslots-terminal',
      }),
    ).toMatchObject({ ok: false, status: 403, code: 'server_denied' });
  });

  it('父 adapterEpoch > 0 退役时清理其关联 engine-child 绑定，同时不被低代次陈旧退役误删', () => {
    const router = new SessionMcpRouter();
    const token = router.issueHostToken('opencode', 1);
    router.registerSession({
      engine: 'opencode',
      hostGen: 1,
      engineSessionId: 'oc_parent',
      adapterEpoch: 3,
      cyberslotsSessionId: 'cs_parent',
      role: 'root',
      allowedBuiltinServers: new Set(['cyberslots-browser']),
      revision: 'r3',
    });
    router.registerEngineChild('opencode', 1, 'oc_child_legacy', 'cs_parent', 0);
    router.registerEngineChild('opencode', 1, 'oc_child_ep3', 'cs_parent', 3);

    // 旧代 adapterEpoch=1 迟到退役不得删掉 epoch=3 的子绑定
    router.retireSession({ engine: 'opencode', cyberslotsSessionId: 'cs_parent', adapterEpoch: 1 });
    expect(router.bindingFor('opencode', 1, 'oc_child_ep3')?.role).toBe('engine-child');
    // epoch=0 <= 1 会被顺带清理
    expect(router.bindingFor('opencode', 1, 'oc_child_legacy')).toBeUndefined();

    // 重新补登记一条 epoch=0 与 epoch=3 一起随父 epoch=3 退役清理
    router.registerEngineChild('opencode', 1, 'oc_child_legacy2', 'cs_parent', 0);
    router.retireSession({ engine: 'opencode', cyberslotsSessionId: 'cs_parent', adapterEpoch: 3 });

    expect(router.bindingFor('opencode', 1, 'oc_parent')).toBeUndefined();
    expect(router.bindingFor('opencode', 1, 'oc_child_ep3')).toBeUndefined();
    expect(router.bindingFor('opencode', 1, 'oc_child_legacy2')).toBeUndefined();
    expect(
      router.beginCall({
        engine: 'opencode',
        token,
        claimedEngineSessionId: 'oc_child_ep3',
        serverName: 'cyberslots-browser',
      }),
    ).toMatchObject({ ok: false, code: 'session_not_registered' });
  });
});
