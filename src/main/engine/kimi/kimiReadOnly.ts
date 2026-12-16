/**
 * Kimi KAP 只读 sidechat 专用策略 helper（从 KimiKapAdapter 抽出，降低主适配器分支复杂度）。
 * best-effort 审批拦截：profile 锁定 manual + plan_mode:false，审批请求秒拒。
 */
import type { PermissionMode } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import { isKapApiError, mapKapPerm, mapModeToKap } from './kapCommon';
import { decideReadOnlyPermissionRequest } from '../readOnlyPolicy';

export function kimiInitialMode(readOnly: boolean, mode: PermissionMode | undefined): PermissionMode {
  return readOnly ? 'default' : (mode ?? 'default');
}

export function mergeKimiLockedRevision(prev: number | undefined, rev: number | undefined): number | undefined {
  if (rev === undefined || !Number.isFinite(rev)) return prev;
  return prev === undefined ? rev : Math.max(prev, rev);
}

export function reportedModesFromKapFeed(feed: {
  permission_mode?: unknown;
  plan_mode?: unknown;
  profile_revision?: unknown;
} | undefined): { perm?: PermissionMode; plan?: boolean; profileRevision?: number } {
  if (!feed) return {};
  const rev = feed.profile_revision;
  return {
    perm: feed.permission_mode != null ? mapKapPerm(String(feed.permission_mode)) : undefined,
    plan: typeof feed.plan_mode === 'boolean' ? feed.plan_mode : undefined,
    ...(typeof rev === 'number' && Number.isFinite(rev) ? { profileRevision: rev } : {}),
  };
}

export function scheduleKimiRelock(input: {
  active: boolean;
  pending: Promise<boolean> | undefined;
  relock: () => Promise<boolean>;
  clearIfSame: (p: Promise<boolean>) => void;
}): Promise<boolean> | undefined {
  if (!input.active || input.pending) return input.pending;
  const p = input.relock().finally(() => input.clearIfSame(p));
  return p;
}

export function kimiInitialPlan(readOnly: boolean, plan: boolean | undefined): boolean {
  return readOnly ? false : plan === true;
}

export function kimiOpenAgentConfig(input: {
  readOnly: boolean;
  modelId?: string;
  mode: PermissionMode;
  plan: boolean;
}): Record<string, unknown> {
  const cfg: Record<string, unknown> = {};
  if (input.modelId) cfg.model = input.modelId;
  if (input.readOnly) {
    cfg.permission_mode = 'manual';
    cfg.plan_mode = false;
  } else {
    if (input.mode !== 'default') cfg.permission_mode = mapModeToKap(input.mode);
    if (input.plan) cfg.plan_mode = true;
  }
  return cfg;
}

export function assertKimiReadOnlyModeMutable(readOnly: boolean, op: string): void {
  if (readOnly) {
    throw new Error(L(`只读分支不可切换${op}`, `Read-only branch cannot change ${op}`));
  }
}

function readProfileReceipt(value: unknown): { permissionMode?: string; planMode?: boolean; profileRevision?: number } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  const agent =
    rec.agent && typeof rec.agent === 'object' && !Array.isArray(rec.agent)
      ? (rec.agent as Record<string, unknown>)
      : rec.agent_config && typeof rec.agent_config === 'object' && !Array.isArray(rec.agent_config)
        ? (rec.agent_config as Record<string, unknown>)
        : undefined;
  if (!agent) return undefined;
  const profileRevision =
    typeof agent.profile_revision === 'number' && Number.isFinite(agent.profile_revision)
      ? agent.profile_revision
      : undefined;
  return {
    ...(typeof agent.permission_mode === 'string' ? { permissionMode: agent.permission_mode } : {}),
    ...(typeof agent.plan_mode === 'boolean' ? { planMode: agent.plan_mode } : {}),
    ...(profileRevision !== undefined ? { profileRevision } : {}),
  };
}

export async function enforceKimiReadOnlyProfile(
  api: (method: string, path: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  sessionId: string,
): Promise<{ profileRevision?: number }> {
  if (!sessionId) throw new Error(L('Kimi 只读会话尚未建立', 'Kimi read-only session is not established'));
  let response: Record<string, unknown>;
  try {
    response = await api('POST', `/sessions/${sessionId}/profile`, {
      agent_config: { permission_mode: 'manual', plan_mode: false },
    });
  } catch (err) {
    const summary = isKapApiError(err) ? `code ${err.code}` : 'request-failed';
    log.warn('engine.kimi', 'read-only profile lock failed', { sessionId, reason: summary });
    compatAudit.record('kimi', 'rejected-method', 'kap read-only profile lock', summary);
    throw new Error(L(`Kimi 只读 profile 锁定失败（${summary}）`, `Failed to lock Kimi read-only profile (${summary})`));
  }
  const receipt = readProfileReceipt(response);
  if (!receipt) {
    log.warn('engine.kimi', 'read-only profile lock failed', { sessionId, reason: 'receipt-missing' });
    compatAudit.record('kimi', 'rejected-method', 'kap read-only profile lock', 'receipt-missing');
    throw new Error(L('Kimi 只读 profile 锁定失败（回执缺失）', 'Failed to lock Kimi read-only profile (receipt missing)'));
  }
  if (receipt.permissionMode !== 'manual' || receipt.planMode !== false) {
    log.warn('engine.kimi', 'read-only profile lock failed', { sessionId, reason: 'receipt-mismatch' });
    compatAudit.record('kimi', 'rejected-method', 'kap read-only profile lock', 'receipt-mismatch');
    throw new Error(L('Kimi 只读 profile 锁定失败（回执不符）', 'Failed to lock Kimi read-only profile (receipt mismatch)'));
  }
  return {
    ...(receipt.profileRevision !== undefined ? { profileRevision: receipt.profileRevision } : {}),
  };
}

export function reassertKimiReadOnlyProfile(
  api: (method: string, path: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>,
  sessionId: string,
): void {
  if (!sessionId) return;
  void api('POST', `/sessions/${sessionId}/profile`, {
    agent_config: { permission_mode: 'manual', plan_mode: false },
  }).catch((err) => {
    const summary = isKapApiError(err) ? `code ${err.code}` : 'request-failed';
    log.warn('engine.kimi', 're-assert read-only profile failed', { sessionId, reason: summary });
    compatAudit.record('kimi', 'rejected-method', 'kap read-only profile re-assert', summary);
  });
}

export interface KimiReadOnlySyncHost {
  sessionId?: string;
  readOnlyProfileApplied: boolean;
  lockedProfileRevision?: number;
  setDriftSeen(value: boolean): void;
  emitDriftModes(current: PermissionMode, planMode: boolean): void;
  reassert(): void;
}

export function handleKimiReadOnlyModeEcho(
  host: KimiReadOnlySyncHost,
  reported: { perm?: PermissionMode; plan?: boolean; profileRevision?: number },
): boolean {
  const drift = (reported.perm !== undefined && reported.perm !== 'default') || reported.plan === true;
  if (!drift) return false;
  if (
    reported.profileRevision !== undefined &&
    host.lockedProfileRevision !== undefined &&
    reported.profileRevision < host.lockedProfileRevision
  ) {
    return false;
  }
  if (host.readOnlyProfileApplied) {
    host.setDriftSeen(true);
    log.warn('session', 'kimi read-only mode drift detected', {
      sessionId: host.sessionId ?? 'kimi',
      engine: 'kimi',
      phase: 'runtime',
      reason: reported.plan === true ? 'plan-drift' : 'permission-drift',
    });
    host.emitDriftModes(reported.perm ?? 'default', reported.plan === true);
  }
  host.reassert();
  return true;
}

export function kimiReadOnlyAttestation(input: {
  readOnly: boolean;
  disposed: boolean;
  sessionId: string;
  profileApplied: boolean;
  driftSeen: boolean;
}): { enforcement: 'approval-veto'; active: boolean; toolMode?: 'read-only-tools'; detail?: string } {
  if (!input.readOnly) return { enforcement: 'approval-veto', active: false, detail: 'not-read-only' };
  if (input.disposed || !input.sessionId) return { enforcement: 'approval-veto', active: false, detail: 'not-live' };
  if (!input.profileApplied || input.driftSeen) {
    return { enforcement: 'approval-veto', active: false, detail: input.driftSeen ? 'profile-drift' : 'profile-not-applied' };
  }
  return { enforcement: 'approval-veto', active: true, toolMode: 'read-only-tools' };
}

export async function applyKimiStartupModes(input: {
  readOnly: boolean;
  desiredMode: PermissionMode | undefined;
  plan: boolean;
  enforceReadOnly: () => Promise<void>;
  setMode: (mode: PermissionMode) => Promise<void>;
  setPlanMode: (active: boolean) => Promise<void>;
  notice: (text: string) => void;
  audit: (summary: string, detail: string) => void;
  sessionId: string;
}): Promise<void> {
  if (input.readOnly) {
    await input.enforceReadOnly();
    return;
  }
  if (input.desiredMode && input.desiredMode !== 'default') {
    await input.setMode(input.desiredMode).catch((err) => {
      const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : err instanceof Error ? err.message : String(err);
      log.warn('engine.kimi', 'startup setMode failed — session stays engine-side manual', { sessionId: input.sessionId, mode: input.desiredMode, detail });
      input.audit('kap startup setMode', detail);
      input.notice(L(`启动时应用权限模式失败：${detail}`, `Failed to apply permission mode at startup: ${detail}`));
    });
  }
  if (input.plan) {
    await input.setPlanMode(true).catch((err) => {
      const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : err instanceof Error ? err.message : String(err);
      log.warn('engine.kimi', 'startup setPlanMode failed — session stays engine-side non-plan', { sessionId: input.sessionId, detail });
      input.audit('kap startup setPlanMode', detail);
      input.notice(L(`启动时应用计划模式失败：${detail}`, `Failed to apply plan mode at startup: ${detail}`));
    });
  }
}

export function kimiReadOnlyApprovalDecision(input: {
  readOnly: boolean;
  toolName: string;
  displayKind?: string;
}): 'not-read-only' | 'allow' | 'reject' {
  if (!input.readOnly) return 'not-read-only';
  if (input.displayKind === 'plan_review' || input.displayKind === 'goal_start') return 'reject';
  return decideReadOnlyPermissionRequest({ toolName: input.toolName }).allow ? 'allow' : 'reject';
}

export async function relockKimiReadOnlyProfile(input: {
  sessionId: string;
  generation: number;
  disposed: boolean;
  armed: boolean;
  api: (method: string, path: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onVerified: (generation: number, profileRevision?: number) => void;
  onFailed: () => void;
  onArmedFailure: () => void;
}): Promise<boolean> {
  if (!input.sessionId || input.disposed) return false;
  try {
    const receipt = await enforceKimiReadOnlyProfile(input.api, input.sessionId);
    input.onVerified(input.generation, receipt.profileRevision);
    return true;
  } catch {
    input.onFailed();
    if (input.armed) {
      log.warn('session', 'kimi read-only profile relock failed', {
        sessionId: input.sessionId || 'kimi',
        engine: 'kimi',
        phase: 'runtime',
        reason: 'profile-relock-failed',
      });
      input.onArmedFailure();
    }
    return false;
  }
}

export function failKimiReadOnlySettlement(input: {
  alreadyFailed: boolean;
  sessionId: string;
  onFail: () => void;
  cancel: () => void;
}): void {
  if (input.alreadyFailed) return;
  input.onFail();
  log.warn('session', 'kimi read-only interaction settlement failed', {
    sessionId: input.sessionId || 'kimi',
    engine: 'kimi',
    phase: 'approval',
    reason: 'respond-failed',
  });
  input.cancel();
}

export function settleKimiReadOnlyApproval(input: {
  requestId: string;
  allow: boolean;
  pendingApprovals: Set<string>;
  autoSettling: Set<string>;
  planOptionLabels: Map<string, Map<string, string>>;
  respondStrict: (requestId: string, payload: { optionId: string }) => Promise<void>;
  releasePending: (requestId: string) => void;
  onFailure: () => void;
}): void {
  if (input.pendingApprovals.has(input.requestId) || input.autoSettling.has(input.requestId)) return;
  input.pendingApprovals.add(input.requestId);
  input.autoSettling.add(input.requestId);
  input.planOptionLabels.delete(input.requestId);
  void input
    .respondStrict(input.requestId, { optionId: input.allow ? 'approve' : 'reject' })
    .then(() => {
      input.autoSettling.delete(input.requestId);
    })
    .catch(() => {
      input.autoSettling.delete(input.requestId);
      input.pendingApprovals.delete(input.requestId);
      input.releasePending(input.requestId);
      input.onFailure();
    });
}

export async function attestKimiReadOnly(input: {
  readOnly: boolean;
  disposed: boolean;
  sessionId: string;
  settlementFailed: boolean;
  driftSeen: boolean;
  isVerified: () => boolean;
  relockPending?: Promise<boolean> | undefined;
  relock: () => Promise<boolean>;
  onActive: () => void;
}): Promise<{ enforcement: 'approval-veto'; active: boolean; toolMode?: 'read-only-tools'; detail?: string }> {
  if (!input.readOnly) return { enforcement: 'approval-veto', active: false, detail: 'not-read-only' };
  if (input.disposed || !input.sessionId) return { enforcement: 'approval-veto', active: false, detail: 'not-live' };
  if (input.settlementFailed) return { enforcement: 'approval-veto', active: false, detail: 'interaction-settlement-failed' };
  if (input.relockPending) await input.relockPending.catch(() => false);
  if (!input.isVerified()) {
    const ok = await input.relock();
    if (!ok) return { enforcement: 'approval-veto', active: false, detail: 'profile-not-verified' };
  }
  const att = kimiReadOnlyAttestation({
    readOnly: true,
    disposed: input.disposed,
    sessionId: input.sessionId,
    profileApplied: true,
    driftSeen: input.driftSeen,
  });
  if (att.active) input.onActive();
  return att;
}
