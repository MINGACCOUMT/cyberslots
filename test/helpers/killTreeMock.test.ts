import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

const spawnSpy = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => spawnSpy(...args),
  };
});

import { awaitEngineTreeExit, killEngineTree } from '../../src/main/engine/killTree';
import { mockKillEngineTree } from './killTreeMock';

function makeFakeChild(state: { exitCode?: number | null; signalCode?: NodeJS.Signals | null } = {}): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {
    exitCode: state.exitCode ?? null,
    signalCode: state.signalCode ?? null,
    kill: () => true,
  });
  return child;
}

describe('mockKillEngineTree parity & lifecycle', () => {
  it('matches killEngineTree public parameter arity (Contract 204)', () => {
    expect(mockKillEngineTree.length).toBe(killEngineTree.length);
  });

  it('kills live child asynchronously ({ group: false }) and awaitEngineTreeExit waits until exit', async () => {
    spawnSpy.mockClear();
    const child = makeFakeChild();
    let settled = false;
    const killSpy = vi.spyOn(child, 'kill').mockImplementation(() => {
      setTimeout(() => {
        Object.assign(child, { exitCode: 0 });
        child.emit('exit', 0, null);
      }, 15);
      return true;
    });

    mockKillEngineTree(child, { group: false });
    const waiting = awaitEngineTreeExit(child, 500).then(() => {
      settled = true;
    });

    expect(settled).toBe(false);
    await waiting;
    expect(settled).toBe(true);
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('kills live child when called with { group: true } without invoking spawn', async () => {
    spawnSpy.mockClear();
    const child = makeFakeChild();
    const killSpy = vi.spyOn(child, 'kill').mockImplementation(() => {
      setTimeout(() => {
        Object.assign(child, { exitCode: 0 });
        child.emit('exit', 0, null);
      }, 10);
      return true;
    });

    mockKillEngineTree(child, { group: true });
    await awaitEngineTreeExit(child, 500);

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('does not call kill on an already exited or signaled child', () => {
    const exited = makeFakeChild({ exitCode: 0 });
    const exitedKill = vi.spyOn(exited, 'kill');
    mockKillEngineTree(exited);
    expect(exitedKill).not.toHaveBeenCalled();

    const signaled = makeFakeChild({ signalCode: 'SIGTERM' });
    const signaledKill = vi.spyOn(signaled, 'kill');
    mockKillEngineTree(signaled);
    expect(signaledKill).not.toHaveBeenCalled();
  });
});
