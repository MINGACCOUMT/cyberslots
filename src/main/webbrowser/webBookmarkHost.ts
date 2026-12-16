/**
 * WebBookmarkHost — 主进程书签领域宿主（从 WebBrowserService 拆出，守住主服务分支预算）。
 *
 * 职责：
 *   1. 封装书签 CRUD / 文件夹 CRUD / 移动 / 显示状态切换，并在成功/导入后广播全端快照
 *   2. 全部打开（openAll）按 tabLimit 限流建 tab，仅允许严格 http(s) URL
 *   3. HTML Netscape 书签导入/导出系统文件弹窗与读写
 *   4. Popup 窗书签原生菜单（Menu.popup，绕过 WCV airspace）与叠加层显隐切换
 */
import { clipboard, dialog, Menu, type BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { exportBookmarksHtml } from '../../shared/bookmarks';
import {
  WEB_BOOKMARK_ROOT_OTHER,
  type WebBookmark,
  WebBookmarkCreateInput,
  WebBookmarkFolderCreateInput,
  WebBookmarkFolderUpdateInput,
  WebBookmarkHtmlExportResult,
  WebBookmarkHtmlImportResult,
  WebBookmarkMoveInput,
  WebBookmarkMutationResult,
  WebBookmarkSnapshot,
  WebBookmarkUpdateInput,
  WebPopupBookmarkAction,
  WebPopupBookmarkMenuRequest,
  WebShortcutEvent,
  WebTabOpenResult,
} from '../../shared/webBrowser';
import { collectBookmarkUrlsInFolder, normalizeStrictHttpUrl } from '../../shared/bookmarks';
import { log } from '../log/logger';
import { cssPxToDipLength } from '../windowPlacement';
import {
  addBookmark,
  createBookmark,
  createBookmarkFolder,
  deleteBookmark,
  deleteBookmarkFolder,
  getBookmarkSnapshot,
  importBookmarksFromHtml,
  isBookmarksBarVisible,
  listBookmarks,
  moveBookmarkNode,
  readFileBoundedUtf8,
  removeBookmark,
  setBookmarksBarVisible,
  updateBookmark,
  updateBookmarkFolder,
} from './bookmarks';
import {
  buildPopupBookmarkMenuSpec,
  toElectronBookmarkMenuTemplate,
  type WebBookmarkMenuSpecAction,
} from './webBookmarkMenu';
import { POPUP_BOOKMARKS_BAR_H, type WebGroup, type WebTab } from './webBrowserTypes';

export interface WebBookmarkHostDeps {
  getWin: () => BrowserWindow | null;
  getGroup: (sessionId: string) => WebGroup | undefined;
  activeTab: (g: WebGroup) => WebTab;
  allGroups: () => Iterable<WebGroup>;
  tabLimit: () => number;
  navigateTab: (sessionId: string, url: string, root?: string) => unknown;
  tabNew: (sessionId: string, url?: string) => WebTabOpenResult;
  fitPopup: (g: WebGroup) => void;
  setPopupOverlay: (g: WebGroup, open: boolean, reason?: 'permission' | 'bookmarks') => void;
  lang: () => 'zh' | 'en';
  sendMainChanged: (snapshot: WebBookmarkSnapshot) => void;
  sendPopupChanged: (popup: BrowserWindow, snapshot: WebBookmarkSnapshot) => void;
  sendPopupAction: (popup: BrowserWindow, action: WebPopupBookmarkAction) => void;
  sendPopupShortcut: (popup: BrowserWindow, evt: WebShortcutEvent) => void;
}

const MAX_HTML_IMPORT_BYTES = 16 * 1024 * 1024;
const POPUP_HOSTED_SHORTCUTS = new Set<string>([
  'addressbar',
  'bookmark-add',
  'bookmark-bar-toggle',
  'bookmark-manager',
  'record-review',
]);

/** 多来源持有 popupOverlay 状态：仅当所有浮层来源均关闭时才将 WCV 恢复可见。 */
export function applyPopupOverlayReason(
  g: WebGroup,
  reason: 'permission' | 'bookmarks',
  open: boolean,
): boolean {
  const reasons = (g.popupOverlayReasons ??= new Set());
  if (open) reasons.add(reason);
  else reasons.delete(reason);
  return reasons.size > 0;
}

export class WebBookmarkHost {
  constructor(private readonly deps: WebBookmarkHostDeps) {}

  broadcastSnapshot(snapshot = getBookmarkSnapshot()): void {
    this.deps.sendMainChanged(snapshot);
    for (const g of this.deps.allGroups()) {
      if (g.popped && g.popup && !g.popup.isDestroyed()) {
        this.deps.sendPopupChanged(g.popup, snapshot);
      }
    }
  }

  snapshot(): WebBookmarkSnapshot {
    return getBookmarkSnapshot();
  }

  listLegacy(): WebBookmark[] {
    return listBookmarks();
  }

  addLegacy(url: string, title: string): WebBookmark[] {
    const next = addBookmark(url, title);
    this.broadcastSnapshot();
    return next;
  }

  removeLegacy(id: string): WebBookmark[] {
    const next = removeBookmark(id);
    this.broadcastSnapshot();
    return next;
  }

  routeShortcut(
    g: WebGroup,
    channel: string,
    payload: unknown,
    mainSend: (ch: string, pl: unknown) => void,
  ): void {
    const evt = payload as Partial<WebShortcutEvent> | undefined;
    if (evt?.key && POPUP_HOSTED_SHORTCUTS.has(evt.key) && g.popped && g.popup && !g.popup.isDestroyed()) {
      this.deps.sendPopupShortcut(g.popup, evt as WebShortcutEvent);
      return;
    }
    mainSend(channel, payload);
  }

  popupBarExtraCssHeight(): number {
    try {
      return isBookmarksBarVisible() ? POPUP_BOOKMARKS_BAR_H : 0;
    } catch {
      return 0;
    }
  }

  create(input: WebBookmarkCreateInput): WebBookmarkMutationResult {
    const res = createBookmark(input);
    if (res.ok) this.broadcastSnapshot(res.snapshot);
    return res;
  }

  update(input: WebBookmarkUpdateInput): WebBookmarkMutationResult {
    const res = updateBookmark(input);
    if (res.ok) this.broadcastSnapshot(res.snapshot);
    return res;
  }

  remove(id: string): WebBookmarkMutationResult {
    const res = deleteBookmark(id);
    if (res.ok) this.broadcastSnapshot(res.snapshot);
    return res;
  }

  createFolder(input: WebBookmarkFolderCreateInput): WebBookmarkMutationResult {
    const res = createBookmarkFolder(input);
    if (res.ok) this.broadcastSnapshot(res.snapshot);
    return res;
  }

  updateFolder(input: WebBookmarkFolderUpdateInput): WebBookmarkMutationResult {
    const res = updateBookmarkFolder(input);
    if (res.ok) this.broadcastSnapshot(res.snapshot);
    return res;
  }

  removeFolder(id: string): WebBookmarkMutationResult {
    const res = deleteBookmarkFolder(id);
    if (res.ok) this.broadcastSnapshot(res.snapshot);
    return res;
  }

  move(input: WebBookmarkMoveInput): WebBookmarkMutationResult {
    const res = moveBookmarkNode(input);
    if (res.ok) this.broadcastSnapshot(res.snapshot);
    return res;
  }

  setBarVisible(visible: boolean): WebBookmarkSnapshot {
    const snap = setBookmarksBarVisible(visible);
    if (snap.error) return snap;
    for (const g of this.deps.allGroups()) {
      if (g.popped && g.popup && !g.popup.isDestroyed()) {
        this.deps.fitPopup(g);
      }
    }
    this.broadcastSnapshot(snap);
    return snap;
  }

  openAll(sessionId: string, folderId: string, root = ''): { opened: number; total: number } {
    const snap = getBookmarkSnapshot();
    const rawUrls = collectBookmarkUrlsInFolder(snap.entries, snap.folders, folderId, true);
    const urls = rawUrls
      .map((u) => normalizeStrictHttpUrl(u))
      .filter((u): u is string => u !== null);
    if (urls.length === 0) return { opened: 0, total: 0 };

    const g = this.deps.getGroup(sessionId);
    let opened = 0;
    let startIndex = 0;
    if (!g) {
      this.deps.navigateTab(sessionId, urls[0]!, root);
      opened = 1;
      startIndex = 1;
    }
    for (let i = startIndex; i < urls.length; i++) {
      const ack = this.deps.tabNew(sessionId, urls[i]!);
      if (!ack.ok) break;
      opened++;
    }
    log.info('web.bookmark', 'open all in tabs', { sessionId, folderId, opened, total: urls.length });
    return { opened, total: urls.length };
  }

  async exportHtml(parent?: BrowserWindow | null): Promise<WebBookmarkHtmlExportResult> {
    const current = getBookmarkSnapshot();
    if (current.locked) {
      return { ok: false, error: 'locked' };
    }
    const lang = this.deps.lang();
    const hostWin = parent && !parent.isDestroyed() ? parent : this.deps.getWin();
    const saveOpts: Electron.SaveDialogOptions = {
      title: lang === 'en' ? 'Export bookmarks' : '导出书签',
      defaultPath: 'cyberslots-bookmarks.html',
      filters: [{ name: 'HTML', extensions: ['html', 'htm'] }],
    };
    try {
      const res = hostWin && !hostWin.isDestroyed()
        ? await dialog.showSaveDialog(hostWin, saveOpts)
        : await dialog.showSaveDialog(saveOpts);
      if (res.canceled || !res.filePath) {
        return { ok: false, canceled: true };
      }
      const exportSnap = getBookmarkSnapshot();
      if (exportSnap.locked) {
        return { ok: false, error: 'locked' };
      }
      const html = exportBookmarksHtml(exportSnap.entries, exportSnap.folders, {
        bar: lang === 'en' ? 'Bookmarks bar' : '书签栏',
        other: lang === 'en' ? 'Other bookmarks' : '其他书签',
      });
      await writeFile(res.filePath, html, 'utf-8');
      log.info('web.bookmark', 'exported html', { count: exportSnap.entries.length });
      return { ok: true, count: exportSnap.entries.length };
    } catch (err) {
      log.warn('web.bookmark', 'html export failed', undefined, err);
      return { ok: false, error: 'write-failed' };
    }
  }

  async importHtml(parent?: BrowserWindow | null): Promise<WebBookmarkHtmlImportResult> {
    const lang = this.deps.lang();
    const hostWin = parent && !parent.isDestroyed() ? parent : this.deps.getWin();
    const openOpts: Electron.OpenDialogOptions = {
      title: lang === 'en' ? 'Import bookmarks' : '导入书签',
      properties: ['openFile'],
      filters: [{ name: 'HTML', extensions: ['html', 'htm'] }],
    };
    try {
      const res = hostWin && !hostWin.isDestroyed()
        ? await dialog.showOpenDialog(hostWin, openOpts)
        : await dialog.showOpenDialog(openOpts);
      if (res.canceled || res.filePaths.length === 0) {
        return { ok: false, added: 0, canceled: true, snapshot: getBookmarkSnapshot() };
      }
      const readRes = await readFileBoundedUtf8(res.filePaths[0]!, MAX_HTML_IMPORT_BYTES);
      if (!readRes.ok) {
        log.warn('web.bookmark', 'html import read rejected', { error: readRes.error });
        return { ok: false, error: readRes.error, added: 0, snapshot: getBookmarkSnapshot() };
      }
      const imported = importBookmarksFromHtml(readRes.content, WEB_BOOKMARK_ROOT_OTHER);
      if (imported.ok && imported.added > 0) this.broadcastSnapshot(imported.snapshot);
      log.info('web.bookmark', 'imported html', { added: imported.added, ok: imported.ok });
      return {
        ok: imported.ok,
        ...(imported.error ? { error: imported.error } : {}),
        added: imported.added,
        snapshot: imported.snapshot,
      };
    } catch (err) {
      log.warn('web.bookmark', 'html import failed', undefined, err);
      return { ok: false, error: 'read-failed', added: 0, snapshot: getBookmarkSnapshot() };
    }
  }

  setOverlay(sessionId: string, open: boolean): void {
    const g = this.deps.getGroup(sessionId);
    if (!g) return;
    this.deps.setPopupOverlay(g, open, 'bookmarks');
  }

  popupMenu(req: WebPopupBookmarkMenuRequest): void {
    const g = this.deps.getGroup(req.sessionId);
    const popup = g?.popup;
    if (!g || !g.popped || !popup || popup.isDestroyed()) return;
    const tab = this.deps.activeTab(g);
    const snap = getBookmarkSnapshot();
    const spec = buildPopupBookmarkMenuSpec({
      request: req,
      snapshot: snap,
      lang: this.deps.lang(),
      canOpenInTab: g.tabs.length < this.deps.tabLimit(),
      pageUrl: tab.url || undefined,
      pageTitle: tab.title || undefined,
    });
    let zoom = 1;
    try { zoom = popup.webContents.getZoomFactor() || 1; } catch { /* 窗口销毁竞态 */ }
    const x = cssPxToDipLength(req.x, zoom);
    const y = cssPxToDipLength(req.y, zoom);
    const template = toElectronBookmarkMenuTemplate(spec, (action) => {
      this.executePopupMenuAction(g, popup, action);
    });
    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: popup, x, y });
  }

  private isLivePopupGroup(g: WebGroup, popup: BrowserWindow): boolean {
    return (
      !popup.isDestroyed() &&
      g.popped &&
      g.popup === popup &&
      this.deps.getGroup(g.sessionId) === g
    );
  }

  private executePopupMenuAction(
    g: WebGroup,
    popup: BrowserWindow,
    action: WebBookmarkMenuSpecAction,
  ): void {
    const sessionId = g.sessionId;
    if (!this.isLivePopupGroup(g, popup)) return;
    switch (action.kind) {
      case 'open-url':
        if (action.inNewTab) this.deps.tabNew(sessionId, action.url);
        else this.deps.navigateTab(sessionId, action.url);
        return;
      case 'open-all':
        this.openAll(sessionId, action.folderId);
        return;
      case 'copy-url':
        void clipboard.writeText(action.url);
        return;
      case 'delete-bookmark': {
        const res = this.remove(action.id);
        if (!res.ok && res.error && !popup.isDestroyed()) {
          this.deps.sendPopupAction(popup, { sessionId, action: 'mutation-error', error: res.error });
        }
        return;
      }
      case 'toggle-bar': {
        const snap = this.setBarVisible(action.showBar);
        if (snap.error && !popup.isDestroyed()) {
          this.deps.sendPopupAction(popup, { sessionId, action: 'mutation-error', error: snap.error });
        }
        return;
      }
      case 'import-html':
        void this.importHtml(popup)
          .then((result) => {
            if (!result.canceled && this.isLivePopupGroup(g, popup)) {
              this.deps.sendPopupAction(popup, { sessionId, action: 'html-import-result', result });
            }
          })
          .catch((err) => {
            log.warn('web.bookmark', 'popup html import failed', undefined, err);
            if (this.isLivePopupGroup(g, popup)) {
              this.deps.sendPopupAction(popup, {
                sessionId,
                action: 'html-import-result',
                result: { ok: false, error: 'read-failed', added: 0, snapshot: getBookmarkSnapshot() },
              });
            }
          });
        return;
      case 'export-html':
        void this.exportHtml(popup)
          .then((result) => {
            if (!result.canceled && this.isLivePopupGroup(g, popup)) {
              this.deps.sendPopupAction(popup, { sessionId, action: 'html-export-result', result });
            }
          })
          .catch((err) => {
            log.warn('web.bookmark', 'popup html export failed', undefined, err);
            if (this.isLivePopupGroup(g, popup)) {
              this.deps.sendPopupAction(popup, {
                sessionId,
                action: 'html-export-result',
                result: { ok: false, error: 'write-failed' },
              });
            }
          });
        return;
      case 'edit-bookmark':
        this.deps.sendPopupAction(popup, { sessionId, action: 'edit-bookmark', bookmarkId: action.bookmarkId });
        return;
      case 'add-bookmark':
        this.deps.sendPopupAction(popup, {
          sessionId,
          action: 'add-bookmark',
          parentId: action.parentId,
          url: action.url,
          title: action.title,
        });
        return;
      case 'add-folder':
        this.deps.sendPopupAction(popup, { sessionId, action: 'add-folder', parentId: action.parentId });
        return;
      case 'rename-folder':
        this.deps.sendPopupAction(popup, { sessionId, action: 'rename-folder', folderId: action.folderId });
        return;
      case 'delete-folder':
        this.deps.sendPopupAction(popup, { sessionId, action: 'delete-folder', folderId: action.folderId });
        return;
      case 'open-manager':
        this.deps.sendPopupAction(popup, { sessionId, action: 'open-manager', folderId: action.folderId });
        return;
    }
  }
}
