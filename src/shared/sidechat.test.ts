/**
 * sidechat 共享件单测：只读保障声明穷举 + 历史护栏常量兼容 + 双端消费点源码断言。
 *
 * 全部 8 引擎统一不可解锁写权限的只读分支：`readOnlySpecOf` 读取 manifest 的
 * 编译期穷举声明（未知引擎 fail-closed）；`SIDECHAT_GUARD` 仅作为旧常量兼容导出，
 * 供历史落盘消息加载期剥离（契约 309）。
 */
import { describe, expect, it } from 'vitest';

import { LEGACY_SIDECHAT_GUARD, SIDECHAT_GUARD, readOnlySpecOf, sessionReadOnlyPolicyView } from './sidechat';
import { ENGINE_IDS } from './engines';
import { sessionPolicyFor } from './sessionPolicy';

// @ts-expect-error vite/client 类型不在 tsconfig.node 的 types 中；vitest 运行时提供 import.meta.glob
const CONSUMERS = import.meta.glob(
  ['/src/main/engine/SessionManager.ts', '/src/main/engine/session/sessionRuntimeFacadeHelpers.ts', '/src/main/app/sessionDispatch.ts'],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

describe('readOnlySpecOf（8 引擎编译期穷举只读声明）', () => {
  it('★ 全部内置引擎均为只读硬围栏或诚实 best-effort，且不存在历史隔离形态', () => {
    for (const engine of ENGINE_IDS) {
      const spec = readOnlySpecOf(engine);
      expect(['native-tool-fence', 'os-sandbox', 'permission-ruleset', 'approval-veto']).toContain(spec.enforcement);
      expect(['hard', 'best-effort']).toContain(spec.guarantee);
      expect(typeof spec.requiresTurnGuard).toBe('boolean');
    }
    expect(readOnlySpecOf('claude').guarantee).toBe('hard');
    expect(readOnlySpecOf('codex').guarantee).toBe('hard');
    expect(readOnlySpecOf('opencode').guarantee).toBe('hard');
    expect(readOnlySpecOf('omp').guarantee).toBe('hard');
    expect(readOnlySpecOf('pi').guarantee).toBe('hard');
    expect(readOnlySpecOf('dsh').guarantee).toBe('hard');
    expect(readOnlySpecOf('kimi').guarantee).toBe('best-effort');
    expect(readOnlySpecOf('antigravity').guarantee).toBe('best-effort');
    for (const engine of ['opencode', 'dsh', 'kimi', 'antigravity'] as const) {
      expect(readOnlySpecOf(engine).requiresTurnGuard, engine).toBe(true);
    }
  });

  it('★ 未知引擎 fail-closed（不回落可写 / 不伪造硬围栏）', () => {
    const spec = readOnlySpecOf('newbie');
    expect(spec.failClosed).toBe(true);
    expect(spec.guarantee).toBe('best-effort');
    expect(spec.requiresTurnGuard).toBe(true);
    expect(readOnlySpecOf(undefined).failClosed).toBe(true);
  });

  it('★ SIDECHAT_GUARD / LEGACY_SIDECHAT_GUARD 保留供历史落盘消息加载期剥离', () => {
    expect(SIDECHAT_GUARD).toBe(LEGACY_SIDECHAT_GUARD);
    expect(SIDECHAT_GUARD.length).toBeGreaterThan(0);
    expect(SIDECHAT_GUARD).toContain('只读');
  });

  it('★ 只读策略视图投影：sidechat 锁定全部访问控制位，普通会话保持可写', () => {
    const side = sessionReadOnlyPolicyView({ sidechat: true, engine: 'claude' });
    expect(side.accessMode).toBe('read-only');
    expect(side.modeMutable).toBe(false);
    expect(side.allowBuiltinMcp).toBe(false);
    expect(side.allowExternalMcp).toBe(false);
    expect(side.allowWriteControlOps).toBe(false);
    expect(side.allowFileRollback).toBe(false);
    expect(side.toolMode).toBeUndefined();
    expect(sessionReadOnlyPolicyView({ sidechat: true, engine: 'pi', toolMode: 'tools-disabled' }).toolMode).toBe('tools-disabled');
    expect(sessionPolicyFor({}).accessMode).toBe('read-write');
  });
});

describe('双端消费点源码断言', () => {
  it('★ sidechat fork 不再调用 sidechatIsolation 旧路由，sessionDispatch 不再拼旧 SIDECHAT_GUARD', () => {
    expect(Object.keys(CONSUMERS).length, '?raw 源码导入失败').toBe(3);
    const manager = CONSUMERS['/src/main/engine/SessionManager.ts'] ?? '';
    expect(manager).toContain('applySidechatSessionDefaults(');
    const helper = CONSUMERS['/src/main/engine/session/sessionRuntimeFacadeHelpers.ts'] ?? '';
    expect(helper).not.toContain('sidechatIsolation(');
    const dispatch = CONSUMERS['/src/main/app/sessionDispatch.ts'] ?? '';
    expect(dispatch).not.toContain('sidechatNeedsGuard(');
    expect(dispatch).not.toContain('SIDECHAT_GUARD');
  });
});
