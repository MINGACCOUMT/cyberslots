/**
 * DockWebHost — 主窗右侧 Dock 的 `WebWorkbenchHost` 实现。
 *
 * 通过参数接收 Zustand store 实例（不直接 import `chatStore.ts`），
 * 确保文件级依赖 DAG 无环（check-deps D7）。
 */

import type { StoreApi } from 'zustand';

import type { WebDownloadItem, WebRecordingStep, WebViewState } from '@shared/webBrowser';
import type { SessionMeta } from '@shared/types';
import { showToast } from '../../store/toastStore';
import type {
  WebActionOutcome,
  WebDebugSendPayload,
  WebWorkbenchHost,
} from './WebWorkbenchHost';

const EMPTY_DOWNLOADS: WebDownloadItem[] = [];

export interface DockChatStoreSlice {
  webViews: Record<string, WebViewState | undefined>;
  webDownloads: Record<string, WebDownloadItem[] | undefined>;
  webRecordings: Record<string, WebRecordingStep[] | undefined>;
  sessions: Pick<SessionMeta, 'id' | 'archived'>[];
  setWebDownloads(sessionId: string, items: WebDownloadItem[]): void;
  removeWebRecordingStep(sessionId: string, stepId: string, tabId?: string): void;
  moveWebRecordingStep(sessionId: string, stepId: string, delta: number, tabId?: string): void;
  deliverWebRecording(
    sessionId: string,
    mode: 'send' | 'tochat',
    opts?: {
      note?: string;
      attachments?: string[];
      includeNetwork?: boolean;
      tabId?: string;
      epoch?: number;
      onOutcome?: (res: { outcome: WebActionOutcome; cleared?: boolean; message?: string }) => void;
    },
  ): Promise<void>;
  discardWebRecording(sessionId: string, tabId?: string, epoch?: number): Promise<boolean>;
  sendWebErrorReport(
    sessionId: string,
    opts?: { note?: string; attachments?: string[]; tabId?: string; epoch?: number },
  ): Promise<boolean>;
  sendWebDebugReport(sessionId: string, payload: WebDebugSendPayload): Promise<WebActionOutcome>;
}

export function createDockWebWorkbenchHost(
  store: StoreApi<DockChatStoreSlice>,
  sessionId: string,
): WebWorkbenchHost {
  return {
    mode: 'dock',
    sessionId,
    getWebView: () => store.getState().webViews[sessionId],
    subscribeWebView: (listener) =>
      store.subscribe((s, prev) => {
        if (s.webViews[sessionId] !== prev.webViews[sessionId]) listener();
      }),
    getDownloads: () => store.getState().webDownloads[sessionId] ?? EMPTY_DOWNLOADS,
    subscribeDownloads: (listener) =>
      store.subscribe((s, prev) => {
        if (s.webDownloads[sessionId] !== prev.webDownloads[sessionId]) listener();
      }),
    setDownloads: (items) => {
      store.getState().setWebDownloads(sessionId, items);
    },
    removeRecordingStep: (stepId, tabId) => {
      store.getState().removeWebRecordingStep(sessionId, stepId, tabId);
    },
    moveRecordingStep: (stepId, delta, tabId) => {
      store.getState().moveWebRecordingStep(sessionId, stepId, delta, tabId);
    },
    deliverRecording: async (mode, opts) => {
      const hadStoreSteps = (store.getState().webRecordings[sessionId]?.length ?? 0) > 0;
      let outcomeCleared: boolean | undefined;
      let outcome: WebActionOutcome | undefined;
      await store.getState().deliverWebRecording(sessionId, mode, {
        ...opts,
        onOutcome: (r) => {
          outcome = r.outcome;
          outcomeCleared = r.cleared;
        },
      });
      const afterLen = store.getState().webRecordings[sessionId]?.length ?? 0;
      return { cleared: outcomeCleared ?? (hadStoreSteps && afterLen === 0), outcome };
    },
    discardRecording: (tabId, epoch) => store.getState().discardWebRecording(sessionId, tabId, epoch),
    sendErrorReport: (opts) => store.getState().sendWebErrorReport(sessionId, opts),
    sendDebugReport: (payload) => store.getState().sendWebDebugReport(sessionId, payload),
    isSessionArchived: () =>
      store.getState().sessions.find((m) => m.id === sessionId)?.archived === true,
    toast: (opts) => {
      showToast({
        message: opts.message,
        kind: opts.kind === 'error' ? 'error' : opts.kind === 'warn' ? 'warn' : 'info',
      });
    },
  };
}

/** 带轻量按会话缓存的 Dock 宿主解析器（同会话多次渲染返回稳定引用）。 */
export function createDockWebHostResolver(
  store: StoreApi<DockChatStoreSlice>,
): (sessionId: string) => WebWorkbenchHost {
  const cache = new Map<string, WebWorkbenchHost>();
  return (sessionId) => {
    let host = cache.get(sessionId);
    if (!host) {
      host = createDockWebWorkbenchHost(store, sessionId);
      cache.set(sessionId, host);
    }
    return host;
  };
}
