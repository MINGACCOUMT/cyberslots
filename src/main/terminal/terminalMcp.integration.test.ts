/**
 * 真实生产链集成测试：TerminalService → TerminalReadService → TerminalMcpProvider
 * → 临时 McpLoopback（含真实 server.mjs stdio 子进程）。
 *
 * 仅 mock `@lydell/node-pty`（避免真实 PTY）与平台隔离/日志副作用；
 * 其余服务链路全部使用生产实现。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { IPty } from '@lydell/node-pty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import type { SessionMeta } from '@shared/types';
import type { McpToolResult } from '../infra/mcpLoopback';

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

import { TerminalMcpProvider } from './TerminalMcpProvider';
import { TerminalReadService, type TerminalReadServiceOptions } from './TerminalReadService';
import { TerminalService } from './TerminalService';

interface FakePty {
  proc: IPty;
  kill: ReturnType<typeof vi.fn>;
  emitData: (data: string) => void;
  emitExit: (exitCode: number) => void;
}

function makePty(pid: number): FakePty {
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

function makeMeta(id: string, engine: SessionMeta['engine'] = 'opencode'): SessionMeta {
  return {
    id,
    engine,
    cwd: '/work',
    title: id,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    permissionMode: 'default',
    chatMode: 'work',
    modelId: '',
    planMode: false,
    pinned: false,
  };
}

function textOf(result: McpToolResult): string {
  const first = result.content[0];
  if (!first || first.type !== 'text') throw new Error('expected text content');
  return first.text;
}

function headerOf(text: string): Record<string, unknown> {
  const lines = text.split('\n');
  if (!lines[0]?.includes('UNTRUSTED TERMINAL DATA')) throw new Error('missing untrusted notice before header');
  return JSON.parse(lines[1] ?? '{}') as Record<string, unknown>;
}

function bodyOf(text: string): string {
  const marker = '----- BEGIN TERMINAL OUTPUT -----\n';
  const index = text.indexOf(marker);
  if (index < 0) throw new Error('missing terminal output separator');
  return text.slice(index + marker.length);
}

interface ChildRpcMessage {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function waitForChildClose(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish();
    }, 2_000);
    timer.unref?.();
    child.once('exit', finish);
    child.once('error', finish);
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      finish();
    }
  });
}

describe('terminal MCP production-chain integration', () => {
  const dirs: string[] = [];
  const injected: Array<{ terminal: TerminalService; read: TerminalReadService; provider: TerminalMcpProvider }> = [];
  let rootDir: string;
  let cwdA: string;
  let cwdB: string;
  let mcpDir: string;
  let spawned: FakePty[];
  let metas: Map<string, SessionMeta>;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cs-terminal-mcp-int-'));
    dirs.push(rootDir);
    cwdA = join(rootDir, 'cwd-a');
    cwdB = join(rootDir, 'cwd-b');
    mcpDir = join(rootDir, 'terminal-mcp');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    spawned = [];
    metas = new Map();
    ptyMock.spawn.mockReset();
    ptyMock.spawn.mockImplementation(() => {
      const fake = makePty(6000 + spawned.length);
      spawned.push(fake);
      return fake.proc;
    });
  });

  afterEach(async () => {
    for (const entry of injected.splice(0)) {
      await entry.provider.stop().catch(() => undefined);
      entry.read.dispose();
      entry.terminal.disposeAll();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  function setup(
    sessionIds: string[] = ['s1'],
    readOptions?: TerminalReadServiceOptions,
  ): {
    terminal: TerminalService;
    read: TerminalReadService;
    provider: TerminalMcpProvider;
  } {
    for (const id of sessionIds) metas.set(id, makeMeta(id));
    const terminal = new TerminalService();
    const read = new TerminalReadService(terminal, readOptions);
    const provider = new TerminalMcpProvider({
      dir: mcpDir,
      readService: read,
      resolveSession: (sessionId) => metas.get(sessionId),
      getClaudeMcpConfig: () => undefined,
    });
    injected.push({ terminal, read, provider });
    return { terminal, read, provider };
  }

  function callTool(
    provider: TerminalMcpProvider,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolResult> {
    return provider.gatewayMcpServer().execute(sessionId, name, args, { callId: 'integration-call' });
  }

  it('chains create → ANSI projection/paging → exit → cwd rebuild → disposeByOwner while remoteTap keeps raw ANSI', async () => {
    const { terminal, read, provider } = setup();
    const rawTap: string[] = [];
    terminal.setRemoteTap((id, data) => {
      if (id === 't1') rawTap.push(data);
    });

    terminal.create('t1', cwdA, 's1');
    expect(spawned).toHaveLength(1);
    const pty1 = spawned[0]!;
    pty1.emitData('\x1b[32mhel');
    pty1.emitData('lo\x1b[0m\r\n');
    pty1.emitData('world\n');
    expect(rawTap.join('')).toBe('\x1b[32mhello\x1b[0m\r\nworld\n');

    const listed = await callTool(provider, 's1', 'terminal_list', {});
    expect(listed.isError).toBeUndefined();
    expect(JSON.parse(textOf(listed))).toMatchObject({
      untrusted: true,
      notice: expect.stringMatching(/UNTRUSTED TERMINAL METADATA/i),
      terminals: [expect.objectContaining({ terminalId: 't1', initialCwd: cwdA, status: 'running' })],
    });

    const first = await callTool(provider, 's1', 'terminal_read', { tailLines: 10, maxChars: 5 });
    expect(first.isError).toBeUndefined();
    let text = textOf(first);
    let header = headerOf(text);
    expect(header).toMatchObject({
      terminalId: 't1',
      initialCwd: cwdA,
      status: 'running',
      truncated: true,
      overflow: false,
      rebuilt: false,
    });
    expect(header.continuation).toBe('truncated');
    expect(header.nextAction).toContain(`terminalId=${String(header.terminalId)}`);
    expect(header.nextAction).toContain(`after=${String(header.nextCursor)}`);
    let collected = bodyOf(text);
    let guard = 0;
    while (header.truncated === true && guard++ < 20) {
      const page = await callTool(provider, 's1', 'terminal_read', {
        terminalId: String(header.terminalId),
        after: String(header.nextCursor),
        maxChars: 5,
      });
      expect(page.isError).toBeUndefined();
      text = textOf(page);
      header = headerOf(text);
      collected += bodyOf(text);
    }
    expect(collected).toBe('hello\nworld\n');
    expect(header.truncated).toBe(false);
    expect(header.continuation).toBeUndefined();
    expect(header.nextAction).toBeUndefined();

    pty1.emitExit(7);
    const exitedList = await callTool(provider, 's1', 'terminal_list', {});
    expect(JSON.parse(textOf(exitedList)).terminals[0]).toMatchObject({
      terminalId: 't1',
      status: 'exited',
      shellExitCode: 7,
    });
    const exitedRead = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(exitedRead.isError).toBeUndefined();
    const exitedText = textOf(exitedRead);
    expect(headerOf(exitedText)).toMatchObject({ status: 'exited', shellExitCode: 7 });
    expect(bodyOf(exitedText)).toBe('hello\nworld\n');
    const oldCursor = String(headerOf(exitedText).nextCursor);

    terminal.create('t1', cwdB, 's1');
    expect(spawned).toHaveLength(2);
    const pty2 = spawned[1]!;
    pty2.emitData('new-branch\n');
    const rebuilt = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      after: oldCursor,
      maxChars: 100,
    });
    expect(rebuilt.isError).toBeUndefined();
    const rebuiltText = textOf(rebuilt);
    expect(headerOf(rebuiltText)).toMatchObject({
      terminalId: 't1',
      initialCwd: cwdB,
      status: 'running',
      incarnation: 2,
      rebuilt: true,
    });
    expect(bodyOf(rebuiltText)).toContain('new-branch\n');
    expect(rawTap.join('')).toContain('new-branch\n');

    expect(read.projectionCount).toBe(1);
    expect(terminal.disposeByOwner('s1')).toContain('t1');
    expect(terminal.has('t1')).toBe(false);
    expect(read.projectionCount).toBe(0);

    const afterDispose = await callTool(provider, 's1', 'terminal_read', { maxChars: 100 });
    expect(afterDispose.isError).toBe(true);
    expect(JSON.parse(textOf(afterDispose))).toMatchObject({ ok: false, code: 'NO_TERMINAL' });
    const listAfterDispose = await callTool(provider, 's1', 'terminal_list', {});
    expect(JSON.parse(textOf(listAfterDispose))).toMatchObject({ untrusted: true, terminals: [] });
  });

  it('drives per-terminal budget overflow/oldestCursor/historyAvailable and reads from earliest retained via after', async () => {
    const { terminal, provider } = setup(['s1'], { perTerminalBudgetChars: 6 });
    terminal.create('t1', cwdA, 's1');
    const pty1 = spawned[0]!;

    const initial = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(initial.isError).toBeUndefined();
    const initialText = textOf(initial);
    const initialHeader = headerOf(initialText);
    expect(initialHeader).toMatchObject({
      truncated: false,
      overflow: false,
      historyAvailable: true,
    });
    expect(bodyOf(initialText)).toBe('');
    const initialCursor = String(initialHeader.nextCursor);

    pty1.emitData('abcde');
    pty1.emitData('fg');
    const overflow = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      after: initialCursor,
      maxChars: 100,
    });
    expect(overflow.isError).toBeUndefined();
    const overflowText = textOf(overflow);
    const overflowHeader = headerOf(overflowText);
    expect(overflowHeader).toMatchObject({
      terminalId: 't1',
      status: 'running',
      truncated: false,
      overflow: true,
      historyAvailable: false,
      rebuilt: false,
    });
    expect(bodyOf(overflowText)).toBe('bcdefg');
    expect(typeof overflowHeader.oldestCursor).toBe('string');
    expect(overflowHeader.oldestCursor).not.toBe(initialCursor);

    const atOldest = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      after: String(overflowHeader.oldestCursor),
      maxChars: 100,
    });
    expect(atOldest.isError).toBeUndefined();
    const atOldestText = textOf(atOldest);
    expect(headerOf(atOldestText)).toMatchObject({
      overflow: false,
      truncated: false,
      historyAvailable: false,
    });
    expect(bodyOf(atOldestText)).toBe('bcdefg');
    expect(headerOf(atOldestText).oldestCursor).toBe(overflowHeader.oldestCursor);
  });

  it('drives global budget eviction with overflow/oldestCursor/historyAvailable and resumes from earliest retained', async () => {
    const { terminal, provider } = setup(['s1'], {
      perTerminalBudgetChars: 100,
      globalBudgetChars: 8,
    });
    terminal.create('t1', cwdA, 's1');
    const pty1 = spawned[0]!;
    pty1.emitData('11111');
    const first = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 2,
    });
    expect(first.isError).toBeUndefined();
    const firstText = textOf(first);
    expect(headerOf(firstText)).toMatchObject({ historyAvailable: true, overflow: false });
    expect(bodyOf(firstText)).toBe('11');
    const oldCursor = String(headerOf(firstText).nextCursor);

    terminal.create('t2', cwdA, 's1');
    const pty2 = spawned[1]!;
    pty2.emitData('22222');

    const evicted = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      after: oldCursor,
      maxChars: 100,
    });
    expect(evicted.isError).toBeUndefined();
    const evictedText = textOf(evicted);
    const evictedHeader = headerOf(evictedText);
    expect(evictedHeader).toMatchObject({
      overflow: true,
      truncated: false,
      historyAvailable: false,
    });
    expect(bodyOf(evictedText)).toBe('');
    expect(typeof evictedHeader.oldestCursor).toBe('string');

    pty1.emitData('abc');
    const resumed = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      after: String(evictedHeader.oldestCursor),
      maxChars: 100,
    });
    expect(resumed.isError).toBeUndefined();
    const resumedText = textOf(resumed);
    expect(headerOf(resumedText)).toMatchObject({
      overflow: false,
      truncated: false,
      historyAvailable: false,
    });
    expect(bodyOf(resumedText)).toBe('abc');

    const t2Read = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't2',
      tailLines: 10,
      maxChars: 100,
    });
    expect(t2Read.isError).toBeUndefined();
    expect(bodyOf(textOf(t2Read))).toBe('22222');
  });

  it('continues history on same-cwd exit→create and rebuilds the old cursor from earliest retained output', async () => {
    const { terminal, read, provider } = setup(['s1']);
    terminal.create('t1', cwdA, 's1');
    const pty1 = spawned[0]!;
    pty1.emitData('old-1\nold-2\n');
    const before = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(before.isError).toBeUndefined();
    const beforeText = textOf(before);
    expect(bodyOf(beforeText)).toBe('old-1\nold-2\n');
    const oldCursor = String(headerOf(beforeText).nextCursor);

    pty1.emitExit(0);
    const exited = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(exited.isError).toBeUndefined();
    expect(headerOf(textOf(exited))).toMatchObject({
      status: 'exited',
      incarnation: 1,
      shellExitCode: 0,
    });

    terminal.create('t1', cwdA, 's1');
    expect(spawned).toHaveLength(2);
    const pty2 = spawned[1]!;
    const carried = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(carried.isError).toBeUndefined();
    const carriedText = textOf(carried);
    expect(headerOf(carriedText)).toMatchObject({
      terminalId: 't1',
      incarnation: 2,
      status: 'running',
      historyAvailable: true,
      rebuilt: false,
    });
    expect(bodyOf(carriedText)).toBe('old-1\nold-2\n');

    pty2.emitData('new-1\n');
    const rebuilt = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      after: oldCursor,
      maxChars: 100,
    });
    expect(rebuilt.isError).toBeUndefined();
    const rebuiltText = textOf(rebuilt);
    expect(headerOf(rebuiltText)).toMatchObject({
      terminalId: 't1',
      incarnation: 2,
      rebuilt: true,
      status: 'running',
      overflow: false,
      truncated: false,
    });
    expect(bodyOf(rebuiltText)).toBe('old-1\nold-2\nnew-1\n');
    expect(read.projectionCount).toBe(1);
  });

  it('does not inherit exited history or the old cursor when another owner recreates the same terminal id', async () => {
    const { terminal, read, provider } = setup(['s1', 's2']);
    terminal.create('t1', cwdA, 's1');
    const pty1 = spawned[0]!;
    pty1.emitData('secret-s1\n');
    const s1Read = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(s1Read.isError).toBeUndefined();
    const s1Text = textOf(s1Read);
    expect(bodyOf(s1Text)).toBe('secret-s1\n');
    const oldCursor = String(headerOf(s1Text).nextCursor);
    pty1.emitExit(1);

    const replay = terminal.create('t1', cwdA, 's2');
    expect(replay).toBe('');
    expect(spawned).toHaveLength(2);
    const pty2 = spawned[1]!;
    const s2Before = await callTool(provider, 's2', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(s2Before.isError).toBeUndefined();
    const s2BeforeText = textOf(s2Before);
    expect(headerOf(s2BeforeText)).toMatchObject({
      terminalId: 't1',
      incarnation: 2,
      status: 'running',
      historyAvailable: true,
    });
    expect(bodyOf(s2BeforeText)).toBe('');

    pty2.emitData('public-s2\n');
    const s2Read = await callTool(provider, 's2', 'terminal_read', {
      terminalId: 't1',
      tailLines: 10,
      maxChars: 100,
    });
    expect(s2Read.isError).toBeUndefined();
    expect(bodyOf(textOf(s2Read))).toBe('public-s2\n');
    expect(bodyOf(textOf(s2Read))).not.toContain('secret-s1');

    const rebuilt = await callTool(provider, 's2', 'terminal_read', {
      terminalId: 't1',
      after: oldCursor,
      maxChars: 100,
    });
    expect(rebuilt.isError).toBeUndefined();
    const rebuiltText = textOf(rebuilt);
    expect(headerOf(rebuiltText)).toMatchObject({
      incarnation: 2,
      rebuilt: true,
      status: 'running',
      overflow: false,
    });
    expect(bodyOf(rebuiltText)).toBe('public-s2\n');
    expect(bodyOf(rebuiltText)).not.toContain('secret-s1');

    const s1List = await callTool(provider, 's1', 'terminal_list', {});
    expect(JSON.parse(textOf(s1List)).terminals).toEqual([]);
    expect(read.projectionCount).toBe(1);
  });

  it('evicts the oldest exited terminal after 65 exits and cleans projection/metadata', async () => {
    const { terminal, read, provider } = setup(['s1']);
    for (let i = 0; i < 65; i++) {
      const id = `t-${String(i).padStart(3, '0')}`;
      terminal.create(id, cwdA, 's1');
      const fake = spawned[i]!;
      fake.emitData(`out-${i}\n`);
      fake.emitExit(i);
    }
    expect(spawned).toHaveLength(65);
    expect(read.projectionCount).toBe(64);

    const listed = await callTool(provider, 's1', 'terminal_list', {});
    expect(listed.isError).toBeUndefined();
    const parsedList = JSON.parse(textOf(listed)) as {
      terminals: Array<{ terminalId: string; status: string; shellExitCode?: number }>;
    };
    expect(parsedList.terminals).toHaveLength(64);
    expect(parsedList.terminals.map((entry) => entry.terminalId)).not.toContain('t-000');
    expect(parsedList.terminals[0]).toMatchObject({
      terminalId: 't-001',
      status: 'exited',
      shellExitCode: 1,
    });
    expect(parsedList.terminals.at(-1)).toMatchObject({
      terminalId: 't-064',
      status: 'exited',
      shellExitCode: 64,
    });

    const evicted = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't-000',
      tailLines: 10,
      maxChars: 100,
    });
    expect(evicted.isError).toBe(true);
    const error = JSON.parse(textOf(evicted)) as {
      ok: false;
      code: string;
      candidates?: Array<{ terminalId: string }>;
    };
    expect(error).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(error.candidates).toHaveLength(64);
    expect(error.candidates?.some((entry) => entry.terminalId === 't-000')).toBe(false);

    const latest = await callTool(provider, 's1', 'terminal_read', {
      terminalId: 't-064',
      tailLines: 10,
      maxChars: 100,
    });
    expect(latest.isError).toBeUndefined();
    expect(bodyOf(textOf(latest))).toBe('out-64\n');
  });

  it('runs real server.mjs stdio child against real loopback and reads real ReadService output with session binding', async () => {
    const { terminal, read, provider } = setup(['s1', 's2']);
    const rawBody = 'raw "quote" \\ path\nline2\n';
    terminal.create('t1', cwdA, 's1');
    spawned[0]!.emitData(rawBody);
    terminal.create('t2', cwdA, 's2');
    spawned[1]!.emitData('secret-s2\n');

    const acpServer = provider.acpMcpServers('s1')[0]!;
    expect(acpServer.name).toBe(BUILTIN_MCP_SERVER_NAMES.terminal);
    const env = Object.fromEntries(acpServer.env.map((item) => [item.name, item.value]));
    expect(env.CYBERSLOTS_SESSION_ID).toBe('s1');
    const scriptPath = acpServer.args[0]!;
    expect(existsSync(scriptPath)).toBe(true);

    await vi.waitFor(() => expect(existsSync(join(mcpDir, 'endpoint.json'))).toBe(true), {
      timeout: 5_000,
    });
    const endpoint = JSON.parse(readFileSync(join(mcpDir, 'endpoint.json'), 'utf8')) as { port: number };
    expect(endpoint.port).toBeGreaterThan(0);

    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const queue: ChildRpcMessage[] = [];
    const waiters: Array<{
      resolve: (msg: ChildRpcMessage) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }> = [];
    let buf = '';
    let stderr = '';
    let childExited: Error | undefined;
    const failWaiters = (err: Error): void => {
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
    };
    child.on('error', (err) => {
      childExited = err;
      failWaiters(err);
    });
    child.on('exit', (code, signal) => {
      childExited = new Error(`server.mjs exited code=${String(code)} signal=${String(signal)} stderr=${stderr}`);
      failWaiters(childExited);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let index: number;
      while ((index = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, index).trim();
        buf = buf.slice(index + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as ChildRpcMessage;
        const waiter = waiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        } else {
          queue.push(msg);
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.on('error', () => undefined);
    child.stdout.on('error', () => undefined);
    child.stderr.on('error', () => undefined);

    const nextMessage = (timeoutMs = 60_000): Promise<ChildRpcMessage> => {
      const cached = queue.shift();
      if (cached) return Promise.resolve(cached);
      if (childExited) return Promise.reject(childExited);
      return new Promise<ChildRpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((item) => item.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`server.mjs response timeout; stderr=${stderr}`));
        }, timeoutMs);
        timer.unref?.();
        waiters.push({ resolve, reject, timer });
      });
    };
    const send = (msg: unknown): void => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
      const init = await nextMessage();
      expect(init.error).toBeUndefined();
      expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
        BUILTIN_MCP_SERVER_NAMES.terminal,
      );

      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const list = await nextMessage();
      const tools = (list.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map((tool) => tool.name)).toEqual(['terminal_list', 'terminal_read']);

      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'terminal_read', arguments: { tailLines: 10, maxChars: 100 } },
      });
      const call = await nextMessage();
      expect(call.error).toBeUndefined();
      const result = call.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();
      const output = result.content[0]!.text;
      expect(headerOf(output)).toMatchObject({
        terminalId: 't1',
        initialCwd: cwdA,
        status: 'running',
      });
      expect(output).toContain('UNTRUSTED TERMINAL DATA');
      expect(bodyOf(output)).toBe(rawBody);

      send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'terminal_read', arguments: { terminalId: 't2', maxChars: 100 } },
      });
      const crossSession = await nextMessage();
      const crossResult = crossSession.result as {
        content: Array<{ type: string; text: string }>;
        isError?: boolean;
      };
      expect(crossResult.isError).toBe(true);
      expect(JSON.parse(crossResult.content[0]!.text)).toMatchObject({
        ok: false,
        code: 'NOT_FOUND',
      });
      expect(crossResult.content[0]!.text).not.toContain('secret-s2');

      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'terminal_list', arguments: {} } });
      const listCall = await nextMessage();
      const listResult = listCall.result as { content: Array<{ type: string; text: string }> };
      const parsedList = JSON.parse(listResult.content[0]!.text) as {
        untrusted?: boolean;
        terminals: Array<{ terminalId: string }>;
      };
      expect(parsedList.untrusted).toBe(true);
      expect(parsedList.terminals.map((terminalEntry) => terminalEntry.terminalId)).toEqual(['t1']);
    } finally {
      await waitForChildClose(child);
      await provider.stop().catch(() => undefined);
      read.dispose();
      terminal.disposeAll();
    }
  }, 90_000);
});
