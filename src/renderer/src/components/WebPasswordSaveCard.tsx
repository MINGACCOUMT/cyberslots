/**
 * WebPasswordSaveCard — 密码保存确认气泡纯展示卡（主窗面板与弹出窗停靠槽共用，零 airspace/store 依赖）。
 */

import { KeyRound, X } from 'lucide-react';
import type { Ref } from 'react';
import type { WebPasswordSaveAsk, WebPasswordSaveDecision } from '@shared/webBrowser';

import { useT } from '../i18n';
import { IconButton } from './IconButton';

export interface WebPasswordSaveCardProps {
  ask: WebPasswordSaveAsk;
  onAnswer: (decision: WebPasswordSaveDecision) => void;
  boxRef?: Ref<HTMLDivElement>;
  docked?: boolean;
  className?: string;
}

export function WebPasswordSaveCard({ ask, onAnswer, boxRef, docked = false, className }: WebPasswordSaveCardProps): JSX.Element {
  const t = useT();
  return (
    <div
      ref={boxRef}
      className={`${docked ? 'w-full' : 'w-[380px] max-w-[calc(100%-24px)]'} shadow-2xl animate-[pop-in_.16s_ease-out] overflow-hidden rounded-xl border border-line bg-bg-panel ${className ?? ''}`}
    >
      <div className="flex items-center gap-2 border-b border-line/50 px-3 py-2">
        <KeyRound size={16} className="shrink-0 text-accent" />
        <span className="text-sm font-semibold text-ink">{t('webPwSaveTitle')}</span>
        <IconButton
          onClick={() => onAnswer('cancel')}
          bare
          label={t('close')}
          className="ml-auto flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          <X size={14} />
        </IconButton>
      </div>
      <div className="px-4 py-3 text-ui leading-6 text-ink-soft">
        <div className="break-words [overflow-wrap:anywhere]">{t('webPwSaveBody', { origin: ask.origin })}</div>
        {ask.username && (
          <div className="mt-1 truncate rounded-lg border border-line bg-bg-input px-3 py-1.5 text-ink">
            {t('webPwSaveUser', { username: ask.username })}
          </div>
        )}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line/50 px-3 py-2">
        <button
          onClick={() => onAnswer('never')}
          className="mr-auto rounded-lg px-3 py-1.5 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {t('webPwNever')}
        </button>
        <button
          onClick={() => onAnswer('save')}
          className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
        >
          {t('webPwSave')}
        </button>
      </div>
    </div>
  );
}
