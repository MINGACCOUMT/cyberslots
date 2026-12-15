/**
 * RaceStopRoleButton — 移动端单角色/单环节停止按钮（契约 516：3s 原地二段确认自动复位）。
 *
 * 独立成叶文件，避免 `RaceAuditCard` 与 `RaceStageReview` 之间相互循环导入；
 * `RaceStageReview` 继续原名重导出，保持既有调用方导入路径兼容。
 */
import { Square } from 'lucide-react';

import { RACE_CONFIRM_ARMED_TIMEOUT_MS, type RaceConfirmMode } from '@shared/raceSpec';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';

/** 单角色/单环节停止：二段原地确认（3s 武装态自动复位，防止误触一次直接停止执行者等角色）。 */
export function StopRoleButton({
  onConfirm,
  disabled = false,
  busy = false,
  idleLabel,
  resetKey,
  confirmMode = 'two-step-3s',
  shape = 'rounded-lg',
  iconSize = 11,
}: {
  onConfirm: () => void;
  disabled?: boolean;
  busy?: boolean;
  idleLabel?: string;
  resetKey?: string;
  confirmMode?: RaceConfirmMode;
  shape?: 'rounded-lg' | 'rounded-full';
  iconSize?: number;
}): JSX.Element {
  const t = useT();
  const inert = disabled || busy;
  const { armed, trigger } = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode,
    resetKey,
    disabled,
    busy,
    onConfirm,
  });
  const label = busy ? t('stopping') : armed ? t('raceStopRoleArmed') : idleLabel ?? t('raceStopRole');
  const isPill = armed || Boolean(idleLabel);
  return (
    <button
      type="button"
      disabled={inert}
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        trigger();
      }}
      className={`flex h-7 shrink-0 items-center justify-center ${shape} transition active:scale-90 disabled:opacity-40 ${
        armed
          ? `gap-1 ${shape === 'rounded-full' ? 'px-2.5' : 'px-2'} text-[11px] font-medium`
          : isPill
            ? `gap-1 ${shape === 'rounded-full' ? 'px-2.5' : 'px-2'} text-[11px] font-medium text-ink-soft`
            : 'w-7 text-ink-faint active:bg-err/10 active:text-err'
      }`}
      style={
        armed
          ? { background: 'var(--err)', color: '#fff' }
          : isPill
            ? { border: '1px solid var(--line)', background: 'var(--bg-panel)' }
            : undefined
      }
    >
      {busy ? <BrandSpinner size={11} color="var(--accent)" /> : <Square size={armed ? 10 : iconSize} fill="currentColor" />}
      {isPill && <span>{armed ? t('raceStopRoleArmed') : idleLabel}</span>}
    </button>
  );
}
