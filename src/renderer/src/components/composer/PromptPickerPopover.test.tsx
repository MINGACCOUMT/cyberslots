// @vitest-environment jsdom
import { act, createRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptItem } from '@shared/prompts';
import { usePromptsStore } from '../../store/promptsStore';
import { PromptEditorDialog } from './PromptEditorDialog';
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

  it('keeps the picker open after creating and saving a prompt from the empty state', async () => {
    vi.useFakeTimers();
    const promptsSave = vi.fn(async (input: { title: string; content: string }) =>
      makeItem({ id: 'created', title: input.title, content: input.content, updatedAt: 200 }),
    );
    vi.stubGlobal('cyberslots', { promptsSave });

    const btn = document.createElement('button');
    document.body.appendChild(btn);
    const anchorRef = createRef<HTMLButtonElement>();
    (anchorRef as { current: HTMLButtonElement | null }).current = btn;

    function EditorFlow(): JSX.Element {
      const [pickerOpen, setPickerOpen] = useState(true);
      const [editorOpen, setEditorOpen] = useState(false);
      return (
        <>
          <PromptPickerPopover
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            anchorRef={anchorRef}
            onInsert={() => true}
            onCreateNew={() => setEditorOpen(true)}
            onEdit={() => setEditorOpen(true)}
            onManage={vi.fn()}
          />
          <PromptEditorDialog open={editorOpen} onClose={() => setEditorOpen(false)} />
        </>
      );
    }

    try {
      act(() => {
        root.render(<EditorFlow />);
      });
      await flush();

      const createButton = Array.from(document.body.querySelectorAll('button')).find((b) =>
        /新建第一条|New prompt/.test(b.textContent ?? ''),
      );
      expect(createButton).toBeTruthy();
      await act(async () => {
        createButton!.click();
      });
      await flush();

      expect(document.body.querySelector('[data-testid="prompt-picker-popover"]')).not.toBeNull();
      const titleInput = document.getElementById('prompt-editor-title') as HTMLInputElement;
      const contentInput = document.getElementById('prompt-editor-content') as HTMLTextAreaElement;
      expect(titleInput).not.toBeNull();
      expect(contentInput).not.toBeNull();

      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, '新提示词');
        titleInput.dispatchEvent(new Event('input', { bubbles: true }));
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(contentInput, '新正文');
        contentInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const saveButton = Array.from(document.body.querySelectorAll('button')).find((b) =>
        /^(保存|Save)$/.test((b.textContent ?? '').trim()),
      );
      expect(saveButton).toBeTruthy();
      await act(async () => {
        saveButton!.click();
      });
      await flush();
      await act(async () => {
        vi.advanceTimersByTime(350);
      });

      expect(promptsSave).toHaveBeenCalledTimes(1);
      expect(document.getElementById('prompt-editor-title')).toBeNull();
      expect(document.body.querySelector('[data-testid="prompt-picker-popover"]')).not.toBeNull();
      expect(document.body.textContent).toContain('新提示词');
    } finally {
      btn.remove();
      vi.useRealTimers();
    }
  });

  it('restores chat input focus when Escape cancels the picker', async () => {
    vi.useFakeTimers();
    const items = [makeItem({ id: 'p1', title: 'Explain', content: 'Explain this code' })];
    usePromptsStore.setState({ items, loaded: true });

    const editor = document.createElement('textarea');
    const btn = document.createElement('button');
    document.body.append(editor, btn);
    const anchorRef = createRef<HTMLButtonElement>();
    (anchorRef as { current: HTMLButtonElement | null }).current = btn;
    const onCancel = vi.fn(() => editor.focus());

    const renderPopover = (open: boolean): void => {
      root.render(
        <PromptPickerPopover
          open={open}
          onOpenChange={renderPopover}
          anchorRef={anchorRef}
          onInsert={() => true}
          onCreateNew={vi.fn()}
          onEdit={vi.fn()}
          onManage={vi.fn()}
          onCancel={onCancel}
        />,
      );
    };

    try {
      act(() => {
        renderPopover(true);
      });
      await flush();
      const search = document.body.querySelector<HTMLInputElement>('input[type="text"]')!;
      expect(document.activeElement).toBe(search);

      await act(async () => {
        search.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Escape', bubbles: true, cancelable: true,
        }));
      });
      await flush();
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(editor);

      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(document.body.querySelector('[data-testid="prompt-picker-popover"]')).toBeNull();
      expect(document.activeElement).toBe(editor);
    } finally {
      editor.remove();
      btn.remove();
      vi.useRealTimers();
    }
  });

  it('keeps focus on chat input across close leaving animation after inserting a prompt', async () => {
    vi.useFakeTimers();
    try {
      const items = [makeItem({ id: 'p1', title: 'Explain', content: 'Explain this code' })];
      usePromptsStore.setState({ items, loaded: true, recordUse: vi.fn().mockResolvedValue(undefined) });

      const editor = document.createElement('textarea');
      document.body.appendChild(editor);

      const btn = document.createElement('button');
      document.body.appendChild(btn);
      const anchorRef = createRef<HTMLButtonElement>();
      (anchorRef as { current: HTMLButtonElement | null }).current = btn;

      const renderPopover = (open: boolean): void => {
        root.render(
          <PromptPickerPopover
            open={open}
            onOpenChange={(next) => {
              renderPopover(next);
            }}
            anchorRef={anchorRef}
            onInsert={() => {
              editor.focus();
              return true;
            }}
            onCreateNew={vi.fn()}
            onEdit={vi.fn()}
            onManage={vi.fn()}
          />,
        );
      };

      act(() => {
        renderPopover(true);
      });
      await flush();

      const search = document.body.querySelector<HTMLInputElement>('input[type="text"]')!;
      expect(document.activeElement).toBe(search);

      const row = document.body.querySelector<HTMLButtonElement>('[data-testid="prompt-picker-row"]')!;
      await act(async () => {
        row.click();
      });
      await flush();

      // Leaving window: popover is still mounted for exit animation, must not steal focus back to search input.
      expect(document.body.querySelector('[data-testid="prompt-picker-popover"]')).not.toBeNull();
      expect(document.activeElement).toBe(editor);

      // After leaving animation finishes and unmounts, focus must remain on editor (not document.body).
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(document.body.querySelector('[data-testid="prompt-picker-popover"]')).toBeNull();
      expect(document.activeElement).toBe(editor);

      editor.remove();
      btn.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
