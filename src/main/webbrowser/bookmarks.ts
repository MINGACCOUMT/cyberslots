/**
 * bookmarks — 内置浏览器树形书签持久化（V2：文件夹层级、编辑、排序、显隐与 Chrome 导入）。
 *
 * 条目全局共享（不按工程 partition 分桶）；兼容读取 V1 `{ entries }` 并在写盘前自动
 * 另存 `web-bookmarks.v1.bak` 留底。URL 保留完整 query/hash（书签是用户显式保存的
 * 资产，与地址栏历史建议的 strip 红线不同）；本模块不写任何 URL/标题日志。
 */

import { app } from 'electron';
import { closeSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  buildBookmarkChildrenMap,
  collectDescendantFolderIds,
  deriveLegacyFolderPath,
  exportBookmarksHtml,
  isBookmarkRootId,
  normalizeBookmarkHttpUrl,
  normalizeBookmarkTitle,
  normalizeFolderTitle,
  normalizeStrictHttpUrl,
  parseBookmarksHtml,
  resolveBookmarkFolderId,
  wouldCreateBookmarkFolderCycle,
} from '@shared/bookmarks';
import {
  WEB_BOOKMARK_ROOT_BAR,
  WEB_BOOKMARK_ROOT_OTHER,
  type WebBookmark,
  type WebBookmarkFolder,
  type WebBookmarkFolderCreateInput,
  type WebBookmarkFolderUpdateInput,
  type WebBookmarkCreateInput,
  type WebBookmarkMoveInput,
  type WebBookmarkMutationResult,
  type WebBookmarkRootId,
  type WebBookmarkSnapshot,
  type WebBookmarkUpdateInput,
} from '@shared/webBrowser';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';
import { readJsonFile } from '../util/jsonFile';

const BOOKMARK_CAP = 2000;
const FOLDER_CAP = 500;
const STORE_VERSION = 2;

interface StoreFile {
  version: number;
  showBar?: boolean;
  lastFolderId?: string;
  folders: WebBookmarkFolder[];
  entries: WebBookmark[];
}

let cache: StoreFile | null = null;
let legacyV1Raw: unknown = null;
let futureVersionLocked = false;

function file(): string {
  return join(app.getPath('userData'), 'web-bookmarks.json');
}

function isBookmark(e: unknown): e is WebBookmark {
  if (!e || typeof e !== 'object') return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    typeof o.url === 'string' &&
    typeof o.title === 'string' &&
    (o.source === 'user' || o.source === 'chrome') &&
    typeof o.createdAt === 'number' &&
    (o.folder === undefined || typeof o.folder === 'string') &&
    (o.parentId === undefined || typeof o.parentId === 'string') &&
    (o.order === undefined || typeof o.order === 'number')
  );
}

function isFolder(e: unknown): e is WebBookmarkFolder {
  if (!e || typeof e !== 'object') return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    typeof o.parentId === 'string' &&
    typeof o.title === 'string' &&
    typeof o.order === 'number' &&
    typeof o.createdAt === 'number'
  );
}

const CHROME_REDUNDANT_ROOT_NAMES: Record<'bar' | 'other', Set<string>> = {
  bar: new Set(['bookmark_bar', '书签栏', 'Bookmarks bar', 'Bookmarks Bar']),
  other: new Set(['other', '其他书签', 'Other bookmarks', 'Other Bookmarks']),
};

/** 解析 Chrome 导出/V1 legacy folder 字符串为 `(rootId, folderSegments)`。 */
function splitChromeFolderPath(rawFolder: string | undefined): { rootId: 'bar' | 'other'; segments: string[] } {
  const raw = (rawFolder ?? '').trim();
  if (!raw) return { rootId: WEB_BOOKMARK_ROOT_BAR, segments: [] };
  const parts = raw.split('/').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return { rootId: WEB_BOOKMARK_ROOT_BAR, segments: [] };
  const head = parts[0]!;
  if (head === 'other' || head === 'synced') {
    const rest = head === 'other' ? parts.slice(1) : parts;
    if (head === 'other' && rest[0] && CHROME_REDUNDANT_ROOT_NAMES.other.has(rest[0])) {
      rest.shift();
    }
    return { rootId: WEB_BOOKMARK_ROOT_OTHER, segments: rest };
  }
  const rest = head === 'bookmark_bar' ? parts.slice(1) : parts;
  if (rest[0] && CHROME_REDUNDANT_ROOT_NAMES.bar.has(rest[0])) {
    rest.shift();
  }
  return { rootId: WEB_BOOKMARK_ROOT_BAR, segments: rest };
}

function nextOrderInParent(data: StoreFile, parentId: string): number {
  let max = -1;
  for (const f of data.folders) {
    if (f.parentId === parentId && f.order > max) max = f.order;
  }
  for (const b of data.entries) {
    const pid = b.parentId ?? WEB_BOOKMARK_ROOT_BAR;
    if (pid === parentId && typeof b.order === 'number' && b.order > max) max = b.order;
  }
  return max + 1;
}

/** 按路径段在树中查找或创建文件夹，返回最深一层 folderId。 */
function ensureFolderChain(data: StoreFile, rootId: string, segments: readonly string[]): string {
  let parentId = rootId;
  for (const seg of segments) {
    const clean = normalizeFolderTitle(seg);
    if (!clean) continue;
    const existing = data.folders.find((f) => f.parentId === parentId && f.title === clean);
    if (existing) {
      parentId = existing.id;
      continue;
    }
    if (data.folders.length >= FOLDER_CAP) break;
    const created: WebBookmarkFolder = {
      id: randomUUID(),
      parentId,
      title: clean,
      order: nextOrderInParent(data, parentId),
      createdAt: Date.now(),
    };
    data.folders.push(created);
    parentId = created.id;
  }
  return parentId;
}

/** 归一化某父级下所有兄弟（文件夹 + 书签）的连续 0..N-1 order。 */
function renormalizeParentOrder(
  data: StoreFile,
  parentId: string,
  insertItem?: { nodeType: 'bookmark' | 'folder'; id: string; index?: number },
): void {
  const map = buildBookmarkChildrenMap(data.entries, data.folders);
  const siblings = (map.get(parentId) ?? []).filter(
    (n) => !insertItem || !(n.nodeType === insertItem.nodeType && (n.nodeType === 'folder' ? n.folder.id : n.bookmark.id) === insertItem.id),
  );
  if (insertItem) {
    const idx =
      insertItem.index === undefined
        ? siblings.length
        : Math.max(0, Math.min(siblings.length, Math.floor(insertItem.index)));
    if (insertItem.nodeType === 'folder') {
      const folder = data.folders.find((f) => f.id === insertItem.id);
      if (folder) siblings.splice(idx, 0, { nodeType: 'folder', folder });
    } else {
      const bookmark = data.entries.find((b) => b.id === insertItem.id);
      if (bookmark) siblings.splice(idx, 0, { nodeType: 'bookmark', bookmark });
    }
  }
  siblings.forEach((node, idx) => {
    if (node.nodeType === 'folder') node.folder.order = idx;
    else node.bookmark.order = idx;
  });
}

function refreshLegacyFolderStrings(data: StoreFile): void {
  for (const entry of data.entries) {
    const pid = resolveBookmarkFolderId(data.folders, entry.parentId);
    entry.parentId = pid;
    if (entry.source === 'user' || !entry.folder) {
      entry.folder = deriveLegacyFolderPath(data.folders, pid);
    } else {
      // Chrome 导入保留显式路径语义；若父文件夹改名/移动则重新派生
      const derived = deriveLegacyFolderPath(data.folders, pid);
      if (derived) entry.folder = derived;
    }
  }
}

function migrateLegacyV1(rawEntries: WebBookmark[]): StoreFile {
  const data: StoreFile = {
    version: STORE_VERSION,
    folders: [],
    entries: [],
  };
  for (const item of rawEntries.slice(0, BOOKMARK_CAP)) {
    const { rootId, segments } = splitChromeFolderPath(item.folder);
    const parentId = segments.length > 0 ? ensureFolderChain(data, rootId, segments) : rootId;
    const entry: WebBookmark = {
      ...item,
      parentId,
      order: item.order ?? nextOrderInParent(data, parentId),
    };
    data.entries.push(entry);
  }
  renormalizeParentOrder(data, WEB_BOOKMARK_ROOT_BAR);
  renormalizeParentOrder(data, WEB_BOOKMARK_ROOT_OTHER);
  for (const folder of data.folders) renormalizeParentOrder(data, folder.id);
  return data;
}

function load(): StoreFile {
  if (cache) return cache;
  const data: StoreFile = { version: STORE_VERSION, folders: [], entries: [] };
  const targetFile = file();
  const raw = readJsonFile(targetFile, 'web.bookmarks') as Partial<StoreFile> | undefined;
  if (raw && typeof raw === 'object') {
    const version = typeof raw.version === 'number' ? raw.version : 1;
    if (version > STORE_VERSION) {
      futureVersionLocked = true;
      cache = data;
      return data;
    }
    if (version < STORE_VERSION && Array.isArray(raw.entries)) {
      const migrated = migrateLegacyV1(raw.entries.filter(isBookmark));
      legacyV1Raw = raw;
      cache = migrated;
      return migrated;
    }
    data.showBar = typeof raw.showBar === 'boolean' ? raw.showBar : undefined;
    data.lastFolderId = typeof raw.lastFolderId === 'string' ? raw.lastFolderId : undefined;
    if (Array.isArray(raw.folders)) {
      data.folders = raw.folders.filter(isFolder).slice(0, FOLDER_CAP);
    }
    if (Array.isArray(raw.entries)) {
      data.entries = raw.entries.filter(isBookmark).slice(0, BOOKMARK_CAP).map((e) => ({
        ...e,
        parentId: resolveBookmarkFolderId(data.folders, e.parentId),
      }));
    }
  }
  cache = data;
  return data;
}

function cloneStore(data: StoreFile): StoreFile {
  return {
    version: data.version,
    showBar: data.showBar,
    lastFolderId: data.lastFolderId,
    folders: data.folders.map((f) => ({ ...f })),
    entries: data.entries.map((e) => ({ ...e })),
  };
}

/** 单文件句柄有界读取（最多读 maxBytes+1 字节后立即截断拒绝），消除 stat→read TOCTOU 竞态与 OOM。 */
export async function readFileBoundedUtf8(
  filePath: string,
  maxBytes: number,
): Promise<{ ok: true; content: string } | { ok: false; error: 'file-too-large' | 'read-failed' }> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const want = Math.min(chunkBuf.length, maxBytes + 1 - total);
      if (want <= 0) break;
      const { bytesRead } = await fh.read(chunkBuf, 0, want, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { ok: false, error: 'file-too-large' };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    return { ok: true, content: Buffer.concat(chunks, total).toString('utf8') };
  } catch {
    return { ok: false, error: 'read-failed' };
  } finally {
    if (fh) await fh.close().catch(() => undefined);
  }
}

function stableBackupMatches(existing: unknown, rawLegacy: unknown): boolean {
  try {
    return existing !== undefined && JSON.stringify(existing) === JSON.stringify(rawLegacy);
  } catch {
    return false;
  }
}

type ExistingBackupState = 'missing' | 'match' | 'mismatch' | 'dir';

function existingBackupState(targetPath: string, rawLegacy: unknown): ExistingBackupState {
  let fd: number;
  try {
    fd = openSync(targetPath, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    throw err;
  }
  let isDir = false;
  try {
    isDir = fstatSync(fd).isDirectory();
  } finally {
    closeSync(fd);
  }
  if (isDir) return 'dir';
  const existing = readJsonFile(targetPath, 'web.bookmarks');
  return existing !== undefined && stableBackupMatches(existing, rawLegacy) ? 'match' : 'mismatch';
}

function writeCompleteBackupTemp(tmpPath: string, content: string, onCreated: () => void): void {
  const buf = Buffer.from(content, 'utf-8');
  const fd = openSync(tmpPath, 'wx', 0o600);
  onCreated();
  let closed = false;
  try {
    let offset = 0;
    while (offset < buf.length) {
      const written = writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) throw new Error('Short write on V1 bookmark backup');
      offset += written;
    }
    fsyncSync(fd);
    closed = true;
    closeSync(fd);
  } finally {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        /* ignore secondary close failure */
      }
    }
  }
}

function tryLinkExclusive(tmpPath: string, targetPath: string): 'linked' | 'exists' {
  try {
    linkSync(tmpPath, targetPath);
    return 'linked';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return 'exists';
    throw err;
  }
}

function backupLegacyV1(userDataDir: string, rawLegacy: unknown): void {
  const primary = join(userDataDir, 'web-bookmarks.v1.bak');
  const primaryState = existingBackupState(primary, rawLegacy);
  if (primaryState === 'dir') {
    throw new Error('V1 bookmark backup path is occupied by a directory');
  }
  if (primaryState === 'match') return;

  // 先在独立临时文件写满并 fsync，再以原子硬链接暴露为排他目标文件（短写/写错绝不产生半截备份）
  const payload = JSON.stringify(rawLegacy, null, 2);
  const tmpPath = join(userDataDir, `.web-bookmarks.v1.tmp.${randomUUID()}`);
  let ownedTmp = false;
  try {
    writeCompleteBackupTemp(tmpPath, payload, () => {
      ownedTmp = true;
    });

    if (primaryState === 'missing') {
      if (tryLinkExclusive(tmpPath, primary) === 'linked') return;
      const racedState = existingBackupState(primary, rawLegacy);
      if (racedState === 'dir') throw new Error('V1 bookmark backup path is occupied by a directory');
      if (racedState === 'match') return;
    }

    // 已有内容不同的历史备份：不覆盖旧备份，排他创建带时间戳与随机后缀的防冲突备份
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (let attempt = 0; attempt < 16; attempt++) {
      const suffix = attempt === 0 ? stamp : `${stamp}-${randomUUID().slice(0, 8)}`;
      const candidate = join(userDataDir, `web-bookmarks.v1.${suffix}.bak`);
      if (tryLinkExclusive(tmpPath, candidate) === 'linked') return;
      if (existingBackupState(candidate, rawLegacy) === 'match') return;
    }
    throw new Error('Failed to allocate collision-free V1 bookmark backup path');
  } finally {
    if (ownedTmp) {
      void unlink(tmpPath).catch(() => undefined);
    }
  }
}

function commit(candidate: StoreFile): boolean {
  if (futureVersionLocked) return false;
  const targetFile = file();
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    if (legacyV1Raw !== null) {
      backupLegacyV1(app.getPath('userData'), legacyV1Raw);
      legacyV1Raw = null;
    }
    writeJsonAtomicSync(targetFile, candidate);
    cache = candidate;
    return true;
  } catch (err) {
    reportPersistError('web.bookmarks', targetFile, err);
    return false;
  }
}

export function getBookmarkSnapshot(): WebBookmarkSnapshot {
  const data = load();
  return {
    entries: data.entries.map((e) => ({ ...e })),
    folders: data.folders.map((f) => ({ ...f })),
    showBar: data.showBar ?? true,
    lastFolderId: resolveBookmarkFolderId(data.folders, data.lastFolderId),
    showBarExplicit: data.showBar !== undefined,
    ...(futureVersionLocked ? { locked: true } : {}),
  };
}

export function isBookmarksBarVisible(): boolean {
  return load().showBar ?? true;
}

export function setBookmarksBarVisible(visible: boolean): WebBookmarkSnapshot {
  const data = load();
  if (futureVersionLocked) return { ...getBookmarkSnapshot(), error: 'locked' };
  const candidate = cloneStore(data);
  candidate.showBar = visible;
  if (!commit(candidate)) return { ...getBookmarkSnapshot(), error: 'persist-failed' };
  return getBookmarkSnapshot();
}

export function listBookmarks(): WebBookmark[] {
  return [...load().entries].sort((a, b) => a.createdAt - b.createdAt);
}

/** 星标当前页 / 新增书签（旧接口）：同 URL 已存在则刷新标题（保留原 source）。 */
export function addBookmark(rawUrl: string, rawTitle: string): WebBookmark[] {
  const url = normalizeStrictHttpUrl(rawUrl);
  if (!url) return listBookmarks();
  const data = load();
  if (futureVersionLocked) return listBookmarks();
  const candidate = cloneStore(data);
  const existing = candidate.entries.find((e) => e.url === url);
  if (existing) {
    existing.title = normalizeBookmarkTitle(rawTitle, url);
    existing.updatedAt = Date.now();
  } else {
    const parentId = resolveBookmarkFolderId(candidate.folders, candidate.lastFolderId);
    const entry: WebBookmark = {
      id: randomUUID(),
      url,
      title: normalizeBookmarkTitle(rawTitle, url),
      source: 'user',
      parentId,
      folder: deriveLegacyFolderPath(candidate.folders, parentId),
      order: nextOrderInParent(candidate, parentId),
      createdAt: Date.now(),
    };
    candidate.entries.push(entry);
    if (candidate.entries.length > BOOKMARK_CAP) candidate.entries.length = BOOKMARK_CAP;
  }
  commit(candidate);
  return listBookmarks();
}

export function removeBookmark(id: string): WebBookmark[] {
  const data = load();
  if (futureVersionLocked) return listBookmarks();
  const target = data.entries.find((e) => e.id === id);
  if (target) {
    const candidate = cloneStore(data);
    const pid = resolveBookmarkFolderId(candidate.folders, target.parentId);
    candidate.entries = candidate.entries.filter((e) => e.id !== id);
    renormalizeParentOrder(candidate, pid);
    commit(candidate);
  }
  return listBookmarks();
}

/** 新建书签（支持指定父文件夹与插入下标；允许在不同文件夹中保存同 URL）。 */
export function createBookmark(input: WebBookmarkCreateInput): WebBookmarkMutationResult {
  const data = load();
  if (futureVersionLocked) return { ok: false, error: 'locked', snapshot: getBookmarkSnapshot() };
  const url = normalizeBookmarkHttpUrl(input.url);
  if (!url) return { ok: false, error: 'invalid-url', snapshot: getBookmarkSnapshot() };
  if (data.entries.length >= BOOKMARK_CAP) {
    return { ok: false, error: 'cap-reached', snapshot: getBookmarkSnapshot() };
  }
  const candidate = cloneStore(data);
  const parentId = resolveBookmarkFolderId(candidate.folders, input.parentId ?? candidate.lastFolderId);
  const title = normalizeBookmarkTitle(input.title ?? '', url);
  const entry: WebBookmark = {
    id: randomUUID(),
    url,
    title,
    source: 'user',
    parentId,
    folder: deriveLegacyFolderPath(candidate.folders, parentId),
    order: nextOrderInParent(candidate, parentId),
    createdAt: Date.now(),
  };
  candidate.entries.push(entry);
  candidate.lastFolderId = parentId;
  renormalizeParentOrder(candidate, parentId, { nodeType: 'bookmark', id: entry.id, index: input.index });
  if (!commit(candidate)) {
    return { ok: false, error: 'persist-failed', snapshot: getBookmarkSnapshot() };
  }
  return { ok: true, createdId: entry.id, snapshot: getBookmarkSnapshot() };
}

/** 编辑已有书签（名称、URL、所属文件夹与排序）。 */
export function updateBookmark(input: WebBookmarkUpdateInput): WebBookmarkMutationResult {
  const data = load();
  if (futureVersionLocked) return { ok: false, error: 'locked', snapshot: getBookmarkSnapshot() };
  const current = data.entries.find((e) => e.id === input.id);
  if (!current) return { ok: false, error: 'not-found', snapshot: getBookmarkSnapshot() };

  let nextUrl = current.url;
  if (input.url !== undefined) {
    const normalized = normalizeBookmarkHttpUrl(input.url);
    if (!normalized) return { ok: false, error: 'invalid-url', snapshot: getBookmarkSnapshot() };
    nextUrl = normalized;
  }

  const candidate = cloneStore(data);
  const entry = candidate.entries.find((e) => e.id === input.id)!;
  const nextTitle =
    input.title !== undefined ? normalizeBookmarkTitle(input.title, nextUrl) : entry.title;
  const oldParentId = resolveBookmarkFolderId(candidate.folders, entry.parentId);
  let nextParentId = oldParentId;
  if (input.parentId !== undefined) {
    if (!isBookmarkRootId(input.parentId) && !candidate.folders.some((f) => f.id === input.parentId)) {
      return { ok: false, error: 'invalid-parent', snapshot: getBookmarkSnapshot() };
    }
    nextParentId = input.parentId;
  }

  entry.url = nextUrl;
  entry.title = nextTitle;
  entry.parentId = nextParentId;
  entry.folder = deriveLegacyFolderPath(candidate.folders, nextParentId);
  entry.updatedAt = Date.now();

  if (nextParentId !== oldParentId || input.index !== undefined) {
    candidate.lastFolderId = nextParentId;
    renormalizeParentOrder(candidate, nextParentId, { nodeType: 'bookmark', id: entry.id, index: input.index });
    if (nextParentId !== oldParentId) renormalizeParentOrder(candidate, oldParentId);
  }
  if (!commit(candidate)) {
    return { ok: false, error: 'persist-failed', snapshot: getBookmarkSnapshot() };
  }
  return { ok: true, snapshot: getBookmarkSnapshot() };
}

export function deleteBookmark(id: string): WebBookmarkMutationResult {
  const data = load();
  if (futureVersionLocked) return { ok: false, error: 'locked', snapshot: getBookmarkSnapshot() };
  const existing = data.entries.find((e) => e.id === id);
  if (!existing) return { ok: false, error: 'not-found', snapshot: getBookmarkSnapshot() };
  const candidate = cloneStore(data);
  const pid = resolveBookmarkFolderId(candidate.folders, existing.parentId);
  candidate.entries = candidate.entries.filter((e) => e.id !== id);
  renormalizeParentOrder(candidate, pid);
  if (!commit(candidate)) {
    return { ok: false, error: 'persist-failed', snapshot: getBookmarkSnapshot() };
  }
  return { ok: true, snapshot: getBookmarkSnapshot() };
}

export function createBookmarkFolder(input: WebBookmarkFolderCreateInput): WebBookmarkMutationResult {
  const data = load();
  if (futureVersionLocked) return { ok: false, error: 'locked', snapshot: getBookmarkSnapshot() };
  const title = normalizeFolderTitle(input.title);
  if (!title) return { ok: false, error: 'invalid-title', snapshot: getBookmarkSnapshot() };
  if (data.folders.length >= FOLDER_CAP) {
    return { ok: false, error: 'cap-reached', snapshot: getBookmarkSnapshot() };
  }
  const candidate = cloneStore(data);
  const parentId = resolveBookmarkFolderId(candidate.folders, input.parentId ?? WEB_BOOKMARK_ROOT_BAR);
  const folder: WebBookmarkFolder = {
    id: randomUUID(),
    parentId,
    title,
    order: nextOrderInParent(candidate, parentId),
    createdAt: Date.now(),
  };
  candidate.folders.push(folder);
  candidate.lastFolderId = folder.id;
  renormalizeParentOrder(candidate, parentId, { nodeType: 'folder', id: folder.id, index: input.index });
  if (!commit(candidate)) {
    return { ok: false, error: 'persist-failed', snapshot: getBookmarkSnapshot() };
  }
  return { ok: true, createdId: folder.id, snapshot: getBookmarkSnapshot() };
}

export function updateBookmarkFolder(input: WebBookmarkFolderUpdateInput): WebBookmarkMutationResult {
  const data = load();
  if (futureVersionLocked) return { ok: false, error: 'locked', snapshot: getBookmarkSnapshot() };
  const existing = data.folders.find((f) => f.id === input.id);
  if (!existing) return { ok: false, error: 'not-found', snapshot: getBookmarkSnapshot() };

  let nextTitle = existing.title;
  if (input.title !== undefined) {
    const clean = normalizeFolderTitle(input.title);
    if (!clean) return { ok: false, error: 'invalid-title', snapshot: getBookmarkSnapshot() };
    nextTitle = clean;
  }

  const candidate = cloneStore(data);
  const folder = candidate.folders.find((f) => f.id === input.id)!;
  const oldParentId = folder.parentId;
  let nextParentId = oldParentId;
  if (input.parentId !== undefined) {
    if (!isBookmarkRootId(input.parentId) && !candidate.folders.some((f) => f.id === input.parentId)) {
      return { ok: false, error: 'invalid-parent', snapshot: getBookmarkSnapshot() };
    }
    if (wouldCreateBookmarkFolderCycle(candidate.folders, folder.id, input.parentId)) {
      return { ok: false, error: 'cycle', snapshot: getBookmarkSnapshot() };
    }
    nextParentId = input.parentId;
  }

  folder.title = nextTitle;
  folder.parentId = nextParentId;
  folder.updatedAt = Date.now();
  if (nextParentId !== oldParentId || input.index !== undefined) {
    renormalizeParentOrder(candidate, nextParentId, { nodeType: 'folder', id: folder.id, index: input.index });
    if (nextParentId !== oldParentId) renormalizeParentOrder(candidate, oldParentId);
  }
  refreshLegacyFolderStrings(candidate);
  if (!commit(candidate)) {
    return { ok: false, error: 'persist-failed', snapshot: getBookmarkSnapshot() };
  }
  return { ok: true, snapshot: getBookmarkSnapshot() };
}

export function deleteBookmarkFolder(id: string): WebBookmarkMutationResult {
  const data = load();
  if (futureVersionLocked) return { ok: false, error: 'locked', snapshot: getBookmarkSnapshot() };
  const target = data.folders.find((f) => f.id === id);
  if (!target) return { ok: false, error: 'not-found', snapshot: getBookmarkSnapshot() };
  const candidate = cloneStore(data);
  const parentId = target.parentId;
  const toDelete = collectDescendantFolderIds(candidate.folders, id);
  candidate.folders = candidate.folders.filter((f) => !toDelete.has(f.id));
  candidate.entries = candidate.entries.filter((e) => !e.parentId || !toDelete.has(e.parentId));
  if (candidate.lastFolderId && toDelete.has(candidate.lastFolderId)) {
    candidate.lastFolderId = isBookmarkRootId(parentId) || candidate.folders.some((f) => f.id === parentId)
      ? parentId
      : WEB_BOOKMARK_ROOT_BAR;
  }
  renormalizeParentOrder(candidate, parentId);
  if (!commit(candidate)) {
    return { ok: false, error: 'persist-failed', snapshot: getBookmarkSnapshot() };
  }
  return { ok: true, snapshot: getBookmarkSnapshot() };
}

export function moveBookmarkNode(input: WebBookmarkMoveInput): WebBookmarkMutationResult {
  if (input.nodeType === 'folder') {
    return updateBookmarkFolder({
      id: input.id,
      parentId: input.targetParentId,
      index: input.targetIndex,
    });
  }
  return updateBookmark({
    id: input.id,
    parentId: input.targetParentId,
    index: input.targetIndex,
  });
}

export interface ChromeBookmarkImportInputItem {
  url: string;
  title: string;
  folder: string;
  rootId?: WebBookmarkRootId;
  folderSegments?: readonly string[];
}

/** Chrome 书签导入明细：按「父文件夹 + URL」去重，保留不同目录下同一 URL 并返回 changed 与锁/写盘错误。 */
export function importChromeBookmarksDetailed(
  items: ChromeBookmarkImportInputItem[],
): { added: number; changed: boolean; error?: 'locked' | 'persist-failed' } {
  const data = load();
  if (futureVersionLocked) return { added: 0, changed: false, error: 'locked' };
  const candidate = cloneStore(data);
  const byFolderUrl = new Map<string, WebBookmark>(
    candidate.entries.map((e) => [`${resolveBookmarkFolderId(candidate.folders, e.parentId)}\0${e.url}`, e]),
  );
  let added = 0;
  let changed = false;
  for (const item of items.slice(0, 500)) {
    const url = normalizeStrictHttpUrl(item.url);
    if (!url) continue;
    const resolved =
      item.rootId && item.folderSegments
        ? { rootId: item.rootId, segments: [...item.folderSegments] }
        : splitChromeFolderPath(item.folder);
    const parentId = resolved.segments.length > 0
      ? ensureFolderChain(candidate, resolved.rootId, resolved.segments)
      : resolved.rootId;
    const key = `${parentId}\0${url}`;
    const prev = byFolderUrl.get(key);
    if (prev) {
      if (!prev.title || prev.title === normalizeBookmarkTitle('', url)) {
        const nextTitle = normalizeBookmarkTitle(item.title, url);
        if (nextTitle !== prev.title) {
          prev.title = nextTitle;
          prev.updatedAt = Date.now();
          changed = true;
        }
      }
      continue;
    }
    if (candidate.entries.length >= BOOKMARK_CAP) break;
    const entry: WebBookmark = {
      id: randomUUID(),
      url,
      title: normalizeBookmarkTitle(item.title, url),
      source: 'chrome',
      folder: item.folder || deriveLegacyFolderPath(candidate.folders, parentId),
      parentId,
      order: nextOrderInParent(candidate, parentId),
      createdAt: Date.now(),
    };
    byFolderUrl.set(key, entry);
    candidate.entries.push(entry);
    added += 1;
    changed = true;
  }
  if (!changed) return { added: 0, changed: false };
  renormalizeParentOrder(candidate, WEB_BOOKMARK_ROOT_BAR);
  renormalizeParentOrder(candidate, WEB_BOOKMARK_ROOT_OTHER);
  for (const folder of candidate.folders) renormalizeParentOrder(candidate, folder.id);
  if (!commit(candidate)) return { added: 0, changed: false, error: 'persist-failed' };
  return { added, changed: true };
}

/** Chrome 书签导入：返回新增条数（保持老签名兼容）。 */
export function importChromeBookmarks(items: ChromeBookmarkImportInputItem[]): number {
  return importChromeBookmarksDetailed(items).added;
}

export function importBookmarksFromHtml(
  html: string,
  fallbackParentId?: string,
): { ok: boolean; error?: 'locked' | 'persist-failed'; added: number; snapshot: WebBookmarkSnapshot } {
  const data = load();
  if (futureVersionLocked) {
    return { ok: false, error: 'locked', added: 0, snapshot: getBookmarkSnapshot() };
  }
  const items = parseBookmarksHtml(html);
  const candidate = cloneStore(data);
  const existingKeys = new Set(
    candidate.entries.map((e) => `${resolveBookmarkFolderId(candidate.folders, e.parentId)}\0${e.url}`),
  );
  const baseParent = resolveBookmarkFolderId(candidate.folders, fallbackParentId ?? WEB_BOOKMARK_ROOT_BAR);
  let added = 0;
  for (const item of items) {
    if (candidate.entries.length >= BOOKMARK_CAP) break;
    const targetRoot = item.rootId ?? (item.isToolbarRoot ? WEB_BOOKMARK_ROOT_BAR : baseParent);
    const parentId = item.folderSegments.length > 0
      ? ensureFolderChain(candidate, targetRoot, item.folderSegments)
      : targetRoot;
    const dedupeKey = `${parentId}\0${item.url}`;
    if (existingKeys.has(dedupeKey)) continue;
    candidate.entries.push({
      id: randomUUID(),
      url: item.url,
      title: item.title,
      source: 'user',
      parentId,
      folder: deriveLegacyFolderPath(candidate.folders, parentId),
      order: nextOrderInParent(candidate, parentId),
      createdAt: Date.now(),
    });
    existingKeys.add(dedupeKey);
    added += 1;
  }
  if (added > 0) {
    renormalizeParentOrder(candidate, WEB_BOOKMARK_ROOT_BAR);
    renormalizeParentOrder(candidate, WEB_BOOKMARK_ROOT_OTHER);
    for (const folder of candidate.folders) renormalizeParentOrder(candidate, folder.id);
    if (!commit(candidate)) {
      return { ok: false, error: 'persist-failed', added: 0, snapshot: getBookmarkSnapshot() };
    }
  }
  return { ok: true, added, snapshot: getBookmarkSnapshot() };
}

export function exportBookmarksAsHtml(labels: { bar: string; other: string }): string {
  const snap = getBookmarkSnapshot();
  return exportBookmarksHtml(snap.entries, snap.folders, labels);
}

/** 测试钩子：清内存缓存（每个用例独立 dataDir 时用）。 */
export function resetBookmarksCache(): void {
  cache = null;
  legacyV1Raw = null;
  futureVersionLocked = false;
}
