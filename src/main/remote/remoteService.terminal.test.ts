import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ptyMock = vi.hoisted(() => ({
  spawn: vi.fn(),
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));
vi.mock('@lydell/node-pty', () => ({ spawn: ptyMock.spawn }));
vi.mock('../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: ptyMock.isolate,
}));
vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  // enabled() 判定链含 isSecretStorageAvailable() —— mock 成可用。
  safeStorage: { isEncryptionAvailable: () => true },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { IPty } from '@lydell/node-pty';
import type { RemoteSettings, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { TerminalService } from '../terminal/TerminalService';
import { REMOTE_TERMINAL_PREFIX, remoteTerminalKey } from './rpcHandler';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import type { RpcCtx } from './rpcHandler';

const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

function meta(partial: Partial<SessionMeta>): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: 'C:\\work',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...partial,
  };
}

function settingsStore(remote: RemoteSettings): SettingsStore & { setRemote: (patch: Partial<RemoteSettings>) => void } {
  let cur: { remote: RemoteSettings } = { remote };
  const store = {
    get: () => cur,
    set: (patch: Partial<{ remote: RemoteSettings }>) => {
      cur = { ...cur, ...patch };
      return cur;
    },
    setRemote: (patch: Partial<RemoteSettings>) => {
      cur = { remote: { ...cur.remote, ...patch } };
    },
  };
  return store as unknown as SettingsStore & { setRemote: (patch: Partial<RemoteSettings>) => void };
}

/** TerminalService 假身：记录全部调用；disposeWhere 按真实语义遍历存活 key。 */
class FakeTerminal {
  created: { id: string; cwd: string }[] = [];
  inputs: { id: string; data: string }[] = [];
  resized: { id: string; cols: number; rows: number }[] = [];
  disposed: string[] = [];
  tap: ((id: string, data: string) => void) | undefined;
  private live = new Set<string>();
  private owners = new Map<string, string>();
  replay = '';

  create(id: string, cwd: string, owner?: string): string {
    this.created.push({ id, cwd });
    this.live.add(id);
    if (owner) this.owners.set(id, owner);
    return this.replay;
  }
  input(id: string, data: string): void {
    this.inputs.push({ id, data });
  }
  resize(id: string, cols: number, rows: number): void {
    this.resized.push({ id, cols, rows });
  }
  dispose(id: string): void {
    this.disposed.push(id);
    this.live.delete(id);
    this.owners.delete(id);
  }
  disposeWhere(pred: (id: string) => boolean): string[] {
    const removed: string[] = [];
    for (const id of [...this.live]) {
      if (!pred(id)) continue;
      this.dispose(id);
      removed.push(id);
    }
    return removed;
  }
  disposeByOwner(owner: string): string[] {
    const remoteId = `remote:${owner}`;
    const ids = new Set<string>();
    for (const id of this.live) {
      if (id.startsWith('remote:')) {
        if (id === remoteId) ids.add(id);
      } else if (this.owners.get(id) === owner) {
        ids.add(id);
      }
    }
    const removed: string[] = [];
    for (const id of ids) {
      this.dispose(id);
      removed.push(id);
    }
    return removed;
  }
  setRemoteTap(tap: ((id: string, data: string) => void) | undefined): void {
    this.tap = tap;
  }
  has(id: string): boolean {
    return this.live.has(id);
  }
  replayOf(id: string): string | undefined {
    return this.live.has(id) ? this.replay : undefined;
  }
  ownerOf(id: string): string | undefined {
    return this.owners.get(id);
  }
  listByOwner(owner: string): { id: string; cwd: string }[] {
    return [...this.live]
      .filter((id) => this.owners.get(id) === owner)
      .map((id) => ({ id, cwd: 'C:\\work' }));
  }
}

function makeService(
  metas: SessionMeta[],
  opts?: { noTerminal?: boolean },
): { svc: RemoteService; term: FakeTerminal; store: ReturnType<typeof settingsStore> } {
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: 'enc-stub',
    devices: [],
    deviceTrustHours: 168,
  };
  const term = new FakeTerminal();
  const store = settingsStore(remote);
  const deps: RemoteServiceDeps = {
    settings: store,
    sessions: {
      list: () => metas,
      metaOf: (id: string) => metas.find((m) => m.id === id),
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
    ...(opts?.noTerminal ? {} : { terminal: term as unknown as NonNullable<RemoteServiceDeps['terminal']> }),
  };
  return { svc: new RemoteService(deps, () => undefined), term, store };
}

async function codeOf(p: Promise<unknown>): Promise<number | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return (err as { code?: number }).code;
  }
}

describe('远程终端 RPC', () => {
  it('terminal.open：key = remote:<sessionId>，cwd = 会话工作目录，带尺寸即 resize', async () => {
    const { svc, term } = makeService([meta({})]);
    term.replay = 'REPLAY';
    const r = (await svc.rpc.handle('terminal.open', { sessionId: 's1', cols: 120, rows: 30 }, ctx)) as { replay: string };
    expect(r.replay).toBe('REPLAY');
    expect(term.created).toEqual([{ id: 'remote:s1', cwd: 'C:\\work' }]);
    expect(term.resized).toEqual([{ id: 'remote:s1', cols: 120, rows: 30 }]);
    void svc.dispose();
  });

  it('terminal.open：会话不存在 → 4004；无 terminal dep → -32603', async () => {
    const { svc } = makeService([meta({})]);
    expect(await codeOf(svc.rpc.handle('terminal.open', { sessionId: 'ghost' }, ctx))).toBe(4004);
    void svc.dispose();

    const bare = makeService([meta({})], { noTerminal: true });
    expect(await codeOf(bare.svc.rpc.handle('terminal.open', { sessionId: 's1' }, ctx))).toBe(-32603);
    void bare.svc.dispose();
  });

  it('terminal.input/resize/dispose 转发到正确 key；非法参数 -32602', async () => {
    const { svc, term } = makeService([meta({})]);
    await svc.rpc.handle('terminal.input', { sessionId: 's1', data: 'ls\r' }, ctx);
    expect(term.inputs).toEqual([{ id: 'remote:s1', data: 'ls\r' }]);
    expect(await codeOf(svc.rpc.handle('terminal.input', { sessionId: 's1' }, ctx))).toBe(-32602);

    await svc.rpc.handle('terminal.resize', { sessionId: 's1', cols: 100, rows: 40 }, ctx);
    expect(term.resized).toEqual([{ id: 'remote:s1', cols: 100, rows: 40 }]);
    expect(await codeOf(svc.rpc.handle('terminal.resize', { sessionId: 's1', cols: 0, rows: 40 }, ctx))).toBe(-32602);

    await svc.rpc.handle('terminal.dispose', { sessionId: 's1' }, ctx);
    expect(term.disposed).toEqual(['remote:s1']);
    void svc.dispose();
  });

  it('remoteTerminalKey 前缀与桌面 tab uuid 隔离', () => {
    expect(remoteTerminalKey('s1')).toBe(`${REMOTE_TERMINAL_PREFIX}s1`);
    expect(REMOTE_TERMINAL_PREFIX).toBe('remote:');
  });
});

describe('远程终端输出攒批', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function connectedSvc(metas: SessionMeta[]): {
    svc: RemoteService;
    term: FakeTerminal;
    pushes: { method: string; params: unknown }[];
    store: ReturnType<typeof settingsStore>;
  } {
    const { svc, term, store } = makeService(metas);
    (svc as unknown as { legs: Map<string, { connected: boolean; dispose: () => void }> }).legs.set('test-leg', { connected: true, dispose: () => undefined });
    const pushes: { method: string; params: unknown }[] = [];
    (svc as unknown as { push: (m: string, p: unknown) => void }).push = (method, params) => pushes.push({ method, params });
    return { svc, term, pushes, store };
  }

  it('同窗口 chunk 合并成一条 terminal.data；桌面 tab（uuid key）不转发', () => {
    const { svc, pushes } = connectedSvc([meta({})]);
    const tap = (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.bind(svc);
    tap('remote:s1', 'a');
    tap('remote:s1', 'b');
    tap('desktop-uuid', 'x');
    vi.advanceTimersByTime(200);
    expect(pushes).toEqual([{ method: 'terminal.data', params: { sessionId: 's1', data: 'ab' } }]);
    void svc.dispose();
  });

  it('断线期输出直接丢（connected=false 不入栈）', () => {
    const { svc, pushes } = connectedSvc([meta({})]);
    (svc as unknown as { legs: Map<string, unknown> }).legs.clear();
    (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.call(svc, 'remote:s1', 'a');
    vi.advanceTimersByTime(200);
    expect(pushes).toEqual([]);
    void svc.dispose();
  });

  it('会话删除对账：回收 remote:<已删会话> PTY，存活会话与桌面 tab 不动', () => {
    const { svc, term } = connectedSvc([meta({ id: 's2' })]);
    // 台账里只剩 s2；PTY 侧残留 s1（已删）/s2（存活）/桌面 tab。
    term.create('remote:s1', 'C:\\work');
    term.create('remote:s2', 'C:\\work');
    term.create('desktop-uuid', 'C:\\work');
    term.disposed.length = 0;
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(term.disposed).toEqual(['remote:s1']);
    void svc.dispose();
  });

  it('updateConfig 禁用：清空桌面附着与终端攒批，不再外发', () => {
    const { svc, term, pushes, store } = connectedSvc([meta({})]);
    term.create('uuid-a', 'C:\\work', 's1');
    svc.attachTerminal('s1', 'uuid-a');
    const tap = (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.bind(svc);
    tap('remote:s1', 'r');
    tap('uuid-a', 'd');
    const internal = svc as unknown as {
      attachedTerminals: Map<string, string>;
      terminalBuffers: Map<string, unknown>;
    };
    expect(internal.attachedTerminals.size).toBe(1);
    expect(internal.terminalBuffers.size).toBe(2);

    store.setRemote({ enabled: false });
    svc.updateConfig();
    expect(internal.attachedTerminals.size).toBe(0);
    expect(internal.terminalBuffers.size).toBe(0);
    vi.advanceTimersByTime(200);
    expect(pushes.filter((p) => p.method === 'terminal.data')).toEqual([]);
    void svc.dispose();
  });

  it('重新启用 updateConfig：主动调度对账回收已删会话的 remote: PTY', () => {
    const { svc, term, store } = connectedSvc([meta({ id: 's2' })]);
    term.create('remote:s1', 'C:\\work');
    term.create('remote:s2', 'C:\\work');
    term.create('desktop-uuid', 'C:\\work');
    term.disposed.length = 0;

    store.setRemote({ enabled: false });
    svc.updateConfig();
    store.setRemote({ enabled: true });
    svc.updateConfig();
    vi.advanceTimersByTime(600);

    expect(term.disposed).toEqual(['remote:s1']);
    expect(term.has('remote:s2')).toBe(true);
    expect(term.has('desktop-uuid')).toBe(true);
    void svc.dispose();
  });

  it('handleSessionDeleted 清该会话全部附着/攒批，配合 disposeByOwner 精确回收 remote:S；其他 remote/桌面不动', () => {
    const metas = [meta({ id: 's1' }), meta({ id: 's2' })];
    const { svc, term, pushes } = connectedSvc(metas);
    term.create('remote:s1', 'C:\\work');
    term.create('remote:s2', 'C:\\work');
    term.create('uuid-s1', 'C:\\work', 's1');
    term.create('uuid-s2', 'C:\\work', 's2');
    svc.attachTerminal('s1', 'uuid-s1');
    svc.attachTerminal('s2', 'uuid-s2');
    const tap = (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.bind(svc);
    tap('remote:s1', 'r1');
    tap('uuid-s1', 'd1');
    tap('remote:s2', 'r2');
    tap('uuid-s2', 'd2');
    term.disposed.length = 0;

    metas.splice(0, 1);
    svc.handleSessionDeleted('s1');
    term.disposeByOwner('s1');
    vi.advanceTimersByTime(200);

    expect([...term.disposed].sort()).toEqual(['remote:s1', 'uuid-s1']);
    expect(term.has('remote:s2')).toBe(true);
    expect(term.has('uuid-s2')).toBe(true);
    const internal = svc as unknown as {
      attachedTerminals: Map<string, string>;
      terminalBuffers: Map<string, { sessionId: string }>;
    };
    expect(internal.attachedTerminals.has('uuid-s1')).toBe(false);
    expect(internal.attachedTerminals.get('uuid-s2')).toBe('s2');
    expect([...internal.terminalBuffers.values()].every((buf) => buf.sessionId === 's2')).toBe(true);
    const dataPushes = pushes.filter((p) => p.method === 'terminal.data').map((p) => p.params as { sessionId: string });
    expect(dataPushes).toHaveLength(2);
    expect(dataPushes.every((p) => p.sessionId === 's2')).toBe(true);
    void svc.dispose();
  });

  it('删除后迟到 terminal.data 不外发：清理该会话附着/攒批并精确回收 remote: PTY（桌面 id 不杀）', () => {
    const metas = [meta({ id: 's1' }), meta({ id: 's2' })];
    const { svc, term, pushes } = connectedSvc(metas);
    term.create('remote:s1', 'C:\\work');
    term.create('remote:s2', 'C:\\work');
    term.create('uuid-a', 'C:\\work', 's1');
    term.create('uuid-b', 'C:\\work', 's2');
    svc.attachTerminal('s1', 'uuid-a');
    svc.attachTerminal('s2', 'uuid-b');
    const tap = (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.bind(svc);
    tap('remote:s1', 'before-delete');
    term.disposed.length = 0;

    metas.splice(0, 1);
    tap('uuid-a', 'late-desktop');
    expect(term.disposed).toEqual([]);
    expect(term.has('uuid-a')).toBe(true);
    const internal = svc as unknown as {
      attachedTerminals: Map<string, string>;
      terminalBuffers: Map<string, unknown>;
    };
    expect(internal.attachedTerminals.has('uuid-a')).toBe(false);
    expect(internal.attachedTerminals.get('uuid-b')).toBe('s2');
    expect(internal.terminalBuffers.size).toBe(0);

    tap('remote:s1', 'late-remote');
    expect(term.disposed).toEqual(['remote:s1']);
    expect(term.has('uuid-a')).toBe(true);
    expect(term.has('remote:s2')).toBe(true);
    expect(term.has('uuid-b')).toBe(true);

    tap('remote:s2', 'alive');
    vi.advanceTimersByTime(200);
    expect(pushes.filter((p) => p.method === 'terminal.data').map((p) => p.params)).toEqual([
      { sessionId: 's2', data: 'alive' },
    ]);
    void svc.dispose();
  });
});

interface RealPtyFake {
  proc: IPty;
  kill: ReturnType<typeof vi.fn>;
  emitData: (data: string) => void;
  emitExit: (exitCode: number) => void;
}

function makeRealPty(pid: number): RealPtyFake {
  let data: ((chunk: string) => void) | undefined;
  let exit: ((event: { exitCode: number }) => void) | undefined;
  const kill = vi.fn();
  const proc = {
    pid,
    onData: (cb: (chunk: string) => void) => {
      data = cb;
      return { dispose: () => undefined };
    },
    onExit: (cb: (event: { exitCode: number }) => void) => {
      exit = cb;
      return { dispose: () => undefined };
    },
    write: vi.fn(),
    resize: vi.fn(),
    kill,
  } as unknown as IPty;
  return {
    proc,
    kill,
    emitData: (chunk) => data?.(chunk),
    emitExit: (code) => exit?.({ exitCode: code }),
  };
}

describe('远程终端对接真实 TerminalService（node-pty mock）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function makeRealService(metas: SessionMeta[]): {
    svc: RemoteService;
    term: TerminalService;
    pushes: { method: string; params: unknown }[];
    store: ReturnType<typeof settingsStore>;
  } {
    const remote: RemoteSettings = {
      enabled: true,
      relayUrl: 'wss://example.com/ws',
      hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
      hostSecretEncrypted: 'enc-stub',
      devices: [],
      deviceTrustHours: 168,
    };
    const store = settingsStore(remote);
    const term = new TerminalService();
    const deps: RemoteServiceDeps = {
      settings: store,
      sessions: {
        list: () => metas,
        metaOf: (id: string) => metas.find((m) => m.id === id),
      } as unknown as RemoteServiceDeps['sessions'],
      notifications: {} as RemoteServiceDeps['notifications'],
      cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
      terminal: term,
    };
    const svc = new RemoteService(deps, () => undefined);
    (svc as unknown as { legs: Map<string, { connected: boolean; dispose: () => void }> }).legs.set(
      'test-leg',
      { connected: true, dispose: () => undefined },
    );
    const pushes: { method: string; params: unknown }[] = [];
    (svc as unknown as { push: (m: string, p: unknown) => void }).push = (method, params) => pushes.push({ method, params });
    return { svc, term, pushes, store };
  }

  it('terminal.list 按 owner 过滤、attach 转发原始 ANSI 输出、remote: 不可 attach、删除对账不误杀桌面终端', async () => {
    const cwd = process.cwd();
    const metas = [meta({ id: 's1', cwd }), meta({ id: 's2', cwd })];
    const spawned: RealPtyFake[] = [];
    ptyMock.spawn.mockReset();
    ptyMock.spawn.mockImplementation(() => {
      const fake = makeRealPty(7100 + spawned.length);
      spawned.push(fake);
      return fake.proc;
    });
    const { svc, term, pushes } = makeRealService(metas);
    try {
      term.create('uuid-a', cwd, 's1');
      term.create('uuid-b', cwd, 's2');
      term.create('remote:s1', cwd);
      term.create('remote:s2', cwd);
      expect(spawned).toHaveLength(4);

      const listed = (await svc.rpc.handle('terminal.list', { sessionId: 's1' }, ctx)) as {
        terminals: { id: string; cwd: string }[];
      };
      expect(listed.terminals).toEqual([{ id: 'uuid-a', cwd }]);

      expect(await codeOf(svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'remote:s1' }, ctx))).toBe(4004);
      expect(await codeOf(svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'uuid-b' }, ctx))).toBe(4004);

      const beforeRaw = 'before-\x1b[31mred\x1b[0m\n';
      spawned[0]!.emitData(beforeRaw);
      const attached = (await svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'uuid-a' }, ctx)) as {
        replay: string;
      };
      expect(attached.replay).toBe(beforeRaw);

      const afterRaw = 'after-\x1b[38;5;196mcolor\x1b[0m\n';
      spawned[0]!.emitData(afterRaw);
      spawned[1]!.emitData('unattached-desktop\n');
      vi.advanceTimersByTime(200);
      expect(pushes).toEqual([
        { method: 'terminal.data', params: { sessionId: 's1', terminalId: 'uuid-a', data: afterRaw } },
      ]);

      // 删除 s1 后对账：只回收 remote:s1，桌面终端（含已删会话名下 uuid-a）与其他 remote 均不误杀。
      metas.splice(0, 1);
      svc.scheduleListChanged();
      vi.advanceTimersByTime(600);
      expect(term.has('remote:s1')).toBe(false);
      expect(term.has('remote:s2')).toBe(true);
      expect(term.has('uuid-a')).toBe(true);
      expect(term.has('uuid-b')).toBe(true);
      expect(spawned[2]!.kill).toHaveBeenCalledTimes(1);
      expect(spawned[0]!.kill).not.toHaveBeenCalled();
      expect(spawned[1]!.kill).not.toHaveBeenCalled();
      expect(spawned[3]!.kill).not.toHaveBeenCalled();
    } finally {
      void svc.dispose();
      term.disposeAll();
    }
  });
});

describe('桌面终端只读查看（attach 模型）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function connectedSvc(metas: SessionMeta[]): {
    svc: RemoteService;
    term: FakeTerminal;
    pushes: { method: string; params: unknown }[];
    store: ReturnType<typeof settingsStore>;
  } {
    const { svc, term, store } = makeService(metas);
    (svc as unknown as { legs: Map<string, { connected: boolean; dispose: () => void }> }).legs.set('test-leg', { connected: true, dispose: () => undefined });
    const pushes: { method: string; params: unknown }[] = [];
    (svc as unknown as { push: (m: string, p: unknown) => void }).push = (method, params) => pushes.push({ method, params });
    return { svc, term, pushes, store };
  }

  it('terminal.list 只列本会话名下桌面 tab（remote: 终端无 owner 天然排除）', async () => {
    const { svc, term } = connectedSvc([meta({}), meta({ id: 's2' })]);
    term.create('uuid-a', 'C:\\work', 's1');
    term.create('uuid-b', 'C:\\work', 's2');
    term.create('remote:s1', 'C:\\work');
    const r = (await svc.rpc.handle('terminal.list', { sessionId: 's1' }, ctx)) as { terminals: { id: string }[] };
    expect(r.terminals).toEqual([{ id: 'uuid-a', cwd: 'C:\\work' }]);
    void svc.dispose();
  });

  it('terminal.attach 归属守卫：remote: 前缀 / 他人会话 / 不存在一律 4004', async () => {
    const { svc, term } = connectedSvc([meta({}), meta({ id: 's2' })]);
    term.create('uuid-b', 'C:\\work', 's2');
    term.create('remote:s1', 'C:\\work');
    expect(await codeOf(svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'remote:s1' }, ctx))).toBe(4004);
    expect(await codeOf(svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'uuid-b' }, ctx))).toBe(4004);
    expect(await codeOf(svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'ghost' }, ctx))).toBe(4004);
    void svc.dispose();
  });

  it('attach 后桌面 PTY 输出带 terminalId 转发；detach 即止', async () => {
    const { svc, term, pushes } = connectedSvc([meta({})]);
    term.create('uuid-a', 'C:\\work', 's1');
    term.replay = 'DESK';
    const r = (await svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'uuid-a' }, ctx)) as { replay: string };
    expect(r.replay).toBe('DESK');

    const tap = (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.bind(svc);
    tap('uuid-a', 'hello');
    vi.advanceTimersByTime(200);
    expect(pushes).toEqual([{ method: 'terminal.data', params: { sessionId: 's1', terminalId: 'uuid-a', data: 'hello' } }]);

    await svc.rpc.handle('terminal.detach', { sessionId: 's1', terminalId: 'uuid-a' }, ctx);
    tap('uuid-a', 'more');
    vi.advanceTimersByTime(200);
    expect(pushes).toHaveLength(1);
    void svc.dispose();
  });

  it('对账摘除死附着：PTY 已死（桌面关 tab）后不再转发', async () => {
    const { svc, term, pushes } = connectedSvc([meta({})]);
    term.create('uuid-a', 'C:\\work', 's1');
    await svc.rpc.handle('terminal.attach', { sessionId: 's1', terminalId: 'uuid-a' }, ctx);
    term.dispose('uuid-a'); // 桌面关 tab
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);

    (svc as unknown as { ingestTerminalData: (id: string, d: string) => void }).ingestTerminalData.call(svc, 'uuid-a', 'x');
    vi.advanceTimersByTime(200);
    expect(pushes.filter((p) => p.method === 'terminal.data')).toEqual([]);
    void svc.dispose();
  });
});
