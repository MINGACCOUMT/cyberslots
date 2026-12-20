import { describe, expect, it } from 'vitest';
import type { McpServerEntry } from '@shared/types';
import {
  buildOpencodeMcpPermissionRules,
  mergeManagedOpencodePermissions,
  opencodeMcpNamespace,
  opencodeMcpServerWildcard,
  opencodeMcpToolAction,
} from './opencodeMcpNaming';

function extEntry(name: string, disabledTools?: string[]): McpServerEntry {
  return {
    id: `ext-${name}`,
    name,
    transport: { type: 'stdio', command: 'node', args: ['srv.js'], env: {} },
    engines: { opencode: true },
    ...(disabledTools ? { disabledTools } : {}),
  };
}

describe('opencodeMcpNaming', () => {
  it('对齐 OpenCode 2.6.5 真实算法：保留连字符，替换点与非法字符', () => {
    expect(opencodeMcpNamespace('cyberslots-browser')).toBe('cyberslots-browser');
    expect(opencodeMcpToolAction('cyberslots-browser', 'navigate_page')).toBe('cyberslots-browser_navigate_page');
    expect(opencodeMcpServerWildcard('cyberslots-agents')).toBe('cyberslots-agents_*');
    expect(opencodeMcpNamespace('corp.docs:v1')).toBe('corp_docs_v1');
    expect(opencodeMcpToolAction('corp.docs', 'search/all')).toBe('corp_docs_search_all');
  });

  it('只读会话不追加任何规则（保护 buildOpencodeReadOnlyRules 逐字节 attestation）', () => {
    const rules = buildOpencodeMcpPermissionRules({
      readOnly: true,
      allManagedBuiltinServers: ['cyberslots-browser', 'cyberslots-agents'],
      allowedBuiltinServers: new Set(['cyberslots-browser']),
      allManagedExternalServerNames: ['github'],
      allowedExternalEntries: [extEntry('github')],
    });
    expect(rules).toEqual([]);
  });

  it('内置允许 allow、内置禁用 deny、内置冲突绝不下发 allow（P0-3）；外部不加 allow 但投影 disabledTools 与停用 deny', () => {
    const rules = buildOpencodeMcpPermissionRules({
      readOnly: false,
      allManagedBuiltinServers: ['cyberslots-browser', 'cyberslots-computer', 'cyberslots-agents'],
      allowedBuiltinServers: new Set(['cyberslots-browser', 'cyberslots-computer']),
      conflictedBuiltinServers: new Set(['cyberslots-computer']),
      allManagedExternalServerNames: ['github', 'linear'],
      allowedExternalEntries: [extEntry('github', ['delete_repo', 'create_issue'])],
    });

    expect(rules).toEqual([
      { action: 'cyberslots-agents_*', resource: '*', effect: 'deny' },
      { action: 'cyberslots-browser_*', resource: '*', effect: 'allow' },
      // cyberslots-computer 因冲突不得输出 allow 或 deny
      { action: 'github_create_issue', resource: '*', effect: 'deny' },
      { action: 'github_delete_repo', resource: '*', effect: 'deny' },
      { action: 'linear_*', resource: '*', effect: 'deny' },
    ]);
  });

  it('mergeManagedOpencodePermissions 仅替换受管段，保留第三方规则（P0-4）', () => {
    const existing = [
      { action: 'custom_plugin_tool', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'cyberslots-browser_*', resource: '*', effect: 'allow' },
      { action: 'github_delete_repo', resource: '*', effect: 'deny' },
    ];
    const merged = mergeManagedOpencodePermissions(
      existing,
      [{ action: 'external_directory', resource: '*', effect: 'ask' }],
      [{ action: 'cyberslots-browser_*', resource: '*', effect: 'deny' }],
      ['cyberslots-browser', 'github'],
    );
    expect(merged).toEqual([
      { action: 'custom_plugin_tool', resource: '*', effect: 'allow' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'cyberslots-browser_*', resource: '*', effect: 'deny' },
    ]);
  });
});
