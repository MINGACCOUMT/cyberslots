/**
 * useRaceAuditOverrideController — 双端审计卡「人工放行」受阻门控与二段确认共享控制器（R7-P 纯净，零平台依赖）。
 *
 * 职责：
 *  - 修复回环（`repairing`）中执行者仍在活跃写盘或准备期（`overrideBlockedReason` 非空）时，
 *    阻断进入 3s 武装确认，改为就地展开提示与「停止修复」入口；
 *  - 保持常态（未点击前）卡片零额外文案与按钮噪音；
 *  - 当执行者停稳（`overrideBlockedReason` 清空）、切换赛马或进入只读回看态时自动收起提示并恢复常规放行确认；
 *  - 异步放行回包按发起时的 `(raceId, contextGen)` 验签，防迟到失败回包在另一场赛马上重新展开提示。
 */
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { RaceStage } from '@shared/race';
import type { RaceConfirmMode } from '@shared/raceSpec';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import type { RaceOverrideBlockedReason } from '@shared/raceViewModel';
import { useArmedConfirm } from './useArmedConfirm';

export type RaceAuditOverrideConfirmOutcome = 'ok' | 'blocked' | 'error' | void;

export interface UseRaceAuditOverrideControllerOptions {
  raceId: string;
  stage: RaceStage;
  audit?: { passed: boolean };
  delivered?: boolean;
  review?: boolean;
  interrupted?: boolean;
  canOverrideAudit: boolean;
  overrideBlockedReason?: RaceOverrideBlockedReason;
  overrideConfirmMode: RaceConfirmMode;
  busy?: boolean;
  resetKeyExtra?: string | number | boolean | null;
  onConfirm: () => RaceAuditOverrideConfirmOutcome | Promise<RaceAuditOverrideConfirmOutcome>;
}

export interface UseRaceAuditOverrideControllerResult {
  armed: boolean;
  isBlocked: boolean;
  guardOpen: boolean;
  openGuard: (expectedRaceId?: string) => void;
  closeGuard: () => void;
  triggerOverride: () => void;
}

export function useRaceAuditOverrideController(
  options: UseRaceAuditOverrideControllerOptions,
): UseRaceAuditOverrideControllerResult {
  const {
    raceId,
    stage,
    audit,
    delivered = false,
    review = false,
    interrupted = false,
    canOverrideAudit,
    overrideBlockedReason,
    overrideConfirmMode,
    busy = false,
    resetKeyExtra,
    onConfirm,
  } = options;

  const isBlocked = Boolean(overrideBlockedReason);
  const canInteract = !review && canOverrideAudit && Boolean(audit && !audit.passed && !delivered);
  const [guardOpen, setGuardOpen] = useState(false);
  const [contextGen, setContextGen] = useState(0);
  const [prevState, setPrevState] = useState({ raceId, isBlocked, canInteract });

  if (
    prevState.raceId !== raceId ||
    prevState.canInteract !== canInteract ||
    (prevState.isBlocked && !isBlocked)
  ) {
    setPrevState({ raceId, isBlocked, canInteract });
    setContextGen((g) => g + 1);
    if (guardOpen) setGuardOpen(false);
  } else if (prevState.isBlocked !== isBlocked) {
    setPrevState({ raceId, isBlocked, canInteract });
  }

  const onConfirmRef = useRef(onConfirm);
  const latestRaceIdRef = useRef(raceId);
  const contextGenRef = useRef(contextGen);
  useLayoutEffect(() => {
    onConfirmRef.current = onConfirm;
    latestRaceIdRef.current = raceId;
    contextGenRef.current = contextGen;
  }, [onConfirm, raceId, contextGen]);

  const handleArmedConfirm = useCallback(async (): Promise<void> => {
    const startRaceId = latestRaceIdRef.current;
    const startGen = contextGenRef.current;
    const res = await onConfirmRef.current();
    if (
      res === 'blocked' &&
      latestRaceIdRef.current === startRaceId &&
      contextGenRef.current === startGen
    ) {
      setGuardOpen(true);
    }
  }, []);

  const overrideConfirm = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: overrideConfirmMode,
    resetKey: `${raceId}:${stage}:${interrupted ? 1 : 0}:${isBlocked ? 1 : 0}:${Boolean(audit?.passed)}:${resetKeyExtra ?? ''}`,
    disabled: !canInteract || isBlocked,
    busy,
    onConfirm: handleArmedConfirm,
  });

  const openGuard = useCallback((expectedRaceId?: string) => {
    if (expectedRaceId !== undefined && expectedRaceId !== latestRaceIdRef.current) return;
    setGuardOpen(true);
  }, []);

  const closeGuard = useCallback(() => {
    setGuardOpen(false);
  }, []);

  const triggerOverride = useCallback(() => {
    if (busy || !canInteract) return;
    if (isBlocked) {
      setGuardOpen(true);
      return;
    }
    overrideConfirm.trigger();
  }, [busy, canInteract, isBlocked, overrideConfirm]);

  return {
    armed: overrideConfirm.armed,
    isBlocked,
    guardOpen: canInteract && isBlocked && guardOpen,
    openGuard,
    closeGuard,
    triggerOverride,
  };
}
