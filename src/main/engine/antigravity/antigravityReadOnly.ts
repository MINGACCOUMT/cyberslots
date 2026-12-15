/**
 * Antigravity ACP 只读 sidechat 策略 helper（从 AntigravityAdapter 抽出，控制主文件分支复杂度）。
 * best-effort：禁免审 + --sandbox + ACP mode:'plan' 底层围栏 + 权限秒拒 + systemPrompt 注入。
 */
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type { PermissionMode } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { readOnlySystemInstruction } from '../readOnlyPolicy';
import type { AntigravitySessionParams } from './antigravitySessionInput';
import { buildSessionParams } from './antigravitySessionInput';

export function antigravityInitialPermissionMode(readOnly: boolean, mode: PermissionMode | undefined): PermissionMode {
  return readOnly ? 'default' : (mode ?? 'default');
}

export function antigravityInitialPlanActive(readOnly: boolean, plan: boolean | undefined): boolean {
  return readOnly ? false : plan === true;
}

export function resolveAntigravitySessionPlanActive(readOnly: boolean, resolvedPlanActive: boolean): boolean {
  return readOnly ? false : resolvedPlanActive;
}

export function buildAntigravityLaunchArgs(input: {
  baseArgs: readonly string[];
  extraDirs?: readonly string[];
  readOnly: boolean;
  permissionMode: PermissionMode;
  unattended?: boolean;
}): string[] {
  const args = [...input.baseArgs];
  for (const dir of input.extraDirs ?? []) args.push('--add-dir', dir);
  if (input.readOnly) {
    if (!args.includes('--sandbox')) args.push('--sandbox');
    const skipIdx = args.indexOf('--dangerously-skip-permissions');
    if (skipIdx >= 0) args.splice(skipIdx, 1);
    return args;
  }
  if ((input.permissionMode === 'yolo' || input.unattended === true) && !args.includes('--dangerously-skip-permissions')) {
    args.push('--dangerously-skip-permissions');
  }
  return args;
}

export function buildAntigravitySessionParamsFor(input: {
  cwd: string;
  mcpServers?: Parameters<typeof buildSessionParams>[0]['mcpServers'];
  extraDirs?: string[];
  systemPrompt?: string;
  readOnly: boolean;
  initializeSystemPrompt: boolean;
}): AntigravitySessionParams {
  const systemPrompt = input.readOnly
    ? [readOnlySystemInstruction(), input.systemPrompt?.trim()].filter(Boolean).join('\n\n')
    : input.systemPrompt;
  return buildSessionParams(
    {
      cwd: input.cwd,
      mcpServers: input.readOnly ? [] : input.mcpServers,
      ...(input.extraDirs === undefined ? {} : { extraDirs: input.extraDirs }),
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
    },
    input.initializeSystemPrompt,
  );
}

export function announceAntigravityModes(input: {
  readOnly: boolean;
  permissionMode: PermissionMode;
  planActive: boolean;
  hasModeOption: boolean;
  apply: (mode: PermissionMode, hasModeOption: boolean, planMode: boolean) => void;
}): void {
  if (input.readOnly) {
    input.apply('default', input.hasModeOption, false);
    return;
  }
  input.apply(input.permissionMode, input.hasModeOption, input.planActive);
}

export interface AntigravityModeOptionObservedHost {
  sessionId?: string;
  readOnly: boolean;
  modeApplied: boolean;
  setDriftSeen: (v: boolean) => void;
  emitDriftModes: () => void;
}

export function observeAntigravityModeOption(host: AntigravityModeOptionObservedHost, mode: string | undefined): void {
  if (!host.readOnly || !host.modeApplied || mode === undefined || mode === 'plan') return;
  host.setDriftSeen(true);
  log.warn('session', 'antigravity read-only mode drift detected', {
    sessionId: host.sessionId ?? 'antigravity',
    engine: 'antigravity',
    phase: 'runtime',
    reason: 'acp-mode-drift',
  });
  host.emitDriftModes();
}

export function assertAntigravityModeMutable(readOnly: boolean, op: string): void {
  if (readOnly) throw new Error(L(`只读分支不可切换${op}`, `Read-only branch cannot change ${op}`));
}

export function shouldFailMissingAntigravityMode(required: boolean, readOnly: boolean): boolean {
  return required || readOnly;
}

export function assertAntigravityReadOnlyPlanAvailable(readOnly: boolean, available: readonly string[]): void {
  if (readOnly && available.length > 0 && !available.includes('plan')) {
    throw new Error(
      L(
        '当前 Antigravity 会话不支持只读所需的 plan 底层围栏',
        'This Antigravity session does not offer the plan mode fence required for read-only',
      ),
    );
  }
}

export function antigravityModeValue(input: {
  readOnly: boolean;
  planActive: boolean;
  permissionMode: PermissionMode;
  available: readonly string[];
}): string {
  const autoValue = input.available.includes('auto') ? 'auto' : 'accept-edits';
  if (input.readOnly) return 'plan';
  if (input.planActive) return 'plan';
  return input.permissionMode === 'default' ? 'default' : autoValue;
}

export async function reapplyAntigravityReadOnlyModeAfterResume(input: {
  readOnly: boolean;
  applyMode: () => Promise<void>;
  onFailure: () => void;
}): Promise<void> {
  if (!input.readOnly) return;
  await input.applyMode().catch(() => input.onFailure());
}

export interface AntigravityReadOnlyAttestationInput {
  readOnly: boolean;
  live: boolean;
  activeArgs: readonly string[];
  modeValue: string | undefined;
  modeApplied: boolean;
  driftSeen: boolean;
  hasModeOption: boolean;
}

export function antigravityReadOnlyAttestation(
  input: AntigravityReadOnlyAttestationInput,
): { enforcement: 'approval-veto'; active: boolean; toolMode?: 'read-only-tools'; detail?: string } {
  if (!input.readOnly) return { enforcement: 'approval-veto', active: false, detail: 'not-read-only' };
  if (!input.live) return { enforcement: 'approval-veto', active: false, detail: 'not-live' };
  const hasSandbox = input.activeArgs.includes('--sandbox');
  const noSkip = !input.activeArgs.includes('--dangerously-skip-permissions');
  const modeOk = input.modeValue === 'plan';
  const active = hasSandbox && noSkip && modeOk && input.modeApplied && !input.driftSeen && input.hasModeOption;
  return {
    enforcement: 'approval-veto',
    active,
    toolMode: 'read-only-tools',
    ...(active
      ? {}
      : {
          detail: !noSkip
            ? 'skip-permissions'
            : !hasSandbox
              ? 'missing-sandbox'
              : !input.hasModeOption
                ? 'mode-config-missing'
                : !modeOk
                  ? 'mode-not-plan'
                  : input.driftSeen
                    ? 'mode-drift'
                    : 'mode-not-applied',
        }),
  };
}

export type AntigravityModeFrame = { kind: 'modes.update'; current: PermissionMode; available: PermissionMode[]; planMode: boolean };
export type AntigravitySessionConfigOption = SessionConfigOption;
