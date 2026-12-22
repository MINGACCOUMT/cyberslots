/**
 * SettingsPrompts — 桌面设置「工具 → 提示词」管理页。
 *
 * - 全局提示词增删改、置顶与置顶组拖拽/按钮排序、复制副本、导入/导出 JSON、打开数据目录；
 * - 单一体化分组卡片 + `divide-y divide-line/50`（D4），内部操作无边框幽灵态（D2）；
 * - 全部异步写操作统一捕获并映射错误码提示，复制定时器随卸载清理，面板级等待使用 BrandHero。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bookmark,
  Check,
  Copy,
  CopyPlus,
  Download,
  FolderOpen,
  GripVertical,
  Pencil,
  Pin,
  Plus,
  Search,
  Sparkles,
  Upload,
} from 'lucide-react';

import {
  collectPromptTags,
  filterAndSortPrompts,
  formatPromptSnippet,
  type PromptItem,
} from '@shared/prompts';
import { useLang, useT } from '../i18n';
import { copyText } from '../lib/clipboard';
import { chooseAction } from '../store/confirmStore';
import { formatPromptError, usePromptsStore } from '../store/promptsStore';
import { showToast } from '../store/toastStore';
import { BrandHero, BrandSpinner } from './brand';
import { ConfirmTrashButton } from './ConfirmTrashButton';
import { PromptEditorDialog } from './composer/PromptEditorDialog';
import { resolveVerticalDragTarget } from './EngineCliVersionSection';
import { HighlightText } from './HighlightText';
import { SETTINGS_BTN_ACCENT_CLS, SETTINGS_BTN_GHOST_CLS } from './SettingsPrimitives';
import { Tip } from './Tip';

export function SettingsPromptsSection(): JSX.Element {
  const t = useT();
  const lang = useLang();
  const items = usePromptsStore((s) => s.items);
  const loaded = usePromptsStore((s) => s.loaded);
  const loading = usePromptsStore((s) => s.loading);
  const error = usePromptsStore((s) => s.error);
  const filePath = usePromptsStore((s) => s.filePath);
  const hydrate = usePromptsStore((s) => s.hydrate);
  const loadInfo = usePromptsStore((s) => s.loadInfo);
  const importStarters = usePromptsStore((s) => s.importStarters);
  const remove = usePromptsStore((s) => s.remove);
  const togglePin = usePromptsStore((s) => s.togglePin);
  const reorderPinned = usePromptsStore((s) => s.reorderPinned);
  const duplicate = usePromptsStore((s) => s.duplicate);
  const importFromFile = usePromptsStore((s) => s.importFromFile);
  const exportToFile = usePromptsStore((s) => s.exportToFile);
  const revealFile = usePromptsStore((s) => s.revealFile);

  const [query, setQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState<string>('all');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<PromptItem | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [importingStarters, setImportingStarters] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const draggingIdRef = useRef<string | null>(null);

  useEffect(() => {
    void hydrate(false);
    void loadInfo();
  }, [hydrate, loadInfo]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const allTags = useMemo(() => collectPromptTags(items), [items]);
  const hasPinned = useMemo(() => items.some((it) => it.pinned), [items]);

  useEffect(() => {
    if (selectedTag === 'all') return;
    if (selectedTag === 'pinned') {
      if (!hasPinned) setSelectedTag('all');
      return;
    }
    if (!allTags.some((tag) => tag.toLowerCase() === selectedTag.toLowerCase())) {
      setSelectedTag('all');
    }
  }, [selectedTag, allTags, hasPinned]);

  const filteredItems = useMemo(
    () => filterAndSortPrompts(items, { query, tag: selectedTag }),
    [items, query, selectedTag],
  );

  const pinnedOrdered = useMemo(
    () => filterAndSortPrompts(items.filter((it) => it.pinned)),
    [items],
  );

  const canReorderPinned = !query.trim() && (selectedTag === 'all' || selectedTag === 'pinned');

  const runRowAction = async (id: string, fn: () => Promise<void>): Promise<void> => {
    if (busyId === id) return;
    setBusyId(id);
    try {
      await fn();
    } catch (err) {
      showToast({
        message: t('promptsActionFailed', { reason: formatPromptError(err, t) }),
        kind: 'error',
      });
    } finally {
      setBusyId((cur) => (cur === id ? null : cur));
    }
  };

  const movePinned = (id: string, delta: -1 | 1): void => {
    const ids = pinnedOrdered.map((it) => it.id);
    const idx = ids.indexOf(id);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    [ids[idx], ids[nextIdx]] = [ids[nextIdx]!, ids[idx]!];
    void runRowAction(id, async () => {
      await reorderPinned(ids);
    });
  };

  const finishPinnedDrag = (clientY: number): void => {
    const activeId = draggingIdRef.current;
    const list = listRef.current;
    if (!activeId || !list || !canReorderPinned) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-prompt-pinned-id]'));
    const ids = rows.map((row) => row.dataset.promptPinnedId!);
    const from = ids.indexOf(activeId);
    if (from < 0) return;
    // 仅在 drop 时提交，dragover 不换序，因此这些行槽在测量期间不会被过渡位移污染。
    const slots = rows.map((row) => {
      const rect = row.getBoundingClientRect();
      return { top: rect.top, height: rect.height };
    });
    const to = resolveVerticalDragTarget(slots, from, clientY);
    if (to === from) return;
    const next = [...ids];
    next.splice(from, 1);
    next.splice(to, 0, activeId);
    void runRowAction(activeId, async () => {
      await reorderPinned(next);
    });
  };

  const handleCopy = async (item: PromptItem): Promise<void> => {
    const ok = await copyText(item.content);
    if (ok) {
      setCopiedId(item.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1500);
      showToast({ message: t('promptsCopied'), kind: 'success', duration: 1400 });
    } else {
      showToast({ message: t('promptsCopyFailed'), kind: 'error', duration: 2200 });
    }
  };

  const handleImport = async (): Promise<void> => {
    const mode = await chooseAction({
      title: t('promptsImportModeTitle'),
      message: t('promptsImportModeMessage'),
      confirmLabel: t('promptsImportMerge'),
      secondaryLabel: t('promptsImportReplace'),
      cancelLabel: t('cancel'),
    });
    if (mode === 'cancel') return;
    try {
      const res = await importFromFile(mode === 'secondary' ? 'replace' : 'merge');
      if (res.canceled) return;
      if (res.error || !res.result || !res.result.ok) {
        const reason = formatPromptError(res.error ?? res.result?.error ?? 'invalid_bundle', t);
        showToast({ message: t('promptsImportFailed', { reason }), kind: 'error' });
        return;
      }
      showToast({
        message: t('promptsImportDone', {
          added: res.result.added,
          updated: res.result.updated,
          skipped: res.result.skipped,
        }),
        kind: 'success',
      });
    } catch (err) {
      showToast({
        message: t('promptsImportFailed', { reason: formatPromptError(err, t) }),
        kind: 'error',
      });
    }
  };

  const handleExport = async (): Promise<void> => {
    try {
      const res = await exportToFile();
      if (res.canceled) return;
      if (res.error) {
        showToast({ message: t('promptsExportFailed', { reason: formatPromptError(res.error, t) }), kind: 'error' });
        return;
      }
      showToast({ message: t('promptsExportDone', { n: res.count ?? 0 }), kind: 'success' });
    } catch (err) {
      showToast({
        message: t('promptsExportFailed', { reason: formatPromptError(err, t) }),
        kind: 'error',
      });
    }
  };

  const handleReveal = async (): Promise<void> => {
    try {
      await revealFile();
    } catch (err) {
      showToast({
        message: t('promptsActionFailed', { reason: formatPromptError(err, t) }),
        kind: 'error',
      });
    }
  };

  const handleImportStarters = async (): Promise<void> => {
    if (importingStarters) return;
    setImportingStarters(true);
    try {
      const res = await importStarters(lang === 'zh' ? 'zh' : 'en');
      if (!res.ok) {
        showToast({ message: formatPromptError(res.error ?? 'invalid_bundle', t), kind: 'error' });
        return;
      }
      showToast({ message: t('promptsStartersImported', { n: res.added }), kind: 'success' });
    } catch (err) {
      showToast({
        message: t('promptsSaveFailed', { reason: formatPromptError(err, t) }),
        kind: 'error',
      });
    } finally {
      setImportingStarters(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-[12.5px] text-ink-soft">
          {t('promptsCountLabel', { n: items.length })}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleImport()}
            className={`${SETTINGS_BTN_GHOST_CLS} inline-flex items-center gap-1.5`}
          >
            <Upload size={13} />
            <span>{t('promptsImport')}</span>
          </button>
          {items.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => void handleExport()}
                className={`${SETTINGS_BTN_GHOST_CLS} inline-flex items-center gap-1.5`}
              >
                <Download size={13} />
                <span>{t('promptsExport')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditing(null);
                  setEditorOpen(true);
                }}
                className={`${SETTINGS_BTN_ACCENT_CLS} inline-flex items-center gap-1.5`}
              >
                <Plus size={13} />
                <span>{t('promptsNew')}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {items.length > 0 && (
        <div className="space-y-2.5">
          <div className="flex h-9 items-center gap-2 rounded-xl bg-bg-panel px-3 transition focus-within:ring-1 focus-within:ring-accent/40">
            <Search size={14} className="shrink-0 text-ink-faint" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('promptsSearchPlaceholder')}
              aria-label={t('promptsSearchPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-faint/75"
            />
          </div>
          {(hasPinned || allTags.length > 0) && (
            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setSelectedTag('all')}
                className={`h-6 shrink-0 whitespace-nowrap rounded-xl px-2.5 text-[11.5px] font-medium transition ${
                  selectedTag === 'all' ? 'bg-accent-soft text-accent' : 'bg-bg-panel text-ink-soft hover:bg-bg-hover hover:text-ink'
                }`}
              >
                {t('promptsFilterAll')}
              </button>
              {hasPinned && (
                <button
                  type="button"
                  onClick={() => setSelectedTag('pinned')}
                  className={`inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 text-[11.5px] font-medium transition ${
                    selectedTag === 'pinned' ? 'bg-accent-soft text-accent' : 'bg-bg-panel text-ink-soft hover:bg-bg-hover hover:text-ink'
                  }`}
                >
                  <Pin size={10} />
                  <span>{t('promptsFilterPinned')}</span>
                </button>
              )}
              {allTags.map((tag) => {
                const active = selectedTag.toLowerCase() === tag.toLowerCase();
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => setSelectedTag(tag)}
                    className={`h-6 shrink-0 whitespace-nowrap rounded-xl px-2.5 text-[11.5px] font-medium transition ${
                      active ? 'bg-accent-soft text-accent' : 'bg-bg-panel text-ink-soft hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!loaded && loading ? (
        <div className="flex h-40 flex-col items-center justify-center gap-2 rounded-2xl bg-bg-panel">
          <BrandHero size={48} />
          <span className="text-[12px] text-ink-faint">{t('promptsLoading')}</span>
        </div>
      ) : error && !loaded ? (
        <div className="flex flex-col items-center justify-center rounded-2xl bg-bg-panel px-6 py-10 text-center">
          <p className="text-[14px] font-semibold text-ink">{t('promptsListUnavailable')}</p>
          <p className="mt-1 max-w-[380px] text-[12.5px] text-ink-faint">
            {formatPromptError(error, t)}
          </p>
          <button
            type="button"
            onClick={() => void hydrate(true)}
            className={`${SETTINGS_BTN_GHOST_CLS} mt-4`}
          >
            {t('promptsRetry')}
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl bg-bg-panel px-6 py-12 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-bg-hover text-ink-faint">
            <Bookmark size={20} />
          </span>
          <p className="mt-3 text-[14px] font-semibold text-ink">{t('promptsEmptyTitle')}</p>
          <p className="mt-1 max-w-[340px] text-[12.5px] text-ink-faint">{t('promptsEmptyHint')}</p>
          <div className="mt-5 flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                setEditing(null);
                setEditorOpen(true);
              }}
              className={`${SETTINGS_BTN_ACCENT_CLS} inline-flex items-center gap-1.5`}
            >
              <Plus size={13} />
              <span>{t('promptsNewFirst')}</span>
            </button>
            <button
              type="button"
              disabled={importingStarters}
              onClick={() => void handleImportStarters()}
              className={`${SETTINGS_BTN_GHOST_CLS} inline-flex items-center gap-1.5`}
            >
              {importingStarters ? <BrandSpinner size={12} /> : <Sparkles size={13} />}
              <span>{t('promptsImportStarters')}</span>
            </button>
          </div>
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-2xl bg-bg-panel px-6 py-10 text-center text-ui text-ink-faint">
          {t('promptsNoMatches')}
        </div>
      ) : (
        <div
          ref={listRef}
          onDragOver={(e) => {
            if (!draggingIdRef.current || !canReorderPinned) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
          }}
          onDrop={(e) => {
            if (!draggingIdRef.current) return;
            e.preventDefault();
            finishPinnedDrag(e.clientY);
            draggingIdRef.current = null;
            setDraggingId(null);
          }}
          className="divide-y divide-line/50 overflow-hidden rounded-2xl bg-bg-panel"
        >
          {filteredItems.map((item) => {
            const snippet = formatPromptSnippet(item);
            const pinIdx = item.pinned ? pinnedOrdered.findIndex((x) => x.id === item.id) : -1;
            const rowBusy = busyId === item.id;
            return (
              <div
                key={item.id}
                data-prompt-pinned-id={item.pinned ? item.id : undefined}
                className={`group flex items-start gap-3 px-4 py-3 transition-[background-color] hover:bg-bg-hover/40 ${
                  draggingId === item.id ? 'opacity-45' : ''
                }`}
              >
                {canReorderPinned && item.pinned && pinnedOrdered.length > 1 && (
                  <Tip content={t('promptsDragReorder')}>
                    <span
                      draggable={!rowBusy}
                      data-testid="prompt-drag-handle"
                      aria-label={t('promptsDragReorder')}
                      onDragStart={(e) => {
                        draggingIdRef.current = item.id;
                        setDraggingId(item.id);
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', item.id);
                      }}
                      onDragEnd={() => {
                        draggingIdRef.current = null;
                        setDraggingId(null);
                      }}
                      className="mt-0.5 flex h-6 w-4 shrink-0 cursor-grab items-center justify-center text-ink-faint transition hover:text-ink active:cursor-grabbing"
                    >
                      <GripVertical size={13} />
                    </span>
                  </Tip>
                )}
                {canReorderPinned && pinnedOrdered.length > 1 && !item.pinned && (
                  <span aria-hidden="true" className="mt-0.5 h-6 w-4 shrink-0" />
                )}
                <Tip content={t(item.pinned ? 'promptsUnpin' : 'promptsPin')}>
                  <button
                    type="button"
                    disabled={rowBusy}
                    aria-label={t(item.pinned ? 'promptsUnpin' : 'promptsPin')}
                    onClick={() => void runRowAction(item.id, async () => { await togglePin(item.id); })}
                    className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg transition disabled:opacity-40 ${
                      item.pinned
                        ? 'bg-accent-soft text-accent'
                        : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    <Pin size={13} />
                  </button>
                </Tip>

                <button
                  type="button"
                  onClick={() => {
                    setEditing(item);
                    setEditorOpen(true);
                  }}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[13.5px] font-medium text-ink">
                      <HighlightText text={item.title} query={query} />
                    </span>
                    {item.tags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex h-5 shrink-0 items-center rounded-md bg-bg-hover/80 px-2 text-[10.5px] text-ink-soft"
                      >
                        <HighlightText text={tag} query={query} />
                      </span>
                    ))}
                  </div>
                  {snippet && (
                    <p className="mt-0.5 truncate text-[12px] text-ink-faint">
                      <HighlightText text={snippet} query={query} />
                    </p>
                  )}
                </button>

                <div className="flex shrink-0 items-center gap-0.5">
                  {canReorderPinned && item.pinned && pinnedOrdered.length > 1 && (
                    <>
                      <Tip content={t('promptsMoveUp')}>
                        <button
                          type="button"
                          aria-label={t('promptsMoveUp')}
                          disabled={rowBusy || pinIdx <= 0}
                          onClick={() => movePinned(item.id, -1)}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                        >
                          <ArrowUp size={13} />
                        </button>
                      </Tip>
                      <Tip content={t('promptsMoveDown')}>
                        <button
                          type="button"
                          aria-label={t('promptsMoveDown')}
                          disabled={rowBusy || pinIdx >= pinnedOrdered.length - 1}
                          onClick={() => movePinned(item.id, 1)}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                        >
                          <ArrowDown size={13} />
                        </button>
                      </Tip>
                    </>
                  )}
                  <Tip content={t(copiedId === item.id ? 'promptsCopied' : 'promptsCopy')}>
                    <button
                      type="button"
                      aria-label={t('promptsCopy')}
                      onClick={() => void handleCopy(item)}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      {copiedId === item.id ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
                    </button>
                  </Tip>
                  <Tip content={t('promptsDuplicate')}>
                    <button
                      type="button"
                      disabled={rowBusy}
                      aria-label={t('promptsDuplicate')}
                      onClick={() => void runRowAction(item.id, async () => { await duplicate(item.id); })}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                    >
                      <CopyPlus size={13} />
                    </button>
                  </Tip>
                  <Tip content={t('promptsEdit')}>
                    <button
                      type="button"
                      aria-label={t('promptsEdit')}
                      onClick={() => {
                        setEditing(item);
                        setEditorOpen(true);
                      }}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <Pencil size={13} />
                    </button>
                  </Tip>
                  <ConfirmTrashButton
                    compact
                    busy={rowBusy}
                    title={t('promptsDelete')}
                    confirmTitle={t('promptsDeleteConfirmShort')}
                    onConfirm={() => {
                      void runRowAction(item.id, async () => {
                        const ok = await remove(item.id);
                        if (ok) showToast({ message: t('promptsDeleted'), kind: 'success', duration: 1600 });
                        else showToast({ message: t('promptsErrNotFound'), kind: 'warn' });
                      });
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {filePath && (
        <div className="flex items-center justify-between gap-3 rounded-xl bg-bg-panel/60 px-3.5 py-2 text-[11.5px] text-ink-faint">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0">{t('promptsFileLocation')}</span>
            <Tip content={filePath} onlyOverflow delay={500}>
              <span className="min-w-0 truncate font-mono text-ink-soft">{filePath}</span>
            </Tip>
          </div>
          <button
            type="button"
            onClick={() => void handleReveal()}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <FolderOpen size={12} />
            <span>{t('promptsRevealFile')}</span>
          </button>
        </div>
      )}

      <PromptEditorDialog
        open={editorOpen}
        editing={editing}
        onClose={() => {
          setEditorOpen(false);
          setEditing(null);
        }}
      />
    </div>
  );
}
