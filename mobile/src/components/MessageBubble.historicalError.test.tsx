/**
 * @vitest-environment jsdom
 *
 * 切引擎交接历史错误渲染锚点（移动端）：
 *   ① ⇄ 分割线之前的 error 在流中折叠成中性态「切换前历史错误」，不显示红色告警与重试按钮；
 *   ② 点击可展开查看完整信息与 meta / 原文；
 *   ③ ⇄ 分割线之后的当前引擎 error 维持正常红色卡与重试能力；
 *   ④ `usePreSwitchErrorIds` 在流式文本增量刷新时保持 Set 引用稳定（不破坏 RenderItemNode memo）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  StreamRenderCtxContext,
  usePreSwitchErrorIds,
  type StreamRenderContext,
} from './streamContext';
import { RenderItemNode, buildRenderItems, renderItemKey } from './StreamItems';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const preError: RemoteMessage = {
  kind: 'error',
  id: 'err-before',
  turnId: 1,
  message: 'dsh CLI not found. Install dsh or configure the CLI path / source dir in Settings.',
  createdAt: 100,
  detail: {
    source: 'engine',
    cause: 'environment',
    code: 'cli.not-found',
    raw: { text: 'Error: spawn dsh ENOENT', chars: 23, truncated: false },
  },
  retry: { attempt: 1, maxAttempts: 3, exhausted: true, recovered: false, cancelled: false },
} as RemoteMessage;

const switchDivider: RemoteMessage = {
  kind: 'system',
  id: 'sys-switch',
  turnId: 1,
  text: '⇄ 已切换引擎 DeepSeek → Oh My Pi · 原生交接',
  createdAt: 200,
} as RemoteMessage;

const postError: RemoteMessage = {
  kind: 'error',
  id: 'err-after',
  turnId: 2,
  message: 'omp downstream rate limit',
  createdAt: 300,
  detail: {
    source: 'provider',
    status: 429,
  },
  retry: { attempt: 1, maxAttempts: 3, exhausted: true, recovered: false, cancelled: false },
} as RemoteMessage;

function Harness({
  messages,
  onSetRef,
}: {
  messages: RemoteMessage[];
  onSetRef?: (ids: ReadonlySet<string>) => void;
}): JSX.Element {
  const preSwitchErrorIds = usePreSwitchErrorIds(messages);
  useEffect(() => {
    onSetRef?.(preSwitchErrorIds);
  }, [preSwitchErrorIds, onSetRef]);
  const items = buildRenderItems(messages, {
    taskRunSettled: false,
    goalActive: false,
    retryPending: false,
    turnActive: false,
  });
  const ctx: StreamRenderContext = {
    preSwitchErrorIds,
    onContinueErrorTurn: vi.fn(),
  };
  return (
    <StreamRenderCtxContext.Provider value={ctx}>
      {items.map((it) => (
        <RenderItemNode key={renderItemKey(it)} it={it} ctx={ctx} />
      ))}
    </StreamRenderCtxContext.Provider>
  );
}

describe('移动端切换前历史错误展示', () => {
  it('分割线前 error 默认折叠为中性态且无红色/重试入口，点击可展开，分割线后维持活跃红卡', async () => {
    const msgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 50 } as RemoteMessage,
      preError,
      switchDivider,
      postError,
    ];

    await act(async () => {
      root.render(<Harness messages={msgs} />);
    });

    const historicalCards = host.querySelectorAll('[data-historical-error]');
    expect(historicalCards.length).toBe(1);
    const histEl = historicalCards[0] as HTMLElement;
    expect(histEl.textContent).toContain('切换前错误');
    expect(histEl.textContent).toContain('dsh CLI not found');
    expect(histEl.textContent).not.toContain('重试当前任务');
    expect(histEl.style.background).not.toContain('--err');
    // 方案 A：外层无框、标签无内框（消除 Box-in-Box）
    expect(histEl.className).not.toContain('border');
    expect(histEl.className).not.toContain('rounded-xl');
    // 溢出保护契约：首个内部 div 仍维持 anywhere 折行
    const innerWrap = histEl.querySelector('div');
    expect(innerWrap?.style.overflowWrap).toBe('anywhere');
    // 默认折叠，meta 与 raw 未展开
    const toggle = histEl.querySelector('button')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.className).toContain('w-fit');
    const labelSpan = [...toggle.querySelectorAll('span')].find((s) => s.textContent === '切换前错误');
    expect(labelSpan).toBeTruthy();
    expect(labelSpan!.className).not.toContain('border');
    expect(histEl.querySelector('[data-testid="error-meta"]')).toBeNull();

    // 点击展开详情与原文（左竖线时间线导轨 + 中性底色原文区）
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('切换前错误');
    const rail = histEl.querySelector('.border-l-2');
    expect(rail).toBeTruthy();
    const meta = histEl.querySelector('[data-testid="error-meta"]');
    expect(meta?.textContent).toContain('cli.not-found');
    const rawBtn = [...histEl.querySelectorAll('button')].find((b) => b.textContent?.includes('查看原文'));
    expect(rawBtn).toBeTruthy();
    await act(async () => {
      rawBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const rawPre = histEl.querySelector('pre') as HTMLElement | null;
    expect(rawPre?.style.background).toContain('--bg-panel');

    // 分割线后的当前 error 保持活跃红卡与重试入口
    const activeCards = [...host.querySelectorAll('[style*="--err"]')].filter((el) =>
      el.textContent?.includes('omp downstream rate limit'),
    );
    expect(activeCards.length).toBe(1);
    expect(activeCards[0]!.hasAttribute('data-historical-error')).toBe(false);
    expect(activeCards[0]!.textContent).toContain('重试当前任务');
  });

  it('usePreSwitchErrorIds 在后续流式 text 增量更新时保持 Set 引用稳定', async () => {
    const seen: Array<ReadonlySet<string>> = [];
    const base: RemoteMessage[] = [
      preError,
      switchDivider,
      { kind: 'text', id: 't2', turnId: 2, text: 'a', streaming: true, createdAt: 250 } as RemoteMessage,
    ];
    await act(async () => {
      root.render(<Harness messages={base} onSetRef={(s) => seen.push(s)} />);
    });
    const updated: RemoteMessage[] = [
      preError,
      switchDivider,
      { kind: 'text', id: 't2', turnId: 2, text: 'ab', streaming: true, createdAt: 250 } as RemoteMessage,
    ];
    await act(async () => {
      root.render(<Harness messages={updated} onSetRef={(s) => seen.push(s)} />);
    });
    expect(seen.length).toBe(2);
    expect(seen[0]).toBe(seen[1]);
    expect(Array.from(seen[0]!)).toEqual(['err-before']);
  });

  it('英文界面下显示简短无框标签 Pre-switch error', async () => {
    useI18nStore.setState({ locale: 'en' });
    await act(async () => {
      root.render(<Harness messages={[preError, switchDivider]} />);
    });
    const histEl = host.querySelector('[data-historical-error]') as HTMLElement;
    expect(histEl).toBeTruthy();
    expect(histEl.textContent).toContain('Pre-switch error');
    expect(histEl.textContent).not.toContain('Pre-switch historical error');
  });
});
