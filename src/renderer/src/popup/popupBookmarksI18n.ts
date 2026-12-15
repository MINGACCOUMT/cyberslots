/**
 * 弹出窗书签 UI 双语字典（zh / en）。
 * 约束：en 字段严禁包含任何中文字符或全角标点（由 test/i18nEnglishPurity.test.ts 守卫）。
 */
export const POPUP_BOOKMARKS_I18N = {
  zh: {
    barRoot: '书签栏',
    otherRoot: '其他书签',
    barEmpty: '暂无书签，点击地址栏星标或右键此处添加',
    addBookmarkTip: '为此标签页添加书签 (Ctrl+D)',
    editBookmarkTip: '修改此书签 (Ctrl+D)',
    moreTip: '书签与更多操作',
    overflowTip: '更多书签',
    modalAddedTitle: '已添加书签',
    modalEditTitle: '修改书签',
    modalNewTitle: '添加书签',
    modalNewFolderTitle: '新建文件夹',
    modalRenameFolderTitle: '重命名文件夹',
    labelName: '名称',
    labelUrl: '网址',
    labelFolder: '文件夹',
    labelFolderName: '文件夹名称',
    inlineNewFolder: '新建文件夹',
    btnDone: '完成',
    btnCancel: '取消',
    btnDelete: '删除',
    btnConfirmDelete: '确认删除',
    btnAddBookmark: '添加书签',
    btnAddFolder: '添加文件夹',
    btnImportHtml: '导入 HTML',
    btnExportHtml: '导出 HTML',
    btnClose: '关闭',
    btnBackToManager: '返回',
    managerTitle: '书签管理器',
    searchPlaceholder: '搜索书签…',
    searchResults: '搜索结果',
    searchEmpty: '未找到匹配的书签',
    folderEmpty: '此文件夹为空',
    actOpen: '打开',
    actOpenNewTab: '在新标签页中打开',
    actCopyUrl: '复制网址',
    actMoveUp: '上移',
    actMoveDown: '下移',
    actEdit: '编辑',
    actRename: '重命名',
    confirmDeleteFolderTitle: '删除文件夹',
    confirmDeleteFolderDesc: '确定删除「{name}」及其中的 {n} 条书签、{m} 个子文件夹吗？此操作无法撤销。',
    importDone: '已导入 {n} 条书签',
    importNone: '未发现可导入的新书签',
    importTooLarge: '导入失败：HTML 文件超过 16 MiB 上限',
    importFailed: '导入失败：无法读取或保存书签文件',
    exportDone: '已导出 {n} 条书签',
    exportFailed: '导出失败：无法写入书签文件',
    errInvalidUrl: '请输入有效网址（例如 https://example.com）',
    errInvalidTitle: '名称不能为空',
    errCycle: '不能将文件夹移入自身或子文件夹',
    errCapReached: '书签数量已达上限（2000 条）',
    errLocked: '书签数据文件来自更高版本，已进入只读锁定保护',
    errPersistFailed: '书签写入磁盘失败，改动未保存',
    errGeneric: '保存失败，请检查输入',
    copiedHint: '已复制网址',
  },
  en: {
    barRoot: 'Bookmarks bar',
    otherRoot: 'Other bookmarks',
    barEmpty: 'No bookmarks yet — click the star or right-click here',
    addBookmarkTip: 'Bookmark this tab (Ctrl+D)',
    editBookmarkTip: 'Edit this bookmark (Ctrl+D)',
    moreTip: 'Bookmarks and more',
    overflowTip: 'More bookmarks',
    modalAddedTitle: 'Bookmark added',
    modalEditTitle: 'Edit bookmark',
    modalNewTitle: 'Add bookmark',
    modalNewFolderTitle: 'New folder',
    modalRenameFolderTitle: 'Rename folder',
    labelName: 'Name',
    labelUrl: 'URL',
    labelFolder: 'Folder',
    labelFolderName: 'Folder name',
    inlineNewFolder: 'New folder',
    btnDone: 'Done',
    btnCancel: 'Cancel',
    btnDelete: 'Delete',
    btnConfirmDelete: 'Delete',
    btnAddBookmark: 'Add bookmark',
    btnAddFolder: 'Add folder',
    btnImportHtml: 'Import HTML',
    btnExportHtml: 'Export HTML',
    btnClose: 'Close',
    btnBackToManager: 'Back',
    managerTitle: 'Bookmark manager',
    searchPlaceholder: 'Search bookmarks…',
    searchResults: 'Search results',
    searchEmpty: 'No matching bookmarks',
    folderEmpty: 'This folder is empty',
    actOpen: 'Open',
    actOpenNewTab: 'Open in new tab',
    actCopyUrl: 'Copy URL',
    actMoveUp: 'Move up',
    actMoveDown: 'Move down',
    actEdit: 'Edit',
    actRename: 'Rename',
    confirmDeleteFolderTitle: 'Delete folder',
    confirmDeleteFolderDesc: 'Delete "{name}" along with {n} bookmark(s) and {m} subfolder(s)? This cannot be undone.',
    importDone: 'Imported {n} bookmark(s)',
    importNone: 'No new bookmarks found to import',
    importTooLarge: 'Import failed: HTML file exceeds 16 MiB limit',
    importFailed: 'Import failed: could not read or save bookmarks file',
    exportDone: 'Exported {n} bookmark(s)',
    exportFailed: 'Export failed: could not write bookmarks file',
    errInvalidUrl: 'Enter a valid URL (e.g. https://example.com)',
    errInvalidTitle: 'Name cannot be empty',
    errCycle: 'Cannot move a folder into itself or a descendant',
    errCapReached: 'Bookmarks limit (2000) reached',
    errLocked: 'Bookmarks file was created by a newer version and is read-only',
    errPersistFailed: 'Could not write bookmarks file; changes were not saved',
    errGeneric: 'Could not save changes',
    copiedHint: 'URL copied',
  },
} as const;

export interface PopupBookmarkMessages {
  readonly barRoot: string;
  readonly otherRoot: string;
  readonly barEmpty: string;
  readonly addBookmarkTip: string;
  readonly editBookmarkTip: string;
  readonly moreTip: string;
  readonly overflowTip: string;
  readonly modalAddedTitle: string;
  readonly modalEditTitle: string;
  readonly modalNewTitle: string;
  readonly modalNewFolderTitle: string;
  readonly modalRenameFolderTitle: string;
  readonly labelName: string;
  readonly labelUrl: string;
  readonly labelFolder: string;
  readonly labelFolderName: string;
  readonly inlineNewFolder: string;
  readonly btnDone: string;
  readonly btnCancel: string;
  readonly btnDelete: string;
  readonly btnConfirmDelete: string;
  readonly btnAddBookmark: string;
  readonly btnAddFolder: string;
  readonly btnImportHtml: string;
  readonly btnExportHtml: string;
  readonly btnClose: string;
  readonly btnBackToManager: string;
  readonly managerTitle: string;
  readonly searchPlaceholder: string;
  readonly searchResults: string;
  readonly searchEmpty: string;
  readonly folderEmpty: string;
  readonly actOpen: string;
  readonly actOpenNewTab: string;
  readonly actCopyUrl: string;
  readonly actMoveUp: string;
  readonly actMoveDown: string;
  readonly actEdit: string;
  readonly actRename: string;
  readonly confirmDeleteFolderTitle: string;
  readonly confirmDeleteFolderDesc: string;
  readonly importDone: string;
  readonly importNone: string;
  readonly importTooLarge: string;
  readonly importFailed: string;
  readonly exportDone: string;
  readonly exportFailed: string;
  readonly errInvalidUrl: string;
  readonly errInvalidTitle: string;
  readonly errCycle: string;
  readonly errCapReached: string;
  readonly errLocked: string;
  readonly errPersistFailed: string;
  readonly errGeneric: string;
  readonly copiedHint: string;
}

/** 根据平台生成快捷键提示文案（macOS 使用 Cmd+D，其余使用 Ctrl+D）。 */
export function popupBookmarkMessages(lang: 'zh' | 'en', platform?: string): PopupBookmarkMessages {
  const base = POPUP_BOOKMARKS_I18N[lang];
  const isMac = (platform ?? (typeof window !== 'undefined' ? window.cyberslots?.platform : undefined)) === 'darwin';
  if (!isMac) return base;
  return {
    ...base,
    addBookmarkTip: base.addBookmarkTip.replace('Ctrl+D', 'Cmd+D'),
    editBookmarkTip: base.editBookmarkTip.replace('Ctrl+D', 'Cmd+D'),
  };
}
