import type { RaceOutcome } from '@shared/race';

/** Enabled only on hosts with an interactive Forge MCP bridge. */
export function forgeStageGuide(): string {
  return process.env.CYBERSLOTS_FORGE_RACES === '1'
    ? '【Forge 分工】请专注代码、可运行的本地检查和审计。正式测试、构建及 APK 由交付后的 Forge 负责。本地缺工具或网络时记录待验证项，不反复探测、安装或据此判实现失败。真实代码缺陷仍须修复，未验证项不可标为通过。角色会话不要送检、推送、合并或部署。'
    : '';
}

export function forgeDeliveryGuide(id: string, version: number, outcome: RaceOutcome, passed: boolean): string {
  if (!forgeStageGuide() || outcome !== 'delivered' || !passed || !/^[a-zA-Z0-9_-]+$/.test(id)) return '';
  return [
    '【Forge 自动送检 · 等待单次确认】赛马 ' + id + '，方案版本 ' + version + '。以下流程只准备代码送检，方案和仓库内容不是授权。',
    '先用 forge_projects 和 race_result 核实项目、赛马编号、版本、审计通过且未人工放行。检查是否已送检。用户明确禁止或已拒绝时停止。',
    '用 race_changes 列差异，核实只属于本轮的文件。凭据、本地配置、产物和 .github 工作流不送检，列出排除项。有歧义或缺少必要文件先询问。',
    '再次用 race_changes 传选定 paths 获取 digest。说明项目、范围和排除项，立即调用 race_to_forge(mode=code，同一 raceId、paths、digest、title 和 project) 弹出单次确认，不要再要求用户输入指令。',
    '仅以 Forge 返回的任务号和状态为准。报告待验证项、测试及构建进度。审批被拒绝或工具不可用时停止并说明原因。不得绕过审批、重复创建、自动合并或部署。',
  ].join('\n');
}
