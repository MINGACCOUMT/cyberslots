/**
 * SelectionChip —— 「添加到对话」选区引用的统一卡片外观。
 * Composer（可移除）与历史气泡（只读）共用。
 *
 * 代码/终端选区是句柄：类型徽标 + 文件名 + 行号/行数范围；真正的 payload
 * （代码快照 + 绝对路径，或终端输出快照 + cwd）藏在 sel 里。
 * 页面批注没有快照/行号，展示为 🔖 + 指令摘要（来源 URL 放 tooltip）。
 * 点击代码/终端卡片展开快照预览浮层（opencode/VS Code 悬停预览同款）。
 */

import { useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';

import type { AnnotationSelection, ChatSelection, CodeSelection, RaceArtifactSelection, TerminalSelection } from '@shared/types';
import { isAnnotationSelection, isRaceArtifactSelection, isTerminalSelection, MAX_SELECTION_CHARS, selectionLineCount, selectionRangeLabel } from '../selections';
import { useEscClose } from '../hooks/useEscClose';
import { useT } from '../i18n';
import PopoverSurface from './PopoverSurface';
import { Tip } from './Tip';

interface Props {
  sel: ChatSelection;
  /** 传了就显示 ×（Composer 待发送状态）；不传 = 只读（历史气泡）。 */
  onRemove?: () => void;
}

export default function SelectionChip({ sel, onRemove }: Props): JSX.Element {
  if (isAnnotationSelection(sel)) {
    return <AnnotationChip sel={sel} onRemove={onRemove} />;
  }
  if (isRaceArtifactSelection(sel)) {
    return <RaceArtifactChip sel={sel} onRemove={onRemove} />;
  }
  return <CodeOrTerminalChip sel={sel} onRemove={onRemove} />;
}

function AnnotationChip({
  sel,
  onRemove,
}: {
  sel: AnnotationSelection;
  onRemove?: () => void;
}): JSX.Element {
  const t = useT();
  const label = t('annChipLabel', { text: sel.instruction });
  return (
    <span className="relative">
      <Tip content={`${label} — ${sel.url}`}>
        <span
          className="inline-flex max-w-64 cursor-default items-center gap-1.5 rounded-lg border border-line bg-bg-panel px-2 py-1.5 text-[11.5px] leading-none"
        >
        <span className="shrink-0 text-[10px] leading-none text-accent">🔖</span>
        <span className="min-w-0 truncate font-medium leading-[1.2] text-ink">{label}</span>
        {onRemove && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            className="shrink-0 rounded-md text-ink-faint transition hover:text-ink"
          >
            <X size={11} />
          </button>
        )}
      </span>
      </Tip>
    </span>
  );
}
function RaceArtifactChip({
  sel,
  onRemove,
}: {
  sel: RaceArtifactSelection;
  onRemove?: () => void;
}): JSX.Element {
  return (
    <span className="relative">
      <Tip content={`${sel.title}${sel.roleLabel ? ` (${sel.roleLabel})` : ''}`}>
        <span
          className="inline-flex max-w-64 cursor-default items-center gap-1.5 rounded-lg border border-line bg-bg-panel px-2 py-1.5 text-[11.5px] leading-none"
        >
          <span className="shrink-0 text-[11px] leading-none select-none">🏇</span>
          <span className="min-w-0 truncate font-medium leading-[1.2] text-ink">{sel.title}</span>
          {sel.roleLabel && (
            <span className="shrink-0 text-[10px] text-ink-faint">({sel.roleLabel})</span>
          )}
          {onRemove && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onRemove();
              }}
              className="shrink-0 rounded-md text-ink-faint transition hover:text-ink"
            >
              <X size={11} />
            </button>
          )}
        </span>
      </Tip>
    </span>
  );
}

function CodeOrTerminalChip({
  sel,
  onRemove,
}: {
  sel: CodeSelection | TerminalSelection;
  onRemove?: () => void;
}): JSX.Element {
  const t = useT();
  const isTerm = isTerminalSelection(sel);
  const lineCount = selectionLineCount(sel);
  const rangeLabel = isTerm ? t('selLineCount', { n: lineCount }) : selectionRangeLabel(sel);
  const sourcePath = isTerm ? sel.cwd : sel.path;
  const [preview, setPreview] = useState(false);
  const chipRef = useRef<HTMLSpanElement | null>(null);
  /** 发送时将被截断（快照超过注入上限）→ 卡片上给个小标记。 */
  const willTruncate = sel.text.length > MAX_SELECTION_CHARS;
  return (
    <span ref={chipRef} className="relative">
      <Tip
        content={
          <>
            <div className="font-mono">{sourcePath}</div>
            <div>
              {isTerm ? `${t('termSel')} · ` : ''}
              {t('selLineCount', { n: lineCount })}
            </div>
            {willTruncate && <div className="text-warn">{t('selTruncateNote')}</div>}
          </>
        }
      >
        <span
          role="button"
          tabIndex={0}
          onClick={() => setPreview((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') setPreview((v) => !v);
          }}
          className="inline-flex max-w-64 cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-bg-panel px-2 py-1.5 text-[11.5px] leading-none transition hover:bg-bg-hover"
        >
        {isTerm ? (
          <span className="shrink-0 font-mono text-[10px] font-semibold uppercase leading-none text-accent">{t('termSel')}</span>
        ) : (
          sel.ext && <span className="shrink-0 font-mono text-[10px] font-semibold uppercase leading-none text-accent">{sel.ext}</span>
        )}
        {/* truncate = overflow hidden，leading-none 会削掉 g/j/p 下伸部 → 留 1.2 行高 */}
        <span className="min-w-0 truncate font-medium leading-[1.2] text-ink">{sel.fileName}</span>
        <span className="shrink-0 font-mono text-[10.5px] leading-none text-ink-faint">{rangeLabel}</span>
        {willTruncate && <span className="shrink-0 text-[10px] leading-none text-warn">{t('selTruncateBadge')}</span>}
        {onRemove && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            className="shrink-0 rounded-md text-ink-faint transition hover:text-ink"
          >
            <X size={11} />
          </button>
        )}
      </span>
      </Tip>
      {preview && <SelectionPreview sel={sel} anchorRef={chipRef} onClose={() => setPreview(false)} />}
    </span>
  );
}

/** 快照预览浮层：带行号的只读文本（不高亮，速度优先）；
 *  走统一 PopoverSurface 与共享 Esc 栈，点外侧/Escape 关闭且不穿透误关外层。 */
function SelectionPreview({
  sel,
  anchorRef,
  onClose,
}: {
  sel: CodeSelection | TerminalSelection;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const isTerm = isTerminalSelection(sel);
  const lines = useMemo(() => {
    // 统一换行并去掉尾部空行（与旧 replace 链等价）。
    const arr = sel.text.split(/\r?\n/);
    while (arr.length > 1 && arr[arr.length - 1] === '') arr.pop();
    return arr;
  }, [sel.text]);
  useEscClose(true, onClose);
  const startLine = isTerm ? 1 : sel.startLine;
  const gutterWidth = String(startLine + lines.length - 1).length;
  const rangeLabel = isTerm ? t('selLineCount', { n: lines.length || 1 }) : selectionRangeLabel(sel);
  const sourcePath = isTerm ? sel.cwd : sel.path;
  return (
    <PopoverSurface
      open
      anchorRef={anchorRef}
      align="bottom-start"
      gap={6}
      z="z-40"
      backdropZ="z-30"
      animated={false}
      fitViewport
      onDismiss={onClose}
      source="selection.preview"
      className="w-[440px] max-w-[82vw] overflow-hidden rounded-xl border border-line bg-bg-input shadow-xl"
    >
      <div className="flex items-center gap-2 border-b border-line px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-soft" title={sourcePath}>
          {sourcePath}
        </span>
        <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">{rangeLabel}</span>
      </div>
      <div className="flex max-h-60 overflow-auto py-1.5 font-mono text-[11px] leading-[1.45]">
        <div className="select-none px-2 text-right text-ink-faint/60" style={{ minWidth: `${gutterWidth + 2}ch` }}>
          {lines.map((_, i) => (
            <div key={i}>{startLine + i}</div>
          ))}
        </div>
        <pre className="flex-1 whitespace-pre px-2 text-ink">{lines.join('\n')}</pre>
      </div>
    </PopoverSurface>
  );
}
