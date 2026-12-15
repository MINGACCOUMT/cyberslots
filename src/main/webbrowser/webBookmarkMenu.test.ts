import { describe, expect, it } from 'vitest';
import type { WebBookmarkSnapshot } from '../../shared/webBrowser';
import { buildPopupBookmarkMenuSpec } from './webBookmarkMenu';

const snapshot: WebBookmarkSnapshot = {
  showBar: true,
  lastFolderId: 'bar',
  folders: [
    { id: 'f-dev', parentId: 'bar', title: 'Dev', order: 0, createdAt: 10 },
    { id: 'f-sub', parentId: 'f-dev', title: 'Docs', order: 0, createdAt: 11 },
  ],
  entries: [
    { id: 'b1', url: 'https://example.com', title: 'Example', source: 'user', parentId: 'bar', order: 1, createdAt: 12 },
    { id: 'b2', url: 'https://react.dev', title: 'React', source: 'user', parentId: 'f-sub', order: 0, createdAt: 13 },
    { id: 'b3', url: 'https://vitest.dev', title: 'Vitest', source: 'user', parentId: 'other', order: 0, createdAt: 14 },
  ],
};

describe('webBookmarkMenu · 纯菜单规格构建', () => {
  it('folder 菜单按序嵌套子文件夹与书签', () => {
    const items = buildPopupBookmarkMenuSpec({
      request: { sessionId: 's1', kind: 'folder', folderId: 'f-dev', x: 10, y: 10 },
      snapshot,
      lang: 'zh',
      canOpenInTab: true,
    });
    expect(items).toHaveLength(1);
    const docs = items[0] as { label: string; submenu?: Array<{ label?: string; action?: unknown }> };
    expect(docs.label).toBe('Docs');
    expect(docs.submenu?.[0]?.label).toBe('React');
    expect(docs.submenu?.[0]?.action).toEqual({
      kind: 'open-url',
      url: 'https://react.dev/',
      inNewTab: false,
    });
  });

  it('overflow 菜单包含超出的书签栏项及「其他书签」子菜单', () => {
    const items = buildPopupBookmarkMenuSpec({
      request: { sessionId: 's1', kind: 'overflow', fromIndex: 1, x: 100, y: 10 },
      snapshot,
      lang: 'en',
      canOpenInTab: true,
    });
    const labels = items.map((x) => ('label' in x ? x.label : '---'));
    expect(labels).toEqual(['Example', '---', 'Other bookmarks']);
  });

  it('右键书签与根/普通文件夹严格区分根文件夹禁改禁删契约', () => {
    const bmMenu = buildPopupBookmarkMenuSpec({
      request: {
        sessionId: 's1',
        kind: 'context',
        targetType: 'bookmark',
        targetId: 'b1',
        x: 5,
        y: 5,
      },
      snapshot,
      lang: 'en',
      canOpenInTab: false,
      pageUrl: 'https://open.ai',
      pageTitle: 'OpenAI',
    });
    const bmLabels = bmMenu.map((x) => ('label' in x ? x.label : '---'));
    expect(bmLabels).toContain('Edit…');
    expect(bmLabels).toContain('Delete');
    const newTabItem = bmMenu.find((x) => 'label' in x && x.label === 'Open in new tab') as { enabled?: boolean };
    expect(newTabItem.enabled).toBe(false);

    const rootMenu = buildPopupBookmarkMenuSpec({
      request: {
        sessionId: 's1',
        kind: 'context',
        targetType: 'folder',
        targetId: 'other',
        x: 5,
        y: 5,
      },
      snapshot,
      lang: 'zh',
      canOpenInTab: true,
    });
    const rootLabels = rootMenu.map((x) => ('label' in x ? x.label : '---'));
    expect(rootLabels).toContain('在新标签页中全部打开 (1)');
    expect(rootLabels).not.toContain('重命名…');
    expect(rootLabels).not.toContain('删除');
  });

  it('more 菜单在当前页已收藏时切换为「编辑此书签…」且含显隐书签栏与导入导出', () => {
    const items = buildPopupBookmarkMenuSpec({
      request: { sessionId: 's1', kind: 'more', x: 200, y: 30 },
      snapshot,
      lang: 'en',
      canOpenInTab: true,
      pageUrl: 'https://example.com',
      pageTitle: 'Example',
    });
    const editItem = items[0] as { label: string; action?: unknown };
    expect(editItem.label).toBe('Edit this bookmark…');
    expect(editItem.action).toEqual({ kind: 'edit-bookmark', bookmarkId: 'b1' });
    const showBarItem = items.find((x) => 'label' in x && x.label === 'Show bookmarks bar') as { checked?: boolean };
    expect(showBarItem.checked).toBe(true);
  });

  it('菜单超长标签含 emoji 时安全截断，不产生孤立 UTF-16 高代理项', () => {
    const emojiSnap: WebBookmarkSnapshot = {
      showBar: true,
      lastFolderId: 'bar',
      folders: [],
      entries: [
        {
          id: 'b-em',
          url: 'https://emoji.example/',
          title: `${'x'.repeat(42)}😀tail`,
          source: 'user',
          parentId: 'bar',
          order: 0,
          createdAt: 1,
        },
      ],
    };
    const items = buildPopupBookmarkMenuSpec({
      request: { sessionId: 's1', kind: 'folder', folderId: 'bar', x: 0, y: 0 },
      snapshot: emojiSnap,
      lang: 'en',
      canOpenInTab: true,
    });
    const label = (items[0] as { label: string }).label;
    expect(label.endsWith('…')).toBe(true);
    const bodyBeforeEllipsis = label.slice(0, -1);
    const lastUnit = bodyBeforeEllipsis.charCodeAt(bodyBeforeEllipsis.length - 1);
    expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff).toBe(false);
  });
});
