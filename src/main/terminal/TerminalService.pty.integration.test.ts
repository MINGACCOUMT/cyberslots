/**
 * 可复现真实 PTY 集成探针：默认 skip，仅 CS_TERMINAL_PTY_PROBE=1 且非 Windows 运行。
 *
 * 使用真实 @lydell/node-pty + TerminalService + TerminalReadService，启动真实交互 shell，
 * resize 后执行 printf 彩色文本并 exit 7，有界轮询断言纯文本投影 / exit code / cursor
 * 以及 dispose 清理。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { isTerminalMcpErrorResult } from './terminalMcpProtocol';
import { parseTerminalCursor } from './terminalText';
import { TerminalReadService } from './TerminalReadService';
import { TerminalService } from './TerminalService';

const ptyProbeEnabled = process.env.CS_TERMINAL_PTY_PROBE === '1' && process.platform !== 'win32';
const describePty = ptyProbeEnabled ? describe : describe.skip;

const PROBE_POLL_TIMEOUT_MS = 20_000;
const PROBE_POLL_INTERVAL_MS = 50;

async function waitForValue<T>(
  label: string,
  probe: () => T | undefined,
  timeoutMs = PROBE_POLL_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = probe();
      if (value !== undefined) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, PROBE_POLL_INTERVAL_MS));
  }
  throw new Error(
    `timed out after ${timeoutMs}ms waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`,
  );
}

describePty('TerminalService 真实 PTY 集成（CS_TERMINAL_PTY_PROBE=1）', () => {
  const dirs: string[] = [];
  const services: Array<{ terminal: TerminalService; read: TerminalReadService }> = [];

  afterEach(() => {
    for (const entry of services.splice(0)) {
      entry.read.dispose();
      entry.terminal.disposeAll();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it(
    'resizes, runs colored printf in a real shell, exits 7, projects plaintext/cursor and disposes cleanly',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'cs-terminal-pty-'));
      dirs.push(cwd);
      const owner = 'pty-owner';
      const id = 'pty-probe';
      const terminal = new TerminalService();
      const read = new TerminalReadService(terminal);
      services.push({ terminal, read });
      const rawChunks: string[] = [];
      terminal.setRemoteTap((tapId, data) => {
        if (tapId === id) rawChunks.push(data);
      });

      expect(terminal.create(id, cwd, owner)).toBe('');
      await waitForValue('initial shell output', () =>
        rawChunks.join('').length > 0 ? true : undefined,
      );

      terminal.resize(id, 120, 40);
      terminal.input(
        id,
        "stty size; printf '\\033[32mCS_PTY_GREEN\\033[0m\\n'; exit 7\n",
      );

      const exited = await waitForValue('shell exit metadata', () => {
        const entry = terminal.agentTerminalForOwner(owner, id);
        return entry?.status === 'exited' ? entry : undefined;
      });
      expect(exited).toMatchObject({
        terminalId: id,
        initialCwd: cwd,
        status: 'exited',
        incarnation: 1,
        shellExitCode: 7,
      });

      const result = await waitForValue('projected terminal output', () => {
        const outcome = read.read(owner, { terminalId: id, tailLines: 500, maxChars: 20_000 });
        if (isTerminalMcpErrorResult(outcome)) return undefined;
        if (!outcome.text.includes('CS_PTY_GREEN') || !outcome.text.includes('40 120')) return undefined;
        return outcome;
      });

      expect(result.status).toBe('exited');
      expect(result.shellExitCode).toBe(7);
      expect(result.text).toContain('CS_PTY_GREEN');
      expect(result.text).toContain('40 120');
      expect(result.text).not.toContain('\x1b');
      expect(result.text).not.toContain('\u001b[32m');

      const raw = rawChunks.join('');
      expect(raw).toContain('\x1b[32mCS_PTY_GREEN\x1b[0m');
      expect(raw).toContain('40 120');

      const nextCursor = parseTerminalCursor(result.nextCursor);
      expect(nextCursor).toBeDefined();
      expect(nextCursor).toMatchObject({ incarnation: result.incarnation, projectedCharOffset: 0 });
      expect(result.oldestCursor).toBeDefined();
      expect(parseTerminalCursor(result.oldestCursor!)).toBeDefined();
      expect(result.historyAvailable).toBe(true);

      const afterEnd = read.read(owner, { terminalId: id, after: result.nextCursor, maxChars: 1_000 });
      expect(isTerminalMcpErrorResult(afterEnd)).toBe(false);
      if (!isTerminalMcpErrorResult(afterEnd)) {
        expect(afterEnd.text).toBe('');
        expect(afterEnd.truncated).toBe(false);
        expect(afterEnd.overflow).toBe(false);
        expect(afterEnd.nextCursor).toBe(result.nextCursor);
      }

      terminal.dispose(id);
      expect(terminal.has(id)).toBe(false);
      expect(terminal.agentTerminalForOwner(owner, id)).toBeUndefined();
      expect(read.projectionCount).toBe(0);

      const liveId = 'pty-live';
      terminal.create(liveId, cwd, owner);
      expect(read.projectionCount).toBe(1);
      terminal.dispose(liveId);
      expect(terminal.has(liveId)).toBe(false);
      expect(terminal.agentTerminalForOwner(owner, liveId)).toBeUndefined();
      expect(read.projectionCount).toBe(0);
    },
    120_000,
  );
});
