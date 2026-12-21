/**
 * planDoc utils — shared by the plan preview card (MessageItem) and the
 * right-side PlanDocPanel. Kept outside components so Vite Fast Refresh
 * stays happy (components-only exports rule).
 *
 * `planStreamsAsText` / `collapsePlanDocsPerTurn` / `looksLikePlanDoc` 已迁至
 * `@shared/messageFold` —— 它们是消息折叠（planDoc 提升与单卡收敛）的组成部分，
 * 主进程 messageStore 落盘折叠必须同源（契约：跨端纯逻辑单实现）。
 */

import { two } from '@shared/dates';
import { isPlanReviewSurface } from '@shared/planAnnotation';
import type { UnifiedMessage } from '@shared/types';

export type PlanImplementBlockReason =
  | 'none'
  | 'running'
  | 'pending-approval'
  | 'choose-approval-option';

export interface PlanImplementState {
  /** 可直接代理批准的挂起计划审批卡（仅 awaiting 且唯一未答卡正是本计划的 planReview 卡、且恰有一个 allow_once 选项）。 */
  proxyRequestId: string | undefined;
  proxyOptionId: string | undefined;
  /** 除 worktree 隔离与单飞锁外的禁用原因。 */
  blockReason: PlanImplementBlockReason;
}

/** 统一推导「按此计划实施」按钮的代理批准目标与禁用原因（PlanDocCard / PlanDocPanel 同源）。 */
export function resolvePlanImplementState(input: {
  status: string | undefined;
  sending: boolean;
  dispatching: boolean;
  messages: readonly UnifiedMessage[] | undefined;
  planText: string;
}): PlanImplementState {
  if (input.status === 'running' || input.sending || input.dispatching) {
    return { proxyRequestId: undefined, proxyOptionId: undefined, blockReason: 'running' };
  }
  if (input.status === 'awaiting') {
    let openCount = 0;
    let only: Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }> | undefined;
    for (const m of input.messages ?? []) {
      if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) {
        openCount += 1;
        if (openCount === 1) only = m;
        else break;
      }
    }
    if (openCount === 0) {
      // opencode plan_exit 无普通审批卡，靠本按钮答 Yes 解铃。
      return { proxyRequestId: undefined, proxyOptionId: undefined, blockReason: 'none' };
    }
    if (openCount === 1 && only?.kind === 'permission' && isPlanReviewSurface(only) && only.body === input.planText) {
      const allowOnceOpts = only.options.filter((o) => o.kind === 'allow_once');
      if (allowOnceOpts.length === 1) {
        return {
          proxyRequestId: only.requestId,
          proxyOptionId: allowOnceOpts[0]!.optionId,
          blockReason: 'none',
        };
      }
      if (allowOnceOpts.length > 1) {
        return {
          proxyRequestId: undefined,
          proxyOptionId: undefined,
          blockReason: 'choose-approval-option',
        };
      }
    }
    return { proxyRequestId: undefined, proxyOptionId: undefined, blockReason: 'pending-approval' };
  }
  return { proxyRequestId: undefined, proxyOptionId: undefined, blockReason: 'none' };
}

/** 将 PlanImplementState 序列化为无损原始值键（单次扫描 + 零对象引用，免疫 React #185）。 */
export function serializePlanImplementState(state: PlanImplementState): string {
  return JSON.stringify([state.blockReason, state.proxyRequestId ?? null, state.proxyOptionId ?? null]);
}

export function parsePlanImplementState(key: string): PlanImplementState {
  try {
    const parsed = JSON.parse(key) as [PlanImplementBlockReason?, (string | null)?, (string | null)?];
    if (Array.isArray(parsed)) {
      return {
        blockReason: (parsed[0] || 'none') as PlanImplementBlockReason,
        proxyRequestId: typeof parsed[1] === 'string' ? parsed[1] : undefined,
        proxyOptionId: typeof parsed[2] === 'string' ? parsed[2] : undefined,
      };
    }
  } catch {
    // fall through
  }
  return { blockReason: 'none', proxyRequestId: undefined, proxyOptionId: undefined };
}

/** 根据禁用原因解析准确的 Tooltip i18n 键；无需提示时返回 undefined。 */
export function resolvePlanImplementTipKey(input: {
  worktreeBusy: boolean;
  blockReason: PlanImplementBlockReason;
  implementing: boolean;
}): 'worktreeIsolatePlanBusy' | 'planResolvePendingFirst' | 'planChooseApprovalOptionFirst' | 'running' | undefined {
  if (input.worktreeBusy) return 'worktreeIsolatePlanBusy';
  if (input.blockReason === 'pending-approval') return 'planResolvePendingFirst';
  if (input.blockReason === 'choose-approval-option') return 'planChooseApprovalOptionFirst';
  if (input.blockReason === 'running' || input.implementing) return 'running';
  return undefined;
}

/** 计划文档标题提取：首个 md 标题；无则取首个有意义的文本行兜底（剥掉列表/引用/
 *  加粗等记号），避免下载文件名回落成千篇一律的「计划文档」。 */
export function extractPlanTitle(text: string): string | undefined {
  const m = text.match(/^#+\s+(.+)$/m);
  if (m?.[1]) return m[1].trim();
  const line = text
    .split('\n')
    .map((l) => l.replace(/^[\s>*\-+•]+|^\d+[.、)]\s*/g, '').replace(/[*_`#]/g, '').trim())
    .find((l) => l.length >= 4);
  return line ? line.slice(0, 30) : undefined;
}

export function downloadMarkdown(title: string, text: string): void {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  // 文件名 = 标题 + 时间戳，重复下载/同名计划不会互相覆盖。
  const d = new Date();
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
  const safe = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60).trim() || 'plan';
  a.download = `${safe}_${stamp}.md`;
  a.click();
  URL.revokeObjectURL(url);
}
