/**
 * PromptPickerPopover — 桌面端输入框自定义提示词触发钮与检索预览浮层。
 *
 * 定位与美学：
 * - 瞬态选择器（对齐 SessionLinkTriggerButton，打开态轻底衬，选中插入后恢复常态）；
 * - PopoverSurface 锚定逃逸（避免被 AnimatedBarItem 裁剪）；
 * - 宽屏双栏（左列表 + 右实时预览），窄视口自适应退化为单栏列表；
 * - 严守 D1–D4 / A2 / A4 / A7：无嵌套硬边框、选中项纯底衬无 ring/金条、列表行零底线、同心圆角、面板级 BrandHero。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Bookmark,
  Check,
  Copy,
  CornerDownLeft,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings2,
  Sparkles,
} from 'lucide-react';

import {
  collectPromptTags,
  filterAndSortPrompts,
  formatPromptSnippet,
  type PromptItem,
} from '@shared/prompts';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { useLang, useT } from '../../i18n';
import { copyText } from '../../lib/clipboard';
import { formatPromptError, usePromptsStore } from '../../store/promptsStore';
import { showToast } from '../../store/toastStore';
import { BrandHero, BrandSpinner } from '../brand';
import { HighlightText } from '../HighlightText';
import PopoverSurface from '../PopoverSurface';
import { Tip } from '../Tip';

export interface PromptTriggerButtonProps {
  buttonRef: RefObject<HTMLButtonElement>;
  open: boolean;
  disabled?: boolean;
  onClick: () => void;
}

/** 底栏内联提示词触发图标按钮（瞬态选择器：打开态轻底衬，常态幽灵态）。 */
export function PromptTriggerButton({
  buttonRef,
  open,
  disabled = false,
  onClick,
}: PromptTriggerButtonProps): JSX.Element {
  const t = useT();
  return (
    <Tip content={t('promptsTitle')}>
      <button
        ref={buttonRef}
        type="button"
        data-testid="prompt-picker-trigger"
        disabled={disabled}
        aria-label={t('promptsTitle')}
        aria-expanded={open}
        onClick={onClick}
        className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-ui transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 ${
          open ? 'bg-bg-hover text-ink' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
      >
        <Bookmark size={13} className="shrink-0" />
      </button>
    </Tip>
  );
}

export interface PromptPickerPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: RefObject<HTMLButtonElement>;
  /** 返回 true 表示实际成功插入，才会弹出「已插入」并记次。 */
  onInsert: (item: PromptItem) => boolean;
  onCreateNew: (initialTitle?: string) => void;
  onEdit: (item: PromptItem) => void;
  onManage: () => void;
  /** 模态表单可关闭全局设置跳转，改为仅在当前浮层内新建/编辑提示词。 */
  showManage?: boolean;
  /** 键盘 Esc 取消时归还输入框焦点；鼠标点外部关闭不调用。 */
  onCancel?: () => void;
}

export function PromptPickerPopover({
  open,
  onOpenChange,
  anchorRef,
  onInsert,
  onCreateNew,
  onEdit,
  onManage,
  showManage = true,
  onCancel,
}: PromptPickerPopoverProps): JSX.Element {
  const t = useT();
  const lang = useLang();
  const { menuOpen, leaving } = useMenuAnimation(open);
  const items = usePromptsStore((s) => s.items);
  const loaded = usePromptsStore((s) => s.loaded);
  const loading = usePromptsStore((s) => s.loading);
  const error = usePromptsStore((s) => s.error);
  const hydrate = usePromptsStore((s) => s.hydrate);
  const importStarters = usePromptsStore((s) => s.importStarters);
  const recordUse = usePromptsStore((s) => s.recordUse);

  const [query, setQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState<string>('all');
  const [activeIndex, setActiveIndex] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [importingStarters, setImportingStarters] = useState(false);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dismiss = useCallback(() => onOpenChange(false), [onOpenChange]);
  const cancel = useCallback(() => {
    onCancel?.();
    dismiss();
  }, [onCancel, dismiss]);
  useEscClose(open, cancel);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setSelectedTag('all');
      setActiveIndex(0);
      setCopiedId(null);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      return;
    }
    void hydrate(false);
  }, [open, hydrate]);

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

  const visibleItems = useMemo(
    () => filterAndSortPrompts(items, { query, tag: selectedTag }),
    [items, query, selectedTag],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, selectedTag]);

  const activeClamped = visibleItems.length > 0 ? Math.min(activeIndex, visibleItems.length - 1) : 0;
  const activeItem = visibleItems[activeClamped] ?? null;
  const isSearching = query.trim().length > 0;
  const showSections =
    !isSearching &&
    selectedTag === 'all' &&
    visibleItems.some((it) => it.pinned) &&
    visibleItems.some((it) => !it.pinned);

  useEffect(() => {
    if (!open) return;
    const node = itemRefs.current[activeClamped];
    node?.scrollIntoView?.({ block: 'nearest' });
  }, [activeClamped, open]);

  const handleInsert = useCallback(
    (item: PromptItem) => {
      const inserted = onInsert(item);
      if (inserted) {
        void recordUse(item.id);
      }
      dismiss();
    },
    [onInsert, recordUse, dismiss],
  );

  const handleCopy = async (item: PromptItem): Promise<void> => {
    const ok = await copyText(item.content);
    if (ok) {
      setCopiedId(item.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1600);
      showToast({ message: t('promptsCopied'), kind: 'success', duration: 1400 });
    } else {
      showToast({ message: t('promptsCopyFailed'), kind: 'error', duration: 2200 });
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
      showToast({ message: t('promptsStartersImported', { n: res.added }), kind: 'success', duration: 2000 });
    } catch (err) {
      showToast({
        message: t('promptsSaveFailed', { reason: formatPromptError(err, t) }),
        kind: 'error',
      });
    } finally {
      setImportingStarters(false);
    }
  };

  const renderRow = (item: PromptItem, idx: number): JSX.Element => {
    const isActive = idx === activeClamped;
    const snippet = formatPromptSnippet(item);
    return (
      <button
        key={item.id}
        ref={(el) => {
          itemRefs.current[idx] = el;
        }}
        type="button"
        role="option"
        aria-selected={isActive}
        data-testid="prompt-picker-row"
        onMouseEnter={() => setActiveIndex(idx)}
        onClick={() => handleInsert(item)}
        className={`flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
          isActive ? 'bg-bg-hover text-ink' : 'text-ink-soft hover:bg-bg-hover/60 hover:text-ink'
        }`}
      >
        <span className="mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center">
          {item.pinned ? <Pin size={12} className="text-accent" /> : <span className="h-1 w-1 rounded-full bg-ink-faint/45" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-[18px] text-ink">
              <HighlightText text={item.title} query={query} />
            </span>
          </span>
          {snippet && (
            <span className="mt-0.5 block truncate text-[11.5px] leading-[16px] text-ink-faint">
              <HighlightText text={snippet} query={query} />
            </span>
          )}
        </span>
      </button>
    );
  };

  const pinnedItems = showSections ? visibleItems.filter((it) => it.pinned) : [];
  const otherItems = showSections ? visibleItems.filter((it) => !it.pinned) : [];
  const hasPrompts = items.length > 0;
  const showFilterBar = hasPrompts && (hasPinned || allTags.length > 0);

  // 仅在真正打开态聚焦搜索框，避免使用 autoFocus —— useMenuAnimation 关闭时先卸后挂，
  // 原生 autoFocus 会在离场重挂帧把刚还给输入框的焦点抢走，离场结束掉到 document.body。
  useEffect(() => {
    if (open && hasPrompts) {
      searchInputRef.current?.focus();
    }
  }, [open, hasPrompts]);

  return (
    <PopoverSurface
      open={menuOpen}
      leaving={leaving}
      anchorRef={anchorRef}
      align="top-start"
      gap={6}
      z="z-40"
      backdropZ="z-30"
      fitViewport
      onDismiss={dismiss}
      source="composer.prompts"
    >
      <div
        data-testid="prompt-picker-popover"
        className="flex w-[580px] max-w-[calc(100vw-24px)] h-[min(420px,calc(100vh-120px))] flex-col overflow-hidden rounded-[18px] border border-line/70 bg-bg-input shadow-xl"
      >
        {/* 顶栏：有条目时才展示搜索框 + 新建入口，避免空态出现双「新建」与无意义搜索框 */}
        {hasPrompts && (
          <div className="shrink-0 px-3 pt-3 pb-2.5">
            <div className="flex items-center gap-2">
              <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-xl bg-bg-hover/65 px-3 transition focus-within:bg-bg-hover">
                <Search size={13} className="shrink-0 text-ink-faint" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault();
                      if (visibleItems.length > 0) {
                        setActiveIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : visibleItems.length - 1)) % visibleItems.length);
                      }
                    } else if (e.key === 'Enter' && activeItem) {
                      e.preventDefault();
                      handleInsert(activeItem);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      cancel();
                    }
                  }}
                  placeholder={t('promptsSearchPlaceholder')}
                  aria-label={t('promptsSearchPlaceholder')}
                  className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-faint/75"
                />
              </div>
              <button
                type="button"
                onClick={() => {
                  const seed = query.trim();
                  onCreateNew(seed || undefined);
                }}
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl bg-bg-hover/70 px-2.5 text-[12px] font-medium text-ink transition hover:bg-accent-soft hover:text-accent active:scale-[0.98]"
              >
                <Plus size={13} className="shrink-0" />
                <span>{t('promptsNew')}</span>
              </button>
            </div>

            {showFilterBar && (
              <div className="no-scrollbar mt-2 flex items-center gap-1 overflow-x-auto pb-0.5">
                <button
                  type="button"
                  onClick={() => setSelectedTag('all')}
                  className={`h-6 shrink-0 whitespace-nowrap rounded-xl px-2.5 text-[11.5px] font-medium transition ${
                    selectedTag === 'all'
                      ? 'bg-accent-soft text-accent'
                      : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                  }`}
                >
                  {t('promptsFilterAll')}
                </button>
                {hasPinned && (
                  <button
                    type="button"
                    onClick={() => setSelectedTag('pinned')}
                    className={`inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 text-[11.5px] font-medium transition ${
                      selectedTag === 'pinned'
                        ? 'bg-accent-soft text-accent'
                        : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    <Pin size={10} className="shrink-0" />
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
                        active
                          ? 'bg-accent-soft text-accent'
                          : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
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

        {/* 主体：左列表 + 右预览（窄视口自动收成单栏） */}
        <div className={`flex min-h-0 flex-1 ${hasPrompts ? 'border-t border-line/50' : ''}`}>
          {!loaded && loading ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2">
              <BrandHero size={48} />
              <span className="text-[12px] text-ink-faint">{t('promptsLoading')}</span>
            </div>
          ) : error && !loaded ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
              <p className="text-[13.5px] font-medium text-ink">{t('promptsListUnavailable')}</p>
              <p className="mt-1 max-w-[320px] text-[12px] text-ink-faint">
                {formatPromptError(error, t)}
              </p>
              <button
                type="button"
                onClick={() => void hydrate(true)}
                className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-xl bg-bg-hover px-4 text-[12.5px] font-medium text-ink transition hover:bg-accent-soft hover:text-accent"
              >
                {t('promptsRetry')}
              </button>
            </div>
          ) : items.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
              <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-bg-hover/70 text-ink-faint">
                <Bookmark size={18} />
              </span>
              <p className="mt-3 text-[13.5px] font-medium text-ink">{t('promptsEmptyTitle')}</p>
              <p className="mt-1 max-w-[300px] text-[12px] leading-relaxed text-ink-faint">
                {t('promptsEmptyHint')}
              </p>
              <div className="mt-4 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onCreateNew();
                  }}
                  className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-accent px-3.5 text-[12.5px] font-medium text-white transition hover:opacity-90 active:scale-[0.98]"
                >
                  <Plus size={13} />
                  <span>{t('promptsNewFirst')}</span>
                </button>
                <button
                  type="button"
                  disabled={importingStarters}
                  onClick={() => void handleImportStarters()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-bg-hover/75 px-3 text-[12.5px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-60"
                >
                  {importingStarters ? <BrandSpinner size={12} /> : <Sparkles size={13} />}
                  <span>{t('promptsImportStarters')}</span>
                </button>
              </div>
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
              <p className="text-[13px] text-ink-faint">{t('promptsNoMatches')}</p>
              {isSearching && (
                <button
                  type="button"
                  onClick={() => {
                    const seed = query.trim();
                    onCreateNew(seed);
                  }}
                  className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-xl bg-bg-hover px-3.5 text-[12px] font-medium text-ink transition hover:bg-accent-soft hover:text-accent"
                >
                  <Plus size={13} />
                  <span className="max-w-[260px] truncate">{t('promptsCreateWithQuery', { query: query.trim() })}</span>
                </button>
              )}
            </div>
          ) : (
            <>
              <div
                role="listbox"
                aria-label={t('promptsTitle')}
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5 scroll-quiet sm:w-[248px] sm:flex-none"
              >
                {showSections ? (
                  <>
                    <div className="px-2.5 pt-1 pb-1 text-[10.5px] font-medium text-ink-faint">
                      {t('promptsPinnedSection')}
                    </div>
                    <div className="space-y-0.5">
                      {pinnedItems.map((it, idx) => renderRow(it, idx))}
                    </div>
                    <div className="px-2.5 pt-2.5 pb-1 text-[10.5px] font-medium text-ink-faint">
                      {t('promptsRecentSection')}
                    </div>
                    <div className="space-y-0.5">
                      {otherItems.map((it, idx) => renderRow(it, pinnedItems.length + idx))}
                    </div>
                  </>
                ) : (
                  <div className="space-y-0.5">
                    {visibleItems.map((it, idx) => renderRow(it, idx))}
                  </div>
                )}
              </div>

              {/* 右侧实时预览栏（仅宽屏展示） */}
              {activeItem && (
                <div className="hidden min-h-0 min-w-0 flex-1 flex-col border-l border-line/50 bg-bg-panel/45 sm:flex">
                  <div className="shrink-0 px-4 pt-3.5 pb-2">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="min-w-0 flex-1 break-words text-[13.5px] font-semibold leading-snug text-ink">
                        {activeItem.title}
                      </h3>
                      {activeItem.pinned && (
                        <Pin size={12} className="mt-0.5 shrink-0 text-accent" />
                      )}
                    </div>
                    {activeItem.tags.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {activeItem.tags.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex h-5 items-center rounded-md bg-accent-soft px-2 text-[10.5px] font-medium text-accent"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-3 scroll-quiet">
                    <p className="whitespace-pre-wrap break-words text-[12.5px] leading-[1.65] text-ink-soft">
                      {activeItem.content}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 py-2.5">
                    <div className="flex items-center gap-1">
                      <Tip content={t('promptsEdit')}>
                        <button
                          type="button"
                          aria-label={t('promptsEdit')}
                          onClick={() => {
                            onEdit(activeItem);
                          }}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                        >
                          <Pencil size={13} />
                        </button>
                      </Tip>
                      <Tip content={t(copiedId === activeItem.id ? 'promptsCopied' : 'promptsCopy')}>
                        <button
                          type="button"
                          aria-label={t('promptsCopy')}
                          onClick={() => void handleCopy(activeItem)}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                        >
                          {copiedId === activeItem.id ? (
                            <Check size={13} className="text-ok" />
                          ) : (
                            <Copy size={13} />
                          )}
                        </button>
                      </Tip>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleInsert(activeItem)}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent px-3 text-[12px] font-medium text-white transition hover:opacity-90 active:scale-[0.98]"
                    >
                      <span>{t('promptsInsert')}</span>
                      <CornerDownLeft size={12} />
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* 底栏：按键说明 + 打开设置管理 */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line/50 px-3.5 py-1.5 text-[11px] text-ink-faint">
          <span className="min-w-0 truncate">{t('promptsPickerHint')}</span>
          {showManage && (
            <button
              type="button"
              onClick={() => {
                dismiss();
                onManage();
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-[11.5px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <Settings2 size={12} className="shrink-0" />
              <span>{t('promptsManage')}</span>
            </button>
          )}
        </div>
      </div>
    </PopoverSurface>
  );
}
