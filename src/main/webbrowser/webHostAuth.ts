/**
 * webHostAuth — 弹出窗 / 主窗 Web IPC 的发送方归属校验。
 *
 * 防止任意 renderer 窗口伪造 `sessionId` 对其他会话发起动作转发、布局让位、
 * 权限或密码答复（独立小模块，避免主服务文件触及分支预算上限）。
 */

import type { BrowserWindow, WebContents } from 'electron';
import { IPC } from '../../shared/ipc';
import type { WebPasswordSaveAsk } from '../../shared/webBrowser';
import { log } from '../log/logger';
import type { WebGroup } from './webBrowserTypes';

export type HostSenderRole = 'main' | 'popup';

export interface HostAuthContext {
  getMainWin(): { isDestroyed(): boolean; webContents: WebContents } | null | undefined;
  getGroup(sessionId: string): WebGroup | undefined;
  listGroups?: () => Iterable<WebGroup>;
}

export function resolveHostSenderRole(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  sessionId: string,
): HostSenderRole | null {
  if (!sender || !sessionId) return null;
  const g = ctx.getGroup(sessionId);
  if (g?.popped && g.popup && !g.popup.isDestroyed() && sender.id === g.popup.webContents.id) {
    return 'popup';
  }
  const mainWin = ctx.getMainWin();
  if (mainWin && !mainWin.isDestroyed() && sender.id === mainWin.webContents.id) {
    return 'main';
  }
  return null;
}

export function assertPopupOf(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  sessionId: string,
  channel: string,
): boolean {
  const g = ctx.getGroup(sessionId);
  const ok = Boolean(
    g?.popped && g.popup && !g.popup.isDestroyed() && sender && sender.id === g.popup.webContents.id,
  );
  if (!ok) {
    log.warn('web.auth', 'rejected non-popup host ipc', { channel, sessionId });
  }
  return ok;
}

export function assertHostOf(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  sessionId: string,
  channel: string,
): HostSenderRole | null {
  const role = resolveHostSenderRole(ctx, sender, sessionId);
  if (!role) {
    log.warn('web.auth', 'rejected unknown host ipc sender', { channel, sessionId });
  }
  return role;
}

export function assertMainWindow(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  channel: string,
): boolean {
  const mainWin = ctx.getMainWin();
  const ok = Boolean(mainWin && !mainWin.isDestroyed() && sender && sender.id === mainWin.webContents.id);
  if (!ok) {
    log.warn('web.auth', 'rejected non-main host ipc', { channel });
  }
  return ok;
}

/** 校验发送方为主窗或任意存活弹出窗（书签、下载目录等全局操作使用）。 */
export function assertAnyHost(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  channel: string,
): boolean {
  if (!sender) {
    log.warn('web.auth', 'rejected missing host ipc sender', { channel });
    return false;
  }
  const mainWin = ctx.getMainWin();
  if (mainWin && !mainWin.isDestroyed() && sender.id === mainWin.webContents.id) {
    return true;
  }
  if (ctx.listGroups) {
    for (const g of ctx.listGroups()) {
      if (g.popped && g.popup && !g.popup.isDestroyed() && sender.id === g.popup.webContents.id) {
        return true;
      }
    }
  }
  log.warn('web.auth', 'rejected unknown global host ipc sender', { channel });
  return false;
}

export function requireHost(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  sessionId: string | undefined,
  channel: string,
): boolean {
  return Boolean(sessionId && assertHostOf(ctx, sender, sessionId, channel) !== null);
}

export function requirePopup(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  sessionId: string | undefined,
  channel: string,
): boolean {
  return Boolean(sessionId && assertPopupOf(ctx, sender, sessionId, channel));
}

export function assertPasswordAnswerSender(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  pendingSessionId: string | undefined,
  channel: string,
): boolean {
  if (pendingSessionId) return assertHostOf(ctx, sender, pendingSessionId, channel) !== null;
  return assertAnyHost(ctx, sender, channel);
}

export function assertPermissionAnswerSender(
  ctx: HostAuthContext,
  sender: WebContents | undefined,
  pendingSessionId: string | undefined,
  channel: string,
): boolean {
  if (!pendingSessionId) {
    log.warn('web.auth', 'rejected permission answer without pending session', { channel });
    return false;
  }
  return assertHostOf(ctx, sender, pendingSessionId, channel) !== null;
}

/**
 * 单宿主投递「保存密码？」请求并在切换/了结时双端清除，避免主窗与弹出窗双弹或卡死。
 */
export function routePasswordAsk(
  ctx: HostAuthContext,
  sendMain: (ask: WebPasswordSaveAsk | null) => void,
  sendPopup: (popup: BrowserWindow, ask: WebPasswordSaveAsk | null) => void,
  ask: WebPasswordSaveAsk | null,
  sessionId?: string,
): void {
  const g = sessionId ? ctx.getGroup(sessionId) : undefined;
  const popupAlive = !!(g?.popup && !g.popup.isDestroyed() && !g.popup.webContents.isDestroyed());
  if (!ask) {
    sendMain(null);
    if (popupAlive) sendPopup(g!.popup! as unknown as BrowserWindow, null);
    return;
  }
  if (g?.popped && popupAlive) {
    sendMain(null);
    sendPopup(g.popup! as unknown as BrowserWindow, ask);
    return;
  }
  if (popupAlive) sendPopup(g!.popup! as unknown as BrowserWindow, null);
  sendMain(ask);
}

/**
 * 若当前会话已弹出到独立窗口，仅向激活的 popup 定向投递指定高频会话通道（单一消费者）；
 * 否则回落到主窗。其余通道原样走主窗通道。
 */
export function routeChannelToHost(
  ctx: HostAuthContext,
  sendMain: (channel: string, payload: unknown) => void,
  sendPopup: (popup: BrowserWindow, channel: string, payload: unknown) => void,
  popupChannels: ReadonlySet<string>,
  channel: string,
  payload: unknown,
): void {
  if (popupChannels.has(channel) && payload && typeof payload === 'object') {
    const sid = (payload as { sessionId?: unknown }).sessionId;
    if (typeof sid === 'string' && sid) {
      const g = ctx.getGroup(sid);
      if (g?.popped && g.popup && !g.popup.isDestroyed() && !g.popup.webContents.isDestroyed()) {
        sendPopup(g.popup as unknown as BrowserWindow, channel, payload);
        return;
      }
    }
  }
  sendMain(channel, payload);
}

const DEBUG_POPUP_CHANNELS = new Set<string>([IPC.webDebugEvent]);
const RECORD_POPUP_CHANNELS = new Set<string>([IPC.webRecordingEvent]);

export function routeDebugChannel(
  ctx: HostAuthContext,
  sendMain: (channel: string, payload: unknown) => void,
  sendPopup: (popup: BrowserWindow, channel: string, payload: unknown) => void,
  channel: string,
  payload: unknown,
): void {
  routeChannelToHost(ctx, sendMain, sendPopup, DEBUG_POPUP_CHANNELS, channel, payload);
}

export function routeRecordingChannel(
  ctx: HostAuthContext,
  sendMain: (channel: string, payload: unknown) => void,
  sendPopup: (popup: BrowserWindow, channel: string, payload: unknown) => void,
  channel: string,
  payload: unknown,
): void {
  routeChannelToHost(ctx, sendMain, sendPopup, RECORD_POPUP_CHANNELS, channel, payload);
}
