/**
 * escapeOrder — 全局 Esc 栈的挂载序号（layer dispatcher 与 legacy useEscClose 共用）。
 *
 * 为什么需要它：`useEscClose` 的 legacy 对话框/浮层（如 RaceSetup / DotMenu /
 * FilePreview 查找条等）没有 `onEscape`，不在 `useLayerEscape` 的
 * entry 表里。旧实现「只要 layer 栈非空就无条件让位」，导致叠在 W 层之上的
 * legacy 对话框按 Esc 无响应，背景 layer 反被关闭（MF-3）。
 *
 * 这里只回答「谁更晚挂载」：晚挂载的浮层视为在上层。layer dispatcher 在
 * 消费 Esc 前比较自己的 entry 序号与最新 legacy 序号；legacy hook 反之。
 * 不改变任何视觉层级，也不把 46 处 useEscClose 全量迁进 layer 栈。
 */

export interface LegacyEscapeOwner {
  readonly scope: 'column' | 'window';
  readonly priority: number;
  readonly seq: number;
}

interface LegacyEntryRecord {
  readonly onClose: () => void;
  readonly owner: LegacyEscapeOwner | null;
}

let order = 0;

/** 单调挂载序号；StrictMode 双跑只会跳号，不会让先挂载的层反超。 */
export function nextEscapeOrder(): number {
  order += 1;
  return order;
}

const legacyEntries = new Map<number, LegacyEntryRecord>();

/** legacy useEscClose 注册；返回的 unregister 必须幂等（StrictMode cleanup 双跑）。 */
export function registerLegacyEscapeEntry(
  onClose: () => void,
  owner?: LegacyEscapeOwner | null,
): {
  order: number;
  unregister: () => void;
} {
  const seq = nextEscapeOrder();
  legacyEntries.set(seq, { onClose, owner: owner ?? null });
  return {
    order: seq,
    unregister: () => {
      legacyEntries.delete(seq);
    },
  };
}

/** 判断 legacy 浮层是否归属于指定 LayerSurface（用于允许 critical 内部子浮层先响应 Esc）。 */
export function isLegacyOwnedByLayer(
  owner: LegacyEscapeOwner | null | undefined,
  layer: Pick<LegacyEscapeOwner, 'scope' | 'seq'>,
): boolean {
  return !!owner && owner.scope === layer.scope && owner.seq === layer.seq;
}

/** 当前仍打开的 legacy 浮层里最晚挂载的序号；没有则 null。 */
export function latestLegacyEscapeOrder(): number | null {
  let latest: number | null = null;
  for (const seq of legacyEntries.keys()) {
    if (latest === null || seq > latest) latest = seq;
  }
  return latest;
}

/** 仅限归属于指定 layer（通常是栈顶 critical）的 legacy 浮层里最晚挂载的序号。 */
export function latestOwnedLegacyEscapeOrder(
  layer: Pick<LegacyEscapeOwner, 'scope' | 'seq'>,
): number | null {
  let latest: number | null = null;
  for (const [seq, record] of legacyEntries.entries()) {
    if (!isLegacyOwnedByLayer(record.owner, layer)) continue;
    if (latest === null || seq > latest) latest = seq;
  }
  return latest;
}

/** 该 legacy entry 是否仍是最上层（只有最上层消费 Esc，避免一次关多个）。 */
export function isLatestLegacyEscape(seq: number): boolean {
  return latestLegacyEscapeOrder() === seq;
}

/** 该 legacy entry 是否仍是指定 layer 下最晚挂载的归属子浮层。 */
export function isLatestOwnedLegacyEscape(
  seq: number,
  layer: Pick<LegacyEscapeOwner, 'scope' | 'seq'>,
): boolean {
  return latestOwnedLegacyEscapeOrder(layer) === seq;
}

/** 仅测试用：清空序号与 legacy 登记，避免用例间串扰。 */
export function resetEscapeOrder(): void {
  order = 0;
  legacyEntries.clear();
}
