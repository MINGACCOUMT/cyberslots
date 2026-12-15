/**
 * 赛马修复回环人工放行门控的共享文案（桌面 / 手机同源，契约 206 · 纯数据）。
 */
export const raceOverrideZh = {
  raceOverrideBlockedRunningHint: "执行者正在修复中，直接放行可能保留改到一半的代码；请先停止当前修复",
  raceOverrideBlockedPreparingHint: "执行者正在准备修复回合，暂不可放行；请稍候待修复启动后再停止",
  raceOverrideBlockedTip: "执行者正在修复中，点击查看说明或先停止当前修复后再人工放行",
  raceOverrideStopRepair: "停止修复",
  raceOverrideStopRepairTitle: "停止执行者当前修复回合（不中止整场赛马），停稳后再决定放行或续修",
  raceOverrideBlockedRejectToast: "执行者正在修复中，请先停止修复后再人工放行",
  raceOverrideBlockedWorkspaceHint: "工作区正在执行撤销或文件操作，暂不可人工放行，请稍候再试",
  raceOverrideFailedHint: "人工放行未能生效，请检查当前状态后重试",
} as const;

export type RaceOverrideI18nKey = keyof typeof raceOverrideZh;

export const raceOverrideEn: Record<RaceOverrideI18nKey, string> = {
  raceOverrideBlockedRunningHint: "Builder is actively repairing — overriding now may keep partial edits; stop the current repair turn first",
  raceOverrideBlockedPreparingHint: "Builder is preparing a repair turn — wait a moment for it to start, then stop it before overriding",
  raceOverrideBlockedTip: "Builder is repairing — click for details or stop the current repair turn before overriding",
  raceOverrideStopRepair: "Stop repair",
  raceOverrideStopRepairTitle: "Stop the builder's current repair turn (without aborting the race), then override or retry",
  raceOverrideBlockedRejectToast: "Builder is repairing — stop the repair turn before overriding",
  raceOverrideBlockedWorkspaceHint: "Workspace undo or file operation is in progress — wait for it to finish before overriding",
  raceOverrideFailedHint: "Override did not take effect — check current race state and try again",
};
