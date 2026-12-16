// @vitest-environment jsdom
/**
 * 桌面端 FilePreviewPanels (MdSelectionArea) & MdRender 回归测试：
 *  1. 磁盘 Markdown 文件预览（MdSelectionArea）渲染 `<div align="center">` / `<table>` / `<details>` 等安全 HTML；
 *  2. 相对工作区图片通过 `attachmentDataUrl` 解析并内联，越界相对路径（`../../etc/secret.png`）被拦截不发 IPC；
 *  3. `<script>` / `onerror` / `javascript:` 被剥离；
 *  4. 模型正文直出 `<MdRender>`（未传 `allowRawHtml`）仍保持禁止解析原始 HTML。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearMdPreviewImgCache } from '@shared-ui/components/MdPreviewImgView';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { MdRender } from '../MdRender';
import { MdSelectionArea, SandboxedHtmlPreview } from './FilePreviewPanels';

const SID = 's-desktop-md-html';

const makeSession = (): SessionMeta => ({
  id: SID,
  engine: 'codex',
  title: SID,
  cwd: '/repo',
  workspaceRoots: ['/repo'],
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const SAMPLE = `<div align="center">
  <img src="resources/icon.png" alt="CyberSlots" width="80" height="80" />
  <h1>CyberSlots</h1>
  <a href="./README.zh-CN.md">简体中文</a>
</div>

---

## Highlights

<table><tr><td align="center" width="50%"><sub><strong>Item</strong></sub></td></tr></table>
<details><summary>More</summary><p>Body</p></details>
<img src="../../etc/secret.png" alt="Escape" />
<script>alert(1)</script>
<img src="resources/icon.png" onerror="alert(2)" />
`;

describe('桌面端 MdSelectionArea —— Markdown 文件安全 HTML 与工作区图片解析', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let attachmentDataUrl: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    clearMdPreviewImgCache();
    attachmentDataUrl = vi.fn(async (p: string) =>
      p === '/repo/resources/icon.png' ? 'data:image/png;base64,DESKTOP_ICON' : null,
    );
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      attachmentDataUrl,
      fsResolve: vi.fn(async (_sid: string, raw: string) => `/repo/${raw}`),
      openIn: vi.fn(async () => undefined),
      webOpen: vi.fn(async () => undefined),
    };
    useChatStore.setState({
      activeSessionId: SID,
      sessions: [makeSession()],
    });
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host?.remove();
    clearMdPreviewImgCache();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('渲染安全 HTML 结构，工作区内相对图片调 attachmentDataUrl 加载，越界图片绝不读盘', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <MdSelectionArea
          text={SAMPLE}
          path="/repo/README.md"
          fileName="README.md"
          ext="md"
          sessionId={SID}
          addSelection={vi.fn()}
          t={(k) => k}
        />,
      );
    });
    await act(async () => {});

    const md = host.querySelector('.md-body');
    expect(md).toBeTruthy();
    expect(md!.querySelector('div[align="center"] h1')?.textContent).toBe('CyberSlots');
    expect((md!.querySelector('table td') as HTMLElement | null)?.style.textAlign).toBe('center');
    expect(md!.querySelector('details > summary')?.textContent).toBe('More');
    expect(md!.textContent).not.toContain('<div align="center">');

    // 工作区内图片已加载
    const loadedImgs = Array.from(md!.querySelectorAll('img')).map((img) => img.getAttribute('src'));
    expect(loadedImgs).toContain('data:image/png;base64,DESKTOP_ICON');

    // 越界路径 ../../etc/secret.png 折叠为 /etc/secret.png，被 isPathAllowedForMdImage 拦截，绝不调 attachmentDataUrl
    expect(attachmentDataUrl).toHaveBeenCalledWith('/repo/resources/icon.png');
    expect(attachmentDataUrl).not.toHaveBeenCalledWith('/etc/secret.png');
    expect(attachmentDataUrl).toHaveBeenCalledTimes(1);

    // 危险脚本与事件属性已被清洗
    expect(md!.querySelector('script')).toBeNull();
    expect(md!.innerHTML).not.toContain('onerror=');
  });

  it('模型正文默认 MdRender（无 allowRawHtml）不解析内嵌 HTML', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<MdRender text='<div align="center">model prose</div>' className="md-body" />);
    });

    expect(host.querySelector('.md-body div[align="center"]')).toBeNull();
    expect(host.textContent).toContain('<div align="center">model prose</div>');
  });

  it('SandboxedHtmlPreview：Vue/Vite 空 SPA 入口展示禁用脚本引导卡片而非白屏（不放开 cs-preview 脚本限制）', async () => {
    const htmlPreviewPublish = vi.fn(async () => ({
      ok: true as const,
      url: 'cs-preview://doc/p-test?r=1',
      mode: 'final' as const,
      kind: 'document' as const,
    }));
    const htmlPreviewRelease = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.htmlPreviewPublish = htmlPreviewPublish;
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.htmlPreviewRelease = htmlPreviewRelease;

    const onSwitchToCode = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const viteIndex = '<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>';
    await act(async () => {
      root!.render(
        <SandboxedHtmlPreview
          text={viteIndex}
          path="/repo/index.html"
          onSwitchToCode={onSwitchToCode}
        />,
      );
    });
    await act(async () => {});

    expect(htmlPreviewPublish).not.toHaveBeenCalled();
    expect(host.querySelector('iframe')).toBeNull();
    const notice = host.querySelector<HTMLElement>('[data-html-empty-notice="scripts-blocked"]');
    expect(notice).toBeTruthy();
    expect(notice!.textContent).toContain('npm run dev');
    const switchBtn = host.querySelector<HTMLButtonElement>('button[data-action="html-empty-to-code"]');
    expect(switchBtn).toBeTruthy();
    await act(async () => {
      switchBtn!.click();
    });
    expect(onSwitchToCode).toHaveBeenCalledTimes(1);
  });

  it('SandboxedHtmlPreview：含静态内容 + 模块脚本走严格 block 沙箱并出提示条；运行期回报 empty=true 时切为引导页', async () => {
    const htmlPreviewPublish = vi.fn(async () => ({
      ok: true as const,
      url: 'cs-preview://doc/p-test?r=2',
      mode: 'final' as const,
      kind: 'document' as const,
    }));
    const htmlPreviewRelease = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.htmlPreviewPublish = htmlPreviewPublish;
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.htmlPreviewRelease = htmlPreviewRelease;

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const partialHtml = '<!doctype html><html><body><p>Shell</p><script type="module" src="/src/main.js"></script></body></html>';
    await act(async () => {
      root!.render(<SandboxedHtmlPreview text={partialHtml} path="/repo/index.html" />);
    });
    await act(async () => {});

    expect(htmlPreviewPublish).toHaveBeenCalledTimes(1);
    expect(htmlPreviewPublish).toHaveBeenCalledWith(
      expect.objectContaining({ policy: { scripts: 'block', external: 'block' } }),
    );
    expect(host.querySelector('[data-html-script-banner]')).toBeTruthy();
    const iframe = host.querySelector('iframe')!;
    expect(iframe).toBeTruthy();

    // 模拟沙箱 runtime 上报主体实际不可见（empty: true）
    const fakeWin = {} as MessageEventSource;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: { source: 'cs-preview', type: 'height', height: 600, empty: true },
        }),
      );
    });
    expect(host.querySelector('[data-html-empty-notice="scripts-blocked"]')).toBeTruthy();
  });

  it('磁盘 Markdown 预览高亮围栏代码块、保留原始 HTML <pre> 与正文行，且不触发正文误判降级', async () => {
    const mdDoc = [
      '<think>',
      'disk think example line',
      '</think>',
      '',
      '```ts',
      'export const greet = (name: string): string => `hi ${name}`;',
      '```',
      '',
      '<pre><code><span>raw span pre</span></code></pre>',
      '<pre dir="rtl" title="raw-title">plain pre block</pre>',
      '',
      '```ts',
      '## 假正文标题',
      '',
      '1. 列表一',
      '2. 列表二',
      '```',
    ].join('\n');

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <MdSelectionArea
          text={mdDoc}
          path="/repo/GUIDE.md"
          fileName="GUIDE.md"
          ext="md"
          sessionId={SID}
          addSelection={vi.fn()}
          t={(k) => k}
        />,
      );
    });
    await act(async () => {});

    expect(host.querySelector('.md-code-block pre .hljs-keyword')).toBeTruthy();
    const rawPreSpans = Array.from(host.querySelectorAll('pre'))
      .filter((p) => !p.closest('.md-code-block'))
      .map((p) => p.querySelector('code span')?.textContent);
    expect(rawPreSpans).toContain('raw span pre');
    expect(host.querySelector('pre[dir="rtl"][title="raw-title"]')?.textContent).toBe('plain pre block');
    expect(host.textContent).toContain('disk think example line');
    expect(host.querySelector('[data-md-prose-fallback]')).toBeNull();
  });
});
