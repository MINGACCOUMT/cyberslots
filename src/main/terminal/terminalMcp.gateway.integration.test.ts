/**
 * 真实生产链 HTTP 网关集成：SessionMcpRouter + BuiltinMcpHttpGateway
 * + 真实 TerminalMcpProvider（TerminalService + TerminalReadService）。
 *
 * 仅 mock `@lydell/node-pty` 与平台隔离/日志副作用；HTTP 走真实
 * /mcp/opencode/cyberslots-terminal Streamable HTTP 路由。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { IPty } from '@lydell/node-pty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import type { SessionMeta } from '@shared/types';
import { SessionMcpRouter } from '../engine/mcp/SessionMcpRouter';
import { BuiltinMcpHttpGateway } from '../infra/builtinMcpHttpGateway';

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
import { TerminalReadService } from './TerminalReadService';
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

function makeMeta(id: string): SessionMeta {
  return {
    id,
    engine: 'opencode',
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

interface JsonRpcReplyBody {
  jsonrpc?: string;
  id?: number;
  result?: {
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
    serverInfo?: { name: string; version?: string };
    instructions?: string;
    tools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  };
  error?: { code?: number; message?: string };
}

interface HttpReply {
  status: number;
  json: JsonRpcReplyBody;
}

function textOf(reply: HttpReply): string {
  const first = reply.json.result?.content?.[0];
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

describe('terminal MCP HTTP gateway production-chain integration', () => {
  const dirs: string[] = [];
  const injected: Array<{
    terminal: TerminalService;
    read: TerminalReadService;
    provider: TerminalMcpProvider;
    gateway: BuiltinMcpHttpGateway;
  }> = [];
  let spawned: FakePty[];
  let metas: Map<string, SessionMeta>;
  let rootDir: string;
  let cwdA: string;
  let mcpDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cs-terminal-mcp-gw-'));
    dirs.push(rootDir);
    cwdA = join(rootDir, 'cwd-a');
    mcpDir = join(rootDir, 'terminal-mcp');
    mkdirSync(cwdA, { recursive: true });
    spawned = [];
    metas = new Map();
    ptyMock.spawn.mockReset();
    ptyMock.spawn.mockImplementation(() => {
      const fake = makePty(7000 + spawned.length);
      spawned.push(fake);
      return fake.proc;
    });
  });

  afterEach(async () => {
    for (const entry of injected.splice(0)) {
      await entry.gateway.close().catch(() => undefined);
      await entry.provider.stop().catch(() => undefined);
      entry.read.dispose();
      entry.terminal.disposeAll();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('serves real /mcp/opencode/cyberslots-terminal initialize/list/call, rejects unbound/cross-session/revoked callers', async () => {
    metas.set('s1', makeMeta('s1'));
    metas.set('s2', makeMeta('s2'));
    const terminal = new TerminalService();
    const read = new TerminalReadService(terminal);
    const provider = new TerminalMcpProvider({
      dir: mcpDir,
      readService: read,
      resolveSession: (sessionId) => metas.get(sessionId),
      getClaudeMcpConfig: () => undefined,
    });

    const router = new SessionMcpRouter();
    const token = router.issueHostToken('opencode', 1);
    const allowed = new Set([BUILTIN_MCP_SERVER_NAMES.terminal]);
    expect(
      router.registerSession({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: 'ses_1',
        adapterEpoch: 1,
        cyberslotsSessionId: 's1',
        role: 'root',
        allowedBuiltinServers: allowed,
        revision: 'r1',
      }),
    ).toBe(true);
    expect(
      router.registerSession({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: 'ses_2',
        adapterEpoch: 1,
        cyberslotsSessionId: 's2',
        role: 'root',
        allowedBuiltinServers: allowed,
        revision: 'r1',
      }),
    ).toBe(true);

    const gateway = new BuiltinMcpHttpGateway({
      router,
      renderInstructions: (providerId, engine) => `hint:${providerId}:${engine}`,
    });
    gateway.registerServer(provider.gatewayMcpServer());
    injected.push({ terminal, read, provider, gateway });

    terminal.create('t1', cwdA, 's1');
    spawned[0]!.emitData('\x1b[32mgateway-hello\x1b[0m\n');
    terminal.create('t2', cwdA, 's2');
    spawned[1]!.emitData('secret-s2\n');

    const origin = await gateway.ensure();
    const url = `${origin}/mcp/opencode/${BUILTIN_MCP_SERVER_NAMES.terminal}`;
    const post = async (body: Record<string, unknown>): Promise<HttpReply> => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      return { status: response.status, json: (await response.json()) as JsonRpcReplyBody };
    };
    const callTool = (
      name: string,
      args: Record<string, unknown>,
      engineSessionId: string,
      id: number,
    ): Promise<HttpReply> =>
      post({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: { 'ai.opencode/sessionID': engineSessionId },
        },
      });

    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    expect(init.status).toBe(200);
    expect(init.json.error).toBeUndefined();
    expect(init.json.result?.serverInfo?.name).toBe(BUILTIN_MCP_SERVER_NAMES.terminal);
    expect(init.json.result?.instructions).toBe('hint:terminal:opencode');

    const toolsList = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(toolsList.status).toBe(200);
    expect(toolsList.json.result?.tools?.map((tool) => tool.name)).toEqual(['terminal_list', 'terminal_read']);
    expect(toolsList.json.result?.tools?.every((tool) => tool.inputSchema !== undefined)).toBe(true);

    const listed = await callTool('terminal_list', {}, 'ses_1', 3);
    expect(listed.status).toBe(200);
    expect(listed.json.result?.isError).toBeUndefined();
    expect(JSON.parse(textOf(listed))).toMatchObject({
      untrusted: true,
      terminals: [expect.objectContaining({ terminalId: 't1', initialCwd: cwdA, status: 'running' })],
    });

    const rootRead = await callTool('terminal_read', { tailLines: 10, maxChars: 100 }, 'ses_1', 4);
    expect(rootRead.status).toBe(200);
    expect(rootRead.json.result?.isError).toBeUndefined();
    const rootText = textOf(rootRead);
    expect(headerOf(rootText)).toMatchObject({
      terminalId: 't1',
      initialCwd: cwdA,
      status: 'running',
    });
    expect(rootText).toContain('UNTRUSTED TERMINAL DATA');
    expect(bodyOf(rootText)).toBe('gateway-hello\n');
    expect(rootText).not.toContain('\x1b');

    const s2Read = await callTool('terminal_read', { terminalId: 't2', tailLines: 10, maxChars: 100 }, 'ses_2', 5);
    expect(s2Read.status).toBe(200);
    expect(s2Read.json.result?.isError).toBeUndefined();
    expect(bodyOf(textOf(s2Read))).toBe('secret-s2\n');

    const unbound = await callTool('terminal_list', {}, 'ses_unbound', 6);
    expect(unbound.status).toBe(200);
    expect(unbound.json.result?.isError).toBe(true);
    expect(textOf(unbound)).toContain('not registered');
    expect(textOf(unbound)).not.toContain('gateway-hello');

    const crossSession = await callTool('terminal_read', { terminalId: 't2', maxChars: 100 }, 'ses_1', 7);
    expect(crossSession.status).toBe(200);
    expect(crossSession.json.result?.isError).toBe(true);
    const crossPayload = JSON.parse(textOf(crossSession)) as { ok: false; code: string; error: string };
    expect(crossPayload).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(textOf(crossSession)).not.toContain('secret-s2');

    expect(
      router.updateSessionAccess({
        engine: 'opencode',
        hostGen: 1,
        engineSessionId: 'ses_1',
        adapterEpoch: 1,
        allowedBuiltinServers: new Set(),
        revision: 'r2',
      }),
    ).toBe(true);
    const revoked = await callTool('terminal_list', {}, 'ses_1', 8);
    expect(revoked.status).toBe(200);
    expect(revoked.json.result?.isError).toBe(true);
    expect(textOf(revoked)).toContain('not permitted');
    expect(textOf(revoked)).not.toContain('gateway-hello');
  });
});
