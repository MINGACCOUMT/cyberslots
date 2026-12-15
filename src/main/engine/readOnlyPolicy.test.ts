/**
 * 只读 sidechat 共享策略 / 瞬态约束 / 引擎纯参构造 / 访问闸口单测。
 * 覆盖默认拒绝分类器、requiresTurnGuard 选择、MCP 单点切断、各引擎 L1/L2 纯函数与
 * ReadOnlyAttestation 判定（不含真实进程）。
 */
import { describe, expect, it } from 'vitest';
import type { AppSettings, PermissionMode, SessionMeta } from '@shared/types';
import {
  CLAUDE_READONLY_ALLOWED_TOOLS,
  CLAUDE_READONLY_DISALLOWED_TOOLS,
  OMP_READONLY_TOOLS,
  READONLY_DENY_MESSAGE,
  READONLY_SYSTEM_INSTRUCTION,
  decideReadOnlyPermissionRequest,
  decideReadOnlyTool,
  isReadOnlyToolName,
  normalizeReadOnlyToolAction,
  readOnlyDenyMessage,
  readOnlySystemInstruction,
} from './readOnlyPolicy';
import { setMainLang } from '../i18n';
import { readOnlyTurnConstraintFor, withReadOnlyTurnConstraint } from './sessionConstraints';
import { resolvePolicies } from './codex/CodexAdapter';
import { buildOmpArgs } from './omp/ompWire';
import { buildPiLaunchArgs, supportsPiReadOnlyToolAllowlist } from './pi/piAdapterInputs';
import { buildOpencodeReadOnlyRules } from './opencode/subagentConfig';
import { DSH_READ_ONLY_PATCH_YAML } from './dsh/DshServerHost';
import {
  announceAntigravityModes,
  antigravityInitialPermissionMode,
  antigravityInitialPlanActive,
  antigravityModeValue,
  antigravityReadOnlyAttestation,
  buildAntigravityLaunchArgs,
  observeAntigravityModeOption,
} from './antigravity/antigravityReadOnly';
import { handleKimiReadOnlyModeEcho, kimiInitialMode, kimiInitialPlan, kimiOpenAgentConfig, kimiReadOnlyAttestation } from './kimi/kimiReadOnly';
import type { CollectedBuiltinMcp } from './builtinMcp';
import { resolveAdapterMcpAccess, attestReadOnlySession, attestReadOnlyAndAnnounce, assertSessionWriteControlAllowed, assertSessionModeMutable, assertSessionFileRollbackAllowed } from './session/sessionAccessGuard';
import { createTestLiveSession, makeFakeEngineAdapter } from '../../../test/helpers/engineCompatibility/adapterTestSeams';

function sidechatMeta(engine: SessionMeta['engine'], extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'side-1',
    engine,
    title: 'side',
    cwd: '.',
    chatMode: 'work',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    sidechat: true,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...extra,
  };
}

describe('readOnlyPolicy 默认拒绝分类器', () => {
  it('纯读工具白名单放行，写/执行/子代理/计划退出/浏览器桌面/外部 MCP/未知一律拒绝', () => {
    for (const name of ['Read', 'Read', 'Glob', 'Grep', 'read', 'grep', 'glob', 'find', 'ls', 'WebFetch', 'WebSearch', 'web_search', 'ask', 'AskUserQuestion']) {
      expect(decideReadOnlyTool(name).allow, name).toBe(true);
    }
    for (const name of ['Write', 'Edit', 'MultiEdit', 'Bash', 'PowerShell', 'REPL', 'Agent', 'Task', 'TeamCreate', 'ExitPlanMode', 'EnterPlanMode', 'TodoWrite', 'browser', 'computer', 'mcp__browser__click', 'mcp:foo', 'custom_unknown', '', undefined]) {
      const decision = decideReadOnlyTool(name);
      expect(decision.allow, String(name)).toBe(false);
      expect(decision.reason).toContain('denied');
    }
    expect(normalizeReadOnlyToolAction('Read')).toBe('read-file');
    expect(normalizeReadOnlyToolAction('mcp__x__y')).toBe('mcp');
    expect(normalizeReadOnlyToolAction('bash')).toBe('execute');
    expect(normalizeReadOnlyToolAction('Agent')).toBe('subagent');
    expect(normalizeReadOnlyToolAction('ExitPlanMode')).toBe('plan-exit');
    expect(READONLY_SYSTEM_INSTRUCTION).toContain('只读');
    expect(READONLY_SYSTEM_INSTRUCTION).toContain('禁止');
    expect(READONLY_DENY_MESSAGE).toContain('只读');
    expect(CLAUDE_READONLY_ALLOWED_TOOLS).toContain('Read');
    expect(CLAUDE_READONLY_DISALLOWED_TOOLS).toContain('Bash');
    expect(CLAUDE_READONLY_DISALLOWED_TOOLS).toContain('ExitPlanMode');
    expect(isReadOnlyToolName('Write')).toBe(false);
  });

  it('多字段互证默认拒绝：矛盾字段（read+execute/edit）与混合标题（Read and delete/write）一律拒绝', () => {
    // 结构化矛盾：只读工具名 + 写/执行 kind 必须拒绝
    for (const input of [
      { toolName: 'read', kind: 'execute' },
      { toolName: 'read', kind: 'edit' },
      { toolName: 'read', kind: 'write' },
      { toolName: 'read', kind: 'custom-unknown' },
      { toolName: 'custom_unknown', kind: 'read' },
      { toolName: 'read', title: 'Read and delete /tmp/a' },
      { toolName: 'read', title: 'Read and write files' },
      { kind: 'read', title: 'Read and delete /tmp/a' },
      { kind: 'read', title: 'Read and write files' },
      { title: 'Read and delete /tmp/a' },
      { title: 'Read and write files' },
      { title: 'Run bash' },
      { title: 'Write file' },
      { title: '读取并删除文件' },
      { toolName: '', kind: '', title: '' },
    ] as Array<{ toolName?: string; kind?: string; title?: string }>) {
      expect(decideReadOnlyPermissionRequest(input).allow, JSON.stringify(input)).toBe(false);
    }
    // 只有全部有效证据都支持纯读才允许（包含文件名等中性描述词）
    expect(decideReadOnlyPermissionRequest({ toolName: 'read' }).allow).toBe(true);
    expect(decideReadOnlyPermissionRequest({ toolName: 'read', kind: 'read' }).allow).toBe(true);
    expect(decideReadOnlyPermissionRequest({ kind: 'search', title: 'Search files' }).allow).toBe(true);
    expect(decideReadOnlyPermissionRequest({ title: 'Read file' }).allow).toBe(true);
    expect(decideReadOnlyPermissionRequest({ title: 'Allow tool: read\nPath: a.ts' }).allow).toBe(true);
    expect(decideReadOnlyPermissionRequest({ toolName: 'read', title: 'Read file a.ts' }).allow).toBe(true);
  });
});

describe('只读文案语言跟随（mainLang）', () => {
  it('英文界面向模型发送英文只读指令与拒绝文案，切回中文恢复', () => {
    try {
      setMainLang('en');
      expect(readOnlySystemInstruction()).toContain('Read-only Q&A branch');
      expect(readOnlySystemInstruction()).toContain('Do not create');
      expect(readOnlyDenyMessage()).toContain('read-only Q&A branch forbids');
      setMainLang('zh');
      expect(readOnlySystemInstruction()).toContain('只读问答分支');
      expect(readOnlyDenyMessage()).toContain('只读问答分支禁止');
    } finally {
      setMainLang('zh');
    }
  });
});

describe('sessionConstraints 逐轮瞬态约束', () => {
  it('仅 requiresTurnGuard 引擎的只读 sidechat 注入；普通会话与硬围栏引擎不注入', () => {
    for (const engine of ['opencode', 'dsh', 'kimi', 'antigravity'] as const) {
      expect(readOnlyTurnConstraintFor(sidechatMeta(engine)), engine).toBe(READONLY_SYSTEM_INSTRUCTION);
    }
    for (const engine of ['claude', 'codex', 'omp', 'pi'] as const) {
      expect(readOnlyTurnConstraintFor(sidechatMeta(engine)), engine).toBeUndefined();
    }
    expect(readOnlyTurnConstraintFor(sidechatMeta('claude', { sidechat: false }))).toBeUndefined();
    expect(readOnlyTurnConstraintFor({ engine: 'unknown-engine', sidechat: true })).toBe(READONLY_SYSTEM_INSTRUCTION);
    expect(withReadOnlyTurnConstraint('hi', READONLY_SYSTEM_INSTRUCTION)).toContain('只读问答分支');
    const once = withReadOnlyTurnConstraint('hi', READONLY_SYSTEM_INSTRUCTION);
    expect(withReadOnlyTurnConstraint(once, READONLY_SYSTEM_INSTRUCTION)).toBe(once);
    expect(withReadOnlyTurnConstraint('hi', undefined)).toBe('hi');
  });
});

describe('8 引擎 L1 原生只读参数 / 规则集纯函数', () => {
  it('Claude --disallowedTools 清单覆盖写/执行/子代理/计划/任务工具，并锁定 default 且无免审', () => {
    for (const t of ['Edit', 'Write', 'Bash', 'Agent', 'ExitPlanMode', 'TodoWrite']) {
      expect(CLAUDE_READONLY_DISALLOWED_TOOLS).toContain(t);
    }
  });

  it('Codex readOnly 强制 read-only 沙箱 + never 审批（与 Plan 解耦）', () => {
    expect(resolvePolicies('yolo', true, true)).toEqual({ approvalPolicy: 'never', sandbox: 'read-only' });
    expect(resolvePolicies('yolo', false, false)).toEqual({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
  });

  it('OpenCode 只读规则集 deny * 打底 + 仅纯读动作 allow + .env 守卫 + extraDir 只读规则', () => {
    const rules = buildOpencodeReadOnlyRules(['/repo/extra'], [
      { action: 'external_directory', resource: '/tmp/opencode/*', effect: 'allow' },
    ]);
    expect(rules[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
    for (const action of ['read', 'grep', 'glob', 'webfetch', 'websearch']) {
      expect(rules).toContainEqual({ action, resource: '*', effect: 'allow' });
    }
    for (const forbidden of ['edit', 'shell', 'subagent', 'task', 'bash', 'todowrite']) {
      expect(rules.some((r) => r.action === forbidden)).toBe(false);
    }
    expect(rules).toContainEqual({ action: 'read', resource: '*.env', effect: 'ask' });
    expect(rules).toContainEqual({ action: 'external_directory', resource: '/repo/extra/*', effect: 'allow' });
    expect(rules).toContainEqual({ action: 'external_directory', resource: '/tmp/opencode/*', effect: 'allow' });
  });

  it('OMP --no-tools --tools=读白名单 --approval-mode always-ask；省略 config/MCP 并注入只读系统提示', () => {
    const args = buildOmpArgs({
      cwd: '.',
      readOnly: true,
      permissionMode: 'yolo',
      configFiles: ['/tmp/subagent.yml'],
      hostMcpServers: [{ name: 'browser', command: 'node', args: [] }],
      systemPrompt: 'base',
    });
    expect(args).toContain('--no-tools');
    expect(args).toContain(`--tools=${OMP_READONLY_TOOLS.join(',')}`);
    expect(args).toEqual(expect.arrayContaining(['--approval-mode', 'always-ask']));
    expect(args).not.toContain('--auto-approve');
    expect(args).not.toContain('--config');
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain(READONLY_SYSTEM_INSTRUCTION);
    expect(buildOmpArgs({ cwd: '.', permissionMode: 'yolo' })).toContain('--auto-approve');
  });

  it('Pi 首选读白名单 + --no-mcp/--no-extensions/--no-skills；版本不可证时回落 --no-tools', () => {
    const allow = buildPiLaunchArgs({
      sessionDir: '/tmp/pi',
      readOnly: true,
      readOnlyToolMode: 'read-only-tools',
      systemPrompt: 'base',
    });
    expect(allow).toEqual(expect.arrayContaining(['--tools', 'read,grep,find,ls', '--no-mcp', '--no-extensions', '--no-skills']));
    expect(allow).not.toContain('--no-tools');
    expect(allow[allow.indexOf('--append-system-prompt') + 1]).toContain(READONLY_SYSTEM_INSTRUCTION);
    const off = buildPiLaunchArgs({ sessionDir: '/tmp/pi', readOnly: true, readOnlyToolMode: 'tools-disabled' });
    expect(off).toEqual(expect.arrayContaining(['--no-tools', '--no-mcp', '--no-extensions', '--no-skills']));
    expect(off).not.toContain('--tools');
    expect(supportsPiReadOnlyToolAllowlist('1.10.0')).toBe(true);
    expect(supportsPiReadOnlyToolAllowlist('1.9.9')).toBe(false);
    expect(supportsPiReadOnlyToolAllowlist(undefined)).toBe(false);
  });

  it('DSH overlay 注册 read-only 预设（sandbox read-only + approval never）并保留其余预设', () => {
    expect(DSH_READ_ONLY_PATCH_YAML).toContain('read-only:');
    expect(DSH_READ_ONLY_PATCH_YAML).toMatch(/read-only:\s*\n\s+sandbox:\s*read-only\s*\n\s+approval:\s*never/);
    expect(DSH_READ_ONLY_PATCH_YAML).toContain('workspace-write:');
    expect(DSH_READ_ONLY_PATCH_YAML).toContain('danger-full-access:');
  });

  it('Antigravity 禁免审 + --sandbox + 锁 ACP plan；模式漂移只在断言通过后计入', () => {
    const args = buildAntigravityLaunchArgs({
      baseArgs: ['acp', '--dangerously-skip-permissions'],
      extraDirs: ['/repo'],
      readOnly: true,
      permissionMode: 'yolo',
    });
    expect(args).toContain('--sandbox');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toEqual(expect.arrayContaining(['--add-dir', '/repo']));
    expect(antigravityInitialPermissionMode(true, 'yolo')).toBe('default');
    expect(antigravityInitialPlanActive(true, true)).toBe(false);
    expect(antigravityModeValue({ readOnly: true, planActive: false, permissionMode: 'default', available: ['default', 'plan'] })).toBe('plan');
    const emitted: Array<{ current: PermissionMode; planMode: boolean }> = [];
    announceAntigravityModes({
      readOnly: true,
      permissionMode: 'yolo',
      planActive: false,
      hasModeOption: true,
      apply: (mode, has, planMode) => emitted.push({ current: mode, planMode: has && planMode }),
    });
    expect(emitted).toEqual([{ current: 'default', planMode: false }]);
    const drift = { readOnly: true, modeApplied: false, seen: false };
    observeAntigravityModeOption(
      { readOnly: true, modeApplied: false, setDriftSeen: (v) => { drift.seen = v; }, emitDriftModes: () => undefined },
      'accept-edits',
    );
    expect(drift.seen).toBe(false);
    let driftEmitted = false;
    observeAntigravityModeOption(
      { readOnly: true, modeApplied: true, setDriftSeen: (v) => { drift.seen = v; }, emitDriftModes: () => { driftEmitted = true; } },
      'accept-edits',
    );
    expect(drift.seen).toBe(true);
    expect(driftEmitted).toBe(true);
    expect(antigravityReadOnlyAttestation({
      readOnly: true,
      live: true,
      activeArgs: ['acp', '--sandbox'],
      modeValue: 'plan',
      modeApplied: true,
      driftSeen: false,
      hasModeOption: true,
    }).active).toBe(true);
    expect(antigravityReadOnlyAttestation({
      readOnly: true,
      live: true,
      activeArgs: ['acp', '--sandbox', '--dangerously-skip-permissions'],
      modeValue: 'plan',
      modeApplied: true,
      driftSeen: false,
      hasModeOption: true,
    }).active).toBe(false);
  });

  it('Kimi 独立会话锁 manual+plan_mode:false；初始化回声不误报漂移，断言后漂移才计入', () => {
    expect(kimiInitialMode(true, 'yolo')).toBe('default');
    expect(kimiInitialPlan(true, true)).toBe(false);
    expect(kimiOpenAgentConfig({ readOnly: true, modelId: 'k2', mode: 'yolo', plan: true })).toEqual({
      model: 'k2',
      permission_mode: 'manual',
      plan_mode: false,
    });
    let drift = false;
    let driftEmit = 0;
    let reassert = 0;
    const host = {
      readOnlyProfileApplied: false,
      setDriftSeen: (v: boolean) => { drift = v; },
      emitDriftModes: () => { driftEmit += 1; },
      reassert: () => { reassert += 1; },
    };
    expect(handleKimiReadOnlyModeEcho(host, { perm: 'auto', plan: true })).toBe(true);
    expect(drift).toBe(false);
    expect(driftEmit).toBe(0);
    expect(reassert).toBe(1);
    host.readOnlyProfileApplied = true;
    expect(handleKimiReadOnlyModeEcho(host, { perm: 'yolo' })).toBe(true);
    expect(drift).toBe(true);
    expect(driftEmit).toBe(1);
    expect(kimiReadOnlyAttestation({ readOnly: true, disposed: false, sessionId: 's', profileApplied: true, driftSeen: false }).active).toBe(true);
    expect(kimiReadOnlyAttestation({ readOnly: true, disposed: false, sessionId: 's', profileApplied: true, driftSeen: true }).active).toBe(false);
  });
});

describe('主进程访问闸口 / MCP 切断 / 生效证明', () => {
  it('只读 sidechat 写控制面抛 sidechat-guard；普通会话放行，模式与文件回退受锁定', () => {
    const side = sidechatMeta('claude');
    expect(() => assertSessionWriteControlAllowed(side, 'setGoal')).toThrowError(/只读|read/);
    try {
      assertSessionWriteControlAllowed(side, 'setGoal');
      throw new Error('expected guard to throw');
    } catch (err) {
      expect(err).toMatchObject({ code: 'sidechat-guard' });
    }
    expect(() => assertSessionModeMutable(side, 'setMode')).toThrow();
    expect(() => assertSessionFileRollbackAllowed(side)).toThrow();
    const normal = sidechatMeta('claude', { sidechat: false });
    expect(() => assertSessionWriteControlAllowed(normal, 'setGoal')).not.toThrow();
    expect(() => assertSessionModeMutable(normal, 'setMode')).not.toThrow();
    expect(() => assertSessionFileRollbackAllowed(normal)).not.toThrow();
    const race = sidechatMeta('claude', { raceId: 'r1', sidechat: false });
    expect(() => assertSessionWriteControlAllowed(race, 'setGoal')).not.toThrow();
  });

  it('resolveAdapterMcpAccess：sidechat 不收集内置 MCP、mcpEntries 为空且冻结 readOnly=true；普通会话完整放行', () => {
    let collected = 0;
    const collect = (): CollectedBuiltinMcp => {
      collected += 1;
      return {
        active: [],
        acpMcpServers: [],
        ompHostMcpServers: [],
        codexConfigArgs: ['-c', 'mcp_servers.browser.command="x"'],
        hintFlags: { browser: true },
        logDegraded() {},
        prewarm() {},
      };
    };
    const settings: Pick<AppSettings, 'mcpManager' | 'mcpServers'> = {
      mcpManager: true,
      mcpServers: [
        {
          id: 'ext',
          name: 'ext',
          transport: { type: 'stdio', command: 'node', args: [], env: {} },
          engines: { claude: true },
        },
      ],
    };
    const side = resolveAdapterMcpAccess(sidechatMeta('claude'), settings, collect);
    expect(collected).toBe(0);
    expect(side.readOnly).toBe(true);
    expect(side.builtinMcp.active).toEqual([]);
    expect(side.builtinMcp.acpMcpServers).toEqual([]);
    expect(side.builtinMcp.codexConfigArgs).toEqual([]);
    expect(side.mcpEntries).toEqual([]);
    const normal = resolveAdapterMcpAccess(sidechatMeta('claude', { sidechat: false }), settings, collect);
    expect(collected).toBe(1);
    expect(normal.readOnly).toBe(false);
    expect(normal.mcpEntries).toHaveLength(1);
  });

  it('attestReadOnlySession：缺失 facet / 断言失败 / 断言后漂移全部 fail-closed；生效后记录工具模式', async () => {
    const meta = sidechatMeta('pi');
    const missing = createTestLiveSession(meta, { adapter: makeFakeEngineAdapter() });
    await expect(attestReadOnlySession(missing, 'start')).rejects.toMatchObject({ code: 'sidechat-guard' });
    expect(missing.readOnlyAttested).toBe(false);

    const failing = createTestLiveSession(meta, {
      adapter: makeFakeEngineAdapter({
        assertReadOnlyEnforced: async () => ({ enforcement: 'native-tool-fence', active: false, detail: 'drift' }),
      }),
    });
    await expect(attestReadOnlySession(failing, 'start')).rejects.toMatchObject({ code: 'sidechat-guard' });
    expect(failing.readOnlyAttested).toBe(false);

    const ok = createTestLiveSession(meta, {
      adapter: makeFakeEngineAdapter({
        assertReadOnlyEnforced: async () => ({ enforcement: 'native-tool-fence', active: true, toolMode: 'tools-disabled' }),
      }),
    });
    await expect(attestReadOnlySession(ok, 'start')).resolves.toBeUndefined();
    expect(ok.readOnlyAttested).toBe(true);
    expect(ok.readOnlyToolMode).toBe('tools-disabled');

    const drifted = createTestLiveSession(meta, {
      readOnlyDrift: 'modes:auto:plan=0',
      adapter: ok.adapter,
    });
    await expect(attestReadOnlySession(drifted, 'prompt')).rejects.toMatchObject({ code: 'sidechat-guard' });

    const broadcasted: Array<{ type: string; patch: { readOnlyToolMode?: string } }> = [];
    const announce = createTestLiveSession(meta, {
      adapter: makeFakeEngineAdapter({
        assertReadOnlyEnforced: async () => ({ enforcement: 'native-tool-fence', active: true, toolMode: 'tools-disabled' }),
      }),
    });
    await attestReadOnlyAndAnnounce(announce, 'start', (_sid, ev) => broadcasted.push(ev));
    expect(announce.meta.readOnlyToolMode).toBe('tools-disabled');
    expect(broadcasted).toEqual([{ type: 'session.meta', patch: { readOnlyToolMode: 'tools-disabled' } }]);
  });
});
