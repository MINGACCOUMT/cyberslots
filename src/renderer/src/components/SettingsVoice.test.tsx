// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { VoiceSection } from './SettingsVoice';

const roots: Root[] = [];

function mount(settings: AppSettings, commit: (patch: Partial<AppSettings>) => void): HTMLDivElement {
  useChatStore.setState({ settings });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<VoiceSection settings={settings} commit={commit} />);
  });
  return container;
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
  useChatStore.setState({ settings: null });
});

describe('SettingsVoice · 桌面端语音输入开关', () => {
  it('总开关关闭时不显示桌面端语音输入子开关', () => {
    const container = mount(
      { language: 'zh', stt: { enabled: false, desktopEnabled: false, provider: 'tencent-asr', languageCodes: [], customVocabulary: [] } } as never,
      vi.fn(),
    );
    expect(container.querySelector('button[aria-label="桌面端语音输入"]')).toBeNull();
  });

  it('总开关开启后显示桌面端语音输入开关，切换写出 desktopEnabled', () => {
    const commit = vi.fn();
    const container = mount(
      { language: 'zh', stt: { enabled: true, desktopEnabled: false, provider: 'tencent-asr', languageCodes: [], customVocabulary: [] } } as never,
      commit,
    );
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="桌面端语音输入"]');
    expect(toggle).not.toBeNull();
    act(() => toggle!.click());
    expect(commit).toHaveBeenCalledWith({
      stt: expect.objectContaining({ enabled: true, desktopEnabled: true, provider: 'tencent-asr' }),
    });
  });

  it('连续快速修改不互相覆盖；hasSecretKey/hasPrivateKey 显示已配置占位且改非密钥字段不抹原密钥', () => {
    const commit = vi.fn();
    const container = mount(
      {
        language: 'zh',
        stt: {
          enabled: true,
          desktopEnabled: false,
          provider: 'tencent-asr',
          languageCodes: [],
          customVocabulary: [],
          tencentAsr: { secretId: 'AKID-1', secretKey: '', hasSecretKey: true, appId: '1250000000' },
          vertex: {
            projectId: 'proj-1',
            location: 'global',
            clientEmail: 'svc@proj-1.iam.gserviceaccount.com',
            privateKey: '',
            hasPrivateKey: true,
          },
        },
      } as never,
      commit,
    );

    const keyInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(keyInput?.placeholder).toContain('已配置');
    expect(keyInput?.value).toBe('');

    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="桌面端语音输入"]')!;
    act(() => toggle.click());
    const idInput = container.querySelector<HTMLInputElement>('input[placeholder*="AKID"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(idInput, 'AKID-2');
      idInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const lastCall = commit.mock.calls.at(-1)?.[0] as { stt?: { desktopEnabled?: boolean; tencentAsr?: { secretId?: string; secretKey?: string } } };
    expect(lastCall.stt?.desktopEnabled).toBe(true);
    expect(lastCall.stt?.tencentAsr?.secretId).toBe('AKID-2');
    expect(lastCall.stt?.tencentAsr?.secretKey).toBe('');
  });

  it('切到 Vertex 后显示私钥已配置占位，粘贴非法 SA JSON 给出错误反馈且不提交', () => {
    const commit = vi.fn();
    const container = mount(
      {
        language: 'zh',
        stt: {
          enabled: true,
          desktopEnabled: true,
          provider: 'gemini-vertex',
          languageCodes: [],
          customVocabulary: [],
          vertex: {
            projectId: 'proj-1',
            location: 'global',
            clientEmail: 'svc@proj-1.iam.gserviceaccount.com',
            privateKey: '',
            hasPrivateKey: true,
          },
        },
      } as never,
      commit,
    );
    const textareas = container.querySelectorAll<HTMLTextAreaElement>('textarea');
    expect(textareas[1]?.placeholder).toContain('已配置');

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(textareas[0]!, '{"type":"service_account"');
      textareas[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(commit).not.toHaveBeenCalled();
    expect(container.textContent).toContain('JSON 格式无效');
  });

  it('粘贴合法 SA JSON 后连续修改 projectId 不重发 serviceAccountJson；清空 secretKey 草稿后切开关不重发旧密钥', () => {
    const commit = vi.fn();
    const container = mount(
      {
        language: 'zh',
        stt: {
          enabled: true,
          desktopEnabled: true,
          provider: 'gemini-vertex',
          languageCodes: [],
          customVocabulary: [],
          vertex: {
            projectId: 'p1',
            location: 'global',
            clientEmail: 'svc@p1.iam.gserviceaccount.com',
            privateKey: '',
            hasPrivateKey: true,
          },
        },
      } as never,
      commit,
    );
    const ta = container.querySelectorAll<HTMLTextAreaElement>('textarea')[0]!;
    const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const validSa = JSON.stringify({
      type: 'service_account',
      project_id: 'p-json',
      client_email: 'a@b.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----\n',
    });
    act(() => {
      taSetter.call(ta, validSa);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const projInput = container.querySelector<HTMLInputElement>('input[placeholder="my-gcp-project"]')!;
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      inputSetter.call(projInput, 'p-manual');
      projInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const secondVertex = (commit.mock.calls.at(-1)?.[0] as { stt?: { vertex?: Record<string, unknown> } }).stt?.vertex;
    expect(secondVertex?.projectId).toBe('p-manual');
    expect(secondVertex?.serviceAccountJson).toBeUndefined();
    expect(secondVertex?.privateKey).toBe('');

    // 非法 JSON 报错在同根切走 provider 并切回后重置
    act(() => {
      taSetter.call(ta, '{"type":"bad');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('JSON 格式无效');
    const root = roots.at(-1)!;
    const baseVertexSettings = {
      language: 'zh',
      stt: {
        enabled: true,
        desktopEnabled: true,
        provider: 'gemini-vertex',
        languageCodes: [],
        customVocabulary: [],
        vertex: {
          projectId: 'p1',
          location: 'global',
          clientEmail: 'svc@p1.iam.gserviceaccount.com',
          privateKey: '',
          hasPrivateKey: true,
        },
      },
    } as never;
    act(() => {
      root.render(
        <VoiceSection
          settings={{
            language: 'zh',
            stt: {
              enabled: true,
              desktopEnabled: true,
              provider: 'tencent-asr',
              languageCodes: [],
              customVocabulary: [],
              tencentAsr: { secretId: 'AKID-1', secretKey: '', hasSecretKey: false },
            },
          } as never}
          commit={commit}
        />,
      );
    });
    act(() => {
      root.render(<VoiceSection settings={baseVertexSettings} commit={commit} />);
    });
    expect(container.textContent).not.toContain('JSON 格式无效');

    const providerContainer = mount(
      {
        language: 'zh',
        stt: {
          enabled: true,
          desktopEnabled: true,
          provider: 'tencent-asr',
          languageCodes: [],
          customVocabulary: [],
          tencentAsr: { secretId: 'AKID-1', secretKey: '', hasSecretKey: false },
        },
      } as never,
      commit,
    );
    const keyInput = providerContainer.querySelector<HTMLInputElement>('input[type="password"]')!;
    act(() => {
      inputSetter.call(keyInput, 'TEMP-SECRET');
      keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      inputSetter.call(keyInput, '');
      keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const toggle = providerContainer.querySelector<HTMLButtonElement>('button[aria-label="桌面端语音输入"]')!;
    act(() => toggle.click());
    const lastTencent = (commit.mock.calls.at(-1)?.[0] as { stt?: { tencentAsr?: { secretKey?: string } } }).stt?.tencentAsr;
    expect(lastTencent?.secretKey).toBe('');
  });
});
