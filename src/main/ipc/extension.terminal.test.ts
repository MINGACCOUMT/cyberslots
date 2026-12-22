import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const loginEnv = vi.hoisted(() => ({ waitForDarwinLoginShellEnv: vi.fn<() => Promise<void>>() }));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false, getAppPath: () => '/tmp' },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  shell: { openPath: vi.fn() },
}));

vi.mock('../util/ipcHandle', () => ({
  handleIpc: (channel: string, fn: (...args: unknown[]) => unknown) => {
    handlers.set(channel, fn);
  },
}));

vi.mock('../platform/loginShellPath', () => ({
  waitForDarwinLoginShellEnv: () => loginEnv.waitForDarwinLoginShellEnv(),
}));

import { IPC } from '@shared/ipc';
import { registerExtensionIpc } from './extension.ipc';
import type { IpcRegisterContext } from './types';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('extension.ipc terminalCreate owner wiring', () => {
  beforeEach(() => {
    handlers.clear();
    loginEnv.waitForDarwinLoginShellEnv.mockReset();
  });

  it('awaits waitForDarwinLoginShellEnv before forwarding (id, cwd, owner) to terminal.create', async () => {
    const gate = deferred<void>();
    const events: string[] = [];
    loginEnv.waitForDarwinLoginShellEnv.mockImplementation(async () => {
      events.push('wait-start');
      await gate.promise;
      events.push('wait-done');
    });

    const create = vi.fn((id: string, cwd: string, owner?: string) => {
      events.push('create');
      return `replay:${id}:${cwd}:${owner ?? ''}`;
    });
    const ctx = {
      settings: {},
      skillService: {},
      browser: {},
      computer: {},
      terminal: { create, input: vi.fn(), resize: vi.fn(), dispose: vi.fn() },
      apps: {},
    } as unknown as IpcRegisterContext;

    registerExtensionIpc(ctx);
    const handler = handlers.get(IPC.terminalCreate);
    expect(handler).toBeDefined();

    const pending = handler!({}, 'term-1', '/repo/work', 'session-1') as Promise<string>;
    expect(loginEnv.waitForDarwinLoginShellEnv).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['wait-start']);
    expect(create).not.toHaveBeenCalled();

    gate.resolve();
    await expect(pending).resolves.toBe('replay:term-1:/repo/work:session-1');
    expect(events).toEqual(['wait-start', 'wait-done', 'create']);
    expect(create).toHaveBeenCalledWith('term-1', '/repo/work', 'session-1');
  });
});
