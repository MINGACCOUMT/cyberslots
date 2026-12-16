// @vitest-environment jsdom
/**
 * 报错复核层契约：
 *  ① 打开时拉取主进程报错快照，展示 console/network 计数；
 *  ② 输入框支持 Ctrl+V 贴图，缩略图落盘后作为附件交给 sendWebErrorReport；
 *  ③ 脱敏闸取消（store 返回 false）时不关闭复核层，保留用户草稿。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import type { WebErrorReport } from '@shared/webBrowser';
import {
  beginPasteSave,
  getOrCreateWebTabMemory,
  isPasteSaveValid,
  makeWebPasteOwnerKey,
  peekWebTabMemory,
} from '../store/rightPanelMemoryStore';
import { useChatStore } from '../store/chatStore';
import { useWebPermissionStore } from '../store/webPermissionStore';
import { WebWorkbenchHostProvider, type WebWorkbenchHost } from '../web/host/WebWorkbenchHost';
import WebErrorReportReview from './WebErrorReportReview';
import WebPermissionDialog from './WebPermissionDialog';

const SID = 's-error-review';
const report: WebErrorReport = {
  url: 'http://localhost:4511/ui/chat',
  title: '本地调试页',
  ownership: 'local',
  viewport: { width: 1280, height: 800 },
  consoleErrors: ['TypeError: boom'],
  netErrors: ['GET /api/x -> 500'],
};

let container: HTMLDivElement;
let root: Root;
let sendWebErrorReport: ReturnType<typeof vi.fn>;
let webErrorReport: ReturnType<typeof vi.fn>;
let attachmentSaveTemp: ReturnType<typeof vi.fn>;
let origCreateObjectURL: typeof URL.createObjectURL;
let origRevokeObjectURL: typeof URL.revokeObjectURL;
let origSend: unknown;
let origCyber: unknown;

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

function pasteImage(textarea: HTMLTextAreaElement, file: File): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { items: [{ type: file.type, getAsFile: () => file }] },
  });
  textarea.dispatchEvent(event);
}

/** React 受控 textarea 必须走原生 value setter + input 事件，直接改 value 不会触发 onChange。 */
function typeNote(textarea: HTMLTextAreaElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, text);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  origSend = useChatStore.getState().sendWebErrorReport;
  origCyber = window.cyberslots;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  sendWebErrorReport = vi.fn(async () => true);
  webErrorReport = vi.fn(async () => report);
  attachmentSaveTemp = vi.fn(async () => 'C:/tmp/pasted.png');
  useChatStore.setState({
    sendWebErrorReport: sendWebErrorReport as never,
    settings: { language: 'zh', browser: {} } as unknown as AppSettings,
  });
  window.cyberslots = {
    ...window.cyberslots,
    webErrorReport,
    attachmentSaveTemp,
  } as never;
  origCreateObjectURL = URL.createObjectURL;
  origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:mock');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useChatStore.setState({ sendWebErrorReport: origSend as never });
  window.cyberslots = origCyber as never;
  URL.createObjectURL = origCreateObjectURL;
  URL.revokeObjectURL = origRevokeObjectURL;
});

describe('WebErrorReportReview', () => {
  it('展示报错计数，贴图后携带说明与附件发送', async () => {
    await act(async () => {
      root.render(<WebErrorReportReview sessionId={SID} onClose={() => undefined} />);
    });
    await flush();
    expect(webErrorReport).toHaveBeenCalledWith(SID);
    expect(container.textContent).toContain('Console 错误 1 条');
    expect(container.textContent).toContain('网络错误 1 条');

    const textarea = container.querySelector('textarea')!;
    act(() => typeNote(textarea, '期望点击后不报错'));
    const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
    if (typeof file.arrayBuffer !== 'function') {
      Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1, 2, 3]).buffer });
    }
    act(() => pasteImage(textarea, file));
    await flush();

    const send = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent'));
    await act(async () => {
      send?.click();
    });
    await flush();
    expect(sendWebErrorReport).toHaveBeenCalledWith(SID, {
      note: '期望点击后不报错',
      attachments: ['C:/tmp/pasted.png'],
    });
  });

  it('脱敏闸取消时不关闭复核层', async () => {
    sendWebErrorReport.mockResolvedValue(false);
    const onClose = vi.fn();
    await act(async () => {
      root.render(<WebErrorReportReview sessionId={SID} onClose={onClose} />);
    });
    await flush();
    const textarea = container.querySelector('textarea')!;
    act(() => typeNote(textarea, '补充说明'));
    const send = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent'));
    await act(async () => {
      send?.click();
    });
    await flush();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('遮罩采用自适应毛玻璃 modal-backdrop 且弹窗无上下分隔线、关闭按钮为正圆圆钮', async () => {
    await act(async () => {
      root.render(<WebErrorReportReview sessionId={SID} onClose={() => undefined} />);
    });
    await flush();

    // 遮罩蒙层必须采用自适应毛玻璃类名 modal-backdrop，杜绝 bg-black/ 水泥灰脏补丁
    const backdrop = container.firstElementChild as HTMLElement;
    expect(backdrop.className).toContain('modal-backdrop');
    expect(backdrop.className).not.toContain('bg-black/');

    // 弹窗本体内顶栏和底栏均不应有实体分割线
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    const topBar = dialog.firstElementChild as HTMLElement;
    expect(topBar.className).not.toContain('border-b');
    const bottomBar = dialog.lastElementChild as HTMLElement;
    expect(bottomBar.className).not.toContain('border-t');

    // 右上角取消/关闭按钮遵循契约 234 正圆圆钮
    const closeBtn = topBar.querySelector('button[aria-label="取消"]') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    expect(closeBtn.className).toContain('rounded-full');
  });

  it('在途卸载仍按返回结果清理草稿，无 key 切 tab 立即重置 sending 锁且 Esc 不穿透', async () => {
    let resolveFirst!: (v: boolean) => void;
    const sendErrorReport = vi.fn(
      () => new Promise<boolean>((resolve) => { resolveFirst = resolve; }),
    );
    let currentWebView = { activeTabId: 'tab-1', epoch: 1 } as never;
    const subs = new Set<() => void>();
    const onClose = vi.fn();
    const escHandlers: Array<() => void> = [];
    const fakeHost: WebWorkbenchHost = {
      mode: 'popup',
      sessionId: SID,
      getWebView: () => currentWebView,
      subscribeWebView: (cb) => {
        subs.add(cb);
        return () => subs.delete(cb);
      },
      getDownloads: () => [],
      subscribeDownloads: () => () => undefined,
      setDownloads: vi.fn(),
      removeRecordingStep: vi.fn(),
      moveRecordingStep: vi.fn(),
      deliverRecording: vi.fn(async () => ({ cleared: true, outcome: 'sent' as const })),
      discardRecording: vi.fn(async () => true),
      sendErrorReport,
      sendDebugReport: vi.fn(async () => 'sent' as const),
      isSessionArchived: () => false,
      toast: vi.fn(),
      registerPopupEsc: (fn) => {
        escHandlers.push(fn);
        return () => {
          const idx = escHandlers.indexOf(fn);
          if (idx >= 0) escHandlers.splice(idx, 1);
        };
      },
    };

    const m1 = getOrCreateWebTabMemory(SID, 1, 'tab-1')!;
    m1.errorReview = { draft: 'tab1 draft', pastedImagePaths: ['/tmp/e1.png'], scrollTop: 0 };
    const m2 = getOrCreateWebTabMemory(SID, 1, 'tab-2')!;
    m2.errorReview = { draft: 'tab2 draft', pastedImagePaths: ['/tmp/e2.png'], scrollTop: 0 };

    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebErrorReportReview sessionId={SID} docked onClose={onClose} />
        </WebWorkbenchHostProvider>,
      );
    });
    await flush();

    // docked 模式挂 region 且不用全屏 modal-backdrop
    const rootDiv = container.firstElementChild as HTMLElement;
    expect(rootDiv.className).not.toContain('modal-backdrop');
    expect(container.querySelector('[role="region"]')).toBeTruthy();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('tab1 draft');

    const sendBtn = () => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent')) as HTMLButtonElement;
    await act(async () => {
      sendBtn().click();
    });
    expect(sendBtn().disabled).toBe(true);

    // sending 期间 Esc 仍被捕获但不会关闭浮层，也不穿透
    expect(escHandlers.length).toBeGreaterThanOrEqual(1);
    act(() => escHandlers.at(-1)!());
    expect(onClose).not.toHaveBeenCalled();

    // 无 key 切换到 tab-2：sending 锁必须立刻释放，tab-2 可正常操作
    await act(async () => {
      currentWebView = { activeTabId: 'tab-2', epoch: 1 } as never;
      subs.forEach((cb) => cb());
    });
    await flush();
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('tab2 draft');
    expect(sendBtn().disabled).toBe(false);

    // tab-1 迟到成功只清理 tab-1 内存，不误关或清空 tab-2
    await act(async () => {
      resolveFirst(true);
      await Promise.resolve();
    });
    await flush();
    expect(peekWebTabMemory(SID, 1, 'tab-1')?.errorReview).toEqual({ draft: '', pastedImagePaths: [], scrollTop: 0 });
    expect(peekWebTabMemory(SID, 1, 'tab-2')?.errorReview.draft).toBe('tab2 draft');
    expect(onClose).not.toHaveBeenCalled();

    // 发送途中直接卸载组件：ok=true 必须清空原草稿；ok=false 保留草稿
    let resolveUnmountOk!: (v: boolean) => void;
    sendErrorReport.mockImplementationOnce(() => new Promise<boolean>((r) => { resolveUnmountOk = r; }));
    await act(async () => {
      sendBtn().click();
    });
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      resolveUnmountOk(true);
      await Promise.resolve();
    });
    expect(peekWebTabMemory(SID, 1, 'tab-2')?.errorReview).toEqual({ draft: '', pastedImagePaths: [], scrollTop: 0 });
    // 为 afterEach 重建空白 root 避免二次卸载报错
    root = createRoot(container);
  });

  it('切 tab 立即释放上一 tab blob preview URL，且 send 完成后仅递增 error-review 代次并保留 submit 后新编辑草稿', async () => {
    let currentWebView = { activeTabId: 'tab-r1', epoch: 1 } as never;
    const subs = new Set<() => void>();
    let resolvePost!: (v: boolean) => void;
    const fakeHost: WebWorkbenchHost = {
      mode: 'popup',
      sessionId: SID,
      getWebView: () => currentWebView,
      subscribeWebView: (l) => {
        subs.add(l);
        return () => subs.delete(l);
      },
      getDownloads: () => [],
      subscribeDownloads: () => () => undefined,
      setDownloads: vi.fn(),
      removeRecordingStep: vi.fn(),
      moveRecordingStep: vi.fn(),
      deliverRecording: vi.fn(async () => ({ cleared: true, outcome: 'sent' as const })),
      discardRecording: vi.fn(async () => true),
      sendErrorReport: vi.fn(() => new Promise<boolean>((r) => { resolvePost = r; })),
      sendDebugReport: vi.fn(async () => 'sent' as const),
      isSessionArchived: () => false,
      toast: vi.fn(),
    };

    const m1 = getOrCreateWebTabMemory(SID, 1, 'tab-r1')!;
    m1.errorReview = { draft: 'first', pastedImagePaths: [], scrollTop: 0 };
    getOrCreateWebTabMemory(SID, 1, 'tab-r2')!.errorReview = { draft: 'second', pastedImagePaths: [], scrollTop: 0 };

    const recOwnerKey = makeWebPasteOwnerKey(1, 'tab-r1', 'recording-review');
    const recEpoch = beginPasteSave(SID, recOwnerKey, 'rec-tok')!;

    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebErrorReportReview sessionId={SID} docked onClose={vi.fn()} />
        </WebWorkbenchHostProvider>,
      );
    });
    await flush();

    // 贴一张图产生 blob:mock 预览并等待保存完成
    const textarea = container.querySelector('textarea')!;
    const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' });
    if (typeof file.arrayBuffer !== 'function') {
      Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1, 2, 3]).buffer });
    }
    act(() => pasteImage(textarea, file));
    await flush();

    // 切去 tab-r2 时必须立即释放被丢弃的 blob:mock URL
    await act(async () => {
      currentWebView = { activeTabId: 'tab-r2', epoch: 1 } as never;
      subs.forEach((cb) => cb());
    });
    await flush();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock');

    // 切回 tab-r1 触发发送，并在途中修改草稿 → 完成后不覆盖新草稿且不废除 recording-review 贴图令牌
    await act(async () => {
      currentWebView = { activeTabId: 'tab-r1', epoch: 1 } as never;
      subs.forEach((cb) => cb());
    });
    await flush();

    const sendBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent')) as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    act(() => typeNote(container.querySelector('textarea')!, 'typed-after-send'));
    await flush();

    await act(async () => {
      resolvePost(true);
      await Promise.resolve();
    });
    expect(peekWebTabMemory(SID, 1, 'tab-r1')?.errorReview.draft).toBe('typed-after-send');
    expect(isPasteSaveValid(SID, recOwnerKey, recEpoch)).toBe(true);
  });

  it('顶层无 Layer 栈权限弹窗打开时 Esc 仅关权限弹窗，不误清空底下的报错复核草稿', async () => {
    const onClose = vi.fn();
    useWebPermissionStore.setState({ pending: null });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      ...window.cyberslots,
      webPermissionAnswer: vi.fn(async () => undefined),
    };
    const fakeHost: WebWorkbenchHost = {
      mode: 'dock',
      sessionId: SID,
      getWebView: () => undefined,
      subscribeWebView: () => () => undefined,
      getDownloads: () => [],
      subscribeDownloads: () => () => undefined,
      setDownloads: vi.fn(),
      removeRecordingStep: vi.fn(),
      moveRecordingStep: vi.fn(),
      deliverRecording: vi.fn(async () => ({ cleared: true, outcome: 'sent' as const })),
      discardRecording: vi.fn(async () => true),
      sendErrorReport: vi.fn(async () => true),
      sendDebugReport: vi.fn(async () => 'sent' as const),
      isSessionArchived: () => false,
      toast: vi.fn(),
    };

    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebErrorReportReview sessionId={SID} docked onClose={onClose} />
          <WebPermissionDialog />
        </WebWorkbenchHostProvider>,
      );
    });
    await flush();

    const textarea = container.querySelector('textarea')!;
    act(() => typeNote(textarea, 'precious-unsent-note'));
    await flush();

    // 后挂载的 WebPermissionDialog 打开在上方（无 LayerSurface）
    await act(async () => {
      useWebPermissionStore.setState({
        pending: { requestId: 'perm-top', sessionId: SID, origin: 'https://example.test', permission: 'geolocation' },
      });
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useWebPermissionStore.getState().pending).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')?.value).toBe('precious-unsent-note');
  });
});
