import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import type { Element, Root, Text } from 'hast';
import type { PluggableList } from 'unified';
import type { VFile } from 'vfile';

import { buildMdFileSanitizeSchema, rehypeCodeContext, remarkMathNormalize } from '@shared/mdPlugins';

/** 桌面端统一 Markdown 插件配置：支持 GFM 表格/删除线/任务列表 + LaTeX 数学公式 ($ / $$)。
 *  严格模式与报错均关闭（strict: false, throwOnError: false），容错渲染非标准公式。
 *  remarkMathNormalize（$$ 提升为 display 块）与 rehypeCodeContext（行内代码拉丁上下文校准）
 *  均为双端唯一真源，见 @shared/mdPlugins。 */
export const defaultRemarkPlugins: PluggableList = [remarkGfm, remarkMath, remarkMathNormalize];

export const defaultRehypePlugins: PluggableList = [
  rehypeCodeContext,
  [rehypeKatex, { strict: false, throwOnError: false }],
];

/** 磁盘 .md 文件预览专用 HTML 清洗 Schema（基于 GitHub defaultSchema + @shared/mdPlugins 单真源）。 */
export const filePreviewSanitizeSchema = buildMdFileSanitizeSchema(defaultSchema);

function sourceLinesOf(node: Element): { startLine: number; endLine: number } | null {
  const startLine = node.position?.start.line;
  const endLine = node.position?.end.line;
  return startLine && endLine ? { startLine, endLine } : null;
}

function sourceLineProperties(startLine: number, endLine: number): Element['properties'] {
  return { 'data-md-source-start': startLine, 'data-md-source-end': endLine };
}

interface CodeContentLines {
  startLine: number;
  endLine: number;
  fenced: boolean;
}

/** pre.position 指向围栏自身而非容器行首，因此块引用/列表无需分别解析前缀。 */
function codeContentLines(pre: Element, source: string, insideContainer: boolean): CodeContentLines | null {
  const outer = sourceLinesOf(pre);
  const code = pre.children.find((child) => child.type === 'element' && child.tagName === 'code');
  if (!outer || code?.type !== 'element') return null;
  let startLine = code.position?.start.line ?? outer.startLine;
  let endLine = code.position?.end.line ?? outer.endLine;
  const startOffset = pre.position?.start.offset;
  const startColumn = pre.position?.start.column ?? 1;
  const openingLineEnd = typeof startOffset === 'number' ? source.indexOf('\n', startOffset) : -1;
  // 根级四空格缩进代码的正文也可以是 ```；只有围栏列或 Markdown 容器内才探测 opening fence。
  const opening = typeof startOffset === 'number' && (startColumn <= 4 || insideContainer)
    ? /^(`{3,}|~{3,})/.exec(source.slice(startOffset, openingLineEnd < 0 ? source.length : openingLineEnd))
    : null;
  const marker = opening?.[1];
  if (marker) {
    startLine = outer.startLine + 1;
    endLine = outer.endLine;
    // remark 已剔除合法 closing fence；闭合块比内容多一行，未闭合块则不多。
    // 用内容行数判断可同时避开容器前缀、非法缩进、根级 '>' 与不同 fence 长度的误判。
    const codeText = code.children.map((child) => child.type === 'text' ? child.value : '').join('');
    const contentLineCount = codeText === ''
      ? 0
      : (codeText.match(/\n/g)?.length ?? 0) + (codeText.endsWith('\n') ? 0 : 1);
    if (outer.endLine - outer.startLine === contentLineCount + 1) endLine -= 1;
  }
  return { startLine, endLine, fenced: Boolean(marker) };
}

function hasClass(element: Element, className: string): boolean {
  const classes = element.properties.className;
  return Array.isArray(classes) && classes.includes(className);
}

function isMathCode(node: Element): boolean {
  return node.tagName === 'code'
    && (hasClass(node, 'language-math') || hasClass(node, 'math-display') || hasClass(node, 'math-inline'));
}

/** rehype-katex 会用无 position 的新节点替换 math；先在替换范围外保留源码位置容器。 */
function rehypeFilePreviewMathSource() {
  return (tree: Root, file: VFile): void => {
    const source = String(file.value);
    const visit = (node: Root | Element, insideContainer = false): void => {
      const childContainer = insideContainer
        || (node.type === 'element' && (node.tagName === 'blockquote' || node.tagName === 'li'));
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index];
        if (child?.type !== 'element') continue;
        const onlyChild = child.children.length === 1 ? child.children[0] : undefined;
        if (child.tagName === 'pre' && onlyChild?.type === 'element' && hasClass(onlyChild, 'language-math')) {
          const lines = sourceLinesOf(child);
          if (lines) {
            const properties = sourceLineProperties(lines.startLine, lines.endLine);
            const content = codeContentLines(child, source, childContainer);
            if (content?.fenced) {
              properties['data-md-content-start'] = content.startLine;
              properties['data-md-content-end'] = content.endLine;
            }
            node.children.splice(index, 1, {
              type: 'element',
              tagName: 'div',
              properties,
              children: [child],
            });
          }
          continue;
        }
        if (isMathCode(child)) {
          const parentLines = node.type === 'element' && node.tagName === 'pre' ? sourceLinesOf(node) : null;
          const lines = sourceLinesOf(child) ?? parentLines;
          if (lines) {
            node.children.splice(index, 1, {
              type: 'element',
              tagName: 'span',
              properties: sourceLineProperties(lines.startLine, lines.endLine),
              children: [child],
            });
          }
          continue;
        }
        visit(child, childContainer);
      }
    };
    visit(tree);
  };
}

function textSourceSpans(node: Text, parent: Element): Element[] | null {
  // 围栏代码必须保留字符串子节点，供 MdPre 识别语言与原始代码；代码行号由 pre 的内容范围处理。
  if (parent.tagName === 'code' || !node.value.trim()) return null;
  const lines = node.position && { startLine: node.position.start.line, endLine: node.position.end.line };
  if (!lines) return null;
  const parentLines = sourceLinesOf(parent);
  const multiline = node.value.includes('\n');
  const needsOwnPosition = parent.tagName === 'a'
    || lines.startLine !== parentLines?.startLine
    || lines.endLine !== parentLines?.endLine;
  if (!multiline && !needsOwnPosition) return null;
  if (!multiline) {
    return [{
      type: 'element',
      tagName: 'span',
      properties: sourceLineProperties(lines.startLine, lines.endLine),
      children: [{ type: 'text', value: node.value }],
    }];
  }
  const parts = node.value.match(/[^\n]*\n|[^\n]+/g) ?? [];
  let line = lines.startLine;
  return parts.map((part): Element => {
    const span: Element = {
      type: 'element',
      tagName: 'span',
      properties: sourceLineProperties(line, line),
      children: [{ type: 'text', value: part }],
    };
    line += (part.match(/\n/g)?.length ?? 0);
    return span;
  });
}

/** 把解析器自带的 source position 投到真实 DOM，供文件预览选区映射源码行号。
 *  在 sanitize 之后写入，原文里的同名 data 属性无法伪造行号。 */
function rehypeFilePreviewSourceLines() {
  return (tree: Root, file: VFile): void => {
    const source = String(file.value);
    const visit = (node: Root | Element, insideContainer = false): void => {
      const childContainer = insideContainer
        || (node.type === 'element' && (node.tagName === 'blockquote' || node.tagName === 'li'));
      if (node.type === 'element') {
        const lines = sourceLinesOf(node);
        if (lines) Object.assign(node.properties, sourceLineProperties(lines.startLine, lines.endLine));
        if (node.tagName === 'pre') {
          const content = codeContentLines(node, source, childContainer);
          if (content) {
            node.properties['data-md-content-start'] = content.startLine;
            node.properties['data-md-content-end'] = content.endLine;
          }
        }
      }
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index];
        if (child?.type === 'element') visit(child, childContainer);
        else if (child?.type === 'text' && node.type === 'element') {
          const spans = textSourceSpans(child, node);
          if (spans) {
            node.children.splice(index, 1, ...spans);
            index += spans.length - 1;
          }
        }
      }
    };
    visit(tree);
  };
}

/** 磁盘 .md 文件预览专用 rehype 管线：先解析内嵌 HTML（rehype-raw），再严格清洗（rehype-sanitize），
 *  保留 KaTeX 替换所需的源码位置，执行行内代码上下文与 KaTeX 渲染，最后标记选区消费的真实行号。 */
export const filePreviewRehypePlugins: PluggableList = [
  rehypeRaw,
  [rehypeSanitize, filePreviewSanitizeSchema],
  rehypeFilePreviewMathSource,
  ...defaultRehypePlugins,
  rehypeFilePreviewSourceLines,
];

/** react-markdown v9 的 href 变换：放行 file:/自定义协议与 Windows 盘符，
 *  清空 javascript:/vbscript:/data:；与 MdLink 共用 shared 单实现。 */
export { markdownUrlTransform } from '@shared/localLinks';
