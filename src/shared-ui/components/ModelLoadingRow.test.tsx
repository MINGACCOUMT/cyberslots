// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { ModelLoadingRow } from './ModelLoadingRow';

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: JSX.Element): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
  });
  return host;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
});

describe('ModelLoadingRow', () => {
  it('默认 list 变体渲染语义属性、aria-hidden 转圈插槽、text-ink-soft 对比度令牌与文案', () => {
    const el = mount(<ModelLoadingRow spinner={<svg data-testid="spin" />} label="模型加载中…" />);
    const row = el.querySelector('[data-model-loading]')!;
    expect(row).not.toBeNull();
    expect(row.getAttribute('role')).toBe('status');
    expect(row.getAttribute('aria-live')).toBe('polite');
    expect(row.className).toContain('rounded-xl');
    expect(row.className).toContain('text-ink-soft');
    const spin = row.querySelector('[data-testid="spin"]')!;
    expect(spin.parentElement?.getAttribute('aria-hidden')).toBe('true');
    expect(row.textContent).toBe('模型加载中…');
  });

  it('footer 与 list-compact 变体切换对应留白和字号', () => {
    const el = mount(
      <ModelLoadingRow variant="footer" spinner={<span />} label="Loading…" className="extra" />,
    );
    const footerRow = el.querySelector('[data-model-loading]')!;
    expect(footerRow.className).toContain('px-3 py-2 text-[11px]');
    expect(footerRow.className).toContain('extra');

    act(() => {
      root!.render(<ModelLoadingRow variant="list-compact" spinner={<span />} label="加载中…" />);
    });
    const compactRow = el.querySelector('[data-model-loading]')!;
    expect(compactRow.className).toContain('px-2 py-2 text-[11px]');
  });
});
