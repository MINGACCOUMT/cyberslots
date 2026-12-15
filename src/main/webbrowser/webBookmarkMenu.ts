/**
 * 内置浏览器书签原生菜单纯构建器与弹出执行器（契约 415：popup 窗页面内容由 WCV 承载，
 * 下拉/溢出/右键/更多菜单必须走原生 Menu.popup 以免被 WCV airspace 遮挡）。
 *
 * 与 webContextMenu.ts 同源设计：buildPopupBookmarkMenuSpec 为零 Electron 运行期依赖的
 * 纯函数，单测可直接断言菜单条目、多语言文案与动作载荷。
 */
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import type {
  WebBookmarkSnapshot,
  WebPopupBookmarkMenuRequest,
} from '../../shared/webBrowser';
import { WEB_BOOKMARK_ROOT_BAR, WEB_BOOKMARK_ROOT_OTHER } from '../../shared/webBrowser';
import {
  buildBookmarkChildrenMap,
  collectBookmarkUrlsInFolder,
  isBookmarkRootId,
  normalizeStrictHttpUrl,
} from '../../shared/bookmarks';
import { cutText } from '../../shared/text';

export type WebBookmarkMenuSpecAction =
  | { kind: 'open-url'; url: string; inNewTab: boolean }
  | { kind: 'open-all'; folderId: string }
  | { kind: 'copy-url'; url: string }
  | { kind: 'delete-bookmark'; id: string }
  | { kind: 'edit-bookmark'; bookmarkId: string }
  | { kind: 'add-bookmark'; parentId: string; url?: string; title?: string }
  | { kind: 'add-folder'; parentId: string }
  | { kind: 'rename-folder'; folderId: string }
  | { kind: 'delete-folder'; folderId: string }
  | { kind: 'toggle-bar'; showBar: boolean }
  | { kind: 'open-manager'; folderId?: string }
  | { kind: 'import-html' }
  | { kind: 'export-html' };

export type WebBookmarkMenuSpecItem =
  | { type: 'separator' }
  | {
      type?: 'normal' | 'checkbox';
      label: string;
      enabled?: boolean;
      checked?: boolean;
      action?: WebBookmarkMenuSpecAction;
      submenu?: WebBookmarkMenuSpecItem[];
    };

export interface BuildPopupBookmarkMenuInput {
  request: WebPopupBookmarkMenuRequest;
  snapshot: WebBookmarkSnapshot;
  lang: 'zh' | 'en';
  canOpenInTab: boolean;
  pageUrl?: string;
  pageTitle?: string;
}

const MENU_LABEL_MAX = 44;
const MENU_DEPTH_MAX = 16;

function truncateLabel(raw: string): string {
  const s = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return ' ';
  return s.length > MENU_LABEL_MAX ? `${cutText(s, MENU_LABEL_MAX - 1)}…` : s;
}

function escapeAcceleratorAmp(raw: string): string {
  return raw.replace(/&/g, '&&');
}

function lbl(lang: 'zh' | 'en', zh: string, en: string): string {
  return lang === 'en' ? en : zh;
}

function buildFolderChildrenSpec(
  childrenMap: ReturnType<typeof buildBookmarkChildrenMap>,
  folderId: string,
  lang: 'zh' | 'en',
  depth = 0,
): WebBookmarkMenuSpecItem[] {
  const children = childrenMap.get(folderId) ?? [];
  if (children.length === 0) {
    return [{ label: lbl(lang, '(空)', '(Empty)'), enabled: false }];
  }
  if (depth >= MENU_DEPTH_MAX) {
    return [{ label: '…', enabled: false }];
  }
  const items: WebBookmarkMenuSpecItem[] = [];
  for (const child of children) {
    if (child.nodeType === 'bookmark') {
      const safeUrl = normalizeStrictHttpUrl(child.bookmark.url);
      items.push({
        label: truncateLabel(child.bookmark.title || child.bookmark.url),
        enabled: !!safeUrl,
        action: safeUrl ? { kind: 'open-url', url: safeUrl, inNewTab: false } : undefined,
      });
    } else {
      items.push({
        label: truncateLabel(child.folder.title),
        submenu: buildFolderChildrenSpec(childrenMap, child.folder.id, lang, depth + 1),
      });
    }
  }
  return items;
}

/** 纯函数：根据请求类型、书签快照、语言与当前页状态生成声明式菜单树。 */
export function buildPopupBookmarkMenuSpec(input: BuildPopupBookmarkMenuInput): WebBookmarkMenuSpecItem[] {
  const { request, snapshot, lang, canOpenInTab } = input;
  const childrenMap = buildBookmarkChildrenMap(snapshot.entries, snapshot.folders);
  const pageHttpUrl = normalizeStrictHttpUrl(input.pageUrl ?? '') ?? undefined;
  const pageTitle = (input.pageTitle ?? '').trim() || pageHttpUrl || '';

  if (request.kind === 'folder') {
    return buildFolderChildrenSpec(childrenMap, request.folderId, lang);
  }

  if (request.kind === 'overflow') {
    const barChildren = childrenMap.get(WEB_BOOKMARK_ROOT_BAR) ?? [];
    const sliced = barChildren.slice(Math.max(0, request.fromIndex));
    const items: WebBookmarkMenuSpecItem[] = [];
    for (const child of sliced) {
      if (child.nodeType === 'bookmark') {
        const safeUrl = normalizeStrictHttpUrl(child.bookmark.url);
        items.push({
          label: truncateLabel(child.bookmark.title || child.bookmark.url),
          enabled: !!safeUrl,
          action: safeUrl ? { kind: 'open-url', url: safeUrl, inNewTab: false } : undefined,
        });
      } else {
        items.push({
          label: truncateLabel(child.folder.title),
          submenu: buildFolderChildrenSpec(childrenMap, child.folder.id, lang, 1),
        });
      }
    }
    const otherChildren = childrenMap.get(WEB_BOOKMARK_ROOT_OTHER) ?? [];
    if (otherChildren.length > 0) {
      if (items.length > 0) items.push({ type: 'separator' });
      items.push({
        label: lbl(lang, '其他书签', 'Other bookmarks'),
        submenu: buildFolderChildrenSpec(childrenMap, WEB_BOOKMARK_ROOT_OTHER, lang, 1),
      });
    }
    if (items.length === 0) {
      return [{ label: lbl(lang, '(无更多书签)', '(No more bookmarks)'), enabled: false }];
    }
    return items;
  }

  if (request.kind === 'more') {
    const existing = pageHttpUrl
      ? snapshot.entries.find((b) => normalizeStrictHttpUrl(b.url) === pageHttpUrl)
      : undefined;
    const defaultParent =
      snapshot.lastFolderId &&
      (isBookmarkRootId(snapshot.lastFolderId) || snapshot.folders.some((f) => f.id === snapshot.lastFolderId))
        ? snapshot.lastFolderId
        : WEB_BOOKMARK_ROOT_BAR;
    return [
      existing
        ? {
            label: lbl(lang, '编辑此书签…', 'Edit this bookmark…'),
            action: { kind: 'edit-bookmark', bookmarkId: existing.id },
          }
        : {
            label: pageHttpUrl
              ? lbl(lang, '将此标签页加入书签…', 'Bookmark this tab…')
              : lbl(lang, '添加书签…', 'Add bookmark…'),
            action: {
              kind: 'add-bookmark',
              parentId: defaultParent,
              url: pageHttpUrl ?? '',
              title: pageTitle,
            },
          },
      { type: 'separator' },
      {
        type: 'checkbox',
        label: lbl(lang, '显示书签栏', 'Show bookmarks bar'),
        checked: snapshot.showBar,
        action: { kind: 'toggle-bar', showBar: !snapshot.showBar },
      },
      {
        label: lbl(lang, '书签管理器', 'Bookmark manager'),
        action: { kind: 'open-manager', folderId: defaultParent },
      },
      { type: 'separator' },
      {
        label: lbl(lang, '导入书签 (HTML)…', 'Import bookmarks (HTML)…'),
        action: { kind: 'import-html' },
      },
      {
        label: lbl(lang, '导出书签 (HTML)…', 'Export bookmarks (HTML)…'),
        action: { kind: 'export-html' },
      },
    ];
  }

  // kind === 'context'
  const ctxPageUrl = normalizeStrictHttpUrl(request.pageUrl ?? '') ?? pageHttpUrl;
  const ctxPageTitle = (request.pageTitle ?? '').trim() || pageTitle;
  const tailBarItems: WebBookmarkMenuSpecItem[] = [
    { type: 'separator' },
    {
      type: 'checkbox',
      label: lbl(lang, '显示书签栏', 'Show bookmarks bar'),
      checked: snapshot.showBar,
      action: { kind: 'toggle-bar', showBar: !snapshot.showBar },
    },
    {
      label: lbl(lang, '书签管理器', 'Bookmark manager'),
      action: {
        kind: 'open-manager',
        folderId: request.folderId ?? WEB_BOOKMARK_ROOT_BAR,
      },
    },
  ];

  if (request.targetType === 'bookmark' && request.targetId) {
    const bm = snapshot.entries.find((b) => b.id === request.targetId);
    if (bm) {
      const safeUrl = normalizeStrictHttpUrl(bm.url);
      const parentId = bm.parentId ?? WEB_BOOKMARK_ROOT_BAR;
      return [
        {
          label: lbl(lang, '打开', 'Open'),
          enabled: !!safeUrl,
          action: safeUrl ? { kind: 'open-url', url: safeUrl, inNewTab: false } : undefined,
        },
        {
          label: lbl(lang, '在新标签页中打开', 'Open in new tab'),
          enabled: !!safeUrl && canOpenInTab,
          action: safeUrl ? { kind: 'open-url', url: safeUrl, inNewTab: true } : undefined,
        },
        { type: 'separator' },
        {
          label: lbl(lang, '编辑…', 'Edit…'),
          action: { kind: 'edit-bookmark', bookmarkId: bm.id },
        },
        {
          label: lbl(lang, '复制网址', 'Copy URL'),
          enabled: !!safeUrl,
          action: safeUrl ? { kind: 'copy-url', url: safeUrl } : undefined,
        },
        {
          label: lbl(lang, '删除', 'Delete'),
          action: { kind: 'delete-bookmark', id: bm.id },
        },
        { type: 'separator' },
        {
          label: ctxPageUrl
            ? lbl(lang, '添加当前网页…', 'Add page…')
            : lbl(lang, '添加书签…', 'Add bookmark…'),
          action: {
            kind: 'add-bookmark',
            parentId,
            url: ctxPageUrl ?? '',
            title: ctxPageTitle,
          },
        },
        {
          label: lbl(lang, '添加文件夹…', 'Add folder…'),
          action: { kind: 'add-folder', parentId },
        },
        ...tailBarItems,
      ];
    }
  }

  if (request.targetType === 'folder' && request.targetId) {
    const folderId = request.targetId;
    const isRoot = isBookmarkRootId(folderId);
    const exists = isRoot || snapshot.folders.some((f) => f.id === folderId);
    if (exists) {
      const urls = collectBookmarkUrlsInFolder(snapshot.entries, snapshot.folders, folderId, true);
      const items: WebBookmarkMenuSpecItem[] = [
        {
          label:
            lang === 'en'
              ? `Open all (${urls.length}) in new tabs`
              : `在新标签页中全部打开 (${urls.length})`,
          enabled: urls.length > 0 && canOpenInTab,
          action: { kind: 'open-all', folderId },
        },
      ];
      if (!isRoot) {
        items.push(
          { type: 'separator' },
          {
            label: lbl(lang, '重命名…', 'Rename…'),
            action: { kind: 'rename-folder', folderId },
          },
          {
            label: lbl(lang, '删除', 'Delete'),
            action: { kind: 'delete-folder', folderId },
          },
        );
      }
      items.push(
        { type: 'separator' },
        {
          label: ctxPageUrl
            ? lbl(lang, '添加当前网页…', 'Add page…')
            : lbl(lang, '添加书签…', 'Add bookmark…'),
          action: {
            kind: 'add-bookmark',
            parentId: folderId,
            url: ctxPageUrl ?? '',
            title: ctxPageTitle,
          },
        },
        {
          label: lbl(lang, '添加文件夹…', 'Add folder…'),
          action: { kind: 'add-folder', parentId: folderId },
        },
        ...tailBarItems,
      );
      return items;
    }
  }

  // fallback: targetType === 'bar' (or missing targetId)
  const barTargetId = request.folderId ?? WEB_BOOKMARK_ROOT_BAR;
  return [
    {
      label: ctxPageUrl
        ? lbl(lang, '添加当前网页…', 'Add page…')
        : lbl(lang, '添加书签…', 'Add bookmark…'),
      action: {
        kind: 'add-bookmark',
        parentId: barTargetId,
        url: ctxPageUrl ?? '',
        title: ctxPageTitle,
      },
    },
    {
      label: lbl(lang, '添加文件夹…', 'Add folder…'),
      action: { kind: 'add-folder', parentId: barTargetId },
    },
    ...tailBarItems,
  ];
}

/** 声明式菜单树 → Electron MenuItemConstructorOptions；Ctrl/Cmd/Shift 点击开新标签对齐 Chrome。 */
export function toElectronBookmarkMenuTemplate(
  spec: WebBookmarkMenuSpecItem[],
  onAction: (action: WebBookmarkMenuSpecAction) => void,
): MenuItemConstructorOptions[] {
  return spec.map((item): MenuItemConstructorOptions => {
    if ('type' in item && item.type === 'separator') {
      return { type: 'separator' };
    }
    const action = item.action;
    const base: MenuItemConstructorOptions = {
      type: item.type === 'checkbox' ? 'checkbox' : item.submenu ? 'submenu' : 'normal',
      label: escapeAcceleratorAmp(item.label),
      enabled: item.enabled ?? true,
      checked: item.checked,
    };
    if (item.submenu) {
      base.submenu = toElectronBookmarkMenuTemplate(item.submenu, onAction);
    } else if (action) {
      base.click = (_menuItem, _win, event) => {
        if (
          action.kind === 'open-url' &&
          !action.inNewTab &&
          (event?.ctrlKey || event?.metaKey || event?.shiftKey)
        ) {
          onAction({ kind: 'open-url', url: action.url, inNewTab: true });
          return;
        }
        onAction(action);
      };
    }
    return base;
  });
}

export async function showNativeBookmarkMenu(params: {
  MenuCtor: typeof import('electron').Menu;
  popupWindow: BrowserWindow;
  x: number;
  y: number;
  spec: WebBookmarkMenuSpecItem[];
  onAction: (action: WebBookmarkMenuSpecAction) => void;
}): Promise<void> {
  if (params.popupWindow.isDestroyed()) return;
  const template = toElectronBookmarkMenuTemplate(params.spec, params.onAction);
  const menu = params.MenuCtor.buildFromTemplate(template);
  menu.popup({
    window: params.popupWindow,
    x: Math.max(0, Math.round(params.x)),
    y: Math.max(0, Math.round(params.y)),
  });
}
