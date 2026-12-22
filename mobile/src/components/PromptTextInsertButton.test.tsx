// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptItem } from '@shared/prompts';
import { useMobilePromptsStore } from '../store/promptsStore';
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
  useMobilePromptsStore.setState({
    items: [item],
    loaded: true,
    loading: false,
    stale: false,
    hostSupported: true,
    error: null,
    recordUse: vi.fn(async () => {}),
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function Harness({ onToast }: { onToast: (message: string) => void }): JSX.Element {
  const [value, setValue] = useState('alpha beta');
  const targetRef = useRef<HTMLTextAreaElement>(null);
  return (
    <>
      <textarea
        ref={targetRef}
        data-testid="mobile-prompt-target"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <PromptTextInsertButton value={value} targetRef={targetRef} onChange={setValue} onToast={onToast} />
    </>
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

describe('PromptTextInsertButton (mobile)', () => {
  it('replaces the selection and closes the sheet with the caret after inserted text', async () => {
    const onToast = vi.fn();
    act(() => root.render(<Harness onToast={onToast} />));
    const target = container.querySelector<HTMLTextAreaElement>('[data-testid="mobile-prompt-target"]')!;
    target.focus();
    target.setSelectionRange(6, 10);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-prompt-insert-trigger"]')!.click();
    });
    await flush();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="mobile-prompt-row"]')!.click();
    });
    await flush();

    expect(target.value).toBe('alpha DELTA');
    expect(document.activeElement).toBe(target);
    expect(target.selectionStart).toBe(11);
    expect(target.selectionEnd).toBe(11);
    expect(onToast).toHaveBeenCalledWith(expect.stringMatching(/已插入|Inserted/));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    expect(document.body.querySelector('[data-prompt-picker-sheet]')).toBeNull();
    expect(useMobilePromptsStore.getState().recordUse).toHaveBeenCalledWith('p1');
  });

  it('restores the original selection when the sheet closes without insertion', async () => {
    act(() => root.render(<Harness onToast={vi.fn()} />));
    const target = container.querySelector<HTMLTextAreaElement>('[data-testid="mobile-prompt-target"]')!;
    target.focus();
    target.setSelectionRange(1, 4);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mobile-prompt-insert-trigger"]')!.click();
    });
    await flush();
    const close = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.getAttribute('aria-label') === '关闭' || button.getAttribute('aria-label') === 'Close',
    );
    expect(close).toBeTruthy();
    await act(async () => {
      close!.click();
    });
    await flush();

    expect(document.activeElement).toBe(target);
    expect(target.selectionStart).toBe(1);
    expect(target.selectionEnd).toBe(4);
    expect(target.value).toBe('alpha beta');
  });
});
