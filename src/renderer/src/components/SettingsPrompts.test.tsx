// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptItem, PromptSaveInput } from '@shared/prompts';
import { usePromptsStore } from '../store/promptsStore';
import { SettingsPromptsSection } from './SettingsPrompts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeItem(overrides: Partial<PromptItem> & Pick<PromptItem, 'id' | 'title' | 'content'>): PromptItem {
  return {
    tags: [],
    pinned: false,
    usageCount: 0,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  usePromptsStore.setState({
    items: [makeItem({ id: 'existing', title: '已有提示词', content: '已有正文' })],
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    filePath: '',
  });
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

describe('SettingsPromptsSection', () => {
  it('新增项插入首位时只为行背景做过渡，不让新出现的分隔线从文字色渐隐', async () => {
    const promptsSave = vi.fn(async (input: PromptSaveInput) =>
      makeItem({ id: 'created', title: input.title, content: input.content, updatedAt: 200 }),
    );
    vi.stubGlobal('cyberslots', { promptsSave });

    act(() => {
      root.render(<SettingsPromptsSection />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await usePromptsStore.getState().save({ title: '新增提示词', content: '新增正文' });
    });

    const list = container.querySelector<HTMLElement>('.divide-y');
    expect(list).not.toBeNull();
    const rows = Array.from(list!.children) as HTMLElement[];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('新增提示词');
    expect(rows[1]!.textContent).toContain('已有提示词');
    expect(rows[1]!.className).toContain('transition-[background-color]');
    expect(rows[1]!.className).not.toContain('transition-colors');
  });

  it('置顶组可从手柄拖拽换位，并复用 reorderPinned 一次性提交', async () => {
    const reorderPinned = vi.fn(async (_ids: string[]) => []);
    usePromptsStore.setState({
      items: [
        makeItem({ id: 'p1', title: '第一条', content: '一', pinned: true, sortOrder: 0 }),
        makeItem({ id: 'p2', title: '第二条', content: '二', pinned: true, sortOrder: 1 }),
      ],
      loaded: true,
      hydrate: vi.fn(async () => {}),
      loadInfo: vi.fn(async () => {}),
      reorderPinned,
    });

    act(() => {
      root.render(<SettingsPromptsSection />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const list = container.querySelector<HTMLElement>('.divide-y')!;
    const rows = Array.from(list.children) as HTMLElement[];
    rows.forEach((row, index) => {
      Object.defineProperty(row, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: index * 60, height: 60 }),
      });
    });
    const handle = container.querySelector<HTMLElement>('[data-testid="prompt-drag-handle"]')!;
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(dragStart, 'dataTransfer', { value: dataTransfer });
    await act(async () => {
      handle.dispatchEvent(dragStart);
    });

    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperties(drop, {
      dataTransfer: { value: dataTransfer },
      clientY: { value: 125 },
    });
    await act(async () => {
      list.dispatchEvent(drop);
    });

    expect(reorderPinned).toHaveBeenCalledTimes(1);
    expect(reorderPinned).toHaveBeenCalledWith(['p2', 'p1']);
  });
});
