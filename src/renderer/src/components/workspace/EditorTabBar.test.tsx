// @vitest-environment jsdom
/**
 * EditorTabBar 关闭按钮热区扩展与交互回归测试。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import EditorTabBar from './EditorTabBar';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return host;
}

afterEach(async () => {
  while (roots.length > 0) {
    const r = roots.pop()!;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('EditorTabBar 标签关闭按钮热区', () => {
  it('保持 16×16 视觉槽位的同时通过 ::before 向外扩展 4px 点击热区，且点击关闭不冒泡选中标签', async () => {
    const ROOT = '/repo/demo';
    const FILE_A = `${ROOT}/src/a.ts`;
    const FILE_B = `${ROOT}/src/b.ts`;
    const onSelectTab = vi.fn();
    const onRequestClose = vi.fn();

    const host = await mount(
      <EditorTabBar
        sessionId="s-editor-tab-test"
        tabs={[{ path: FILE_A }, { path: FILE_B }]}
        activePath={FILE_A}
        roots={[ROOT]}
        dirtyPaths={new Set([FILE_B])}
        showExpandTree={false}
        treeCollapsed={false}
        onExpandTree={vi.fn()}
        onSelectTab={onSelectTab}
        onRequestClose={onRequestClose}
        onCloseSaved={vi.fn()}
        onRevealInTree={vi.fn()}
        onCopyRelPath={vi.fn()}
      />,
    );

    const closeBtnA = host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_A}"]`)!;
    const closeBtnB = host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_B}"]`)!;
    expect(closeBtnA).toBeTruthy();
    expect(closeBtnB).toBeTruthy();

    for (const btn of [closeBtnA, closeBtnB]) {
      expect(btn.className).toContain('relative');
      expect(btn.className).toContain('h-4');
      expect(btn.className).toContain('w-4');
      expect(btn.className).toContain('before:absolute');
      expect(btn.className).toContain('before:-inset-1');
      expect(btn.className).toContain("before:content-['']");
    }

    await act(async () => {
      closeBtnB.click();
    });

    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith([FILE_B]);
    expect(onSelectTab).not.toHaveBeenCalled();
  });
});
