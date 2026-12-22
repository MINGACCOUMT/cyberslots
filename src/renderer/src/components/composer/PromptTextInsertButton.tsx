import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import { insertPromptText, type PromptItem } from '@shared/prompts';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import { PromptEditorDialog } from './PromptEditorDialog';
import { PromptPickerPopover, PromptTriggerButton } from './PromptPickerPopover';

interface SelectionRange {
  start: number;
  end: number;
}

export interface PromptTextInsertButtonProps {
  value: string;
  targetRef: RefObject<HTMLTextAreaElement | null>;
  onChange: (text: string) => void;
  disabled?: boolean;
  /** 模态表单置 false，避免跳全局设置时丢失未保存草稿。 */
  allowManage?: boolean;
}

/** 给受控 textarea 提供提示词入口；检索、编辑与计次仍由 PromptPickerPopover 统一承载。 */
export function PromptTextInsertButton({
  value,
  targetRef,
  onChange,
  disabled = false,
  allowManage = true,
}: PromptTextInsertButtonProps): JSX.Element {
  const t = useT();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const selectionRef = useRef<SelectionRange | null>(null);
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<{ open: boolean; editing: PromptItem | null; initialTitle?: string }>({
    open: false,
    editing: null,
  });

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const restoreSelection = useCallback((selection: SelectionRange): void => {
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
  }, [targetRef]);

  const openPicker = (): void => {
    if (disabled) return;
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
    onChange(next.text);
    restoreSelection({ start: next.caretOffset, end: next.caretOffset });
    showToast({ message: t('promptsInserted'), kind: 'success', duration: 1200 });
    return true;
  };

  return (
    <>
      <PromptTriggerButton buttonRef={anchorRef} open={open} disabled={disabled} onClick={openPicker} />
      <PromptPickerPopover
        open={open && !disabled}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        onInsert={insert}
        onCreateNew={(initialTitle) => setEditor({ open: true, editing: null, initialTitle })}
        onEdit={(item) => setEditor({ open: true, editing: item })}
        onManage={() => useChatStore.getState().openSettings({ category: 'tool-prompts' })}
        showManage={allowManage}
        onCancel={() => {
          if (selectionRef.current) restoreSelection(selectionRef.current);
        }}
      />
      <PromptEditorDialog
        open={editor.open}
        editing={editor.editing}
        initialTitle={editor.initialTitle}
        onClose={() => setEditor({ open: false, editing: null })}
      />
    </>
  );
}
