import { describe, expect, it } from 'vitest';

import {
  BOOKMARK_FOLDER_TITLE_MAX,
  BOOKMARK_TITLE_MAX,
  buildBookmarkChildrenMap,
  collectBookmarkUrlsInFolder,
  collectDescendantFolderIds,
  exportBookmarksHtml,
  flattenBookmarkFolders,
  formatBookmarkFolderPath,
  normalizeBookmarkHttpUrl,
  normalizeBookmarkTitle,
  normalizeFolderTitle,
  parseBookmarksHtml,
  searchBookmarks,
  wouldCreateBookmarkFolderCycle,
} from './bookmarks';
import { WEB_BOOKMARK_ROOT_BAR, WEB_BOOKMARK_ROOT_OTHER, type WebBookmark, type WebBookmarkFolder } from './webBrowser';

const ROOTS = { bar: '书签栏', other: '其他书签' };

describe('shared/bookmarks', () => {
  it('normalizeBookmarkHttpUrl：补全域名/域名端口/localhost 协议并拒绝危险或非 http(s) 协议', () => {
    expect(normalizeBookmarkHttpUrl('example.com/docs?a=1#b')).toBe('https://example.com/docs?a=1#b');
    expect(normalizeBookmarkHttpUrl('example.com:8080/docs')).toBe('https://example.com:8080/docs');
    expect(normalizeBookmarkHttpUrl('localhost:5173/app')).toBe('http://localhost:5173/app');
    expect(normalizeBookmarkHttpUrl('LOCALHOST:5173/app')).toBe('http://localhost:5173/app');
    expect(normalizeBookmarkHttpUrl('Localhost:5173')).toBe('http://localhost:5173/');
    expect(normalizeBookmarkHttpUrl('127.0.0.1:8080/api')).toBe('http://127.0.0.1:8080/api');
    expect(normalizeBookmarkHttpUrl('[::1]:5173/ui')).toBe('http://[::1]:5173/ui');
    expect(normalizeBookmarkHttpUrl('http://127.0.0.1:3000/')).toBe('http://127.0.0.1:3000/');
    expect(normalizeBookmarkHttpUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeBookmarkHttpUrl('javascript:123')).toBeNull();
    expect(normalizeBookmarkHttpUrl('data:text/html,hi')).toBeNull();
    expect(normalizeBookmarkHttpUrl('file:///etc/passwd')).toBeNull();
    expect(normalizeBookmarkHttpUrl('  ')).toBeNull();
  });

  it('normalizeBookmarkTitle 与 normalizeFolderTitle：空白回落 URL 且截断不切开 UTF-16 代理对', () => {
    expect(normalizeBookmarkTitle('  My Docs  ', 'https://example.com/a')).toBe('My Docs');
    expect(normalizeBookmarkTitle('   ', 'https://example.com/a/b')).toBe('example.com/a/b');
    expect(normalizeBookmarkTitle('', 'https://example.com/')).toBe('example.com');

    const titleBoundary = `${'a'.repeat(BOOKMARK_TITLE_MAX - 1)}😀`;
    const cutBookmark = normalizeBookmarkTitle(titleBoundary);
    expect(cutBookmark.length).toBe(BOOKMARK_TITLE_MAX - 1);
    expect(cutBookmark.endsWith('a')).toBe(true);

    const folderBoundary = `${'b'.repeat(BOOKMARK_FOLDER_TITLE_MAX - 1)}🚀`;
    const cutFolder = normalizeFolderTitle(folderBoundary);
    expect(cutFolder?.length).toBe(BOOKMARK_FOLDER_TITLE_MAX - 1);
    expect(cutFolder?.endsWith('b')).toBe(true);
  });

  it('树构建与混排顺序、防成环判定、后代枚举、URL 收集', () => {
    const folders: WebBookmarkFolder[] = [
      { id: 'f1', parentId: WEB_BOOKMARK_ROOT_BAR, title: 'Dev', order: 0, createdAt: 1 },
      { id: 'f2', parentId: 'f1', title: 'Docs', order: 0, createdAt: 2 },
      { id: 'f3', parentId: WEB_BOOKMARK_ROOT_OTHER, title: 'Read', order: 0, createdAt: 3 },
    ];
    const entries: WebBookmark[] = [
      { id: 'b1', url: 'https://a.example/', title: 'A', source: 'user', parentId: WEB_BOOKMARK_ROOT_BAR, order: 1, createdAt: 4 },
      { id: 'b2', url: 'https://b.example/', title: 'B', source: 'user', parentId: 'f2', order: 0, createdAt: 5 },
      { id: 'b3', url: 'https://c.example/', title: 'C', source: 'chrome', parentId: 'f3', order: 0, createdAt: 6 },
    ];

    const map = buildBookmarkChildrenMap(entries, folders);
    expect(map.get(WEB_BOOKMARK_ROOT_BAR)?.map((n) => (n.nodeType === 'folder' ? n.folder.id : n.bookmark.id))).toEqual(['f1', 'b1']);
    expect(collectBookmarkUrlsInFolder(entries, folders, 'f1', true)).toEqual(['https://b.example/']);
    expect(collectBookmarkUrlsInFolder(entries, folders, 'f1', false)).toEqual([]);

    expect(wouldCreateBookmarkFolderCycle(folders, 'f1', 'f2')).toBe(true);
    expect(wouldCreateBookmarkFolderCycle(folders, 'f1', 'f1')).toBe(true);
    expect(wouldCreateBookmarkFolderCycle(folders, 'f1', WEB_BOOKMARK_ROOT_OTHER)).toBe(false);
    expect(wouldCreateBookmarkFolderCycle(folders, 'f2', 'f3')).toBe(false);

    expect([...collectDescendantFolderIds(folders, 'f1')].sort()).toEqual(['f1', 'f2']);
    expect(formatBookmarkFolderPath(folders, 'f2', ROOTS)).toBe('书签栏 / Dev / Docs');
    expect(flattenBookmarkFolders(folders, ROOTS, 'f1').map((o) => o.id)).toEqual([
      WEB_BOOKMARK_ROOT_BAR,
      WEB_BOOKMARK_ROOT_OTHER,
      'f3',
    ]);
  });

  it('searchBookmarks 与 Netscape HTML 导出/导入往返保真', () => {
    const folders: WebBookmarkFolder[] = [
      { id: 'f1', parentId: WEB_BOOKMARK_ROOT_BAR, title: 'Work & Tools', order: 0, createdAt: 1000 },
    ];
    const entries: WebBookmark[] = [
      { id: 'b1', url: 'https://dev.example/?x=1&y=2', title: 'Dev <Portal>', source: 'user', parentId: 'f1', order: 0, createdAt: 2000 },
      { id: 'b2', url: 'https://other.example/', title: 'Later', source: 'user', parentId: WEB_BOOKMARK_ROOT_OTHER, order: 0, createdAt: 3000 },
    ];

    expect(searchBookmarks(entries, folders, 'work', ROOTS)).toHaveLength(1);
    expect(searchBookmarks(entries, folders, 'later', ROOTS)[0]?.folderPath).toBe('其他书签');

    const html = exportBookmarksHtml(entries, folders, ROOTS);
    expect(html).toContain('PERSONAL_TOOLBAR_FOLDER="true"');
    expect(html).toContain('Dev &lt;Portal&gt;');

    const parsed = parseBookmarksHtml(`${html}\n<DT><A HREF="javascript:alert(1)">XSS</A>`);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      url: 'https://dev.example/?x=1&y=2',
      title: 'Dev <Portal>',
      folderSegments: ['Work & Tools'],
      isToolbarRoot: true,
      rootId: WEB_BOOKMARK_ROOT_BAR,
    });
    expect(parsed[1]).toEqual({
      url: 'https://other.example/',
      title: 'Later',
      folderSegments: [],
      isToolbarRoot: false,
      rootId: WEB_BOOKMARK_ROOT_OTHER,
    });

    // 不同文件夹下存在同一 URL 时导出再解析不全局误删
    const dupFolders: WebBookmarkFolder[] = [
      { id: 'fa', parentId: WEB_BOOKMARK_ROOT_BAR, title: 'FolderA', order: 0, createdAt: 1 },
      { id: 'fb', parentId: WEB_BOOKMARK_ROOT_OTHER, title: 'FolderB', order: 0, createdAt: 2 },
    ];
    const dupEntries: WebBookmark[] = [
      { id: 'da', url: 'https://same.example/', title: 'In A', source: 'user', parentId: 'fa', order: 0, createdAt: 3 },
      { id: 'db', url: 'https://same.example/', title: 'In B', source: 'user', parentId: 'fb', order: 0, createdAt: 4 },
    ];
    const dupParsed = parseBookmarksHtml(exportBookmarksHtml(dupEntries, dupFolders, ROOTS));
    expect(dupParsed).toHaveLength(2);
    expect(dupParsed[0]?.folderSegments).toEqual(['FolderA']);
    expect(dupParsed[1]).toMatchObject({ rootId: WEB_BOOKMARK_ROOT_OTHER, folderSegments: ['FolderB'] });
  });
});
