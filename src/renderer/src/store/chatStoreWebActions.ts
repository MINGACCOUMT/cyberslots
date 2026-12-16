import { sessionRootsOf } from '@shared/sessionRoots';
import { buildRecordingSelectionText } from '@shared/selectionChips';
import type { AnnotationSelection } from '@shared/types';
import type { WebAnnotation, WebErrorReport, WebExternalAnnotationPayload, WebPopupActionOutcome, WebRecordingEvidence, WebTabOpenResult } from '@shared/webBrowser';
import { WEB_TAB_LIMIT_DEFAULT } from '@shared/webBrowser';

import { translate } from '../i18n';
import { rlog } from '../log/logger';
import {
  buildWebErrorReportMessage,
  closeBranchFileWebTabs,
  isSidechatRouteAlive,
  resolveRightDockHostSessionId,
} from './chatStoreHelpers';
import type { ChatGetFn, ChatSetFn, ChatState } from './chatStoreTypes';
import { deliverOrQueuePromptImpl } from './promptDelivery';
import { showToast } from './toastStore';
import { useWebAcceptStore } from './webAcceptStore';
import { gateWebSend, scanTextSensitive } from './webSendGateStore';
import type { StoreApi } from 'zustand';
import { createDockWebHostResolver, type DockChatStoreSlice } from '../web/host/DockWebHost';
import { registerDefaultWebWorkbenchHostResolver } from '../web/host/WebWorkbenchHost';

/** 将内置浏览器批注转为会话选区结构（不带 thumbDataUrl 大串，完整保留定位/源码/组件元数据）。 */
export function webAnnotationToSelection(a: WebAnnotation, stale = false): AnnotationSelection {
  const attachmentPaths = [a.attachmentPath, ...(a.pastedPaths ?? [])].filter((p): p is string => !!p);
  return {
    id: a.id,
    kind: 'annotation',
    instruction: a.instruction,
    selector: a.selector || undefined,
    componentPath: a.componentPath,
    componentSource: a.componentSource,
    url: a.url,
    box: a.box,
    title: a.title || undefined,
    ownership: a.ownership,
    framePath: a.framePath?.length ? a.framePath : undefined,
    shadowPath: a.shadowPath?.length ? a.shadowPath : undefined,
    microApp: a.microApp,
    elementText: a.elementText || undefined,
    styleSummary: a.styleSummary || undefined,
    viewport: a.viewport?.width ? a.viewport : undefined,
    scroll: a.viewport?.width ? a.scroll : undefined,
    consoleErrors: a.consoleErrors?.length ? a.consoleErrors : undefined,
    html: a.html || undefined,
    htmlTruncated: a.html && a.htmlTruncated ? true : undefined,
    region: a.region,
    frameStale: a.frameStale || undefined,
    stale: stale && !!a.selector ? true : undefined,
    attachmentPath: a.attachmentPath ?? attachmentPaths[0],
    attachmentPaths: attachmentPaths.length > 1 ? attachmentPaths : undefined,
  };
}

/** 将外部窗口批注（来源 2 无 CDP 降级形态）转为可渲染为魔法贴卡的 AnnotationSelection 列表。 */
export function externalAnnotationToSelections(payload: WebExternalAnnotationPayload): AnnotationSelection[] {
  const stamp = Date.now().toString(36);
  return payload.items.map((item, idx) => ({
    id: `ext-${stamp}-${idx}`,
    kind: 'annotation',
    instruction: item.instruction,
    url: payload.windowTitle,
    ownership: 'external',
    region: true,
    box: item.box,
    windowTitle: payload.windowTitle,
    screenshotSize: { width: payload.width, height: payload.height },
    attachmentPath: item.attachmentPath,
  }));
}

export type ChatWebActions = Pick<
  ChatState,
  | 'webOpenInPanel'
  | 'consumeWebDebugDrawerRequest'
  | 'consumeWebDownloadDrawerRequest'
  | 'consumeWebErrorReportRequest'
  | 'setWebDownloads'
  | 'upsertWebDownload'
  | 'syncWebAnnotations'
  | 'removeWebAnnotation'
  | 'updateWebAnnotation'
  | 'onWebAnnotationEvent'
  | 'sendWebAnnotations'
  | 'appendWebRecordingStep'
  | 'setWebRecording'
  | 'removeWebRecordingStep'
  | 'moveWebRecordingStep'
  | 'deliverWebRecording'
  | 'discardWebRecording'
  | 'appendComposerDraft'
  | 'sendExternalAnnotation'
  | 'sendWebErrorReport'
  | 'sendWebDebugReport'
>;

export function createChatWebActions(
  set: ChatSetFn,
  get: ChatGetFn,
  store?: StoreApi<ChatState>,
): ChatWebActions {
  if (store) {
    registerDefaultWebWorkbenchHostResolver(
      createDockWebHostResolver(store as unknown as StoreApi<DockChatStoreSlice>),
    );
  }
  // 防止用户连点「发送」/「合并发送」在异步确认闸或探活窗口期内重入双发。
  const sendingAnnotations = new Set<string>();
  const deliveringRecordings = new Set<string>();
  const sendingErrorReports = new Set<string>();
  const sendingDebugReports = new Set<string>();
  const failedClearBatches = new Set<string>();
  const forgetFailedClearSession = (sessionId: string): void => {
    const prefix = `${sessionId}\0`;
    for (const k of failedClearBatches) {
      if (k.startsWith(prefix)) failedClearBatches.delete(k);
    }
  };
  const rememberFailedClearBatch = (batchKey: string): void => {
    failedClearBatches.add(batchKey);
    while (failedClearBatches.size > 64) {
      const oldest = failedClearBatches.keys().next().value;
      if (!oldest) break;
      failedClearBatches.delete(oldest);
    }
  };
  const isStaleEpoch = (sessionId: string, expectedEpoch?: number): boolean => {
    if (!expectedEpoch || expectedEpoch <= 0) return false;
    const liveEpoch = get().webViews[sessionId]?.epoch ?? 0;
    return liveEpoch > 0 && liveEpoch !== expectedEpoch;
  };
  return {
    async webOpenInPanel(sessionId, url, expand) {
      const startSessions = get().sessions;
      const startMeta = startSessions.find((m) => m.id === sessionId);
      // 会话台账已就绪但目标会话已不存在（如关闭 sidechat 后的延迟调用），直接放弃。
      if (startSessions.length > 0 && !startMeta) return;
      const targetSessionId = resolveRightDockHostSessionId(startSessions, sessionId);
      // 孤儿或已消失的 sidechat 绝不创建挂靠在分支名下的孤儿浏览器面板。
      if (startMeta?.sidechat && targetSessionId === sessionId) return;
      // 已弹出为独立窗口时不再展开主窗「已弹出」占位面板或折叠侧栏；若主进程
      // 因弹窗意外失效已回嵌，则兜底展开面板以承接回嵌视图。
      const openPanel = (): void => {
        if (startMeta?.sidechat && !isSidechatRouteAlive(get().sessions, sessionId, startMeta.parentId)) return;
        get().setRightPanel(targetSessionId, { open: true, activeTab: 'web' });
        if (expand && !get().dockFocusBySession?.[targetSessionId]) get().toggleDockFocus(targetSessionId);
      };
      const wasPopped = !!get().webViews[targetSessionId]?.popped;
      if (!wasPopped) openPanel();
      const res = (await window.cyberslots.webOpen(targetSessionId, url)) as WebTabOpenResult | undefined;
      if (startMeta?.sidechat && !isSidechatRouteAlive(get().sessions, sessionId, startMeta.parentId)) {
        const deletedRoots = sessionRootsOf(startMeta);
        const keptRoots = get().sessions.flatMap((m) => sessionRootsOf(m));
        if (deletedRoots.length > 0) {
          closeBranchFileWebTabs(targetSessionId, get().webViews[targetSessionId]?.tabs, deletedRoots, keptRoots);
        }
        return;
      }
      if (wasPopped && !get().webViews[targetSessionId]?.popped) openPanel();
      if (res && !res.ok && res.reason === 'tab-limit') {
        const limit = res.limit ?? get().settings?.browser.tabLimit ?? WEB_TAB_LIMIT_DEFAULT;
        showToast({ message: translate('webTabLimitToast', { n: limit }), kind: 'warn' });
      }
    },

    consumeWebDebugDrawerRequest(sessionId) {
      set((s) => {
        if (s.webDebugDrawerRequests[sessionId] === undefined) return s;
        const webDebugDrawerRequests = { ...s.webDebugDrawerRequests };
        delete webDebugDrawerRequests[sessionId];
        return { webDebugDrawerRequests };
      });
    },

    consumeWebDownloadDrawerRequest(sessionId) {
      set((s) => {
        if (s.webDownloadDrawerRequests[sessionId] === undefined) return s;
        const webDownloadDrawerRequests = { ...s.webDownloadDrawerRequests };
        delete webDownloadDrawerRequests[sessionId];
        return { webDownloadDrawerRequests };
      });
    },

    consumeWebErrorReportRequest(sessionId) {
      set((s) => {
        if (s.webErrorReportRequests[sessionId] === undefined) return s;
        const webErrorReportRequests = { ...s.webErrorReportRequests };
        delete webErrorReportRequests[sessionId];
        return { webErrorReportRequests };
      });
    },

    setWebDownloads(sessionId, items) {
      set((s) => ({ webDownloads: { ...s.webDownloads, [sessionId]: items } }));
    },

    upsertWebDownload(evt) {
      set((s) => {
        const prev = s.webDownloads[evt.sessionId] ?? [];
        let next = prev;
        const item = evt.item;
        if (item) {
          const i = prev.findIndex((d) => d.id === item.id);
          // 新条目落在表头（主进程快照同为「新的在前」，增量与快照次序一致）。
          next = i >= 0 ? prev.map((d, k) => (k === i ? item : d)) : [item, ...prev];
        }
        if (evt.removed?.length) {
          const gone = new Set(evt.removed);
          next = next.filter((d) => !gone.has(d.id));
        }
        return { webDownloads: { ...s.webDownloads, [evt.sessionId]: next } };
      });
    },

    syncWebAnnotations(sessionId, items) {
      set((s) => ({
        webAnnotations: { ...s.webAnnotations, [sessionId]: items },
      }));
    },

    removeWebAnnotation(sessionId, annotationId) {
      set((s) => ({
        webAnnotations: {
          ...s.webAnnotations,
          [sessionId]: (s.webAnnotations[sessionId] ?? []).filter((a) => a.id !== annotationId),
        },
      }));
      if (typeof window.cyberslots?.webAnnotationRemove === 'function') {
        void window.cyberslots.webAnnotationRemove(sessionId, annotationId).catch(() => undefined);
      }
    },

    updateWebAnnotation(sessionId, annotationId, instruction) {
      set((s) => ({
        webAnnotations: {
          ...s.webAnnotations,
          [sessionId]: (s.webAnnotations[sessionId] ?? []).map((a) =>
            a.id === annotationId ? { ...a, instruction } : a),
        },
      }));
      if (typeof window.cyberslots?.webAnnotationUpdate === 'function') {
        void window.cyberslots.webAnnotationUpdate(sessionId, annotationId, instruction).catch(() => undefined);
      }
    },

    onWebAnnotationEvent(evt) {
      const { sessionId, action, annotation } = evt;
      // 收集清单以主进程 IPC.webAnnotationsSync 为唯一写通道，防止与清空/发送并发竞态复活幽灵项。
      if (action === 'collect') return;
      const meta = get().sessions.find((m) => m.id === sessionId);
      if (meta?.archived) {
        showToast({ message: translate('webAnnArchivedBlocked'), kind: 'error' });
        return;
      }
      const confirmEnabled = get().settings?.browser.envAnnotateConfirm !== false;
      const canRemoteGate = typeof window.cyberslots?.webSendGateRelay === 'function';
      if (
        !canRemoteGate &&
        annotation.ownership !== 'local' &&
        confirmEnabled &&
        get().webViews[sessionId]?.popped &&
        typeof window.cyberslots?.webFocusSession === 'function'
      ) {
        void window.cyberslots.webFocusSession(sessionId).catch(() => undefined);
      }
      // send：单条立即走现有发送管线（元素裁剪图作为附件，结构化 selection 渲染为魔法贴卡）。
      void gateWebSend({
        sessionId,
        kind: 'annotations',
        n: 1,
        n2: annotation.attachmentPath ? 1 : 0,
        url: annotation.url,
        ownership: annotation.ownership,
        confirmEnabled,
      }).then(async (ok) => {
        if (!ok) return;
        const sel = webAnnotationToSelection(annotation);
        // 元素裁剪图 + 用户粘贴图（批注卡片里 Ctrl+V 的图主进程已落盘）
        const attachments = [annotation.attachmentPath, ...(annotation.pastedPaths ?? [])]
          .filter((p): p is string => !!p);
        const outcome = await deliverOrQueuePromptImpl(get, sessionId, {
          text: '',
          attachments,
          selections: [sel],
          queuedMessage: translate('webAnnQueued'),
          archivedMessage: translate('webAnnArchivedBlocked'),
        });
        if (outcome === 'sent' || outcome === 'queued') {
          // 验收闭环（§5.6）：批次快照登记（待锚定），回合结束台账有改动才转待验收。
          useWebAcceptStore.getState().recordAnnotations(sessionId, [annotation]);
        }
      });
    },

    async sendWebAnnotations(sessionId) {
      if (sendingAnnotations.has(sessionId)) return;
      sendingAnnotations.add(sessionId);
      try {
        let items = get().webAnnotations[sessionId] ?? [];
        // 主窗重载/面板未挂载而弹出窗仍存活时，兜底从主进程 SSOT 拉一次快照避免静默落空。
        if (!items.length && typeof window.cyberslots?.webAnnotationsSnapshot === 'function') {
          const snap = await window.cyberslots.webAnnotationsSnapshot(sessionId).catch(() => []);
          if (Array.isArray(snap) && snap.length > 0) {
            items = snap;
            get().syncWebAnnotations(sessionId, snap);
          }
        }
        if (!items.length) return;
        const meta = get().sessions.find((m) => m.id === sessionId);
        if (meta?.archived) {
          showToast({ message: translate('webAnnArchivedBlocked'), kind: 'error' });
          return;
        }
        // 清单里混入工程环境/外部站点批注时先过脱敏确认闸（取消则清单原样保留）。
        const envItem = items.find((a) => a.ownership !== 'local');
        if (envItem) {
          const confirmEnabled = get().settings?.browser.envAnnotateConfirm !== false;
          const canRemoteGate = typeof window.cyberslots?.webSendGateRelay === 'function';
          if (
            !canRemoteGate &&
            confirmEnabled &&
            get().webViews[sessionId]?.popped &&
            typeof window.cyberslots?.webFocusSession === 'function'
          ) {
            void window.cyberslots.webFocusSession(sessionId).catch(() => undefined);
          }
          const ok = await gateWebSend({
            sessionId,
            kind: 'annotations',
            n: items.length,
            n2: items.filter((a) => a.attachmentPath || a.pastedPaths?.length).length,
            url: envItem.url,
            ownership: envItem.ownership,
            confirmEnabled,
          });
          if (!ok) return;
        }
        // 逐条探活：selector 在 live DOM 不再命中 → 该条降级（标注 stale，裁剪图仍附上）。
        const probed = await Promise.all(
          items.map(async (a) => {
            if (!a.selector || typeof window.cyberslots?.webAnnotateProbe !== 'function') return { a, alive: false };
            try {
              return { a, alive: await window.cyberslots.webAnnotateProbe(sessionId, a.selector, a.framePath, a.shadowPath) };
            } catch {
              return { a, alive: false };
            }
          }),
        );
        const selections = probed.map(({ a, alive }) => webAnnotationToSelection(a, !!a.selector && !alive));
        const attachments = items
          .flatMap((a) => [a.attachmentPath, ...(a.pastedPaths ?? [])])
          .filter((p): p is string => !!p);
        // 先等待权威投递/入队受理（归档或入队/直发失败时保留清单且不记台账）。
        const outcome = await deliverOrQueuePromptImpl(get, sessionId, {
          text: '',
          attachments,
          selections,
          queuedMessage: translate('webAnnQueued'),
          archivedMessage: translate('webAnnArchivedBlocked'),
        });
        if (outcome !== 'sent' && outcome !== 'queued') return;
        // 仅按本次已发 ids 精确摘除，保留异步确认/探活窗口内用户新收集的批注。
        const sentIds = new Set(items.map((a) => a.id));
        set((s) => ({
          webAnnotations: {
            ...s.webAnnotations,
            [sessionId]: (s.webAnnotations[sessionId] ?? []).filter((a) => !sentIds.has(a.id)),
          },
        }));
        if (typeof window.cyberslots?.webAnnotationClear === 'function') {
          void window.cyberslots.webAnnotationClear(sessionId, [...sentIds]).catch(() => undefined);
        }
        // 验收闭环（§5.6）：批次快照取原始条目（不带 STALE 降级标注，复验仍按原 selector 重定位）。
        useWebAcceptStore.getState().recordAnnotations(sessionId, items);
      } finally {
        sendingAnnotations.delete(sessionId);
      }
    },

    appendWebRecordingStep(sessionId, step, index) {
      if (index === 0) forgetFailedClearSession(sessionId);
      set((s) => {
        const list = s.webRecordings[sessionId] ?? [];
        // 新录制的首步（index 0）= 主进程已清空清单：镜像必须同步归零，
        // 否则上一轮的步骤会与新步骤混在同一份清单里。
        if (index === 0) return { webRecordings: { ...s.webRecordings, [sessionId]: [step] } };
        // 按 id 去重：跨导航重挂与事件重放存在竞态窗口，同一 id 只应存在一条
        if (list.some((x) => x.id === step.id)) return {};
        const next = [...list];
        next.splice(Math.max(0, Math.min(index, next.length)), 0, step);
        return { webRecordings: { ...s.webRecordings, [sessionId]: next } };
      });
    },

    setWebRecording(sessionId, steps) {
      forgetFailedClearSession(sessionId);
      set((s) => ({ webRecordings: { ...s.webRecordings, [sessionId]: steps } }));
    },

    removeWebRecordingStep(sessionId, stepId, tabId) {
      set((s) => {
        const activeTabId = s.webViews[sessionId]?.activeTabId;
        if (tabId && activeTabId && tabId !== activeTabId) return {};
        return {
          webRecordings: {
            ...s.webRecordings,
            [sessionId]: (s.webRecordings[sessionId] ?? []).filter((x) => x.id !== stepId),
          },
        };
      });
      // 主进程是权威清单（快照拉齐与交付取序都按它）：镜像删了必须同调，
      // 否则录制中一次 refetch 就把已删步骤捞回来。
      void window.cyberslots.webRecordRemoveStep(sessionId, stepId, tabId).catch(() => undefined);
    },

    moveWebRecordingStep(sessionId, stepId, delta, tabId) {
      set((s) => {
        const activeTabId = s.webViews[sessionId]?.activeTabId;
        if (tabId && activeTabId && tabId !== activeTabId) return {};
        const list = [...(s.webRecordings[sessionId] ?? [])];
        const i = list.findIndex((x) => x.id === stepId);
        const j = i + delta;
        const a = list[i];
        const b = list[j];
        if (!a || !b) return {};
        list[i] = b;
        list[j] = a;
        return { webRecordings: { ...s.webRecordings, [sessionId]: list } };
      });
      // 排序同样落到权威清单：recordAttach 按主进程顺序过滤返回，
      // 只改镜像会让用户在清单里的上/下移在交付消息里完全失效（越界由主进程自判）。
      void window.cyberslots.webRecordMoveStep(sessionId, stepId, delta, tabId).catch(() => undefined);
    },

    async deliverWebRecording(sessionId, mode, opts) {
      const emitToast = opts?.onToast ?? showToast;
      const reportOutcome = (outcome: WebPopupActionOutcome, cleared?: boolean, message?: string): void => {
        opts?.onOutcome?.({ outcome, cleared, message });
      };
      const targetTabId = opts?.tabId;
      const targetEpoch = opts?.epoch;
      if (deliveringRecordings.has(sessionId) || isStaleEpoch(sessionId, targetEpoch)) {
        reportOutcome('cancelled');
        return;
      }
      // 必须在首次 await 之前占锁，防止快速双击穿过异步 webRecordSnapshot 造成双发。
      deliveringRecordings.add(sessionId);
      try {
        let steps = get().webRecordings[sessionId] ?? [];
        if ((targetTabId || targetEpoch) && typeof window.cyberslots?.webRecordSnapshot === 'function') {
          const activeView = get().webViews[sessionId];
          if (
            !steps.length ||
            activeView?.popped ||
            (targetTabId && activeView?.activeTabId !== targetTabId) ||
            (targetEpoch && activeView?.epoch !== targetEpoch)
          ) {
            const snap = await (
              targetEpoch
                ? window.cyberslots.webRecordSnapshot(sessionId, targetTabId, targetEpoch)
                : window.cyberslots.webRecordSnapshot(sessionId, targetTabId)
            ).catch(() => null);
            if (targetEpoch && snap?.epoch && snap.epoch !== targetEpoch) {
              reportOutcome('cancelled');
              return;
            }
            if (snap && Array.isArray(snap.steps)) steps = snap.steps;
          }
        }
        if (opts?.shouldAbort?.() || isStaleEpoch(sessionId, targetEpoch)) {
          reportOutcome('cancelled');
          return;
        }
        if (!steps.length) {
          reportOutcome(
            'failed',
            undefined,
            get().settings?.language === 'en' ? 'No recorded steps to send' : '没有可发送的录制步骤',
          );
          return;
        }
        // 归档会话只读：交付入口 UI 已禁用，这里兜底 —— 必须先于裁图脱离登记，
        // 否则清完清单再发送失败会让一段录制凭空消失。
        const meta = get().sessions.find((m) => m.id === sessionId);
        if (meta?.archived) {
          reportOutcome('archived', false, translate('webRecordArchived'));
          return;
        }
        const batchKey = `${sessionId}\0${targetEpoch ?? 0}\0${targetTabId ?? ''}\0${steps[0]?.createdAt ?? 0}\0${steps.map((s) => s.id).join(',')}`;
        if (failedClearBatches.has(batchKey)) {
          emitToast({ message: translate('webRecordClearFailed'), kind: 'warn' });
          reportOutcome('cancelled');
          return;
        }
        const zh = get().settings?.language !== 'en';
        // 复核弹层载荷：意图输入（可空）与粘贴图片（已落临时文件）。
        const note = opts?.note?.trim() ?? '';
        const pasted = (opts?.attachments ?? []).filter((p) => !!p);
        /**
         * 交付确认：裁图登记脱离（仅在权威投递/入队或写入输入框成功后执行，避免归档/失败
         * 时提前清空清单与裁图登记导致录制丢失）。上限 1.2s —— 页面主线程卡死时不能让
         * 「发送」被无超时的 CDP 往返无限期拖住；失败或超时显式告警并回拉权威快照，不静默吞错。
         */
        const claimCrops = async (): Promise<'ok' | 'failed' | 'timeout'> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              (targetEpoch
                ? window.cyberslots.webRecordClear(sessionId, true, targetTabId, targetEpoch)
                : targetTabId
                  ? window.cyberslots.webRecordClear(sessionId, true, targetTabId)
                  : window.cyberslots.webRecordClear(sessionId, true)
              ).then(
                () => 'ok' as const,
                (err: unknown) => {
                  rlog.warn('web', 'webRecordClear failed after recording delivery', {
                    sessionId,
                    mode,
                    error: err instanceof Error ? err.message : String(err),
                  });
                  return 'failed' as const;
                },
              ),
              new Promise<'timeout'>((resolve) => {
                timer = setTimeout(() => {
                  rlog.warn('web', 'webRecordClear timed out after recording delivery', { sessionId, mode });
                  resolve('timeout');
                }, 1200);
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        };
        const finalizeRecordingClear = async (): Promise<boolean> => {
          const claimStatus = await claimCrops();
          const shouldSyncStore =
            (!targetTabId || get().webViews[sessionId]?.activeTabId === targetTabId) &&
            !isStaleEpoch(sessionId, targetEpoch);
          if (claimStatus === 'ok') {
            if (shouldSyncStore) set((s) => ({ webRecordings: { ...s.webRecordings, [sessionId]: [] } }));
            return true;
          }
          emitToast({ message: translate('webRecordClearFailed'), kind: 'warn' });
          if (shouldSyncStore && typeof window.cyberslots?.webRecordSnapshot === 'function') {
            try {
              const snap = targetEpoch
                ? await window.cyberslots.webRecordSnapshot(sessionId, targetTabId, targetEpoch)
                : targetTabId
                  ? await window.cyberslots.webRecordSnapshot(sessionId, targetTabId)
                  : await window.cyberslots.webRecordSnapshot(sessionId);
              if (snap && Array.isArray(snap.steps)) {
                set((s) => ({ webRecordings: { ...s.webRecordings, [sessionId]: snap.steps } }));
              }
            } catch (err) {
              rlog.warn('web', 'webRecordSnapshot resync failed after clear error', {
                sessionId,
                mode,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          return false;
        };
        // 全分辨率裁图**仅在交付时刻**生成（列表演示用缩略图，避免 N 步 N 份全图落盘）；
        // 同一趟还取回**交付证据**（console/网络计数 + 每步 `effect`）—— 证据只在主进程
        // 手上有（netLog/consoleLog），渲染层拼不出，所以必须随 attach 一起拿。
        let withShots = steps;
        let evidence: WebRecordingEvidence | undefined;
        try {
          const ids = steps.filter((s) => s.box).map((s) => s.id);
          const res = targetEpoch
            ? await window.cyberslots.webRecordAttach(
                sessionId,
                ids,
                opts?.includeNetwork === true,
                targetTabId,
                targetEpoch,
              )
            : targetTabId
              ? await window.cyberslots.webRecordAttach(sessionId, ids, opts?.includeNetwork === true, targetTabId)
              : await window.cyberslots.webRecordAttach(sessionId, ids, opts?.includeNetwork === true);
          withShots = res.steps;
          evidence = res.evidence;
        } catch (err) {
          if (err instanceof Error && err.message.includes('stale-epoch')) {
            reportOutcome('cancelled');
            return;
          }
          withShots = steps; // 补图/取证失败不阻塞交付（文本步骤本身可用）
        }
        if (opts?.shouldAbort?.() || isStaleEpoch(sessionId, targetEpoch)) {
          reportOutcome('cancelled');
          return;
        }
        const text = buildRecordingSelectionText(withShots, zh, evidence);
        // 交付前脱敏确认闸（工程环境/外部站点）：**send 与 tochat 两条交付路径同闸**——
        // 只给 send 挂闸会让「放入输入框」把站点结构信息绕过确认直接送进引擎。
        const envItem = withShots.find((s) => s.ownership !== 'local');
        if (envItem) {
          const ok = await gateWebSend({
            sessionId,
            kind: 'annotations',
            n: withShots.length,
            n2: withShots.filter((s) => s.attachmentPath).length,
            url: envItem.url ?? envItem.title ?? '',
            ownership: envItem.ownership,
            confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
            ...(opts?.actionRequestId ? { actionRequestId: opts.actionRequestId } : {}),
          });
          if (!ok) {
            reportOutcome('cancelled');
            return;
          }
        }
        if (opts?.shouldAbort?.() || isStaleEpoch(sessionId, targetEpoch)) {
          reportOutcome('cancelled');
          return;
        }
        const crops = withShots.map((s) => s.attachmentPath).filter((p): p is string => !!p);
        // 附件序：逐步裁图在前（录制本体），用户粘贴的见图殿后。
        const attachments = [...crops, ...pasted];
        if (mode === 'send') {
          // 复核弹层补充的意图在前、录制块在后（块内自带不可信数据声明）。
          const body = note ? `${note}\n\n${text}` : text;
          // 先等待权威投递/入队受理结果，再清空清单并脱离裁图登记，杜绝异步归档或失败窗口丢录制。
          const outcome = await deliverOrQueuePromptImpl(get, sessionId, {
            text: body,
            attachments,
            archivedMessage: translate('webRecordArchived'),
            onToast: opts?.onToast,
          });
          if (outcome !== 'sent' && outcome !== 'queued') {
            reportOutcome(outcome);
            return;
          }
          const cleared = await finalizeRecordingClear();
          if (!cleared) rememberFailedClearBatch(batchKey);
          reportOutcome(outcome, cleared);
          return;
        }
        if (get().sessions.find((m) => m.id === sessionId)?.archived) {
          const msg = translate('webRecordArchived');
          emitToast({ message: msg, kind: 'error' });
          reportOutcome('archived', false, msg);
          return;
        }
        // tochat：作为选区引用进输入框（胶囊），用户可先补一句再发 —— 激活既有 tochat 语义。
        // **必须携带完整步骤**：AnnotationSelection 的既有字段只有 instruction/url，
        // 发送时由 serializeAnnotationSelection 序列化，缺 recording 就只剩一句标题。
        // 多图全带上：只留首图会让 N-1 张裁图既丢交付、又脱离登记变孤儿。
        // 粘贴图刻意不进 attachmentPaths：Composer 发送时会把它与自身附件合并，
        // 双写会重复上送 —— 粘贴图只经 composerDrafts 回填输入框附件通道。
        const ann: AnnotationSelection = {
          id: `rec-${Date.now().toString(36)}`,
          kind: 'annotation',
          instruction: zh ? `录制: ${withShots.length} 步` : `Recording: ${withShots.length} steps`,
          url: withShots[0]?.url ?? '',
          attachmentPath: crops[0],
          attachmentPaths: crops.length ? crops : undefined,
          // 缩略图（base64 data URL）剥掉再入胶囊：选区随消息落盘，N 步缩略图会把会话
          // JSON 撑到数百 KB～MB 级；展示层一律按附件路径重新读图，不依赖这份内联副本。
          recording: withShots.map((s) => (s.thumbDataUrl ? { ...s, thumbDataUrl: undefined } : s)),
          // 证据只在主进程手上有，tochat 要等用户真正发送才序列化 —— 不随选区存就永远缺。
          // 但**明细指针不带**：选区会随会话落盘并投影到手机端，本机绝对路径在那边无意义
          // 且暴露目录结构；L2 只走「直接发送」这一条路径。
          evidence: evidence ? { ...evidence, net: undefined } : undefined,
        };
        get().addSelection(sessionId, ann);
        // 与 send 同源：等待主进程清空与裁图脱离结果后再同步清镜像；失败/超时显式告警并回拉快照。
        const cleared = await finalizeRecordingClear();
        if (!cleared) rememberFailedClearBatch(batchKey);
        // 复核弹层的意图文字与粘贴图片**追加**回输入框（非破坏性：不动用户已有
        // 草稿/胶囊/附件）：Composer 消费即清，用户可继续编辑、与其他上下文合并后再发。
        if (note || pasted.length) {
          get().appendComposerDraft(sessionId, { text: note, images: pasted });
        }
        reportOutcome('tochat', cleared);
      } finally {
        deliveringRecordings.delete(sessionId);
      }
    },

    async discardWebRecording(sessionId, tabId, epoch, opts) {
      const emitToast = opts?.onToast ?? showToast;
      if (isStaleEpoch(sessionId, epoch)) return false;
      try {
        await (epoch
          ? window.cyberslots.webRecordClear(sessionId, false, tabId, epoch)
          : tabId
            ? window.cyberslots.webRecordClear(sessionId, false, tabId)
            : window.cyberslots.webRecordClear(sessionId));
      } catch {
        emitToast({ message: translate('webRecordDiscard'), kind: 'error' });
        return false;
      }
      forgetFailedClearSession(sessionId);
      set((s) => {
        const view = s.webViews[sessionId];
        if (tabId && view?.activeTabId && tabId !== view.activeTabId) return {};
        if (epoch && view?.epoch && epoch !== view.epoch) return {};
        return { webRecordings: { ...s.webRecordings, [sessionId]: [] } };
      });
      return true;
    },

    appendComposerDraft(sessionId, payload) {
      const text = payload.text?.trim() ?? '';
      const images = (payload.images ?? []).filter((p) => !!p);
      if (!text && !images.length) return;
      set((s) => ({
        composerAppends: {
          ...s.composerAppends,
          [sessionId]: { text: text || undefined, images: images.length ? images : undefined, nonce: Date.now() },
        },
      }));
    },

    async sendExternalAnnotation(sessionId, payload) {
      if (!payload.items.length) return false;
      const meta = get().sessions.find((m) => m.id === sessionId);
      if (meta?.archived) {
        showToast({ message: translate('webAnnArchivedBlocked'), kind: 'error' });
        return false;
      }
      // 外部窗口截图一律按 external 过脱敏闸（V1.5 降级形态；截图无 key 可扫，走截图文案）。
      const ok = await gateWebSend({
        kind: 'extShots',
        n: payload.items.length,
        n2: payload.items.length + 1 + (payload.extraAttachmentPaths?.length ?? 0),
        url: payload.windowTitle,
        ownership: 'external',
        confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
      });
      // 闸上取消：返回 false 让编辑浮层保留框与指令（对齐清单合并发送「取消则保留」语义）
      if (!ok) return false;
      const selections = externalAnnotationToSelections(payload);
      // 附件序：各框裁剪图在前，整窗截图殿后（agent 先看局部再看全局），用户粘贴图收尾。
      const attachments = [
        ...payload.items.map((i) => i.attachmentPath),
        payload.fullShotPath,
        ...(payload.extraAttachmentPaths ?? []),
      ].filter((p): p is string => !!p);
      // 不进验收闭环：§5.6 复验依赖内置浏览器视图按 selector/box 重裁，
      // 任意外部窗口无法重截，登记了只会得到无法复验的待验收卡（刻意跳过 record）。
      const outcome = await deliverOrQueuePromptImpl(get, sessionId, {
        text: '',
        attachments,
        selections,
        queuedMessage: translate('webAnnQueued'),
        archivedMessage: translate('webAnnArchivedBlocked'),
      });
      return outcome === 'sent' || outcome === 'queued';
    },

    async sendWebErrorReport(sessionId, opts) {
      const emitToast = opts?.onToast ?? showToast;
      const reportOutcome = (outcome: WebPopupActionOutcome, message?: string): void => {
        opts?.onOutcome?.({ outcome, message });
      };
      if (sendingErrorReports.has(sessionId) || isStaleEpoch(sessionId, opts?.epoch)) {
        reportOutcome('cancelled');
        return false;
      }
      if (get().sessions.find((m) => m.id === sessionId)?.archived) {
        const msg = translate('inputArchived');
        emitToast({ message: msg, kind: 'error' });
        reportOutcome('archived', msg);
        return false;
      }
      sendingErrorReports.add(sessionId);
      try {
        let rep: WebErrorReport | null = null;
        try {
          rep = opts?.epoch
            ? await window.cyberslots.webErrorReport(sessionId, opts.tabId, opts.epoch)
            : opts?.tabId
              ? await window.cyberslots.webErrorReport(sessionId, opts.tabId)
              : await window.cyberslots.webErrorReport(sessionId);
        } catch {
          const msg = translate('webErrReviewLoadFailed');
          emitToast({ message: msg, kind: 'error' });
          reportOutcome('failed', msg);
          return false;
        }
        if (opts?.shouldAbort?.() || isStaleEpoch(sessionId, opts?.epoch)) {
          reportOutcome('cancelled');
          return false;
        }
        if (!rep || (!rep.consoleErrors.length && !rep.netErrors.length)) {
          const msg = translate('webErrReviewEmpty');
          emitToast({ message: msg, kind: 'warn' });
          reportOutcome('failed', msg);
          return false;
        }
        // 工程环境先过脱敏确认闸：报错串里的 key=value 形态扫一遍敏感 key。
        const ok = await gateWebSend({
          sessionId,
          kind: 'errorReport',
          n: rep.consoleErrors.length,
          n2: rep.netErrors.length,
          url: rep.url,
          ownership: rep.ownership,
          confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
          hits: scanTextSensitive([...rep.consoleErrors, ...rep.netErrors]),
          ...(opts?.actionRequestId ? { actionRequestId: opts.actionRequestId } : {}),
        });
        if (!ok || opts?.shouldAbort?.() || isStaleEpoch(sessionId, opts?.epoch)) {
          reportOutcome('cancelled');
          return false;
        }
        const reportText = buildWebErrorReportMessage(rep, get().settings?.language !== 'en');
        const note = opts?.note?.trim() ?? '';
        const text = note ? `${note}\n\n${reportText}` : reportText;
        const attachments = (opts?.attachments ?? []).filter((p): p is string => !!p);
        // 统一走 deliverOrQueuePromptImpl：归档阻止；运行/等待/在途/回退/已有排队入队并提示；空闲直发。
        const outcome = await deliverOrQueuePromptImpl(get, sessionId, {
          text,
          attachments,
          onToast: opts?.onToast,
        });
        reportOutcome(outcome);
        if (outcome !== 'sent' && outcome !== 'queued') return false;
        // 验收闭环（§5.6）：报错反馈同属批注类批次（无图条目，只参与回合归因/待验收转换）。
        useWebAcceptStore.getState().recordErrorReport(sessionId, rep);
        return true;
      } finally {
        sendingErrorReports.delete(sessionId);
      }
    },

    async sendWebDebugReport(sessionId, payload, opts) {
      const emitToast = opts?.onToast ?? showToast;
      if (sendingDebugReports.has(sessionId) || isStaleEpoch(sessionId, payload.epoch)) {
        return 'cancelled';
      }
      if (get().sessions.find((m) => m.id === sessionId)?.archived) {
        emitToast({ message: translate('inputArchived'), kind: 'error' });
        return 'archived';
      }
      sendingDebugReports.add(sessionId);
      try {
        const ok = await gateWebSend({
          sessionId,
          kind: payload.kind,
          n: payload.n,
          url: payload.url,
          ownership: payload.ownership,
          confirmEnabled: get().settings?.browser.envAnnotateConfirm !== false,
          hits: payload.hits,
          ...(opts?.actionRequestId ? { actionRequestId: opts.actionRequestId } : {}),
        });
        if (!ok || payload.shouldAbort?.() || isStaleEpoch(sessionId, payload.epoch)) {
          return 'cancelled';
        }
        return await deliverOrQueuePromptImpl(get, sessionId, {
          text: payload.text,
          attachments: payload.attachments,
          webDebugCard: payload.webDebugCard,
          onToast: opts?.onToast,
        });
      } finally {
        sendingDebugReports.delete(sessionId);
      }
    },
  };
}
