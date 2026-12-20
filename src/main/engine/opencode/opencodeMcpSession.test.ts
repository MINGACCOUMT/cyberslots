import { describe, expect, it, vi } from 'vitest';
import type { McpServerEntry } from '@shared/types';
import { SessionMcpRouter } from '../mcp/SessionMcpRouter';
import { OpencodeMcpSessionController } from './opencodeMcpSession';
import type { OpencodePermissionRule } from './subagentConfig';

function makeController(opts: {
  adapterEpoch?: number;
  externalEntries?: McpServerEntry[];
  externalServerNames?: string[];
} = {}) {
  const router = new SessionMcpRouter();
  router.issueHostToken('opencode', 1);
  const ctrl = new OpencodeMcpSessionController({
    cyberslotsSessionId: 'cs-1',
    adapterEpoch: opts.adapterEpoch ?? 1,
    router,
    hostMcpInventory: () => ({
      builtinServerNames: ['cyberslots-browser'],
      externalServerNames: opts.externalServerNames ?? ['gh'],
      conflictedBuiltinServers: new Set(),
    }),
    resolveAccess: () => ({
      role: 'root',
      readOnly: false,
      allowedBuiltinIds: new Set(['browser']),
      allowedBuiltinServers: new Set(['cyberslots-browser']),
      externalEntries: opts.externalEntries ?? [
        {
          id: 'e1',
          name: 'gh',
          transport: { type: 'stdio', command: 'gh-mcp', args: [], env: {} },
          engines: { opencode: true },
          disabledTools: ['delete_repo'],
        },
      ],
      revision: 'rev-1',
    }),
  });
  return { router, ctrl };
}

describe('OpencodeMcpSessionController', () => {
  it('P1-1: GET 失败或返回非数组权限时 fail-closed 抛错，严禁发 PATCH 抹除第三方规则', async () => {
    const { ctrl } = makeController();
    const patch = vi.fn(async () => undefined);

    await expect(
      ctrl.syncLiveAccess({
        hostGen: 1,
        engineSessionId: 'oc-1',
        readOnly: false,
        baseRules: [],
        isDisposed: () => false,
        readSessionPermissions: async () => {
          throw new Error('HTTP 500');
        },
        patchSessionPermissions: patch,
      }),
    ).rejects.toThrow('HTTP 500');
    expect(patch).not.toHaveBeenCalled();
    expect(ctrl.hasPendingSync()).toBe(true);

    // 畸形非数组（如 HTML/对象）同样必须拒绝且不发 PATCH
    await expect(
      ctrl.syncLiveAccess({
        hostGen: 1,
        engineSessionId: 'oc-1',
        readOnly: false,
        baseRules: [],
        isDisposed: () => false,
        readSessionPermissions: async () => ('<html></html>' as unknown as OpencodePermissionRule[]),
        patchSessionPermissions: patch,
      }),
    ).rejects.toThrow(/valid permissions array/i);
    expect(patch).not.toHaveBeenCalled();
    expect(ctrl.hasPendingSync()).toBe(true);
  });

  it('P1-2: PATCH 失败时抛错并保留 pendingLiveSync，重试成功后清除并保留第三方规则', async () => {
    const { ctrl } = makeController();
    const thirdParty: OpencodePermissionRule = { action: 'custom_plugin_*', resource: '*', effect: 'deny' };
    let failOnce = true;
    const patchedBodies: OpencodePermissionRule[][] = [];

    const runSync = () =>
      ctrl.syncLiveAccess({
        hostGen: 1,
        engineSessionId: 'oc-1',
        readOnly: false,
        baseRules: [],
        isDisposed: () => false,
        readSessionPermissions: async () => [thirdParty],
        patchSessionPermissions: async (_sid, rules) => {
          if (failOnce) {
            failOnce = false;
            throw new Error('PATCH HTTP 500');
          }
          patchedBodies.push(rules);
        },
      });

    await expect(runSync()).rejects.toThrow('PATCH HTTP 500');
    expect(ctrl.hasPendingSync()).toBe(true);

    await runSync();
    expect(ctrl.hasPendingSync()).toBe(false);
    expect(patchedBodies).toHaveLength(1);
    expect(patchedBodies[0]).toEqual(
      expect.arrayContaining([
        thirdParty,
        { action: 'cyberslots-browser_*', resource: '*', effect: 'allow' },
        { action: 'gh_delete_repo', resource: '*', effect: 'deny' },
      ]),
    );
  });

  it('P1-4: buildCreateRules / buildPatchRules 跳过不支持的旧式 SSE 外部 MCP', () => {
    const { ctrl } = makeController({
      externalServerNames: ['gh'],
      externalEntries: [
        {
          id: 'e-sse',
          name: 'legacy-sse',
          transport: { type: 'sse', url: 'https://sse.example.com', headers: {} },
          engines: { opencode: true },
          disabledTools: ['bad_tool'],
        },
      ],
    });
    const rules = ctrl.buildCreateRules([]);
    expect(rules.some((r) => r.action.startsWith('legacy-sse_'))).toBe(false);
    expect(rules).toContainEqual({ action: 'gh_*', resource: '*', effect: 'deny' });
  });
});
