/**
 * webFreezeFrame — 主窗内置浏览器 airspace 隐藏前的瞬时冻帧截图兜底。
 *
 * 背景：主窗浮层 / 下拉菜单覆盖右侧 dock `WebContentsView` 时，因原生视图恒在
 * HTML DOM 之上，视图必须归零隐藏（airspace）。若直接归零，用户看到的是「网页已
 * 暂时隐藏」的空白块。本模块在隐藏前一刻用 `webContents.capturePage()` 抓一帧
 * 内存静态图回传渲染层作变暗背景，随后立即 `setBounds(OFF)`。
 *
 * 红线：
 *  - 截图仅存内存并直返渲染层展示，**绝不落盘、绝不进日志**；
 *  - 严格设短超时（120ms，守在 `ipc.default` 150ms 预算内），黑屏/异常/超时时
 *    一律仍先保证视图归零再返回 `null`，渲染层优雅退回既有文字提示；
 *  - 序列号 `freezeSeq` 防竞态：若捕获期间用户已关闭浮层（恢复可见）、弹出或
 *    切 tab，旧捕获回包绝不反手把已恢复的视图重新归零。
 */

import type { BrowserWindow } from 'electron';

import { withTimeout } from '../util/async';
import type { WebGroup, WebTab } from './webBrowserTypes';

export const FREEZE_CAPTURE_TIMEOUT_MS = 120;
export const FREEZE_JPEG_QUALITY = 80;
const FREEZE_FALLBACK_QUALITY = 55;
/** 单次 IPC 响应字符串长度软上限（对应 UTF-16 < 440KB，避开 512KB 预算告警）。 */
const FREEZE_MAX_BASE64_CHARS = 220_000;

export function bumpFreezeSeq(group: WebGroup | undefined): void {
  if (group) group.freezeSeq = (group.freezeSeq ?? 0) + 1;
}

export interface FreezeFrameCaptureDeps {
  group: WebGroup | undefined;
  win: BrowserWindow | null;
  activeTab: (g: WebGroup) => WebTab;
  hideView: () => void;
  timeoutMs?: number;
}

function encodeFreezeImage(img: Electron.NativeImage): string | null {
  if (img.isEmpty()) return null;
  const primary = img.toJPEG(FREEZE_JPEG_QUALITY);
  if (!primary || primary.length === 0) return null;
  let b64 = primary.toString('base64');
  if (b64.length > FREEZE_MAX_BASE64_CHARS) {
    const compact = img.toJPEG(FREEZE_FALLBACK_QUALITY);
    if (compact && compact.length > 0) {
      const compactB64 = compact.toString('base64');
      if (compactB64.length < b64.length) b64 = compactB64;
    }
  }
  if (b64.length > FREEZE_MAX_BASE64_CHARS) return null;
  return `data:image/jpeg;base64,${b64}`;
}

export async function captureFreezeFrameAndHide(deps: FreezeFrameCaptureDeps): Promise<string | null> {
  const { group: g, win, activeTab, hideView, timeoutMs = FREEZE_CAPTURE_TIMEOUT_MS } = deps;
  if (!g) return null;
  if (g.popped || !g.visible) {
    bumpFreezeSeq(g);
    hideView();
    return null;
  }
  if (
    !win ||
    win.isDestroyed() ||
    (typeof win.isVisible === 'function' && !win.isVisible()) ||
    (typeof win.isMinimized === 'function' && win.isMinimized())
  ) {
    bumpFreezeSeq(g);
    hideView();
    return null;
  }
  const tab = activeTab(g);
  const view = tab?.view;
  if (!tab || tab.dead || tab.frozen || !view || (tab.status !== 'ready' && tab.status !== 'loading')) {
    bumpFreezeSeq(g);
    hideView();
    return null;
  }
  const bounds = typeof view.getBounds === 'function' ? view.getBounds() : null;
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    bumpFreezeSeq(g);
    hideView();
    return null;
  }
  const wc = view.webContents;
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) || typeof wc.capturePage !== 'function') {
    bumpFreezeSeq(g);
    hideView();
    return null;
  }

  const seq = (g.freezeSeq ?? 0) + 1;
  g.freezeSeq = seq;
  const captureTabId = tab.id;
  const captureEpoch = g.epoch;

  try {
    const img = await withTimeout(
      Promise.resolve(wc.capturePage()),
      timeoutMs,
      'FREEZE_CAPTURE_TIMEOUT',
    );
    if (g.freezeSeq !== seq || g.popped || g.epoch !== captureEpoch || activeTab(g)?.id !== captureTabId) {
      return null;
    }
    hideView();
    return img ? encodeFreezeImage(img) : null;
  } catch {
    if (g.freezeSeq === seq && !g.popped && g.epoch === captureEpoch) {
      hideView();
    }
    return null;
  }
}
