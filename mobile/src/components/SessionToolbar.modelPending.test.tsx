/**
 * @vitest-environment jsdom
 *
 * 手机端模型选择器「引擎启动期」loading 渲染回归（用户报障：桌面有 loading、
 * 手机没有）。
 *
 * 主进程投影 `models.pending` = 「这份 available 是启动期暂定兜底」。手机端据此
 * 在模型列表与仪表盘主模型行显示转圈 —— 否则那唯一一条兜底会被当成真实目录
 * （截图现场：OMP 引擎 provider 组下只有一条带勾选的模型）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ModelEffortPicker } from './SessionToolbar';
import { useI18nStore } from '../i18n';
import { resetMobileProviderControllerForTest } from '../services/sessionProviderController';
import { useRemoteStore } from '../store/remoteStore';
import type { SessionRuntimeView } from '../rpc/protocol';

const mockClientCall = vi.fn<(...args: unknown[]) => Promise<unknown>>(() => Promise.resolve());

vi.mock('../store/remoteStore', async (orig) => {
  const mod = (await orig()) as Record<string, unknown>;
  return {
    ...mod,
    client: { call: (...args: unknown[]) => mockClientCall(...args) },
  };
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mockClientCall.mockReset();
  mockClientCall.mockResolvedValue(undefined);
  resetMobileProviderControllerForTest();
  useRemoteStore.setState({ sessions: [] });
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useRemoteStore.setState({ sessions: [] });
  resetMobileProviderControllerForTest();
});

const baseRuntime = (over: Partial<SessionRuntimeView> = {}): SessionRuntimeView => ({
  models: { current: 'workbuddy/global:deepseek-v4.1-flash', available: ['workbuddy/global:deepseek-v4.1-flash'] },
  modes: { current: 'default', available: ['default'], planMode: false },
  ...over,
});

function render(runtime: SessionRuntimeView, engine: 'omp' | 'codex' = 'omp'): void {
  act(() => {
    root.render(React.createElement(ModelEffortPicker, { sessionId: 's1', runtime, engine, onToast: () => undefined }));
  });
}

/** 触发胶囊（输入框底栏那个）。 */
const trigger = (): HTMLButtonElement => host.querySelector('button')!;
const bodyText = (): string => document.body.textContent ?? '';
const spinnerCount = (): number => document.querySelectorAll('svg[aria-label="loading"]').length;
const dashboardSpinnerCount = (): number =>
  document.querySelectorAll('[data-model-dashboard-row] svg[aria-label="loading"]').length;

/** 打开抽屉 → 点主模型行进入模型列表视图。 */
function openModelsView(): void {
  act(() => {
    trigger().dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const mainRow = document.querySelector('[data-model-dashboard-row]');
  expect(mainRow, '未找到仪表盘主模型行').toBeTruthy();
  act(() => {
    mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('ModelEffortPicker 引擎启动期 loading（models.pending）', () => {
  it('pending：模型列表视图出现加载行（转圈 + 加载中… + 共享 data-model-loading 钩子）', () => {
    render(baseRuntime({ models: { current: 'workbuddy/global:deepseek-v4.1-flash', available: ['workbuddy/global:deepseek-v4.1-flash'], pending: true } }));
    openModelsView();
    expect(document.querySelector('[data-model-loading]')).not.toBeNull();
    expect(spinnerCount()).toBe(1);
    expect(bodyText()).toContain('加载中');
  });

  it('pending：仪表盘主模型行旁出现转圈', () => {
    render(baseRuntime({ models: { current: 'workbuddy/global:deepseek-v4.1-flash', available: ['workbuddy/global:deepseek-v4.1-flash'], pending: true } }));
    act(() => {
      trigger().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 抽屉刚打开即仪表盘：加载指示必须已经可见，不必先点进列表，且 spinner 处于 aria-hidden 并配本地化 sr-only status。
    expect(dashboardSpinnerCount()).toBe(1);
    expect(document.querySelector('[data-model-dashboard-row] svg[aria-label="loading"]')?.parentElement?.getAttribute('aria-hidden')).toBe('true');
    const statuses = [...document.querySelectorAll('[role="status"]')];
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.textContent).toContain('加载中…');
  });

  it('无 pending：仪表盘与列表视图均不出现加载行或转圈（防恒亮）', () => {
    render(baseRuntime());
    act(() => {
      trigger().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(dashboardSpinnerCount()).toBe(0);
    const mainRow = document.querySelector('[data-model-dashboard-row]');
    act(() => {
      mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-loading]')).toBeNull();
    expect(spinnerCount()).toBe(0);
    expect(bodyText()).not.toContain('加载中');
  });

  it('契约 380：远端会话 status=starting 但 runtime.models.pending 未置位时不本地重算转圈', () => {
    useRemoteStore.setState({
      sessions: [
        {
          id: 's1',
          engine: 'omp',
          title: 't',
          cwd: '',
          chatMode: 'chat',
          modelId: 'workbuddy/global:deepseek-v4.1-flash',
          permissionMode: 'default',
          planMode: false,
          status: 'starting',
          updatedAt: 0,
          pinned: false,
        } as never,
      ],
    });
    render(baseRuntime());
    act(() => {
      trigger().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(dashboardSpinnerCount()).toBe(0);
    act(() => {
      document.querySelector('[data-model-dashboard-row]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-loading]')).toBeNull();
    expect(spinnerCount()).toBe(0);
  });

  it('触发胶囊文本不含加载文案（宽度敏感位保持干净）', () => {
    render(baseRuntime({ models: { current: 'workbuddy/global:deepseek-v4.1-flash', available: ['workbuddy/global:deepseek-v4.1-flash'], pending: true } }));
    expect(trigger().textContent).not.toContain('加载中');
  });

  it('Codex 切换 Provider tab 时清空旧 browsingCatalog，pending 期间仅展示统一加载行且隐藏主 loading', async () => {
    let resolveTabC: ((value: unknown) => void) | undefined;
    mockClientCall.mockImplementation((method, params) => {
      if (method === 'session.getProviderCatalog') {
        const pid = (params as { providerId?: string } | undefined)?.providerId;
        if (pid === 'tab-b') {
          return Promise.resolve({
            providerId: 'tab-b',
            providerLabel: 'Tab B',
            models: [{ slug: 'b1', displayName: 'Model B1' }],
            source: 'probe',
            ready: true,
          });
        }
        if (pid === 'tab-c') {
          return new Promise((resolve) => {
            resolveTabC = resolve;
          });
        }
      }
      return Promise.resolve(undefined);
    });

    render(
      baseRuntime({
        models: { current: 'gpt-5', available: ['gpt-5'], pending: true },
        providerScope: {
          current: 'openai',
          currentLabel: 'OpenAI',
          effectiveMultiProvider: true,
          providers: [
            { id: 'openai', label: 'OpenAI', baseUrl: '', wireApi: 'responses', hasKey: true, ready: true },
            { id: 'tab-b', label: 'Tab B', baseUrl: 'https://b.example/v1', wireApi: 'responses', hasKey: true, ready: true },
            { id: 'tab-c', label: 'Tab C', baseUrl: 'https://c.example/v1', wireApi: 'responses', hasKey: true, ready: true },
          ],
        } as never,
      }),
      'codex',
    );
    openModelsView();
    expect(document.querySelector('[data-model-loading]')).not.toBeNull();

    // 切到 Tab B：应隐藏主列表 pending 加载行，拉取并呈现 b1
    await act(async () => {
      document.querySelector('[data-codex-provider-tab="tab-b"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('Model B1');
    expect(document.querySelector('[data-model-loading]')).toBeNull();

    // 切到 Tab C（请求挂起）：绝不可残留 Tab B 的 b1，且只渲染一条 codexProviderCatalogLoading 加载行
    await act(async () => {
      document.querySelector('[data-codex-provider-tab="tab-c"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).not.toContain('Model B1');
    const rows = document.querySelectorAll('[data-model-loading]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('正在获取该 Provider 模型列表…');
    expect(document.querySelector('[data-codex-provider-switcher] svg[aria-label="loading"]')).toBeNull();

    // 收口挂起请求，避免遗留 promise
    await act(async () => {
      resolveTabC?.({
        providerId: 'tab-c',
        providerLabel: 'Tab C',
        models: [{ slug: 'c1', displayName: 'Model C1' }],
        source: 'probe',
        ready: true,
      });
    });
    expect(document.body.textContent).toContain('Model C1');
    expect(document.querySelector('[data-model-loading]')).toBeNull();
  });

  it('Codex authUnknown Provider 不被误禁用；加载态空列表不显示鉴权报错', async () => {
    mockClientCall.mockImplementation((method) => {
      if (method === 'session.getProviderCatalog') {
        return new Promise(() => undefined);
      }
      return Promise.resolve(undefined);
    });
    render(
      baseRuntime({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        providerScope: {
          current: 'openai',
          currentLabel: 'OpenAI',
          effectiveMultiProvider: true,
          providers: [
            { id: 'openai', label: 'OpenAI', baseUrl: '', wireApi: 'responses', hasKey: true, ready: true },
            { id: 'unknown-p', label: 'UnknownP', baseUrl: 'https://u.example/v1', wireApi: 'responses', hasKey: true, ready: false, authUnknown: true },
          ],
        } as never,
      }),
      'codex',
    );
    openModelsView();
    await act(async () => {
      document.querySelector('[data-codex-provider-tab="unknown-p"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-codex-provider-tab="unknown-p"]')?.innerHTML).toContain('bg-ink-faint/50');
    const input = document.querySelector<HTMLInputElement>('input[type="text"]');
    expect(input).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input!, 'my-custom');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('正在获取该 Provider 模型列表…');
    expect(document.body.textContent).toContain('使用模型：my-custom');
    expect(document.body.textContent).not.toContain('鉴权');
  });

  it('非空目录搜索无匹配时保留自定义模型入口且不退回整表空加载态；切回 pending 主 Provider 仍显示加载行与转圈', async () => {
    mockClientCall.mockImplementation((method) => {
      if (method === 'session.getProviderCatalog') {
        return Promise.resolve({
          providerId: 'unknown-p',
          providerLabel: 'UnknownP',
          ready: true,
          source: 'probe',
          models: [{ slug: 'known-model', displayName: 'Known Model' }],
        });
      }
      return Promise.resolve(undefined);
    });
    render(
      baseRuntime({
        models: { current: 'gpt-5', available: ['gpt-5'], pending: true },
        providerScope: {
          current: 'openai',
          currentLabel: 'OpenAI',
          effectiveMultiProvider: true,
          providers: [
            { id: 'openai', label: 'OpenAI', baseUrl: '', wireApi: 'responses', hasKey: true, ready: true },
            { id: 'unknown-p', label: 'UnknownP', baseUrl: 'https://u.example/v1', wireApi: 'responses', hasKey: true, ready: false, authUnknown: true },
          ],
        } as never,
      }),
      'codex',
    );
    openModelsView();
    await act(async () => {
      document.querySelector('[data-codex-provider-tab="unknown-p"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('Known Model');
    const input = document.querySelector<HTMLInputElement>('input[type="text"]');
    expect(input).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input!, 'my-custom');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('my-custom');
    expect(document.body.textContent).not.toContain('正在获取该 Provider 模型列表…');
    expect(document.querySelector('[data-model-loading]')).toBeNull();

    // 切回主 Provider（models.pending === true）时清空查询并渲染统一加载行与转圈；非空目录搜索无匹配时仍显示无匹配文案
    await act(async () => {
      document.querySelector('[data-codex-provider-tab="openai"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-loading]')).not.toBeNull();
    expect(document.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    const mainInput = document.querySelector<HTMLInputElement>('input[type="text"]');
    expect(mainInput).toBeTruthy();
    await act(async () => {
      setter.call(mainInput!, 'zzz-no-match');
      mainInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-loading]')).not.toBeNull();
    expect(document.body.textContent).toContain('无匹配模型');
  });
});
