/**
 * 双端共享「运行期设置切换生效说明」文案基座（纯数据，遵守 check-reuse R2 / 契约 206）。
 *
 * 注意：`effort` 生效文案精确限定在「当前回合（含引导）仍用旧档，下一条普通消息与自动重试
 * 起用新档」，不越界承诺尚未全引擎透传 `effort` 的 Goal / compact / 原生 `/skill` 路径。
 */
export const settingEffectsZh = {
  cliProfileNeedsAuth: "需要重新登录",
  cliProfileTitle: "登录账号",
  cliProfileDefault: "默认配置",
  cliProfileSlot: "账号",
  cliProfileCurrent: "当前配置",
  cliProfileNext: "下次启动",
  cliProfilegrant: "检测到登录凭据",
  cliProfilekey: "检测到 API 密钥",
  cliProfileunknown: "未检测到本地凭据，可能由系统密钥链管理",
  cliProfileconfigured: "检测到认证配置",
  cliProfileerror: "无法读取凭据",
  cliProfileAdd: "添加账号",
  cliProfileRemove: "移除",
  cliProfileConfirm: "确认移除记录",
  cliProfileSwitch: "切换",
  cliProfileRefresh: "刷新",
  cliProfileCheck: "验证连接与余额",
  cliProfileBonus: "赠送余额",
  cliProfileok: "余额查询成功",
  cliProfileexpired: "登录已过期",
  cliProfiledenied: "余额查询被拒绝 (HTTP 403)",
  cliProfilefailed: "连接验证失败",
  cliProfileNoBalance: "余额暂不可用",
  cliProfileHelp: "在主机终端运行对应命令并完成登录，再刷新。切换配置需重启主机端应用，独立配置的历史和插件可能不同，主机环境变量中的密钥仍可能生效。移除仅隐藏记录，凭据仍保留在主机。",
  cliProfilePending: "重启 CyberSlots 主机端后切换",
  cliProfileFailure: "操作失败，请检查主机版本和配置目录权限后刷新。",
  cliProfileCommand: "登录命令",
  cliProfileBusy: "处理中…",
  settingEffectSubagents: '已生效：引擎已按新配置重启，下一条消息即用新的子代理模型。',
  settingEffectEffortNextTurn: '已保存：当前回合（含引导）仍用旧档，下一条普通消息与自动重试起用新档。',
  settingEffectModelNextTurn: '下次提问生效：本引擎无会话级热切换，下一条消息起换模型。',
  settingEffectModelHot: '已热切到引擎会话：下一次模型调用即用新模型（当前回合不中断）。',
  settingEffectPermLive: '已立即生效：后续审批按新权限模式处理，挂起的授权卡自动放行。',
  settingEffectPermLivePending: '已立即生效：后续审批按新权限模式处理；已弹出的授权卡仍需手动确认。',
  settingEffectPermOmpYolo: '本回合后续审批已即时放行；回合结束后引擎按 YOLO 重启固化。',
  settingEffectPermTurnEnd: '本回合仍按旧档执行；引擎在本回合结束后重启，新权限模式届时生效。',
  settingEffectPermNextTurn: '本回合不变：下一条消息起生效。',
  settingEffectPermNone: '该引擎没有可切换的权限模式。',
} as const;

export type SettingEffectsI18nKey = keyof typeof settingEffectsZh;

export const settingEffectsEn: Record<SettingEffectsI18nKey, string> = {
  cliProfileNeedsAuth: "Sign in again",
  cliProfileTitle: "Login accounts",
  cliProfileDefault: "Default profile",
  cliProfileSlot: "Account",
  cliProfileCurrent: "Current profile",
  cliProfileNext: "Next startup",
  cliProfilegrant: "Login credential found",
  cliProfilekey: "API key detected",
  cliProfileunknown: "No local credentials found. Check the system keychain.",
  cliProfileconfigured: "Authentication configured",
  cliProfileerror: "Cannot read credentials",
  cliProfileAdd: "Add account",
  cliProfileRemove: "Remove",
  cliProfileConfirm: "Confirm removal",
  cliProfileSwitch: "Switch",
  cliProfileRefresh: "Refresh",
  cliProfileCheck: "Check connection and balance",
  cliProfileBonus: "Bonus balance",
  cliProfileok: "Balance retrieved",
  cliProfileexpired: "Login expired",
  cliProfiledenied: "Balance request denied (HTTP 403).",
  cliProfilefailed: "Connection check failed",
  cliProfileNoBalance: "Balance unavailable",
  cliProfileHelp: "Run the command on the host, sign in and refresh. Restart the host app to switch profiles. History and plugins can differ. Host environment keys may still apply. Removing a profile leaves credentials on the host.",
  cliProfilePending: "Restart the CyberSlots host to apply the switch",
  cliProfileFailure: "Action failed. Check the host version and profile permissions, then refresh.",
  cliProfileCommand: "Login command",
  cliProfileBusy: "Working…",
  settingEffectSubagents: 'Applied - the engine restarted with the new config; the next message uses the new subagent models.',
  settingEffectEffortNextTurn:
    'Saved: this turn (including steering) keeps the previous level; applies from your next regular message or auto-retry.',
  settingEffectModelNextTurn: 'Takes effect on your next message - this engine has no live session-level model switch.',
  settingEffectModelHot: 'Hot-switched on the engine session - the next model call uses the new model (current turn keeps running).',
  settingEffectPermLive:
    'Active immediately: later approvals follow the new permission mode, and pending approval cards are auto-approved.',
  settingEffectPermLivePending:
    'Active immediately: later approvals follow the new permission mode; already-open approval cards still need manual confirmation.',
  settingEffectPermOmpYolo:
    'Remaining approvals in this turn are auto-approved immediately; the engine restarts in YOLO at the end of this turn.',
  settingEffectPermTurnEnd:
    'This turn keeps the previous mode; the engine restarts after this turn for the new mode to take effect.',
  settingEffectPermNextTurn: 'This turn is unchanged: applies from your next message.',
  settingEffectPermNone: 'This engine has no switchable permission modes.',
};
