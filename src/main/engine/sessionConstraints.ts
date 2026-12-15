/**
 * sessionConstraints — 逐回合瞬态只读约束（与 workspaceFacts 对齐，契约 471）。
 *
 * 唯一汇聚点为 `promptInner` 的 engineText：仅对 `requiresTurnGuard` 引擎在只读
 * sidechat 中前置只读指令；绝不写 `MessageStore` / `UnifiedMessage.text` /
 * `displayText`，也不影响普通会话。
 */
import { sessionPolicyFor, type SessionPolicyInput } from '@shared/sessionPolicy';
import { readOnlySpecOf } from '@shared/engines/readOnlySpec';
import { readOnlySystemInstruction } from './readOnlyPolicy';

export function readOnlyTurnConstraintFor(
  input: SessionPolicyInput & { engine?: string | undefined },
): string | undefined {
  if (sessionPolicyFor(input).accessMode !== 'read-only') return undefined;
  if (!readOnlySpecOf(input.engine).requiresTurnGuard) return undefined;
  return readOnlySystemInstruction();
}

/** 幂等前置瞬态只读约束（只在 engineText 上生效）。 */
export function withReadOnlyTurnConstraint(text: string, constraint: string | undefined): string {
  if (!constraint || text.startsWith(constraint)) return text;
  return `${constraint}\n\n${text}`;
}
