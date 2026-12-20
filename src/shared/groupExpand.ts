/**
 * groupExpand — 双端「组内会话展开阶梯」单一真源（契约 202：公共判据禁止两端各写一份）。
 *
 * 用户口径（双端同构）：默认 7 条 → 第 1 次 +10（17）→ 第 2 次 +15（32）→ 再点全展；
 * 若中间台阶因豁免行（活跃/可见未读/选中）已可见而无新行可露出，由
 * `resolveNextGroupExpandJump` 自动跳过空档台阶，保证增量文案与实际露出一致。
 * 手机端 `SessionListRows` 按「树棵数」限流，桌面侧栏按「编排行数」限流，口径不同，
 * 但阶梯停靠点与豁免判据 MUST 共用本表 —— 否则两端同一组会点出不同节奏。
 */

import {
  isSessionUnreadVisible,
  type SessionActivitySnapshot,
  type UnreadDisplayInput,
} from './sessionActivity';

/** 默认可见条数（组内首次展开的上限）。 */
export const GROUP_VISIBLE_DEFAULT = 7;

/** 阶梯累计停靠点：7 → 17（+10）→ 32（+15）；超出即全展。 */
export const GROUP_VISIBLE_STEPS = [7, 17, 32] as const;

/** 全展阶段的步序（= 阶梯表长度）：该步不限流。 */
export const GROUP_VISIBLE_ALL_STEP = GROUP_VISIBLE_STEPS.length;

/** 步序 → 允许展示条数；`undefined`（无阶段概念/平铺视图）或超出台阶表即全量。 */
export function groupVisibleLimitForStep(step: number | undefined): number {
  if (step === undefined) return Infinity;
  return GROUP_VISIBLE_STEPS[step] ?? Infinity;
}

export interface ResolvedGroupExpandJump {
  /** 下一次点击实际落到的阶梯步序（= GROUP_VISIBLE_ALL_STEP 表示全展）。 */
  nextStep: number;
  /** 下一次点击实际落到的上限（Infinity 表示全展）。 */
  nextLimit: number;
  /** 跳到 nextLimit 后仍隐藏的条数。 */
  nextHiddenCount: number;
  /** 本次点击实际会新露出的条数（= currentHiddenCount - nextHiddenCount）。 */
  plannedInc: number;
}

/**
 * 求解「展开更多」下一跳（双端单一真源，契约 202）：
 * 跳过因豁免行已可见而导致 hiddenCount 不变的空档台阶，确保：
 *  - 一次点击必有实际新行露出（不空跳）；
 *  - 文案增量 `plannedInc` 与实际新露出条数严格一致（不会出现「展开 10 条（剩余 3 条）」）。
 */
export function resolveNextGroupExpandJump(
  currentLimit: number,
  currentHiddenCount: number,
  hiddenCountAtLimit: (limit: number) => number,
): ResolvedGroupExpandJump {
  if (currentHiddenCount <= 0) {
    return {
      nextStep: GROUP_VISIBLE_ALL_STEP,
      nextLimit: Infinity,
      nextHiddenCount: 0,
      plannedInc: 0,
    };
  }
  for (let step = 0; step < GROUP_VISIBLE_STEPS.length; step++) {
    const candidateLimit = GROUP_VISIBLE_STEPS[step]!;
    if (candidateLimit <= currentLimit) continue;
    const candidateHidden = hiddenCountAtLimit(candidateLimit);
    if (candidateHidden < currentHiddenCount) {
      return {
        nextStep: step,
        nextLimit: candidateLimit,
        nextHiddenCount: candidateHidden,
        plannedInc: currentHiddenCount - candidateHidden,
      };
    }
  }
  return {
    nextStep: GROUP_VISIBLE_ALL_STEP,
    nextLimit: Infinity,
    nextHiddenCount: 0,
    plannedInc: currentHiddenCount,
  };
}

/**
 * 组内自动折叠（分页限流）豁免判据（双端单一真源，契约 202）：
 *  - 活跃态：`isRunning` / `isAwaiting` / `isInterrupted`（error / starting 安静态不豁免）；
 *  - 可见未读：严格复用 `isSessionUnreadVisible`（契约 761，含本体未读与 Sidechat 分支未读；
 *    error / starting 安静态残留的脏 `unread` 不误豁免）。
 */
export function isSessionPinnedOpenInGroup(
  session: UnreadDisplayInput,
  activity?: Pick<
    SessionActivitySnapshot,
    'isRunning' | 'isAwaiting' | 'isInterrupted' | 'displayPhase' | 'sidechatUnread'
  >,
  locallyReadAt?: number,
): boolean {
  if (activity?.isRunning || activity?.isAwaiting || activity?.isInterrupted) {
    return true;
  }
  return isSessionUnreadVisible(session, activity, locallyReadAt);
}
