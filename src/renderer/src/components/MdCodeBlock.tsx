/**
 * MdPre — markdown 围栏代码块：语言解析与语法高亮（@shared/mdCodeHighlight）+
 * 顶部语言标签 + 一键复制 + 长代码折叠 + diff 行着色 + mermaid/html 分流。
 * 复制内容取 pre.textContent（对语法高亮与 diff 行着色同样成立）。
 * 供 MdRender 的 ReactMarkdown `pre` 覆写使用；结构样式见 index.css 的 .md-code-block。
 */

import {
  Children,
  cloneElement,
  createContext,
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
import hljs from 'highlight.js';
import { Check, ChevronDown, ChevronUp, Copy, Eye } from 'lucide-react';
import { useT } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useChatStore } from '../store/chatStore';
import { classifyHtmlFence } from '@shared/htmlPreview';
import { DESKTOP_MD_HL_LIMITS, highlightMdCode, parseFenceLang } from '@shared/mdCodeHighlight';
import { codeCollapseMaxHeight, shouldRenderCodeBlockAsProse } from '@shared/mdFence';
import MdMermaid from './MdMermaid';
import { IconButton } from './IconButton';
import MdHtmlPreview from './MdHtmlPreview';
import { MdDiskFileContext, MdFenceUnclosedContext, MdStreamingContext } from '../mdFence';

/** true = 当前 code 组件渲染发生在 MdPre（块级围栏）内部。react-markdown v9
 *  的 code 覆写收不到行内/块级标记，className 也不可靠（裸 ``` 围栏没有
 *  language- 前缀），块级判定只能由本 context 权威下发 —— 行内 code 永远
 *  不会出现在 pre 内。MessageItem 的 MdCode 消费。 */
export const MdInPreContext = createContext(false);

function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return 'md-diff-hunk';
  if (line.startsWith('+')) return 'md-diff-add';
  if (line.startsWith('-')) return 'md-diff-del';
  return '';
}

/** 识别 code 子元素：兼顾原位 `<code>`、ReactMarkdown `node.tagName === 'code'` 及直传 `MdCode` 组件。 */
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
  // 复制反馈统一走 useCopyFeedback（成功才变对勾、定时器随卸载清理）。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const [expanded, setExpanded] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const threshold = useChatStore((s) => s.settings?.codeCollapseThreshold ?? 20);
  const sourceUnclosed = useContext(MdFenceUnclosedContext);
  const streamingCtx = useContext(MdStreamingContext);
  const previewEnabled = useChatStore((s) => s.settings?.htmlPreviewEnabled ?? true);
  const diskFile = useContext(MdDiskFileContext);
  const [manualView, setManualView] = useState<'preview' | 'code' | null>(null);

  // 过滤纯空白文本节点（如格式化 HTML `<pre>\n  <code>x</code>\n</pre>`）；
  // 仅当唯一非空子元素是 `code` 且其 children 为 string | undefined 时走围栏代码卡，
  // 其余原始 HTML `<pre>`（如 `<pre><code><span>…</span></code></pre>` 或 `<pre>纯文本</pre>`）
  // 透传原生 `<pre>` 并保留 MdInPreContext，避免磁盘文件预览里的安全 HTML `<pre>` 消失。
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

  // 源文本存在未闭合围栏时，本消息会出现吞掉后续正文的伪巨型代码块
  // （阈值「失效」假象的根源）—— 禁用自动折叠，别把正文藏进折叠预览。
  const canCollapse = !sourceUnclosed && threshold > 0 && lines.length > threshold;
  // 消息级流式标志（MdStreamingContext）优先，其次看源文本围栏是否闭合；
  // HTML 预览据此区分「流式半截（脚本必禁）」与「收尾（可交互）」。
  const streaming = streamingCtx || sourceUnclosed;
  const info = useMemo(() => classifyHtmlFence(rawText, lang, streaming), [rawText, lang, streaming]);
  const previewable = previewEnabled && info.kind !== 'none' && !isDiff;
  const defaultView = info.kind === 'document' ? 'preview' : 'code';
  const showingPreview = previewable && (manualView ?? defaultView) === 'preview';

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
    // 仅消息级实时流式态（streamingCtx）限制高亮熔断；已完成消息或磁盘 `.md` 即使含未闭合围栏也照常着色其它已闭合代码块。
    return highlightMdCode(sourceText, lang, hljs, {
      streaming: streamingCtx,
      limits: DESKTOP_MD_HL_LIMITS,
    }).html;
  }, [shouldHighlight, sourceText, lang, streamingCtx]);

  // 非围栏代码块（磁盘 .md 内的原始 HTML <pre>）透传渲染，保留行内路径禁转 chip 语义。
  if (!isFenceCodeBlock) {
    return (
      <pre {...preProps}>
        <MdInPreContext.Provider value={true}>{children}</MdInPreContext.Provider>
      </pre>
    );
  }

  // 空代码块没有可读内容，直接隐藏（引擎裸 ``` 工具噪音的兜底）。
  if (!rawText.trim()) return null;

  // 兜底降级：细边框文本段落（保留全部内容与行号，只换外观）。
  // 不做 mermaid/html 预览 —— 已被判定为正文的块不该再走图表或预览通道。
  if (proseFallback) {
    return (
      <div
        data-md-prose-fallback=""
        className="my-2 border-l-2 border-line pl-3 text-[13px] leading-relaxed text-ink-soft"
      >
        {rawText.split('\n').map((line, index) => (
          <p key={index} className="whitespace-pre-wrap">
            {line || '\u00a0'}
          </p>
        ))}
      </div>
    );
  }

  // mermaid 围栏走图表渲染（解析失败/流式半截在组件内回退源码，流式期防抖渲染）
  if (isMermaid) return <MdMermaid code={rawText} streaming={streaming} fallbackPreProps={preProps} />;

  // HTML 围栏预览态：整体替换代码块（用户点「查看源码」切回代码态）。
  // 默认视图 = 完整文档进预览、片段留在代码态；manualView 一旦被点过就永久尊重。
  if (showingPreview) {
    return (
      <MdHtmlPreview
        rawText={rawText}
        info={info}
        streaming={streaming}
        onShowSource={() => setManualView('code')}
      />
    );
  }

  const copy = (): void => {
    const text = preRef.current?.textContent ?? '';
    if (!text) return;
    void copyText(text);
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
      <div className="flex items-center gap-2 rounded-t-lg border border-b-0 border-line bg-bg-panel px-3 py-1">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4 text-ink-faint">{lang || t('codeBlock')}</span>
        {previewable && (
          <IconButton
            bare
            label={t('htmlPreviewShowPreview')}
            onClick={() => setManualView('preview')}
            className="flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <Eye size={12} />
          </IconButton>
        )}
        {canCollapse && (
          <IconButton
            bare
            label={expanded ? t('codeCollapse') : t('codeExpand')}
            onClick={() => setExpanded((v) => !v)}
            className="flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </IconButton>
        )}
        <IconButton
          bare
          label={isCopied() ? t('copied') : t('copyCode')}
          onClick={copy}
          className="flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {isCopied() ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
        </IconButton>
      </div>
      <pre
        {...preProps}
        ref={preRef}
        style={canCollapse && !expanded ? { maxHeight: codeCollapseMaxHeight(threshold), overflowY: 'hidden' } : undefined}
      >
        <MdInPreContext.Provider value={true}>{codeBody}</MdInPreContext.Provider>
      </pre>
      {canCollapse && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-center gap-1 rounded-b-lg border border-t-0 border-line bg-bg-panel px-3 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? t('codeCollapse') : t('codeMoreLines', { n: lines.length - threshold })}
        </button>
      )}
    </div>
  );
}
