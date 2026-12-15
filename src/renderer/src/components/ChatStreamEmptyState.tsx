import { CircleAlert } from 'lucide-react';

import type { SessionStatus } from '@shared/types';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { BrandHero } from './brand';

/**
 * ChatStreamEmptyState — 主对话与 Quick Zoom 弹窗共用的空态 / 水合加载 / 失败重试占位。
 */
export function ChatStreamEmptyState({
  sessionId,
  hydrated,
  hydrateError,
  status,
}: {
  sessionId: string;
  hydrated: boolean;
  hydrateError?: string;
  status?: SessionStatus;
}): JSX.Element {
  const t = useT();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 text-ink-faint">
      {!hydrated && hydrateError ? (
        <>
          <CircleAlert size={24} className="text-err" />
          <span className="max-w-md text-center text-[14px] text-err">{hydrateError}</span>
          <button
            type="button"
            onClick={() => useChatStore.getState().hydrateSession(sessionId, { force: true })}
            className="rounded-md border border-line bg-bg-panel px-3 py-1.5 text-[12px] text-ink transition hover:bg-bg-hover"
          >
            {t('retry')}
          </button>
        </>
      ) : (
        <>
          {/* 大场面拉霸仪式：未水合=持续加载；启动中=等开奖；空会话=拉一把开聊 */}
          <BrandHero size={64} />
          {!hydrated ? (
            <span className="text-[14px]">{t('loading')}</span>
          ) : status === 'starting' ? (
            /* 启动不阻塞输入 — 消息会在引擎就绪后自动投递 */
            <span className="text-[14px]">{t('chatStartingBanner')}</span>
          ) : (
            <span className="text-[14px]">{t('chatFirstMessage')}</span>
          )}
        </>
      )}
    </div>
  );
}
