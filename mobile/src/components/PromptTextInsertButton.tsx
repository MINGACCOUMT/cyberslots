import { useEffect, useRef, useState, type RefObject } from 'react';
import { Bookmark } from 'lucide-react';

import { insertPromptText, type PromptItem } from '@shared/prompts';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { PromptPickerSheet } from './PromptPickerSheet';

interface SelectionRange {
  start: number;
  end: number;
}

export interface PromptTextInsertButtonProps {
  value: string;
  targetRef: RefObject<HTMLTextAreaElement | null>;
  onChange: (text: string) => void;
  onToast: (message: string) => void;
  disabled?: boolean;
}

/** 移动端受控 textarea 的提示词入口，检索、编辑、管理与使用计次复用 PromptPickerSheet。 */
export function PromptTextInsertButton({
  value,
  targetRef,
  onChange,
  onToast,
  disabled = false,
}: PromptTextInsertButtonProps): JSX.Element {
  const t = useT();
  const selectionRef = useRef<SelectionRange | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const closePicker = (): void => {
    setOpen(false);
    const selection = selectionRef.current;
    selectionRef.current = null;
    if (!selection) return;
    requestAnimationFrame(() => {
      const target = targetRef.current;
      if (!target || target.disabled) return;
      const start = Math.max(0, Math.min(selection.start, target.value.length));
      const end = Math.max(start, Math.min(selection.end, target.value.length));
      target.focus();
      try {
        target.setSelectionRange(start, end);
      } catch {
        // 浏览器不支持选区时保留焦点即可。
      }
    });
  };

  const openPicker = (): void => {
    if (disabled) return;
    haptics.impact('light');
    const target = targetRef.current;
    selectionRef.current = target
      ? { start: target.selectionStart, end: target.selectionEnd }
      : { start: value.length, end: value.length };
    setOpen(true);
  };

  const insert = (item: PromptItem): boolean => {
    if (disabled) return false;
    const selection = selectionRef.current ?? { start: value.length, end: value.length };
    const next = insertPromptText(value, selection.start, selection.end, item.content);
    selectionRef.current = { start: next.caretOffset, end: next.caretOffset };
    onChange(next.text);
    onToast(t('promptsInserted'));
    return true;
  };

  return (
    <>
      <button
        type="button"
        data-testid="mobile-prompt-insert-trigger"
        disabled={disabled}
        aria-label={t('promptsTitle')}
        aria-expanded={open}
        onClick={openPicker}
        className="flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition active:bg-bg-hover active:text-ink active:scale-90 disabled:opacity-40"
      >
        <Bookmark size={15} />
      </button>
      <PromptPickerSheet
        open={open && !disabled}
        onClose={closePicker}
        onInsert={insert}
        onToast={onToast}
      />
    </>
  );
}
