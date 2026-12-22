// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptItem } from '@shared/prompts';
import { usePromptsStore } from '../../store/promptsStore';
import { PromptTextInsertButton } from './PromptTextInsertButton';

const item: PromptItem = {
  id: 'p1',
  title: 'Delta',
  content: 'DELTA',
  tags: [],
  pinned: false,
  usageCount: 0,
  createdAt: 100,
  updatedAt: 100,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  usePromptsStore.setState({
    items: [item],
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    recordUse: vi.fn(async () => {}),
  });
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function Harness({ allowManage = true }: { allowManage?: boolean }): JSX.Element {
  const [value, setValue] = useState('alpha beta');
  const targetRef = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      <textarea
        ref={targetRef}
        data-testid="prompt-target"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <PromptTextInsertButton value={value} targetRef={targetRef} onChange={setValue} allowManage={allowManage} />
    </>
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

describe('PromptTextInsertButton', () => {
  it('replaces the textarea selection and restores the caret after insertion', async () => {
    act(() => root.render(<Harness />));
    const target = container.querySelector<HTMLTextAreaElement>('[data-testid="prompt-target"]')!;
    target.focus();
    target.setSelectionRange(6, 10);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="prompt-picker-trigger"]')!.click();
    });
    await flush();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="prompt-picker-row"]')!.click();
    });
    await flush();

    expect(target.value).toBe('alpha DELTA');
    expect(document.activeElement).toBe(target);
    expect(target.selectionStart).toBe(11);
    expect(target.selectionEnd).toBe(11);
    expect(usePromptsStore.getState().recordUse).toHaveBeenCalledWith('p1');
  });

  it('restores the original selection when Escape cancels the picker', async () => {
    act(() => root.render(<Harness />));
    const target = container.querySelector<HTMLTextAreaElement>('[data-testid="prompt-target"]')!;
    target.focus();
    target.setSelectionRange(1, 4);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="prompt-picker-trigger"]')!.click();
    });
    await flush();
    const search = document.body.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await flush();

    expect(document.activeElement).toBe(target);
    expect(target.selectionStart).toBe(1);
    expect(target.selectionEnd).toBe(4);
    expect(target.value).toBe('alpha beta');
  });

  it('can hide global management for modal form hosts', async () => {
    act(() => root.render(<Harness allowManage={false} />));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="prompt-picker-trigger"]')!.click();
    });
    await flush();

    const buttons = Array.from(document.body.querySelectorAll('button'));
    expect(buttons.some((button) => /^(管理|Manage)$/.test((button.textContent ?? '').trim()))).toBe(false);
    expect(buttons.some((button) => /新建|New/.test(button.textContent ?? ''))).toBe(true);
  });
});
