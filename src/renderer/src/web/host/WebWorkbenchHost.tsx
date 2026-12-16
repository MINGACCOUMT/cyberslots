/**
 * WebWorkbenchHost — 内置浏览器工作台（复核层 / 调试抽屉 / 下载抽屉 / 确认卡）的宿主抽象接口。
 *
 * 通过依赖倒置隔离「主窗 Dock（chatStore）」与「独立弹出窗（IPC + 轻量宿主状态）」：
 *  - 主窗与既有单测经 `chatStore` 尾部的桥接注册默认 Dock 宿主，免除所有调用方额外包裹；
 *  - 弹出窗经 `PopupWebHostProvider` 注入 IPC 宿主，彻底切断对 `chatStore` 的静态与运行期依赖。
 *
 * 严禁在此文件 import `chatStore`、`airspaceStore` 或 `OverlaySurface`（由 popup-airspace-guard 硬守）。
 */

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import type { WebDebugCard } from '@shared/types';
import type { WebDownloadItem, WebUrlOwnership, WebViewState } from '@shared/webBrowser';
import { useEscClose } from '../../hooks/useEscClose';

export type WebActionOutcome =
  | 'sent'
  | 'queued'
  | 'tochat'
  | 'cancelled'
  | 'blocked'
  | 'archived'
  | 'failed';

export interface WebDebugSendPayload {
  kind: 'console' | 'network' | 'storage' | 'mixed';
  n: number;
  url: string;
  ownership: WebUrlOwnership;
  hits: string[];
  text: string;
  attachments?: string[];
  webDebugCard: WebDebugCard;
  tabId?: string;
  epoch?: number;
  shouldAbort?: () => boolean;
}

export interface WebWorkbenchToast {
  message: string;
  kind?: 'info' | 'warn' | 'error';
  action?: { label: string; onClick: () => void };
}

export interface WebDeliverRecordingResult {
  cleared: boolean;
  outcome?: WebActionOutcome;
}

export type PopupEscUnregister = () => void;
export type PopupEscTier = 'panel' | 'interrupt' | 'overlay';

export interface WebWorkbenchHost {
  readonly mode: 'dock' | 'popup';
  readonly sessionId: string;
  getWebView(): WebViewState | undefined;
  subscribeWebView(listener: () => void): () => void;
  getDownloads(): WebDownloadItem[];
  subscribeDownloads(listener: () => void): () => void;
  setDownloads(items: WebDownloadItem[]): void;
  removeRecordingStep(stepId: string, tabId?: string): void;
  moveRecordingStep(stepId: string, delta: number, tabId?: string): void;
  deliverRecording(
    mode: 'send' | 'tochat',
    opts?: {
      note?: string;
      attachments?: string[];
      includeNetwork?: boolean;
      tabId?: string;
      epoch?: number;
    },
  ): Promise<WebDeliverRecordingResult>;
  discardRecording(tabId?: string, epoch?: number): Promise<boolean>;
  sendErrorReport(opts?: {
    note?: string;
    attachments?: string[];
    tabId?: string;
    epoch?: number;
  }): Promise<boolean>;
  sendDebugReport(payload: WebDebugSendPayload): Promise<WebActionOutcome>;
  cancelDebugSend?: () => void;
  isSessionArchived(): boolean;
  toast(opts: WebWorkbenchToast): void;
  registerPopupEsc?: (handler: () => void, tier?: PopupEscTier) => PopupEscUnregister;
  reportDirtyDraft?: (key: string, dirty: boolean) => void;
}

const WebWorkbenchHostContext = createContext<WebWorkbenchHost | null>(null);

type FallbackHostResolver = (sessionId: string) => WebWorkbenchHost | null;
const noopFallbackResolver: FallbackHostResolver = () => null;
let fallbackHostResolver: FallbackHostResolver = noopFallbackResolver;

/** 由 chatStore.ts 在模块尾部注册 Dock 宿主工厂，避免循环依赖与弹出窗包膨胀。 */
export function registerDefaultWebWorkbenchHostResolver(resolver: FallbackHostResolver): void {
  fallbackHostResolver = resolver;
}

export function WebWorkbenchHostProvider({
  host,
  children,
}: {
  host: WebWorkbenchHost;
  children: ReactNode;
}): JSX.Element {
  return (
    <WebWorkbenchHostContext.Provider value={host}>
      {children}
    </WebWorkbenchHostContext.Provider>
  );
}

/** 保持无条件调用顺序不变（仅随运行环境在主窗/弹出窗静态定型），满足 hooks-guard。 */
function useFallbackResolvedHost(sessionId: string): WebWorkbenchHost | null {
  return fallbackHostResolver(sessionId);
}

export function useWebWorkbenchHost(sessionId: string): WebWorkbenchHost {
  const ctx = useContext(WebWorkbenchHostContext);
  const fallback = useFallbackResolvedHost(sessionId);
  if (ctx && ctx.sessionId === sessionId) return ctx;
  if (fallback) return fallback;
  if (ctx) return ctx;
  throw new Error(`useWebWorkbenchHost(${sessionId}): missing WebWorkbenchHostProvider`);
}

export function useHostWebView(host: WebWorkbenchHost): WebViewState | undefined {
  return useSyncExternalStore(
    host.subscribeWebView,
    host.getWebView,
    host.getWebView,
  );
}

export function useHostDownloads(host: WebWorkbenchHost): WebDownloadItem[] {
  return useSyncExternalStore(
    host.subscribeDownloads,
    host.getDownloads,
    host.getDownloads,
  );
}

/**
 * 统一工作台 Esc 处理：
 *  - 主窗 dock：沿用全局 `useEscClose` 分层调度；
 *  - 弹出窗 popup：注册到 popup 统一 keydown 栈顶，一次 Esc 仅消费最顶层工作面/浮层。
 */
export function useWorkbenchEsc(active: boolean, onClose: () => void, tier: PopupEscTier = 'panel'): void {
  const ctx = useContext(WebWorkbenchHostContext);
  const isPopup = ctx?.mode === 'popup';
  useEscClose(!isPopup && active, onClose);
  const fnRef = useRef(onClose);
  fnRef.current = onClose;
  const register = ctx?.registerPopupEsc;
  useEffect(() => {
    if (!isPopup || !active || !register) return;
    return register(() => fnRef.current(), tier);
  }, [isPopup, active, register, tier]);
}
