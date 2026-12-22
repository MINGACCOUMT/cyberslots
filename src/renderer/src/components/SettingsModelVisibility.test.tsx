/**
 * @vitest-environment jsdom
 *
 * 四新增引擎共用桌面模型展示入口：无 provider 目录也能展开，隐藏项可恢复，
 * 每次点击只写该引擎 manifest 声明的 delta 字段。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineId } from '@shared/types';

const hoisted = vi.hoisted(() => ({
  settings: { language: 'zh' } as Record<string, unknown>,
  saveSettings: vi.fn(),
  rows: [
    { slug: 'm1', providerID: '', providerName: '', label: 'Model One', contextWindow: 128_000 },
    { slug: 'm2', providerID: '', providerName: '', label: 'Model Two' },
  ],
}));

vi.mock('../store/chatStore', () => ({
  useChatStore: (selector: (state: unknown) => unknown) => selector(hoisted),
}));

vi.mock('../hooks/useEngineCatalogs', () => ({
  useEngineCatalogs: () => ({ visibilityRows: () => hoisted.rows }),
}));

import { EngineModelVisibility } from './SettingsModelVisibility';
import { setI18nLang } from '../i18nLang';

const CASES = [
  { engine: 'kimi', group: 'Kimi Code', field: 'kimiHiddenModels', deltaField: 'kimiHiddenModelsDelta' },
  { engine: 'dsh', group: 'DeepSeek Harness', field: 'dshHiddenModels', deltaField: 'dshHiddenModelsDelta' },
  { engine: 'codex', group: 'Codex', field: 'codexHiddenModels', deltaField: 'codexHiddenModelsDelta' },
  { engine: 'antigravity', group: 'Antigravity', field: 'antigravityHiddenModels', deltaField: 'antigravityHiddenModelsDelta' },
] as const;

describe('EngineModelVisibility · 四新增引擎', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setI18nLang('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    hoisted.saveSettings.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  const expand = async (label: string): Promise<void> => {
    const head = Array.from(host.querySelectorAll<HTMLElement>('div')).find(
      (node) => (node.textContent ?? '').startsWith(label) && node.className.includes('cursor-pointer'),
    );
    expect(head).toBeTruthy();
    await act(async () => head?.click());
  };

  const row = (slug: string): HTMLElement | undefined =>
    Array.from(host.querySelectorAll<HTMLElement>('div[title]')).find((node) => node.getAttribute('title') === slug);

  it.each(CASES)('$engine：统一入口、隐藏恢复与增量字段', async ({ engine, group, field, deltaField }) => {
    hoisted.settings = { language: 'zh', [field]: ['m1'] };
    await act(async () => root.render(<EngineModelVisibility engine={engine as EngineId} />));
    expect(host.textContent).toContain('1/2');
    await expand(group);

    expect(row('m1')).toBeTruthy();
    await act(async () => row('m1')?.click());
    expect(hoisted.saveSettings).toHaveBeenLastCalledWith({ [deltaField]: { remove: ['m1'] } });

    await act(async () => row('m2')?.click());
    const payload = hoisted.saveSettings.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload).toEqual({ [deltaField]: { add: ['m2'] } });
    expect(Object.keys(payload)).toEqual([deltaField]);
  });
});
