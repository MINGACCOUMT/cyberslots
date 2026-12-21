/**
 * Contract 598 turn-end & inter-turn idle normalization helper for Kimi replay.
 *
 * Extracted as a pure module so unit tests can lock down ordering invariants
 * (step ① strips `turn.ended -> idle -> turn.started` BEFORE step ② reorders
 * `turn.ended` entries) without spinning up full replay servers.
 */
type Json = Record<string, unknown>;

export function normalizeTurnEndOrder(summary: unknown): Json {
  const out = JSON.parse(JSON.stringify(summary)) as Json;
  const isTurnEnd = (entry: Json): boolean => entry.type === 'turn.ended' || entry.kind === 'turn_end';
  const turnIdOf = (entry: Json): number | undefined => {
    const raw = entry.turnId;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
  };
  // ① `session.status` 是幂等的 UI 信号：与哪次回合终态/收卡相邻取决于收口时机。
  //    必须在重排 turn.ended 之前先剔除「上一回合 turn.ended 与下一回合 turn.started 之间的 idle」
  //    （若先重排 turn.ended，原本位于两回合交界的 idle 会被移到 turn.ended 之前导致漏剔）。
  const events = out.events;
  if (Array.isArray(events)) {
    const list = events as Json[];
    const isIdle = (entry: Json): boolean => entry.type === 'session.status' && entry.status === 'idle';
    const prevNonStatus = (index: number): Json | undefined => {
      for (let i = index - 1; i >= 0; i -= 1) {
        if (list[i]?.type !== 'session.status') return list[i];
      }
      return undefined;
    };
    const nextNonStatus = (index: number): Json | undefined => {
      for (let i = index + 1; i < list.length; i += 1) {
        if (list[i]?.type !== 'session.status') return list[i];
      }
      return undefined;
    };
    const effective = list.filter((entry, index) => {
      if (!isIdle(entry)) return true;
      const prev = prevNonStatus(index);
      const next = nextNonStatus(index);
      const betweenTurns =
        prev !== undefined &&
        (prev.type === 'turn.ended' || prev.kind === 'turn_end') &&
        next !== undefined &&
        next.type === 'turn.started';
      return !betweenTurns;
    });
    const idle = effective.filter(isIdle);
    out.idleStatusCount = idle.length;
    const statusCounts: Record<string, number> = {};
    for (const entry of effective) {
      if (entry.type !== 'session.status' || typeof entry.status !== 'string') continue;
      statusCounts[entry.status] = (statusCounts[entry.status] ?? 0) + 1;
    }
    out.sessionStatusCounts = statusCounts;
    out.events = list.filter((entry) => entry.type !== 'session.status');
  }
  // ② 回合终态的位置受 I/O 时序驱动：把每个 turn 结束归位到「其后第一个更大 turnId 的条目之前」。
  for (const key of ['events', 'messages', 'remoteMessages']) {
    const list = out[key];
    if (!Array.isArray(list)) continue;
    const entries = list as Json[];
    const ends = entries.filter(isTurnEnd);
    if (ends.length < 2) continue;
    const rest = entries.filter((entry) => !isTurnEnd(entry));
    for (const end of ends.sort((a, b) => (turnIdOf(a) ?? 0) - (turnIdOf(b) ?? 0))) {
      const endTurnId = turnIdOf(end);
      const at =
        endTurnId === undefined
          ? rest.length
          : rest.findIndex((entry) => {
              const turnId = turnIdOf(entry);
              return turnId !== undefined && turnId > endTurnId;
            });
      rest.splice(at < 0 ? rest.length : at, 0, end);
    }
    out[key] = rest;
  }
  // ③ `eventTypes` 只归一顺序、**保留集合**：`summarizeEvents` 会跳过只存在于事件族、
  //    不落 events 条目的类型（plan.update / usage.update / models.update 等），若从归一后
  //    events 重派生，这些事件族消失就再也检测不到。
  if (Array.isArray(out.eventTypes)) {
    out.eventTypes = [...new Set((out.eventTypes as unknown[]).map(String))].sort();
  }
  return out;
}
