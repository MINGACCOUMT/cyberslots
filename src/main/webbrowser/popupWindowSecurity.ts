/**
 * popupWindowSecurity — 弹出窗导航守卫、缩放投影载荷与挂接定时器生命周期收口。
 *
 * 独立于 WebBrowserService 以免触及单文件分支预算上限（arch-budget-guard）：
 *  1. 阻断弹出窗 WebContents 意外导航到远端或非 popup.html 本地 URL（防 preload 越权暴露）；
 *  2. 收口 popup 缩放+内容区 DIP 尺寸广播载荷（驱动前端布局与主进程同口径重排）；
 *  3. 管理 `did-finish-load` / 800ms 兜底定时器与 `scheduleFit` 句柄，确保 `popIn/closed` 彻底取消。
 */

import { shell, type BrowserWindow, type WebContentsView } from 'electron';
import { pathToFileURL } from 'node:url';

import type { WebPopupZoomState } from '../../shared/webBrowser';
import { log } from '../log/logger';
import { redactUrlForTool } from '../util/urlRedact';
import { safePopupZoom } from './popupLayout';

export interface PopupGuardOpts {
  rendererUrl?: string;
  popupHtmlPath: string;
  openExternal?: (url: string) => void;
}

export function isAllowedPopupNavUrl(rawUrl: string, opts: PopupGuardOpts): boolean {
  try {
    const target = new URL(rawUrl);
    if (opts.rendererUrl) {
      const base = new URL(opts.rendererUrl);
      return target.origin === base.origin && target.pathname.endsWith('/popup.html');
    }
    const expected = pathToFileURL(opts.popupHtmlPath);
    return target.protocol === 'file:' && target.host === expected.host && target.pathname === expected.pathname;
  } catch {
    return false;
  }
}

export function isAllowedProbeUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function probeAllowedUrl(
  rawUrl: string,
  fetchFn: (url: string, init: { method: string; signal: AbortSignal }) => Promise<{ status: number }>,
): Promise<boolean> {
  if (!isAllowedProbeUrl(rawUrl)) return false;
  try {
    const res = await fetchFn(rawUrl, { method: 'HEAD', signal: AbortSignal.timeout(1500) });
    return res.status < 500;
  } catch {
    return false;
  }
}

export function attachPopupNavigationGuards(popup: BrowserWindow, opts: PopupGuardOpts): void {
  const openExt = opts.openExternal ?? ((url: string) => { void shell.openExternal(url); });
  const wc = popup.webContents;
  try {
    wc.on('will-navigate', (details) => {
      if (isAllowedPopupNavUrl(details.url, opts)) return;
      details.preventDefault();
      if (/^https?:\/\//i.test(details.url)) openExt(details.url);
      log.warn('web.popup', 'blocked popup mainframe navigation', { url: redactUrlForTool(details.url) });
    });
    wc.on('will-frame-navigate', (details) => {
      if (details.isMainFrame && isAllowedPopupNavUrl(details.url, opts)) return;
      details.preventDefault();
      log.warn('web.popup', 'blocked popup frame navigation', { mainFrame: details.isMainFrame });
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) openExt(url);
      return { action: 'deny' };
    });
  } catch { /* test doubles may omit WebContents navigation hooks */ }
}

export function buildPopupZoomPayload(popup: BrowserWindow): WebPopupZoomState | null {
  if (popup.isDestroyed()) return null;
  const b = popup.getContentBounds();
  return {
    zoom: safePopupZoom(popup),
    contentWidthDip: b.width,
    contentHeightDip: b.height,
  };
}

export function sendPopupZoomOnReady(
  popup: BrowserWindow,
  send: (popup: BrowserWindow, payload: WebPopupZoomState) => void,
): void {
  const payload = buildPopupZoomPayload(popup);
  if (payload) send(popup, payload);
}

const pendingPopups = new WeakSet<object>();

export function markPopupPending(popup: object): void {
  pendingPopups.add(popup);
}

export function markPopupReady(popup: object): void {
  pendingPopups.delete(popup);
}

export function isPopupReady(popup: { isDestroyed(): boolean } | null | undefined): boolean {
  return Boolean(popup && !popup.isDestroyed() && !pendingPopups.has(popup));
}

export function attachPopupActiveViewOnReady(
  popup: BrowserWindow,
  activeView: WebContentsView | null | undefined,
  attachChild: (host: BrowserWindow, view: WebContentsView) => void,
  fit: () => void,
  opts?: { isFallback?: boolean; onFailed?: (err: unknown) => void },
): boolean {
  markPopupReady(popup);
  if (!activeView) return true;
  try {
    attachChild(popup, activeView);
    fit();
    return true;
  } catch (err) {
    log.warn('web.pop', 'attach popup active view failed', { fallback: opts?.isFallback === true }, err);
    if (opts?.isFallback) opts.onFailed?.(err);
    return false;
  }
}

export function showAndMaximizePopup(popup: BrowserWindow): void {
  if (popup.isDestroyed()) return;
  popup.show();
  // 固定每次弹出自动最大化（铺满工作区并保留顶栏与任务栏；用户可手动还原回正常尺寸）。
  if (!popup.isMaximized()) popup.maximize();
}

interface PopupCleanupRecord {
  timers: Set<ReturnType<typeof setTimeout>>;
  cleanups: Set<() => void>;
}

const popupCleanups = new WeakMap<object, PopupCleanupRecord>();

function recordFor(popup: object): PopupCleanupRecord {
  let rec = popupCleanups.get(popup);
  if (!rec) {
    rec = { timers: new Set(), cleanups: new Set() };
    popupCleanups.set(popup, rec);
  }
  return rec;
}

export function trackPopupTimer(popup: object, timer: ReturnType<typeof setTimeout>): void {
  timer.unref?.();
  recordFor(popup).timers.add(timer);
}

export function untrackPopupTimer(popup: object, timer: ReturnType<typeof setTimeout> | null): void {
  if (!timer) return;
  clearTimeout(timer);
  popupCleanups.get(popup)?.timers.delete(timer);
}

export function addPopupCleanup(popup: object, fn: () => void): void {
  recordFor(popup).cleanups.add(fn);
}

export function cleanupPopupLifecycle(popup: object | null | undefined): void {
  if (!popup) return;
  pendingPopups.delete(popup);
  const rec = popupCleanups.get(popup);
  if (!rec) return;
  for (const t of rec.timers) clearTimeout(t);
  rec.timers.clear();
  for (const fn of rec.cleanups) {
    try { fn(); } catch { /* ignore */ }
  }
  rec.cleanups.clear();
  popupCleanups.delete(popup);
}

const popupCssZoom = new WeakMap<BrowserWindow, number>();

export function syncPopupChromeVars(popup: BrowserWindow, zoom: number): void {
  if (process.platform !== 'darwin' || popup.isDestroyed() || popupCssZoom.get(popup) === zoom) return;
  popupCssZoom.set(popup, zoom);
  void popup.webContents
    .executeJavaScript(`document.documentElement.style.setProperty('--cs-zoom', '${zoom}')`)
    .catch(() => undefined);
}

export function syncPopupChromeOnLoad(popup: BrowserWindow, fallbackZoom: number): void {
  popupCssZoom.delete(popup);
  let z = fallbackZoom;
  try {
    z = popup.webContents.getZoomFactor() || z;
  } catch {
    /* ignore */
  }
  syncPopupChromeVars(popup, z);
}

export function attachPopupFullscreenSync(popup: BrowserWindow): void {
  if (process.platform !== 'darwin') return;
  const syncPopupFullscreen = (fullscreen: boolean): void => {
    if (popup.isDestroyed()) return;
    void popup.webContents
      .executeJavaScript(`document.documentElement.classList.toggle('is-fullscreen', ${fullscreen ? 'true' : 'false'})`)
      .catch(() => undefined);
  };
  popup.webContents.on('did-finish-load', () => syncPopupFullscreen(popup.isFullScreen()));
  popup.on('enter-full-screen', () => syncPopupFullscreen(true));
  popup.on('leave-full-screen', () => syncPopupFullscreen(false));
}

export function isLivePopup(popup: BrowserWindow | null | undefined): popup is BrowserWindow {
  return Boolean(popup && !popup.isDestroyed() && !popup.isMinimized?.());
}

export function isLiveReadyPopup(popup: BrowserWindow | null | undefined): popup is BrowserWindow {
  return isLivePopup(popup) && isPopupReady(popup);
}
