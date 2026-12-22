import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { McpServerEntry, SessionMeta } from '@shared/types';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import { SettingsStore } from '../../config/settings';
import { isTerminalMcpEligible } from '../../terminal/TerminalMcpProvider';
import type { BuiltinMcpProvider } from '../builtinMcp';
import { resolveSessionMcpAccess } from './sessionMcpAccess';

function makeMeta(patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'cs-1',
    engine: 'opencode',
    cwd: '/work',
    title: 'Test',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    permissionMode: 'default',
    chatMode: 'work',
    modelId: '',
    planMode: false,
    pinned: false,
    ...patch,
  };
}

function makeProvider(id: string, serverName: string, enabled: (meta: SessionMeta) => boolean): BuiltinMcpProvider {
  return {
    id,
    isEnabled: (ctx) => enabled(ctx.meta),
    acpMcpServers: () => [],
    claudeMcpConfigPath: () => '',
    codexConfigArgs: () => [],
    logDegraded: () => undefined,
    gatewayMcpServer: () => ({
      id,
      serverName,
      scope: id,
      callTimeoutMs: 60_000,
      maxBodyBytes: 64 * 1024,
      listTools: () => [],
      execute: async () => ({ content: [] }),
    }),
  };
}

describe('resolveSessionMcpAccess', () => {
  const extOc: McpServerEntry = {
    id: 'ext-1',
    name: 'github',
    transport: { type: 'stdio', command: 'gh-mcp', args: [], env: {} },
    engines: { opencode: true },
    disabledTools: ['delete_repo'],
  };
  const extCodexOnly: McpServerEntry = {
    id: 'ext-2',
    name: 'codex-only',
    transport: { type: 'stdio', command: 'cx', args: [], env: {} },
    engines: { codex: true },
  };
  const settingsDir = mkdtempSync(join(tmpdir(), 'cs-session-mcp-access-'));
  afterAll(() => {
    rmSync(settingsDir, { recursive: true, force: true });
  });
  const settings = {
    ...new SettingsStore(settingsDir).get(),
    mcpManager: true,
    mcpServers: [extOc, extCodexOnly],
  };

  let terminalEnabled = true;
  const providers: BuiltinMcpProvider[] = [
    makeProvider('browser', 'cyberslots-browser', () => true),
    makeProvider('agents', 'cyberslots-agents', (m) => !m.derivedKind),
    makeProvider(
      'terminal',
      BUILTIN_MCP_SERVER_NAMES.terminal,
      (m) => terminalEnabled && isTerminalMcpEligible(m),
    ),
  ];

  it('root 会话按策略与 provider.isEnabled 派生内置与外部 MCP 集合', () => {
    const snap = resolveSessionMcpAccess(makeMeta(), settings, providers);
    expect(snap.role).toBe('root');
    expect(snap.readOnly).toBe(false);
    expect([...snap.allowedBuiltinServers].sort()).toEqual([
      'cyberslots-agents',
      'cyberslots-browser',
      BUILTIN_MCP_SERVER_NAMES.terminal,
    ]);
    expect(snap.externalEntries.map((e) => e.name)).toEqual(['github']);
  });

  it('只读 sidechat 强制零内置、零外部 MCP（不复制策略真源）', () => {
    const snap = resolveSessionMcpAccess(makeMeta({ sidechat: true }), settings, providers);
    expect(snap.role).toBe('sidechat');
    expect(snap.readOnly).toBe(true);
    expect(snap.allowedBuiltinServers.size).toBe(0);
    expect(snap.externalEntries).toHaveLength(0);
  });

  it('xagent 派生会话允许 browser 但不含 cyberslots-agents（I4 depth<=1）与 terminal', () => {
    const snap = resolveSessionMcpAccess(makeMeta({ derivedKind: 'xagent' }), settings, providers);
    expect(snap.role).toBe('xagent');
    expect(snap.readOnly).toBe(false);
    expect([...snap.allowedBuiltinServers]).toEqual(['cyberslots-browser']);
    expect(snap.externalEntries.map((e) => e.name)).toEqual(['github']);
  });

  it('raceRole 会话不含 cyberslots-terminal', () => {
    const snap = resolveSessionMcpAccess(makeMeta({ raceId: 'race-1' }), settings, providers);
    expect(snap.role).toBe('raceRole');
    expect([...snap.allowedBuiltinServers].sort()).toEqual(['cyberslots-agents', 'cyberslots-browser']);
    expect(snap.allowedBuiltinServers.has(BUILTIN_MCP_SERVER_NAMES.terminal)).toBe(false);
  });

  it('terminal provider 启停变化会同步改变允许集合与 revision', () => {
    try {
      terminalEnabled = true;
      const on = resolveSessionMcpAccess(makeMeta(), settings, providers);
      expect(on.allowedBuiltinServers.has(BUILTIN_MCP_SERVER_NAMES.terminal)).toBe(true);

      terminalEnabled = false;
      const off = resolveSessionMcpAccess(makeMeta(), settings, providers);
      expect(off.allowedBuiltinServers.has(BUILTIN_MCP_SERVER_NAMES.terminal)).toBe(false);
      expect(off.revision).not.toBe(on.revision);
    } finally {
      terminalEnabled = true;
    }
  });
});
