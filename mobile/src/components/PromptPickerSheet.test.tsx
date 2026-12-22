// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptItem } from '@shared/prompts';
import { bindMobilePromptsRpc, useMobilePromptsStore } from '../store/promptsStore';
import { resetBackInterceptForTest } from '../hooks/useBackIntercept';
import { downloadPromptExportBundle } from '../services/promptFiles';
import { PromptPickerSheet } from './PromptPickerSheet';

vi.mock('../services/promptFiles', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/promptFiles')>();
  return { ...actual, downloadPromptExportBundle: vi.fn() };
});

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
  resetBackInterceptForTest();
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
  vi.clearAllMocks();
  resetBackInterceptForTest();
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

  it('manage mode opens details instead of inserting and creates a duplicate', async () => {
    const p1 = makeItem({ id: 'p1', title: '第一条', content: '一', pinned: true, sortOrder: 0 });
    const p2 = makeItem({ id: 'p2', title: '第二条', content: '二', pinned: true, sortOrder: 1 });
    const copy = makeItem({ id: 'p1-copy', title: '第一条（副本）', content: '一' });
    const duplicate = vi.fn(async () => {
      useMobilePromptsStore.setState({ items: [copy, p1, p2] });
      return copy;
    });
    useMobilePromptsStore.setState({ items: [p1, p2], loaded: true, duplicate });
    const onInsert = vi.fn();
    const onClose = vi.fn();

    act(() => {
      root.render(
        <PromptPickerSheet open mode="manage" onClose={onClose} onInsert={onInsert} onToast={vi.fn()} />,
      );
    });
    await flush();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="mobile-prompt-row"]')!.click();
    });
    await flush();
    expect(onInsert).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const duplicateButton = Array.from(document.body.querySelectorAll('button')).find((b) =>
      /^(创建副本|Duplicate)$/.test((b.textContent ?? '').trim()),
    );
    expect(duplicateButton).toBeTruthy();
    await act(async () => {
      duplicateButton!.click();
    });
    await flush();
    expect(duplicate).toHaveBeenCalledWith('p1', expect.any(String));
    expect(document.body.textContent).toContain('第一条（副本）');
  });

  it('manage mode reorders pinned prompts from the detail view', async () => {
    const p1 = makeItem({ id: 'p1', title: '第一条', content: '一', pinned: true, sortOrder: 0 });
    const p2 = makeItem({ id: 'p2', title: '第二条', content: '二', pinned: true, sortOrder: 1 });
    const reorderPinned = vi.fn(async (ids: string[]) => ids.map((id) => (id === 'p1' ? p1 : p2)));
    useMobilePromptsStore.setState({ items: [p1, p2], loaded: true, reorderPinned });

    act(() => {
      root.render(<PromptPickerSheet open mode="manage" onClose={vi.fn()} onToast={vi.fn()} />);
    });
    await flush();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="mobile-prompt-row"]')!.click();
    });
    await flush();
    const downButton = Array.from(document.body.querySelectorAll('button')).find((b) =>
      /^(下移|Move down)$/.test((b.textContent ?? '').trim()),
    );
    expect(downButton).toBeTruthy();
    await act(async () => {
      downButton!.click();
    });
    await flush();
    expect(reorderPinned).toHaveBeenCalledWith(['p2', 'p1']);
  });

  it('manage mode imports JSON through the merge confirmation', async () => {
    const importItems = vi.fn(async () => ({
      ok: true,
      persisted: true,
      items: [],
      added: 1,
      updated: 0,
      skipped: 0,
    }));
    useMobilePromptsStore.setState({
      items: [makeItem({ id: 'p1', title: 'Existing', content: 'One' })],
      loaded: true,
      importItems,
    });
    act(() => {
      root.render(<PromptPickerSheet open mode="manage" onClose={vi.fn()} onToast={vi.fn()} />);
    });
    await flush();

    const raw = { format: 'cyberslots-prompts', version: 1, items: [] };
    const input = document.body.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File([JSON.stringify(raw)], 'prompts.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    const mergeButton = Array.from(document.body.querySelectorAll('button')).find((b) =>
      /^(合并|Merge)$/.test((b.textContent ?? '').trim()),
    );
    expect(mergeButton).toBeTruthy();
    await act(async () => {
      mergeButton!.click();
    });
    await flush();
    expect(importItems).toHaveBeenCalledWith(raw, 'merge');
  });

  it('manage mode exports the host bundle as JSON', async () => {
    const item = makeItem({ id: 'p1', title: 'Existing', content: 'One' });
    const bundle = {
      format: 'cyberslots-prompts' as const,
      version: 1 as const,
      exportedAt: 100,
      items: [item],
    };
    const exportBundle = vi.fn(async () => bundle);
    useMobilePromptsStore.setState({ items: [item], loaded: true, exportBundle });
    act(() => {
      root.render(<PromptPickerSheet open mode="manage" onClose={vi.fn()} onToast={vi.fn()} />);
    });
    await flush();

    const exportButton = Array.from(document.body.querySelectorAll('button')).find((b) =>
      /^(导出|Export)$/.test((b.textContent ?? '').trim()),
    );
    expect(exportButton).toBeTruthy();
    await act(async () => {
      exportButton!.click();
    });
    await flush();
    expect(exportBundle).toHaveBeenCalledTimes(1);
    expect(downloadPromptExportBundle).toHaveBeenCalledWith(bundle);
  });

  it('re-arms system back after returning from detail to list', async () => {
    const onClose = vi.fn();
    const pageBack = vi.fn();
    window.addEventListener('cyberslots:page-back', pageBack);
    useMobilePromptsStore.setState({
      items: [makeItem({ id: 'p1', title: 'Detail', content: 'Body' })],
      loaded: true,
    });
    act(() => {
      root.render(<PromptPickerSheet open onClose={onClose} onInsert={() => true} onToast={vi.fn()} />);
    });
    await flush();

    const detailButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => /^(提示词详情|Prompt details)$/.test(button.getAttribute('aria-label') ?? ''),
    );
    expect(detailButton).toBeTruthy();
    await act(async () => {
      detailButton!.click();
    });
    await flush();

    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-prompt-picker-sheet]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(pageBack).not.toHaveBeenCalled();
    window.removeEventListener('cyberslots:page-back', pageBack);
  });
});
