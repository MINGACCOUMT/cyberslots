// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc';
import {
  assertHostOf,
  assertPasswordAnswerSender,
  assertPermissionAnswerSender,
  assertPopupOf,
  resolveHostSenderRole,
  routePasswordAsk,
  routeRecordingChannel,
  type HostAuthContext,
} from './webHostAuth';
import type { WebGroup } from './webBrowserTypes';

function fakeWc(id: number): Electron.WebContents {
  return { id, isDestroyed: () => false } as unknown as Electron.WebContents;
}

function makeCtx(opts: {
  mainId?: number;
  mainDestroyed?: boolean;
  groups?: Record<string, { popped: boolean; popupId?: number; popupDestroyed?: boolean }>;
}): HostAuthContext {
  const mainWin = opts.mainId !== undefined
    ? { isDestroyed: () => opts.mainDestroyed === true, webContents: fakeWc(opts.mainId) }
    : null;
  const groups = opts.groups ?? {};
  return {
    getMainWin: () => mainWin,
    getGroup: (sessionId) => {
      const g = groups[sessionId];
      if (!g) return undefined;
      return {
        sessionId,
        popped: g.popped,
        popup: g.popupId !== undefined
          ? { isDestroyed: () => g.popupDestroyed === true, webContents: fakeWc(g.popupId) }
          : null,
      } as unknown as WebGroup;
    },
    listGroups: () =>
      Object.entries(groups).map(([sessionId, g]) => ({
        sessionId,
        popped: g.popped,
        popup: g.popupId !== undefined
          ? { isDestroyed: () => g.popupDestroyed === true, webContents: fakeWc(g.popupId) }
          : null,
      }) as unknown as WebGroup),
  };
}

describe('webHostAuth', () => {
  it('recognizes main window and live popped window for matching sessionId', () => {
    const ctx = makeCtx({
      mainId: 1,
      groups: {
        s1: { popped: true, popupId: 10 },
        s2: { popped: false, popupId: 20 },
      },
    });
    expect(resolveHostSenderRole(ctx, fakeWc(1), 's1')).toBe('main');
    expect(resolveHostSenderRole(ctx, fakeWc(10), 's1')).toBe('popup');
    expect(assertPopupOf(ctx, fakeWc(10), 's1', 'test')).toBe(true);
    expect(assertPopupOf(ctx, fakeWc(1), 's1', 'test')).toBe(false);
    expect(assertPopupOf(ctx, fakeWc(10), 's2', 'test')).toBe(false);
    expect(assertHostOf(ctx, fakeWc(20), 's2', 'test')).toBeNull();
  });

  it('rejects destroyed windows and missing senders', () => {
    const ctx = makeCtx({
      mainId: 1,
      mainDestroyed: true,
      groups: { s1: { popped: true, popupId: 10, popupDestroyed: true } },
    });
    expect(assertHostOf(ctx, fakeWc(1), 's1', 'test')).toBeNull();
    expect(assertPopupOf(ctx, fakeWc(10), 's1', 'test')).toBe(false);
    expect(assertPopupOf(ctx, undefined, 's1', 'test')).toBe(false);
  });

  it('routePasswordAsk routes single-host ask and clears alternate windows', () => {
    const ctx = makeCtx({
      mainId: 1,
      groups: { s1: { popped: true, popupId: 10 }, s2: { popped: false, popupId: 20 } },
    });
    const sendMain = vi.fn();
    const sendPopup = vi.fn();
    const ask1 = { requestId: 'r1', origin: 'https://a.test', username: 'u', sessionId: 's1' };

    // popped s1 -> main gets null, popup gets ask
    routePasswordAsk(ctx, sendMain, sendPopup, ask1, 's1');
    expect(sendMain).toHaveBeenLastCalledWith(null);
    expect(sendPopup).toHaveBeenLastCalledWith(expect.anything(), ask1);

    // docked s2 -> popup gets null (if alive), main gets ask
    const ask2 = { requestId: 'r2', origin: 'https://b.test', username: 'u2', sessionId: 's2' };
    routePasswordAsk(ctx, sendMain, sendPopup, ask2, 's2');
    expect(sendPopup).toHaveBeenLastCalledWith(expect.anything(), null);
    expect(sendMain).toHaveBeenLastCalledWith(ask2);

    // clear s1 -> clears both
    routePasswordAsk(ctx, sendMain, sendPopup, null, 's1');
    expect(sendMain).toHaveBeenLastCalledWith(null);
    expect(sendPopup).toHaveBeenLastCalledWith(expect.anything(), null);
  });

  it('assertPasswordAnswerSender restricts answers to session host or main', () => {
    const ctx = makeCtx({
      mainId: 1,
      groups: { s1: { popped: true, popupId: 10 }, s2: { popped: true, popupId: 20 } },
    });
    expect(assertPasswordAnswerSender(ctx, fakeWc(10), 's1', 'ch')).toBe(true);
    expect(assertPasswordAnswerSender(ctx, fakeWc(1), 's1', 'ch')).toBe(true);
    expect(assertPasswordAnswerSender(ctx, fakeWc(20), 's1', 'ch')).toBe(false);
    // 挂起已过期/已被顶替时（pendingSessionId=undefined），放行存活宿主 popup 与主窗以接收 'missing'，仍拒绝未知 webview
    expect(assertPasswordAnswerSender(ctx, fakeWc(10), undefined, 'ch')).toBe(true);
    expect(assertPasswordAnswerSender(ctx, fakeWc(1), undefined, 'ch')).toBe(true);
    expect(assertPasswordAnswerSender(ctx, fakeWc(99), undefined, 'ch')).toBe(false);
  });

  it('assertPermissionAnswerSender is fail-closed when pendingSessionId is missing and routeRecordingChannel routes to popup', () => {
    const ctx = makeCtx({
      mainId: 1,
      groups: { s1: { popped: true, popupId: 10 }, s2: { popped: false } },
    });
    expect(assertPermissionAnswerSender(ctx, fakeWc(1), undefined, 'perm')).toBe(false);
    expect(assertPermissionAnswerSender(ctx, fakeWc(10), 's1', 'perm')).toBe(true);
    expect(assertPermissionAnswerSender(ctx, fakeWc(99), 's1', 'perm')).toBe(false);

    const sendMain = vi.fn();
    const sendPopup = vi.fn();
    routeRecordingChannel(ctx, sendMain, sendPopup, IPC.webRecordingEvent, { sessionId: 's1', index: 0 });
    expect(sendPopup).toHaveBeenCalledTimes(1);
    expect(sendMain).not.toHaveBeenCalled();

    routeRecordingChannel(ctx, sendMain, sendPopup, IPC.webRecordingEvent, { sessionId: 's2', index: 0 });
    expect(sendMain).toHaveBeenCalledTimes(1);
  });
});
