// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptItem } from '@shared/prompts';
import { bindMobilePromptsRpc, useMobilePromptsStore } from '../store/promptsStore';
import { PromptPickerSheet } from './PromptPickerSheet';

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
  useMobilePromptsStore.setState({
    items: [],
    loaded: true,
    loading: false,
    stale: false,
    hostSupported: true,
    error: null,
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('PromptPickerSheet', () => {
  it('inserts immediately on single row tap and records use only when onInsert returns true', async () => {
    const p1 = makeItem({ id: 'm1', title: 'Review', content: 'Check edge cases', pinned: true });
    const recordUse = vi.fn().mockResolvedValue(undefined);
    useMobilePromptsStore.setState({ items: [p1], loaded: true, recordUse });

    const onInsert = vi.fn().mockReturnValue(true);
    const onClose = vi.fn();
    act(() => {
      root.render(
        <PromptPickerSheet open onClose={onClose} onInsert={onInsert} onToast={vi.fn()} />,
      );
    });
    await flush();

    const row = document.body.querySelector<HTMLButtonElement>('[data-testid="mobile-prompt-row"]');
    expect(row).toBeTruthy();

    await act(async () => {
      row!.click();
    });
    await flush();

    expect(onInsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1' }));
    expect(recordUse).toHaveBeenCalledWith('m1');
    expect(onClose).toHaveBeenCalledTimes(1);

    recordUse.mockClear();
    onInsert.mockReturnValue(false);
    await act(async () => {
      row!.click();
    });
    await flush();
    expect(recordUse).not.toHaveBeenCalled();
  });

  it('opens in-sheet create form and saves new prompt', async () => {
    const save = vi.fn().mockImplementation(async (input) =>
      makeItem({ id: 'm_new', title: input.title, content: input.content, tags: input.tags ?? [], pinned: !!input.pinned }),
    );
    useMobilePromptsStore.setState({ items: [], loaded: true, save });

    act(() => {
      root.render(
        <PromptPickerSheet open onClose={vi.fn()} onInsert={() => true} onToast={vi.fn()} />,
      );
    });
    await flush();

    const newButtons = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      /(新建|New)/.test(b.textContent ?? ''),
    );
    expect(newButtons).toHaveLength(1);
    expect(document.body.querySelector('input[type="text"]')).toBeNull();
    await act(async () => {
      newButtons[0]!.click();
    });
    await flush();

    const titleInput = document.body.querySelector<HTMLInputElement>('input[type="text"]')!;
    const contentInput = document.body.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, 'Quick check');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(contentInput, 'Check diff');
      contentInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const saveBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      /^(保存|Save)$/.test((b.textContent ?? '').trim()),
    );
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });
    await flush();

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ title: 'Quick check', content: 'Check diff' }));
  });

  it('re-fetches after mid-flight invalidation, drops stale host replies, and detects old host -32601', async () => {
    let resolveFirst!: (v: { items: PromptItem[] }) => void;
    let callCount = 0;
    const call = vi.fn().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((r) => { resolveFirst = r; });
      }
      return Promise.resolve({ items: [makeItem({ id: 'v2', title: 'Fresh', content: 'v2' })] });
    });
    bindMobilePromptsRpc({ call });
    useMobilePromptsStore.getState().resetHostState();

    // 1. Mid-flight prompts.changed queues a second fetch instead of losing it
    const p1 = useMobilePromptsStore.getState().hydrate(true);
    useMobilePromptsStore.getState().markStaleAndMaybeRefresh();
    resolveFirst({ items: [makeItem({ id: 'v1', title: 'Stale', content: 'v1' })] });
    await p1;
    await flush();
    expect(call).toHaveBeenCalledTimes(2);
    expect(useMobilePromptsStore.getState().items.map((x) => x.id)).toEqual(['v2']);

    // 2. Host reset discards late reply from old host
    let resolveOld!: (v: { items: PromptItem[] }) => void;
    const call2 = vi.fn().mockImplementation(() => new Promise((r) => { resolveOld = r; }));
    bindMobilePromptsRpc({ call: call2 });
    const oldReq = useMobilePromptsStore.getState().hydrate(true);
    useMobilePromptsStore.getState().resetHostState();
    resolveOld({ items: [makeItem({ id: 'old', title: 'OldHost', content: 'leak' })] });
    await oldReq;
    await flush();
    expect(useMobilePromptsStore.getState().items).toEqual([]);

    // 3. Old desktop host returning -32601 marks hostSupported=false
    const call3 = vi.fn().mockRejectedValue({ code: -32601, message: 'method_not_found' });
    bindMobilePromptsRpc({ call: call3 });
    await useMobilePromptsStore.getState().hydrate(true);
    expect(useMobilePromptsStore.getState().hostSupported).toBe(false);

    act(() => {
      root.render(
        <PromptPickerSheet open onClose={vi.fn()} onInsert={() => true} onToast={vi.fn()} />,
      );
    });
    await flush();
    expect(document.body.textContent).toMatch(/暂不支持自定义提示词|does not support saved prompts/);
  });
});
