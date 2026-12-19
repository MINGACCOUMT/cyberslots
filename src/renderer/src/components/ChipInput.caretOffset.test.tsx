// @vitest-environment jsdom
/**
 * caretTextOffset —— 「放大输入框」的落点搬运契约（桌面）：
 * 打开大输入框时应跟随原输入框的光标，无可用落点才落末尾。本用例锁住三件事：
 *  ① 偏移在「排除胶囊文本」的纯文本坐标系里（与 Composer value 同坐标系）；
 *  ② `<br>` 换行按 serialize 口径算 1 个 '\n'（逐字符累加的错法会算错）；
 *  ③ 纯读取 —— 调用后用户选区原样保留。
 * 外加 lastRange 退化路径（焦点移去外部后仍能取到落点）与「无落点 = null」。
 */

import { act, createRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChipInput, { type ChipInputHandle } from './ChipInput';

const FILE_PATH = 'C:\\proj\\src\\foo.ts';

interface Harness {
  container: HTMLDivElement;
  root: Root;
  ref: RefObject<ChipInputHandle>;
}

function mount(): Harness {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const ref = createRef<ChipInputHandle>();
  act(() => {
    root.render(<ChipInput ref={ref} value="" onChange={() => {}} />);
  });
  return { container, root, ref };
}

function inputEl(h: Harness): HTMLElement {
  return h.container.querySelector<HTMLElement>('[data-composer-input]')!;
}

/** 造 `[text 'a'] [br] [text 'bc'] [chip foo.ts] [nbsp] [text 'xyz']` 的真实 DOM。 */
function setupChipAndBreak(h: Harness): { tail: Text; xyz: Text } {
  act(() => {
    h.ref.current?.setSegments([
      { type: 'text', text: 'abc' },
      { type: 'file', name: 'foo.ts', path: FILE_PATH },
      { type: 'text', text: ' xyz' },
    ]);
  });
  const el = inputEl(h);
  const head = el.firstChild as Text;
  const tail = head.splitText(1); // 'abc' → 'a' | 'bc'
  // Chromium 在 contenteditable 里用 <br> 表达换行 —— 正是「不能逐字符数」的场景。
  el.insertBefore(document.createElement('br'), tail);
  return { tail, xyz: el.lastChild as Text };
}

function setRange(start: Node, startOffset: number, end?: Node, endOffset?: number): Range {
  const range = document.createRange();
  range.setStart(start, startOffset);
  if (end) range.setEnd(end, endOffset ?? 0);
  else range.collapse(true);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

describe('ChipInput.caretTextOffset', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    window.getSelection()?.removeAllRanges();
  });

  it('含胶囊与 <br>：偏移按 serialize 口径算，且胶囊文本不计入', () => {
    const h = mount();
    const { tail, xyz } = setupChipAndBreak(h);
    const el = inputEl(h);
    // 同一坐标系的真值：完整序列化 = 'a' + '\n' + 'bc' + 'foo.ts(路径)' + ' ' + 'xyz'
    expect(h.ref.current?.getSerializedText().replace(/\u00A0/g, ' ')).toBe(
      `a\nbcfoo.ts(${FILE_PATH}) xyz`,
    );

    // ① chip 前（'bc' 末尾）：前缀 = 'a' + '\n' + 'bc' = 4 字符。
    //    <br> 计 1（按 textContent 数只会得到 3 —— 逐字符累加的错法）。
    setRange(tail, tail.length);
    expect(h.ref.current?.caretTextOffset()).toBe(4);

    // ② chip 之后（'xy' 之后）：前缀 = 'a\nbc' + ' ' + 'xy' = 7，胶囊文本完全不计入。
    setRange(xyz, 2);
    expect(h.ref.current?.caretTextOffset()).toBe(7);

    // ③ 光标落末尾 → 等于 value（排除胶囊文本）的长度。
    const end = document.createRange();
    end.selectNodeContents(el);
    end.collapse(false);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(end);
    //    注意坐标系差异：含胶囊的 getSerializedText 是 34 字符，排除胶囊的坐标
    //    只有 8（'a\nbc xyz'）—— Composer 的 value 用的正是排除口径。
    expect(h.ref.current?.caretTextOffset()).toBe(8);

    act(() => h.root.unmount());
  });

  it('纯读取：跨胶囊的非折叠选区在调用后原样保留', () => {
    const h = mount();
    const { tail, xyz } = setupChipAndBreak(h);
    setRange(tail, tail.length, xyz, 2);
    const sel = window.getSelection()!;
    const before = sel.toString();

    expect(h.ref.current?.caretTextOffset()).toBe(4);
    expect(sel.rangeCount).toBe(1);
    expect(sel.isCollapsed).toBe(false);
    expect(sel.anchorNode).toBe(tail);
    expect(sel.anchorOffset).toBe(tail.length);
    expect(sel.focusNode).toBe(xyz);
    expect(sel.focusOffset).toBe(2);
    expect(sel.toString()).toBe(before);

    act(() => h.root.unmount());
  });

  it('焦点移走后退用记忆的落点（live 选区已离开输入框）', () => {
    const h = mount();
    act(() => h.ref.current?.setPlainText('hello world'));
    const el = inputEl(h);
    const text = el.firstChild as Text;

    // 光标落在 'hello| world'（真实浏览器移动光标会派发 selectionchange）。
    setRange(text, 5);
    document.dispatchEvent(new Event('selectionchange'));
    // 点开「+ 菜单」等外部区域 → 文档选区离开输入框。
    window.getSelection()!.removeAllRanges();
    expect(window.getSelection()!.rangeCount).toBe(0);

    expect(h.ref.current?.caretTextOffset()).toBe(5);

    act(() => h.root.unmount());
  });

  it('既无实时选区又无记忆落点 → null（由调用方兜底到末尾）', () => {
    const h = mount();
    expect(window.getSelection()!.rangeCount).toBe(0);
    expect(h.ref.current?.caretTextOffset()).toBeNull();
    act(() => h.root.unmount());
  });

  it('completeAtMentionSession：清理空文本节点并把光标落入尾随 nbsp 文本节点末尾', () => {
    const h = mount();
    const el = inputEl(h);
    el.textContent = '@@';
    const text = el.firstChild as Text;
    setRange(text, 2);

    const focusSpy = vi.spyOn(el, 'focus');
    let ok = false;
    act(() => {
      ok =
        h.ref.current?.completeAtMentionSession({
          id: 'sl_1',
          targetSessionId: 's2',
          targetTitle: '宣发',
          mode: 'dispatch',
          readScope: 'recent_3',
        }) ?? false;
    });
    expect(ok).toBe(true);
    expect(focusSpy).toHaveBeenCalledTimes(1);

    const children = Array.from(el.childNodes);
    expect(children.some((n) => n.nodeType === Node.TEXT_NODE && !n.nodeValue)).toBe(false);
    expect(children).toHaveLength(2);
    const space = children[1] as Text;
    expect(space.nodeType).toBe(Node.TEXT_NODE);
    expect(space.nodeValue).toBe('\u00A0');

    const sel = window.getSelection()!;
    expect(sel.isCollapsed).toBe(true);
    expect(sel.anchorNode).toBe(space);
    expect(sel.anchorOffset).toBe(1);
    expect(h.ref.current?.caretTextOffset()).toBe(1);

    act(() => h.root.unmount());
  });

  it('completeAtMentionSession：句中替换 @@query 保留前后非空文本且无空文本节点', () => {
    const h = mount();
    const el = inputEl(h);
    el.textContent = '先看 @@xf 再继续';
    const text = el.firstChild as Text;
    setRange(text, 7);

    let ok = false;
    act(() => {
      ok =
        h.ref.current?.completeAtMentionSession({
          id: 'sl_2',
          targetSessionId: 's3',
          targetTitle: '宣发',
          mode: 'read',
          readScope: 'recent_3',
        }) ?? false;
    });
    expect(ok).toBe(true);

    const children = Array.from(el.childNodes);
    expect(children.some((n) => n.nodeType === Node.TEXT_NODE && !n.nodeValue)).toBe(false);
    expect(children[0]?.textContent).toBe('先看 ');
    expect((children[1] as HTMLElement).dataset.slid).toBe('sl_2');
    expect(children[2]?.textContent).toBe('\u00A0');
    expect(children[3]?.textContent).toBe(' 再继续');

    const sel = window.getSelection()!;
    expect(sel.anchorNode).toBe(children[2]);
    expect(sel.anchorOffset).toBe(1);

    act(() => h.root.unmount());
  });

  it('IME 组合态下外部 value 变化不覆盖 DOM，compositionend 后同步最新文本', () => {
    const changes: string[] = [];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const ref = createRef<ChipInputHandle>();
    act(() => {
      root.render(<ChipInput ref={ref} value="" onChange={(v) => changes.push(v)} />);
    });
    const el = container.querySelector<HTMLElement>('[data-composer-input]')!;

    act(() => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.textContent = 'zhuo';
      root.render(<ChipInput ref={ref} value="stale" onChange={(v) => changes.push(v)} />);
    });
    expect(el.textContent).toBe('zhuo');

    act(() => {
      el.textContent = '桌';
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '桌' }));
    });
    expect(changes[changes.length - 1]).toBe('桌');

    act(() => root.unmount());
  });
});
