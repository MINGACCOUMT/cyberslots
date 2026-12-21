import { ChevronDown } from 'lucide-react';
import type { DragEventHandler, ReactNode, RefObject } from 'react';

import { useT } from '../../i18n';
import { resolveChatColumnLayout } from '../chatColumnLayout';
import { Tip } from '../Tip';
import type { ComposerHostMode } from './composerHostPolicy';

/** 总控台卡内底栏收起按钮（移出顶缘避免与 TopRails 接缝或占位文字碰撞）。 */
export function ComposerCollapseButton({
  visible,
  onCollapse,
}: {
  visible: boolean;
  onCollapse?: () => void;
}): JSX.Element | null {
  const t = useT();
  if (!visible || !onCollapse) return null;
  return (
    <Tip content={t('mcCollapseComposer')}>
      <button
        type="button"
        aria-label={t('mcCollapseComposer')}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onCollapse}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
      >
        <ChevronDown size={14} />
      </button>
    </Tip>
  );
}

/** 计算 TopRails 容器语义标记与样式类名（一体内嵌态无外边框、无缩进肩膀）。 */
export function resolveTopRailsContainer(opts: {
  embedded: boolean;
  compact: boolean;
  mxClass: string;
  radiusClass: string;
}): { mode: 'embedded' | 'stacked'; className: string } {
  if (opts.embedded) {
    return {
      mode: 'embedded',
      className: `overflow-hidden empty:hidden ${opts.radiusClass} flex min-h-0 shrink flex-col`,
    };
  }
  return {
    mode: 'stacked',
    className: `${opts.mxClass} -mb-px overflow-hidden empty:hidden ${opts.radiusClass} border border-b-0 border-line bg-bg${
      opts.compact ? ' flex min-h-0 shrink flex-col' : ''
    }`,
  };
}

/**
 * ComposerEmbeddedShell — 总控台实况网格卡与 Quick Zoom 弹窗共用的嵌入式输入外壳。
 *
 * - `mission-zoom`：保持与 ChatView 同源的圆角输入盒与上方叠层 TopRails；
 * - `mission-card`：将 TopRails 全宽一体并入输入盒内部顶部（共用外框与 10px 圆角），
 *   消除窄卡内小烟囱缩进、双边框反差与收起按钮撞接缝。
 */
export function ComposerEmbeddedShell({
  hostMode,
  cardRef,
  slotRef,
  topRails,
  onDrop,
  onDragOver,
  onDragEnter,
  onDragLeave,
  children,
}: {
  hostMode: Exclude<ComposerHostMode, 'chat'>;
  cardRef: RefObject<HTMLDivElement>;
  slotRef: RefObject<HTMLDivElement>;
  topRails: ReactNode;
  onDrop: DragEventHandler<HTMLDivElement>;
  onDragOver: DragEventHandler<HTMLDivElement>;
  onDragEnter?: DragEventHandler<HTMLDivElement>;
  onDragLeave?: DragEventHandler<HTMLDivElement>;
  children: ReactNode;
}): JSX.Element {
  const isCard = hostMode === 'mission-card';
  const layout = resolveChatColumnLayout(hostMode);

  return (
    <div
      className={
        isCard
          ? `flex min-h-0 shrink flex-col bg-bg-panel/80 ${layout.outerGutter} pb-1.5 pt-1`
          : `shrink-0 bg-bg ${layout.outerGutter} pb-3 pt-2`
      }
      data-composer-embedded={hostMode}
    >
      <div
        ref={cardRef}
        data-composer-frame=""
        className={isCard ? `relative ${layout.cardFrame} flex min-h-0 flex-1 flex-col` : `relative ${layout.cardFrame}`}
      >
        {!isCard && topRails}
        <div
          ref={slotRef}
          data-composer-card=""
          onDrop={onDrop}
          onDragOver={onDragOver}
          onDragEnter={onDragEnter}
          onDragLeave={onDragLeave}
          className={`group/composer relative flex flex-col border border-line/70 bg-bg-input shadow-sm ${
            isCard ? `min-h-0 shrink ${layout.cardRadiusClass}` : layout.cardRadiusClass
          }`}
        >
          {isCard && topRails}
          {children}
        </div>
      </div>
    </div>
  );
}
