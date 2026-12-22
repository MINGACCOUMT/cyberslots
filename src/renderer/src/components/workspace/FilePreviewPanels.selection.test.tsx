// @vitest-environment jsdom
/**
 * Markdown 预览选区回归：渲染文本无法 indexOf 回原文时，仍须用 AST source position
 * 映射真实行号；同文件同假性行号、不同正文的两次添加不得被去重吞掉。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isCodeSelection } from '@shared/selectionChips';
import type { CodeSelection, SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { MdSelectionArea } from './FilePreviewPanels';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));
vi.mock('mermaid', () => ({ default: mermaidMock }));

const SID = 's-md-selection-source-lines';
const DOC = [
  '# Markdown 选区复现',
  '',
  '### A 第一段',
  '',
  'A 段说明。',
  '',
  '| 列一 | 列二 |',
  '| --- | --- |',
  '| A1 | A2 |',
  '',
  'A 段影响。',
  '',
  '### B 第二段',
  '',
  'B 段说明，包含 `code`。',
  '',
  '### C 第三段',
  '',
  'C 段说明，包含 `code`。',
].join('\n');

const session: SessionMeta = {
  id: SID,
  engine: 'codex',
  title: SID,
  cwd: '/repo',
  workspaceRoots: ['/repo'],
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
};

describe('MdSelectionArea 源码行号与连续选区添加', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    mermaidMock.initialize.mockReset();
    mermaidMock.parse.mockReset();
    mermaidMock.render.mockReset();
    (window as unknown as { cyberslots: unknown }).cyberslots = {};
    useChatStore.setState({ activeSessionId: SID, sessions: [session], selections: { [SID]: [] } });
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { bottom: 20, right: 100 },
    ] as unknown as DOMRectList);
  });

  afterEach(async () => {
    if (root) {
      const current = root;
      root = null;
      await act(async () => current.unmount());
    }
    host?.remove();
    host = null;
    window.getSelection()?.removeAllRanges();
    useChatStore.setState({ selections: {} });
    vi.restoreAllMocks();
  });

  function elementWithText(selector: string, text: string): HTMLElement {
    const element = Array.from(host!.querySelectorAll<HTMLElement>(selector))
      .find((candidate) => candidate.textContent === text);
    if (!element) throw new Error(`未找到元素 ${selector}: ${text}`);
    return element;
  }

  function addButton(): HTMLButtonElement {
    const button = Array.from(host!.querySelectorAll('button'))
      .find((candidate) => candidate.textContent?.includes('addToChat'));
    if (!button) throw new Error('Add to chat 按钮未出现');
    return button as HTMLButtonElement;
  }

  function showSelection(range: Range, eventTarget: Element): void {
    const selection = window.getSelection()!;
    act(() => {
      selection.removeAllRanges();
      selection.addRange(range);
      eventTarget.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
  }

  function selectAndShow(start: HTMLElement, end: HTMLElement): void {
    const range = document.createRange();
    range.setStart(start.firstChild!, 0);
    range.setEnd(end, end.childNodes.length);
    showSelection(range, end);
  }

  function selectOffsetsAndShow(element: HTMLElement, start: number, end: number): void {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) textNodes.push(node as Text);
    const locate = (target: number, edge: 'start' | 'end'): { node: Text; offset: number } => {
      let cursor = 0;
      for (const node of textNodes) {
        const nodeEnd = cursor + node.data.length;
        if (target < nodeEnd || (edge === 'end' && target === nodeEnd)) return { node, offset: target - cursor };
        cursor = nodeEnd;
      }
      const last = textNodes[textNodes.length - 1];
      if (!last) throw new Error('目标元素没有文本节点');
      return { node: last, offset: last.data.length };
    };
    const startPoint = locate(start, 'start');
    const endPoint = locate(end, 'end');
    const range = document.createRange();
    range.setStart(startPoint.node, startPoint.offset);
    range.setEnd(endPoint.node, endPoint.offset);
    showSelection(range, element);
  }

  async function renderMarkdown(doc: string): Promise<void> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MdSelectionArea
          text={doc}
          path="/repo/repro.md"
          fileName="repro.md"
          ext="md"
          sessionId={SID}
          addSelection={(sessionId, selection) => useChatStore.getState().addSelection(sessionId, selection)}
          t={(key) => key}
        />,
      );
    });
  }

  function clickAdd(): void {
    act(() => addButton().click());
  }

  it('连续添加渲染行数相同但正文不同的两段，保留各自真实行号与快照', async () => {
    await renderMarkdown(DOC);

    selectAndShow(
      elementWithText('h3', 'A 第一段'),
      elementWithText('p', 'A 段影响。'),
    );
    expect(addButton().textContent).toContain('L3-11');
    clickAdd();

    selectAndShow(
      elementWithText('h3', 'B 第二段'),
      elementWithText('p', 'C 段说明，包含 code。'),
    );
    expect(addButton().textContent).toContain('L13-19');
    clickAdd();

    const selections = (useChatStore.getState().selections[SID] ?? []).filter(isCodeSelection);
    expect(selections).toHaveLength(2);
    expect(selections[0]).toMatchObject({ startLine: 3, endLine: 11 });
    expect(selections[1]).toMatchObject({ startLine: 13, endLine: 19 });
    expect(selections[0]?.text).toContain('A 第一段');
    expect(selections[0]?.text).toContain('A 段影响。');
    expect(selections[1]?.text).toContain('B 第二段');
    expect(selections[1]?.text).toContain('C 段说明');
    expect(selections[1]?.text).not.toBe(selections[0]?.text);
  });

  it('软换行段落只选第二行时映射到该源码行', async () => {
    await renderMarkdown('line one\nline two');
    const paragraph = elementWithText('p', 'line one\nline two');
    expect(paragraph.innerHTML).toContain('data-md-source-start="2"');
    selectOffsetsAndShow(paragraph, 'line one\n'.length, paragraph.textContent!.length);
    expect(addButton().textContent).toContain('L2');
  });

  it('普通围栏代码只选中间一行时不包含 fence 行', async () => {
    await renderMarkdown([
      '```ts',
      'const first = 1;',
      'const second = 2;',
      'const third = 3;',
      '```',
    ].join('\n'));
    const code = host!.querySelector<HTMLElement>('.md-code-block code')!;
    const target = 'const second = 2;';
    const start = code.textContent!.indexOf(target);
    selectOffsetsAndShow(code, start, start + target.length);
    expect(addButton().textContent).toContain('L3');
  });

  it('独立块公式保留整个公式块的源码行号', async () => {
    await renderMarkdown(['$$', 'E=mc^2', '$$'].join('\n'));
    const math = host!.querySelector<HTMLElement>('.katex-display')!;
    expect(math).toBeTruthy();
    const range = document.createRange();
    range.selectNodeContents(math);
    showSelection(range, math);
    expect(addButton().textContent).toContain('L1-3');
  });

  it('diff 围栏保留选区能力并映射到变更行', async () => {
    await renderMarkdown(['```diff', ' context', '+added', '-removed', '```'].join('\n'));
    const pre = host!.querySelector<HTMLElement>('.md-code-block pre')!;
    const target = '+added';
    const start = pre.textContent!.indexOf(target);
    selectOffsetsAndShow(pre, start, start + target.length);
    expect(addButton().textContent).toContain('L3');
  });

  it('按钮已显示后越界拖选仍钳制到正文而非浮动按钮', async () => {
    await renderMarkdown(DOC);
    selectAndShow(elementWithText('h3', 'A 第一段'), elementWithText('p', 'A 段影响。'));
    expect(addButton().textContent).toContain('L3-11');

    const start = elementWithText('h3', 'B 第二段');
    const range = document.createRange();
    range.setStart(start.firstChild!, 0);
    range.setEnd(document.body, document.body.childNodes.length);
    showSelection(range, start);
    expect(addButton().textContent).toContain('L13-19');
  });

  it.each([
    {
      name: '块引用',
      lines: ['> ```ts', '> const a = 1;', '> const b = 2;', '> ```'],
      target: 'const b = 2;',
      expectedLine: 3,
    },
    {
      name: '缩进列表',
      lines: ['1. item', '', '    ```ts', '    const d = 4;', '    const e = 5;', '    ```'],
      target: 'const e = 5;',
      expectedLine: 5,
    },
    {
      name: '列表标记同行',
      lines: ['- ```ts', '  const d = 4;', '  const e = 5;', '  ```'],
      target: 'const e = 5;',
      expectedLine: 3,
    },
  ])('$name 中的围栏代码仍映射真实源码行', async ({ lines, target, expectedLine }) => {
    await renderMarkdown(lines.join('\n'));
    const code = host!.querySelector<HTMLElement>('.md-code-block code')!;
    const start = code.textContent!.indexOf(target);
    selectOffsetsAndShow(code, start, start + target.length);
    expect(addButton().textContent).toContain(`L${expectedLine}`);
  });

  it('未闭合四反引号围栏不会把三反引号正文误判为闭合行', async () => {
    await renderMarkdown(['````md', 'text', '```'].join('\n'));
    const code = host!.querySelector<HTMLElement>('.md-code-block code')!;
    const target = '```';
    const start = code.textContent!.lastIndexOf(target);
    selectOffsetsAndShow(code, start, start + target.length);
    expect(addButton().textContent).toContain('L3');
  });

  it('math 围栏只记录公式内容行，不包含围栏标记', async () => {
    await renderMarkdown(['```math', 'E=mc^2', '```'].join('\n'));
    const math = host!.querySelector<HTMLElement>('.katex-display')!;
    const range = document.createRange();
    range.selectNodeContents(math);
    showSelection(range, math);
    expect(addButton().textContent).toContain('L2');
  });

  it('逐行文本节点的首尾边界映射到实际选中文本一侧', async () => {
    await renderMarkdown('line one\nline two');
    const first = host!.querySelector<HTMLElement>('p span[data-md-source-start="1"]')!;
    const second = host!.querySelector<HTMLElement>('p span[data-md-source-start="2"]')!;
    const range = document.createRange();
    range.setStart(first.firstChild!, first.textContent!.length);
    range.setEnd(second.firstChild!, second.textContent!.length);
    showSelection(range, second);
    expect(addButton().textContent).toContain('L2');

    const reverseBoundary = document.createRange();
    reverseBoundary.setStart(first.firstChild!, 0);
    reverseBoundary.setEnd(second.firstChild!, 0);
    showSelection(reverseBoundary, second);
    expect(addButton().textContent).toContain('L1');
  });

  it('普通段落下一段 offset 0 的结束端点不扩大行号与快照', async () => {
    await renderMarkdown('first paragraph\n\nsecond paragraph');
    const first = elementWithText('p', 'first paragraph');
    const second = elementWithText('p', 'second paragraph');
    const range = document.createRange();
    range.setStart(first.firstChild!, 0);
    range.setEnd(second.firstChild!, 0);
    showSelection(range, second);
    expect(addButton().textContent).toContain('L1');
    clickAdd();
    const selections = (useChatStore.getState().selections[SID] ?? []).filter(isCodeSelection);
    expect(selections).toHaveLength(1);
    expect(selections[0]).toMatchObject({ startLine: 1, endLine: 1, text: 'first paragraph' });
  });

  it.each([
    { name: '四空格缩进正文', lines: ['```md', 'text', '    ```'], target: '```', expectedLine: 3 },
    { name: '根级块引用符正文', lines: ['```md', 'text', '> ```'], target: '> ```', expectedLine: 3 },
    { name: '合法三空格闭合', lines: ['```md', 'text', '   ```'], target: 'text', expectedLine: 2 },
  ])('$name 不误判闭合围栏', async ({ lines, target, expectedLine }) => {
    await renderMarkdown(lines.join('\n'));
    const code = host!.querySelector<HTMLElement>('.md-code-block code')!;
    const start = code.textContent!.lastIndexOf(target);
    selectOffsetsAndShow(code, start, start + target.length);
    expect(addButton().textContent).toContain(`L${expectedLine}`);
  });

  it('Mermaid 失败降级源码保留逐行选区', async () => {
    mermaidMock.parse.mockRejectedValue(new Error('invalid mermaid'));
    await renderMarkdown(['```mermaid', 'invalid %%%', 'still invalid %%%', '```'].join('\n'));
    await act(async () => {});
    const pre = host!.querySelector<HTMLElement>('.md-mermaid-failed pre')!;
    expect(pre).toBeTruthy();
    const target = 'still invalid %%%';
    const start = pre.textContent!.indexOf(target);
    selectOffsetsAndShow(pre, start, start + target.length);
    expect(addButton().textContent).toContain('L3');
  });

  it('图片加载失败的可见 alt 保留图片自身源码行', async () => {
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      attachmentDataUrl: vi.fn(async () => null),
    };
    await renderMarkdown('<div>\n<img src="missing.png" alt="fallback label" />\n</div>');
    await act(async () => {});
    const fallback = elementWithText('span', 'fallback label');
    selectOffsetsAndShow(fallback, 0, fallback.textContent!.length);
    expect(addButton().textContent).toContain('L2');
  });

  it('同文件同行号但正文不同的代码选区不去重，真正相同的快照仍去重', () => {
    const first: CodeSelection = {
      id: 'selection-a',
      path: '/repo/repro.md',
      fileName: 'repro.md',
      ext: 'md',
      startLine: 1,
      endLine: 4,
      text: 'A 段正文',
    };
    const second = { ...first, id: 'selection-b', text: 'B-C 段正文' };

    useChatStore.getState().addSelection(SID, first);
    useChatStore.getState().addSelection(SID, second);
    expect(useChatStore.getState().selections[SID]).toHaveLength(2);

    useChatStore.getState().addSelection(SID, { ...second, id: 'selection-b-duplicate' });
    expect(useChatStore.getState().selections[SID]).toHaveLength(2);
  });
});
