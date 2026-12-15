/**
 * BookmarkEditDialog — 内置浏览器书签添加/修改与文件夹新建/重命名对话框。
 *
 * 遵守 UI 规范：
 *   - LayerScopeProvider scope="window" 挂到窗口层，DialogFrame 自动管理 Esc 与 Focus
 *   - closeOnBackdrop={false}（有输入态禁用 click-outside 关闭）
 *   - 文件夹选择器使用主题化 <Select>，禁止原生 <select> / title= 属性
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderPlus, Trash2, X } from 'lucide-react';
import {
  WEB_BOOKMARK_ROOT_BAR,
  WEB_BOOKMARK_ROOT_OTHER,
  type WebBookmarkMutationResult,
  type WebBookmarkSnapshot,
} from '@shared/webBrowser';
import {
  flattenBookmarkFolders,
  normalizeBookmarkHttpUrl,
  normalizeFolderTitle,
} from '@shared/bookmarks';
import { useT } from '../../i18n';
import { LayerScopeProvider } from '../../layers/LayerScope';
import DialogFrame from '../DialogFrame';
import { Select } from '../Select';
import { Tip } from '../Tip';
import { bookmarkErrorKey, type BookmarkEditDialogState } from './useWebBookmarks';

interface BookmarkEditDialogProps {
  state: BookmarkEditDialogState | null;
  snapshot: WebBookmarkSnapshot;
  onClose: () => void;
  onCreateBookmark: (input: { url: string; title?: string; parentId?: string }) => Promise<WebBookmarkMutationResult | null>;
  onUpdateBookmark: (input: { id: string; title?: string; url?: string; parentId?: string }) => Promise<WebBookmarkMutationResult | null>;
  onDeleteBookmark: (id: string) => Promise<WebBookmarkMutationResult | null>;
  onCreateFolder: (input: { title: string; parentId?: string }) => Promise<WebBookmarkMutationResult | null>;
  onUpdateFolder: (input: { id: string; title?: string; parentId?: string }) => Promise<WebBookmarkMutationResult | null>;
}

export default function BookmarkEditDialog({
  state,
  snapshot,
  onClose,
  onCreateBookmark,
  onUpdateBookmark,
  onDeleteBookmark,
  onCreateFolder,
  onUpdateFolder,
}: BookmarkEditDialogProps): JSX.Element {
  const t = useT();
  const [title, setTitle] = useState('');
  const [url, setUrl] = useState('');
  const [parentId, setParentId] = useState<string>(WEB_BOOKMARK_ROOT_BAR);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const openTokenRef = useRef(0);

  useEffect(() => {
    openTokenRef.current += 1;
    busyRef.current = false;
    if (!state) return;
    setErrorMsg(null);
    setCreatingFolder(false);
    setNewFolderName('');
    setBusy(false);
    if (state.mode === 'added-bookmark' || state.mode === 'edit-bookmark') {
      setTitle(state.bookmark.title);
      setUrl(state.bookmark.url);
      setParentId(state.bookmark.parentId ?? WEB_BOOKMARK_ROOT_BAR);
    } else if (state.mode === 'new-bookmark') {
      setTitle(state.title);
      setUrl(state.url);
      setParentId(state.parentId || WEB_BOOKMARK_ROOT_BAR);
    } else if (state.mode === 'new-folder') {
      setTitle('');
      setUrl('');
      setParentId(state.parentId || WEB_BOOKMARK_ROOT_BAR);
    } else {
      setTitle(state.folder.title);
      setUrl('');
      setParentId(state.folder.parentId || WEB_BOOKMARK_ROOT_BAR);
    }
  }, [state]);

  const excludeFolderId = state?.mode === 'rename-folder' ? state.folder.id : undefined;
  const folderOptions = useMemo(
    () =>
      flattenBookmarkFolders(
        snapshot.folders,
        { bar: t('webBookmarksBarRoot'), other: t('webBookmarksOtherRoot') },
        excludeFolderId,
      ),
    [snapshot.folders, t, excludeFolderId],
  );

  const isFolderMode = state?.mode === 'new-folder' || state?.mode === 'rename-folder';
  const canDelete = state?.mode === 'added-bookmark' || state?.mode === 'edit-bookmark';

  const heading = !state
    ? ''
    : state.mode === 'added-bookmark'
      ? t('webBookmarkAddDialogTitle')
      : state.mode === 'edit-bookmark'
        ? t('webBookmarkEditDialogTitle')
        : state.mode === 'new-bookmark'
          ? t('webBookmarkNewDialogTitle')
          : state.mode === 'new-folder'
            ? t('webBookmarkNewFolderTitle')
            : t('webBookmarkRenameFolderTitle');

  const handleQuickFolderCreate = async (): Promise<void> => {
    if (busyRef.current) return;
    const clean = normalizeFolderTitle(newFolderName);
    if (!clean) {
      setErrorMsg(t('webBookmarkErrInvalidTitle'));
      return;
    }
    const token = openTokenRef.current;
    busyRef.current = true;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await onCreateFolder({ title: clean, parentId });
      if (token !== openTokenRef.current) return;
      if (!res?.ok) {
        setErrorMsg(t(bookmarkErrorKey(res?.error)));
        return;
      }
      if (res.createdId) setParentId(res.createdId);
      setCreatingFolder(false);
      setNewFolderName('');
    } finally {
      if (token === openTokenRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const handleSubmit = async (): Promise<void> => {
    if (!state || busyRef.current) return;
    setErrorMsg(null);
    const token = openTokenRef.current;

    if (state.mode === 'new-folder' || state.mode === 'rename-folder') {
      const clean = normalizeFolderTitle(title);
      if (!clean) {
        setErrorMsg(t('webBookmarkErrInvalidTitle'));
        return;
      }
      busyRef.current = true;
      setBusy(true);
      try {
        const res =
          state.mode === 'new-folder'
            ? await onCreateFolder({ title: clean, parentId })
            : await onUpdateFolder({ id: state.folder.id, title: clean, parentId });
        if (token !== openTokenRef.current) return;
        if (res && !res.ok) {
          setErrorMsg(t(bookmarkErrorKey(res.error)));
          return;
        }
        onClose();
      } finally {
        if (token === openTokenRef.current) {
          busyRef.current = false;
          setBusy(false);
        }
      }
      return;
    }

    const normalizedUrl = normalizeBookmarkHttpUrl(url);
    if (!normalizedUrl) {
      setErrorMsg(t('webBookmarkErrInvalidUrl'));
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const cleanTitle = title.trim() || normalizedUrl;
      const res =
        state.mode === 'new-bookmark'
          ? await onCreateBookmark({ url: normalizedUrl, title: cleanTitle, parentId })
          : await onUpdateBookmark({
              id: state.bookmark.id,
              title: cleanTitle,
              url: normalizedUrl,
              parentId,
            });
      if (token !== openTokenRef.current) return;
      if (res && !res.ok) {
        setErrorMsg(t(bookmarkErrorKey(res.error)));
        return;
      }
      onClose();
    } finally {
      if (token === openTokenRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const handleRemove = async (): Promise<void> => {
    if (!canDelete || busyRef.current) return;
    const token = openTokenRef.current;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await onDeleteBookmark(state.bookmark.id);
      if (token !== openTokenRef.current) return;
      if (res && !res.ok) {
        setErrorMsg(t(bookmarkErrorKey(res.error)));
        return;
      }
      onClose();
    } finally {
      if (token === openTokenRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const safeSelectValue = folderOptions.some((o) => o.id === parentId)
    ? parentId
    : WEB_BOOKMARK_ROOT_BAR;

  const indentLabel = (id: string, label: string, depth: number): string => {
    if (id === WEB_BOOKMARK_ROOT_BAR || id === WEB_BOOKMARK_ROOT_OTHER || depth <= 0) return label;
    return `${'\u00A0\u00A0'.repeat(Math.min(depth, 5))}${label}`;
  };

  return (
    <LayerScopeProvider scope="window">
      <DialogFrame
        open={state !== null}
        onClose={onClose}
        closeOnBackdrop={false}
        z="z-50"
        source="web.bookmark.edit"
        ariaLabel={heading}
        onEnter={() => void handleSubmit()}
        className="w-[400px] max-w-[92vw] rounded-2xl border border-line/80 bg-bg-input p-4 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2 pb-3">
          <h3 className="text-[14px] font-semibold text-ink">{heading}</h3>
          <Tip content={t('webBookmarkCancel')}>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('webBookmarkCancel')}
              className="rounded-lg p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <X size={15} />
            </button>
          </Tip>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
          className="space-y-3"
        >
          <div>
            <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
              {isFolderMode ? t('webBookmarkFolderNameLabel') : t('webBookmarkNameLabel')}
            </label>
            <input
              type="text"
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[12.5px] text-ink outline-none transition focus:border-accent"
            />
          </div>

          {!isFolderMode && (
            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                {t('webBookmarkUrlLabel')}
              </label>
              <input
                type="text"
                value={url}
                spellCheck={false}
                onChange={(e) => setUrl(e.target.value)}
                className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none transition focus:border-accent"
              />
            </div>
          )}

          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="text-[11.5px] font-medium text-ink-soft">
                {t('webBookmarkFolderLabel')}
              </label>
              {!isFolderMode && !creatingFolder && (
                <button
                  type="button"
                  onClick={() => setCreatingFolder(true)}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-accent transition hover:bg-accent/10"
                >
                  <FolderPlus size={12} />
                  <span>{t('webBookmarkNewFolderInline')}</span>
                </button>
              )}
            </div>
            <Select
              value={safeSelectValue}
              onChange={(next) => setParentId(next)}
              aria-label={t('webBookmarkFolderLabel')}
              className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[12.5px] text-ink"
            >
              {folderOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {indentLabel(opt.id, opt.title, opt.depth)}
                </option>
              ))}
            </Select>
          </div>

          {creatingFolder && (
            <div className="flex items-center gap-1.5 rounded-lg border border-line/70 bg-bg/60 p-2">
              <input
                type="text"
                autoFocus
                placeholder={t('webBookmarkFolderNameLabel')}
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    void handleQuickFolderCreate();
                  } else if (e.key === 'Escape') {
                    e.stopPropagation();
                    setCreatingFolder(false);
                  }
                }}
                className="min-w-0 flex-1 rounded-md border border-line bg-bg-input px-2 py-1 text-[12px] text-ink outline-none focus:border-accent"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleQuickFolderCreate()}
                className="shrink-0 rounded-md bg-accent/15 px-2.5 py-1 text-[11.5px] font-medium text-accent transition hover:bg-accent/25 disabled:opacity-40"
              >
                {t('webBookmarkSave')}
              </button>
              <button
                type="button"
                onClick={() => setCreatingFolder(false)}
                className="shrink-0 rounded-md px-2 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover"
              >
                {t('webBookmarkCancel')}
              </button>
            </div>
          )}

          {errorMsg && (
            <p className="text-[11.5px] text-err" role="alert">
              {errorMsg}
            </p>
          )}

          <div className="flex items-center justify-between gap-2 pt-2">
            {canDelete ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRemove()}
                className="inline-flex items-center gap-1 rounded-lg border border-err/40 px-2.5 py-1.5 text-[12px] text-err transition hover:bg-err/10 disabled:opacity-40"
              >
                <Trash2 size={13} />
                <span>{t('webBookmarkDelete')}</span>
              </button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              {state?.mode !== 'added-bookmark' && (
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('webBookmarkCancel')}
                </button>
              )}
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-accent px-3.5 py-1.5 text-[12px] font-medium text-accent-fg transition hover:opacity-90 disabled:opacity-40"
              >
                {t('webBookmarkSave')}
              </button>
            </div>
          </div>
        </form>
      </DialogFrame>
    </LayerScopeProvider>
  );
}
