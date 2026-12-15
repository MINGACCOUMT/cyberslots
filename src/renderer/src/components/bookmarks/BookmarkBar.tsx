/**
 * BookmarkBar — 桌面端 Dock 内置浏览器书签栏。
 *
 * 对齐 Chrome 交互：
 *   - 展示「书签栏」下文件夹 + 书签（支持拖拽排序 / 拖入文件夹）
 *   - 容器实测宽度不足时自动折叠尾部到「»」溢出下拉菜单（jsdom 宽为 0 时全量渲染以保单测可见）
 *   - 「其他书签」在有子项时钉在右侧（点击展开下钻树）
 *   - 左键打开书签（Ctrl/Cmd/中键开新标签）；右键弹出完整 Chrome 上下文菜单
 *   - 非空且支持撤销的文件夹删除弹窗
 */
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { Bookmark, ChevronsRight, Folder } from 'lucide-react';
import {
  WEB_BOOKMARK_ROOT_BAR,
  WEB_BOOKMARK_ROOT_OTHER,
  type WebBookmarkMoveInput,
  type WebBookmarkMutationResult,
} from '@shared/webBrowser';
import type { BookmarkChildNode } from '@shared/bookmarks';
import { useT } from '../../i18n';
import { showToast } from '../../store/toastStore';
import DialogFrame from '../DialogFrame';
import { LayerScopeProvider } from '../../layers/LayerScope';
import { Tip } from '../Tip';
import BookmarkContextMenu from './BookmarkContextMenu';
import BookmarkEditDialog from './BookmarkEditDialog';
import BookmarkFolderMenu from './BookmarkFolderMenu';
import BookmarkManagerDialog from './BookmarkManagerDialog';
import {
  bookmarkErrorKey,
  type BookmarkFolderConfirmDelete,
  type useWebBookmarks,
} from './useWebBookmarks';

type BookmarksController = ReturnType<typeof useWebBookmarks>;

export default function BookmarkBar({
  controller,
  hasView,
  pageUrl,
  pageTitle,
  stripRef,
  onStripScroll,
}: {
  controller: BookmarksController;
  hasView: boolean;
  pageUrl: string;
  pageTitle: string;
  stripRef: RefObject<HTMLDivElement>;
  onStripScroll: () => void;
}): JSX.Element {
  const t = useT();
  const {
    snapshot,
    childrenMap,
    showBookmarks,
    editDialog,
    setEditDialog,
    contextMenu,
    setContextMenu,
    managerOpen,
    setManagerOpen,
    managerInitialFolderId,
    toggleShowBookmarks,
    openManager,
    createBookmark,
    updateBookmark,
    deleteBookmark,
    createFolder,
    updateFolder,
    deleteFolder,
    moveNode,
    openAllInFolder,
    folderDeleteStats,
    copyBookmarkUrl,
    onOpenUrl,
    onOpenNewTab,
  } = controller;

  const barItems = childrenMap.get(WEB_BOOKMARK_ROOT_BAR) ?? [];
  const otherItems = childrenMap.get(WEB_BOOKMARK_ROOT_OTHER) ?? [];
  const hasAnyBookmarks = snapshot.entries.length > 0 || snapshot.folders.length > 0;
  const visible = showBookmarks && (hasView || hasAnyBookmarks);
  const hasItemsContainer = visible && (barItems.length > 0 || otherItems.length > 0);

  const [visibleCount, setVisibleCount] = useState<number>(barItems.length);
  const [measurePass, setMeasurePass] = useState<{ seq: number; phase: 'measure' | 'settled' }>({
    seq: 0,
    phase: 'measure',
  });
  const itemsWrapRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const anchorElRef = useRef<HTMLElement | null>(null);
  const [folderMenu, setFolderMenu] = useState<{
    mode: 'folder' | 'overflow';
    folderId: string;
    fromIndex: number;
  } | null>(null);
  const [confirmDeleteFolder, setConfirmDeleteFolder] = useState<BookmarkFolderConfirmDelete | null>(null);
  const [dragItem, setDragItem] = useState<{ nodeType: 'bookmark' | 'folder'; id: string } | null>(null);

  useEffect(() => {
    setMeasurePass((prev) => ({ seq: prev.seq + 1, phase: 'measure' }));
  }, [visible, barItems.length, snapshot.entries, snapshot.folders]);

  useLayoutEffect(() => {
    const wrap = itemsWrapRef.current;
    if (!visible || !wrap || wrap.clientWidth <= 0) {
      setVisibleCount(barItems.length);
      if (measurePass.phase !== 'settled') {
        setMeasurePass((prev) => ({ ...prev, phase: 'settled' }));
      }
      return;
    }
    if (measurePass.phase !== 'measure') return;
    const w = wrap.clientWidth;
    const reserveOverflowPx = 28;
    let used = 0;
    let fit = 0;
    for (let i = 0; i < barItems.length; i++) {
      const el = itemRefs.current[i];
      const bw = el ? Math.ceil(el.getBoundingClientRect().width) + 2 : 96;
      const limit = i < barItems.length - 1 ? w - reserveOverflowPx : w;
      if (used + bw > limit) break;
      used += bw;
      fit = i + 1;
    }
    setVisibleCount(fit);
    setMeasurePass((prev) => ({ ...prev, phase: 'settled' }));
  }, [visible, barItems.length, measurePass]);

  useEffect(() => {
    const wrap = itemsWrapRef.current;
    if (!hasItemsContainer || !wrap || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      setMeasurePass((prev) => ({ seq: prev.seq + 1, phase: 'measure' }));
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [hasItemsContainer]);

  const handleOpenFolderMenu = (
    el: HTMLElement,
    next: { mode: 'folder' | 'overflow'; folderId: string; fromIndex: number },
  ): void => {
    if (
      folderMenu &&
      folderMenu.mode === next.mode &&
      folderMenu.folderId === next.folderId &&
      anchorElRef.current === el
    ) {
      setFolderMenu(null);
      return;
    }
    anchorElRef.current = el;
    setFolderMenu(next);
  };

  const openContext = (
    e: ReactMouseEvent,
    target: { targetType: 'bookmark' | 'folder' | 'bar'; targetId?: string; folderId?: string },
  ): void => {
    e.preventDefault();
    e.stopPropagation();
    setFolderMenu(null);
    const el = e.currentTarget as HTMLElement | null;
    const r = el?.getBoundingClientRect?.();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      rowRect: r && r.height > 0 ? { top: r.top, bottom: r.bottom } : undefined,
      ...target,
    });
  };

  const runBarMutation = (promise: Promise<WebBookmarkMutationResult | null>): void => {
    void promise.then((res) => {
      if (res && !res.ok) {
        showToast({ message: t(bookmarkErrorKey(res.error)), kind: 'error' });
      }
    });
  };

  const handleBarDrop = (e: DragEvent, targetParentId: string, targetIndex?: number): void => {
    e.preventDefault();
    let payload = dragItem;
    if (!payload) {
      try {
        const raw = e.dataTransfer?.getData('application/x-cyberslots-bookmark');
        if (raw) payload = JSON.parse(raw) as { nodeType: 'bookmark' | 'folder'; id: string };
      } catch {
        payload = null;
      }
    }
    setDragItem(null);
    if (!payload || payload.id === targetParentId) return;
    const move: WebBookmarkMoveInput = {
      nodeType: payload.nodeType,
      id: payload.id,
      targetParentId,
      targetIndex,
    };
    runBarMutation(moveNode(move));
  };

  const isMeasuring = measurePass.phase === 'measure';
  const renderedBarItems: BookmarkChildNode[] = isMeasuring ? barItems : barItems.slice(0, visibleCount);
  const hasOverflow = !isMeasuring && visibleCount < barItems.length;

  return (
    <>
      {visible && (
        <div
          ref={stripRef}
          onScroll={onStripScroll}
          onContextMenu={(e) => openContext(e, { targetType: 'bar', folderId: WEB_BOOKMARK_ROOT_BAR })}
          className="flex shrink-0 items-center gap-1 px-2 py-0.5 text-[11px]"
        >
          {barItems.length === 0 && otherItems.length === 0 ? (
            <span className="px-1 text-[10.5px] text-ink-faint">{t('webBookmarkEmpty')}</span>
          ) : (
            <div ref={itemsWrapRef} className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
              {renderedBarItems.map((node, index) => {
                if (node.nodeType === 'folder') {
                  const f = node.folder;
                  return (
                    <Tip key={`f:${f.id}`} content={f.title} side="bottom">
                      <button
                        ref={(el) => {
                          itemRefs.current[index] = el;
                        }}
                        type="button"
                        draggable
                        onDragStart={(e) => {
                          const p = { nodeType: 'folder' as const, id: f.id };
                          setDragItem(p);
                          e.dataTransfer?.setData('application/x-cyberslots-bookmark', JSON.stringify(p));
                        }}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={(e) => handleBarDrop(e, f.id)}
                        onMouseDown={(e) => {
                          if (e.button === 1) e.preventDefault();
                        }}
                        onAuxClick={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            void openAllInFolder(f.id);
                          }
                        }}
                        onClick={(e) =>
                          handleOpenFolderMenu(e.currentTarget, {
                            mode: 'folder',
                            folderId: f.id,
                            fromIndex: 0,
                          })
                        }
                        onContextMenu={(e) => openContext(e, { targetType: 'folder', targetId: f.id })}
                        className="flex max-w-36 shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg/60 hover:text-ink"
                      >
                        <Folder size={11} className="shrink-0 text-ink-faint" />
                        <span className="truncate">{f.title}</span>
                      </button>
                    </Tip>
                  );
                }
                const b = node.bookmark;
                return (
                  <Tip
                    key={`b:${b.id}`}
                    content={`${b.title}\n${b.url}${b.source === 'chrome' ? `\n${t('webBookmarkFromChrome')}` : ''}`}
                    side="bottom"
                  >
                    <button
                      ref={(el) => {
                        itemRefs.current[index] = el;
                      }}
                      type="button"
                      draggable
                      onDragStart={(e) => {
                        const p = { nodeType: 'bookmark' as const, id: b.id };
                        setDragItem(p);
                        e.dataTransfer?.setData('application/x-cyberslots-bookmark', JSON.stringify(p));
                      }}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => handleBarDrop(e, WEB_BOOKMARK_ROOT_BAR, index)}
                      onMouseDown={(e) => {
                        if (e.button === 1) e.preventDefault();
                      }}
                      onAuxClick={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          onOpenNewTab(b.url);
                        }
                      }}
                      onClick={(e) => {
                        if (e.ctrlKey || e.metaKey || e.shiftKey) onOpenNewTab(b.url);
                        else onOpenUrl(b.url);
                      }}
                      onContextMenu={(e) => openContext(e, { targetType: 'bookmark', targetId: b.id })}
                      className="flex max-w-40 shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg/60 hover:text-ink"
                    >
                      <Bookmark size={10} className="shrink-0 text-ink-faint" />
                      <span className="truncate">{b.title}</span>
                    </button>
                  </Tip>
                );
              })}

              {hasOverflow && (
                <Tip content={t('webBookmarkOverflowMore')} side="bottom">
                  <button
                    type="button"
                    aria-label={t('webBookmarkOverflowMore')}
                    onClick={(e) =>
                      handleOpenFolderMenu(e.currentTarget, {
                        mode: 'overflow',
                        folderId: WEB_BOOKMARK_ROOT_BAR,
                        fromIndex: visibleCount,
                      })
                    }
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-ink-faint transition hover:bg-bg/60 hover:text-ink"
                  >
                    <ChevronsRight size={12} />
                  </button>
                </Tip>
              )}
            </div>
          )}

          {otherItems.length > 0 && (
            <Tip content={t('webBookmarksOtherRoot')} side="bottom">
              <button
                type="button"
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    void openAllInFolder(WEB_BOOKMARK_ROOT_OTHER);
                  }
                }}
                onClick={(e) =>
                  handleOpenFolderMenu(e.currentTarget, {
                    mode: 'folder',
                    folderId: WEB_BOOKMARK_ROOT_OTHER,
                    fromIndex: 0,
                  })
                }
                onContextMenu={(e) =>
                  openContext(e, { targetType: 'folder', targetId: WEB_BOOKMARK_ROOT_OTHER })
                }
                className="flex max-w-32 shrink-0 items-center gap-1 rounded-md border-l border-line/50 pl-2 pr-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg/60 hover:text-ink"
              >
                <Folder size={11} className="shrink-0 text-ink-faint" />
                <span className="truncate">{t('webBookmarksOtherRoot')}</span>
              </button>
            </Tip>
          )}
        </div>
      )}

      <BookmarkFolderMenu
        open={folderMenu !== null}
        anchorRef={anchorElRef}
        mode={folderMenu?.mode ?? 'folder'}
        initialFolderId={folderMenu?.folderId ?? WEB_BOOKMARK_ROOT_BAR}
        overflowFromIndex={folderMenu?.fromIndex ?? 0}
        snapshot={snapshot}
        childrenMap={childrenMap}
        onClose={() => setFolderMenu(null)}
        onOpenUrl={onOpenUrl}
        onOpenNewTab={onOpenNewTab}
        onItemContextMenu={(e, target) => openContext(e, target)}
      />

      <BookmarkContextMenu
        state={contextMenu}
        snapshot={snapshot}
        showBookmarks={showBookmarks}
        pageUrl={pageUrl}
        pageTitle={pageTitle}
        onClose={() => setContextMenu(null)}
        onOpenUrl={onOpenUrl}
        onOpenNewTab={onOpenNewTab}
        onOpenAll={(fid) => void openAllInFolder(fid)}
        onCopyUrl={copyBookmarkUrl}
        onDeleteBookmark={(id) => runBarMutation(deleteBookmark(id))}
        onAskDeleteFolder={(folder) => setConfirmDeleteFolder(folderDeleteStats(folder))}
        onOpenEdit={(edit) => setEditDialog(edit)}
        onToggleShowBar={toggleShowBookmarks}
        onOpenManager={(fid) => openManager(fid)}
      />

      <BookmarkManagerDialog
        open={managerOpen}
        initialFolderId={managerInitialFolderId}
        snapshot={snapshot}
        pageUrl={pageUrl}
        pageTitle={pageTitle}
        onClose={() => setManagerOpen(false)}
        onOpenUrl={onOpenUrl}
        onOpenNewTab={onOpenNewTab}
        onCopyUrl={copyBookmarkUrl}
        onDeleteBookmark={deleteBookmark}
        onDeleteFolder={deleteFolder}
        onMoveNode={moveNode}
        onOpenEdit={(edit) => setEditDialog(edit)}
        folderDeleteStats={folderDeleteStats}
      />

      <BookmarkEditDialog
        state={editDialog}
        snapshot={snapshot}
        onClose={() => setEditDialog(null)}
        onCreateBookmark={createBookmark}
        onUpdateBookmark={updateBookmark}
        onDeleteBookmark={deleteBookmark}
        onCreateFolder={createFolder}
        onUpdateFolder={updateFolder}
      />

      <LayerScopeProvider scope="window">
        <DialogFrame
          open={confirmDeleteFolder !== null}
          onClose={() => setConfirmDeleteFolder(null)}
          closeOnBackdrop
          z="z-50"
          source="web.bookmark.folder.delete"
          ariaLabel={t('webBookmarkDeleteFolderConfirmTitle')}
          className="w-[380px] max-w-[92vw] rounded-2xl border border-line/80 bg-bg-input p-4 shadow-2xl"
        >
          <h3 className="text-[14px] font-semibold text-ink">{t('webBookmarkDeleteFolderConfirmTitle')}</h3>
          <p className="mt-2 text-[12px] leading-relaxed text-ink-soft">
            {confirmDeleteFolder
              ? t('webBookmarkDeleteFolderConfirmDesc')
                  .replace('{name}', confirmDeleteFolder.folder.title)
                  .replace('{n}', String(confirmDeleteFolder.bookmarkCount))
                  .replace('{m}', String(confirmDeleteFolder.subfolderCount))
              : ''}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmDeleteFolder(null)}
              className="rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              {t('webBookmarkCancel')}
            </button>
            <button
              type="button"
              onClick={() => {
                if (!confirmDeleteFolder) return;
                const id = confirmDeleteFolder.folder.id;
                setConfirmDeleteFolder(null);
                runBarMutation(deleteFolder(id));
              }}
              className="rounded-lg bg-err px-3 py-1.5 text-[12px] font-medium text-white transition hover:opacity-90"
            >
              {t('webBookmarkDeleteFolderBtn')}
            </button>
          </div>
        </DialogFrame>
      </LayerScopeProvider>
    </>
  );
}
