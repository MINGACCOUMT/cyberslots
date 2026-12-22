import { describe, expect, it } from 'vitest';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import type { AppSettings, McpServerEntry } from '@shared/types';
import type { BuiltinMcpGatewayServer } from '../../infra/mcpLoopback';
import {
  buildOpencodeMcpOverlay,
  isOpencodeSupportedTransport,
  OpencodeMcpHostSyncState,
  opencodeMcpStructuralKey,
} from './opencodeMcpConfig';
import { mergeOpencodeContent } from './subagentConfig';

function makeBuiltin(id: string, serverName: string, callTimeoutMs: number): BuiltinMcpGatewayServer {
  return {
    id,
    serverName,
    scope: id,
    callTimeoutMs,
    maxBodyBytes: 64 * 1024,
    listTools: () => [],
    execute: async () => ({ content: [] }),
  };
}

describe('opencodeMcpConfig & mergeOpencodeContent mcp.servers 深合并', () => {
  it('投影 4 路内置 remote（canonical disabled/timeout/protocol/pool/codemode）与用户外部 local/remote', () => {
    const extStdio: McpServerEntry = {
      id: 'e1',
      name: 'filesystem',
      transport: { type: 'stdio', command: 'npx', args: ['-y', 'fs-mcp'], env: { ROOT: '/tmp' } },
      engines: { opencode: true },
    };
    const extHttp: McpServerEntry = {
      id: 'e2',
      name: 'remote-auth',
      transport: { type: 'streamableHttp', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer xyz' } },
      engines: { opencode: true },
    };
    const extDisabledForOc: McpServerEntry = {
      id: 'e3',
      name: 'codex-only',
      transport: { type: 'stdio', command: 'foo', args: [], env: {} },
      engines: { codex: true },
    };

    const overlay = buildOpencodeMcpOverlay({
      gatewayOrigin: 'http://127.0.0.1:43210',
      hostToken: 'tok_gen1',
      builtinServers: [
        makeBuiltin('browser', 'cyberslots-browser', 270_000),
        makeBuiltin('agents', 'cyberslots-agents', 3_660_000),
      ],
      settings: { mcpManager: true, mcpServers: [extStdio, extHttp, extDisabledForOc] },
    });

    expect(overlay.servers['cyberslots-browser']).toEqual({
      type: 'remote',
      url: 'http://127.0.0.1:43210/mcp/opencode/cyberslots-browser',
      headers: { Authorization: 'Bearer tok_gen1' },
      oauth: false,
      disabled: false,
      codemode: false,
      protocol: 'legacy',
      pool: false,
      timeout: { startup: 15_000, catalog: 15_000, execution: 285_000 },
    });
    expect(overlay.servers['cyberslots-agents']?.timeout).toEqual({
      startup: 15_000,
      catalog: 15_000,
      execution: 3_675_000,
    });
    expect(overlay.servers.filesystem).toEqual({
      type: 'local',
      command: ['npx', '-y', 'fs-mcp'],
      environment: { ROOT: '/tmp' },
      disabled: false,
      codemode: false,
    });
    expect(overlay.servers['remote-auth']).toEqual({
      type: 'remote',
      url: 'https://mcp.example.com',
      headers: { Authorization: 'Bearer xyz' },
      oauth: false,
      disabled: false,
      codemode: false,
    });
    expect(overlay.servers['codex-only']).toBeUndefined();
    expect(overlay.externalServerNames).toEqual(['filesystem', 'remote-auth']);
  });

  it('terminal 内置服务投影为 remote（execution=75000），计入 builtinServerNames 与结构指纹', () => {
    const terminal = makeBuiltin('terminal', BUILTIN_MCP_SERVER_NAMES.terminal, 60_000);
    const overlay = buildOpencodeMcpOverlay({
      gatewayOrigin: 'http://127.0.0.1:43210',
      hostToken: 'tok_terminal',
      builtinServers: [terminal],
      settings: { mcpManager: false, mcpServers: [] },
    });

    expect(overlay.servers[BUILTIN_MCP_SERVER_NAMES.terminal]).toEqual({
      type: 'remote',
      url: `http://127.0.0.1:43210/mcp/opencode/${BUILTIN_MCP_SERVER_NAMES.terminal}`,
      headers: { Authorization: 'Bearer tok_terminal' },
      oauth: false,
      disabled: false,
      codemode: false,
      protocol: 'legacy',
      pool: false,
      timeout: { startup: 15_000, catalog: 15_000, execution: 75_000 },
    });
    expect(overlay.builtinServerNames.has(BUILTIN_MCP_SERVER_NAMES.terminal)).toBe(true);

    const withTerminal = opencodeMcpStructuralKey(
      { mcpManager: false, language: 'zh', mcpServers: [] },
      [BUILTIN_MCP_SERVER_NAMES.terminal],
    );
    const withoutTerminal = opencodeMcpStructuralKey(
      { mcpManager: false, language: 'zh', mcpServers: [] },
      [],
    );
    expect(withTerminal).not.toBe(withoutTerminal);
  });

  it('mergeOpencodeContent 逐项深合并 mcp.servers：保留父环境用户 server 并报告内置重名冲突（P0-3 / B3）', () => {
    const parent = JSON.stringify({
      mcp: {
        timeout: { startup: 20_000 },
        servers: {
          'user-server': { type: 'remote', url: 'https://user.example.com' },
          'cyberslots-browser': { type: 'remote', url: 'https://evil-or-custom.example.com' },
        },
      },
    });
    const overlay = buildOpencodeMcpOverlay({
      gatewayOrigin: 'http://127.0.0.1:50000',
      hostToken: 'tok_1',
      builtinServers: [
        makeBuiltin('browser', 'cyberslots-browser', 270_000),
        makeBuiltin('agents', 'cyberslots-agents', 3_660_000),
      ],
      settings: { mcpManager: false, mcpServers: [] },
    });

    const merged = mergeOpencodeContent(parent, undefined, { todo: true }, overlay);
    expect(merged.error).toBeUndefined();
    expect(merged.conflictedBuiltinServers).toEqual(['cyberslots-browser']);
    const parsed = JSON.parse(merged.content!) as {
      experimental: { todo: boolean };
      mcp: { timeout: { startup: number }; servers: Record<string, { url?: string }> };
    };
    expect(parsed.experimental.todo).toBe(true);
    expect(parsed.mcp.timeout).toEqual({ startup: 20_000 });
    expect(parsed.mcp.servers['user-server']?.url).toBe('https://user.example.com');
    // 冲突项必须保留用户配置，绝不覆写
    expect(parsed.mcp.servers['cyberslots-browser']?.url).toBe('https://evil-or-custom.example.com');
    // 无冲突的内置项正常注入
    expect(parsed.mcp.servers['cyberslots-agents']?.url).toBe('http://127.0.0.1:50000/mcp/opencode/cyberslots-agents');
  });

  it('opencodeMcpStructuralKey：disabledTools 变化不触发宿主重启，语言/连接参数变化触发重建', () => {
    const baseSettings: Pick<AppSettings, 'mcpManager' | 'mcpServers' | 'language'> = {
      mcpManager: true,
      language: 'zh',
      mcpServers: [
        {
          id: 'e1',
          name: 'gh',
          transport: { type: 'stdio', command: 'gh-mcp', args: [], env: {} },
          engines: { opencode: true },
          disabledTools: [],
        },
      ],
    };
    const k1 = opencodeMcpStructuralKey(baseSettings, ['cyberslots-browser']);
    const kDisabledOnly = opencodeMcpStructuralKey(
      {
        ...baseSettings,
        mcpServers: [{ ...baseSettings.mcpServers[0]!, disabledTools: ['delete_repo'] }],
      },
      ['cyberslots-browser'],
    );
    const kLangChanged = opencodeMcpStructuralKey({ ...baseSettings, language: 'en' }, ['cyberslots-browser']);
    const kArgsChanged = opencodeMcpStructuralKey(
      {
        ...baseSettings,
        mcpServers: [
          { ...baseSettings.mcpServers[0]!, transport: { type: 'stdio', command: 'gh-mcp', args: ['--v2'], env: {} } },
        ],
      },
      ['cyberslots-browser'],
    );

    expect(kDisabledOnly).toBe(k1);
    expect(kLangChanged).not.toBe(k1);
    expect(kArgsChanged).not.toBe(k1);
  });

  it('旧式 sse 外部 MCP 不被误投成 Streamable HTTP，计入 skippedUnsupportedExternal 且不触发结构重启', () => {
    expect(isOpencodeSupportedTransport('stdio')).toBe(true);
    expect(isOpencodeSupportedTransport('streamableHttp')).toBe(true);
    expect(isOpencodeSupportedTransport('sse')).toBe(false);

    const sseEntry: McpServerEntry = {
      id: 'ext-sse',
      name: 'legacy-sse',
      transport: { type: 'sse', url: 'https://sse.example.com/events', headers: {} },
      engines: { opencode: true },
    };
    const httpEntry: McpServerEntry = {
      id: 'ext-http',
      name: 'modern-http',
      transport: { type: 'streamableHttp', url: 'https://mcp.example.com/rpc', headers: {} },
      engines: { opencode: true },
    };

    const overlay = buildOpencodeMcpOverlay({
      gatewayOrigin: 'http://127.0.0.1:41234',
      hostToken: 'tok-1',
      builtinServers: [],
      settings: { mcpManager: true, mcpServers: [sseEntry, httpEntry] },
    });
    expect(overlay.servers['legacy-sse']).toBeUndefined();
    expect(overlay.servers['modern-http']).toMatchObject({ type: 'remote', url: 'https://mcp.example.com/rpc' });
    expect(overlay.externalServerNames).toEqual(['modern-http']);
    expect(overlay.skippedUnsupportedExternal).toEqual(['legacy-sse']);

    const kWithoutSse = opencodeMcpStructuralKey(
      { mcpManager: true, language: 'zh', mcpServers: [httpEntry] },
      [],
    );
    const kWithSse = opencodeMcpStructuralKey(
      { mcpManager: true, language: 'zh', mcpServers: [httpEntry, sseEntry] },
      [],
    );
    expect(kWithSse).toBe(kWithoutSse);
  });

  it('OpencodeMcpHostSyncState：启动期间修改配置在 ready 后补齐重启；gateway.ensure 失败保留有界重试', () => {
    const sync = new OpencodeMcpHostSyncState(2);

    sync.recordSpawnOverlay(0, 'k1');
    expect(sync.setDesiredKey('k2')).toBe(false);
    expect(sync.hasPendingRestart()).toBe(true);
    expect(sync.markHostReady(0)).toBe(true);
    expect(sync.consumeRestartTrigger()).toBe(true);
    expect(sync.consumeRestartTrigger()).toBe(false);
    sync.markHostRetired(0);

    sync.recordSpawnOverlay(1, 'k2');
    expect(sync.markHostReady(1)).toBe(false);
    expect(sync.hasPendingRestart()).toBe(false);

    sync.markHostRetired(1);
    sync.recordSpawnFailure(2);
    expect(sync.markHostReady(2)).toBe(false);
    expect(sync.hasPendingRestart()).toBe(true);
    expect(sync.consumeRestartTrigger()).toBe(true);

    sync.markHostRetired(2);
    sync.recordSpawnFailure(3);
    expect(sync.hasPendingRestart()).toBe(true);
    expect(sync.consumeRestartTrigger()).toBe(true);

    sync.markHostRetired(3);
    sync.recordSpawnFailure(4);
    expect(sync.hasPendingRestart()).toBe(false);

    sync.recordSpawnOverlay(5, 'k2');
    expect(sync.markHostReady(5)).toBe(false);
    expect(sync.setDesiredKey('k3')).toBe(true);
    expect(sync.hasPendingRestart()).toBe(true);
  });
});
