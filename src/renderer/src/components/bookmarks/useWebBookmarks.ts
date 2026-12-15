/**
 * useWebBookmarks — 内置浏览器主窗面板的书签状态、跨端同步与弹窗调度 Hook。
 *
 * 复用 src/shared/bookmarks.ts 纯逻辑，通过主进程 SSOT IPC (webBookmarkSnapshot /
 * onWebBookmarksChanged) 与独立弹出窗双向实时同步，并保持 legacy cs.webShowBookmarks
 * 本地偏好（首 mount 无显式远端配置时向主进程迁移；任意测试环境缺少新 IPC 时优雅降级）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  WEB_BOOKMARK_ROOT_BAR,
  type WebBookmark,
  type WebBookmarkCreateInput,
  type WebBookmarkFolder,
  type WebBookmarkFolderCreateInput,
  type WebBookmarkFolderUpdateInput,
  type WebBookmarkMoveInput,
  type WebBookmarkMutationError,
  type WebBookmarkMutationResult,
  type WebBookmarkSnapshot,
  type WebBookmarkUpdateInput,
} from '@shared/webBrowser';
import {
  buildBookmarkChildrenMap,
  collectDescendantFolderIds,
  normalizeStrictHttpUrl,
} from '@shared/bookmarks';
import { showToast } from '../../store/toastStore';
import { readUiPreference, writeUiPreference } from '../../store/uiPreferenceStore';
import { useT } from '../../i18n';

export type BookmarkEditDialogState =
  | { mode: 'added-bookmark'; bookmark: WebBookmark }
  | { mode: 'edit-bookmark'; bookmark: WebBookmark }
  | { mode: 'new-bookmark'; parentId: string; url: string; title: string }
  | { mode: 'new-folder'; parentId: string }
  | { mode: 'rename-folder'; folder: WebBookmarkFolder };

export function bookmarkErrorKey(
  err?: WebBookmarkMutationError,
):
  | 'webBookmarkErrInvalidUrl'
  | 'webBookmarkErrInvalidTitle'
  | 'webBookmarkErrCycle'
  | 'webBookmarkErrCapReached'
  | 'webBookmarkErrLocked'
  | 'webBookmarkErrPersistFailed'
  | 'webBookmarkErrGeneric' {
  if (err === 'invalid-url') return 'webBookmarkErrInvalidUrl';
  if (err === 'invalid-title') return 'webBookmarkErrInvalidTitle';
  if (err === 'cycle' || err === 'invalid-parent') return 'webBookmarkErrCycle';
  if (err === 'cap-reached') return 'webBookmarkErrCapReached';
  if (err === 'locked') return 'webBookmarkErrLocked';
  if (err === 'persist-failed') return 'webBookmarkErrPersistFailed';
  return 'webBookmarkErrGeneric';
}

export interface BookmarkContextMenuState {
  x: number;
  y: number;
  rowRect?: { top: number; bottom: number };
  targetType: 'bookmark' | 'folder' | 'bar';
  targetId?: string;
  folderId?: string;
}

export interface BookmarkFolderConfirmDelete {
  folder: WebBookmarkFolder;
  bookmarkCount: number;
  subfolderCount: number;
}

export function useWebBookmarks({
  sessionId,
  hasView,
  popped,
  pageUrl,
  pageTitle,
  onOpenUrl,
  onOpenNewTab,
}: {
  sessionId: string;
  hasView: boolean;
  popped: boolean;
  pageUrl: string;
  pageTitle: string;
  onOpenUrl: (url: string) => void;
  onOpenNewTab: (url: string) => void;
}) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const [snapshot, setSnapshot] = useState<WebBookmarkSnapshot>(() => ({
    entries: [],
    folders: [],
    showBar: readUiPreference('webShowBookmarks'),
    lastFolderId: WEB_BOOKMARK_ROOT_BAR,
  }));
  const [showBookmarks, setShowBookmarks] = useState<boolean>(() => readUiPreference('webShowBookmarks'));
  const showBookmarksRef = useRef(showBookmarks);
  showBookmarksRef.current = showBookmarks;
  const starBusyRef = useRef(false);
  const starOpTokenRef = useRef(0);

  const [editDialog, setEditDialogState] = useState<BookmarkEditDialogState | null>(null);
  const [contextMenu, setContextMenuState] = useState<BookmarkContextMenuState | null>(null);
  const [managerOpen, setManagerOpenState] = useState(false);
  const [managerInitialFolderId, setManagerInitialFolderId] = useState<string>(WEB_BOOKMARK_ROOT_BAR);

  const setEditDialog = useCallback((next: BookmarkEditDialogState | null): void => {
    if (next !== null) starOpTokenRef.current += 1;
    setEditDialogState(next);
  }, []);

  const setContextMenu = useCallback((next: BookmarkContextMenuState | null): void => {
    if (next !== null) starOpTokenRef.current += 1;
    setContextMenuState(next);
  }, []);

  const setManagerOpen = useCallback((open: boolean): void => {
    if (open) starOpTokenRef.current += 1;
    setManagerOpenState(open);
  }, []);

  const applySnapshot = useCallback((next: WebBookmarkSnapshot): void => {
    setSnapshot(next);
    setShowBookmarks(next.showBar);
    writeUiPreference('webShowBookmarks', next.showBar);
  }, []);

  const notifyBarError = useCallback((snap?: WebBookmarkSnapshot | null): void => {
    if (snap?.error) {
      showToast({ message: tRef.current(bookmarkErrorKey(snap.error)), kind: 'error' });
    }
  }, []);

  const loadBookmarks = useCallback((): void => {
    const api = window.cyberslots;
    if (typeof api?.webBookmarkSnapshot === 'function') {
      void api.webBookmarkSnapshot().then(async (snap) => {
        if (!snap.showBarExplicit) {
          const localPref = readUiPreference('webShowBookmarks');
          if (localPref !== snap.showBar) {
            if (snap.locked) {
              showToast({ message: tRef.current(bookmarkErrorKey('locked')), kind: 'error' });
              applySnapshot(snap);
              return;
            }
            if (typeof api.webBookmarkSetBarVisible === 'function') {
              const synced = await api.webBookmarkSetBarVisible(localPref);
              applySnapshot(synced);
              notifyBarError(synced);
              return;
            }
          }
        }
        applySnapshot(snap);
      }).catch(() => undefined);
      return;
    }
    void api?.webBookmarkList?.().then((entries) => {
      setSnapshot((prev) => ({ ...prev, entries }));
    }).catch(() => undefined);
  }, [applySnapshot, notifyBarError]);

  useEffect(() => {
    loadBookmarks();
  }, [loadBookmarks]);

  useEffect(() => {
    const unsub = window.cyberslots?.onWebBookmarksChanged?.((next) => {
      applySnapshot(next);
    });
    return () => {
      unsub?.();
    };
  }, [applySnapshot]);

  const toggleShowBookmarks = useCallback((): void => {
    const next = !showBookmarksRef.current;
    setShowBookmarks(next);
    writeUiPreference('webShowBookmarks', next);
    setSnapshot((prev) => ({ ...prev, showBar: next }));
    void window.cyberslots
      ?.webBookmarkSetBarVisible?.(next)
      .then((res) => {
        applySnapshot(res);
        notifyBarError(res);
      })
      .catch(() => undefined);
  }, [applySnapshot, notifyBarError]);

  const activeBookmark = useMemo(() => {
    const safeUrl = normalizeStrictHttpUrl(pageUrl);
    if (!safeUrl) return undefined;
    return snapshot.entries.find((b) => normalizeStrictHttpUrl(b.url) === safeUrl);
  }, [pageUrl, snapshot.entries]);

  const childrenMap = useMemo(
    () => buildBookmarkChildrenMap(snapshot.entries, snapshot.folders),
    [snapshot.entries, snapshot.folders],
  );

  const createBookmark = useCallback(async (input: WebBookmarkCreateInput): Promise<WebBookmarkMutationResult | null> => {
    const api = window.cyberslots;
    if (typeof api?.webBookmarkCreate === 'function') {
      const res = await api.webBookmarkCreate(input);
      applySnapshot(res.snapshot);
      return res;
    }
    if (typeof api?.webBookmarkAdd === 'function') {
      const entries = await api.webBookmarkAdd(input.url, input.title ?? input.url);
      const next: WebBookmarkSnapshot = {
        ...snapshot,
        entries,
      };
      setSnapshot(next);
      const created = entries.find((b) => normalizeStrictHttpUrl(b.url) === normalizeStrictHttpUrl(input.url));
      return { ok: true, snapshot: next, createdId: created?.id };
    }
    return null;
  }, [applySnapshot, snapshot]);

  const updateBookmark = useCallback(async (input: WebBookmarkUpdateInput): Promise<WebBookmarkMutationResult | null> => {
    const res = await window.cyberslots?.webBookmarkUpdate?.(input);
    if (res) applySnapshot(res.snapshot);
    return res ?? null;
  }, [applySnapshot]);

  const deleteBookmark = useCallback(async (id: string): Promise<WebBookmarkMutationResult | null> => {
    const api = window.cyberslots;
    if (typeof api?.webBookmarkDelete === 'function') {
      const res = await api.webBookmarkDelete(id);
      applySnapshot(res.snapshot);
      return res;
    }
    if (typeof api?.webBookmarkRemove === 'function') {
      const entries = await api.webBookmarkRemove(id);
      const next: WebBookmarkSnapshot = { ...snapshot, entries };
      setSnapshot(next);
      return { ok: true, snapshot: next };
    }
    return null;
  }, [applySnapshot, snapshot]);

  const createFolder = useCallback(async (input: WebBookmarkFolderCreateInput): Promise<WebBookmarkMutationResult | null> => {
    const res = await window.cyberslots?.webBookmarkFolderCreate?.(input);
    if (res) applySnapshot(res.snapshot);
    return res ?? null;
  }, [applySnapshot]);

  const updateFolder = useCallback(async (input: WebBookmarkFolderUpdateInput): Promise<WebBookmarkMutationResult | null> => {
    const res = await window.cyberslots?.webBookmarkFolderUpdate?.(input);
    if (res) applySnapshot(res.snapshot);
    return res ?? null;
  }, [applySnapshot]);

  const deleteFolder = useCallback(async (id: string): Promise<WebBookmarkMutationResult | null> => {
    const res = await window.cyberslots?.webBookmarkFolderDelete?.(id);
    if (res) applySnapshot(res.snapshot);
    return res ?? null;
  }, [applySnapshot]);

  const moveNode = useCallback(async (input: WebBookmarkMoveInput): Promise<WebBookmarkMutationResult | null> => {
    const res = await window.cyberslots?.webBookmarkMove?.(input);
    if (res) applySnapshot(res.snapshot);
    return res ?? null;
  }, [applySnapshot]);

  const openAllInFolder = useCallback(async (folderId: string): Promise<void> => {
    await window.cyberslots?.webBookmarkOpenAll?.(sessionId, folderId);
  }, [sessionId]);

  const handleStarClick = useCallback(async (): Promise<void> => {
    if (starBusyRef.current) return;
    const safeUrl = normalizeStrictHttpUrl(pageUrl);
    if (!safeUrl) {
      setEditDialog({
        mode: 'new-bookmark',
        parentId: snapshot.lastFolderId || WEB_BOOKMARK_ROOT_BAR,
        url: '',
        title: '',
      });
      return;
    }
    const existing = snapshot.entries.find((b) => normalizeStrictHttpUrl(b.url) === safeUrl);
    if (existing) {
      setEditDialog({ mode: 'edit-bookmark', bookmark: existing });
      return;
    }
    const token = ++starOpTokenRef.current;
    starBusyRef.current = true;
    try {
      const res = await createBookmark({
        url: safeUrl,
        title: pageTitle.trim() || safeUrl,
        parentId: snapshot.lastFolderId || WEB_BOOKMARK_ROOT_BAR,
      });
      if (res && !res.ok) {
        showToast({ message: tRef.current(bookmarkErrorKey(res.error)), kind: 'error' });
        return;
      }
      if (token !== starOpTokenRef.current) return;
      const created = res?.createdId
        ? res.snapshot.entries.find((b) => b.id === res.createdId)
        : res?.snapshot.entries.find((b) => normalizeStrictHttpUrl(b.url) === safeUrl);
      if (created) {
        setEditDialogState({ mode: 'added-bookmark', bookmark: created });
      }
    } finally {
      starBusyRef.current = false;
    }
  }, [createBookmark, pageTitle, pageUrl, snapshot.entries, snapshot.lastFolderId, setEditDialog]);

  const openManager = useCallback((folderId?: string): void => {
    setManagerInitialFolderId(folderId || WEB_BOOKMARK_ROOT_BAR);
    setManagerOpen(true);
  }, [setManagerOpen]);

  const folderDeleteStats = useCallback((folder: WebBookmarkFolder): BookmarkFolderConfirmDelete => {
    const affected = collectDescendantFolderIds(snapshot.folders, folder.id);
    const bookmarkCount = snapshot.entries.filter((b) => affected.has(b.parentId ?? WEB_BOOKMARK_ROOT_BAR)).length;
    return {
      folder,
      bookmarkCount,
      subfolderCount: Math.max(0, affected.size - 1),
    };
  }, [snapshot.entries, snapshot.folders]);

  const copyBookmarkUrl = useCallback((url: string): void => {
    void navigator.clipboard?.writeText?.(url).catch(() => undefined);
  }, []);

  const handlePanelKeyDown = useCallback((e: ReactKeyboardEvent<HTMLElement>): void => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.altKey) return;
    const key = e.key.toLowerCase();
    if (e.shiftKey && key === 'o') {
      e.preventDefault();
      e.stopPropagation();
      openManager();
      return;
    }
    if (e.shiftKey && key === 'b') {
      e.preventDefault();
      e.stopPropagation();
      toggleShowBookmarks();
      return;
    }
    if (!e.shiftKey && key === 'd' && hasView && !popped) {
      e.preventDefault();
      e.stopPropagation();
      void handleStarClick();
    }
  }, [hasView, popped, openManager, toggleShowBookmarks, handleStarClick]);

  return {
    snapshot,
    bookmarks: snapshot.entries,
    folders: snapshot.folders,
    childrenMap,
    showBookmarks,
    activeBookmark,
    isBookmarked: !!activeBookmark,
    editDialog,
    setEditDialog,
    contextMenu,
    setContextMenu,
    managerOpen,
    setManagerOpen,
    managerInitialFolderId,
    loadBookmarks,
    toggleShowBookmarks,
    handleStarClick,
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
    handlePanelKeyDown,
    onOpenUrl,
    onOpenNewTab,
  };
}
