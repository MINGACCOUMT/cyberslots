// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptItem } from '@shared/prompts';
import { usePromptsStore } from '../../store/promptsStore';
import { PromptPickerPopover } from './PromptPickerPopover';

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
    items: [],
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

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('PromptPickerPopover', () => {
  it('filters by search/tag and records use only when onInsert succeeds', async () => {
    const items = [
      makeItem({ id: 'p1', title: '代码评审', content: '请审阅改动', tags: ['评审'], pinned: true }),
      makeItem({ id: 'p2', title: '定位根因', content: '先不要改代码', tags: ['调试'] }),
    ];
    const recordUse = vi.fn().mockResolvedValue(undefined);
    usePromptsStore.setState({ items, loaded: true, recordUse });

    const onInsert = vi.fn().mockReturnValue(true);
    const onOpenChange = vi.fn();
    const anchorRef = createRef<HTMLButtonElement>();
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    (anchorRef as { current: HTMLButtonElement | null }).current = btn;

    act(() => {
      root.render(
        <PromptPickerPopover
          open
          onOpenChange={onOpenChange}
          anchorRef={anchorRef}
          onInsert={onInsert}
          onCreateNew={vi.fn()}
          onEdit={vi.fn()}
          onManage={vi.fn()}
        />,
      );
    });
    await flush();

    const search = document.body.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(search, '根因');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const filtered = document.body.querySelectorAll<HTMLButtonElement>('[data-testid="prompt-picker-row"]');
    expect(filtered).toHaveLength(1);

    await act(async () => {
      filtered[0]!.click();
    });
    await flush();

    expect(onInsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'p2' }));
    expect(recordUse).toHaveBeenCalledWith('p2');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // If insertion is blocked (returns false), recordUse must not fire
    recordUse.mockClear();
    onInsert.mockReturnValue(false);
    await act(async () => {
      filtered[0]!.click();
    });
    await flush();
    expect(recordUse).not.toHaveBeenCalled();
    btn.remove();
  });

  it('shows localized error and retry button when loading fails', async () => {
    const hydrate = vi.fn().mockResolvedValue(undefined);
    usePromptsStore.setState({ items: [], loaded: false, loading: false, error: 'corrupt_file', hydrate });

    const anchorRef = createRef<HTMLButtonElement>();
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    (anchorRef as { current: HTMLButtonElement | null }).current = btn;

    act(() => {
      root.render(
        <PromptPickerPopover
          open
          onOpenChange={vi.fn()}
          anchorRef={anchorRef}
          onInsert={() => true}
          onCreateNew={vi.fn()}
          onEdit={vi.fn()}
          onManage={vi.fn()}
        />,
      );
    });
    await flush();

    const retryBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      /^(重试|Retry)$/.test((b.textContent ?? '').trim()),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    expect(hydrate).toHaveBeenCalledWith(true);
    btn.remove();
  });

  it('shows empty state and lets user create or import starter prompts', async () => {
    const onCreateNew = vi.fn();
    const anchorRef = createRef<HTMLButtonElement>();
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    (anchorRef as { current: HTMLButtonElement | null }).current = btn;

    act(() => {
      root.render(
        <PromptPickerPopover
          open
          onOpenChange={vi.fn()}
          anchorRef={anchorRef}
          onInsert={() => true}
          onCreateNew={onCreateNew}
          onEdit={vi.fn()}
          onManage={vi.fn()}
        />,
      );
    });
    await flush();

    const buttons = Array.from(document.body.querySelectorAll('button'));
    const newButtons = buttons.filter((b) => /(新建|New)/.test(b.textContent ?? ''));
    expect(newButtons).toHaveLength(1);
    expect(document.body.querySelector('input[type="text"]')).toBeNull();
    await act(async () => {
      newButtons[0]!.click();
    });
    expect(onCreateNew).toHaveBeenCalledTimes(1);
    btn.remove();
  });
});
