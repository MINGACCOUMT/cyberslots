/**
 * changeTrackerClaimArbiter — 变更归属仲裁的零 I/O 纯函数叶模块。
 *
 * 集中承载三类纯逻辑，避免继续堆砌到 changeTracker / changeTrackerAttribution 中：
 *  1. 同家族单一口径判据：宿主 ↔ 赛马 Builder ↔ XAgent 视为同一变更家族，互相不压制；
 *  2. 实时回合扫描认领仲裁：具名工具 E3 优先于并发窗口压制，强证据可突破陈旧台账；
 *  3. 递归 `linked` 子图展开：支持任意深度派生链（宿主 → Builder → XAgent）。
 */

export type ChangeFamilyRootResolver = (sessionId: string) => string | undefined;

/** 会话的变更家族根（未注入解析器/解析不到时退化为自身）。 */
export function changeFamilyRootOf(
  sessionId: string,
  familyRootFor?: ChangeFamilyRootResolver,
): string {
  return familyRootFor?.(sessionId) ?? sessionId;
}

/**
 * 是否为「他方独立会话」：同家族成员不算他方；已归档会话不算活跃他方。
 * 全仓跨会话仲裁唯一判据（台账 / 缓冲 / 窗口 / 历史索引 / 清单 / 回退共用）。
 */
export function isOtherChangeSession(
  selfId: string,
  candidateId: string,
  familyRootFor?: ChangeFamilyRootResolver,
  isSessionArchived?: (sessionId: string) => boolean,
): boolean {
  if (!candidateId || candidateId === selfId) return false;
  if (isSessionArchived?.(candidateId)) return false;
  return changeFamilyRootOf(candidateId, familyRootFor) !== changeFamilyRootOf(selfId, familyRootFor);
}

/** 活跃会话按变更家族去重计数（同家族成员合并计 1；selfId 自身总计入）。 */
export function countActiveFamilyMembers(
  ids: ReadonlySet<string> | undefined,
  selfId: string,
  isSessionArchived?: (sessionId: string) => boolean,
  familyRootFor?: ChangeFamilyRootResolver,
): number {
  if (!ids || ids.size === 0) return 0;
  const families = new Set<string>();
  for (const id of ids) {
    if (id !== selfId && isSessionArchived?.(id)) continue;
    families.add(changeFamilyRootOf(id, familyRootFor));
  }
  return families.size;
}

/** 递归展开 `linked` 子会话清单（BFS + visited 防环），排除宿主自身。 */
export function collectLinkedDescendants(
  hostSessionId: string,
  getLinked: (sessionId: string) => ReadonlyMap<string, string> | Iterable<readonly [string, string]> | undefined,
): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  const visited = new Set<string>([hostSessionId]);
  const queue: Array<readonly [string, string]> = [];
  const enqueue = (sourceId: string): void => {
    const linked = getLinked(sourceId);
    if (!linked) return;
    for (const [childId, childRoot] of linked) {
      if (!childId || visited.has(childId)) continue;
      visited.add(childId);
      queue.push([childId, childRoot]);
    }
  };
  enqueue(hostSessionId);
  while (queue.length > 0) {
    const next = queue.shift()!;
    out.push(next);
    enqueue(next[0]);
  }
  return out;
}

export interface TurnScanArbitrationInput {
  inEventFiles: boolean;
  allowUnattributed: boolean;
  isBookkeeping: boolean;
  /** 命中某工具级 shellNamedByTool 具名集合。 */
  toolNamedMatch: boolean;
  /** 磁盘 mtime/ctime 落在 [具名工具窗口起始, 本回合最晚写窗口末沿] 内。 */
  timesInToolWindowRange: boolean;
  /** 命中整回合聚合 shellNamed。 */
  turnNamedMatch: boolean;
  /** 磁盘 mtime/ctime 落在本回合任意工具窗口内。 */
  timesInTurnWindows: boolean;
  windowOfOther: boolean;
  claimedByOther: boolean;
  ledgeredByOther: boolean;
}

export interface TurnScanArbitrationResult {
  disposition: 'event' | 'mine' | 'suspect' | 'skip';
  tier?: 'E2' | 'E3' | 'E4';
  strong?: boolean;
  reason: string;
}

/**
 * 实时回合末扫描认领仲裁（严格按优先级，单一真源）：
 * 1. E2 事件直报；
 * 2. 工具级强 E3：命中具名工具且时间在工具起始 → 本回合最晚写窗口末沿，唯一约束是
 *    非同家族 `!claimedByOther`（不受无关并发窗口压制，允许突破未归档老台账卡死）；
 * 3. 整回合聚合具名 E3（无 toolCallId 等未对上具体工具键）：命中 shellNamed 且时间
 *    落入本轮工具窗口，须同时避让 `claimedByOther`、`ledgeredByOther` 与并发
 *    `windowOfOther`（保留无 toolCallId 旧跨会话窗口回归锚点，仅进疑似/审计轨）；
 * 4. 未具名 E4 / 其它：维持 windowOfOther → claimedByOther 压制，仅进疑似/审计轨。
 *
 * 注意：E2 回执失配降级 `keepAsE3` 不经过本仲裁，保持严格三避让。
 */
export function arbitrateTurnScanCandidate(input: TurnScanArbitrationInput): TurnScanArbitrationResult {
  if (input.inEventFiles) {
    return { disposition: 'event', tier: 'E2', reason: 'event-file' };
  }
  if (input.isBookkeeping || !input.allowUnattributed) {
    return { disposition: 'skip', reason: input.isBookkeeping ? 'bookkeeping' : 'not-attributable' };
  }
  if (input.toolNamedMatch && input.timesInToolWindowRange) {
    if (input.claimedByOther) {
      return input.windowOfOther
        ? { disposition: 'suspect', tier: 'E4', reason: 'strong-e3-claimed-window-suppressed' }
        : { disposition: 'skip', reason: 'strong-e3-claimed-by-other' };
    }
    return { disposition: 'mine', tier: 'E3', strong: true, reason: 'strong-tool-e3' };
  }
  if (input.turnNamedMatch && input.timesInTurnWindows) {
    if (input.claimedByOther) {
      return input.windowOfOther
        ? { disposition: 'suspect', tier: 'E4', reason: 'named-e3-claimed-window-suppressed' }
        : { disposition: 'skip', reason: 'named-e3-claimed-by-other' };
    }
    if (input.ledgeredByOther) return { disposition: 'suspect', tier: 'E4', reason: 'named-e3-ledgered-by-other' };
    if (input.windowOfOther) return { disposition: 'suspect', tier: 'E4', reason: 'named-e3-window-of-other' };
    return { disposition: 'mine', tier: 'E3', reason: 'turn-named-e3' };
  }
  if (!input.timesInTurnWindows) return { disposition: 'skip', reason: 'outside-window' };
  if (input.windowOfOther) return { disposition: 'suspect', tier: 'E4', reason: 'window-of-other' };
  if (input.claimedByOther) return { disposition: 'skip', reason: 'e4-claimed-by-other' };
  return { disposition: 'suspect', tier: 'E4', reason: 'e4-suspect' };
}
