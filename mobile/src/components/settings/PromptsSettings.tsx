import { useState } from 'react';
import { Bookmark, ChevronRight } from 'lucide-react';

import { useT } from '../../i18n';
import { haptics } from '../../services/haptics';
import { PromptPickerSheet } from '../PromptPickerSheet';
import { SettingGroup } from '../SettingRow';

export function PromptsSettings({ onToast }: { onToast: (message: string) => void }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);

  return (
    <>
      <section className="mt-5 first:mt-1">
        <div className="mb-2 px-1 text-[12px] font-semibold text-ink-soft">{t('settingsToolPrompts')}</div>
        <SettingGroup>
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              setOpen(true);
            }}
            className="flex w-full items-center gap-3 px-4 py-3 text-left transition active:bg-bg-hover/70"
          >
            <Bookmark size={16} className="shrink-0 text-accent" />
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium leading-snug text-ink">{t('settingsToolPrompts')}</span>
              <span className="mt-0.5 block text-[11.5px] leading-normal text-ink-faint">{t('promptsManageHint')}</span>
            </span>
            <ChevronRight size={14} className="shrink-0 text-ink-faint" />
          </button>
        </SettingGroup>
      </section>
      <PromptPickerSheet open={open} mode="manage" onClose={() => setOpen(false)} onToast={onToast} />
    </>
  );
}
