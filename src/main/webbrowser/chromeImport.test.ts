/**
 * chromeImport / chromeHistoryStore / bookmarks 单测：
 * - Chrome History SQLite 解析（sql.js 真实 asm 构建）：http(s) 过滤、hidden 忽略、
 *   按 last_visit_time 降序、query/hash 剥离、去重、Chrome 时间戳换算；
 * - Chrome Bookmarks JSON 遍历（bookmark_bar/other/synced、嵌套文件夹）；
 * - 历史建议持久化合并/删除；
 * - 书签新增/去重/Chrome 导入/删除。
 * electron 与 logger mock，每个用例独立 userData。
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import initSqlJs from 'sql.js/dist/sql-asm.js';

import { setMainLang } from '../i18n';

const fsWriteHook = vi.hoisted(() => ({
  onWriteSync: null as ((origWrite: (...args: unknown[]) => number, ...args: unknown[]) => number) | null,
  fixedUuid: null as string | null,
}));

vi.mock('node:crypto', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:crypto')>();
  return {
    ...orig,
    randomUUID: () => (fsWriteHook.fixedUuid ?? orig.randomUUID()) as `${string}-${string}-${string}-${string}-${string}`,
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:fs')>();
  return {
    ...orig,
    writeSync: ((...args: unknown[]) => {
      if (fsWriteHook.onWriteSync) {
        return fsWriteHook.onWriteSync(orig.writeSync as unknown as (...a: unknown[]) => number, ...args);
      }
      return (orig.writeSync as unknown as (...a: unknown[]) => number)(...args);
    }) as typeof orig.writeSync,
  };
});

let dataDir = '';

vi.mock('electron', () => ({
  app: { getPath: () => dataDir },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../util/chromeProfiles', () => ({ browserProfileRoots: vi.fn() }));

import {
  addBookmark,
  createBookmark,
  createBookmarkFolder,
  deleteBookmark,
  deleteBookmarkFolder,
  exportBookmarksAsHtml,
  getBookmarkSnapshot,
  importBookmarksFromHtml,
  importChromeBookmarks,
  importChromeBookmarksDetailed,
  listBookmarks,
  moveBookmarkNode,
  readFileBoundedUtf8,
  removeBookmark,
  resetBookmarksCache,
  setBookmarksBarVisible,
  updateBookmark,
  updateBookmarkFolder,
} from './bookmarks';
import { listChromeHistory, mergeChromeHistory, removeChromeHistory, resetChromeHistoryCache } from './chromeHistoryStore';
import { chromeProfileNames, importChromeData, listChromeProfiles, parseChromeBookmarks, parseChromeBookmarksStructured, parseChromeHistoryWith, stripForSuggestions } from './chromeImport';
import { browserProfileRoots } from '../util/chromeProfiles';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cyberslots-chrome-import-test-'));
  resetChromeHistoryCache();
  resetBookmarksCache();
});

/** 2026-08-15T00:00:00Z → Chrome History microsecond epoch。 */
const NOW_MS = Date.UTC(2026, 7, 15, 0, 0, 0);
const chromeMicros = (ms: number): number => (ms + 11644473600000) * 1000;

type TestSql = Parameters<typeof parseChromeHistoryWith>[0];
function historyDb(SQL: TestSql, rows: Array<{ url: string; title: string; visits: number; lastMs: number; hidden?: number }>): Uint8Array {
  const db = new SQL.Database() as unknown as {
    run(sql: string, params?: unknown[]): void;
    export(): Uint8Array;
    close(): void;
  };
  db.run('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER, hidden INTEGER DEFAULT 0)');
  for (const r of rows) db.run('INSERT INTO urls(url,title,visit_count,last_visit_time,hidden) VALUES (?,?,?,?,?)', [
    r.url, r.title, r.visits, chromeMicros(r.lastMs), r.hidden ?? 0,
  ]);
  const out = new Uint8Array(db.export());
  db.close();
  return out;
}

describe('chromeImport profile 身份', () => {
  it('Chrome Stable/Beta/Canary 同名 Default 不再共用导入 ID，稳定版保留旧 ID', () => {
    const specs = [
      { label: 'Chrome', kind: 'chrome', profileDir: join(dataDir, 'chrome'), exe: '' },
      { label: 'Chrome Beta', kind: 'chrome', profileDir: join(dataDir, 'beta'), exe: '' },
      { label: 'Chrome Canary', kind: 'chrome', profileDir: join(dataDir, 'canary'), exe: '' },
    ];
    for (const spec of specs) mkdirSync(join(spec.profileDir, 'Default'), { recursive: true });
    for (const spec of specs) writeFileSync(join(spec.profileDir, 'Default', 'Bookmarks'), '{"roots":{}}', 'utf8');
    vi.mocked(browserProfileRoots).mockReturnValue(specs as never);
    const profiles = listChromeProfiles();
    expect(profiles.map((p) => p.id)).toEqual([
      'chrome-Default',
      'chrome-chrome-beta-Default',
      'chrome-chrome-canary-Default',
    ]);
    expect(new Set(profiles.map((p) => p.id)).size).toBe(3);
  });
});

describe('chromeImport 解析', () => {
  it('stripForSuggestions：只留 http(s) 且剥离 query/hash', () => {
    expect(stripForSuggestions('https://a.example/x/y?a=1#z')).toBe('https://a.example/x/y');
    expect(stripForSuggestions('http://a.example/')).toBe('http://a.example/');
    expect(stripForSuggestions('chrome://settings')).toBeNull();
    expect(stripForSuggestions('file:///etc/passwd')).toBeNull();
  });

  it('parseChromeHistoryWith：过滤 hidden/非 http、时间换算与降序、同 path 去重', async () => {
    const SQL = (await initSqlJs()) as unknown as TestSql;
    const rows = historyDb(SQL, [
      { url: 'https://a.example/old?token=1#frag', title: 'A old', visits: 1, lastMs: NOW_MS - 2000 },
      { url: 'https://a.example/old?token=2', title: 'A newer', visits: 3, lastMs: NOW_MS - 1000 },
      { url: 'https://b.example/page', title: 'B', visits: 7, lastMs: NOW_MS },
      { url: 'chrome://settings/', title: 'Settings', visits: 99, lastMs: NOW_MS + 5000 },
      { url: 'https://hidden.example/', title: 'Hidden', visits: 9, lastMs: NOW_MS + 4000, hidden: 1 },
    ]);
    const entries = parseChromeHistoryWith(SQL, rows);
    expect(entries.map((e) => e.url)).toEqual(['https://b.example/page', 'https://a.example/old']);
    expect(entries[0]).toMatchObject({ title: 'B', visitCount: 7, lastVisitTime: NOW_MS });
    expect(entries[1]?.visitCount).toBe(3); // 同 path 保留较新/较大 visitCount 的那条
  });

  it('parseChromeBookmarks：遍历书签栏/其他书签/已同步，只收 http(s)，保留文件夹路径', () => {
    const raw = JSON.stringify({
      roots: {
        bookmark_bar: {
          type: 'folder', name: '书签栏',
          children: [
            { type: 'url', name: 'Dev', url: 'https://dev.example.com/' },
            { type: 'folder', name: 'Docs', children: [{ type: 'url', name: 'Doc', url: 'https://docs.example.com/a?x=1' }] },
            { type: 'url', name: 'Bad', url: 'chrome://settings' },
          ],
        },
        other: { type: 'folder', name: '其他书签', children: [{ type: 'url', name: 'Other', url: 'https://other.example.com/' }] },
        synced: { type: 'folder', name: '移动设备书签', children: [] },
      },
    });
    const items = parseChromeBookmarks(raw);
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({ url: 'https://dev.example.com/', title: 'Dev', folder: 'bookmark_bar/书签栏' });
    expect(items[1]?.folder).toBe('bookmark_bar/书签栏/Docs');
    expect(items.map((i) => i.url)).toContain('https://other.example.com/');
  });

  it('chromeProfileNames：读 Local State 的 profile.info_cache，缺失时回退目录名', () => {
    const root = join(dataDir, 'profiles');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Person 1' }, 'Profile 1': { name: 'Work' } } } }));
    expect(chromeProfileNames(root)).toEqual(new Map([['Default', 'Person 1'], ['Profile 1', 'Work']]));
  });
});

describe('chromeHistoryStore / bookmarks store', () => {
  it('历史建议合并/去重/上限外排序，删除单条', () => {
    const added = mergeChromeHistory([
      { url: 'https://a.example/path', title: 'A', visitCount: 2, lastVisitTime: 2 },
      { url: 'https://b.example/path', title: 'B', visitCount: 5, lastVisitTime: 3 },
      { url: 'https://a.example/path', title: 'A2', visitCount: 4, lastVisitTime: 1 },
    ]);
    expect(added).toBe(2);
    const list = listChromeHistory();
    expect(list.map((e) => e.url)).toEqual(['https://b.example/path', 'https://a.example/path']);
    expect(list[1]).toMatchObject({ title: 'A2', visitCount: 4, lastVisitTime: 2 });
    expect(removeChromeHistory('https://a.example/path')).toHaveLength(1);
    const file = join(dataDir, 'web-chrome-history.json');
    expect(existsSync(file)).toBe(true);
  });

  it('书签：新增去重刷新标题、Chrome 导入不改用户来源、删除', () => {
    expect(addBookmark('https://a.example/x?a=1', 'A')).toHaveLength(1);
    // 同 URL 再星标 = 刷新标题，不产生第二条
    const afterTitle = addBookmark('https://a.example/x?a=1', 'A2');
    expect(afterTitle).toHaveLength(1);
    expect(afterTitle[0]?.title).toBe('A2');

    // Chrome 导入同 URL 不覆盖用户书签；新 URL 标 chrome 来源与 folder
    expect(importChromeBookmarks([
      { url: 'https://a.example/x?a=1', title: 'Imported A', folder: 'bookmark_bar' },
      { url: 'https://b.example/', title: 'B', folder: 'other/Dev' },
    ])).toBe(1);
    const list = listBookmarks();
    expect(list).toHaveLength(2);
    const a = list.find((b) => b.url === 'https://a.example/x?a=1')!;
    expect(a.source).toBe('user');
    const b = list.find((x) => x.url === 'https://b.example/')!;
    expect(b).toMatchObject({ source: 'chrome', folder: 'other/Dev' });

    expect(removeBookmark(b.id)).toHaveLength(1);
    expect(readFileSync(join(dataDir, 'web-bookmarks.json'), 'utf8')).toContain('https://a.example/x?a=1');
  });

  it('书签 V2 CRUD：编辑标题/URL/文件夹、文件夹增删改与防成环、排序移动与 HTML 导入导出', () => {
    const f1 = createBookmarkFolder({ title: '工作区', parentId: 'bar' });
    expect(f1.ok).toBe(true);
    const f2 = createBookmarkFolder({ title: '文档', parentId: f1.createdId });
    expect(f2.ok).toBe(true);

    // 不允许把父文件夹移动到子文件夹下（防成环）
    const cycle = updateBookmarkFolder({ id: f1.createdId!, parentId: f2.createdId! });
    expect(cycle.ok).toBe(false);
    expect(cycle.error).toBe('cycle');

    // 创建书签（自动补全协议）并编辑标题/URL/所属文件夹
    const created = createBookmark({ url: 'localhost:5173/app', title: '本地应用', parentId: f2.createdId });
    expect(created.ok).toBe(true);
    const bid = created.createdId!;
    const edited = updateBookmark({ id: bid, title: '新应用名', url: 'example.com/v2?x=1', parentId: 'other' });
    expect(edited.ok).toBe(true);
    const updated = edited.snapshot.entries.find((e) => e.id === bid)!;
    expect(updated.title).toBe('新应用名');
    expect(updated.url).toBe('https://example.com/v2?x=1');
    expect(updated.parentId).toBe('other');
    expect(updated.folder).toBe('other');

    // 非法 URL 拒绝更新且不破坏原值
    const badUrl = updateBookmark({ id: bid, url: 'javascript:alert(1)' });
    expect(badUrl.ok).toBe(false);
    expect(badUrl.error).toBe('invalid-url');
    expect(getBookmarkSnapshot().entries.find((e) => e.id === bid)?.url).toBe('https://example.com/v2?x=1');

    // 移动排序与显隐切换
    const moved = moveBookmarkNode({ nodeType: 'bookmark', id: bid, targetParentId: f2.createdId!, targetIndex: 0 });
    expect(moved.ok).toBe(true);
    expect(setBookmarksBarVisible(false).showBar).toBe(false);
    resetBookmarksCache();
    expect(getBookmarkSnapshot().showBar).toBe(false);

    // 导出与导入 HTML
    const html = exportBookmarksAsHtml({ bar: '书签栏', other: '其他书签' });
    expect(html).toContain('https://example.com/v2?x=1');
    const htmlImport = importBookmarksFromHtml(
      '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3><DL><DT><A HREF="https://new.example/">New</A></DL></DL>',
    );
    expect(htmlImport.added).toBe(1);

    // 级联删除文件夹同步移除下属子文件夹与书签
    const delFolder = deleteBookmarkFolder(f1.createdId!);
    expect(delFolder.ok).toBe(true);
    expect(delFolder.snapshot.folders).toHaveLength(0);
    expect(delFolder.snapshot.entries.some((e) => e.id === bid)).toBe(false);

    const newEntry = delFolder.snapshot.entries.find((e) => e.url === 'https://new.example/')!;
    expect(deleteBookmark(newEntry.id).snapshot.entries).toHaveLength(0);
  });

  it('兼容迁移 V1 web-bookmarks.json 并留存 web-bookmarks.v1.bak', () => {
    writeFileSync(
      join(dataDir, 'web-bookmarks.json'),
      JSON.stringify({
        entries: [
          { id: 'legacy-1', url: 'https://a.example/', title: 'A', source: 'chrome', folder: 'bookmark_bar/书签栏/Dev', createdAt: 10 },
          { id: 'legacy-2', url: 'https://b.example/', title: 'B', source: 'user', createdAt: 20 },
        ],
      }),
      'utf8',
    );
    const snap = getBookmarkSnapshot();
    expect(snap.folders).toHaveLength(1);
    expect(snap.folders[0]?.title).toBe('Dev');
    expect(snap.folders[0]?.parentId).toBe('bar');
    expect(snap.entries.find((e) => e.id === 'legacy-1')?.parentId).toBe(snap.folders[0]?.id);
    expect(snap.entries.find((e) => e.id === 'legacy-2')?.parentId).toBe('bar');

    // 首次写入 V2 时生成 .v1.bak 备份
    setBookmarksBarVisible(false);
    expect(existsSync(join(dataDir, 'web-bookmarks.v1.bak'))).toBe(true);
  });

  it('高版本文件只读锁定阻止所有 CRUD 与显隐写入；V1 备份失败或落盘失败均不覆盖磁盘与污染内存', () => {
    // 1. 高版本锁
    writeFileSync(
      join(dataDir, 'web-bookmarks.json'),
      JSON.stringify({ version: 99, folders: [], entries: [] }),
      'utf8',
    );
    const snapLocked = getBookmarkSnapshot();
    expect(snapLocked.locked).toBe(true);
    expect(createBookmark({ url: 'https://x.example/', title: 'X' })).toMatchObject({ ok: false, error: 'locked' });
    expect(createBookmarkFolder({ title: 'LockedFolder' })).toMatchObject({ ok: false, error: 'locked' });
    expect(setBookmarksBarVisible(false).showBar).toBe(true);
    expect(importBookmarksFromHtml('<A HREF="https://x.example/">X</A>')).toMatchObject({ ok: false, error: 'locked', added: 0 });
    expect(getBookmarkSnapshot().entries).toHaveLength(0);

    // 2. V1 备份路径被占用为目录时，中止 V2 覆盖，保留原始 V1 JSON
    resetBookmarksCache();
    dataDir = mkdtempSync(join(tmpdir(), 'cyberslots-bak-fail-'));
    const v1Json = JSON.stringify({
      entries: [{ id: 'v1-keep', url: 'https://keep.example/', title: 'Keep', source: 'user', createdAt: 10 }],
    });
    writeFileSync(join(dataDir, 'web-bookmarks.json'), v1Json, 'utf8');
    mkdirSync(join(dataDir, 'web-bookmarks.v1.bak'));
    expect(getBookmarkSnapshot().entries).toHaveLength(1);
    const failedCreate = createBookmark({ url: 'https://new.example/', title: 'New' });
    expect(failedCreate).toMatchObject({ ok: false, error: 'persist-failed' });
    expect(failedCreate.snapshot.entries).toHaveLength(1);
    expect(readFileSync(join(dataDir, 'web-bookmarks.json'), 'utf8')).toBe(v1Json);

    // 3. 普通落盘失败（目标路径为目录）回滚内存快照并返回 persist-failed
    resetBookmarksCache();
    dataDir = mkdtempSync(join(tmpdir(), 'cyberslots-persist-fail-'));
    mkdirSync(join(dataDir, 'web-bookmarks.json'));
    const errRes = createBookmark({ url: 'https://fail.example/', title: 'Fail' });
    expect(errRes).toMatchObject({ ok: false, error: 'persist-failed' });
    expect(getBookmarkSnapshot().entries).toHaveLength(0);
  });

  it('Chrome 斜杠目录名与不同目录同 URL 导入保真，且 Netscape HTML 导出→清空→导入不套娃', () => {
    const rawChrome = JSON.stringify({
      roots: {
        bookmark_bar: {
          type: 'folder',
          children: [
            {
              type: 'folder',
              name: 'Work/2026',
              children: [{ type: 'url', name: 'Portal', url: 'https://same.example/' }],
            },
          ],
        },
        other: {
          type: 'folder',
          children: [
            {
              type: 'folder',
              name: 'Reading',
              children: [{ type: 'url', name: 'Portal Later', url: 'https://same.example/' }],
            },
          ],
        },
      },
    });
    const parsedChrome = parseChromeBookmarksStructured(rawChrome);
    expect(parsedChrome).toHaveLength(2);
    expect(parsedChrome[0]?.folderSegments).toEqual(['Work/2026']);
    expect(importChromeBookmarksDetailed(parsedChrome)).toEqual({ added: 2, changed: true });

    const snap = getBookmarkSnapshot();
    expect(snap.folders.map((f) => f.title).sort()).toEqual(['Reading', 'Work/2026']);
    expect(snap.entries).toHaveLength(2);

    // 导出→清库→重新导入 HTML：其他书签下仍为 Reading/Portal Later（禁止变成 其他书签/其他书签/Reading）
    const exportedHtml = exportBookmarksAsHtml({ bar: '书签栏', other: '其他书签' });
    resetBookmarksCache();
    dataDir = mkdtempSync(join(tmpdir(), 'cyberslots-roundtrip-'));
    const reimported = importBookmarksFromHtml(exportedHtml, 'other');
    expect(reimported.ok).toBe(true);
    expect(reimported.added).toBe(2);
    expect(reimported.snapshot.folders.map((f) => f.title).sort()).toEqual(['Reading', 'Work/2026']);
    const readingFld = reimported.snapshot.folders.find((f) => f.title === 'Reading')!;
    expect(readingFld.parentId).toBe('other');
  });

  describe('importChromeData (English localization)', () => {
    afterEach(() => {
      setMainLang('zh');
    });

    it('mainLang=en 时 profile 缺失、缺文件与无合法书签均返回英文错误', async () => {
      setMainLang('en');
      const mockedRoots = vi.mocked(browserProfileRoots);
      mockedRoots.mockReturnValue([]);

      const missing = await importChromeData({ profileId: 'nonexistent', kinds: ['history'] });
      expect(missing.ok).toBe(false);
      expect(missing.errors).toEqual(['Selected Chrome/Edge profile not found (may have been deleted)']);

      const root = join(dataDir, 'chrome-root');
      const def = join(root, 'Default');
      mkdirSync(def, { recursive: true });
      writeFileSync(join(def, 'Bookmarks'), JSON.stringify({ roots: {} }));
      mockedRoots.mockReturnValue([{ kind: 'chrome', label: 'Chrome', profileDir: root } as never]);

      const partial = await importChromeData({ profileId: 'chrome-Default', kinds: ['history', 'bookmarks'] });
      expect(partial.ok).toBe(false);
      expect(partial.errors).toEqual([
        'History: This profile has no History file',
        'Bookmarks: No importable http(s) bookmarks found',
      ]);
    });
  });

  it('未来版本锁定时 setBookmarksBarVisible/importChromeData 显式报错，.v1.bak 内容不符保留原备并生成时间戳备份，readFileBoundedUtf8 拒绝超限文件', async () => {
    writeFileSync(join(dataDir, 'web-bookmarks.v1.bak'), JSON.stringify({ sentinel: 'preserve-me' }));
    writeFileSync(
      join(dataDir, 'web-bookmarks.json'),
      JSON.stringify({
        version: 1,
        entries: [{ id: 'old-1', url: 'https://v1.example/', title: 'V1', source: 'user', createdAt: 1 }],
      }),
    );
    resetBookmarksCache();
    const created = createBookmark({ url: 'https://v2.example/', title: 'V2' });
    expect(created.ok).toBe(true);
    expect(readFileSync(join(dataDir, 'web-bookmarks.v1.bak'), 'utf8')).toContain('preserve-me');
    const altBaks = readdirSync(dataDir).filter((name) => /^web-bookmarks\.v1\..+\.bak$/.test(name));
    expect(altBaks).toHaveLength(1);
    expect(readFileSync(join(dataDir, altBaks[0]!), 'utf8')).toContain('https://v1.example/');

    const bigFile = join(dataDir, 'big.html');
    writeFileSync(bigFile, 'x'.repeat(64));
    expect(await readFileBoundedUtf8(bigFile, 32)).toEqual({ ok: false, error: 'file-too-large' });
    expect(await readFileBoundedUtf8(bigFile, 64)).toEqual({ ok: true, content: 'x'.repeat(64) });

    writeFileSync(
      join(dataDir, 'web-bookmarks.json'),
      JSON.stringify({ version: 99, showBar: false, showBarExplicit: true, lastFolderId: 'bar', folders: [], entries: [] }),
    );
    resetBookmarksCache();
    const beforeLockedSnap = getBookmarkSnapshot();
    const barRes = setBookmarksBarVisible(false);
    expect(barRes.locked).toBe(true);
    expect(barRes.error).toBe('locked');
    expect(barRes.showBar).toBe(beforeLockedSnap.showBar);

    const chromeRoot = join(dataDir, 'chrome-locked');
    const def = join(chromeRoot, 'Default');
    mkdirSync(def, { recursive: true });
    writeFileSync(
      join(def, 'Bookmarks'),
      JSON.stringify({
        roots: {
          bookmark_bar: { type: 'folder', children: [{ type: 'url', name: 'A', url: 'https://a.example/' }] },
        },
      }),
    );
    vi.mocked(browserProfileRoots).mockReturnValue([{ kind: 'chrome', label: 'Chrome', profileDir: chromeRoot } as never]);
    const imported = await importChromeData({ profileId: 'chrome-Default', kinds: ['bookmarks'] });
    expect(imported.ok).toBe(false);
    expect(imported.bookmarksImported).toBe(0);
    expect(imported.errors.length).toBeGreaterThan(0);

    // 4) 固定系统时间下若同毫秒时间戳备份已存在且内容不同，不得覆盖，改为写带随机后缀的不冲突备份
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
      const fixedDir = mkdtempSync(join(tmpdir(), 'cyberslots-fixed-bak-'));
      dataDir = fixedDir;
      writeFileSync(join(fixedDir, 'web-bookmarks.v1.bak'), JSON.stringify({ sentinel: 'primary-old' }));
      writeFileSync(
        join(fixedDir, 'web-bookmarks.v1.2026-06-01T00-00-00-000Z.bak'),
        JSON.stringify({ sentinel: 'same-ms-old' }),
      );
      writeFileSync(
        join(fixedDir, 'web-bookmarks.json'),
        JSON.stringify({
          version: 1,
          entries: [{ id: 'v1-fixed', url: 'https://fixed.example/', title: 'Fixed', source: 'user', createdAt: 1 }],
        }),
      );
      resetBookmarksCache();
      const resFixed = createBookmark({ url: 'https://new2.example/', title: 'New2' });
      expect(resFixed.ok).toBe(true);
      expect(readFileSync(join(fixedDir, 'web-bookmarks.v1.bak'), 'utf8')).toContain('primary-old');
      expect(readFileSync(join(fixedDir, 'web-bookmarks.v1.2026-06-01T00-00-00-000Z.bak'), 'utf8')).toContain('same-ms-old');
      const uniqueBaks = readdirSync(fixedDir).filter((name) =>
        /^web-bookmarks\.v1\.2026-06-01T00-00-00-000Z-[0-9a-f]+\.bak$/.test(name),
      );
      expect(uniqueBaks).toHaveLength(1);
      expect(readFileSync(join(fixedDir, uniqueBaks[0]!), 'utf8')).toContain('https://fixed.example/');
    } finally {
      vi.useRealTimers();
    }

    // 5) V1 备份短写(<=0)与写入抛错均清理新建残片并中止 V2 覆盖；分块短写(写满)最终成功迁移
    const shortDir = mkdtempSync(join(tmpdir(), 'cyberslots-short-write-'));
    dataDir = shortDir;
    const v1Body = JSON.stringify({
      entries: [{ id: 'v1-s', url: 'https://short.example/', title: 'Short', source: 'user', createdAt: 1 }],
    });
    writeFileSync(join(shortDir, 'web-bookmarks.json'), v1Body, 'utf8');
    resetBookmarksCache();
    let shortCalls = 0;
    fsWriteHook.onWriteSync = (origWrite, fd, buf, offset, length, position) => {
      shortCalls += 1;
      if (shortCalls === 1) return origWrite(fd, buf, offset, Math.min(4, Number(length ?? 4)), position);
      return 0;
    };
    try {
      const shortRes = createBookmark({ url: 'https://v2.example/', title: 'V2' });
      expect(shortRes).toMatchObject({ ok: false, error: 'persist-failed' });
      expect(existsSync(join(shortDir, 'web-bookmarks.v1.bak'))).toBe(false);
      expect(readFileSync(join(shortDir, 'web-bookmarks.json'), 'utf8')).toBe(v1Body);
      await new Promise((r) => setTimeout(r, 20));
      expect(readdirSync(shortDir).filter((n) => n.includes('.tmp.'))).toHaveLength(0);
    } finally {
      fsWriteHook.onWriteSync = null;
    }

    const throwDir = mkdtempSync(join(tmpdir(), 'cyberslots-throw-write-'));
    dataDir = throwDir;
    writeFileSync(join(throwDir, 'web-bookmarks.json'), v1Body, 'utf8');
    resetBookmarksCache();
    fsWriteHook.onWriteSync = () => {
      throw new Error('ENOSPC');
    };
    try {
      const throwRes = createBookmark({ url: 'https://v2.example/', title: 'V2' });
      expect(throwRes).toMatchObject({ ok: false, error: 'persist-failed' });
      expect(existsSync(join(throwDir, 'web-bookmarks.v1.bak'))).toBe(false);
      expect(readFileSync(join(throwDir, 'web-bookmarks.json'), 'utf8')).toBe(v1Body);
    } finally {
      fsWriteHook.onWriteSync = null;
    }

    const chunkDir = mkdtempSync(join(tmpdir(), 'cyberslots-chunk-write-'));
    dataDir = chunkDir;
    const chunkBody = JSON.stringify({
      entries: [{ id: 'v1-c', url: 'https://chunked.example/', title: 'Chunked', source: 'user', createdAt: 1 }],
    });
    writeFileSync(join(chunkDir, 'web-bookmarks.json'), chunkBody, 'utf8');
    resetBookmarksCache();
    let chunkCalls = 0;
    fsWriteHook.onWriteSync = (origWrite, fd, buf, offset, length, position) => {
      chunkCalls += 1;
      const len = Number(length ?? 0);
      if (chunkCalls === 1 && len > 5) return origWrite(fd, buf, offset, 5, position);
      return origWrite(fd, buf, offset, length, position);
    };
    try {
      const chunkRes = createBookmark({ url: 'https://v2.example/', title: 'V2' });
      expect(chunkRes.ok).toBe(true);
      expect(readFileSync(join(chunkDir, 'web-bookmarks.v1.bak'), 'utf8')).toContain('https://chunked.example/');
    } finally {
      fsWriteHook.onWriteSync = null;
    }

    // 6) 临时文件排他创建因 EEXIST 失败时不具备所有权：finally 绝不删除已有同名临时文件，且中止 V2 写入
    const ownedDir = mkdtempSync(join(tmpdir(), 'cyberslots-tmp-owned-'));
    dataDir = ownedDir;
    const fixedUuid = '11111111-1111-4111-8111-111111111111';
    const sentinelTmp = join(ownedDir, `.web-bookmarks.v1.tmp.${fixedUuid}`);
    writeFileSync(sentinelTmp, 'keep-existing-tmp', 'utf8');
    writeFileSync(join(ownedDir, 'web-bookmarks.json'), v1Body, 'utf8');
    resetBookmarksCache();
    fsWriteHook.fixedUuid = fixedUuid;
    try {
      const ownedRes = createBookmark({ url: 'https://v2.example/', title: 'V2' });
      expect(ownedRes).toMatchObject({ ok: false, error: 'persist-failed' });
      expect(readFileSync(join(ownedDir, 'web-bookmarks.json'), 'utf8')).toBe(v1Body);
      await new Promise((r) => setTimeout(r, 20));
      expect(existsSync(sentinelTmp)).toBe(true);
      expect(readFileSync(sentinelTmp, 'utf8')).toBe('keep-existing-tmp');
    } finally {
      fsWriteHook.fixedUuid = null;
    }
  });
});
