/**
 * bookmarks — 内置浏览器树形书签的共享纯函数真源（main / renderer / popup 共用）。
 *
 * 严格零平台依赖（不引 React / Electron / Node / DOM），供：
 *  - 主进程 `webbrowser/bookmarks.ts` 做持久化规范化与树操作校验；
 *  - 主进程 `webbrowser/webBookmarkMenu.ts` 装配弹出窗原生菜单树；
 *  - 渲染层书签条 / 编辑弹窗 / 书签管理器 & popup 渲染树、筛选与导出。
 */

import { escapeHtml } from './text';
import {
  WEB_BOOKMARK_ROOT_BAR,
  WEB_BOOKMARK_ROOT_OTHER,
  type WebBookmark,
  type WebBookmarkFolder,
  type WebBookmarkRootId,
} from './webBrowser';
import { cutText } from './text';

export type BookmarkChildNode =
  | { nodeType: 'folder'; folder: WebBookmarkFolder }
  | { nodeType: 'bookmark'; bookmark: WebBookmark };

export interface BookmarkFolderOption {
  id: string;
  title: string;
  depth: number;
  pathLabel: string;
}

export interface BookmarkSearchHit {
  bookmark: WebBookmark;
  folderPath: string;
}

export const BOOKMARK_TITLE_MAX = 300;
export const BOOKMARK_FOLDER_TITLE_MAX = 120;

export function isBookmarkRootId(id: string | undefined | null): id is WebBookmarkRootId {
  return id === WEB_BOOKMARK_ROOT_BAR || id === WEB_BOOKMARK_ROOT_OTHER;
}

const LOCAL_HOST_RE = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i;
const HOST_PORT_RE = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-fA-F:]+\]|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+):\d{1,5}(?:[/?#]|$)/i;

/** 书签 URL 仅允许 http/https；用户输入无协议（含域名:端口）时按 Chrome 惯例补全 http/https。 */
export function normalizeBookmarkHttpUrl(rawInput: string): string | null {
  const raw = rawInput.trim();
  if (!raw || /\s/.test(raw)) return null;
  let candidate = raw;
  if (HOST_PORT_RE.test(candidate)) {
    candidate = LOCAL_HOST_RE.test(candidate) ? `http://${candidate}` : `https://${candidate}`;
  } else if (!/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(candidate)) {
    if (LOCAL_HOST_RE.test(candidate)) {
      candidate = `http://${candidate}`;
    } else if (/^[\w.-]+([/?#]|$)/.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      return null;
    }
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** 严格协议级规范化（用于 Chrome 导入与旧 API：要求明确 http/https）。 */
export function normalizeStrictHttpUrl(rawInput: string): string | null {
  try {
    const parsed = new URL(rawInput.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function normalizeBookmarkTitle(rawTitle: string, fallbackUrl = ''): string {
  const trimmed = rawTitle.trim();
  if (trimmed) return cutText(trimmed, BOOKMARK_TITLE_MAX);
  if (!fallbackUrl) return '';
  try {
    const parsed = new URL(fallbackUrl);
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return cutText(parsed.hostname + path, BOOKMARK_TITLE_MAX);
  } catch {
    return cutText(fallbackUrl, BOOKMARK_TITLE_MAX);
  }
}

export function normalizeFolderTitle(rawTitle: string): string | null {
  const trimmed = rawTitle.trim();
  if (!trimmed) return null;
  return cutText(trimmed, BOOKMARK_FOLDER_TITLE_MAX);
}

export function resolveBookmarkFolderId(
  folders: readonly WebBookmarkFolder[],
  rawParentId: string | undefined | null,
): string {
  if (isBookmarkRootId(rawParentId)) return rawParentId;
  if (rawParentId && folders.some((f) => f.id === rawParentId)) return rawParentId;
  return WEB_BOOKMARK_ROOT_BAR;
}

function compareSiblingNode(a: BookmarkChildNode, b: BookmarkChildNode): number {
  const aOrder = a.nodeType === 'folder' ? a.folder.order : (a.bookmark.order ?? Number.MAX_SAFE_INTEGER);
  const bOrder = b.nodeType === 'folder' ? b.folder.order : (b.bookmark.order ?? Number.MAX_SAFE_INTEGER);
  if (aOrder !== bOrder) return aOrder - bOrder;
  const aCreated = a.nodeType === 'folder' ? a.folder.createdAt : a.bookmark.createdAt;
  const bCreated = b.nodeType === 'folder' ? b.folder.createdAt : b.bookmark.createdAt;
  if (aCreated !== bCreated) return aCreated - bCreated;
  const aId = a.nodeType === 'folder' ? a.folder.id : a.bookmark.id;
  const bId = b.nodeType === 'folder' ? b.folder.id : b.bookmark.id;
  return aId.localeCompare(bId);
}

/** 按父文件夹聚合直属子节点（文件夹与书签同序混排）。 */
export function buildBookmarkChildrenMap(
  entries: readonly WebBookmark[],
  folders: readonly WebBookmarkFolder[],
): Map<string, BookmarkChildNode[]> {
  const folderIds = new Set(folders.map((f) => f.id));
  const map = new Map<string, BookmarkChildNode[]>();
  const push = (parentId: string, node: BookmarkChildNode): void => {
    let list = map.get(parentId);
    if (!list) {
      list = [];
      map.set(parentId, list);
    }
    list.push(node);
  };

  for (const folder of folders) {
    const pid = isBookmarkRootId(folder.parentId) || folderIds.has(folder.parentId)
      ? folder.parentId
      : WEB_BOOKMARK_ROOT_BAR;
    push(pid, { nodeType: 'folder', folder });
  }
  for (const bookmark of entries) {
    const pid = bookmark.parentId && (isBookmarkRootId(bookmark.parentId) || folderIds.has(bookmark.parentId))
      ? bookmark.parentId
      : WEB_BOOKMARK_ROOT_BAR;
    push(pid, { nodeType: 'bookmark', bookmark });
  }
  for (const list of map.values()) {
    list.sort(compareSiblingNode);
  }
  return map;
}

/** 收集某文件夹的所有祖先 ID（用于防止循环移动与面包屑展示）。 */
export function getFolderAncestorIds(
  folders: readonly WebBookmarkFolder[],
  folderId: string,
): Set<string> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const ancestors = new Set<string>();
  let cur = byId.get(folderId);
  while (cur && !ancestors.has(cur.id)) {
    ancestors.add(cur.id);
    if (isBookmarkRootId(cur.parentId)) break;
    cur = byId.get(cur.parentId);
  }
  return ancestors;
}

export function wouldCreateBookmarkFolderCycle(
  folders: readonly WebBookmarkFolder[],
  folderId: string,
  targetParentId: string,
): boolean {
  if (folderId === targetParentId) return true;
  if (isBookmarkRootId(targetParentId)) return false;
  return getFolderAncestorIds(folders, targetParentId).has(folderId);
}

/** 收集文件夹自身及所有子孙文件夹 ID。 */
export function collectDescendantFolderIds(
  folders: readonly WebBookmarkFolder[],
  folderId: string,
): Set<string> {
  const result = new Set<string>([folderId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const f of folders) {
      if (result.has(f.parentId) && !result.has(f.id)) {
        result.add(f.id);
        expanded = true;
      }
    }
  }
  return result;
}

/** 收集文件夹下全部书签 URL（按展示树序；recursive=true 包含子文件夹）。 */
export function collectBookmarkUrlsInFolder(
  entries: readonly WebBookmark[],
  folders: readonly WebBookmarkFolder[],
  folderId: string,
  recursive = true,
): string[] {
  const map = buildBookmarkChildrenMap(entries, folders);
  const urls: string[] = [];
  const walk = (id: string): void => {
    for (const node of map.get(id) ?? []) {
      if (node.nodeType === 'bookmark') {
        urls.push(node.bookmark.url);
      } else if (recursive) {
        walk(node.folder.id);
      }
    }
  };
  walk(folderId);
  return urls;
}

/** 格式化人类可读的文件夹路径（如 "书签栏 / Dev / Docs"）。 */
export function formatBookmarkFolderPath(
  folders: readonly WebBookmarkFolder[],
  parentId: string | undefined,
  rootLabels: { bar: string; other: string },
): string {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const chain: string[] = [];
  const visited = new Set<string>();
  let curId = resolveBookmarkFolderId(folders, parentId);
  while (!isBookmarkRootId(curId) && !visited.has(curId)) {
    visited.add(curId);
    const folder = byId.get(curId);
    if (!folder) {
      curId = WEB_BOOKMARK_ROOT_BAR;
      break;
    }
    chain.unshift(folder.title);
    curId = folder.parentId;
  }
  const rootLabel = curId === WEB_BOOKMARK_ROOT_OTHER ? rootLabels.other : rootLabels.bar;
  chain.unshift(rootLabel);
  return chain.join(' / ');
}

/** 兼容 legacy WebBookmark.folder 字段路径（如 "other/Dev" 或 "bookmark_bar/Docs"）。 */
export function deriveLegacyFolderPath(
  folders: readonly WebBookmarkFolder[],
  parentId: string | undefined,
): string | undefined {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const parts: string[] = [];
  const visited = new Set<string>();
  let curId = resolveBookmarkFolderId(folders, parentId);
  while (!isBookmarkRootId(curId) && !visited.has(curId)) {
    visited.add(curId);
    const folder = byId.get(curId);
    if (!folder) {
      curId = WEB_BOOKMARK_ROOT_BAR;
      break;
    }
    parts.unshift(folder.title);
    curId = folder.parentId;
  }
  if (parts.length === 0) {
    return curId === WEB_BOOKMARK_ROOT_OTHER ? 'other' : undefined;
  }
  const prefix = curId === WEB_BOOKMARK_ROOT_OTHER ? 'other' : 'bookmark_bar';
  return `${prefix}/${parts.join('/')}`;
}

/** 将树形文件夹拍平为下拉选择项（保留深度缩进，支持排除自身与后代以防成环）。 */
export function flattenBookmarkFolders(
  folders: readonly WebBookmarkFolder[],
  rootLabels: { bar: string; other: string },
  excludeFolderId?: string,
): BookmarkFolderOption[] {
  const excluded = excludeFolderId ? collectDescendantFolderIds(folders, excludeFolderId) : new Set<string>();
  const childrenMap = buildBookmarkChildrenMap([], folders);
  const out: BookmarkFolderOption[] = [];

  const walk = (id: string, depth: number, prefix: string): void => {
    for (const node of childrenMap.get(id) ?? []) {
      if (node.nodeType !== 'folder') continue;
      if (excluded.has(node.folder.id)) continue;
      const pathLabel = `${prefix} / ${node.folder.title}`;
      out.push({
        id: node.folder.id,
        title: node.folder.title,
        depth,
        pathLabel,
      });
      walk(node.folder.id, depth + 1, pathLabel);
    }
  };

  out.push({ id: WEB_BOOKMARK_ROOT_BAR, title: rootLabels.bar, depth: 0, pathLabel: rootLabels.bar });
  walk(WEB_BOOKMARK_ROOT_BAR, 1, rootLabels.bar);
  out.push({ id: WEB_BOOKMARK_ROOT_OTHER, title: rootLabels.other, depth: 0, pathLabel: rootLabels.other });
  walk(WEB_BOOKMARK_ROOT_OTHER, 1, rootLabels.other);
  return out;
}

/** 书签全文检索（按标题、URL、所在文件夹路径不区分大小写匹配）。 */
export function searchBookmarks(
  entries: readonly WebBookmark[],
  folders: readonly WebBookmarkFolder[],
  rawQuery: string,
  rootLabels: { bar: string; other: string },
): BookmarkSearchHit[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const hits: BookmarkSearchHit[] = [];
  for (const bookmark of entries) {
    const folderPath = formatBookmarkFolderPath(folders, bookmark.parentId, rootLabels);
    const haystack = `${bookmark.title}\0${bookmark.url}\0${folderPath}`.toLowerCase();
    if (haystack.includes(q)) {
      hits.push({ bookmark, folderPath });
    }
  }
  return hits;
}

/** 导出标准 Chrome / Netscape Bookmark HTML 文档。 */
export function exportBookmarksHtml(
  entries: readonly WebBookmark[],
  folders: readonly WebBookmarkFolder[],
  rootLabels: { bar: string; other: string },
): string {
  const map = buildBookmarkChildrenMap(entries, folders);
  const lines: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.',
    '     It will be read and overwritten.',
    '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];

  const emitChildren = (parentId: string, indent: string): void => {
    for (const node of map.get(parentId) ?? []) {
      if (node.nodeType === 'folder') {
        const ts = Math.floor((node.folder.createdAt || Date.now()) / 1000);
        lines.push(`${indent}<DT><H3 ADD_DATE="${ts}">${escapeHtml(node.folder.title)}</H3>`);
        lines.push(`${indent}<DL><p>`);
        emitChildren(node.folder.id, `${indent}    `);
        lines.push(`${indent}</DL><p>`);
      } else {
        const ts = Math.floor((node.bookmark.createdAt || Date.now()) / 1000);
        lines.push(
          `${indent}<DT><A HREF="${escapeHtml(node.bookmark.url)}" ADD_DATE="${ts}">${escapeHtml(node.bookmark.title)}</A>`,
        );
      }
    }
  };

  lines.push(`    <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">${escapeHtml(rootLabels.bar)}</H3>`);
  lines.push('    <DL><p>');
  emitChildren(WEB_BOOKMARK_ROOT_BAR, '        ');
  lines.push('    </DL><p>');

  if ((map.get(WEB_BOOKMARK_ROOT_OTHER)?.length ?? 0) > 0) {
    lines.push(`    <DT><H3>${escapeHtml(rootLabels.other)}</H3>`);
    lines.push('    <DL><p>');
    emitChildren(WEB_BOOKMARK_ROOT_OTHER, '        ');
    lines.push('    </DL><p>');
  }

  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}

function decodeBasicHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripTags(input: string): string {
  return input.replace(/<[^>]*>/g, '');
}

export interface ParsedBookmarkHtmlItem {
  url: string;
  title: string;
  folderSegments: string[];
  isToolbarRoot: boolean;
  rootId?: WebBookmarkRootId;
}

const MAX_HTML_IMPORT_ITEMS = 500;
const BAR_ROOT_TITLES = new Set(['书签栏', 'bookmarks bar', 'bookmarks toolbar']);
const OTHER_ROOT_TITLES = new Set(['其他书签', 'other bookmarks']);

/**
 * 解析 Chrome / Edge / Firefox 导出的 Netscape Bookmarks HTML。
 * 只采集 http/https 链接，按 `<H3>` 与 `<DL>`/`</DL>` 栈还原文件夹层级，
 * 识别顶层书签栏/其他书签根节避免二次导入套娃，并按 `(目录路径, URL)` 去重。
 */
export function parseBookmarksHtml(html: string): ParsedBookmarkHtmlItem[] {
  const out: ParsedBookmarkHtmlItem[] = [];
  const seenInFolder = new Set<string>();
  const tokenRe = /<h3\b([^>]*)>([\s\S]*?)<\/h3>|<a\b([^>]*)>([\s\S]*?)<\/a>|<dl\b[^>]*>|<\/dl\s*>/gi;
  const folderStack: Array<{ title: string; rootKind: WebBookmarkRootId | null }> = [];
  let pendingFolder: { title: string; rootKind: WebBookmarkRootId | null } | null = null;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(html)) !== null) {
    const full = match[0] ?? '';
    const lower = full.toLowerCase();
    if (lower.startsWith('<h3')) {
      const attrs = match[1] ?? '';
      const rawTitle = decodeBasicHtmlEntities(stripTags(match[2] ?? '')).trim();
      const lowerTitle = rawTitle.toLowerCase();
      const isToolbarAttr = /personal_toolbar_folder\s*=\s*["']?true["']?/i.test(attrs);
      let rootKind: WebBookmarkRootId | null = null;
      if (folderStack.length === 0) {
        if (isToolbarAttr || BAR_ROOT_TITLES.has(lowerTitle)) rootKind = WEB_BOOKMARK_ROOT_BAR;
        else if (OTHER_ROOT_TITLES.has(lowerTitle)) rootKind = WEB_BOOKMARK_ROOT_OTHER;
      }
      if (rawTitle) {
        pendingFolder = { title: cutText(rawTitle, BOOKMARK_FOLDER_TITLE_MAX), rootKind };
      }
      continue;
    }
    if (lower.startsWith('<dl')) {
      if (pendingFolder) {
        folderStack.push(pendingFolder);
        pendingFolder = null;
      } else if (folderStack.length > 0) {
        folderStack.push({ title: '', rootKind: null });
      }
      continue;
    }
    if (lower.startsWith('</dl')) {
      pendingFolder = null;
      if (folderStack.length > 0) folderStack.pop();
      continue;
    }
    if (lower.startsWith('<a')) {
      pendingFolder = null;
      const attrs = match[3] ?? '';
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const rawHref = decodeBasicHtmlEntities(hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '');
      const url = normalizeStrictHttpUrl(rawHref);
      if (!url) continue;
      const rootId = folderStack[0]?.rootKind ?? undefined;
      const isToolbarRoot = rootId === WEB_BOOKMARK_ROOT_BAR;
      const segments = folderStack
        .filter((f, idx) => !(idx === 0 && f.rootKind !== null))
        .map((f) => f.title)
        .filter(Boolean);
      const dedupeKey = `${rootId ?? 'default'}\0${segments.join('\0')}\0${url}`;
      if (seenInFolder.has(dedupeKey)) continue;
      seenInFolder.add(dedupeKey);
      const rawTitle = decodeBasicHtmlEntities(stripTags(match[4] ?? '')).trim();
      const title = normalizeBookmarkTitle(rawTitle, url);
      out.push({ url, title, folderSegments: segments, isToolbarRoot, rootId });
      if (out.length >= MAX_HTML_IMPORT_ITEMS) break;
    }
  }
  return out;
}
