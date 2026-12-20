/**
 * TaskCardDetailBlocks — TaskCard 卡内展开与 ExecTranscriptModalHost 弹窗共用的详情原子块。
 *
 * 收口两处重复实现：
 *  1. `TaskCardNotices`：detached / 兜底收尾 / 统计缺失 / 任务书缺失四条诚实性说明；
 *  2. `TaskLegacyDetail`：无完整转录时的旧卡回退内容（stats + events + tail + 摘要段）。
 */

import type { TaskCardSettledStats } from '@shared/taskCardViewModel';
import type { SubagentProgressEvent } from '@shared/types';
import { useT } from '../i18n';
import { SubagentSection, SubagentStats } from './SubagentTranscript';

export interface TaskCardNoticesProps {
  detached?: boolean;
  fallbackSettled?: boolean;
  statsMissing?: boolean;
  taskPromptMissing?: boolean;
  /** true = 卡片内部自带 px-3 py-2；false = 由外层弹窗容器提供留白。 */
  padded?: boolean;
}

export function TaskCardNotices({
  detached,
  fallbackSettled,
  statsMissing,
  taskPromptMissing,
  padded = true,
}: TaskCardNoticesProps): JSX.Element | null {
  const t = useT();
  if (!detached && !fallbackSettled && !statsMissing && !taskPromptMissing) return null;
  const cls = padded
    ? 'px-3 py-2 text-[11px] leading-5 text-ink-faint'
    : 'py-1 text-[11px] leading-5 text-ink-faint';
  return (
    <>
      {/* 无终态通道的卡：终态后微标已清，只有这句常驻说明留下「本应用并不知道它何时结束」的事实。 */}
      {detached && <p className={cls}>{t('subagentDetachedNote')}</p>}
      {/* 兜底收尾（引擎自始至终没给终态，本应用按回合结束收敛）：如实说明。 */}
      {fallbackSettled && <p className={cls}>{t('subagentFallbackSettled')}</p>}
      {statsMissing && <p className={cls}>{t('subagentStatsUnavailable')}</p>}
      {/* 引擎未下发任务书：中性占位，避免展开后一片空白被误读成界面丢内容。 */}
      {taskPromptMissing && <p className={cls}>{t('subagentTaskPromptMissing')}</p>}
    </>
  );
}

export interface TaskLegacyDetailProps {
  stats?: TaskCardSettledStats;
  events: readonly SubagentProgressEvent[];
  tail?: readonly string[];
  summary?: string;
  showResult: boolean;
  briefOnly: boolean;
  resultLabel: string;
  sessionId: string;
  /** bare = 外层容器已提供背景/滚动/留白（弹窗内全高阅读，不叠 max-h-96 与边框）。 */
  bare?: boolean;
}

export function TaskLegacyDetail({
  stats,
  events,
  tail,
  summary,
  showResult,
  briefOnly,
  resultLabel,
  sessionId,
  bare = false,
}: TaskLegacyDetailProps): JSX.Element | null {
  const t = useT();
  const hasSummary = Boolean(showResult && summary && !briefOnly);
  const hasTail = Boolean(tail?.length);
  if (!stats && events.length === 0 && !hasTail && !hasSummary) return null;

  const content = (
    <>
      {stats && (
        <div className={events.length > 0 || hasTail || hasSummary ? 'mb-2 border-b border-line pb-2' : ''}>
          <SubagentStats stats={stats} />
        </div>
      )}
      {events.length > 0 && (
        <div className={hasTail || hasSummary ? 'mb-2 border-b border-line pb-2' : ''}>
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">
            {t('subagentProcess')}
          </div>
          <div className="space-y-0.5">
            {events.map((e, i) => (
              <div
                key={i}
                className={`flex gap-2 font-mono text-[11px] leading-5 ${
                  e.kind === 'tool_call' || e.kind === 'tool_result'
                    ? 'pl-3 text-ink-soft'
                    : 'text-ink-faint'
                }`}
              >
                <span className="shrink-0 opacity-50">
                  {e.kind === 'text' ? '·' : e.kind === 'think' ? '…' : e.kind === 'tool_call' ? '↳' : '↩'}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                  {e.title}
                  {e.detail ? ' — ' + e.detail : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
      {hasTail ? (
        <pre className="whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-ink-faint">
          {tail!.join('\n')}
        </pre>
      ) : null}
      {hasSummary && (
        <SubagentSection bare label={resultLabel} text={summary!} sessionId={sessionId} />
      )}
    </>
  );

  if (bare) {
    return <div className="space-y-2">{content}</div>;
  }
  return <div className="max-h-96 overflow-auto border-t border-line bg-bg-panel px-3 py-2">{content}</div>;
}
