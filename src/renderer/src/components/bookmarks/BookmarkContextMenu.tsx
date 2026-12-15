/**
 * BookmarkContextMenu — 桌面端 Dock 书签条的右键菜单（基于 PopoverSurface 统一浮层）。
 *
 * 通过 document.body 隐形 1×1 fixed 锚点传给 PopoverSurface，完整复用
 * viewport 自适应翻转（flipMinBelow）、airspace 真实相交让位与退场动画。
 */
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import {
  WEB_BOOKMARK_ROOT_BAR,
  type WebBookmarkFolder,
  type WebBookmarkSnapshot,
} from '@shared/webBrowser';
import {
  collectBookmarkUrlsInFolder,
  isBookmarkRootId,
  normalizeStrictHttpUrl,
} from '@shared/bookmarks';
import { useT } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import PopoverSurface from '../PopoverSurface';
import type { BookmarkContextMenuState, BookmarkEditDialogState } from './useWebBookmarks';

interface BookmarkContextMenuProps {
  state: BookmarkContextMenuState | null;
  snapshot: WebBookmarkSnapshot;
  showBookmarks: boolean;
  pageUrl: string;
  pageTitle: string;
  onClose: () => void;
  onOpenUrl: (url: string) => void;
  onOpenNewTab: (url: string) => void;
  onOpenAll: (folderId: string) => void;
  onCopyUrl: (url: string) => void;
  onDeleteBookmark: (id: string) => void;
  onAskDeleteFolder: (folder: WebBookmarkFolder) => void;
  onOpenEdit: (edit: BookmarkEditDialogState) => void;
  onToggleShowBar: () => void;
  onOpenManager: (folderId?: string) => void;
}

export default function BookmarkContextMenu({
  state,
  snapshot,
  showBookmarks,
  pageUrl,
  pageTitle,
  onClose,
  onOpenUrl,
  onOpenNewTab,
  onOpenAll,
  onCopyUrl,
  onDeleteBookmark,
  onAskDeleteFolder,
  onOpenEdit,
  onToggleShowBar,
  onOpenManager,
}: BookmarkContextMenuProps): JSX.Element | null {
  const t = useT();
  const open = state !== null;
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, onClose);

  const lastStateRef = useRef<BookmarkContextMenuState | null>(state);
  if (state) lastStateRef.current = state;
  const active = state ?? lastStateRef.current;

  const anchorRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!anchorRef.current || !active) return;
    anchorRef.current.style.left = `${Math.max(4, active.x)}px`;
    anchorRef.current.style.top = `${active.rowRect ? active.rowRect.top : Math.max(4, active.y)}px`;
    anchorRef.current.style.height = `${active.rowRect ? Math.max(1, active.rowRect.bottom - active.rowRect.top) : 1}px`;
  }, [active]);

  if (!menuOpen || !active) return null;

  const pageHttpUrl = normalizeStrictHttpUrl(pageUrl) ?? '';
  const pageDisplayTitle = pageTitle.trim() || pageHttpUrl;
  const targetBm = active.targetType === 'bookmark' && active.targetId
    ? snapshot.entries.find((b) => b.id === active.targetId)
    : undefined;
  const targetFolderId = active.targetType === 'folder' && active.targetId
    ? active.targetId
    : undefined;
  const targetFolder = targetFolderId && !isBookmarkRootId(targetFolderId)
    ? snapshot.folders.find((f) => f.id === targetFolderId)
    : undefined;
  const contextParentId =
    targetBm?.parentId ??
    targetFolderId ??
    active.folderId ??
    WEB_BOOKMARK_ROOT_BAR;
  const folderUrls = targetFolderId
    ? collectBookmarkUrlsInFolder(snapshot.entries, snapshot.folders, targetFolderId, true)
    : [];

  const itemCls =
    'flex w-full items-center justify-between px-3 py-1.5 text-left text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40';

  const renderTail = (): JSX.Element => (
    <>
      <div className="my-1 border-t border-line/60" />
      <button
        type="button"
        className={itemCls}
        onClick={() => {
          onClose();
          onToggleShowBar();
        }}
      >
        <span>{t('webShowBookmarksBar')}</span>
        {showBookmarks && <Check size={13} className="shrink-0 text-accent" />}
      </button>
      <button
        type="button"
        className={itemCls}
        onClick={() => {
          onClose();
          onOpenManager(contextParentId);
        }}
      >
        <span>{t('webBookmarkManagerMenu')}</span>
      </button>
    </>
  );

  return (
    <>
      {createPortal(
        <span
          ref={anchorRef}
          aria-hidden="true"
          data-airspace-safe="1x1 invisible coordinate anchor for PopoverSurface"
          style={{
            position: 'fixed',
            left: Math.max(4, active.x),
            top: active.rowRect ? active.rowRect.top : Math.max(4, active.y),
            width: 1,
            height: active.rowRect ? Math.max(1, active.rowRect.bottom - active.rowRect.top) : 1,
            pointerEvents: 'none',
          }}
        />,
        document.body,
      )}
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={anchorRef}
        align="bottom-start"
        gap={2}
        z="z-50"
        backdropZ="z-40"
        fitViewport
        flipMinBelow={220}
        onDismiss={onClose}
        source="web.bookmark.ctx"
        className="w-52 rounded-xl border border-line/80 bg-bg-input py-1 shadow-2xl"
      >
        {active.targetType === 'bookmark' && targetBm ? (
          <>
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenUrl(targetBm.url);
              }}
            >
              <span>{t('webBookmarkOpen')}</span>
            </button>
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenNewTab(targetBm.url);
              }}
            >
              <span>{t('webBookmarkOpenNewTab')}</span>
            </button>
            <div className="my-1 border-t border-line/60" />
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenEdit({ mode: 'edit-bookmark', bookmark: targetBm });
              }}
            >
              <span>{t('webBookmarkEditAction')}</span>
            </button>
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onCopyUrl(targetBm.url);
              }}
            >
              <span>{t('webBookmarkCopyUrl')}</span>
            </button>
            <button
              type="button"
              className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[12px] text-err transition hover:bg-bg-hover"
              onClick={() => {
                onClose();
                onDeleteBookmark(targetBm.id);
              }}
            >
              <span>{t('webBookmarkDelete')}</span>
            </button>
            <div className="my-1 border-t border-line/60" />
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenEdit({
                  mode: 'new-bookmark',
                  parentId: contextParentId,
                  url: pageHttpUrl,
                  title: pageDisplayTitle,
                });
              }}
            >
              <span>{pageHttpUrl ? t('webBookmarkAddPageHere') : t('webBookmarkAddManualHere')}</span>
            </button>
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenEdit({ mode: 'new-folder', parentId: contextParentId });
              }}
            >
              <span>{t('webBookmarkAddFolderHere')}</span>
            </button>
            {renderTail()}
          </>
        ) : active.targetType === 'folder' && targetFolderId ? (
          <>
            <button
              type="button"
              disabled={folderUrls.length === 0}
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenAll(targetFolderId);
              }}
            >
              <span>{t('webBookmarkOpenAll').replace('{n}', String(folderUrls.length))}</span>
            </button>
            {targetFolder && (
              <>
                <div className="my-1 border-t border-line/60" />
                <button
                  type="button"
                  className={itemCls}
                  onClick={() => {
                    onClose();
                    onOpenEdit({ mode: 'rename-folder', folder: targetFolder });
                  }}
                >
                  <span>{t('webBookmarkRenameAction')}</span>
                </button>
                <button
                  type="button"
                  className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[12px] text-err transition hover:bg-bg-hover"
                  onClick={() => {
                    onClose();
                    onAskDeleteFolder(targetFolder);
                  }}
                >
                  <span>{t('webBookmarkDelete')}</span>
                </button>
              </>
            )}
            <div className="my-1 border-t border-line/60" />
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenEdit({
                  mode: 'new-bookmark',
                  parentId: targetFolderId,
                  url: pageHttpUrl,
                  title: pageDisplayTitle,
                });
              }}
            >
              <span>{pageHttpUrl ? t('webBookmarkAddPageHere') : t('webBookmarkAddManualHere')}</span>
            </button>
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenEdit({ mode: 'new-folder', parentId: targetFolderId });
              }}
            >
              <span>{t('webBookmarkAddFolderHere')}</span>
            </button>
            {renderTail()}
          </>
        ) : (
          <>
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenEdit({
                  mode: 'new-bookmark',
                  parentId: contextParentId,
                  url: pageHttpUrl,
                  title: pageDisplayTitle,
                });
              }}
            >
              <span>{pageHttpUrl ? t('webBookmarkAddPageHere') : t('webBookmarkAddManualHere')}</span>
            </button>
            <button
              type="button"
              className={itemCls}
              onClick={() => {
                onClose();
                onOpenEdit({ mode: 'new-folder', parentId: contextParentId });
              }}
            >
              <span>{t('webBookmarkAddFolderHere')}</span>
            </button>
            {renderTail()}
          </>
        )}
      </PopoverSurface>
    </>
  );
}
