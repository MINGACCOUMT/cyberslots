import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  TERMINAL_FLUSH_MS,
  clearRemoteTerminalBuffers,
  handleRemoteSessionDeleted,
  ingestRemoteTerminalData,
  type RemoteTerminalBuffer,
  type RemoteTerminalDataPayload,
  type RemoteTerminalLifecycleHost,
} from './remoteTerminalLifecycle';

function makeHost(opts?: { enabled?: boolean; connected?: boolean }) {
  const attachedTerminals = new Map<string, string>();
  const terminalBuffers = new Map<string, RemoteTerminalBuffer>();
  const alive = new Set<string>(['s1', 's2']);
  const disposedTerminals: string[] = [];
  const pushes: RemoteTerminalDataPayload[] = [];
  const state = {
    disposed: false,
    enabled: opts?.enabled ?? true,
    connected: opts?.connected ?? true,
  };
  const host: RemoteTerminalLifecycleHost = {
    attachedTerminals,
    terminalBuffers,
    isDisposed: () => state.disposed,
    isEnabled: () => state.enabled,
    anyConnected: () => state.connected,
    sessionExists: (sessionId) => alive.has(sessionId),
    disposeTerminal: (terminalId) => {
      disposedTerminals.push(terminalId);
    },
    pushTerminalData: (payload) => {
      pushes.push(payload);
    },
  };
  return { host, attachedTerminals, terminalBuffers, alive, disposedTerminals, pushes, state };
}

describe('remoteTerminalLifecycle 纯叶子', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('同窗口合并并 150ms flush；未附着桌面 key 忽略', () => {
    const { host, attachedTerminals, terminalBuffers, pushes } = makeHost();
    attachedTerminals.set('uuid-a', 's1');
    ingestRemoteTerminalData(host, 'remote:s1', 'a');
    ingestRemoteTerminalData(host, 'remote:s1', 'b');
    ingestRemoteTerminalData(host, 'uuid-a', 'x');
    ingestRemoteTerminalData(host, 'uuid-unattached', 'ignored');
    expect(terminalBuffers.size).toBe(2);

    vi.advanceTimersByTime(TERMINAL_FLUSH_MS - 1);
    expect(pushes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(pushes).toHaveLength(2);
    expect(pushes).toEqual(
      expect.arrayContaining([
        { sessionId: 's1', data: 'ab' },
        { sessionId: 's1', terminalId: 'uuid-a', data: 'x' },
      ]),
    );
    expect(terminalBuffers.size).toBe(0);
  });

  it('销毁 / 禁用 / 断线时不建缓冲', () => {
    const { host, terminalBuffers, pushes, state } = makeHost();
    state.disposed = true;
    ingestRemoteTerminalData(host, 'remote:s1', 'a');
    state.disposed = false;
    state.enabled = false;
    ingestRemoteTerminalData(host, 'remote:s1', 'b');
    state.enabled = true;
    state.connected = false;
    ingestRemoteTerminalData(host, 'remote:s1', 'c');
    expect(terminalBuffers.size).toBe(0);
    vi.advanceTimersByTime(TERMINAL_FLUSH_MS + 10);
    expect(pushes).toEqual([]);
  });

  it('会话删除清理该会话附着与定时器，其他会话不动', () => {
    const { host, attachedTerminals, terminalBuffers, pushes } = makeHost();
    attachedTerminals.set('uuid-a', 's1');
    attachedTerminals.set('uuid-b', 's2');
    ingestRemoteTerminalData(host, 'remote:s1', 'r1');
    ingestRemoteTerminalData(host, 'uuid-a', 'd1');
    ingestRemoteTerminalData(host, 'remote:s2', 'r2');
    ingestRemoteTerminalData(host, 'uuid-b', 'd2');

    handleRemoteSessionDeleted(host, 's1');
    expect(attachedTerminals.has('uuid-a')).toBe(false);
    expect(attachedTerminals.get('uuid-b')).toBe('s2');
    expect([...terminalBuffers.values()].every((buf) => buf.sessionId === 's2')).toBe(true);

    vi.advanceTimersByTime(TERMINAL_FLUSH_MS + 10);
    expect(pushes).toHaveLength(2);
    expect(pushes.every((payload) => payload.sessionId === 's2')).toBe(true);
  });

  it('已删会话迟到输出：清状态并精确回收 remote: PTY，桌面 id 不杀', () => {
    const { host, attachedTerminals, terminalBuffers, alive, disposedTerminals, pushes } = makeHost();
    attachedTerminals.set('uuid-a', 's1');
    attachedTerminals.set('uuid-b', 's2');
    ingestRemoteTerminalData(host, 'remote:s1', 'before-delete');

    alive.delete('s1');
    ingestRemoteTerminalData(host, 'uuid-a', 'late-desktop');
    expect(disposedTerminals).toEqual([]);
    expect(attachedTerminals.has('uuid-a')).toBe(false);
    expect(attachedTerminals.get('uuid-b')).toBe('s2');
    expect(terminalBuffers.size).toBe(0);

    ingestRemoteTerminalData(host, 'remote:s1', 'late-remote');
    expect(disposedTerminals).toEqual(['remote:s1']);
    vi.advanceTimersByTime(TERMINAL_FLUSH_MS + 10);
    expect(pushes).toEqual([]);
  });

  it('timer 触发时复查最新 sessionExists：删除后迟到 flush 不外发', () => {
    const { host, alive, terminalBuffers, pushes } = makeHost();
    ingestRemoteTerminalData(host, 'remote:s1', 'buffered');
    expect(terminalBuffers.size).toBe(1);

    alive.delete('s1');
    vi.advanceTimersByTime(TERMINAL_FLUSH_MS);
    expect(terminalBuffers.size).toBe(0);
    expect(pushes).toEqual([]);
  });

  it('clearRemoteTerminalBuffers 撤销全部定时器并清空缓冲', () => {
    const { host, terminalBuffers, pushes } = makeHost();
    ingestRemoteTerminalData(host, 'remote:s1', 'a');
    ingestRemoteTerminalData(host, 'remote:s2', 'b');

    clearRemoteTerminalBuffers(host);
    expect(terminalBuffers.size).toBe(0);
    vi.advanceTimersByTime(TERMINAL_FLUSH_MS + 10);
    expect(pushes).toEqual([]);
  });
});
