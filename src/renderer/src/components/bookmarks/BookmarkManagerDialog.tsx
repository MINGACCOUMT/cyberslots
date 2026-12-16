/**
 * BookmarkManagerDialog — Chrome 风格书签管理器（双栏树+列表、即时搜索、拖拽重排/跨目录迁移、
 * HTML Netscape 导入/导出、Chrome 导入入口与文件夹确认删除）。
 */
import { useEffect, useMemo, useState, type DragEvent } from 'react';
import {
  ArrowDown, ArrowUp, Bookmark, ChevronDown, ChevronRight, Copy, Download,
  ExternalLink, Folder, FolderPlus, Pencil, Plus, Search, Trash2, Upload, X,
} from 'lucide-react';
import {
  WEB_BOOKMARK_ROOT_BAR,
  WEB_BOOKMARK_ROOT_OTHER,
  type WebBookmarkFolder,
  type WebBookmarkMoveInput,
  type WebBookmarkMutationResult,
  type WebBookmarkSnapshot,
} from '@shared/webBrowser';
import {
  buildBookmarkChildrenMap,
  collectDescendantFolderIds,
  formatBookmarkFolderPath,
  isBookmarkRootId,
  searchBookmarks,
  type BookmarkChildNode,
} from '@shared/bookmarks';
import { useT } from '../../i18n';
import { LayerScopeProvider } from '../../layers/LayerScope';
import { useChatStore } from '../../store/chatStore';
import DialogFrame, { DialogHeader } from '../DialogFrame';
import { Tip } from '../Tip';
import { bookmarkErrorKey, type BookmarkEditDialogState, type BookmarkFolderConfirmDelete } from './useWebBookmarks';

interface BookmarkManagerDialogProps {
  open: boolean;
  initialFolderId: string;
  snapshot: WebBookmarkSnapshot;
  pageUrl: string;
  pageTitle: string;
  onClose: () => void;
  onOpenUrl: (url: string) => void;
  onOpenNewTab: (url: string) => void;
  onCopyUrl: (url: string) => void;
  onDeleteBookmark: (id: string) => Promise<WebBookmarkMutationResult | null>;
  onDeleteFolder: (id: string) => Promise<WebBookmarkMutationResult | null>;
  onMoveNode: (input: WebBookmarkMoveInput) => Promise<WebBookmarkMutationResult | null>;
  onOpenEdit: (edit: BookmarkEditDialogState) => void;
  folderDeleteStats: (folder: WebBookmarkFolder) => BookmarkFolderConfirmDelete;
}

interface DragPayload {
  nodeType: 'bookmark' | 'folder';
  id: string;
}

export default function BookmarkManagerDialog({
  open,
  initialFolderId,
  snapshot,
  pageUrl,
  pageTitle,
  onClose,
  onOpenUrl,
  onOpenNewTab,
  onCopyUrl,
  onDeleteBookmark,
  onDeleteFolder,
  onMoveNode,
  onOpenEdit,
  folderDeleteStats,
}: BookmarkManagerDialogProps): JSX.Element {
  const t = useT();
  const [selectedFolderId, setSelectedFolderId] = useState<string>(WEB_BOOKMARK_ROOT_BAR);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set([WEB_BOOKMARK_ROOT_BAR, WEB_BOOKMARK_ROOT_OTHER]),
  );
  const [query, setQuery] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<BookmarkFolderConfirmDelete | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [dragData, setDragData] = useState<DragPayload | null>(null);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelectedFolderId(
      initialFolderId &&
        (isBookmarkRootId(initialFolderId) || snapshot.folders.some((f) => f.id === initialFolderId))
        ? initialFolderId
        : WEB_BOOKMARK_ROOT_BAR,
    );
    setQuery('');
    setConfirmDelete(null);
    setStatusNotice(null);
    setDragData(null);
    setDropTargetKey(null);
  }, [open, initialFolderId]);

  // 当前选中的自定义文件夹被删除时自动回退到书签栏
  useEffect(() => {
    if (!isBookmarkRootId(selectedFolderId) && !snapshot.folders.some((f) => f.id === selectedFolderId)) {
      setSelectedFolderId(WEB_BOOKMARK_ROOT_BAR);
    }
  }, [selectedFolderId, snapshot.folders]);

  const childrenMap = useMemo(
    () => buildBookmarkChildrenMap(snapshot.entries, snapshot.folders),
    [snapshot.entries, snapshot.folders],
  );

  const rootLabels = useMemo(
    () => ({ bar: t('webBookmarksBarRoot'), other: t('webBookmarksOtherRoot') }),
    [t],
  );

  const trimmedQuery = query.trim();
  const searchHits = useMemo(() => {
    if (!trimmedQuery) return [];
    return searchBookmarks(snapshot.entries, snapshot.folders, trimmedQuery, rootLabels);
  }, [snapshot.entries, snapshot.folders, trimmedQuery, rootLabels]);

  const currentItems: BookmarkChildNode[] = useMemo(
    () => childrenMap.get(selectedFolderId) ?? [],
    [childrenMap, selectedFolderId],
  );

  const toggleExpand = (id: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleImportHtml = async (): Promise<void> => {
    setStatusNotice(null);
    const res = await window.cyberslots?.webBookmarkImportHtml?.();
    if (!res || res.canceled) return;
    if (!res.ok) {
      if (res.error === 'file-too-large') setStatusNotice(t('webBookmarkImportHtmlTooLarge'));
      else if (res.error === 'locked') setStatusNotice(t('webBookmarkErrLocked'));
      else setStatusNotice(t('webBookmarkImportHtmlFailed'));
      return;
    }
    setStatusNotice(
      res.added > 0
        ? t('webBookmarkImportHtmlDone').replace('{n}', String(res.added))
        : t('webBookmarkImportHtmlNone'),
    );
  };

  const handleExportHtml = async (): Promise<void> => {
    setStatusNotice(null);
    const res = await window.cyberslots?.webBookmarkExportHtml?.();
    if (!res || res.canceled) return;
    if (!res.ok) {
      setStatusNotice(t(res.error === 'locked' ? 'webBookmarkErrLocked' : 'webBookmarkExportHtmlFailed'));
      return;
    }
    setStatusNotice(t('webBookmarkExportHtmlDone').replace('{n}', String(res.count ?? 0)));
  };

  const canDropFolderOnto = (drag: DragPayload, targetFolderId: string): boolean => {
    if (drag.nodeType === 'folder') {
      const desc = collectDescendantFolderIds(snapshot.folders, drag.id);
      if (desc.has(targetFolderId)) return false;
    }
    return true;
  };

  const parseDragPayload = (e: DragEvent): DragPayload | null => {
    if (dragData) return dragData;
    try {
      const raw = e.dataTransfer?.getData('application/x-cyberslots-bookmark');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<DragPayload>;
      if ((parsed.nodeType === 'bookmark' || parsed.nodeType === 'folder') && typeof parsed.id === 'string') {
        return { nodeType: parsed.nodeType, id: parsed.id };
      }
    } catch {
      /* ignore malformed drag payload */
    }
    return null;
  };

  const runManagerMutation = async (promise: Promise<WebBookmarkMutationResult | null>): Promise<void> => {
    setStatusNotice(null);
    const res = await promise;
    if (res && !res.ok) setStatusNotice(t(bookmarkErrorKey(res.error)));
  };

  const handleDropToFolder = (e: DragEvent, targetFolderId: string): void => {
    e.preventDefault();
    setDropTargetKey(null);
    const payload = parseDragPayload(e);
    setDragData(null);
    if (!payload || !canDropFolderOnto(payload, targetFolderId)) return;
    void runManagerMutation(onMoveNode({ nodeType: payload.nodeType, id: payload.id, targetParentId: targetFolderId }));
  };

  const handleDropAtIndex = (e: DragEvent, targetIndex: number): void => {
    e.preventDefault();
    setDropTargetKey(null);
    const payload = parseDragPayload(e);
    setDragData(null);
    if (!payload || !canDropFolderOnto(payload, selectedFolderId)) return;
    void runManagerMutation(onMoveNode({
      nodeType: payload.nodeType,
      id: payload.id,
      targetParentId: selectedFolderId,
      targetIndex,
    }));
  };

  const renderTreeFolder = (folderId: string, label: string, depth: number): JSX.Element => {
    const subFolders = (childrenMap.get(folderId) ?? []).filter(
      (n): n is Extract<BookmarkChildNode, { nodeType: 'folder' }> => n.nodeType === 'folder',
    );
    const isExpanded = expanded.has(folderId);
    const isSelected = !trimmedQuery && selectedFolderId === folderId;
    const isRoot = isBookmarkRootId(folderId);
    const folderObj = !isRoot ? snapshot.folders.find((f) => f.id === folderId) : undefined;
    const isDropHere = dropTargetKey === `tree:${folderId}`;

    return (
      <div key={folderId}>
        <div
          onDragOver={(e) => {
            const p = parseDragPayload(e);
            if (!p || !canDropFolderOnto(p, folderId)) return;
            e.preventDefault();
            setDropTargetKey(`tree:${folderId}`);
          }}
          onDragLeave={() => {
            if (dropTargetKey === `tree:${folderId}`) setDropTargetKey(null);
          }}
          onDrop={(e) => handleDropToFolder(e, folderId)}
          style={{ paddingLeft: `${8 + depth * 12}px` }}
          className={`group/tree flex items-center gap-1 rounded-lg pr-1.5 py-1 text-[12px] transition ${
            isDropHere
              ? 'bg-accent/20 text-accent ring-1 ring-accent/60'
              : isSelected
                ? 'bg-accent/15 font-medium text-accent'
                : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
          }`}
        >
          <button
            type="button"
            onClick={() => toggleExpand(folderId)}
            aria-label={label}
            className="shrink-0 rounded p-0.5 text-ink-faint hover:text-ink"
          >
            {subFolders.length > 0 ? (
              isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />
            ) : (
              <span className="inline-block w-3" />
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setQuery('');
              setSelectedFolderId(folderId);
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <Folder size={13} className="shrink-0 text-ink-faint" />
            <span className="truncate">{label}</span>
          </button>
          {folderObj && (
            <div className="hidden shrink-0 items-center gap-0.5 group-hover/tree:flex">
              <Tip content={t('webBookmarkRenameAction')}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenEdit({ mode: 'rename-folder', folder: folderObj });
                  }}
                  aria-label={t('webBookmarkRenameAction')}
                  className="rounded p-0.5 text-ink-faint hover:text-ink"
                >
                  <Pencil size={11} />
                </button>
              </Tip>
              <Tip content={t('webBookmarkDelete')}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmDelete(folderDeleteStats(folderObj));
                  }}
                  aria-label={t('webBookmarkDelete')}
                  className="rounded p-0.5 text-ink-faint hover:text-err"
                >
                  <Trash2 size={11} />
                </button>
              </Tip>
            </div>
          )}
        </div>
        {isExpanded && subFolders.map((sub) => renderTreeFolder(sub.folder.id, sub.folder.title, depth + 1))}
      </div>
    );
  };

  return (
    <LayerScopeProvider scope="window">
      <DialogFrame
        open={open}
        onClose={onClose}
        closeOnBackdrop={false}
        z="z-40"
        source="web.bookmark.manager"
        ariaLabel={t('webBookmarkManagerTitle')}
        className="flex h-[560px] max-h-[85vh] w-[780px] max-w-[94vw] flex-col overflow-hidden rounded-2xl border border-line/80 bg-bg-input shadow-2xl"
      >
        {/* 顶栏：标题 + 搜索 + 导入/导出/新增 */}
        <DialogHeader scrollDivider className="flex-wrap gap-2 px-4 py-2.5">
          <div className="flex items-center gap-2 text-[14px] font-semibold text-ink">
            <Bookmark size={15} className="text-accent" />
            <span>{t('webBookmarkManagerTitle')}</span>
          </div>

          <div className="relative ml-2 min-w-[180px] flex-1">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
            <input
              type="text"
              value={query}
              placeholder={t('webBookmarkSearchPlaceholder')}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full rounded-lg border border-line bg-bg py-1 pl-8 pr-7 text-[12px] text-ink outline-none focus:border-accent"
            />
            {query && (
              <button
                type="button"
                aria-label={t('webBookmarkCancel')}
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1">
            <Tip content={t('webBookmarkAddManualHere')}>
              <button
                type="button"
                aria-label={t('webBookmarkAddManualHere')}
                onClick={() =>
                  onOpenEdit({
                    mode: 'new-bookmark',
                    parentId: selectedFolderId,
                    url: pageUrl,
                    title: pageTitle,
                  })
                }
                className="inline-flex items-center gap-1 rounded-lg border border-line/70 px-2 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <Plus size={12} />
                <span>{t('webBookmarkAddManualHere')}</span>
              </button>
            </Tip>
            <Tip content={t('webBookmarkAddFolderHere')}>
              <button
                type="button"
                aria-label={t('webBookmarkAddFolderHere')}
                onClick={() => onOpenEdit({ mode: 'new-folder', parentId: selectedFolderId })}
                className="inline-flex items-center gap-1 rounded-lg border border-line/70 px-2 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <FolderPlus size={12} />
                <span>{t('webBookmarkAddFolderHere')}</span>
              </button>
            </Tip>
            <Tip content={t('webBookmarkImportHtml')}>
              <button
                type="button"
                aria-label={t('webBookmarkImportHtml')}
                onClick={() => void handleImportHtml()}
                className="rounded-lg border border-line/70 p-1.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <Upload size={13} />
              </button>
            </Tip>
            <Tip content={t('webBookmarkExportHtml')}>
              <button
                type="button"
                aria-label={t('webBookmarkExportHtml')}
                onClick={() => void handleExportHtml()}
                className="rounded-lg border border-line/70 p-1.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <Download size={13} />
              </button>
            </Tip>
            <Tip content={t('webBookmarkCancel')}>
              <button
                type="button"
                aria-label={t('webBookmarkCancel')}
                onClick={onClose}
                className="rounded-lg p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <X size={15} />
              </button>
            </Tip>
          </div>
        </DialogHeader>

        {/* 导入/导出状态或文件夹删除确认条 */}
        {statusNotice && (
          <div className="flex items-center justify-between border-b border-line/50 bg-accent/10 px-4 py-1.5 text-[11.5px] text-accent">
            <span>{statusNotice}</span>
            <button type="button" onClick={() => setStatusNotice(null)} aria-label={t('webBookmarkCancel')}>
              <X size={12} />
            </button>
          </div>
        )}

        {confirmDelete && (
          <div className="flex items-center justify-between gap-3 border-b border-err/30 bg-err/10 px-4 py-2 text-[12px]">
            <div>
              <div className="font-semibold text-err">{t('webBookmarkDeleteFolderConfirmTitle')}</div>
              <div className="text-[11.5px] text-ink-soft">
                {t('webBookmarkDeleteFolderConfirmDesc')
                  .replace('{name}', confirmDelete.folder.title)
                  .replace('{n}', String(confirmDelete.bookmarkCount))
                  .replace('{m}', String(confirmDelete.subfolderCount))}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                className="rounded-lg border border-line px-2.5 py-1 text-[11.5px] text-ink-soft hover:bg-bg-hover"
              >
                {t('webBookmarkCancel')}
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = confirmDelete.folder.id;
                  setConfirmDelete(null);
                  void runManagerMutation(onDeleteFolder(id));
                }}
                className="rounded-lg bg-err px-2.5 py-1 text-[11.5px] font-medium text-white hover:opacity-90"
              >
                {t('webBookmarkDeleteFolderBtn')}
              </button>
            </div>
          </div>
        )}

        {/* 主体：左树 + 右内容区 */}
        <div className="flex min-h-0 flex-1">
          <aside className="flex w-56 shrink-0 flex-col border-r border-line/60 bg-bg/40 p-2">
            <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
              {renderTreeFolder(WEB_BOOKMARK_ROOT_BAR, t('webBookmarksBarRoot'), 0)}
              {renderTreeFolder(WEB_BOOKMARK_ROOT_OTHER, t('webBookmarksOtherRoot'), 0)}
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                useChatStore.getState().openSettings({ category: 'tool-browser' });
              }}
              className="mt-2 rounded-lg border border-line/70 px-2.5 py-1.5 text-left text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('webBookmarkImportChromeLink')}
            </button>
          </aside>

          <section className="min-w-0 flex-1 overflow-y-auto p-3">
            {trimmedQuery ? (
              searchHits.length === 0 ? (
                <div className="flex h-full items-center justify-center text-[12.5px] text-ink-faint">
                  {t('webBookmarkSearchNoMatch')}
                </div>
              ) : (
                <div className="space-y-1">
                  <div className="px-2 pb-1 text-[11px] font-medium text-ink-faint">
                    {t('webBookmarkSearchResults')} ({searchHits.length})
                  </div>
                  {searchHits.map((hit) => (
                    <div
                      key={hit.bookmark.id}
                      className="group/row flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] transition hover:bg-bg-hover"
                    >
                      <Bookmark size={13} className="shrink-0 text-ink-faint" />
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenUrl(hit.bookmark.url);
                        }}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="truncate font-medium text-ink">{hit.bookmark.title}</div>
                        <div className="truncate text-[11px] text-ink-faint">
                          {hit.folderPath} · {hit.bookmark.url}
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-1 opacity-0 transition group-hover/row:opacity-100 focus-within:opacity-100">
                        <Tip content={t('webBookmarkOpenNewTab')}>
                          <button
                            type="button"
                            aria-label={t('webBookmarkOpenNewTab')}
                            onClick={() => {
                              onClose();
                              onOpenNewTab(hit.bookmark.url);
                            }}
                            className="rounded p-1 text-ink-faint hover:bg-bg hover:text-ink"
                          >
                            <ExternalLink size={12} />
                          </button>
                        </Tip>
                        <Tip content={t('webBookmarkCopyUrl')}>
                          <button
                            type="button"
                            aria-label={t('webBookmarkCopyUrl')}
                            onClick={() => onCopyUrl(hit.bookmark.url)}
                            className="rounded p-1 text-ink-faint hover:bg-bg hover:text-ink"
                          >
                            <Copy size={12} />
                          </button>
                        </Tip>
                        <Tip content={t('webBookmarkEditAction')}>
                          <button
                            type="button"
                            aria-label={t('webBookmarkEditAction')}
                            onClick={() => onOpenEdit({ mode: 'edit-bookmark', bookmark: hit.bookmark })}
                            className="rounded p-1 text-ink-faint hover:bg-bg hover:text-ink"
                          >
                            <Pencil size={12} />
                          </button>
                        </Tip>
                        <Tip content={t('webBookmarkDelete')}>
                          <button
                            type="button"
                            aria-label={t('webBookmarkDelete')}
                            onClick={() => void runManagerMutation(onDeleteBookmark(hit.bookmark.id))}
                            className="rounded p-1 text-ink-faint hover:bg-bg hover:text-err"
                          >
                            <Trash2 size={12} />
                          </button>
                        </Tip>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : (
              <div>
                <div className="px-2 pb-2 text-[11px] font-medium text-ink-faint">
                  {formatBookmarkFolderPath(snapshot.folders, selectedFolderId, rootLabels)}
                </div>
                {currentItems.length === 0 ? (
                  <div className="flex h-48 items-center justify-center text-[12.5px] text-ink-faint">
                    {t('webBookmarkFolderEmpty')}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {currentItems.map((node, index) => {
                      const key = node.nodeType === 'folder' ? `f:${node.folder.id}` : `b:${node.bookmark.id}`;
                      const id = node.nodeType === 'folder' ? node.folder.id : node.bookmark.id;
                      const payload: DragPayload = { nodeType: node.nodeType, id };
                      const isOver = dropTargetKey === `row:${key}`;

                      return (
                        <div
                          key={key}
                          draggable
                          onDragStart={(e) => {
                            setDragData(payload);
                            e.dataTransfer?.setData('application/x-cyberslots-bookmark', JSON.stringify(payload));
                          }}
                          onDragEnd={() => {
                            setDragData(null);
                            setDropTargetKey(null);
                          }}
                          onDragOver={(e) => {
                            const p = parseDragPayload(e);
                            if (!p || p.id === id) return;
                            e.preventDefault();
                            setDropTargetKey(`row:${key}`);
                          }}
                          onDragLeave={() => {
                            if (dropTargetKey === `row:${key}`) setDropTargetKey(null);
                          }}
                          onDrop={(e) => handleDropAtIndex(e, index)}
                          className={`group/row flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] transition ${
                            isOver ? 'bg-accent/15 ring-1 ring-accent/60' : 'hover:bg-bg-hover'
                          }`}
                        >
                          {node.nodeType === 'folder' ? (
                            <>
                              <Folder size={14} className="shrink-0 text-ink-faint" />
                              <button
                                type="button"
                                onClick={() => setSelectedFolderId(node.folder.id)}
                                className="min-w-0 flex-1 truncate text-left font-medium text-ink"
                              >
                                {node.folder.title}
                              </button>
                            </>
                          ) : (
                            <>
                              <Bookmark size={13} className="shrink-0 text-ink-faint" />
                              <button
                                type="button"
                                onClick={() => {
                                  onClose();
                                  onOpenUrl(node.bookmark.url);
                                }}
                                className="min-w-0 flex-1 text-left"
                              >
                                <div className="truncate font-medium text-ink">{node.bookmark.title}</div>
                                <div className="truncate text-[11px] text-ink-faint">{node.bookmark.url}</div>
                              </button>
                            </>
                          )}
                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover/row:opacity-100 focus-within:opacity-100">
                            <Tip content={t('webBookmarkMoveUp')}>
                              <button
                                type="button"
                                disabled={index === 0}
                                aria-label={t('webBookmarkMoveUp')}
                                onClick={() =>
                                  void runManagerMutation(onMoveNode({
                                    nodeType: node.nodeType,
                                    id,
                                    targetParentId: selectedFolderId,
                                    targetIndex: index - 1,
                                  }))
                                }
                                className="rounded p-1 text-ink-faint hover:bg-bg hover:text-ink disabled:opacity-30"
                              >
                                <ArrowUp size={12} />
                              </button>
                            </Tip>
                            <Tip content={t('webBookmarkMoveDown')}>
                              <button
                                type="button"
                                disabled={index === currentItems.length - 1}
                                aria-label={t('webBookmarkMoveDown')}
                                onClick={() =>
                                  void runManagerMutation(onMoveNode({
                                    nodeType: node.nodeType,
                                    id,
                                    targetParentId: selectedFolderId,
                                    targetIndex: index + 1,
                                  }))
                                }
                                className="rounded p-1 text-ink-faint hover:bg-bg hover:text-ink disabled:opacity-30"
                              >
                                <ArrowDown size={12} />
                              </button>
                            </Tip>
                            {node.nodeType === 'bookmark' && (
                              <>
                                <Tip content={t('webBookmarkOpenNewTab')}>
                                  <button
                                    type="button"
                                    aria-label={t('webBookmarkOpenNewTab')}
                                    onClick={() => {
                                      onClose();
                                      onOpenNewTab(node.bookmark.url);
                                    }}
                                    className="rounded p-1 text-ink-faint hover:bg-bg hover:text-ink"
                                  >
                                    <ExternalLink size={12} />
                                  </button>
                                </Tip>
                                <Tip content={t('webBookmarkCopyUrl')}>
                                  <button
                                    type="button"
                                    aria-label={t('webBookmarkCopyUrl')}
                                    onClick={() => onCopyUrl(node.bookmark.url)}
                                    className="rounded p-1 text-ink-faint hover:bg-bg hover:text-ink"
                                  >
                                    <Copy size={12} />
                                  </button>
                                </Tip>
                              </>
                            )}
                            <Tip content={node.nodeType === 'folder' ? t('webBookmarkRenameAction') : t('webBookmarkEditAction')}>
                              <button
                                type="button"
                                aria-label={node.nodeType === 'folder' ? t('webBookmarkRenameAction') : t('webBookmarkEditAction')}
                                onClick={() =>
                                  node.nodeType === 'folder'
                                    ? onOpenEdit({ mode: 'rename-folder', folder: node.folder })
                                    : onOpenEdit({ mode: 'edit-bookmark', bookmark: node.bookmark })
                                }
                                className="rounded p-1 text-ink-faint hover:bg-bg hover:text-ink"
                              >
                                <Pencil size={12} />
                              </button>
                            </Tip>
                            <Tip content={t('webBookmarkDelete')}>
                              <button
                                type="button"
                                aria-label={t('webBookmarkDelete')}
                                onClick={() =>
                                  node.nodeType === 'folder'
                                    ? setConfirmDelete(folderDeleteStats(node.folder))
                                    : void runManagerMutation(onDeleteBookmark(node.bookmark.id))
                                }
                                className="rounded p-1 text-ink-faint hover:bg-bg hover:text-err"
                              >
                                <Trash2 size={12} />
                              </button>
                            </Tip>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </DialogFrame>
    </LayerScopeProvider>
  );
}
