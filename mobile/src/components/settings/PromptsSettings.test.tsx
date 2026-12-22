// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useMobilePromptsStore } from '../../store/promptsStore';
import { PromptsSettings } from './PromptsSettings';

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
  act(() => root.unmount());
  container.remove();
});

describe('PromptsSettings', () => {
  it('opens the shared prompt sheet in manage mode from settings', async () => {
    act(() => {
      root.render(<PromptsSettings onToast={vi.fn()} />);
    });

    const entry = Array.from(container.querySelectorAll('button')).find((button) =>
      /新建、排序|Create, reorder/.test(button.textContent ?? ''),
    );
    expect(entry).toBeTruthy();
    await act(async () => {
      entry!.click();
    });

    expect(document.body.querySelector('[data-prompt-picker-sheet]')).not.toBeNull();
    expect(document.body.textContent).toMatch(/管理提示词|Manage prompts/);
    expect(document.body.textContent).toMatch(/导入|Import/);
    expect(document.body.textContent).toMatch(/导出|Export/);
  });
});
