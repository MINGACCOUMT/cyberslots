/**
 * TerminalService 接线测试：确认真 PTY 会话逻辑没有被 shell 策略抽取改坏。
 *
 * `@lydell/node-pty` 与 logger 全部 mock：本文件只验证 TerminalService 把
 * `shellProfile` 的 command / args 原样交给 `pty.spawn`，并保持 cwd 兜底、
 * owner 幂等补登、replay 回放、输出旁路、退出清理与 dispose kill 的既有行为。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WebContents } from 'electron';
import type { IPty } from '@lydell/node-pty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ptyMock = vi.hoisted(() => ({
  spawn: vi.fn(),
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));
vi.mock('@lydell/node-pty', () => ({ spawn: ptyMock.spawn }));
vi.mock('../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: ptyMock.isolate,
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { IPC } from '@shared/ipc';

import { resolveShellProfile } from '../platform/shellProfile';
import { TerminalService } from './TerminalService';
import type { TerminalAgentEvent } from './terminalAgentTypes';

interface FakePty {
  proc: IPty;
  emitData: (data: string) => void;
  emitExit: (exitCode: number) => void;
}

function makePty(): FakePty {
  let data: ((chunk: string) => void) | undefined;
  let exit: ((event: { exitCode: number }) => void) | undefined;
  const proc = {
    pid: 5511,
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
    kill: vi.fn(),
  } as unknown as IPty;
  return {
    proc,
    emitData: (chunk) => data?.(chunk),
    emitExit: (code) => exit?.({ exitCode: code }),
  };
}

function queuePty(): FakePty {
  const fake = makePty();
  ptyMock.spawn.mockReturnValueOnce(fake.proc);
  return fake;
}

function fakeTarget(): { target: WebContents; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  return { target: { isDestroyed: () => false, send } as unknown as WebContents, send };
}

function collectAgent(service: TerminalService): {
  events: TerminalAgentEvent[];
  unsubscribe: () => void;
} {
  const events: TerminalAgentEvent[] = [];
  const unsubscribe = service.subscribeAgent((event) => events.push(event));
  return { events, unsubscribe };
}

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cs-terminal-'));
  ptyMock.spawn.mockReset();
  ptyMock.spawn.mockImplementation(() => makePty().proc);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('TerminalService shell 接线', () => {
  it('把 shellProfile 的 command/args 原样交给 pty.spawn，并保留 PTY 选项', () => {
    queuePty();
    const service = new TerminalService();

    service.create('t1', tmp, 'owner-1');

    const expected = resolveShellProfile();
    expect(ptyMock.spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = ptyMock.spawn.mock.calls[0] as [
      string,
      string[],
      { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv },
    ];
    expect(command).toBe(expected.command);
    expect(args).toEqual(expected.args);
    expect(options).toMatchObject({
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: tmp,
    });
    expect(options.env).toBe(process.env);
  });

  it.skipIf(process.platform === 'win32')('POSIX 下存在的 $SHELL 被实际采用（args 为空数组）', () => {
    const shellPath = join(tmp, 'custom-shell');
    writeFileSync(shellPath, '');
    const saved = process.env.SHELL;
    process.env.SHELL = shellPath;
    try {
      queuePty();
      new TerminalService().create('t-shell', tmp);
      const [command, args] = ptyMock.spawn.mock.calls[0] as [string, string[]];
      expect(command).toBe(shellPath);
      expect(args).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.SHELL;
      else process.env.SHELL = saved;
    }
  });

  it('同 cwd 幂等命中：ownerless 补登 owner、同 owner 不重建并返回 replay', () => {
    const fake = queuePty();
    const service = new TerminalService();

    expect(service.create('t2', tmp)).toBe('');
    fake.emitData('hello');
    expect(service.create('t2', tmp, 'owner-a')).toBe('hello');
    expect(service.create('t2', tmp, 'owner-a')).toBe('hello');

    expect(ptyMock.spawn).toHaveBeenCalledTimes(1);
    expect(service.ownerOf('t2')).toBe('owner-a');
    expect(service.listByOwner('owner-a')).toEqual([{ id: 't2', cwd: tmp }]);
    expect(service.listByOwner('owner-b')).toEqual([]);
  });

  it('cwd 变化重建：spawn 成功后再 kill 旧 PTY 并按新 cwd 建立新会话', () => {
    const first = queuePty();
    const second = queuePty();
    const service = new TerminalService();

    service.create('t3', tmp);
    const next = join(tmp, 'next');
    mkdirSync(next);
    service.create('t3', next);

    expect(first.proc.kill).toHaveBeenCalledTimes(1);
    expect(ptyMock.spawn).toHaveBeenCalledTimes(2);
    expect(ptyMock.spawn.mock.calls[1]![2]).toMatchObject({ cwd: next });
    expect(second.proc.kill).not.toHaveBeenCalled();
  });

  it('不存在的 cwd 回落到 USERPROFILE / 进程 cwd（原兜底不变）', () => {
    const saved = process.env.USERPROFILE;
    process.env.USERPROFILE = tmp;
    try {
      queuePty();
      new TerminalService().create('t4', join(tmp, 'missing'));
      expect(ptyMock.spawn.mock.calls[0]![2]).toMatchObject({ cwd: tmp });
    } finally {
      if (saved === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = saved;
    }
  });

  it('输出同时进 replay、IPC target 与 remote tap', () => {
    const fake = queuePty();
    const { target, send } = fakeTarget();
    const tap = vi.fn();
    const service = new TerminalService();
    service.attach(target);
    service.setRemoteTap(tap);

    service.create('t5', tmp);
    fake.emitData('\u001b[32mok\u001b[0m');

    expect(service.replayOf('t5')).toBe('\u001b[32mok\u001b[0m');
    expect(send).toHaveBeenCalledWith(IPC.terminalData, { id: 't5', data: '\u001b[32mok\u001b[0m' });
    expect(tap).toHaveBeenCalledWith('t5', '\u001b[32mok\u001b[0m');
  });

  it('PTY 退出：广播 shell exited 摘要、live has/replayOf 清零，同 cwd 重建接续保留历史与退出摘要', () => {
    const first = queuePty();
    const second = queuePty();
    const { target, send } = fakeTarget();
    const service = new TerminalService();
    service.attach(target);
    service.create('t6', tmp);
    first.emitData('before-exit\r\n');

    first.emitExit(7);

    expect(service.has('t6')).toBe(false);
    expect(service.replayOf('t6')).toBeUndefined();
    const last = send.mock.calls.at(-1) as [string, { id: string; data: string }];
    expect(last[0]).toBe(IPC.terminalData);
    expect(last[1].id).toBe('t6');
    expect(last[1].data).toContain('[shell exited: 7]');

    // 重挂载同 cwd：接续历史与 [shell exited: 7] 摘要并播种给新 PTY
    const restored = service.create('t6', tmp);
    expect(restored).toContain('before-exit');
    expect(restored).toContain('[shell exited: 7]');
    expect(service.replayOf('t6')).toBe(restored);
    expect(ptyMock.spawn).toHaveBeenCalledTimes(2);

    // spawn 抛错时不得提前清掉 exitedReplays，后续重试仍能恢复退出前历史
    const third = queuePty();
    service.create('t6b', tmp);
    third.emitData('before-spawn-fail\r\n');
    third.emitExit(3);
    ptyMock.spawn.mockImplementationOnce(() => {
      throw new Error('EAGAIN temporary');
    });
    expect(() => service.create('t6b', tmp)).toThrow('EAGAIN temporary');
    queuePty();
    const afterRetry = service.create('t6b', tmp);
    expect(afterRetry).toContain('before-spawn-fail');
    expect(afterRetry).toContain('[shell exited: 3]');

    // 显式 dispose / disposeWhere 彻底清理 exitedReplays，避免泄到新建会话
    second.emitExit(0);
    expect(service.disposeWhere((id) => id === 't6')).toEqual(['t6']);
    expect(service.create('t6', tmp)).toBe('');
  });

  it('dispose 会 kill PTY 并移除会话；重复 dispose 无副作用', () => {
    ptyMock.isolate.mockClear();
    const fake = queuePty();
    const service = new TerminalService();
    service.create('t7', tmp);
    expect(ptyMock.isolate).toHaveBeenCalledWith({
      pid: 5511,
      kind: 'terminal',
      tag: 'terminal',
    });

    service.dispose('t7');
    service.dispose('t7');

    expect(fake.proc.kill).toHaveBeenCalledTimes(1);
    expect(service.has('t7')).toBe(false);
  });
});

describe('TerminalService Agent 生命周期与 metadata', () => {
  it('真实 spawn 才生成单调 incarnation；同 cwd 幂等 create 不换代、不重复发 created；cwd 变化 continuedHistory=false', () => {
    queuePty();
    queuePty();
    const service = new TerminalService();
    const { events } = collectAgent(service);

    service.create('t', tmp, 'owner-a');
    expect(service.agentTerminalForOwner('owner-a', 't')).toMatchObject({
      terminalId: 't',
      initialCwd: tmp,
      status: 'running',
      incarnation: 1,
    });

    service.create('t', tmp, 'owner-a');
    expect(service.ownerOf('t')).toBe('owner-a');
    expect(service.agentTerminalForOwner('owner-a', 't')?.incarnation).toBe(1);
    expect(events.filter((e) => e.type === 'created')).toHaveLength(1);

    const next = join(tmp, 'next');
    mkdirSync(next);
    service.create('t', next, 'owner-a');
    expect(service.agentTerminalForOwner('owner-a', 't')).toMatchObject({
      terminalId: 't',
      initialCwd: next,
      status: 'running',
      incarnation: 2,
    });
    const created = events.filter((e) => e.type === 'created');
    expect(created).toHaveLength(2);
    expect(created[1]).toMatchObject({
      id: 't',
      incarnation: 2,
      initialCwd: next,
      owner: 'owner-a',
      continuedHistory: false,
    });
    expect(events.find((e) => e.type === 'disposed')).toMatchObject({
      id: 't',
      incarnation: 1,
      owner: 'owner-a',
    });
  });

  it('自然退出：先写带 owner 的 exited metadata，再发 Agent exit，raw banner 与旧回放语义保持', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(123456);
    try {
      const fake = queuePty();
      const { target, send } = fakeTarget();
      const tap = vi.fn();
      const service = new TerminalService();
      service.attach(target);
      service.setRemoteTap(tap);
      const { events } = collectAgent(service);

      service.create('t', tmp, 'owner-1');
      fake.emitData('line1\r\n');
      expect(events.find((e) => e.type === 'data')).toMatchObject({
        id: 't',
        incarnation: 1,
        owner: 'owner-1',
        data: 'line1\r\n',
      });

      let metadataAtExit: ReturnType<TerminalService['agentTerminalForOwner']>;
      let sendCountAtExit = -1;
      const rawSendCountBeforeExit = send.mock.calls.length;
      const unsubscribeOrder = service.subscribeAgent((event) => {
        if (event.type === 'exit') {
          metadataAtExit = service.agentTerminalForOwner('owner-1', 't');
          sendCountAtExit = send.mock.calls.length;
        }
      });
      fake.emitExit(7);
      unsubscribeOrder();

      expect(sendCountAtExit).toBe(rawSendCountBeforeExit);
      expect(metadataAtExit).toMatchObject({
        terminalId: 't',
        initialCwd: tmp,
        status: 'exited',
        incarnation: 1,
        shellExitCode: 7,
        lastOutputAt: 123456,
      });
      expect(events.find((e) => e.type === 'exit')).toMatchObject({
        id: 't',
        incarnation: 1,
        owner: 'owner-1',
        shellExitCode: 7,
        lastOutputAt: 123456,
      });

      const banner = '\r\n\u001b[90m[shell exited: 7]\u001b[0m\r\n';
      expect(send.mock.calls.at(-1)).toEqual([IPC.terminalData, { id: 't', data: banner }]);
      expect(tap).toHaveBeenLastCalledWith('t', banner);

      expect(service.has('t')).toBe(false);
      expect(service.replayOf('t')).toBeUndefined();
      expect(service.ownerOf('t')).toBeUndefined();
      expect(service.listByOwner('owner-1')).toEqual([]);
      expect(service.listAgentTerminals('owner-1')).toEqual([
        {
          terminalId: 't',
          initialCwd: tmp,
          status: 'exited',
          incarnation: 1,
          shellExitCode: 7,
          lastOutputAt: 123456,
        },
      ]);

      const eventCountAfterExit = events.length;
      const sendCountAfterExit = send.mock.calls.length;
      const tapCountAfterExit = tap.mock.calls.length;
      fake.emitData('late');
      fake.emitExit(99);
      expect(events).toHaveLength(eventCountAfterExit);
      expect(send).toHaveBeenCalledTimes(sendCountAfterExit);
      expect(tap).toHaveBeenCalledTimes(tapCountAfterExit);
      expect(service.agentTerminalForOwner('owner-1', 't')).toMatchObject({
        status: 'exited',
        shellExitCode: 7,
      });

      queuePty();
      const restored = service.create('t', tmp, 'owner-1');
      expect(restored).toContain('line1');
      expect(restored).toContain('[shell exited: 7]');
      expect(restored).not.toContain('late');
      expect(service.agentTerminalForOwner('owner-1', 't')).toMatchObject({
        status: 'running',
        incarnation: 2,
        initialCwd: tmp,
      });
      expect(events.filter((e) => e.type === 'created').at(-1)).toMatchObject({
        id: 't',
        incarnation: 2,
        continuedHistory: true,
        owner: 'owner-1',
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('spawn 失败不丢旧 exited 记录、不发 created/exit，重试成功才换新 incarnation', () => {
    const fake = queuePty();
    const service = new TerminalService();
    const { events } = collectAgent(service);
    service.create('t', tmp, 'owner');
    fake.emitData('before\r\n');
    fake.emitExit(2);

    const exitedBefore = service.agentTerminalForOwner('owner', 't');
    const createdBefore = events.filter((e) => e.type === 'created').length;
    const exitBefore = events.filter((e) => e.type === 'exit').length;
    ptyMock.spawn.mockImplementationOnce(() => {
      throw new Error('EAGAIN temporary');
    });
    expect(() => service.create('t', tmp, 'owner')).toThrow('EAGAIN temporary');
    expect(service.agentTerminalForOwner('owner', 't')).toEqual(exitedBefore);
    expect(events.filter((e) => e.type === 'created')).toHaveLength(createdBefore);
    expect(events.filter((e) => e.type === 'exit')).toHaveLength(exitBefore);

    queuePty();
    const restored = service.create('t', tmp, 'owner');
    expect(restored).toContain('before');
    expect(service.agentTerminalForOwner('owner', 't')).toMatchObject({
      status: 'running',
      incarnation: 2,
    });
    expect(events.filter((e) => e.type === 'created').at(-1)).toMatchObject({
      incarnation: 2,
      continuedHistory: true,
    });
  });

  it('ownerless 也发 data 且后续 create 可补 owner；Agent 订阅与 remoteTap 互相独立；metadata 排除 remote:', () => {
    const fake = queuePty();
    const service = new TerminalService();
    const tap = vi.fn();
    service.setRemoteTap(tap);
    const { events } = collectAgent(service);

    service.create('ownerless', tmp);
    fake.emitData('hi');
    expect(tap).toHaveBeenCalledWith('ownerless', 'hi');
    expect(events.find((e) => e.type === 'data')).toMatchObject({
      id: 'ownerless',
      incarnation: 1,
      data: 'hi',
    });
    expect(events.find((e) => e.type === 'data')).not.toHaveProperty('owner');
    expect(service.listAgentTerminals('owner-x')).toEqual([]);
    expect(service.agentTerminalForOwner('owner-x', 'ownerless')).toBeUndefined();

    service.create('ownerless', tmp, 'owner-x');
    expect(service.ownerOf('ownerless')).toBe('owner-x');
    expect(service.listAgentTerminals('owner-x').map((e) => e.terminalId)).toEqual(['ownerless']);
    fake.emitData('hi2');
    expect(events.filter((e) => e.type === 'data').at(-1)).toMatchObject({
      id: 'ownerless',
      incarnation: 1,
      owner: 'owner-x',
      data: 'hi2',
    });
    expect(events.filter((e) => e.type === 'created' && e.id === 'ownerless')).toHaveLength(1);

    const remoteFake = queuePty();
    service.create('remote:s1', tmp, 'owner-x');
    remoteFake.emitData('r');
    expect(tap).toHaveBeenCalledWith('remote:s1', 'r');
    expect(events.filter((e) => e.type === 'created' && e.id === 'remote:s1')).toHaveLength(1);
    expect(service.listAgentTerminals('owner-x').map((e) => e.terminalId)).not.toContain('remote:s1');
    expect(service.agentTerminalForOwner('owner-x', 'remote:s1')).toBeUndefined();
  });

  it('旧 proc 迟到 data/exit 对 replay、raw IPC、remoteTap、Agent 投影与 exited metadata 零影响', () => {
    const oldFake = queuePty();
    const newFake = queuePty();
    const { target, send } = fakeTarget();
    const tap = vi.fn();
    const service = new TerminalService();
    service.attach(target);
    service.setRemoteTap(tap);
    const { events } = collectAgent(service);

    service.create('t', tmp, 'owner');
    oldFake.emitData('before');
    const next = join(tmp, 'next');
    mkdirSync(next);
    service.create('t', next, 'owner');

    const eventCount = events.length;
    const sendCount = send.mock.calls.length;
    const tapCount = tap.mock.calls.length;
    oldFake.emitData('LATE-DATA');
    oldFake.emitExit(99);
    expect(events).toHaveLength(eventCount);
    expect(send).toHaveBeenCalledTimes(sendCount);
    expect(tap).toHaveBeenCalledTimes(tapCount);
    expect(service.replayOf('t')).toBe('');
    expect(service.agentTerminalForOwner('owner', 't')).toMatchObject({
      status: 'running',
      incarnation: 2,
      initialCwd: next,
    });
    expect(events.some((e) => e.type === 'data' && e.data === 'LATE-DATA')).toBe(false);
    expect(events.some((e) => e.type === 'exit')).toBe(false);

    newFake.emitData('new');
    newFake.emitExit(0);
    expect(service.agentTerminalForOwner('owner', 't')).toMatchObject({
      status: 'exited',
      incarnation: 2,
      shellExitCode: 0,
    });
  });

  it('dispose/disposeWhere/disposeAll 发显式清理事件并回收 live + exited', () => {
    const service = new TerminalService();
    const { events } = collectAgent(service);

    const live1 = queuePty();
    service.create('t1', tmp, 'owner-a');
    live1.emitData('1');
    service.dispose('t1');
    expect(service.has('t1')).toBe(false);
    expect(live1.proc.kill).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'disposed')).toContainEqual({
      type: 'disposed',
      id: 't1',
      incarnation: 1,
      owner: 'owner-a',
    });

    const exited2 = queuePty();
    service.create('t2', tmp, 'owner-a');
    exited2.emitExit(4);
    service.dispose('t2');
    expect(service.agentTerminalForOwner('owner-a', 't2')).toBeUndefined();
    expect(events.filter((e) => e.type === 'disposed')).toContainEqual({
      type: 'disposed',
      id: 't2',
      incarnation: 2,
      owner: 'owner-a',
    });

    queuePty();
    service.create('t3', tmp, 'owner-b');
    expect(service.disposeWhere((id) => id === 't3')).toEqual(['t3']);
    expect(service.has('t3')).toBe(false);
    expect(events.filter((e) => e.type === 'disposed')).toContainEqual({
      type: 'disposed',
      id: 't3',
      incarnation: 3,
      owner: 'owner-b',
    });

    const live4 = queuePty();
    service.create('t4', tmp, 'owner-a');
    const exited5 = queuePty();
    service.create('t5', tmp, 'owner-b');
    exited5.emitExit(5);
    events.length = 0;
    service.disposeAll();
    expect(service.has('t4')).toBe(false);
    expect(service.agentTerminalForOwner('owner-a', 't4')).toBeUndefined();
    expect(service.agentTerminalForOwner('owner-b', 't5')).toBeUndefined();
    expect(live4.proc.kill).toHaveBeenCalledTimes(1);
    expect(
      events
        .filter((e) => e.type === 'disposed')
        .map((e) => e.id)
        .sort(),
    ).toEqual(['t4', 't5']);
  });

  it('disposeByOwner 只回收 exact owner 的 live + exited，并排除 remote:', () => {
    const service = new TerminalService();
    const { events } = collectAgent(service);
    queuePty();
    service.create('live-a', tmp, 'owner-a');
    const exitedA = queuePty();
    service.create('exited-a', tmp, 'owner-a');
    exitedA.emitExit(0);
    queuePty();
    service.create('live-b', tmp, 'owner-b');
    queuePty();
    service.create('remote:s9', tmp, 'owner-a');

    const removed = service.disposeByOwner('owner-a');
    expect(removed.sort()).toEqual(['exited-a', 'live-a']);
    expect(service.has('live-a')).toBe(false);
    expect(service.agentTerminalForOwner('owner-a', 'exited-a')).toBeUndefined();
    expect(service.has('live-b')).toBe(true);
    expect(service.has('remote:s9')).toBe(true);
    expect(
      events
        .filter((e) => e.type === 'disposed')
        .map((e) => e.id)
        .sort(),
    ).toEqual(['exited-a', 'live-a']);
  });

  it('live 同 id+cwd 跨 owner：dispose 旧 PTY 并按新 owner 重建，continuedHistory=false 不返回旧 replay', () => {
    const first = queuePty();
    const second = queuePty();
    const service = new TerminalService();
    const { events } = collectAgent(service);

    service.create('t', tmp, 'owner-a');
    first.emitData('secret-a');
    expect(service.create('t', tmp, 'owner-b')).toBe('');

    expect(first.proc.kill).toHaveBeenCalledTimes(1);
    expect(ptyMock.spawn).toHaveBeenCalledTimes(2);
    expect(service.ownerOf('t')).toBe('owner-b');
    expect(service.listByOwner('owner-a')).toEqual([]);
    expect(service.listByOwner('owner-b')).toEqual([{ id: 't', cwd: tmp }]);
    expect(service.agentTerminalForOwner('owner-a', 't')).toBeUndefined();
    expect(service.agentTerminalForOwner('owner-b', 't')).toMatchObject({
      status: 'running',
      incarnation: 2,
      initialCwd: tmp,
    });
    expect(events.find((e) => e.type === 'disposed')).toMatchObject({
      id: 't',
      incarnation: 1,
      owner: 'owner-a',
    });
    expect(events.filter((e) => e.type === 'created').at(-1)).toMatchObject({
      id: 't',
      incarnation: 2,
      owner: 'owner-b',
      continuedHistory: false,
    });

    first.emitData('late');
    first.emitExit(0);
    expect(service.replayOf('t')).toBe('');
    expect(events.some((e) => e.type === 'data' && e.data === 'late')).toBe(false);
    second.emitData('new-b');
    expect(service.replayOf('t')).toBe('new-b');
  });

  it('live cwd 变化 spawn 失败：旧 live/replay/owner 保持且无 disposed，重试成功后换代并隔离迟到事件', () => {
    const first = queuePty();
    const service = new TerminalService();
    const { events } = collectAgent(service);
    service.create('t', tmp, 'owner-a');
    first.emitData('old-replay');
    const next = join(tmp, 'next');
    mkdirSync(next);

    ptyMock.spawn.mockImplementationOnce(() => {
      throw new Error('EAGAIN live cwd');
    });
    expect(() => service.create('t', next, 'owner-a')).toThrow('EAGAIN live cwd');
    expect(first.proc.kill).not.toHaveBeenCalled();
    expect(service.has('t')).toBe(true);
    expect(service.ownerOf('t')).toBe('owner-a');
    expect(service.replayOf('t')).toBe('old-replay');
    expect(service.agentTerminalForOwner('owner-a', 't')).toMatchObject({
      status: 'running',
      incarnation: 1,
      initialCwd: tmp,
    });
    expect(events.some((e) => e.type === 'disposed')).toBe(false);
    expect(events.filter((e) => e.type === 'created')).toHaveLength(1);
    first.emitData('+more');
    expect(service.replayOf('t')).toBe('old-replay+more');

    const second = queuePty();
    expect(service.create('t', next, 'owner-a')).toBe('');
    expect(first.proc.kill).toHaveBeenCalledTimes(1);
    expect(service.ownerOf('t')).toBe('owner-a');
    expect(service.agentTerminalForOwner('owner-a', 't')).toMatchObject({
      status: 'running',
      incarnation: 2,
      initialCwd: next,
    });
    expect(events.filter((e) => e.type === 'disposed')).toMatchObject([
      { type: 'disposed', id: 't', incarnation: 1, owner: 'owner-a' },
    ]);
    expect(events.filter((e) => e.type === 'created').at(-1)).toMatchObject({
      id: 't',
      incarnation: 2,
      initialCwd: next,
      continuedHistory: false,
    });

    const eventCount = events.length;
    first.emitData('LATE');
    first.emitExit(99);
    expect(events).toHaveLength(eventCount);
    expect(service.replayOf('t')).toBe('');
    expect(service.agentTerminalForOwner('owner-a', 't')).toMatchObject({
      status: 'running',
      incarnation: 2,
      initialCwd: next,
    });
    second.emitData('new-cwd');
    expect(service.replayOf('t')).toBe('new-cwd');
  });

  it('live owner 冲突 spawn 失败：旧 owner/replay 保持且无 disposed，重试成功按新 owner 重建', () => {
    const first = queuePty();
    const service = new TerminalService();
    const { events } = collectAgent(service);
    service.create('t', tmp, 'owner-a');
    first.emitData('kept');

    ptyMock.spawn.mockImplementationOnce(() => {
      throw new Error('EAGAIN owner conflict');
    });
    expect(() => service.create('t', tmp, 'owner-b')).toThrow('EAGAIN owner conflict');
    expect(first.proc.kill).not.toHaveBeenCalled();
    expect(service.ownerOf('t')).toBe('owner-a');
    expect(service.replayOf('t')).toBe('kept');
    expect(service.agentTerminalForOwner('owner-a', 't')).toMatchObject({
      status: 'running',
      incarnation: 1,
    });
    expect(service.agentTerminalForOwner('owner-b', 't')).toBeUndefined();
    expect(events.some((e) => e.type === 'disposed')).toBe(false);
    expect(events.filter((e) => e.type === 'created')).toHaveLength(1);
    first.emitData('+more');
    expect(service.replayOf('t')).toBe('kept+more');

    const second = queuePty();
    expect(service.create('t', tmp, 'owner-b')).toBe('');
    expect(first.proc.kill).toHaveBeenCalledTimes(1);
    expect(service.ownerOf('t')).toBe('owner-b');
    expect(service.agentTerminalForOwner('owner-a', 't')).toBeUndefined();
    expect(service.agentTerminalForOwner('owner-b', 't')).toMatchObject({
      status: 'running',
      incarnation: 2,
    });
    expect(events.filter((e) => e.type === 'disposed')).toMatchObject([
      { type: 'disposed', id: 't', incarnation: 1, owner: 'owner-a' },
    ]);
    expect(events.filter((e) => e.type === 'created').at(-1)).toMatchObject({
      id: 't',
      incarnation: 2,
      owner: 'owner-b',
      continuedHistory: false,
    });

    const eventCount = events.length;
    first.emitData('late');
    first.emitExit(7);
    expect(events).toHaveLength(eventCount);
    expect(service.replayOf('t')).toBe('');
    expect(service.has('t')).toBe(true);
    second.emitData('new-owner');
    expect(service.replayOf('t')).toBe('new-owner');
  });

  it('exited 同 id+cwd 跨 owner 不继承 raw replay；ownerless 历史可续接给新 owner', () => {
    const service = new TerminalService();
    const { events } = collectAgent(service);

    const first = queuePty();
    service.create('t', tmp, 'owner-a');
    first.emitData('secret-a\r\n');
    first.emitExit(7);
    const other = queuePty();
    expect(service.create('t', tmp, 'owner-b')).toBe('');
    expect(other.proc.kill).not.toHaveBeenCalled();
    expect(service.replayOf('t')).toBe('');
    expect(service.ownerOf('t')).toBe('owner-b');
    expect(service.listAgentTerminals('owner-a')).toEqual([]);
    expect(service.listAgentTerminals('owner-b').map((e) => e.terminalId)).toEqual(['t']);
    expect(events.filter((e) => e.type === 'created').at(-1)).toMatchObject({
      id: 't',
      incarnation: 2,
      owner: 'owner-b',
      continuedHistory: false,
    });

    const owned = queuePty();
    service.create('v', tmp, 'owner-a');
    owned.emitData('secret-v\r\n');
    owned.emitExit(0);
    queuePty();
    expect(service.create('v', tmp)).toBe('');
    expect(service.ownerOf('v')).toBeUndefined();
    expect(service.replayOf('v')).toBe('');
    expect(events.filter((e) => e.type === 'created' && e.id === 'v').at(-1)).toMatchObject({
      id: 'v',
      incarnation: 4,
      continuedHistory: false,
    });

    const ownerless = queuePty();
    service.create('u', tmp);
    ownerless.emitData('anon\r\n');
    ownerless.emitExit(0);
    queuePty();
    expect(service.create('u', tmp, 'owner-c')).toContain('anon');
    expect(events.filter((e) => e.type === 'created' && e.id === 'u').at(-1)).toMatchObject({
      id: 'u',
      incarnation: 6,
      owner: 'owner-c',
      continuedHistory: true,
    });
  });

  it('disposeByOwner 精确回收 remote:<owner>（live + exited），其他 remote 绝不动', () => {
    const service = new TerminalService();
    const { events } = collectAgent(service);
    const remoteLive = queuePty();
    service.create('remote:owner-a', tmp);
    const remoteExited = queuePty();
    service.create('remote:owner-b', tmp);
    remoteExited.emitExit(0);
    const otherRemote = queuePty();
    service.create('remote:owner-a-extra', tmp);
    queuePty();
    service.create('desk-a', tmp, 'owner-a');

    const removed = service.disposeByOwner('owner-a');
    expect(removed.sort()).toEqual(['desk-a', 'remote:owner-a']);
    expect(remoteLive.proc.kill).toHaveBeenCalledTimes(1);
    expect(service.has('remote:owner-a')).toBe(false);
    expect(service.has('desk-a')).toBe(false);
    expect(service.has('remote:owner-a-extra')).toBe(true);
    expect(otherRemote.proc.kill).not.toHaveBeenCalled();

    expect(service.disposeByOwner('owner-b')).toEqual(['remote:owner-b']);
    expect(service.disposeByOwner('owner-b')).toEqual([]);
    expect(
      events
        .filter((e) => e.type === 'disposed')
        .map((e) => e.id)
        .sort(),
    ).toEqual(['desk-a', 'remote:owner-a', 'remote:owner-b']);
  });

  it('exited FIFO（插入序）超过 64 条时淘汰最旧记录并发出 evicted 事件', () => {
    const service = new TerminalService();
    const { events } = collectAgent(service);
    for (let i = 0; i < 65; i++) {
      const fake = queuePty();
      const id = `t-${String(i).padStart(3, '0')}`;
      service.create(id, tmp, 'owner');
      fake.emitExit(i);
    }
    const evicted = events.filter((e) => e.type === 'evicted');
    expect(evicted).toHaveLength(1);
    expect(evicted[0]).toMatchObject({
      type: 'evicted',
      id: 't-000',
      incarnation: 1,
      owner: 'owner',
    });
    expect(service.agentTerminalForOwner('owner', 't-000')).toBeUndefined();
    expect(service.agentTerminalForOwner('owner', 't-064')).toMatchObject({
      status: 'exited',
      incarnation: 65,
      shellExitCode: 64,
    });
    expect(service.listAgentTerminals('owner')).toHaveLength(64);
  });
});
