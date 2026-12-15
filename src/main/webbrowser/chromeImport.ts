/**
 * chromeImport — 从本机 Chrome/Edge profile 导入「历史记录 → 地址栏建议」与
 * 「书签 → 内置浏览器书签条」。只读两个文件：
 *  - <profile>/History（SQLite，只查 urls 表，经 sql.js asm 构建加载）
 *  - <profile>/Bookmarks（JSON，遍历书签栏/其他书签/已同步根）
 *
 * 安全边界（本次需求拍板）：
 *  - 只做一次性显式导入，不做后台同步；
 *  - cookies / Login Data / Web Data 自动填充一律不读；
 *  - 历史 URL 与 urlPool 同红线剥离 query/hash；书签保留完整 URL（用户显式资产）；
 *  - 任何 URL/标题不落日志。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { WebBookmarkRootId, WebChromeHistoryEntry, WebChromeImportRequest, WebChromeImportResult, WebChromeProfile } from '@shared/webBrowser';
import { WEB_BOOKMARK_ROOT_BAR, WEB_BOOKMARK_ROOT_OTHER } from '@shared/webBrowser';
import { cutText } from '@shared/text';
import { browserProfileRoots } from '../util/chromeProfiles';
import { log } from '../log/logger';
import { importChromeBookmarksDetailed, listBookmarks, readFileBoundedUtf8, type ChromeBookmarkImportInputItem } from './bookmarks';
import { listChromeHistory, mergeChromeHistory } from './chromeHistoryStore';
import { L } from '../i18n';

// sql.js asm 构建：纯 JS，无 wasm 文件，Electron main / vitest 均可直接加载。
import initSqlJs from 'sql.js/dist/sql-asm.js';

/** History SQLite 大小护栏：超过则拒绝加载，避免在 JS/WASM 堆里 OOM。 */
const MAX_HISTORY_DB_BYTES = 512 * 1024 * 1024;
/** Bookmarks JSON 大小护栏：先 stat 再 readFile，防超大 JSON 撑爆堆内存。 */
const MAX_CHROME_BOOKMARKS_BYTES = 32 * 1024 * 1024;
/** 单次查询最多取的历史条数（sql.js 全库加载后再截断，限制内存侧结果集）。 */
const HISTORY_QUERY_LIMIT = 1000;
/** 导入到地址栏建议的最大条数（chromeHistoryStore 还会再截 300）。 */
const HISTORY_IMPORT_LIMIT = 500;

interface SqlJsDatabase {
  exec(sql: string): Array<{ columns: string[]; values: unknown[][] }>;
  close?: () => void;
}

interface SqlJsStatic {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
}

let sqlPromise: Promise<SqlJsStatic> | undefined;

function loadSql(): Promise<SqlJsStatic> {
  if (!sqlPromise) {
    sqlPromise = (initSqlJs as () => Promise<SqlJsStatic>)().then((SQL) => SQL);
    sqlPromise.catch(() => {
      sqlPromise = undefined; // 失败允许下次重试
    });
  }
  return sqlPromise;
}

/** Chrome/Edge 的 WebKit epoch（1601-01-01）到 Unix epoch 的毫秒差。 */
function chromeTimeToMs(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const ms = Math.floor(n / 1000 - 11644473600000);
  return ms > 0 ? ms : 0;
}

/** 历史建议 URL 剥离 query/hash（与 urlPool 同一条隐私红线）。 */
export function stripForSuggestions(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin + u.pathname;
  } catch {
    return null;
  }
}

const CHROME_REDUNDANT_ROOT_TITLE: Record<WebBookmarkRootId, Set<string>> = {
  bar: new Set(['bookmark_bar', '书签栏', 'Bookmarks bar', 'Bookmarks Bar']),
  other: new Set(['other', 'synced', '其他书签', 'Other bookmarks', 'Other Bookmarks']),
};

/** 纯函数：结构化解析 Chrome Bookmarks JSON，保留文件名中原本的斜杠不拆段，并按「目录 + URL」去重。 */
export function parseChromeBookmarksStructured(raw: string): ChromeBookmarkImportInputItem[] {
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  const roots = data as { roots?: Record<string, unknown> };
  const out: ChromeBookmarkImportInputItem[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown, rootId: WebBookmarkRootId, rootKey: string, segments: string[]): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as { type?: string; name?: string; url?: string; children?: unknown[] };
    if (n.type === 'url' && typeof n.url === 'string' && n.url.startsWith('http')) {
      const folder = [rootKey, ...segments].filter(Boolean).join('/');
      const key = `${rootId}\0${segments.join('\0')}\0${n.url}`;
      if (out.length >= 500 || seen.has(key)) return;
      seen.add(key);
      out.push({
        url: n.url,
        title: cutText(String(n.name ?? n.url), 300),
        folder,
        rootId,
        folderSegments: segments,
      });
      return;
    }
    if (n.type === 'folder' && Array.isArray(n.children)) {
      const seg = cutText(String(n.name ?? '').trim(), 80);
      const nextSegments =
        segments.length === 0 && seg && CHROME_REDUNDANT_ROOT_TITLE[rootId].has(seg)
          ? segments
          : seg
            ? [...segments, seg]
            : segments;
      for (const child of n.children) walk(child, rootId, rootKey, nextSegments);
    }
  };
  for (const key of ['bookmark_bar', 'other', 'synced'] as const) {
    const root = roots.roots?.[key];
    if (root && typeof root === 'object') {
      const rootId: WebBookmarkRootId = key === 'bookmark_bar' ? WEB_BOOKMARK_ROOT_BAR : WEB_BOOKMARK_ROOT_OTHER;
      const rootObj = root as { children?: unknown[] };
      if (Array.isArray(rootObj.children)) {
        for (const child of rootObj.children) walk(child, rootId, key, []);
      } else {
        walk(root, rootId, key, []);
      }
    }
  }
  return out;
}

/** 纯函数（旧兼容签名）：从 Chrome Bookmarks JSON 解析书签（书签栏 / 其他书签 / 已同步）。 */
export function parseChromeBookmarks(raw: string): Array<{ url: string; title: string; folder: string }> {
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  const roots = data as { roots?: Record<string, unknown> };
  const out: Array<{ url: string; title: string; folder: string }> = [];
  const seen = new Set<string>();
  const walk = (node: unknown, folder: string): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as { type?: string; name?: string; url?: string; children?: unknown[] };
    if (n.type === 'url' && typeof n.url === 'string' && n.url.startsWith('http')) {
      const key = `${folder}\0${n.url}`;
      if (out.length >= 500 || seen.has(key)) return;
      seen.add(key);
      out.push({ url: n.url, title: cutText(String(n.name ?? n.url), 300), folder });
      return;
    }
    if (n.type === 'folder' && Array.isArray(n.children)) {
      const name = cutText(String(n.name ?? ''), 80);
      const childFolder = folder ? `${folder}/${name}` : name;
      for (const child of n.children) walk(child, childFolder);
    }
  };
  for (const key of ['bookmark_bar', 'other', 'synced']) {
    const root = roots.roots?.[key];
    if (root && typeof root === 'object') walk(root, key);
  }
  return out;
}

/** 解析 Local State 里 profile.info_cache 的展示名。 */
export function chromeProfileNames(profileRoot: string): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const raw = JSON.parse(readFileSync(join(profileRoot, 'Local State'), 'utf8').replace(/^\uFEFF/, '')) as {
      profile?: { info_cache?: Record<string, { name?: string }> };
    };
    const cache = raw.profile?.info_cache ?? {};
    for (const [dir, info] of Object.entries(cache)) {
      if (info?.name) names.set(dir, String(info.name));
    }
  } catch {
    /* 读取失败就用目录名 */
  }
  return names;
}

function humanizeProfile(dir: string): string {
  if (dir === 'Default') return 'Default';
  const m = dir.match(/^Profile\s+(\d+)$/i);
  return m ? `Profile ${m[1]}` : dir;
}

/** 枚举可导入的 Chrome/Edge profiles（Default + Profile N，需含 History 或 Bookmarks）。 */
export function listChromeProfiles(): WebChromeProfile[] {
  const out: WebChromeProfile[] = [];
  for (const spec of browserProfileRoots()) {
    const names = chromeProfileNames(spec.profileDir);
    let dirs: string[] = [];
    try {
      dirs = readdirSync(spec.profileDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && (d.name === 'Default' || /^Profile\s+\d+$/i.test(d.name)))
        .map((d) => d.name);
    } catch {
      continue;
    }
    if (!dirs.includes('Default') && existsSync(join(spec.profileDir, 'Default'))) dirs.unshift('Default');
    for (const dir of dirs.sort()) {
      const profileDir = join(spec.profileDir, dir);
      const hasHistory = existsSync(join(profileDir, 'History'));
      const hasBookmarks = existsSync(join(profileDir, 'Bookmarks'));
      if (!hasHistory && !hasBookmarks) continue;
      const channel = spec.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const legacyId = (spec.kind === 'chrome' && spec.label === 'Chrome') || (spec.kind === 'edge' && spec.label === 'Edge');
      out.push({
        id: legacyId ? `${spec.kind}-${dir}` : `${spec.kind}-${channel || 'channel'}-${dir}`,
        browser: spec.kind as WebChromeProfile['browser'],
        browserLabel: spec.label,
        profileName: names.get(dir) || humanizeProfile(dir),
        profileDir,
        hasHistory,
        hasBookmarks,
      });
    }
  }
  return out;
}

function findProfile(id: string): WebChromeProfile | undefined {
  return listChromeProfiles().find((p) => p.id === id);
}

/** 用指定 sql.js 实例解析 History 字节（生产与测试共用；测试可同步构造 SQL）。 */
export function parseChromeHistoryWith(
  SQL: SqlJsStatic,
  buffer: Uint8Array,
): Array<Omit<WebChromeHistoryEntry, 'importedAt'>> {
  const db = new SQL.Database(buffer);
  try {
    const sql =
      'SELECT url, title, visit_count, last_visit_time FROM urls ' +
      'WHERE hidden = 0 ORDER BY last_visit_time DESC LIMIT ' + HISTORY_QUERY_LIMIT;
    const res = db.exec(sql)[0];
    if (!res) return [];
    const out = new Map<string, Omit<WebChromeHistoryEntry, 'importedAt'>>();
    for (const row of res.values) {
      const url = stripForSuggestions(row[0]);
      if (!url || out.has(url)) continue;
      const title = typeof row[1] === 'string' ? row[1].slice(0, 300) : url;
      out.set(url, {
        url,
        title,
        visitCount: Math.max(0, Math.round(Number(row[2] ?? 0) || 0)),
        lastVisitTime: chromeTimeToMs(row[3]) || Date.now(),
      });
      if (out.size >= HISTORY_IMPORT_LIMIT) break;
    }
    return [...out.values()];
  } finally {
    db.close?.();
  }
}

async function importHistoryFor(profile: WebChromeProfile): Promise<number> {
  const file = join(profile.profileDir, 'History');
  const size = statSync(file).size;
  if (size > MAX_HISTORY_DB_BYTES) {
    throw new Error(
      L(
        `History 文件过大（${Math.round(size / 1024 / 1024)}MB），暂不支持导入`,
        `History file too large (${Math.round(size / 1024 / 1024)}MB); import not supported`,
      ),
    );
  }
  const SQL = await loadSql();
  const entries = parseChromeHistoryWith(SQL, new Uint8Array(readFileSync(file)));
  if (!entries.length) {
    throw new Error(
      L('History 中没有可导入的 http(s) 访问记录', 'No importable http(s) history entries found'),
    );
  }
  return mergeChromeHistory(entries);
}

/** 执行一次显式导入。历史与书签独立：单项失败只进 errors，另一项照常。 */
export async function importChromeData(req: WebChromeImportRequest): Promise<WebChromeImportResult> {
  const profile = findProfile(req.profileId);
  if (!profile) {
    return {
      ok: false,
      profileName: '',
      historyImported: 0,
      bookmarksImported: 0,
      errors: [
        L(
          '找不到所选 Chrome/Edge profile（可能已被删除）',
          'Selected Chrome/Edge profile not found (may have been deleted)',
        ),
      ],
    };
  }
  const errors: string[] = [];
  let historyImported = 0;
  let bookmarksImported = 0;
  let bookmarksChanged = false;
  for (const kind of req.kinds) {
    try {
      if (kind === 'history') {
        if (!profile.hasHistory) {
          throw new Error(L('该 profile 没有 History 文件', 'This profile has no History file'));
        }
        historyImported = await importHistoryFor(profile);
      } else if (kind === 'bookmarks') {
        if (!profile.hasBookmarks) {
          throw new Error(L('该 profile 没有 Bookmarks 文件', 'This profile has no Bookmarks file'));
        }
        const bmPath = join(profile.profileDir, 'Bookmarks');
        const readRes = await readFileBoundedUtf8(bmPath, MAX_CHROME_BOOKMARKS_BYTES);
        if (!readRes.ok) {
          throw new Error(
            readRes.error === 'file-too-large'
              ? L('Bookmarks 文件超过 32 MiB 限制', 'Bookmarks file exceeds 32 MiB limit')
              : L('无法读取 Bookmarks 文件', 'Could not read Bookmarks file'),
          );
        }
        const items = parseChromeBookmarksStructured(readRes.content);
        if (!items.length) {
          throw new Error(
            L('Bookmarks 中没有可导入的 http(s) 书签', 'No importable http(s) bookmarks found'),
          );
        }
        const res = importChromeBookmarksDetailed(items);
        if (res.error === 'locked') {
          throw new Error(
            L('书签数据已被更高版本锁定为只读，无法导入', 'Bookmarks file is locked read-only by a newer version'),
          );
        }
        if (res.error === 'persist-failed') {
          throw new Error(
            L('书签写入磁盘失败，导入未保存', 'Could not persist imported bookmarks to disk'),
          );
        }
        bookmarksImported = res.added;
        bookmarksChanged = res.changed;
      }
    } catch (err) {
      errors.push(
        `${kind === 'history' ? L('历史', 'History') : L('书签', 'Bookmarks')}${L('：', ': ')}${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  log.info('web.chromeImport', 'import finished', {
    profile: profile.id,
    historyImported,
    bookmarksImported,
    errors: errors.length,
  });
  return {
    ok: errors.length === 0,
    profileName: profile.profileName,
    historyImported,
    bookmarksImported,
    bookmarksChanged,
    errors,
  };
}

export { listChromeHistory, listBookmarks };
