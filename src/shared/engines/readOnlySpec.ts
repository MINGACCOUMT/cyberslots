/**
 * 只读保障声明与双端策略视图（共享真源）。
 *
 * 逐引擎只读保障在 `manifest.ts` 的 `readOnlySpec` 编译期穷举；访问控制位真源在
 * `sessionPolicy.ts`。本模块只做「策略位 + 引擎只读保障」的纯函数投影，供主进程
 * 断言/远程投影与双端只读徽标共用，避免客户端绕过 ApplicationServices 直连护栏模块。
 */

import type { EngineId } from '../types';
import { engineManifest, mapEngineManifests } from './index';
import type {
  EngineReadOnlySpec,
  ReadOnlyDisclosure,
  ReadOnlyEnforcement,
  ReadOnlyGuarantee,
} from './manifest';
import { sessionPolicyFor, type SessionPolicyInput } from '../sessionPolicy';

/** 未知引擎 fail-closed 兜底：不具备可证明的原生围栏，按最保守审批拦截 + 逐轮约束处理。 */
export const UNKNOWN_READ_ONLY_SPEC: EngineReadOnlySpec = {
  enforcement: 'approval-veto',
  guarantee: 'best-effort',
  requiresTurnGuard: true,
  failClosed: true,
};

export const READ_ONLY_SPECS: Record<EngineId, EngineReadOnlySpec> = mapEngineManifests((m) => m.readOnlySpec);

/** 取某引擎的只读保障声明；未知引擎返回 fail-closed 兜底（绝不回落可写）。 */
export function readOnlySpecOf(engine: string | undefined): EngineReadOnlySpec {
  return engineManifest(engine)?.readOnlySpec ?? UNKNOWN_READ_ONLY_SPEC;
}

export type ReadOnlyToolMode = 'read-only-tools' | 'tools-disabled' | 'unknown';

/** 双端与远程共享的只读策略视图（含引擎保障等级与运行时实际工具模式）。 */
export interface SessionReadOnlyPolicyView {
  readonly accessMode: 'read-only' | 'read-write';
  readonly modeMutable: boolean;
  readonly allowBuiltinMcp: boolean;
  readonly allowExternalMcp: boolean;
  readonly allowWriteControlOps: boolean;
  readonly allowFileRollback: boolean;
  readonly enforcement: ReadOnlyEnforcement;
  readonly guarantee: ReadOnlyGuarantee;
  readonly requiresTurnGuard: boolean;
  readonly disclosures?: readonly ReadOnlyDisclosure[];
  readonly toolMode?: ReadOnlyToolMode;
}

export function sessionReadOnlyPolicyView(
  input: SessionPolicyInput & { engine?: string | undefined; toolMode?: ReadOnlyToolMode | undefined },
): SessionReadOnlyPolicyView {
  const policy = sessionPolicyFor(input);
  const spec = readOnlySpecOf(input.engine);
  return {
    accessMode: policy.accessMode,
    modeMutable: policy.modeMutable,
    allowBuiltinMcp: policy.allowBuiltinMcp,
    allowExternalMcp: policy.allowExternalMcp,
    allowWriteControlOps: policy.allowWriteControlOps,
    allowFileRollback: policy.allowFileRollback,
    enforcement: spec.enforcement,
    guarantee: spec.guarantee,
    requiresTurnGuard: spec.requiresTurnGuard,
    ...(spec.disclosures?.length ? { disclosures: [...spec.disclosures] } : {}),
    ...(input.toolMode ? { toolMode: input.toolMode } : {}),
  };
}

/** 只读展示分级键（双端 Tooltip 同源）：供 UI 选择对应 i18n key 与披露边界。 */
export function readOnlyDisclosureKeys(view: Pick<SessionReadOnlyPolicyView, 'guarantee' | 'disclosures' | 'toolMode'>): {
  tone: 'tools-disabled' | 'hard' | 'best-effort';
  boundaries: string[];
} {
  if (view.toolMode === 'tools-disabled') return { tone: 'tools-disabled', boundaries: [] };
  const boundaries = [...(view.disclosures ?? [])];
  return { tone: view.guarantee === 'hard' ? 'hard' : 'best-effort', boundaries };
}
