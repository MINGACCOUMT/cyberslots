/**
 * session.deleted 终端生命周期接线回归：用真实 TerminalService + TerminalReadService
 * 与事件 fake 验证删除清 PTY/projection/remote handler，session.closed 不触发。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

import { TerminalReadService } from './TerminalReadService';
import { TerminalService } from './TerminalService';
import {
  attachTerminalSessionLifecycle,
  type TerminalSessionLifecycleEventBus,
} from './terminalSessionLifecycle';

interface FakePty {
  proc: IPty;
  kill: ReturnType<typeof vi.fn>;
  emitData: (data: string) => void;
  emitExit: (exitCode: number) => void;
}

function makePty(): FakePty {
  let data: ((chunk: string) => void) | undefined;
  let exit: ((event: { exitCode: number }) => void) | undefined;
  const kill = vi.fn();
  const proc = {
    pid: 6600,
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

class FakeEventBus implements TerminalSessionLifecycleEventBus {
  private readonly listeners = new Map<string, Set<(event: { sessionId: string }) => void>>();
  readonly subscribedTypes: string[] = [];

  on(type: 'session.deleted', listener: (event: { sessionId: string }) => void): () => void {
    this.subscribedTypes.push(type);
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  }

  emit(type: string, sessionId: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener({ sessionId });
    }
  }
}

describe('terminalSessionLifecycle', () => {
  let tmp: string;
  let spawned: FakePty[];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cs-terminal-lifecycle-'));
    spawned = [];
    ptyMock.spawn.mockReset();
    ptyMock.spawn.mockImplementation(() => {
      const fake = makePty();
      spawned.push(fake);
      return fake.proc;
    });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('session.deleted disposes matching PTY/projection via real services and invokes remote handler; session.closed does nothing', () => {
    const terminal = new TerminalService();
    const read = new TerminalReadService(terminal);
    const remote = { handleSessionDeleted: vi.fn() };
    const bus = new FakeEventBus();
    const detach = attachTerminalSessionLifecycle(bus, { terminal, remote });

    terminal.create('desk-s1', tmp, 's1');
    terminal.create('remote:s1', tmp);
    terminal.create('desk-s2', tmp, 's2');
    expect(spawned).toHaveLength(3);
    spawned[0]!.emitData('s1-output\n');
    spawned[1]!.emitData('remote-output\n');
    spawned[2]!.emitData('s2-output\n');
    expect(read.projectionCount).toBe(2);
    expect(bus.subscribedTypes).toEqual(['session.deleted']);

    bus.emit('session.closed', 's1');
    expect(spawned.map((fake) => fake.kill.mock.calls.length)).toEqual([0, 0, 0]);
    expect(terminal.has('desk-s1')).toBe(true);
    expect(terminal.has('remote:s1')).toBe(true);
    expect(read.projectionCount).toBe(2);
    expect(remote.handleSessionDeleted).not.toHaveBeenCalled();

    bus.emit('session.deleted', 's1');
    expect(spawned[0]!.kill).toHaveBeenCalledTimes(1);
    expect(spawned[1]!.kill).toHaveBeenCalledTimes(1);
    expect(spawned[2]!.kill).not.toHaveBeenCalled();
    expect(terminal.has('desk-s1')).toBe(false);
    expect(terminal.has('remote:s1')).toBe(false);
    expect(terminal.has('desk-s2')).toBe(true);
    expect(terminal.agentTerminalForOwner('s1', 'desk-s1')).toBeUndefined();
    expect(terminal.agentTerminalForOwner('s2', 'desk-s2')).toMatchObject({ status: 'running' });
    expect(read.projectionCount).toBe(1);
    expect(remote.handleSessionDeleted).toHaveBeenCalledTimes(1);
    expect(remote.handleSessionDeleted).toHaveBeenCalledWith('s1');

    detach();
    bus.emit('session.deleted', 's2');
    expect(spawned[2]!.kill).not.toHaveBeenCalled();
    expect(read.projectionCount).toBe(1);
    expect(remote.handleSessionDeleted).toHaveBeenCalledTimes(1);

    read.dispose();
    terminal.disposeAll();
  });
});
