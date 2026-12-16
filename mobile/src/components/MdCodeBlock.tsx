/**
 * MdPre — 手机端 markdown 围栏代码块（桌面端 MdCodeBlock 同源实现）：
 * 语言解析与语法高亮（@shared/mdCodeHighlight + highlight.js/lib/common）+
 * 顶部语言标签 + 一键复制 + 超长代码折叠 + diff 行着色 + mermaid 图表渲染 + html 实时预览。
 */

import {
  Children,
  cloneElement,
  Fragment,
  isValidElement,
  useContext,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from 'react';
import hljs from 'highlight.js/lib/common';
import { Check, ChevronDown, ChevronUp, Copy, Eye } from 'lucide-react';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { MdDiskFileContext, MdFenceUnclosedContext, MdStreamingContext, MdInPreContext } from './mdFence';
import MdMermaid from './MdMermaid';
import MdHtmlPreview, { type HtmlPreviewSettings } from './MdHtmlPreview';
import { classifyHtmlFence } from '@shared/htmlPreview';
import { MOBILE_MD_HL_LIMITS, highlightMdCode, parseFenceLang } from '@shared/mdCodeHighlight';
import { codeCollapseMaxHeight, shouldRenderCodeBlockAsProse } from '@shared/mdFence';
import { haptics } from '../services/haptics';
import { useCopyFeedback } from '../hooks/useCopyFeedback';

function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return 'md-diff-hunk';
  if (line.startsWith('+')) return 'md-diff-add';
  if (line.startsWith('-')) return 'md-diff-del';
  return '';
}

/** 识别 code 子元素：兼顾原位 `<code>`、ReactMarkdown `node.tagName === 'code'` 及直传 `MdCodeChip` 组件。 */
function isCodeElement(el: ReactElement): boolean {
  if (el.type === 'code') return true;
  const node = (el.props as { node?: { tagName?: unknown } } | undefined)?.node;
  if (node?.tagName === 'code') return true;
  if (typeof el.type === 'function') {
    const fn = el.type as { displayName?: string; name?: string };
    return /code/i.test(fn.displayName ?? fn.name ?? '');
  }
  return false;
}

export default function MdPre({
  children,
  node: _node,
  ...preProps
}: ComponentPropsWithoutRef<'pre'> & { node?: unknown }): JSX.Element | null {
  const t = useT();
  // 复制反馈统一走 useCopyFeedback（成功/失败都有触觉反馈、定时器随卸载清理）。
  const { isCopied, copy: copyToClipboard } = useCopyFeedback();
  const [expanded, setExpanded] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const threshold = useRemoteStore((s) => s.settings?.codeCollapseThreshold ?? 20);
  const sourceUnclosed = useContext(MdFenceUnclosedContext);
  const streaming = useContext(MdStreamingContext);
  // 折叠能力在首帧冻结：流式期不自动折叠，流式结束后也不补折；只有首帧
  // 就是已完成消息时才按阈值折叠。这样不会在行数越过阈值/设置水合时高度突变。
  const collapseAllowedRef = useRef(!streaming);
  const previewEnabled = useRemoteStore(
    (s) => (s.settings as HtmlPreviewSettings | null)?.htmlPreviewEnabled ?? true,
  );
  const diskFile = useContext(MdDiskFileContext);
  const [manualView, setManualView] = useState<'code' | 'preview' | null>(null);

  // 过滤纯空白文本节点（如格式化 HTML `<pre>\n  <code>x</code>\n</pre>`）；
  // 仅当唯一非空子元素是 `code` 且其 children 为 string | undefined 时走围栏代码卡，
  // 其余原始 HTML `<pre>`（如 `<pre><code><span>…</span></code></pre>` 或 `<pre>纯文本</pre>`）
  // 透传原生 `<pre>` 并保留 MdInPreContext。
  const nonEmpty = Children.toArray(children).filter((c) => !(typeof c === 'string' && c.trim() === ''));
  const firstEl = nonEmpty.length === 1 && isValidElement(nonEmpty[0]) ? nonEmpty[0] : undefined;
  const codeChild = firstEl && isCodeElement(firstEl) ? firstEl : undefined;
  const rawChildren = (codeChild?.props as { children?: unknown } | undefined)?.children;
  const isFenceCodeBlock = Boolean(codeChild) && (rawChildren === undefined || typeof rawChildren === 'string');

  const clsRaw = (codeChild?.props as { className?: unknown } | undefined)?.className;
  const lang = isFenceCodeBlock ? parseFenceLang(clsRaw) : '';
  const isDiff = lang.toLowerCase() === 'diff';
  const sourceText = isFenceCodeBlock && typeof rawChildren === 'string' ? rawChildren : '';
  const rawText = useMemo(() => sourceText.replace(/\n$/, ''), [sourceText]);
  const lines = useMemo(() => rawText.split('\n'), [rawText]);

  // 源文本存在未闭合围栏时禁用自动折叠，避免把伪巨型代码块藏进折叠预览
  const canCollapse =
    collapseAllowedRef.current && !sourceUnclosed && threshold > 0 && lines.length > threshold;

  const isStreaming = streaming || sourceUnclosed;
  const htmlInfo = useMemo(() => classifyHtmlFence(rawText, lang, isStreaming), [rawText, lang, isStreaming]);
  const previewable = previewEnabled && htmlInfo.kind !== 'none' && !isDiff;
  const view = manualView ?? (htmlInfo.kind === 'document' ? 'preview' : 'code');
  const showingPreview = previewable && view === 'preview';

  /**
   * 兜底自检（防御纵深，与「围栏形态」无关）：块内容被判为**正文**、且语言不在豁免集时，
   * 降级为细边框文本段落（**只改外观、不改内容**）；磁盘 `.md` 原文由 MdDiskFileContext 跳过。
   */
  const proseFallback = useMemo(
    () => (diskFile ? false : shouldRenderCodeBlockAsProse(rawText, lang)),
    [diskFile, rawText, lang],
  );
  const isMermaid = lang.toLowerCase() === 'mermaid' && Boolean(rawText);
  const shouldHighlight =
    isFenceCodeBlock && Boolean(rawText.trim()) && !proseFallback && !isMermaid && !showingPreview && !isDiff;

  const highlightedHtml = useMemo(() => {
    if (!shouldHighlight) return null;
    // 仅实时流式态（streaming）暂停高亮；历史消息或磁盘 `.md` 即使文末含未闭合围栏也保留其余代码块着色。
    return highlightMdCode(sourceText, lang, hljs, {
      streaming,
      limits: MOBILE_MD_HL_LIMITS,
    }).html;
  }, [shouldHighlight, sourceText, lang, streaming]);

  // 非围栏代码块（磁盘 .md 内的原始 HTML <pre>）透传渲染，保留行内路径禁转 chip 语义。
  if (!isFenceCodeBlock) {
    return (
      <pre {...preProps}>
        <MdInPreContext.Provider value={true}>{children}</MdInPreContext.Provider>
      </pre>
    );
  }

  // 空代码块没有可读内容，直接隐藏（引擎裸 ``` 工具噪音的兜底）
  if (!rawText.trim()) return null;

  // 兜底降级：细边框文本段落（保留全部内容与行号，只换外观）。
  // 不做 mermaid/html 预览 —— 已被判定为正文的块不该再走图表或预览通道。
  if (proseFallback) {
    return (
      <div
        data-md-prose-fallback=""
        className="my-2 pl-3 text-[13px] leading-relaxed"
        style={{ borderLeft: '2px solid var(--line)', color: 'var(--ink-soft)' }}
      >
        {rawText.split('\n').map((line, index) => (
          <p key={index} className="whitespace-pre-wrap">
            {line || '\u00a0'}
          </p>
        ))}
      </div>
    );
  }

  // mermaid 围栏走图表渲染（解析失败/流式半截在组件内回退源码）
  if (isMermaid) return <MdMermaid code={rawText} />;

  // HTML 预览态：整块换成预览卡片（卡片头部自带「切源码」图标按钮）
  if (showingPreview) {
    return (
      <MdHtmlPreview
        rawText={rawText}
        info={htmlInfo}
        streaming={isStreaming}
        onShowSource={() => setManualView('code')}
      />
    );
  }

  const copy = (e: React.MouseEvent): void => {
    e.stopPropagation();
    const text = preRef.current?.textContent ?? rawText;
    if (!text) return;
    void copyToClipboard(text);
  };

  const codeBody: ReactNode =
    isDiff && rawText
      ? lines.map((line, index) => (
          <Fragment key={index}>
            <span className={diffLineClass(line)}>{line}</span>
            {index < lines.length - 1 ? '\n' : ''}
          </Fragment>
        ))
      : highlightedHtml !== null && codeChild
        ? cloneElement(
            codeChild,
            undefined,
            <span className="hljs" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />,
          )
        : children;

  return (
    <div className={`md-code-block${canCollapse ? ' can-collapse' : ''}`}>
      <div
        className="flex items-center gap-2 rounded-t-lg border border-b-0 px-3 py-1"
        style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
      >
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          {lang || t('codeBlock')}
        </span>
        {previewable && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              haptics.impact('light');
              setManualView('preview');
            }}
            title={t('htmlPreviewShowPreview')}
            aria-label={t('htmlPreviewShowPreview')}
            className="flex shrink-0 items-center rounded-md p-1 transition active:scale-95"
            style={{ color: 'var(--ink-faint)' }}
          >
            <Eye size={12} />
          </button>
        )}
        {canCollapse && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              haptics.impact('light');
              setExpanded((v) => !v);
            }}
            title={expanded ? t('codeCollapse') : t('codeExpand')}
            className="flex shrink-0 items-center rounded-md p-1 transition active:scale-95"
            style={{ color: 'var(--ink-faint)' }}
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        )}
        <button
          type="button"
          onClick={copy}
          title={isCopied() ? t('copied') : t('copyCode')}
          className="flex shrink-0 items-center rounded-md p-1 transition active:scale-95"
          style={{ color: isCopied() ? 'var(--ok)' : 'var(--ink-faint)' }}
        >
          {isCopied() ? <Check size={12} style={{ color: 'var(--ok)' }} /> : <Copy size={12} />}
        </button>
      </div>
      <pre
        ref={preRef}
        style={canCollapse && !expanded ? { maxHeight: codeCollapseMaxHeight(threshold), overflowY: 'hidden' } : undefined}
      >
        <MdInPreContext.Provider value={true}>{codeBody}</MdInPreContext.Provider>
      </pre>
      {canCollapse && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            haptics.impact('light');
            setExpanded((v) => !v);
          }}
          className="flex w-full items-center justify-center gap-1 rounded-b-lg border border-t-0 px-3 py-1 text-[11px] transition active:opacity-70"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-faint)' }}
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? t('codeCollapse') : t('codeMoreLines', { n: lines.length - threshold })}
        </button>
      )}
    </div>
  );
}
