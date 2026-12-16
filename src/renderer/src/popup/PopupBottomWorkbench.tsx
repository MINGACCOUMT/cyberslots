/**
 * PopupBottomWorkbench — 弹出窗底部停靠工作台（「调试 / 下载」互斥页签 + 统一拖柄调节高度）。
 *
 * 切页签时保留 `WebDebugDrawer` 挂载态（`hiddenInTray`），保持筛选/compose 草稿/采集流不断，
 * 关闭整条底栏才卸载并释放 `webDebugWatch` 租约。
 */

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Bug, Download, X } from 'lucide-react';

import { useWorkbenchEsc } from '../web/host/WebWorkbenchHost';
import WebDebugDrawer from '../components/WebDebugDrawer';
import WebDownloadDrawer from '../components/WebDownloadDrawer';
import type { PopupBottomTab, PopupLang, PopupWorkbenchController } from './popupWorkbenchState';

const TRAY_COPY: Record<PopupLang, { debug: string; downloads: string; close: string }> = {
  zh: { debug: '调试', downloads: '下载', close: '关闭底部栏' },
  en: { debug: 'Debug', downloads: 'Downloads', close: 'Close tray' },
};

/** 在 `<WebDebugDrawer>` 之前挂载，确保先压入 LIFO 栈底——打开中的 compose/更多浮层恒先消费 Esc。 */
function BottomTrayEscSentinel({ active, onClose }: { active: boolean; onClose: () => void }): null {
  useWorkbenchEsc(active, onClose);
  return null;
}

export function PopupBottomWorkbench({
  controller,
  sessionId,
  lang,
  activeTab,
  heightCss,
  debugHasError,
  downloadActiveCount,
  downloadUnreadCount,
}: {
  controller: PopupWorkbenchController;
  sessionId: string;
  lang: PopupLang;
  activeTab: Exclude<PopupBottomTab, null>;
  heightCss: number;
  debugHasError: boolean;
  downloadActiveCount: number;
  downloadUnreadCount: number;
}): JSX.Element {
  const copy = TRAY_COPY[lang];
  const [debugMounted, setDebugMounted] = useState(() => activeTab === 'debug');
  const dragRef = useRef<{ startY: number; startH: number; pointerId: number } | null>(null);

  useEffect(() => {
    if (activeTab === 'debug') setDebugMounted(true);
  }, [activeTab]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragRef.current = { startY: e.clientY, startH: heightCss, pointerId: e.pointerId };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch { /* test env */ }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    controller.setBottomHeightCss(d.startH + (d.startY - e.clientY));
  };

  const endDrag = (): void => {
    dragRef.current = null;
  };

  const tabBtnCls = (on: boolean): string =>
    `inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium transition ${
      on ? 'bg-accent/15 text-accent' : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
    }`;

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-bg-panel" role="region">
      <div
        className="group/drag absolute left-0 right-0 top-0 z-20 flex h-1.5 cursor-ns-resize items-center justify-center"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div className="h-0.5 w-10 rounded-full bg-transparent transition-colors group-hover/drag:bg-accent/40" />
      </div>

      <div className="flex shrink-0 items-center gap-1 border-b border-line/70 px-2.5 py-1">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'debug'}
          className={tabBtnCls(activeTab === 'debug')}
          onClick={() => controller.openBottomTab('debug')}
        >
          <Bug size={12} />
          <span>{copy.debug}</span>
          {debugHasError && <span className="h-1.5 w-1.5 rounded-full bg-err" />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'downloads'}
          className={tabBtnCls(activeTab === 'downloads')}
          onClick={() => controller.openBottomTab('downloads')}
        >
          <Download size={12} />
          <span>{copy.downloads}</span>
          {(downloadActiveCount > 0 || downloadUnreadCount > 0) && (
            <span className="rounded-full bg-accent/15 px-1.5 font-mono text-[10px] tabular-nums text-accent">
              {downloadActiveCount > 0 ? downloadActiveCount : downloadUnreadCount}
            </span>
          )}
        </button>
        <div className="flex-1" />
        <button
          type="button"
          aria-label={copy.close}
          className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          onClick={() => controller.closeBottomTray()}
        >
          <X size={13} />
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <BottomTrayEscSentinel active onClose={() => controller.closeBottomTray()} />
        {debugMounted && (
          <WebDebugDrawer
            sessionId={sessionId}
            dockedInTray
            hiddenInTray={activeTab !== 'debug'}
          />
        )}
        {activeTab === 'downloads' && (
          <WebDownloadDrawer
            sessionId={sessionId}
            dockedInTray
            onClose={() => controller.closeBottomTray()}
          />
        )}
      </div>
    </div>
  );
}
