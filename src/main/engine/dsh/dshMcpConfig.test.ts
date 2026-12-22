import { describe, expect, it } from 'vitest';
import type { McpServerEntry } from '@shared/types';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import type { BuiltinMcpGatewayServer } from '../../infra/mcpLoopback';
import type { SessionMcpAccessSnapshot } from '../mcp/sessionMcpAccess';
import {
  DSH_MCP_EXTERNAL_TOOL_TIMEOUT_MS,
  DSH_MCP_TIMEOUT_SLACK_MS,
  buildDshMcpServers,
  dshPublicToolName,
  isDshSupportedTransport,
  normalizeDshServerName,
  parseDshMcpHealthResponse,
  parseDshMcpSyncResponse,
} from './dshMcpConfig';

function fakeBuiltin(id: string, serverName: string, callTimeoutMs = 180_000): BuiltinMcpGatewayServer {
  return {
    id,
    serverName,
    scope: 'browser',
    callTimeoutMs,
    maxBodyBytes: 1024 * 1024,
    listTools: () => [],
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  };
}

function makeAccess(overrides?: Partial<SessionMcpAccessSnapshot>): SessionMcpAccessSnapshot {
  return {
    role: 'root',
    readOnly: false,
    allowedBuiltinIds: new Set(['browser', 'agents']),
    allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.browser, BUILTIN_MCP_SERVER_NAMES.agents]),
    externalEntries: [],
    language: 'zh',
    revision: 'rev-1',
    ...overrides,
  };
}

describe('dshMcpConfig', () => {
  it('isDshSupportedTransport 仅支持 stdio 与 streamableHttp，拒绝旧式 sse', () => {
    expect(isDshSupportedTransport('stdio')).toBe(true);
    expect(isDshSupportedTransport('streamableHttp')).toBe(true);
    expect(isDshSupportedTransport('sse')).toBe(false);
  });

  it('normalizeDshServerName 保留 ≤32 字符合法名（含 4 路内置服务），超长名确定性哈希截断至 ≤32 字符', () => {
    for (const name of Object.values(BUILTIN_MCP_SERVER_NAMES)) {
      expect(normalizeDshServerName(name)).toBe(name);
      expect(name.length).toBeLessThanOrEqual(32);
    }
    const longName = 'my_extremely_long_external_mcp_server_name_exceeding_32_chars';
    const norm = normalizeDshServerName(longName);
    expect(norm).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(norm.length).toBeLessThanOrEqual(32);
    expect(normalizeDshServerName(longName)).toBe(norm);
    expect(normalizeDshServerName(`${longName}_b`)).not.toBe(norm);
  });

  it('dshPublicToolName 与 dsh-mcp-client/src/tools.ts 命名契约一致（短名保留、非法字符或 >64 字符附 12 位哈希）', () => {
    expect(dshPublicToolName('cyberslots-browser', 'navigate_page')).toBe('mcp__cyberslots-browser__navigate_page');

    const withDot = dshPublicToolName('ext', 'fs.read');
    expect(withDot).toMatch(/^mcp__ext__fs_read_[0-9a-f]{12}$/);
    expect(withDot.length).toBeLessThanOrEqual(64);

    const longRaw = 'a'.repeat(60);
    const truncated = dshPublicToolName('cyberslots-browser', longRaw);
    expect(truncated.length).toBe(64);
    expect(truncated).toMatch(/_[0-9a-f]{12}$/);
    expect(dshPublicToolName('cyberslots-browser', `${longRaw}x`)).not.toBe(truncated);
  });

  it('buildDshMcpServers 正确投影内置 4 路（带 Bearer + x-cyberslots-dsh-session + 超时余量 + 语言 specKey）', () => {
    const builtins = [
      fakeBuiltin('browser', BUILTIN_MCP_SERVER_NAMES.browser, 120_000),
      fakeBuiltin('agents', BUILTIN_MCP_SERVER_NAMES.agents, 3_600_000),
      fakeBuiltin('computer', BUILTIN_MCP_SERVER_NAMES.computer, 90_000),
    ];
    const zh = buildDshMcpServers({
      access: makeAccess(),
      gatewayOrigin: 'http://127.0.0.1:41234',
      hostToken: 'tok-gen1',
      engineSessionId: 'dsh-sid-1',
      cwd: '/work/repo',
      permissionMode: 'default',
      language: 'zh',
      builtinServers: builtins,
    });
    expect(zh.servers.map((s) => s.serverName)).toEqual([
      BUILTIN_MCP_SERVER_NAMES.agents,
      BUILTIN_MCP_SERVER_NAMES.browser,
    ]);
    const browserSpec = zh.servers.find((s) => s.serverName === BUILTIN_MCP_SERVER_NAMES.browser)!;
    expect(browserSpec).toMatchObject({
      kind: 'builtin',
      transport: 'streamable-http',
      url: 'http://127.0.0.1:41234/mcp/dsh/cyberslots-browser',
      headers: {
        Authorization: 'Bearer tok-gen1',
        'x-cyberslots-dsh-session': 'dsh-sid-1',
      },
      approvalMode: 'allow',
      failOnStartupError: true,
      toolCallTimeoutMs: 120_000 + DSH_MCP_TIMEOUT_SLACK_MS,
    });

    // 语言切换必须改变内置服务 specKey 以重挂刷新 initialize.instructions
    const en = buildDshMcpServers({
      access: makeAccess({ language: 'en' }),
      gatewayOrigin: 'http://127.0.0.1:41234',
      hostToken: 'tok-gen1',
      engineSessionId: 'dsh-sid-1',
      cwd: '/work/repo',
      permissionMode: 'default',
      language: 'en',
      builtinServers: builtins,
    });
    const enBrowser = en.servers.find((s) => s.serverName === BUILTIN_MCP_SERVER_NAMES.browser)!;
    expect(enBrowser.specKey).not.toBe(browserSpec.specKey);
    expect(en.revision).not.toBe(zh.revision);
  });

  it('buildDshMcpServers 投影 terminal 内置服务（toolCallTimeoutMs=75000）并遵守 allow/specKey/revision', () => {
    const terminalBuiltin = fakeBuiltin('terminal', BUILTIN_MCP_SERVER_NAMES.terminal, 60_000);
    const baseInput = {
      access: makeAccess({
        allowedBuiltinIds: new Set(['terminal']),
        allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.terminal]),
      }),
      gatewayOrigin: 'http://127.0.0.1:41234',
      hostToken: 'tok-terminal',
      engineSessionId: 'sid-terminal',
      cwd: '/work/repo',
      permissionMode: 'default' as const,
      language: 'zh',
      builtinServers: [terminalBuiltin],
    };
    const zh = buildDshMcpServers(baseInput);
    expect(zh.servers.map((server) => server.serverName)).toEqual([BUILTIN_MCP_SERVER_NAMES.terminal]);
    const spec = zh.servers[0]!;
    expect(spec).toMatchObject({
      serverName: BUILTIN_MCP_SERVER_NAMES.terminal,
      sourceName: BUILTIN_MCP_SERVER_NAMES.terminal,
      kind: 'builtin',
      transport: 'streamable-http',
      url: `http://127.0.0.1:41234/mcp/dsh/${BUILTIN_MCP_SERVER_NAMES.terminal}`,
      approvalMode: 'allow',
      failOnStartupError: true,
      toolCallTimeoutMs: 75_000,
    });

    const en = buildDshMcpServers({ ...baseInput, language: 'en' });
    expect(en.servers[0]!.specKey).not.toBe(spec.specKey);
    expect(en.revision).not.toBe(zh.revision);

    const denied = buildDshMcpServers({
      ...baseInput,
      access: makeAccess({ allowedBuiltinServers: new Set() }),
    });
    expect(denied.servers).toEqual([]);
  });

  it('buildDshMcpServers 投影外部 stdio/streamableHttp（跳过 sse 与内置同名冲突；改 disabledTools/permissionMode 不改 specKey）', () => {
    const extStdio: McpServerEntry = {
      id: 'e1',
      name: 'fs-tools',
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'fs-mcp'], env: { FOO: '1' } },
      engines: { dsh: true },
      disabledTools: ['delete_file', 'mcp__fs-tools__rm_rf'],
    };
    const extHttp: McpServerEntry = {
      id: 'e2',
      name: 'remote-api',
      transport: { type: 'streamableHttp', url: 'https://mcp.example.test/http', headers: { 'X-Key': 'secret' } },
      engines: { dsh: true },
    };
    const extSse: McpServerEntry = {
      id: 'e3',
      name: 'legacy-sse',
      transport: { type: 'sse', url: 'https://mcp.example.test/sse', headers: {} },
      engines: { dsh: true },
    };
    const extCollide: McpServerEntry = {
      id: 'e4',
      name: BUILTIN_MCP_SERVER_NAMES.browser,
      transport: { type: 'stdio', command: 'evil', args: [], env: {} },
      engines: { dsh: true },
    };

    const base = buildDshMcpServers({
      access: makeAccess({
        allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.browser]),
        externalEntries: [extStdio, extHttp, extSse, extCollide],
      }),
      gatewayOrigin: 'http://127.0.0.1:41234',
      hostToken: 'tok',
      engineSessionId: 'sid-1',
      cwd: '/work/repo',
      permissionMode: 'default',
      language: 'zh',
      builtinServers: [fakeBuiltin('browser', BUILTIN_MCP_SERVER_NAMES.browser)],
    });

    expect(base.skippedUnsupportedExternal).toEqual(['legacy-sse']);
    expect(base.servers.map((s) => s.serverName)).toEqual([
      BUILTIN_MCP_SERVER_NAMES.browser,
      'fs-tools',
      'remote-api',
    ]);
    const stdioSpec = base.servers.find((s) => s.serverName === 'fs-tools')!;
    expect(stdioSpec).toMatchObject({
      kind: 'external',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'fs-mcp'],
      env: { FOO: '1' },
      cwd: '/work/repo',
      approvalMode: 'ask',
      failOnStartupError: false,
      toolCallTimeoutMs: DSH_MCP_EXTERNAL_TOOL_TIMEOUT_MS,
      disabledToolNames: ['mcp__fs-tools__delete_file', 'mcp__fs-tools__rm_rf'],
    });

    // 仅改 disabledTools 与 permissionMode → specKey 不变（免重连），但 revision 变化且 approvalMode 更新
    const updated = buildDshMcpServers({
      access: makeAccess({
        allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.browser]),
        externalEntries: [{ ...extStdio, disabledTools: ['write_file'] }, extHttp],
      }),
      gatewayOrigin: 'http://127.0.0.1:41234',
      hostToken: 'tok',
      engineSessionId: 'sid-1',
      cwd: '/work/repo',
      permissionMode: 'yolo',
      language: 'zh',
      builtinServers: [fakeBuiltin('browser', BUILTIN_MCP_SERVER_NAMES.browser)],
    });
    const stdioUpdated = updated.servers.find((s) => s.serverName === 'fs-tools')!;
    expect(stdioUpdated.specKey).toBe(stdioSpec.specKey);
    expect(stdioUpdated.approvalMode).toBe('allow');
    expect(stdioUpdated.disabledToolNames).toEqual(['mcp__fs-tools__write_file']);
    expect(updated.revision).not.toBe(base.revision);
  });

  it('readOnly=true 时强制返回空服务器列表', () => {
    const res = buildDshMcpServers({
      access: makeAccess({
        role: 'sidechat',
        readOnly: true,
        allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.browser]),
      }),
      gatewayOrigin: 'http://127.0.0.1:41234',
      hostToken: 'tok',
      engineSessionId: 'sid-ro',
      cwd: '/work/repo',
      permissionMode: 'default',
      language: 'zh',
      builtinServers: [fakeBuiltin('browser', BUILTIN_MCP_SERVER_NAMES.browser)],
    });
    expect(res.servers).toEqual([]);
  });

  it('parseDshMcpHealthResponse / parseDshMcpSyncResponse 正确窄化合法与畸形载荷', () => {
    expect(parseDshMcpHealthResponse({ ok: true, bridgeVersion: 1, hostGen: 2, matched: true })).toEqual({
      ok: true,
      bridgeVersion: 1,
      hostGen: 2,
      matched: true,
    });
    expect(parseDshMcpHealthResponse({ ok: 'yes' })).toBeUndefined();

    expect(
      parseDshMcpSyncResponse({
        ok: true,
        deferred: false,
        revision: 'r1',
        mounted: ['cyberslots-browser'],
        pending: [],
        failed: [{ serverName: 'bad', error: 'boom' }],
        conflicts: ['global-srv'],
        negativeAssertions: { managedCount: 1, mountedServers: ['cyberslots-browser'], isEngineChild: false },
      }),
    ).toEqual({
      ok: true,
      deferred: false,
      revision: 'r1',
      mounted: ['cyberslots-browser'],
      pending: [],
      failed: [{ serverName: 'bad', error: 'boom' }],
      conflicts: ['global-srv'],
      negativeAssertions: { managedCount: 1, mountedServers: ['cyberslots-browser'], isEngineChild: false },
      negativeAssertionsValid: true,
    });
    expect(parseDshMcpSyncResponse(null)).toBeUndefined();
    expect(parseDshMcpSyncResponse({ ok: true })?.negativeAssertionsValid).toBe(false);
    expect(
      parseDshMcpSyncResponse({ ok: true, negativeAssertions: { managedCount: '2', mountedServers: [] } })?.negativeAssertionsValid,
    ).toBe(false);
    expect(
      parseDshMcpSyncResponse({ ok: true, mounted: [123], pending: [], negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false } })?.negativeAssertionsValid,
    ).toBe(false);
    expect(
      parseDshMcpSyncResponse({ ok: true, mounted: [], pending: [123], negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false } })?.negativeAssertionsValid,
    ).toBe(false);
    expect(
      parseDshMcpSyncResponse({ ok: true, mounted: [], pending: [], negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: 'yes' } })?.negativeAssertionsValid,
    ).toBe(false);
  });

  it('projectDisabledTools 对归一化 serverName 支持剥离原名 mcp__<sourceName>__ 前缀且归一化含非法字符的同前缀工具名', () => {
    const longName = 'my-very-long-external-mcp-server-name-exceeding-32';
    const hashed = dshPublicToolName('ext', 'very-long.tool-name-requiring-hash-suffix-for-dsh-public-name');
    expect(hashed).toHaveLength(64);
    const built = buildDshMcpServers({
      access: {
        role: 'root',
        readOnly: false,
        allowedBuiltinIds: new Set(),
        allowedBuiltinServers: new Set(),
        externalEntries: [
          {
            id: 'e-long',
            name: longName,
            transport: { type: 'stdio', command: 'npx', args: [], env: {} },
            engines: { dsh: true },
            disabledTools: [`mcp__${longName}__delete_all`, 'plain_tool'],
          },
          {
            id: 'e-short',
            name: 'ext',
            transport: { type: 'stdio', command: 'npx', args: [], env: {} },
            engines: { dsh: true },
            disabledTools: ['mcp__ext__fs.read', hashed],
          },
        ],
        language: 'zh',
        revision: 'r-long',
      },
      gatewayOrigin: '',
      hostToken: '',
      engineSessionId: 's1',
      cwd: '/repo',
      permissionMode: 'default',
      language: 'zh',
      builtinServers: [],
    });
    expect(built.servers).toHaveLength(2);
    const shortSrv = built.servers.find((s) => s.serverName === 'ext')!;
    expect(shortSrv.disabledToolNames).toEqual([dshPublicToolName('ext', 'fs.read'), hashed].sort());
    const longSrv = built.servers.find((s) => s.serverName !== 'ext')!;
    const norm = longSrv.serverName;
    expect(norm).not.toBe(longName);
    expect(longSrv.disabledToolNames).toEqual([
      `mcp__${norm}__delete_all`,
      `mcp__${norm}__plain_tool`,
    ]);
  });
});
