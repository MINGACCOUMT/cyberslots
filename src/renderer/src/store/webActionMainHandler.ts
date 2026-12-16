/**
 * webActionMainHandler — 主窗渲染层承接弹出窗动作转发与远程 SendGate 代理。
 *
 * 独立于 chatStoreCatalogInit 以控制单文件分支体积：
 *  1. 注册 remote SendGate 呈现器：当目标 sessionId 处于 `popped` 状态且 preload
 *     具备 `webSendGateRelay` 时，把脱敏摘要送往弹出窗就地弹窗并等待用户决策；
 *  2. 订阅 `onWebMainAction`：按 `requestId` 权威执行交付/丢弃/报错/调试发送并
 *     把实际投递结果 + Toast 文本回传弹出窗（主窗不重复弹 Toast）；
 *  3. 就绪即上报 `webMainBridgeReady`，收到动作即上报 `webMainActionAck`，并监听
 *     `onWebMainActionCancel` 在投递前窗口及时中止，避免主窗后台双发。
 */

import type {
  WebPopupActionOutcome,
  WebPopupActionRequest,
  WebPopupActionResponse,
} from '@shared/webBrowser';
import { translate } from '../i18n';
import type { ChatGetFn } from './chatStoreTypes';
import { registerRemoteWebSendGatePresenter } from './webSendGateStore';

const CANCEL_KEY_TTL_MS = 60_000;
const MAX_CANCEL_KEYS = 128;

function actionKey(sessionId: string, requestId: string): string {
  return `${sessionId}\0${requestId}`;
}

function pruneCancelledKeys(map: Map<string, number>, now: number): void {
  for (const [k, ts] of map) {
    if (now - ts > CANCEL_KEY_TTL_MS) map.delete(k);
  }
  while (map.size > MAX_CANCEL_KEYS) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

export function attachWebMainActionBridge(get: ChatGetFn): () => void {
  const cancelledKeys = new Map<string, number>();

  registerRemoteWebSendGatePresenter((sessionId, req) => {
    const view = get().webViews[sessionId];
    const relay = window.cyberslots?.webSendGateRelay;
    if (!view?.popped || typeof relay !== 'function') return null;
    return relay(sessionId, req).catch(() => false);
  });

  const onMainCancel = window.cyberslots?.onWebMainActionCancel;
  const offCancel = typeof onMainCancel === 'function'
    ? onMainCancel((info) => {
        if (info?.sessionId && info?.requestId) {
          const now = Date.now();
          pruneCancelledKeys(cancelledKeys, now);
          cancelledKeys.set(actionKey(info.sessionId, info.requestId), now);
        }
      })
    : undefined;

  const onMainAction = window.cyberslots?.onWebMainAction;
  const offAction = typeof onMainAction === 'function'
    ? onMainAction((req: WebPopupActionRequest) => {
        void window.cyberslots?.webMainActionAck?.(req.requestId, req.sessionId)?.catch?.(() => undefined);
        const key = actionKey(req.sessionId, req.requestId);
        const shouldAbort = (): boolean => cancelledKeys.has(key);
        void executeMainAction(get, req, shouldAbort)
          .finally(() => {
            cancelledKeys.delete(key);
          })
          .then((res) => {
            void window.cyberslots?.webMainActionResult?.(res)?.catch?.(() => undefined);
          });
      })
    : undefined;

  void window.cyberslots?.webMainBridgeReady?.()?.catch?.(() => undefined);

  return () => {
    registerRemoteWebSendGatePresenter(null);
    offCancel?.();
    offAction?.();
    cancelledKeys.clear();
  };
}

function blockedTrustMessage(get: ChatGetFn): string {
  return get().settings?.language === 'en'
    ? 'Trust the workspace in the main window and retry'
    : '请在主窗口信任当前工作区后重试';
}

function fallbackOutcomeDetail(
  get: ChatGetFn,
  outcome: WebPopupActionOutcome,
): { message?: string; toastKind?: 'info' | 'warn' | 'error' } {
  if (outcome === 'blocked') return { message: blockedTrustMessage(get), toastKind: 'warn' };
  if (outcome === 'archived') return { message: translate('inputArchived'), toastKind: 'error' };
  return {};
}

async function executeMainAction(
  get: ChatGetFn,
  req: WebPopupActionRequest,
  shouldAbort: () => boolean,
): Promise<WebPopupActionResponse> {
  let capturedToast: { message: string; kind?: 'info' | 'warn' | 'error' } | undefined;
  const onToast = (t: { message: string; kind?: 'info' | 'warn' | 'error' }): void => {
    capturedToast = t;
  };
  const actions = get();
  if (shouldAbort()) {
    return {
      requestId: req.requestId,
      sessionId: req.sessionId,
      outcome: 'cancelled',
      ...(req.action === 'discardRecording' ? { cleared: false } : {}),
    };
  }

  try {
    if (req.action === 'deliverRecording') {
      let result: { outcome: WebPopupActionOutcome; cleared?: boolean; message?: string } = {
        outcome: 'failed',
      };
      await actions.deliverWebRecording(req.sessionId, req.mode ?? 'send', {
        note: req.note,
        attachments: req.attachments,
        includeNetwork: req.includeNetwork,
        tabId: req.tabId,
        epoch: req.epoch,
        actionRequestId: req.requestId,
        shouldAbort,
        onToast,
        onOutcome: (r) => {
          result = r;
        },
      });
      const fb = fallbackOutcomeDetail(get, result.outcome);
      return {
        requestId: req.requestId,
        sessionId: req.sessionId,
        outcome: result.outcome,
        cleared: result.cleared,
        message: capturedToast?.message ?? result.message ?? fb.message,
        toastKind: capturedToast?.kind ?? fb.toastKind,
      };
    }

    if (req.action === 'discardRecording') {
      const ok = await actions.discardWebRecording(req.sessionId, req.tabId, req.epoch, { onToast });
      const fb = ok ? undefined : fallbackOutcomeDetail(get, 'failed');
      const message = capturedToast?.message ?? fb?.message;
      const toastKind = capturedToast?.kind ?? fb?.toastKind;
      return {
        requestId: req.requestId,
        sessionId: req.sessionId,
        outcome: ok ? 'sent' : 'failed',
        cleared: ok,
        ...(!ok && message ? { message } : {}),
        ...(!ok && toastKind ? { toastKind } : {}),
      };
    }

    if (req.action === 'sendErrorReport') {
      let result: { outcome: WebPopupActionOutcome; message?: string } = { outcome: 'failed' };
      await actions.sendWebErrorReport(req.sessionId, {
        note: req.note,
        attachments: req.attachments,
        tabId: req.tabId,
        epoch: req.epoch,
        actionRequestId: req.requestId,
        shouldAbort,
        onToast,
        onOutcome: (r) => {
          result = r;
        },
      });
      const fb = fallbackOutcomeDetail(get, result.outcome);
      return {
        requestId: req.requestId,
        sessionId: req.sessionId,
        outcome: result.outcome,
        message: capturedToast?.message ?? result.message ?? fb.message,
        toastKind: capturedToast?.kind ?? fb.toastKind,
      };
    }

    if (req.action === 'sendDebugReport' && req.debugPayload) {
      const outcome = await actions.sendWebDebugReport(
        req.sessionId,
        {
          ...req.debugPayload,
          attachments: req.attachments,
          tabId: req.tabId,
          epoch: req.epoch,
          shouldAbort,
        },
        { onToast, actionRequestId: req.requestId },
      );
      const fb = fallbackOutcomeDetail(get, outcome);
      return {
        requestId: req.requestId,
        sessionId: req.sessionId,
        outcome,
        message: capturedToast?.message ?? fb.message,
        toastKind: capturedToast?.kind ?? fb.toastKind,
      };
    }
  } catch {
    return { requestId: req.requestId, sessionId: req.sessionId, outcome: 'failed' };
  }

  return { requestId: req.requestId, sessionId: req.sessionId, outcome: 'failed' };
}
