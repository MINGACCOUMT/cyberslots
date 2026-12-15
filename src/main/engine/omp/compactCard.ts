/**
 * OmpCompactCards — 压缩卡机械（已收敛至 K4 `CompactionKernelController`）。
 */
import { L } from '../../i18n';
import {
  CompactionKernelController,
  type CanonicalFrame,
  type CompactionKernelProfile,
} from '../ir';
import type { OmpCompactionMarker } from './dialect/wireParse';

const COMPACT_AFTER_READ_TIMEOUT_MS = 10_000;
const TRYING_NEXT_METHOD_RE = /;\s*trying the next (?:preferred compaction )?method\.?$/i;

const DEFAULT_OMP_COMPACTION_PROFILE: CompactionKernelProfile = {
  mode: 'control-rpc',
  autoTriggersSpontaneousTurn: false,
  noopMeansCancel: true,
  requiresProjectionRefreshAfter: true,
  openCardMode: 'patch',
  settleCardMode: 'snapshot',
};

export interface CompactCardHooks {
  /** 规范帧入口：压缩卡经 CanonicalLifecycleKernel 显式 mode 出卡。 */
  emitFrame: (frame: CanonicalFrame) => void;
  /** 卡片归属回合：无在途回合时先开一个（有副作用，原 compactionTurnId 语义）。 */
  turnId(): number;
  /** 窗口口径原始值（0 = 未知）：engine 自报优先、fallback 主进程下发兜底。 */
  windows(): { engine: number; fallback: number };
  /** 主动拉上下文水位（失败静默降级，返回本次真读到的占用）。 */
  refreshUsage(timeoutMs?: number): Promise<number | undefined>;
  /** 最近已知上下文占用（仅在 `auto_compaction_end` 无 `result` 且缺 marker 时作压缩前水位兜底）。 */
  getLastUsageUsed?: () => number | undefined;
  /** 适配器是否已销毁（防止异步 `readAfter` 返回后向已销毁内核发帧）。 */
  isDisposed?: () => boolean;
  /** K4 协议策略配置。 */
  compactionProfile?: CompactionKernelProfile;
}

export interface AutoCompactionStartInput {
  readonly reason?: string;
}

export interface AutoCompactionEndInput {
  readonly tokensBefore?: number;
  readonly hasResult: boolean;
  readonly aborted: boolean;
  readonly skipped: boolean;
  readonly errorMessage?: string;
}

function positiveTokens(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export class OmpCompactCards {
  private readonly compaction: CompactionKernelController;
  /** 仅用于手动 `/compact` 在途卡片配对（自动压缩由 `activeAuto` 独立追踪）。 */
  private cardByTurn: { turnId: number; id: string } | undefined;
  private autoSeq = 0;
  private activeAuto:
    | {
        readonly compactionId: string;
        readonly turnId: number;
        readonly cardId: string;
        readonly fallbackBefore?: number;
      }
    | undefined;
  private pendingMarker: OmpCompactionMarker | undefined;
  private disposed = false;

  constructor(private readonly hooks: CompactCardHooks) {
    this.compaction = new CompactionKernelController(
      hooks.compactionProfile ?? DEFAULT_OMP_COMPACTION_PROFILE,
      hooks.emitFrame,
      { cardPrefix: 'compact' },
    );
  }

  private isDisposed(): boolean {
    return this.disposed || this.hooks.isDisposed?.() === true;
  }

  /** 压缩收尾的「压缩后水位」补读（带上界，见 COMPACT_AFTER_READ_TIMEOUT_MS）。 */
  readAfter(): Promise<number | undefined> {
    return this.hooks.refreshUsage(COMPACT_AFTER_READ_TIMEOUT_MS);
  }

  startManual(turnId: number): string {
    const existing = this.cardByTurn?.turnId === turnId ? this.cardByTurn.id : undefined;
    const res = this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'started',
      isAuto: false,
      turnId,
      ...(existing ? { cardId: existing } : {}),
    });
    const cardId = res.cardId!;
    this.cardByTurn = { turnId, id: cardId };
    return cardId;
  }

  completeManual(turnId: number, cardId: string, before: number | undefined, after: number | undefined): void {
    if (this.cardByTurn?.id === cardId) this.cardByTurn = undefined;
    const { engine, fallback } = this.hooks.windows();
    const contextMax = engine || fallback || undefined;
    this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'completed',
      isAuto: false,
      turnId,
      cardId,
      ...(before !== undefined ? { tokensBefore: before } : {}),
      ...(after !== undefined ? { tokensAfter: after } : {}),
      ...(contextMax !== undefined ? { contextMax } : {}),
    });
  }

  settleManualFailure(
    turnId: number,
    cardId: string,
    phase: 'failed' | 'canceled' | 'noop',
    title: string,
  ): void {
    if (this.cardByTurn?.id === cardId) this.cardByTurn = undefined;
    this.compaction.submit({
      kind: 'compaction.signal',
      phase,
      isAuto: false,
      turnId,
      cardId,
      title,
    });
  }

  /** adapter 销毁时结清全部在途压缩卡（手动失败、自动/挂起补读中止），并阻断后续异步写回。 */
  settleOpenOnDispose(title: string): void {
    this.disposed = true;
    this.activeAuto = undefined;
    this.pendingMarker = undefined;
    this.cardByTurn = undefined;
    const active = this.compaction.activeCard;
    if (active) {
      if (active.isAuto) {
        this.compaction.submit({
          kind: 'compaction.signal',
          phase: 'canceled',
          isAuto: true,
          turnId: active.turnId,
          cardId: active.cardId,
          ...(active.compactionId ? { compactionId: active.compactionId } : {}),
          title: L('自动压缩已中止', 'Auto-compaction aborted'),
        });
      } else {
        this.settleManualFailure(active.turnId, active.cardId, 'failed', title);
      }
    }
    const pendingSettles = Object.values(this.compaction.currentState.pendingSettleById ?? {});
    for (const pending of pendingSettles) {
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'canceled',
        isAuto: pending.isAuto,
        turnId: pending.turnId,
        cardId: pending.cardId,
        ...(pending.compactionId ? { compactionId: pending.compactionId } : {}),
        title: pending.isAuto ? L('自动压缩已中止', 'Auto-compaction aborted') : title,
      });
    }
    if (pendingSettles.length > 0) {
      this.compaction.submit({ kind: 'compaction.control', op: 'reset' });
    }
  }

  onAutoStart(event: AutoCompactionStartInput): void {
    if (this.isDisposed()) return;
    const turnId = this.hooks.turnId();
    const compactionId = `auto-${turnId}-${++this.autoSeq}`;
    const fallbackBefore = positiveTokens(this.hooks.getLastUsageUsed?.());
    this.pendingMarker = undefined;
    const res = this.compaction.submit({
      kind: 'compaction.signal',
      phase: 'started',
      compactionId,
      isAuto: true,
      turnId,
      title: L('自动压缩上下文…', 'Auto-compacting context…'),
      ...(event.reason ? { summaryText: event.reason } : {}),
    });
    if (res.cardId) {
      this.activeAuto = {
        compactionId,
        turnId,
        cardId: res.cardId,
        ...(fallbackBefore !== undefined ? { fallbackBefore } : {}),
      };
    }
  }

  /** 记录 `shake`/`spotlight` 通过 `message_start (idle-compaction-marker)` 播出的前后水位。 */
  onCompactionMarker(marker: OmpCompactionMarker): void {
    // 只在自动压缩在途时接收，避免超时自救类孤立 shake 泄漏到后续无关压缩。
    if (this.isDisposed() || !this.activeAuto) return;
    this.pendingMarker = marker;
  }

  onAutoEnd(event: AutoCompactionEndInput): void {
    if (this.isDisposed()) return;
    const activeAuto = this.activeAuto;
    this.activeAuto = undefined;
    const marker = this.pendingMarker;
    this.pendingMarker = undefined;
    const fallbackBefore = activeAuto
      ? activeAuto.fallbackBefore
      : positiveTokens(this.hooks.getLastUsageUsed?.());

    if (event.aborted) {
      const turnId = activeAuto?.turnId ?? this.hooks.turnId();
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'canceled',
        isAuto: true,
        turnId,
        ...(activeAuto ? { compactionId: activeAuto.compactionId, cardId: activeAuto.cardId } : {}),
        title: L('自动压缩已中止', 'Auto-compaction aborted'),
      });
      void this.hooks.refreshUsage();
      return;
    }

    const markerBefore = positiveTokens(marker?.tokensBefore);
    const isTryingNext =
      !event.hasResult &&
      event.errorMessage !== undefined &&
      TRYING_NEXT_METHOD_RE.test(event.errorMessage);

    if (event.skipped || (isTryingNext && markerBefore === undefined)) {
      if (!activeAuto) return;
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'noop',
        isAuto: true,
        turnId: activeAuto.turnId,
        compactionId: activeAuto.compactionId,
        cardId: activeAuto.cardId,
        ...(event.errorMessage ? { title: event.errorMessage } : {}),
      });
      return;
    }

    if (event.errorMessage && !(isTryingNext && markerBefore !== undefined)) {
      const turnId = activeAuto?.turnId ?? this.hooks.turnId();
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'failed',
        isAuto: true,
        turnId,
        ...(activeAuto ? { compactionId: activeAuto.compactionId, cardId: activeAuto.cardId } : {}),
        title: event.errorMessage,
      });
      void this.hooks.refreshUsage();
      return;
    }

    // 只有 `result` 整体缺席（`shake`/`spotlight` 就地裁剪）才回退到 marker / 压缩前水位缓存；
    // 若 `result` 明确给了 `tokensBefore: 0`（失败回合无 usage），严禁拿旧缓存顶替。
    const before = event.hasResult ? event.tokensBefore : (markerBefore ?? fallbackBefore);
    const markerAfter = !event.hasResult ? marker?.tokensAfter : undefined;
    // 成功：先补读压缩后水位再收卡（`auto_compaction_end.result` 同样只有 tokensBefore）。
    // 收卡用**帧到达时**的 turnId/cardId —— 补读期间回合可能已被下一帧推进。
    const turnId = activeAuto?.turnId ?? this.hooks.turnId();
    const compactionId = activeAuto?.compactionId ?? `auto-${turnId}-${++this.autoSeq}`;
    let cardId = activeAuto?.cardId;
    if (!activeAuto) {
      // 缺 `auto_compaction_start` 时先补发进行态，确保 SessionEventRouter 装填 compactionUsageTracker，
      // 避免随后的 `readAfter()` 在收卡时被误判为无新水位而清零占用环。
      const opened = this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'started',
        compactionId,
        isAuto: true,
        turnId,
        title: L('自动压缩上下文…', 'Auto-compacting context…'),
      });
      cardId = opened.cardId;
    }
    const begun = this.compaction.submit({
      kind: 'compaction.control',
      op: 'begin-settle',
      compactionId,
      isAuto: true,
      turnId,
      ...(before !== undefined ? { tokensBefore: before } : {}),
    });
    const settledCardId = cardId ?? begun.cardId;
    void (async () => {
      const after = (await this.readAfter()) ?? markerAfter;
      if (this.isDisposed()) return;
      const { engine, fallback } = this.hooks.windows();
      const contextMax = engine || fallback || undefined;
      this.compaction.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        compactionId,
        isAuto: true,
        turnId,
        ...(settledCardId ? { cardId: settledCardId } : {}),
        ...(before !== undefined ? { tokensBefore: before } : {}),
        ...(after !== undefined ? { tokensAfter: after } : {}),
        ...(contextMax !== undefined ? { contextMax } : {}),
      });
    })();
  }
}
