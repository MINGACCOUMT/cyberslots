import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import {
  CONFIRM_REBUILD_REQUIRED_CODE,
  ProviderSwitchConfirmRequiredError,
  switchCodexSessionProvider,
  type ProviderSwitchHost,
} from './sessionProviderSwitch';
import type { LiveSession } from './sessionTypes';

const tempDirs: string[] = [];

function makeCodexHome(toml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cs-provider-switch-'));
  tempDirs.push(dir);
  writeFileSync(join(dir, 'config.toml'), toml, 'utf8');
  return dir;
}

const VALID_MULTI_TOML = [
  'model_provider = "custom"',
  'model = "wb/g:deepseek-flash"',
  '',
  '[model_providers.custom]',
  'name = "Custom"',
  'base_url = "https://gw.example/v1"',
  'wire_api = "responses"',
  'experimental_bearer_token = "placeholder-custom"',
  '',
  '[model_providers.deepseek]',
  'name = "DeepSeek"',
  'base_url = "https://api.deepseek.com"',
  'wire_api = "responses"',
  'experimental_bearer_token = "placeholder-ds"',
  '',
  '[profiles.ds]',
  'model_provider = "deepseek"',
  'model = "deepseek-chat"',
  'model_reasoning_effort = "high"',
].join('\n');

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeHost(opts: {
  home: string;
  meta?: Partial<SessionMeta>;
  messages?: UnifiedMessage[];
  persistError?: Error;
}): {
  host: ProviderSwitchHost;
  live: LiveSession;
  spies: {
    seedHistoryFor: ReturnType<typeof vi.fn>;
    persistMetasOrThrow: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    forward: ReturnType<typeof vi.fn>;
    appendSystemText: ReturnType<typeof vi.fn>;
    setModelDirect: ReturnType<typeof vi.fn>;
    onRuntimeIdle: ReturnType<typeof vi.fn>;
  };
} {
  const meta: SessionMeta = {
    id: 's1',
    engine: 'codex',
    title: 'Test',
    cwd: '/tmp',
    chatMode: 'work',
    modelId: 'wb/g:deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...opts.meta,
  };
  const live: LiveSession = {
    meta,
    adapter: undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: 1,
    bgAlive: 0,
    bgPending: 0,
  };
  const sessions = new Map([[meta.id, live]]);
  const messages = opts.messages ?? [];
  const spies = {
    seedHistoryFor: vi.fn(async () => {
      meta.contextSeed = '<history>seeded</history>';
      return { wrote: true };
    }),
    persistMetasOrThrow: vi.fn(async () => {
      if (opts.persistError) throw opts.persistError;
    }),
    close: vi.fn(async () => {
      live.meta.status = 'closed';
    }),
    forward: vi.fn(),
    appendSystemText: vi.fn(async () => undefined),
    setModelDirect: vi.fn(async (_id: string, m: string) => {
      live.meta.modelId = m;
    }),
    onRuntimeIdle: vi.fn(),
  };
  const host: ProviderSwitchHost = {
    sessions,
    closingSessions: new Set(),
    undoingSessions: new Set(),
    compactingSessions: new Set(),
    messageStore: { flush: vi.fn() },
    codexHome: opts.home,
    isShuttingDown: () => false,
    require: (id) => {
      const s = sessions.get(id);
      if (!s) throw new Error('not found');
      return s;
    },
    getMessages: () => messages,
    seedHistoryFor: spies.seedHistoryFor,
    persistMetasOrThrow: spies.persistMetasOrThrow,
    close: spies.close,
    forward: spies.forward,
    notifyMetasChanged: vi.fn(),
    appendSystemText: spies.appendSystemText,
    clearSessionRuntimeModels: vi.fn(),
    onRuntimeIdle: spies.onRuntimeIdle,
    runSerializedModelWrite: async (_id, task) => task(),
    serializeProviderHandover: async (_id, _s, task) => task(),
    setModelDirect: spies.setModelDirect,
  };
  return { host, live, spies };
}

describe('switchCodexSessionProvider', () => {
  it('switches zero-turn session immediately without confirmation or rebuild note', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    const { host, live, spies } = makeHost({ home });

    const res = await switchCodexSessionProvider(host, {
      sessionId: 's1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    expect(res).toMatchObject({
      sessionId: 's1',
      providerId: 'deepseek',
      providerLabel: 'DeepSeek',
      modelId: 'deepseek-chat',
      rebuiltThread: false,
      pinned: true,
    });
    expect(res.effort).toBeUndefined();
    expect(live.meta.codexProviderId).toBe('deepseek');
    expect(live.meta.modelId).toBe('deepseek-chat');
    expect(spies.seedHistoryFor).not.toHaveBeenCalled();
    expect(spies.appendSystemText).not.toHaveBeenCalled();
    expect(spies.close).toHaveBeenCalledWith('s1');
    expect(spies.onRuntimeIdle).toHaveBeenCalledWith('s1');

    // useProviderDefault=true 时才隐式套用目标 profile effort
    const home2 = makeCodexHome(VALID_MULTI_TOML);
    const { host: h2, live: l2 } = makeHost({ home: home2 });
    const resDefault = await switchCodexSessionProvider(h2, {
      sessionId: 's1',
      providerId: 'deepseek',
      useProviderDefault: true,
    });
    expect(resDefault.effort).toBe('high');
    expect(l2.meta.effort).toBe('high');
  });

  it('treats pre-warmed empty session (with engineSessionId and no conversation messages) as zero-turn without rebuild notice', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    const { host, live, spies } = makeHost({
      home,
      meta: { engineSessionId: 'thr_prewarm', engineSessionCwd: '/tmp/ws' },
      messages: [{ kind: 'system', id: 'sys-1', turnId: -1, text: 'startup info', createdAt: 1 }],
    });

    const res = await switchCodexSessionProvider(host, {
      sessionId: 's1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      confirmRebuild: false,
    });

    expect(res).toMatchObject({
      sessionId: 's1',
      providerId: 'deepseek',
      providerLabel: 'DeepSeek',
      modelId: 'deepseek-chat',
      rebuiltThread: false,
      pinned: true,
    });
    expect(live.meta.codexProviderId).toBe('deepseek');
    expect(live.meta.modelId).toBe('deepseek-chat');
    expect(live.meta.engineSessionId).toBeUndefined();
    expect(live.meta.engineSessionCwd).toBeUndefined();
    expect(spies.seedHistoryFor).not.toHaveBeenCalled();
    expect(spies.appendSystemText).not.toHaveBeenCalled();
    expect(spies.close).toHaveBeenCalledWith('s1');
    expect(spies.forward).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        type: 'session.meta',
        patch: expect.objectContaining({ engineSessionId: '', engineSessionCwd: '' }),
      }),
    );

    // 仍有未落盘的 forkPendingFromId 时，即便消息为空仍按有上下文处理
    const { host: forkHost, spies: forkSpies } = makeHost({
      home,
      meta: { forkPendingFromId: 'thr_parent_fork' },
      messages: [],
    });
    await expect(
      switchCodexSessionProvider(forkHost, {
        sessionId: 's1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        confirmRebuild: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ProviderSwitchConfirmRequiredError && err.code === CONFIRM_REBUILD_REQUIRED_CODE,
    );
    expect(forkSpies.close).not.toHaveBeenCalled();
  });

  it('rebuilds directly by default when session has history, and only rejects on explicit confirmRebuild: false', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    const { host, live, spies } = makeHost({
      home,
      meta: { engineSessionId: 'thr_old' },
      messages: [{ kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 }],
    });

    await expect(
      switchCodexSessionProvider(host, {
        sessionId: 's1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        confirmRebuild: false,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof ProviderSwitchConfirmRequiredError && err.code === CONFIRM_REBUILD_REQUIRED_CODE);

    expect(live.meta.codexProviderId).toBeUndefined();
    expect(live.meta.engineSessionId).toBe('thr_old');
    expect(spies.seedHistoryFor).not.toHaveBeenCalled();

    live.meta.forkPendingFromId = 'thr_fork_src';
    live.meta.forkPendingLastTurnId = 'turn_9';
    const switched = await switchCodexSessionProvider(host, {
      sessionId: 's1',
      providerId: 'deepseek',
      modelId: 'deepseek-reasoner',
    });
    expect(switched.rebuiltThread).toBe(true);
    expect(live.meta.codexProviderId).toBe('deepseek');
    expect(live.meta.modelId).toBe('deepseek-reasoner');
    expect(live.meta.engineSessionId).toBeUndefined();
    expect(live.meta.forkPendingFromId).toBeUndefined();
    expect(live.meta.forkPendingLastTurnId).toBeUndefined();
    expect(live.meta.contextSeed).toBe('<history>seeded</history>');
    expect(spies.seedHistoryFor).toHaveBeenCalledTimes(1);
    expect(spies.appendSystemText).toHaveBeenCalledTimes(1);
  });

  it('rolls back meta and contextSeed completely when persistMetasOrThrow fails', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    const { host, live, spies } = makeHost({
      home,
      meta: {
        codexProviderId: 'custom',
        modelId: 'wb/g:deepseek-flash',
        effort: 'medium',
        engineSessionId: 'thr_keep',
        contextWindow: 128_000,
      },
      messages: [{ kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 }],
      persistError: new Error('ENOSPC'),
    });

    const removeSeedFile = vi.fn();
    host.removeSeedFile = removeSeedFile;
    live.meta.forkPendingFromId = 'thr_fork_keep';
    live.meta.forkPendingLastTurnId = 'turn_keep';

    await expect(
      switchCodexSessionProvider(host, {
        sessionId: 's1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        confirmRebuild: true,
      }),
    ).rejects.toThrow('ENOSPC');

    expect(live.meta.codexProviderId).toBe('custom');
    expect(live.meta.modelId).toBe('wb/g:deepseek-flash');
    expect(live.meta.effort).toBe('medium');
    expect(live.meta.engineSessionId).toBe('thr_keep');
    expect(live.meta.forkPendingFromId).toBe('thr_fork_keep');
    expect(live.meta.forkPendingLastTurnId).toBe('turn_keep');
    expect(live.meta.contextWindow).toBe(128_000);
    expect(live.meta.contextSeed).toBeUndefined();
    expect(removeSeedFile).toHaveBeenCalledWith('s1');
    expect(spies.close).not.toHaveBeenCalled();
    expect(host.clearSessionRuntimeModels).not.toHaveBeenCalled();
  });

  it('still forwards committed meta and resets handover flag when close() fails, and reports pinned=false on unpinned fast path', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    const handoverStates: boolean[] = [];
    const { host, live, spies } = makeHost({ home });
    const retireSpy = vi.fn((s) => {
      s.adapter = undefined;
      s.meta.status = 'closed';
    });
    host.retireOrForceDisposeAdapter = retireSpy;
    host.onProviderHandoverChange = (_id, active) => handoverStates.push(active);
    spies.close.mockImplementationOnce(async () => {
      live.adapter = {} as typeof live.adapter;
      throw new Error('kill-timeout');
    });

    await expect(
      switchCodexSessionProvider(host, {
        sessionId: 's1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      }),
    ).rejects.toThrow('kill-timeout');

    expect(retireSpy).toHaveBeenCalledWith(live);
    expect(live.adapter).toBeUndefined();
    expect(spies.onRuntimeIdle).not.toHaveBeenCalled();
    expect(spies.forward).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        type: 'session.meta',
        patch: expect.objectContaining({ codexProviderId: 'deepseek', modelId: 'deepseek-chat' }),
      }),
    );
    expect(host.clearSessionRuntimeModels).toHaveBeenCalledWith('s1');
    expect(handoverStates).toEqual([true, false]);
    expect(live.meta.codexProviderId).toBe('deepseek');

    const { host: fastHost } = makeHost({ home, meta: { modelId: 'wb/g:deepseek-flash' } });
    const fastRes = await switchCodexSessionProvider(fastHost, {
      sessionId: 's1',
      providerId: 'custom',
      modelId: 'minimax-m4',
    });
    expect(fastRes.rebuiltThread).toBe(false);
    expect(fastRes.pinned).toBe(false);
  });

  it('rejects busy session, invalid provider config, or missing modelId', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    const { host: busyHost } = makeHost({ home, meta: { status: 'running' } });
    await expect(
      switchCodexSessionProvider(busyHost, {
        sessionId: 's1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      }),
    ).rejects.toThrow(/进行中|active/);

    const { host: noModelHost } = makeHost({ home });
    await expect(
      switchCodexSessionProvider(noModelHost, {
        sessionId: 's1',
        providerId: 'deepseek',
      }),
    ).rejects.toThrow(/模型|model/);

    const badHome = makeCodexHome(
      [
        'model_provider = "custom"',
        '[model_providers.custom]',
        'name = "Custom"',
        'base_url = "https://gw.example/v1"',
        '[model_providers.openai]',
        'name = "Illegal Override"',
        'base_url = "https://bad.example/v1"',
      ].join('\n'),
    );
    const { host: badHost } = makeHost({ home: badHome });
    await expect(
      switchCodexSessionProvider(badHost, {
        sessionId: 's1',
        providerId: 'custom',
        modelId: 'm1',
      }),
    ).rejects.toThrow(/异常 Provider|invalid provider/);
  });

  it('uses direct setModel without thread rebuild when switching within the same provider', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    const { host, live, spies } = makeHost({
      home,
      meta: { engineSessionId: 'thr_keep', codexProviderId: 'custom' },
      messages: [{ kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 }],
    });

    const res = await switchCodexSessionProvider(host, {
      sessionId: 's1',
      providerId: 'custom',
      modelId: 'minimax-m4',
    });
    expect(res.rebuiltThread).toBe(false);
    expect(live.meta.modelId).toBe('minimax-m4');
    expect(live.meta.engineSessionId).toBe('thr_keep');
    expect(spies.setModelDirect).toHaveBeenCalledWith('s1', 'minimax-m4', undefined);
    expect(spies.close).not.toHaveBeenCalled();
  });

  it('rejects stale switch request superseded during lock wait, rejects TOCTOU deleted provider, and restores existing contextSeed on persist failure', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    // 1) Epoch superseded while awaiting lock
    let epoch = 0;
    const { host: raceHost, live: raceLive } = makeHost({ home, meta: { codexProviderId: 'custom' } });
    raceHost.providerSwitchEpochOf = () => epoch;
    raceHost.bumpProviderSwitchEpoch = () => {
      epoch += 1;
    };
    const origSerialize = raceHost.serializeProviderHandover;
    raceHost.serializeProviderHandover = async (sid, s, task) => {
      epoch = 1; // Simulate newer switch finishing first
      return origSerialize(sid, s, task);
    };
    await expect(
      switchCodexSessionProvider(raceHost, {
        sessionId: 's1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      }),
    ).rejects.toThrow(/更新的 Provider|superseded/);
    expect(raceLive.meta.codexProviderId).toBe('custom');

    // 2) TOCTOU: provider removed from config.toml before lock commit
    const toctouHome = makeCodexHome(VALID_MULTI_TOML);
    const { host: toctouHost, live: toctouLive } = makeHost({ home: toctouHome, meta: { codexProviderId: 'custom' } });
    const toctouOrigSerialize = toctouHost.serializeProviderHandover;
    toctouHost.serializeProviderHandover = async (sid, s, task) => {
      writeFileSync(
        join(toctouHome, 'config.toml'),
        [
          'model_provider = "custom"',
          '[model_providers.custom]',
          'name = "Custom"',
          'base_url = "https://gw.example/v1"',
          'wire_api = "responses"',
          'experimental_bearer_token = "placeholder-custom"',
        ].join('\n'),
      );
      return toctouOrigSerialize(sid, s, task);
    };
    await expect(
      switchCodexSessionProvider(toctouHost, {
        sessionId: 's1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      }),
    ).rejects.toThrow(/deepseek/);
    expect(toctouLive.meta.codexProviderId).toBe('custom');

    // 3) Existing external contextSeed restored (NOT deleted) when persistMetasOrThrow rejects
    const { host: seedHost, live: seedLive } = makeHost({
      home,
      meta: { engineSessionId: 'thr_1', contextSeed: 'seed-A' },
      messages: [{ kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 }],
      persistError: new Error('ENOSPC'),
    });
    const removeSeedFile = vi.fn();
    const restoreSeedFile = vi.fn(async () => undefined);
    seedHost.removeSeedFile = removeSeedFile;
    seedHost.restoreSeedFile = restoreSeedFile;

    await expect(
      switchCodexSessionProvider(seedHost, {
        sessionId: 's1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        confirmRebuild: true,
      }),
    ).rejects.toThrow('ENOSPC');
    expect(seedLive.meta.contextSeed).toBe('seed-A');
    expect(restoreSeedFile).toHaveBeenCalledWith('s1', 'seed-A');
    expect(removeSeedFile).not.toHaveBeenCalled();
  });

  it('supersedes slow same-provider fast-path request and rejects default model drift under lock', async () => {
    const home = makeCodexHome(VALID_MULTI_TOML);
    // 1) Two concurrent same-provider requests: A pauses inside setModelDirect while B enters and finishes
    const { host: fastRaceHost, live: fastRaceLive, spies: fastRaceSpies } = makeHost({
      home,
      meta: { codexProviderId: 'custom', modelId: 'old-model' },
    });
    const setEffortDirect = vi.fn((_sid: string, effort: string | null) => {
      fastRaceLive.meta.effort = effort ?? undefined;
    });
    fastRaceHost.setEffortDirect = setEffortDirect;
    let releaseA: (() => void) | undefined;
    let callIdx = 0;
    fastRaceSpies.setModelDirect.mockImplementation(async (_sid: string, modelId: string) => {
      callIdx += 1;
      if (callIdx === 1) {
        // 模拟 A 先进入 setModelDirect 并在等待期间被 B 抢先；真实 runSerializedModelWrite 保证 A 写完后 B 仍最终胜出。
        fastRaceLive.meta.modelId = modelId;
        await new Promise<void>((r) => {
          releaseA = r;
        });
        return;
      }
      fastRaceLive.meta.modelId = modelId;
    });
    const reqA = switchCodexSessionProvider(fastRaceHost, {
      sessionId: 's1',
      providerId: 'custom',
      modelId: 'model-A',
      effort: 'low',
    });
    await new Promise((r) => setTimeout(r, 10));
    const reqB = switchCodexSessionProvider(fastRaceHost, {
      sessionId: 's1',
      providerId: 'custom',
      modelId: 'model-B',
      effort: 'high',
    });
    await reqB;
    releaseA?.();
    await expect(reqA).rejects.toThrow(/更新的 Provider|superseded/);
    expect(fastRaceLive.meta.modelId).toBe('model-B');
    expect(fastRaceLive.meta.effort).toBe('high');
    expect(setEffortDirect).toHaveBeenCalledTimes(1);
    expect(setEffortDirect).toHaveBeenCalledWith('s1', 'high', undefined);

    // 2) Default model drift between initial resolution and lock commit (provider still exists and is ready)
    const driftHome = makeCodexHome(VALID_MULTI_TOML);
    const { host: driftHost, live: driftLive } = makeHost({ home: driftHome, meta: { codexProviderId: 'custom' } });
    const origDriftSerialize = driftHost.serializeProviderHandover;
    driftHost.serializeProviderHandover = async (sid, s, task) => {
      writeFileSync(
        join(driftHome, 'config.toml'),
        VALID_MULTI_TOML
          .replace('model = "deepseek-chat"', 'model = "deepseek-v2"')
          .replace('model_reasoning_effort = "high"', 'model_reasoning_effort = "medium"'),
      );
      return origDriftSerialize(sid, s, task);
    };
    await expect(
      switchCodexSessionProvider(driftHost, {
        sessionId: 's1',
        providerId: 'deepseek',
        useProviderDefault: true,
      }),
    ).rejects.toThrow(/默认配置已变化|defaults changed/);
    expect(driftLive.meta.codexProviderId).toBe('custom');
  });
});
