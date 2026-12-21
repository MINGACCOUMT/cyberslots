/**
 * PromptEditorDialog — 桌面端新建 / 编辑自定义提示词模态弹窗。
 *
 * 规范遵循：
 * - 编辑类弹窗 `closeOnBackdrop={false}`（防误触丢稿）；
 * - 静态头底栏使用 `DialogHeader` / `DialogFooter`，不挂 `border-b`/`border-t`（D3）；
 * - 内部输入与标签胶囊使用柔和无硬边框底衬（D2）；
 * - 保存期间冻结输入并阻断关闭，防后输入内容被静默丢弃或迟到回包误导航。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, Pin, Plus, X } from 'lucide-react';

import {
  MAX_PROMPT_CONTENT_CHARS,
  MAX_PROMPT_DESC_CHARS,
  MAX_PROMPT_TAGS,
  MAX_PROMPT_TITLE_CHARS,
  collectPromptTags,
  normalizePromptTags,
  parseTagInput,
  samePromptTags,
  validatePromptInput,
  type PromptItem,
} from '@shared/prompts';
import { useT } from '../../i18n';
import { confirmAction } from '../../store/confirmStore';
import { formatPromptError, usePromptsStore } from '../../store/promptsStore';
import { showToast } from '../../store/toastStore';
import DialogFrame, { DialogFooter, DialogHeader } from '../DialogFrame';
import { BrandSpinner } from '../brand';
import { Tip } from '../Tip';

export interface PromptEditorDialogProps {
  open: boolean;
  /** 编辑目标；缺省为新建模式。 */
  editing?: PromptItem | null;
  /** 新建时预填标题（例如搜索无结果时点「以『xxx』新建」）。 */
  initialTitle?: string;
  onClose: () => void;
  onSaved?: (item: PromptItem) => void;
}

export function PromptEditorDialog({
  open,
  editing = null,
  initialTitle = '',
  onClose,
  onSaved,
}: PromptEditorDialogProps): JSX.Element {
  const t = useT();
  const allItems = usePromptsStore((s) => s.items);
  const save = usePromptsStore((s) => s.save);

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [description, setDescription] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const editEpochRef = useRef(0);

  const baseSnapshot = useMemo(
    () => ({
      title: editing?.title ?? initialTitle,
      content: editing?.content ?? '',
      description: editing?.description ?? '',
      tags: editing?.tags ?? [],
      pinned: editing?.pinned ?? false,
    }),
    [editing, initialTitle],
  );

  useEffect(() => {
    editEpochRef.current += 1;
    if (!open) return;
    setTitle(baseSnapshot.title);
    setContent(baseSnapshot.content);
    setDescription(baseSnapshot.description);
    setTags([...baseSnapshot.tags]);
    setTagDraft('');
    setPinned(baseSnapshot.pinned);
    setSaving(false);
    setError(null);
  }, [open, baseSnapshot]);

  const existingTags = useMemo(() => collectPromptTags(allItems), [allItems]);
  const suggestedTags = useMemo(() => {
    const chosen = new Set(tags.map((x) => x.toLowerCase()));
    return existingTags.filter((tag) => !chosen.has(tag.toLowerCase())).slice(0, 8);
  }, [existingTags, tags]);

  const effectiveTags = useMemo(() => {
    if (!tagDraft.trim()) return tags;
    return normalizePromptTags([...tags, ...parseTagInput(tagDraft)]);
  }, [tags, tagDraft]);

  const isDirty =
    title !== baseSnapshot.title ||
    content !== baseSnapshot.content ||
    description !== baseSnapshot.description ||
    pinned !== baseSnapshot.pinned ||
    !samePromptTags(effectiveTags, baseSnapshot.tags);

  const requestClose = useCallback(async () => {
    if (saving) return;
    if (isDirty) {
      const discard = await confirmAction({
        title: t('promptsDiscardTitle'),
        message: t('promptsDiscardMessage'),
        confirmLabel: t('promptsDiscardConfirm'),
        cancelLabel: t('promptsDiscardCancel'),
        danger: true,
      });
      if (!discard) return;
    }
    onClose();
  }, [saving, isDirty, onClose, t]);

  const commitTagDraft = (): void => {
    if (!tagDraft.trim() || saving) return;
    setTags((prev) => normalizePromptTags([...prev, ...parseTagInput(tagDraft)]));
    setTagDraft('');
  };

  const toggleSuggestedTag = (tag: string): void => {
    if (saving) return;
    setTags((prev) => {
      const lower = tag.toLowerCase();
      if (prev.some((x) => x.toLowerCase() === lower)) {
        return prev.filter((x) => x.toLowerCase() !== lower);
      }
      if (prev.length >= MAX_PROMPT_TAGS) return prev;
      return [...prev, tag];
    });
  };

  const handleSave = async (): Promise<void> => {
    if (saving) return;
    const checked = validatePromptInput({
      ...(editing?.id ? { id: editing.id } : {}),
      title,
      content,
      description,
      tags: effectiveTags,
      pinned,
    });
    if (!checked.ok) {
      setError(t(checked.error === 'empty_title' ? 'promptsValidationEmptyTitle' : 'promptsValidationEmptyContent'));
      if (checked.error === 'empty_title') titleInputRef.current?.focus();
      return;
    }
    const epoch = editEpochRef.current;
    setSaving(true);
    setError(null);
    try {
      const saved = await save(checked.value);
      if (epoch !== editEpochRef.current) return;
      showToast({ message: t('promptsSaved'), kind: 'success', duration: 1800 });
      onSaved?.(saved);
      onClose();
    } catch (err) {
      if (epoch !== editEpochRef.current) return;
      setError(formatPromptError(err, t));
    } finally {
      if (epoch === editEpochRef.current) setSaving(false);
    }
  };

  return (
    <DialogFrame
      open={open}
      onClose={() => void requestClose()}
      mode="window"
      z="z-50"
      closeOnBackdrop={false}
      source="prompts.editor"
      ariaLabel={t(editing ? 'promptsEditorEditTitle' : 'promptsEditorCreateTitle')}
      className="flex w-[560px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-48px)] flex-col overflow-hidden rounded-2xl border border-line/70 bg-bg shadow-2xl"
    >
      <DialogHeader className="justify-between gap-3 px-5 pt-4 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <Bookmark size={14} />
          </span>
          <h2 className="truncate text-[15px] font-semibold text-ink">
            {t(editing ? 'promptsEditorEditTitle' : 'promptsEditorCreateTitle')}
          </h2>
        </div>
        <Tip content={t('close')}>
          <button
            type="button"
            disabled={saving}
            aria-label={t('close')}
            onClick={() => void requestClose()}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
          >
            <X size={15} />
          </button>
        </Tip>
      </DialogHeader>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-3 scroll-quiet">
        <fieldset disabled={saving} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="prompt-editor-title" className="block text-[12px] font-medium text-ink-soft">
              {t('promptsFieldTitle')}
            </label>
            <input
              ref={titleInputRef}
              id="prompt-editor-title"
              data-autofocus
              type="text"
              value={title}
              maxLength={MAX_PROMPT_TITLE_CHARS}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError(null);
              }}
              placeholder={t('promptsFieldTitlePlaceholder')}
              className="w-full rounded-xl bg-bg-panel px-3.5 py-2 text-[13.5px] text-ink outline-none transition placeholder:text-ink-faint/70 focus:bg-bg-hover/80 focus:ring-1 focus:ring-accent/40 disabled:opacity-65"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="prompt-editor-content" className="text-[12px] font-medium text-ink-soft">
                {t('promptsFieldContent')}
              </label>
              <span className="text-[11px] tabular-nums text-ink-faint">
                {t('promptsCharCount', { n: content.length })}
              </span>
            </div>
            <textarea
              id="prompt-editor-content"
              value={content}
              maxLength={MAX_PROMPT_CONTENT_CHARS}
              rows={7}
              onChange={(e) => {
                setContent(e.target.value);
                if (error) setError(null);
              }}
              placeholder={t('promptsFieldContentPlaceholder')}
              className="w-full resize-y rounded-xl bg-bg-panel px-3.5 py-2.5 text-ui leading-relaxed text-ink outline-none transition placeholder:text-ink-faint/70 focus:bg-bg-hover/80 focus:ring-1 focus:ring-accent/40 disabled:opacity-65"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="prompt-editor-desc" className="block text-[12px] font-medium text-ink-soft">
              {t('promptsFieldDescription')}
            </label>
            <input
              id="prompt-editor-desc"
              type="text"
              value={description}
              maxLength={MAX_PROMPT_DESC_CHARS}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('promptsFieldDescriptionPlaceholder')}
              className="w-full rounded-xl bg-bg-panel px-3.5 py-2 text-ui text-ink outline-none transition placeholder:text-ink-faint/70 focus:bg-bg-hover/80 focus:ring-1 focus:ring-accent/40 disabled:opacity-65"
            />
          </div>

          <div className="space-y-2">
            <label htmlFor="prompt-editor-tags" className="block text-[12px] font-medium text-ink-soft">
              {t('promptsFieldTags')}
            </label>
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl bg-bg-panel px-2.5 py-1.5 focus-within:bg-bg-hover/80 focus-within:ring-1 focus-within:ring-accent/40">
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
                    className="flex h-3.5 w-3.5 items-center justify-center rounded-full opacity-75 transition hover:opacity-100"
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
              {tags.length < MAX_PROMPT_TAGS && (
                <input
                  id="prompt-editor-tags"
                  type="text"
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onBlur={commitTagDraft}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      commitTagDraft();
                    } else if (e.key === 'Backspace' && !tagDraft && tags.length > 0) {
                      setTags((prev) => prev.slice(0, -1));
                    }
                  }}
                  placeholder={tags.length === 0 ? t('promptsFieldTagsPlaceholder') : ''}
                  className="min-w-[120px] flex-1 bg-transparent px-1 py-0.5 text-ui text-ink outline-none placeholder:text-ink-faint/70"
                />
              )}
            </div>
            {suggestedTags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {suggestedTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => toggleSuggestedTag(tag)}
                    className="inline-flex h-5 items-center gap-0.5 rounded-md bg-bg-panel px-2 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                  >
                    <Plus size={10} className="shrink-0 opacity-70" />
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
            className="flex w-full items-center justify-between gap-3 rounded-xl bg-bg-panel px-3.5 py-2.5 text-left transition hover:bg-bg-hover/80 disabled:opacity-65"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <Pin size={14} className={`shrink-0 ${pinned ? 'text-accent' : 'text-ink-faint'}`} />
              <span className="min-w-0">
                <span className="block text-ui font-medium text-ink">{t('promptsFieldPinned')}</span>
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

        {error && (
          <div className="mt-4 rounded-xl bg-err/10 px-3.5 py-2 text-[12px] text-err">{error}</div>
        )}
      </div>

      <DialogFooter className="justify-end gap-2 px-5 pt-2 pb-4">
        <button
          type="button"
          onClick={() => void requestClose()}
          disabled={saving}
          className="rounded-xl px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
        >
          {t('cancel')}
        </button>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="inline-flex min-w-[78px] items-center justify-center gap-1.5 rounded-xl bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 active:scale-[0.98] disabled:opacity-60"
        >
          {saving ? <BrandSpinner size={13} color="#fff" /> : null}
          <span>{t('promptsSave')}</span>
        </button>
      </DialogFooter>
    </DialogFrame>
  );
}
