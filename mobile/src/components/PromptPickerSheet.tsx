/**
 * PromptPickerSheet — 移动端自定义提示词贴底抽屉。
 *
 * 交互原则：
 * - picker 模式单击行体：立即插入到输入框光标处并关闭抽屉（最快复制粘贴体验）；
 * - manage 模式点行进详情：支持置顶排序、创建副本与 JSON 导入导出；
 * - 点行尾图标：抽屉内原地切至详情页（预览全文 / 复制 / 置顶 / 编辑 / 删除）；
 * - 点顶部「新建」：抽屉内原地切至新建/编辑表单，支持未保存改动确认与保存期间冻结；
 * - 零水平实线（契约 1）、去 Box-in-Box（契约 2）、无下拉手柄且显式 X 关闭（契约 42）、同心圆角（契约 57）、面板级 BrandHero（契约 90）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  CopyPlus,
  Download,
  Pencil,
  Pin,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';

import {
  MAX_PROMPT_CONTENT_CHARS,
  MAX_PROMPT_TAGS,
  MAX_PROMPT_TITLE_CHARS,
  collectPromptTags,
  filterAndSortPrompts,
  formatPromptSnippet,
  normalizePromptTags,
  parseTagInput,
  samePromptTags,
  validatePromptInput,
  type PromptImportMode,
  type PromptItem,
} from '@shared/prompts';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useI18nStore, useT } from '../i18n';
import { copyText } from '../services/clipboard';
import { haptics } from '../services/haptics';
import { downloadPromptExportBundle, readPromptImportFile } from '../services/promptFiles';
import { formatMobilePromptError, useMobilePromptsStore } from '../store/promptsStore';
import { BrandHero } from './BrandHero';
import { BrandSpinner } from './BrandSpinner';
import { ConfirmDialog } from './ConfirmDialog';
import { HighlightText } from './HighlightText';
import { Sheet } from './Sheet';

export interface PromptPickerSheetProps {
  open: boolean;
  onClose: () => void;
  /** picker = 点行插入；manage = 点行进详情并提供排序、副本和导入导出。 */
  mode?: 'picker' | 'manage';
  /** picker 模式返回 true 表示实际成功插入，才会记次；manage 模式无需提供。 */
  onInsert?: (item: PromptItem) => boolean;
  onToast: (message: string) => void;
}

type SheetView =
  | { kind: 'list' }
  | { kind: 'detail'; promptId: string }
  | { kind: 'edit'; editing: PromptItem | null; initialTitle?: string };

export function PromptPickerSheet({
  open,
  onClose,
  mode = 'picker',
  onInsert,
  onToast,
}: PromptPickerSheetProps): JSX.Element {
  const t = useT();
  const manageMode = mode === 'manage';
  const locale = useI18nStore((s) => s.locale);
  const items = useMobilePromptsStore((s) => s.items);
  const loaded = useMobilePromptsStore((s) => s.loaded);
  const loading = useMobilePromptsStore((s) => s.loading);
  const hostSupported = useMobilePromptsStore((s) => s.hostSupported);
  const error = useMobilePromptsStore((s) => s.error);
  const hydrate = useMobilePromptsStore((s) => s.hydrate);
  const save = useMobilePromptsStore((s) => s.save);
  const remove = useMobilePromptsStore((s) => s.remove);
  const togglePin = useMobilePromptsStore((s) => s.togglePin);
  const reorderPinned = useMobilePromptsStore((s) => s.reorderPinned);
  const duplicate = useMobilePromptsStore((s) => s.duplicate);
  const importItems = useMobilePromptsStore((s) => s.importItems);
  const exportBundle = useMobilePromptsStore((s) => s.exportBundle);
  const importStarters = useMobilePromptsStore((s) => s.importStarters);
  const recordUse = useMobilePromptsStore((s) => s.recordUse);

  const [view, setView] = useState<SheetView>({ kind: 'list' });
  const [query, setQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [importingStarters, setImportingStarters] = useState(false);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [confirmImport, setConfirmImport] = useState(false);
  const [rowBusy, setRowBusy] = useState(false);

  // 编辑表单状态
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // 二次确认框（删除 / 放弃未保存）
  const [confirmDelete, setConfirmDelete] = useState<PromptItem | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState<(() => void) | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const pendingImportRef = useRef<unknown>(null);
  const viewEpochRef = useRef(0);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearCopyTimer, [clearCopyTimer]);

  useEffect(() => {
    viewEpochRef.current += 1;
    if (!open) {
      setView({ kind: 'list' });
      setQuery('');
      setSelectedTag('all');
      setCopiedId(null);
      setSaving(false);
      setRowBusy(false);
      setImporting(false);
      setExporting(false);
      setConfirmImport(false);
      pendingImportRef.current = null;
      setConfirmDelete(null);
      setConfirmDiscard(null);
      clearCopyTimer();
      return;
    }
    void hydrate(false);
  }, [open, hydrate, clearCopyTimer]);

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

  const visibleItems = useMemo(
    () => filterAndSortPrompts(items, { query, tag: selectedTag }),
    [items, query, selectedTag],
  );

  const pinnedOrdered = useMemo(
    () => filterAndSortPrompts(items.filter((it) => it.pinned)),
    [items],
  );

  const isSearching = query.trim().length > 0;
  const showSections =
    !isSearching &&
    selectedTag === 'all' &&
    visibleItems.some((it) => it.pinned) &&
    visibleItems.some((it) => !it.pinned);

  const detailItem = useMemo(
    () => (view.kind === 'detail' ? items.find((it) => it.id === view.promptId) ?? null : null),
    [view, items],
  );

  const editBase = useMemo(() => {
    if (view.kind !== 'edit') {
      return { title: '', content: '', tags: [] as string[], pinned: false };
    }
    return {
      title: view.editing?.title ?? view.initialTitle ?? '',
      content: view.editing?.content ?? '',
      tags: view.editing?.tags ?? [],
      pinned: view.editing?.pinned ?? false,
    };
  }, [view]);

  const openEditor = (editing: PromptItem | null, initialTitle?: string): void => {
    if (!hostSupported || saving || rowBusy) return;
    haptics.impact('light');
    viewEpochRef.current += 1;
    setTitle(editing?.title ?? initialTitle ?? '');
    setContent(editing?.content ?? '');
    setTags(editing ? [...editing.tags] : []);
    setTagDraft('');
    setPinned(editing?.pinned ?? false);
    setFormError(null);
    setView({ kind: 'edit', editing, initialTitle });
  };

  const openDetail = (item: PromptItem): void => {
    haptics.impact('light');
    viewEpochRef.current += 1;
    setView({ kind: 'detail', promptId: item.id });
  };

  const effectiveTags = useMemo(() => {
    if (!tagDraft.trim()) return tags;
    return normalizePromptTags([...tags, ...parseTagInput(tagDraft)]);
  }, [tags, tagDraft]);

  const isEditDirty =
    view.kind === 'edit' &&
    (title !== editBase.title ||
      content !== editBase.content ||
      pinned !== editBase.pinned ||
      !samePromptTags(effectiveTags, editBase.tags));

  const runWithDirtyGuard = useCallback(
    (action: () => void) => {
      if (saving || rowBusy) return;
      if (isEditDirty) {
        setConfirmDiscard(() => action);
        return;
      }
      action();
    },
    [saving, rowBusy, isEditDirty],
  );

  const handleBack = useCallback(() => {
    if (saving || rowBusy) return;
    if (view.kind === 'edit') {
      const target: SheetView = view.editing ? { kind: 'detail', promptId: view.editing.id } : { kind: 'list' };
      runWithDirtyGuard(() => {
        viewEpochRef.current += 1;
        setView(target);
      });
      return;
    }
    if (view.kind === 'detail') {
      viewEpochRef.current += 1;
      setView({ kind: 'list' });
      return;
    }
    onClose();
  }, [saving, rowBusy, view, runWithDirtyGuard, onClose]);

  useBackIntercept(open && !confirmDelete && !confirmDiscard && !confirmImport && !saving && !rowBusy, handleBack, { modal: 'prompt-picker' }, false, view.kind);

  const handleInsert = (item: PromptItem): void => {
    if (manageMode || !onInsert) return;
    haptics.impact('light');
    const inserted = onInsert(item);
    if (inserted) {
      void recordUse(item.id);
    }
    onClose();
  };

  const handleCopy = async (item: PromptItem): Promise<void> => {
    const ok = await copyText(item.content);
    if (ok) {
      haptics.impact('light');
      setCopiedId(item.id);
      clearCopyTimer();
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1500);
      onToast(t('promptsCopied'));
    } else {
      onToast(t('promptsCopyFailed'));
    }
  };

  const handleImportStarters = async (): Promise<void> => {
    if (importingStarters || !hostSupported) return;
    const epoch = viewEpochRef.current;
    setImportingStarters(true);
    try {
      const res = await importStarters(locale === 'zh' ? 'zh' : 'en');
      if (epoch !== viewEpochRef.current) return;
      if (!res?.ok) {
        onToast(formatMobilePromptError(res?.error ?? 'invalid_bundle', t));
        return;
      }
      onToast(t('promptsStartersImported', { n: res.added }));
    } catch (err) {
      if (epoch !== viewEpochRef.current) return;
      onToast(t('promptsSaveFailed', { reason: formatMobilePromptError(err, t) }));
    } finally {
      if (epoch === viewEpochRef.current) setImportingStarters(false);
    }
  };

  const handleTogglePin = async (item: PromptItem): Promise<void> => {
    if (rowBusy) return;
    haptics.impact('light');
    setRowBusy(true);
    try {
      const updated = await togglePin(item.id);
      if (!updated) {
        onToast(t('promptsErrNotFound'));
      }
    } catch (err) {
      onToast(t('promptsActionFailed', { reason: formatMobilePromptError(err, t) }));
    } finally {
      setRowBusy(false);
    }
  };

  const handleMovePinned = async (item: PromptItem, delta: -1 | 1): Promise<void> => {
    if (rowBusy || !item.pinned) return;
    const ids = pinnedOrdered.map((it) => it.id);
    const index = ids.indexOf(item.id);
    const targetIndex = index + delta;
    if (index < 0 || targetIndex < 0 || targetIndex >= ids.length) return;
    [ids[index], ids[targetIndex]] = [ids[targetIndex]!, ids[index]!];
    setRowBusy(true);
    try {
      await reorderPinned(ids);
      haptics.selection();
    } catch (err) {
      onToast(t('promptsActionFailed', { reason: formatMobilePromptError(err, t) }));
    } finally {
      setRowBusy(false);
    }
  };

  const handleDuplicate = async (item: PromptItem): Promise<void> => {
    if (rowBusy) return;
    const epoch = viewEpochRef.current;
    setRowBusy(true);
    try {
      const copy = await duplicate(item.id, t('promptsDuplicateSuffix'));
      if (!copy) {
        onToast(t('promptsErrNotFound'));
        return;
      }
      haptics.impact('light');
      onToast(t('promptsDuplicateDone'));
      if (epoch === viewEpochRef.current) {
        viewEpochRef.current += 1;
        setView({ kind: 'detail', promptId: copy.id });
      }
    } catch (err) {
      onToast(t('promptsActionFailed', { reason: formatMobilePromptError(err, t) }));
    } finally {
      setRowBusy(false);
    }
  };

  const handleImportFile = async (file: File | undefined): Promise<void> => {
    if (!file || rowBusy) return;
    setRowBusy(true);
    try {
      pendingImportRef.current = await readPromptImportFile(file);
      setConfirmImport(true);
    } catch (err) {
      onToast(t('promptsImportFailed', { reason: formatMobilePromptError(err, t) }));
    } finally {
      setRowBusy(false);
    }
  };

  const handleImport = async (mode: PromptImportMode): Promise<void> => {
    if (importing || pendingImportRef.current === null) return;
    setImporting(true);
    setRowBusy(true);
    try {
      const res = await importItems(pendingImportRef.current, mode);
      if (!res?.ok) {
        onToast(t('promptsImportFailed', {
          reason: formatMobilePromptError(res?.error ?? 'invalid_bundle', t),
        }));
        return;
      }
      haptics.impact('light');
      onToast(t('promptsImportDone', {
        added: res.added,
        updated: res.updated,
        skipped: res.skipped,
      }));
    } catch (err) {
      onToast(t('promptsImportFailed', { reason: formatMobilePromptError(err, t) }));
    } finally {
      pendingImportRef.current = null;
      setConfirmImport(false);
      setImporting(false);
      setRowBusy(false);
    }
  };

  const handleExport = async (): Promise<void> => {
    if (exporting || rowBusy || items.length === 0) return;
    setExporting(true);
    setRowBusy(true);
    try {
      const bundle = await exportBundle();
      downloadPromptExportBundle(bundle);
      haptics.impact('light');
      onToast(t('promptsExportDone', { n: bundle.items.length }));
    } catch (err) {
      onToast(t('promptsExportFailed', { reason: formatMobilePromptError(err, t) }));
    } finally {
      setExporting(false);
      setRowBusy(false);
    }
  };

  const handleDeleteConfirmed = async (target: PromptItem): Promise<void> => {
    if (rowBusy) return;
    const epoch = viewEpochRef.current;
    setRowBusy(true);
    try {
      const ok = await remove(target.id);
      if (!ok) {
        onToast(t('promptsErrNotFound'));
        return;
      }
      onToast(t('promptsDeleted'));
      if (epoch === viewEpochRef.current) {
        viewEpochRef.current += 1;
        setView({ kind: 'list' });
      }
    } catch (err) {
      onToast(t('promptsActionFailed', { reason: formatMobilePromptError(err, t) }));
    } finally {
      setRowBusy(false);
    }
  };

  const commitTagDraft = (): void => {
    if (!tagDraft.trim() || saving) return;
    setTags((prev) => normalizePromptTags([...prev, ...parseTagInput(tagDraft)]));
    setTagDraft('');
  };

  const handleSave = async (): Promise<void> => {
    if (saving || view.kind !== 'edit') return;
    const checked = validatePromptInput({
      ...(view.editing?.id ? { id: view.editing.id } : {}),
      title,
      content,
      tags: effectiveTags,
      pinned,
    });
    if (!checked.ok) {
      setFormError(t(checked.error === 'empty_title' ? 'promptsValidationEmptyTitle' : 'promptsValidationEmptyContent'));
      return;
    }
    const epoch = viewEpochRef.current;
    const wasEditing = view.editing !== null;
    setSaving(true);
    setFormError(null);
    try {
      const saved = await save(checked.value);
      if (epoch !== viewEpochRef.current) return;
      haptics.impact('light');
      onToast(t('promptsSaved'));
      viewEpochRef.current += 1;
      setView(wasEditing ? { kind: 'detail', promptId: saved.id } : { kind: 'list' });
    } catch (err) {
      if (epoch !== viewEpochRef.current) return;
      setFormError(formatMobilePromptError(err, t));
    } finally {
      if (epoch === viewEpochRef.current) setSaving(false);
    }
  };

  const suggestedTags = useMemo(() => {
    const chosen = new Set(tags.map((x) => x.toLowerCase()));
    return allTags.filter((tag) => !chosen.has(tag.toLowerCase())).slice(0, 8);
  }, [allTags, tags]);

  const renderRow = (item: PromptItem): JSX.Element => {
    const snippet = formatPromptSnippet(item);
    return (
      <div
        key={item.id}
        className="flex items-stretch transition active:bg-bg-hover/70"
      >
        <button
          type="button"
          data-testid="mobile-prompt-row"
          onClick={() => {
            if (manageMode) openDetail(item);
            else handleInsert(item);
          }}
          className="flex min-w-0 flex-1 items-start gap-2.5 px-3.5 py-3 text-left"
        >
          <span className="mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center">
            {item.pinned ? (
              <Pin size={12.5} className="text-accent" />
            ) : (
              <span className="h-1.5 w-1.5 rounded-full bg-ink-faint/40" />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-[14px] font-medium leading-[20px] text-ink">
                <HighlightText text={item.title} query={query} />
              </span>
            </span>
            {snippet && (
              <span className="mt-0.5 block truncate text-[12px] leading-[17px] text-ink-faint">
                <HighlightText text={snippet} query={query} />
              </span>
            )}
            {item.tags.length > 0 && (
              <span className="mt-1.5 flex flex-wrap gap-1">
                {item.tags.slice(0, 3).map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex h-[18px] items-center rounded-md bg-bg/80 px-2 text-[10.5px] text-ink-soft"
                  >
                    <HighlightText text={tag} query={query} />
                  </span>
                ))}
              </span>
            )}
          </span>
        </button>
        <button
          type="button"
          aria-label={t('promptsDetailTitle')}
          onClick={(e) => {
            e.stopPropagation();
            openDetail(item);
          }}
          className="flex w-10 shrink-0 items-center justify-center text-ink-faint active:bg-bg-hover active:text-ink"
        >
          <ChevronRight size={15} />
        </button>
      </div>
    );
  };

  const pinnedItems = showSections ? visibleItems.filter((it) => it.pinned) : [];
  const otherItems = showSections ? visibleItems.filter((it) => !it.pinned) : [];
  const hasPrompts = hostSupported && items.length > 0;
  const showFilterBar = hasPrompts && (hasPinned || allTags.length > 0);

  return (
    <>
      <Sheet open={open} onClose={() => runWithDirtyGuard(onClose)} dock portal dismissable={false}>
        <div
          data-prompt-picker-sheet=""
          className="flex h-[74vh] max-h-[82vh] min-h-0 flex-1 flex-col px-4 pb-[max(16px,env(safe-area-inset-bottom,0px))] pt-3.5"
        >
          {view.kind === 'list' && (
            <>
              <div className="flex shrink-0 items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Bookmark size={15} className="shrink-0 text-accent" />
                  <span className="truncate text-[15px] font-semibold text-ink">{t(manageMode ? 'promptsManageTitle' : 'promptsTitle')}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {hasPrompts && (
                    <button
                      type="button"
                      onClick={() => openEditor(null, query.trim() || undefined)}
                      className="inline-flex h-8 items-center gap-1 rounded-xl bg-bg-panel px-3 text-[12.5px] font-medium text-ink active:bg-bg-hover active:scale-95"
                    >
                      <Plus size={13} />
                      <span>{t('promptsNew')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={rowBusy || saving}
                    aria-label={t('close')}
                    onClick={() => {
                      haptics.impact('light');
                      runWithDirtyGuard(onClose);
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink disabled:opacity-40"
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>

              {manageMode && hostSupported && (
                <>
                  <div className="mt-3 grid shrink-0 grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={rowBusy || exporting}
                      onClick={() => importInputRef.current?.click()}
                      className="flex h-9 items-center justify-center gap-1.5 rounded-xl bg-bg-panel text-[12.5px] font-medium text-ink-soft active:bg-bg-hover disabled:opacity-50"
                    >
                      {importing ? <BrandSpinner size={12} /> : <Upload size={13} />}
                      <span>{t('promptsImport')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={rowBusy || exporting || items.length === 0}
                      onClick={() => void handleExport()}
                      className="flex h-9 items-center justify-center gap-1.5 rounded-xl bg-bg-panel text-[12.5px] font-medium text-ink-soft active:bg-bg-hover disabled:opacity-50"
                    >
                      {exporting ? <BrandSpinner size={12} /> : <Download size={13} />}
                      <span>{t('promptsExport')}</span>
                    </button>
                  </div>
                  <input
                    ref={importInputRef}
                    type="file"
                    accept="application/json,text/*"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      void handleImportFile(file);
                    }}
                  />
                </>
              )}

              {hasPrompts && (
                <div className="mt-3 flex shrink-0 items-center gap-2 rounded-[14px] bg-bg-panel/75 px-3 py-2">
                  <Search size={14} className="shrink-0 text-ink-faint" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('promptsSearchPlaceholder')}
                    aria-label={t('promptsSearchPlaceholder')}
                    className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-faint/70"
                  />
                </div>
              )}

              {showFilterBar && (
                <div className="no-scrollbar mt-2.5 flex shrink-0 items-center gap-1.5 overflow-x-auto pb-0.5">
                  <button
                    type="button"
                    onClick={() => setSelectedTag('all')}
                    className={`h-7 shrink-0 whitespace-nowrap rounded-xl px-3 text-[12px] font-medium transition ${
                      selectedTag === 'all' ? 'bg-accent-soft text-accent' : 'bg-bg-panel/75 text-ink-soft active:bg-bg-hover'
                    }`}
                  >
                    {t('promptsFilterAll')}
                  </button>
                  {hasPinned && (
                    <button
                      type="button"
                      onClick={() => setSelectedTag('pinned')}
                      className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 text-[12px] font-medium transition ${
                        selectedTag === 'pinned' ? 'bg-accent-soft text-accent' : 'bg-bg-panel/75 text-ink-soft active:bg-bg-hover'
                      }`}
                    >
                      <Pin size={11} />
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
                        className={`h-7 shrink-0 whitespace-nowrap rounded-xl px-3 text-[12px] font-medium transition ${
                          active ? 'bg-accent-soft text-accent' : 'bg-bg-panel/75 text-ink-soft active:bg-bg-hover'
                        }`}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="no-scrollbar mt-3 min-h-0 flex-1 overflow-y-auto overscroll-contain">
                {!hostSupported ? (
                  <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
                    <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-bg-panel text-ink-faint">
                      <Bookmark size={20} />
                    </span>
                    <p className="mt-3 max-w-[280px] text-[13px] leading-relaxed text-ink-soft">
                      {t('promptsHostUpgradeHint')}
                    </p>
                  </div>
                ) : !loaded && loading ? (
                  <div className="flex h-44 flex-col items-center justify-center gap-2">
                    <BrandHero size={56} />
                    <span className="text-[12.5px] text-ink-faint">{t('promptsLoading')}</span>
                  </div>
                ) : error && !loaded ? (
                  <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
                    <p className="text-[13.5px] font-medium text-ink">{t('promptsListUnavailable')}</p>
                    <p className="mt-1 max-w-[260px] text-[12px] text-ink-faint">
                      {formatMobilePromptError(error, t)}
                    </p>
                    <button
                      type="button"
                      onClick={() => void hydrate(true)}
                      className="mt-3 rounded-xl bg-bg-panel px-4 py-1.5 text-[12.5px] font-medium text-ink active:bg-bg-hover"
                    >
                      {t('promptsRetry')}
                    </button>
                  </div>
                ) : items.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
                    <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-bg-panel text-ink-faint">
                      <Bookmark size={20} />
                    </span>
                    <p className="mt-3 text-[14px] font-medium text-ink">{t('promptsEmptyTitle')}</p>
                    <p className="mt-1 max-w-[260px] text-[12.5px] leading-relaxed text-ink-faint">
                      {t('promptsEmptyHint')}
                    </p>
                    <div className="mt-4 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openEditor(null)}
                        className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-accent px-4 text-[13px] font-medium text-white active:opacity-90"
                      >
                        <Plus size={14} />
                        <span>{t('promptsNewFirst')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={importingStarters}
                        onClick={() => void handleImportStarters()}
                        className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-bg-panel px-3.5 text-[13px] font-medium text-ink-soft active:bg-bg-hover disabled:opacity-60"
                      >
                        {importingStarters ? <BrandSpinner size={12} /> : <Sparkles size={13} />}
                        <span>{t('promptsImportStarters')}</span>
                      </button>
                    </div>
                  </div>
                ) : visibleItems.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
                    <p className="text-[13px] text-ink-faint">{t('promptsNoMatches')}</p>
                    {isSearching && (
                      <button
                        type="button"
                        onClick={() => openEditor(null, query.trim())}
                        className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-xl bg-bg-panel px-3.5 text-[12.5px] font-medium text-ink active:bg-bg-hover"
                      >
                        <Plus size={13} />
                        <span className="max-w-[220px] truncate">
                          {t('promptsCreateWithQuery', { query: query.trim() })}
                        </span>
                      </button>
                    )}
                  </div>
                ) : showSections ? (
                  <div className="space-y-3 pb-2">
                    <div>
                      <div className="mb-1.5 px-1 text-[11.5px] font-medium text-ink-faint">
                        {t('promptsPinnedSection')}
                      </div>
                      <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75">
                        {pinnedItems.map(renderRow)}
                      </div>
                    </div>
                    <div>
                      <div className="mb-1.5 px-1 text-[11.5px] font-medium text-ink-faint">
                        {t('promptsRecentSection')}
                      </div>
                      <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75">
                        {otherItems.map(renderRow)}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75">
                    {visibleItems.map(renderRow)}
                  </div>
                )}
              </div>
            </>
          )}

          {view.kind === 'detail' && (
            <>
              <div className="flex shrink-0 items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={rowBusy}
                  onClick={handleBack}
                  className="flex min-w-0 items-center gap-1 rounded-xl py-1 pr-2 text-[14px] font-semibold text-ink active:bg-bg-hover disabled:opacity-40"
                >
                  <ChevronLeft size={17} className="shrink-0 text-ink-soft" />
                  <span className="truncate">{detailItem?.title ?? t('promptsDetailTitle')}</span>
                </button>
                <button
                  type="button"
                  disabled={rowBusy}
                  aria-label={t('close')}
                  onClick={onClose}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink disabled:opacity-40"
                >
                  <X size={15} />
                </button>
              </div>

              {detailItem ? (
                <>
                  <div className="no-scrollbar mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain pb-2">
                    {detailItem.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {detailItem.tags.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex h-6 items-center rounded-md bg-accent-soft px-2.5 text-[11.5px] font-medium text-accent"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                    {detailItem.description && (
                      <p className="text-[12.5px] leading-relaxed text-ink-faint">{detailItem.description}</p>
                    )}
                    <div className="rounded-2xl bg-bg-panel/75 px-4 py-3.5">
                      <p className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-ink">
                        {detailItem.content}
                      </p>
                    </div>
                  </div>

                  <div className="mt-3 shrink-0 space-y-2">
                    {!manageMode && (
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => handleInsert(detailItem)}
                        className="flex h-10 w-full items-center justify-center rounded-xl bg-accent text-[14px] font-medium text-white active:opacity-90 disabled:opacity-60"
                      >
                        {t('promptsInsertToInput')}
                      </button>
                    )}
                    {manageMode && (
                      <div className={`grid gap-2 ${detailItem.pinned && pinnedOrdered.length > 1 ? 'grid-cols-3' : 'grid-cols-1'}`}>
                        <button
                          type="button"
                          disabled={rowBusy}
                          onClick={() => void handleDuplicate(detailItem)}
                          className="flex h-9 items-center justify-center gap-1 rounded-xl bg-bg-panel text-[12px] font-medium text-ink-soft active:bg-bg-hover disabled:opacity-50"
                        >
                          <CopyPlus size={13} />
                          <span>{t('promptsDuplicate')}</span>
                        </button>
                        {detailItem.pinned && pinnedOrdered.length > 1 && (
                          <>
                            <button
                              type="button"
                              disabled={rowBusy || pinnedOrdered.findIndex((it) => it.id === detailItem.id) <= 0}
                              onClick={() => void handleMovePinned(detailItem, -1)}
                              className="flex h-9 items-center justify-center gap-1 rounded-xl bg-bg-panel text-[12px] font-medium text-ink-soft active:bg-bg-hover disabled:opacity-40"
                            >
                              <ArrowUp size={13} />
                              <span>{t('promptsMoveUp')}</span>
                            </button>
                            <button
                              type="button"
                              disabled={rowBusy || pinnedOrdered.findIndex((it) => it.id === detailItem.id) >= pinnedOrdered.length - 1}
                              onClick={() => void handleMovePinned(detailItem, 1)}
                              className="flex h-9 items-center justify-center gap-1 rounded-xl bg-bg-panel text-[12px] font-medium text-ink-soft active:bg-bg-hover disabled:opacity-40"
                            >
                              <ArrowDown size={13} />
                              <span>{t('promptsMoveDown')}</span>
                            </button>
                          </>
                        )}
                      </div>
                    )}
                    <div className="grid grid-cols-4 gap-2">
                      <button
                        type="button"
                        onClick={() => void handleCopy(detailItem)}
                        className="flex h-9 items-center justify-center gap-1 rounded-xl bg-bg-panel text-[12px] font-medium text-ink-soft active:bg-bg-hover"
                      >
                        {copiedId === detailItem.id ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
                        <span>{t(copiedId === detailItem.id ? 'promptsCopied' : 'promptsCopy')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => void handleTogglePin(detailItem)}
                        className={`flex h-9 items-center justify-center gap-1 rounded-xl text-[12px] font-medium active:bg-bg-hover disabled:opacity-50 ${
                          detailItem.pinned ? 'bg-accent-soft text-accent' : 'bg-bg-panel text-ink-soft'
                        }`}
                      >
                        <Pin size={13} />
                        <span>{t(detailItem.pinned ? 'promptsUnpin' : 'promptsPin')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => openEditor(detailItem)}
                        className="flex h-9 items-center justify-center gap-1 rounded-xl bg-bg-panel text-[12px] font-medium text-ink-soft active:bg-bg-hover disabled:opacity-50"
                      >
                        <Pencil size={13} />
                        <span>{t('promptsEdit')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => setConfirmDelete(detailItem)}
                        className="flex h-9 items-center justify-center gap-1 rounded-xl bg-err/10 text-[12px] font-medium text-err active:bg-err/15 disabled:opacity-50"
                      >
                        <Trash2 size={13} />
                        <span>{t('promptsDelete')}</span>
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <div className="flex flex-1 items-center justify-center text-[13px] text-ink-faint">
                  {t('promptsNoMatches')}
                </div>
              )}
            </>
          )}

          {view.kind === 'edit' && (
            <>
              <div className="flex shrink-0 items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleBack}
                  className="flex min-w-0 items-center gap-1 rounded-xl py-1 pr-2 text-[14px] font-semibold text-ink active:bg-bg-hover disabled:opacity-40"
                >
                  <ChevronLeft size={17} className="shrink-0 text-ink-soft" />
                  <span className="truncate">
                    {t(view.editing ? 'promptsEditorEditTitle' : 'promptsEditorCreateTitle')}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={saving}
                  aria-label={t('close')}
                  onClick={() => runWithDirtyGuard(onClose)}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink disabled:opacity-40"
                >
                  <X size={15} />
                </button>
              </div>

              <div className="no-scrollbar mt-3 min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2">
                <fieldset disabled={saving} className="space-y-3.5">
                  <div className="space-y-1.5">
                    <label className="block px-0.5 text-[12px] font-medium text-ink-soft">{t('promptsFieldTitle')}</label>
                    <input
                      type="text"
                      value={title}
                      maxLength={MAX_PROMPT_TITLE_CHARS}
                      onChange={(e) => {
                        setTitle(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      placeholder={t('promptsFieldTitlePlaceholder')}
                      className="w-full rounded-[14px] bg-bg-panel/75 px-3.5 py-2.5 text-[14px] text-ink outline-none placeholder:text-ink-faint/70 disabled:opacity-65"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between px-0.5">
                      <label className="text-[12px] font-medium text-ink-soft">{t('promptsFieldContent')}</label>
                      <span className="text-[11px] tabular-nums text-ink-faint">
                        {t('promptsCharCount', { n: content.length })}
                      </span>
                    </div>
                    <textarea
                      value={content}
                      maxLength={MAX_PROMPT_CONTENT_CHARS}
                      rows={6}
                      onChange={(e) => {
                        setContent(e.target.value);
                        if (formError) setFormError(null);
                      }}
                      placeholder={t('promptsFieldContentPlaceholder')}
                      className="w-full resize-none rounded-[14px] bg-bg-panel/75 px-3.5 py-2.5 text-[13.5px] leading-relaxed text-ink outline-none placeholder:text-ink-faint/70 disabled:opacity-65"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="block px-0.5 text-[12px] font-medium text-ink-soft">{t('promptsFieldTags')}</label>
                    <div className="flex flex-wrap items-center gap-1.5 rounded-[14px] bg-bg-panel/75 px-2.5 py-2">
                      {tags.map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex h-6 items-center gap-1 rounded-md bg-accent-soft px-2 text-[11.5px] font-medium text-accent"
                        >
                          <span>{tag}</span>
                          <button
                            type="button"
                            aria-label={t('close')}
                            onClick={() => setTags((prev) => prev.filter((x) => x !== tag))}
                            className="flex h-3.5 w-3.5 items-center justify-center rounded-full opacity-75"
                          >
                            <X size={10} />
                          </button>
                        </span>
                      ))}
                      {tags.length < MAX_PROMPT_TAGS && (
                        <input
                          type="text"
                          value={tagDraft}
                          onChange={(e) => setTagDraft(e.target.value)}
                          onBlur={commitTagDraft}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === 'Enter' || e.key === ',') {
                              e.preventDefault();
                              commitTagDraft();
                            }
                          }}
                          placeholder={tags.length === 0 ? t('promptsFieldTagsPlaceholder') : ''}
                          className="min-w-[100px] flex-1 bg-transparent px-1 py-0.5 text-[13px] text-ink outline-none placeholder:text-ink-faint/70"
                        />
                      )}
                    </div>
                    {suggestedTags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {suggestedTags.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            onClick={() => setTags((prev) => normalizePromptTags([...prev, tag]))}
                            className="inline-flex h-6 items-center gap-0.5 rounded-md bg-bg-panel px-2.5 text-[11px] text-ink-soft active:bg-bg-hover"
                          >
                            <Plus size={10} />
                            <span>{tag}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={pinned}
                    onClick={() => setPinned((v) => !v)}
                    className="flex w-full items-center justify-between gap-3 rounded-2xl bg-bg-panel/75 px-3.5 py-3 text-left disabled:opacity-65"
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Pin size={14} className={pinned ? 'text-accent' : 'text-ink-faint'} />
                      <span className="min-w-0">
                        <span className="block text-[13.5px] font-medium text-ink">{t('promptsFieldPinned')}</span>
                        <span className="block text-[11.5px] text-ink-faint">{t('promptsFieldPinnedHint')}</span>
                      </span>
                    </span>
                    <span
                      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                        pinned ? 'bg-accent' : 'bg-line'
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                          pinned ? 'left-[18px]' : 'left-0.5'
                        }`}
                      />
                    </span>
                  </button>
                </fieldset>

                {formError && (
                  <div className="mt-3 rounded-xl bg-err/10 px-3.5 py-2 text-[12px] text-err">{formError}</div>
                )}
              </div>

              <div className="mt-3 shrink-0">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-accent text-[14px] font-medium text-white active:opacity-90 disabled:opacity-60"
                >
                  {saving ? <BrandSpinner size={14} color="#fff" /> : null}
                  <span>{t('promptsSave')}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </Sheet>

      <ConfirmDialog
        open={confirmDelete !== null}
        title={t('promptsDelete')}
        message={confirmDelete ? t('promptsDeleteConfirm', { title: confirmDelete.title }) : ''}
        confirmLabel={t('promptsDelete')}
        danger
        busy={rowBusy}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => {
          const target = confirmDelete;
          setConfirmDelete(null);
          if (!target) return;
          void handleDeleteConfirmed(target);
        }}
      />

      <ConfirmDialog
        open={confirmImport}
        title={t('promptsImportModeTitle')}
        message={t('promptsImportModeMessage')}
        confirmLabel={t('promptsImportMerge')}
        secondaryLabel={t('promptsImportReplace')}
        cancelLabel={t('cancel')}
        busy={importing}
        onClose={() => {
          pendingImportRef.current = null;
          setConfirmImport(false);
        }}
        onConfirm={() => void handleImport('merge')}
        onSecondary={() => void handleImport('replace')}
      />

      <ConfirmDialog
        open={confirmDiscard !== null}
        title={t('promptsDiscardTitle')}
        message={t('promptsDiscardMessage')}
        confirmLabel={t('promptsDiscardConfirm')}
        cancelLabel={t('promptsDiscardCancel')}
        danger
        onClose={() => setConfirmDiscard(null)}
        onConfirm={() => {
          const fn = confirmDiscard;
          setConfirmDiscard(null);
          fn?.();
        }}
      />
    </>
  );
}
