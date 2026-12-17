/**
 * PopupBottomWorkbench — 弹出窗底部停靠工作台（调试与下载互斥显示，各自独立关闭、调节高度）。
 * 切换到 Downloads 时 Debug 仅隐藏保活，关闭整个底部工作区才卸载并释放采集租约。
 */

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Bug, X } from 'lucide-react';

import { useWorkbenchEsc } from '../web/host/WebWorkbenchHost';
import WebDebugDrawer from '../components/WebDebugDrawer';
import WebDownloadDrawer from '../components/WebDownloadDrawer';
import type {
  PopupBottomPanel,
  PopupBottomPanelState,
  PopupLang,
  PopupWorkbenchController,
} from './popupWorkbenchState';

const PANEL_COPY: Record<PopupLang, { debug: string; downloads: string; closeDebug: string; resize: string }> = {
  zh: { debug: '调试', downloads: '下载', closeDebug: '关闭调试面板', resize: '调整面板高度' },
  en: { debug: 'Debug', downloads: 'Downloads', closeDebug: 'Close debug panel', resize: 'Resize panel' },
};

/** 在 `<WebDebugDrawer>` 之前挂载，确保先压入 LIFO 栈底——打开中的 compose/更多浮层恒先消费 Esc。 */
function BottomPanelEscSentinel({ active, onClose }: { active: boolean; onClose: () => void }): null {
  useWorkbenchEsc(active, onClose);
  return null;
}

export function PopupBottomWorkbench({
  controller,
  sessionId,
  lang,
  panels,
  debugHasError,
}: {
  controller: PopupWorkbenchController;
  sessionId: string;
  lang: PopupLang;
  panels: Record<PopupBottomPanel, PopupBottomPanelState>;
  debugHasError: boolean;
}): JSX.Element {
  const copy = PANEL_COPY[lang];
  const [debugMounted, setDebugMounted] = useState(() => panels.debug.open);
  const dragRef = useRef<{
    panel: PopupBottomPanel;
    startY: number;
    startH: number;
    pointerId: number;
  } | null>(null);

  useEffect(() => {
    if (panels.debug.open) setDebugMounted(true);
  }, [panels.debug.open]);

  const beginDrag = (panel: PopupBottomPanel, fallbackHeight: number) => (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    const measured = e.currentTarget.parentElement?.getBoundingClientRect().height ?? 0;
    dragRef.current = {
      panel,
      startY: e.clientY,
      startH: measured > 0 ? measured : fallbackHeight,
      pointerId: e.pointerId,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch { /* test env */ }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    controller.setBottomPanelHeightCss(d.panel, d.startH + (d.startY - e.clientY));
  };

  const endDrag = (): void => {
    dragRef.current = null;
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-bg-panel">
      {panels.downloads.open && (
        <section
          key="downloads"
          data-bottom-panel="downloads"
          role="region"
          aria-label={copy.downloads}
          className="relative flex min-h-0 shrink flex-col"
          style={{ height: panels.downloads.heightCss }}
        >
          <div
            className="group/drag absolute left-0 right-0 top-0 z-20 flex h-1.5 cursor-ns-resize items-center justify-center"
            aria-label={`${copy.resize}: ${copy.downloads}`}
            onPointerDown={beginDrag('downloads', panels.downloads.heightCss)}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <div className="h-0.5 w-10 rounded-full bg-transparent transition-colors group-hover/drag:bg-accent/40" />
          </div>
          <BottomPanelEscSentinel active onClose={() => controller.closeBottomPanel('downloads')} />
          <WebDownloadDrawer
            sessionId={sessionId}
            dockedInTray
            onClose={() => controller.closeBottomPanel('downloads')}
          />
        </section>
      )}

      {(debugMounted || panels.debug.open) && (
        <section
          key="debug"
          data-bottom-panel="debug"
          role="region"
          aria-label={copy.debug}
          hidden={!panels.debug.open}
          className={panels.debug.open ? 'relative flex min-h-0 shrink flex-col' : 'hidden'}
          style={{ height: panels.debug.heightCss }}
        >
          <div
            className="group/drag absolute left-0 right-0 top-0 z-20 flex h-1.5 cursor-ns-resize items-center justify-center"
            aria-label={`${copy.resize}: ${copy.debug}`}
            onPointerDown={beginDrag('debug', panels.debug.heightCss)}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <div className="h-0.5 w-10 rounded-full bg-transparent transition-colors group-hover/drag:bg-accent/40" />
          </div>
          <BottomPanelEscSentinel active={panels.debug.open} onClose={() => controller.closeBottomPanel('debug')} />
          <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-line/70 px-2.5">
            <Bug size={12} className="text-accent" />
            <span className="text-[11px] font-medium text-ink">{copy.debug}</span>
            {debugHasError && <span className="h-1.5 w-1.5 rounded-full bg-err" />}
            <div className="flex-1" />
            <button
              type="button"
              aria-label={copy.closeDebug}
              className="flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
              onClick={() => controller.closeBottomPanel('debug')}
            >
              <X size={13} />
            </button>
          </div>
          <WebDebugDrawer sessionId={sessionId} dockedInTray hiddenInTray={!panels.debug.open} />
        </section>
      )}
    </div>
  );
}
