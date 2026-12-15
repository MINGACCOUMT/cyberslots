/**
 * BookmarkFolderMenu — 书签条文件夹 / 溢出「»」/「其他书签」下拉弹出菜单（基于 PopoverSurface）。
 *
 * 支持嵌套子文件夹在单浮层内逐级下钻（顶部显示返回面包屑），点击书签打开，
 * Ctrl/Cmd 或中键点击在新标签页打开，右键触发统一 BookmarkContextMenu。
 */
import { useEffect, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { ArrowLeft, Bookmark, ChevronRight, Folder } from 'lucide-react';
import {
  WEB_BOOKMARK_ROOT_BAR,
  WEB_BOOKMARK_ROOT_OTHER,
  type WebBookmarkSnapshot,
} from '@shared/webBrowser';
import type { BookmarkChildNode } from '@shared/bookmarks';
import { useT } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import PopoverSurface from '../PopoverSurface';

interface BookmarkFolderMenuProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  mode: 'folder' | 'overflow';
  initialFolderId: string;
  overflowFromIndex: number;
  snapshot: WebBookmarkSnapshot;
  childrenMap: Map<string, BookmarkChildNode[]>;
  onClose: () => void;
  onOpenUrl: (url: string) => void;
  onOpenNewTab: (url: string) => void;
  onItemContextMenu: (
    e: ReactMouseEvent,
    target: { targetType: 'bookmark' | 'folder'; targetId: string },
  ) => void;
}

export default function BookmarkFolderMenu({
  open,
  anchorRef,
  mode,
  initialFolderId,
  overflowFromIndex,
  snapshot,
  childrenMap,
  onClose,
  onOpenUrl,
  onOpenNewTab,
  onItemContextMenu,
}: BookmarkFolderMenuProps): JSX.Element | null {
  const t = useT();
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, onClose);

  const [stack, setStack] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    setStack(mode === 'overflow' ? [] : [initialFolderId]);
  }, [open, mode, initialFolderId]);

  if (!menuOpen) return null;

  const currentFolderId = stack.length > 0 ? stack[stack.length - 1]! : null;
  const resolveFolderTitle = (id: string): string => {
    if (id === WEB_BOOKMARK_ROOT_BAR) return t('webBookmarksBarRoot');
    if (id === WEB_BOOKMARK_ROOT_OTHER) return t('webBookmarksOtherRoot');
    return snapshot.folders.find((f) => f.id === id)?.title ?? '';
  };

  let items: BookmarkChildNode[] = [];
  let showOtherEntryInOverflow = false;
  if (currentFolderId) {
    items = childrenMap.get(currentFolderId) ?? [];
  } else {
    const barItems = childrenMap.get(WEB_BOOKMARK_ROOT_BAR) ?? [];
    items = barItems.slice(Math.max(0, overflowFromIndex));
    showOtherEntryInOverflow = (childrenMap.get(WEB_BOOKMARK_ROOT_OTHER) ?? []).length > 0;
  }

  const canGoBack = mode === 'overflow' ? stack.length > 0 : stack.length > 1;
  const headerTitle = currentFolderId ? resolveFolderTitle(currentFolderId) : t('webBookmarkOverflowMore');

  return (
    <PopoverSurface
      open={menuOpen}
      leaving={leaving}
      anchorRef={anchorRef}
      align="bottom-start"
      gap={4}
      z="z-50"
      backdropZ="z-40"
      fitViewport
      onDismiss={onClose}
      source="web.bookmark.folder"
      className="flex max-h-80 w-64 flex-col overflow-hidden rounded-xl border border-line/80 bg-bg-input py-1 shadow-2xl"
    >
      {canGoBack && (
        <button
          type="button"
          onClick={() => setStack((prev) => prev.slice(0, -1))}
          className="flex w-full items-center gap-1.5 border-b border-line/60 px-2.5 py-1.5 text-left text-[11.5px] font-medium text-ink transition hover:bg-bg-hover"
        >
          <ArrowLeft size={12} className="shrink-0 text-ink-faint" />
          <span className="truncate">{headerTitle}</span>
        </button>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto py-0.5">
        {items.length === 0 && !showOtherEntryInOverflow ? (
          <div className="px-3 py-1.5 text-[11.5px] text-ink-faint">{t('webBookmarkEmptyItem')}</div>
        ) : (
          items.map((node) =>
            node.nodeType === 'folder' ? (
              <button
                key={`f:${node.folder.id}`}
                type="button"
                onClick={() => setStack((prev) => [...prev, node.folder.id])}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onClose();
                  onItemContextMenu(e, { targetType: 'folder', targetId: node.folder.id });
                }}
                className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <Folder size={13} className="shrink-0 text-ink-faint" />
                <span className="min-w-0 flex-1 truncate">{node.folder.title}</span>
                <ChevronRight size={12} className="shrink-0 text-ink-faint" />
              </button>
            ) : (
              <button
                key={`b:${node.bookmark.id}`}
                type="button"
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    onClose();
                    onOpenNewTab(node.bookmark.url);
                  }
                }}
                onClick={(e) => {
                  onClose();
                  if (e.ctrlKey || e.metaKey || e.shiftKey) onOpenNewTab(node.bookmark.url);
                  else onOpenUrl(node.bookmark.url);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onClose();
                  onItemContextMenu(e, { targetType: 'bookmark', targetId: node.bookmark.id });
                }}
                className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <Bookmark size={12} className="shrink-0 text-ink-faint" />
                <span className="min-w-0 flex-1 truncate">{node.bookmark.title}</span>
              </button>
            ),
          )
        )}
        {showOtherEntryInOverflow && (
          <>
            {items.length > 0 && <div className="my-1 border-t border-line/60" />}
            <button
              type="button"
              onClick={() => setStack((prev) => [...prev, WEB_BOOKMARK_ROOT_OTHER])}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onClose();
                onItemContextMenu(e, { targetType: 'folder', targetId: WEB_BOOKMARK_ROOT_OTHER });
              }}
              className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <Folder size={13} className="shrink-0 text-ink-faint" />
              <span className="min-w-0 flex-1 truncate">{t('webBookmarksOtherRoot')}</span>
              <ChevronRight size={12} className="shrink-0 text-ink-faint" />
            </button>
          </>
        )}
      </div>
    </PopoverSurface>
  );
}
