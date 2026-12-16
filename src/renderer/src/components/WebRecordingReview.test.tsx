// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebRecordingStep } from '@shared/webBrowser';
import {
  beginPasteSave,
  getOrCreateWebTabMemory,
  isPasteSaveValid,
  makeWebPasteOwnerKey,
  peekWebTabMemory,
} from '../store/rightPanelMemoryStore';
import { useChatStore } from '../store/chatStore';
import { WebWorkbenchHostProvider, type WebWorkbenchHost } from '../web/host/WebWorkbenchHost';
import WebRecordingReview from './WebRecordingReview';

const SID = 's-record-review';
const steps: WebRecordingStep[] = [
  {
    id: 'step-1',
    createdAt: Date.now(),
    action: 'click',
    selector: '#submit-btn',
    url: 'https://example.com/checkout',
    title: 'Checkout',
    ownership: 'local',
  },
];

let container: HTMLDivElement;
let root: Root;
let deliverWebRecording: ReturnType<typeof vi.fn>;
let origDeliver: unknown;

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

function typeNote(textarea: HTMLTextAreaElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, text);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  origDeliver = useChatStore.getState().deliverWebRecording;
  deliverWebRecording = vi.fn().mockResolvedValue(true);
  useChatStore.setState({
    deliverWebRecording: deliverWebRecording as unknown as typeof origDeliver,
  } as unknown as Partial<ReturnType<typeof useChatStore.getState>>);

  (window as unknown as { cyberslots: unknown }).cyberslots = {
    attachmentSaveTemp: vi.fn(),
  };

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useChatStore.setState({ deliverWebRecording: origDeliver as unknown as typeof origDeliver } as unknown as Partial<ReturnType<typeof useChatStore.getState>>);
});

describe('WebRecordingReview', () => {
  it('底部输入框采用一体化卡片样式，无顶部 border-t 分隔线，底栏无冗余小字', async () => {
    await act(async () => {
      root.render(
        <WebRecordingReview
          sessionId={SID}
          steps={steps}
          archived={false}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    // 1. 无 border-t 分割线
    const borderT = container.querySelector('.border-t');
    expect(borderT).toBeNull();

    // 2. 存在 pb-5 对齐主对话的 mini composer 容器
    const composerCard = container.querySelector('.rounded-modal');
    expect(composerCard).not.toBeNull();
    expect(composerCard?.parentElement?.className).toContain('pb-5');

    // 3. 不再渲染冗余帮助小字（webRecordReviewHint）
    expect(container.textContent).not.toContain('检查步骤、补充说明后可发送给 Agent');

    // 4. 输入框具备正确的 placeholder
    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.placeholder).toContain('想让 Agent 做什么');
  });

  it('点击「放入输入框」和「发送给 Agent」能正确提交', async () => {
    await act(async () => {
      root.render(
        <WebRecordingReview
          sessionId={SID}
          steps={steps}
          archived={false}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    const textarea = container.querySelector('textarea')!;
    act(() => {
      typeNote(textarea, '请帮我完成这一步');
    });
    await flush();

    const buttons = [...container.querySelectorAll('button')];
    const toChatBtn = buttons.find((b) => b.textContent?.includes('放入输入框'));
    const sendBtn = buttons.find((b) => b.textContent?.includes('发送给 Agent'));

    expect(toChatBtn).toBeDefined();
    expect(sendBtn).toBeDefined();

    // 点击放入输入框
    await act(async () => {
      toChatBtn!.click();
    });
    await flush();

    expect(deliverWebRecording).toHaveBeenCalledWith(SID, 'tochat', {
      note: '请帮我完成这一步',
      attachments: [],
      // 合并后组件多带「附带网络明细」开关（默认关）
      includeNetwork: false,
      onOutcome: expect.any(Function),
    });

    // 点击发送给 Agent
    await act(async () => {
      sendBtn!.click();
    });
    await flush();

    expect(deliverWebRecording).toHaveBeenCalledWith(SID, 'send', {
      note: '请帮我完成这一步',
      attachments: [],
      includeNetwork: false,
      onOutcome: expect.any(Function),
    });
  });

  it('已归档状态下输入框与操作按钮被正确禁用', async () => {
    await act(async () => {
      root.render(
        <WebRecordingReview
          sessionId={SID}
          steps={steps}
          archived={true}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    const buttons = [...container.querySelectorAll('button')];
    const toChatBtn = buttons.find((b) => b.textContent?.includes('放入输入框'));
    const sendBtn = buttons.find((b) => b.textContent?.includes('发送给 Agent'));

    expect(toChatBtn?.hasAttribute('disabled')).toBe(true);
    expect(sendBtn?.hasAttribute('disabled')).toBe(true);
  });

  it('点击「复制 Playwright 测试脚本」将生成的可运行脚本写入剪贴板', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    await act(async () => {
      root.render(
        <WebRecordingReview
          sessionId={SID}
          steps={steps}
          archived={false}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    const copyBtn = container.querySelector<HTMLButtonElement>('[data-copy-playwright="true"]');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.disabled).toBe(false);

    await act(async () => {
      copyBtn!.click();
    });
    await flush();

    expect(writeText).toHaveBeenCalledTimes(1);
    const payload = writeText.mock.calls[0]?.[0] as string;
    expect(payload).toContain("import { test, expect } from '@playwright/test';");
    expect(payload).toContain("page.locator('#submit-btn').click()");
  });

  it('discard 失败时保留备注与内存且在途期间禁用按钮；异步交付跨 tab 切走不清空新 tab 草稿', async () => {
    let resolveDiscard!: (v: boolean) => void;
    const discardRecording = vi.fn(
      () => new Promise<boolean>((resolve) => { resolveDiscard = resolve; }),
    );
    let resolveDeliver!: (v: { cleared: boolean; outcome: 'sent' }) => void;
    const deliverRecording = vi.fn(
      () => new Promise<{ cleared: boolean; outcome: 'sent' }>((resolve) => { resolveDeliver = resolve; }),
    );
    const fakeWebView = { activeTabId: 'tab-1', epoch: 1 } as never;
    const fakeHost: WebWorkbenchHost = {
      mode: 'popup',
      sessionId: SID,
      getWebView: () => fakeWebView,
      subscribeWebView: () => () => undefined,
      getDownloads: () => [],
      subscribeDownloads: () => () => undefined,
      setDownloads: vi.fn(),
      removeRecordingStep: vi.fn(),
      moveRecordingStep: vi.fn(),
      deliverRecording,
      discardRecording,
      sendErrorReport: vi.fn(async () => true),
      sendDebugReport: vi.fn(async () => 'sent' as const),
      isSessionArchived: () => false,
      toast: vi.fn(),
    };

    const tm1 = getOrCreateWebTabMemory(SID, 1, 'tab-1')!;
    tm1.recordingReview = { startedAt: 1, includeNet: false, draft: 'keep my draft', pastedImagePaths: ['/tmp/shot.png'], stepsScrollTop: 0 };

    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebRecordingReview sessionId={SID} tabId="tab-1" steps={steps} archived={false} onClose={vi.fn()} />
        </WebWorkbenchHostProvider>,
      );
    });
    await flush();

    const textarea = container.querySelector('textarea')!;
    expect(textarea.value).toBe('keep my draft');

    // 点丢弃期间禁用发送与丢弃钮
    const buttons = [...container.querySelectorAll('button')];
    const discardBtn = buttons.find((b) => b.querySelector('.lucide-trash2'))!;
    const sendBtn = buttons.find((b) => b.textContent?.includes('发送给 Agent'))!;
    await act(async () => {
      discardBtn.click();
    });
    expect(discardBtn.disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);

    // 丢弃失败：备注、粘贴图与 memory 完整保留
    await act(async () => {
      resolveDiscard(false);
      await Promise.resolve();
    });
    await flush();
    expect(textarea.value).toBe('keep my draft');
    expect(peekWebTabMemory(SID, 1, 'tab-1')?.recordingReview?.pastedImagePaths).toEqual(['/tmp/shot.png']);
    expect(sendBtn.disabled).toBe(false);

    // 点发送 tab-1 后在途切去 tab-2：tab-1 完成清理不得清掉 tab-2 的备注
    const tm2 = getOrCreateWebTabMemory(SID, 1, 'tab-2')!;
    tm2.recordingReview = { startedAt: 2, includeNet: false, draft: 'tab2 draft', pastedImagePaths: ['/tmp/t2.png'], stepsScrollTop: 0 };

    await act(async () => {
      sendBtn.click();
    });
    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebRecordingReview key="tab-2" sessionId={SID} tabId="tab-2" steps={steps} archived={false} onClose={vi.fn()} />
        </WebWorkbenchHostProvider>,
      );
    });
    await act(async () => {
      resolveDeliver({ cleared: true, outcome: 'sent' });
      await Promise.resolve();
    });
    await flush();

    expect(peekWebTabMemory(SID, 1, 'tab-1')?.recordingReview).toBeNull();
    expect(peekWebTabMemory(SID, 1, 'tab-2')?.recordingReview?.draft).toBe('tab2 draft');
    expect(peekWebTabMemory(SID, 1, 'tab-2')?.recordingReview?.pastedImagePaths).toEqual(['/tmp/t2.png']);
    expect(container.querySelector('textarea')!.value).toBe('tab2 draft');
  });

  it('无 key 跨 tab 切换时在途 busy 锁立刻释放，新 tab 按钮与 Esc 正常响应', async () => {
    let resolveFirst!: (v: { cleared: boolean; outcome: 'sent' }) => void;
    const deliverRecording = vi.fn(
      () => new Promise<{ cleared: boolean; outcome: 'sent' }>((resolve) => { resolveFirst = resolve; }),
    );
    const escHandlers: Array<() => void> = [];
    const onClose = vi.fn();
    const fakeWebView = { activeTabId: 'tab-1', epoch: 1 } as never;
    const fakeHost: WebWorkbenchHost = {
      mode: 'popup',
      sessionId: SID,
      getWebView: () => fakeWebView,
      subscribeWebView: () => () => undefined,
      getDownloads: () => [],
      subscribeDownloads: () => () => undefined,
      setDownloads: vi.fn(),
      removeRecordingStep: vi.fn(),
      moveRecordingStep: vi.fn(),
      deliverRecording,
      discardRecording: vi.fn(async () => true),
      sendErrorReport: vi.fn(async () => true),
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
    m1.recordingReview = { startedAt: 1, includeNet: false, draft: 't1', pastedImagePaths: [], stepsScrollTop: 0 };
    const m2 = getOrCreateWebTabMemory(SID, 1, 'tab-2')!;
    m2.recordingReview = { startedAt: 2, includeNet: false, draft: 't2', pastedImagePaths: [], stepsScrollTop: 0 };

    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebRecordingReview sessionId={SID} tabId="tab-1" steps={steps} archived={false} onClose={onClose} />
        </WebWorkbenchHostProvider>,
      );
    });
    await flush();

    const sendBtn = () => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent')) as HTMLButtonElement;
    const stepBtns = () => [...container.querySelectorAll('.group\\/step button')] as HTMLButtonElement[];
    await act(async () => {
      sendBtn().click();
    });
    expect(sendBtn().disabled).toBe(true);
    expect(stepBtns().every((b) => b.disabled)).toBe(true);

    // 同一实例无 key 重渲染切至 tab-2：busy 必须复位，tab-2 可立即发送且 Esc 可关闭
    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebRecordingReview sessionId={SID} tabId="tab-2" steps={steps} archived={false} onClose={onClose} />
        </WebWorkbenchHostProvider>,
      );
    });
    await flush();
    expect(container.querySelector('textarea')!.value).toBe('t2');
    expect(sendBtn().disabled).toBe(false);
    act(() => escHandlers.at(-1)!());
    expect(onClose).toHaveBeenCalledTimes(1);

    // tab-1 完成后仅清 tab-1 内存，保留 tab-2
    await act(async () => {
      resolveFirst({ cleared: true, outcome: 'sent' });
      await Promise.resolve();
    });
    expect(peekWebTabMemory(SID, 1, 'tab-1')?.recordingReview).toBeNull();
    expect(peekWebTabMemory(SID, 1, 'tab-2')?.recordingReview?.draft).toBe('t2');
  });

  it('clear 失败但 outcome=sent 时仍关闭复核、仅递增 recording-review 代次，并保留 submit 后新编辑草稿', async () => {
    let resolveDelivery!: (v: { cleared: boolean; outcome: 'sent' }) => void;
    const onClose = vi.fn();
    const stableWebView = { activeTabId: 'tab-iso', epoch: 1 } as never;
    const fakeHost: WebWorkbenchHost = {
      mode: 'popup',
      sessionId: SID,
      getWebView: () => stableWebView,
      subscribeWebView: () => () => undefined,
      getDownloads: () => [],
      subscribeDownloads: () => () => undefined,
      setDownloads: vi.fn(),
      removeRecordingStep: vi.fn(),
      moveRecordingStep: vi.fn(),
      deliverRecording: vi.fn(() => new Promise<{ cleared: boolean; outcome: 'sent' }>((r) => { resolveDelivery = r; })),
      discardRecording: vi.fn(async () => true),
      sendErrorReport: vi.fn(async () => true),
      sendDebugReport: vi.fn(async () => 'sent' as const),
      isSessionArchived: () => false,
      toast: vi.fn(),
    };

    const tm = getOrCreateWebTabMemory(SID, 1, 'tab-iso')!;
    tm.recordingReview = { startedAt: 1, includeNet: false, draft: 'before-send', pastedImagePaths: [], stepsScrollTop: 0 };

    // 启动同 tab error-review 页面的并发贴图保存（recording-review 发送不得把它误作废）
    const errOwnerKey = makeWebPasteOwnerKey(1, 'tab-iso', 'error-review');
    const errEpoch = beginPasteSave(SID, errOwnerKey, 'err-tok')!;

    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebRecordingReview sessionId={SID} tabId="tab-iso" steps={steps} archived={false} onClose={onClose} />
        </WebWorkbenchHostProvider>,
      );
    });
    await flush();

    const sendBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent')) as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });

    // 用户在送出在途继续打字 → post-submit 草稿被保留不被清零
    const textarea = container.querySelector('textarea')!;
    act(() => typeNote(textarea, 'after-submit-edit'));
    await flush();

    await act(async () => {
      resolveDelivery({ cleared: false, outcome: 'sent' });
      await Promise.resolve();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(isPasteSaveValid(SID, errOwnerKey, errEpoch)).toBe(true);
    expect(peekWebTabMemory(SID, 1, 'tab-iso')?.recordingReview?.draft).toBe('after-submit-edit');
  });

  it('submit 后在途继续发起 Ctrl+V 贴图不被前一次交付完成作废（beginPasteSave 推进 draftRev）', async () => {
    let resolveDelivery!: (v: { cleared: boolean; outcome: 'sent' }) => void;
    const onClose = vi.fn();
    const stableWebView = { activeTabId: 'tab-paste', epoch: 1 } as never;
    const fakeHost: WebWorkbenchHost = {
      mode: 'dock',
      sessionId: SID,
      getWebView: () => stableWebView,
      subscribeWebView: () => () => undefined,
      getDownloads: () => [],
      subscribeDownloads: () => () => undefined,
      setDownloads: vi.fn(),
      removeRecordingStep: vi.fn(),
      moveRecordingStep: vi.fn(),
      deliverRecording: vi.fn(() => new Promise<{ cleared: boolean; outcome: 'sent' }>((r) => { resolveDelivery = r; })),
      discardRecording: vi.fn(async () => true),
      sendErrorReport: vi.fn(async () => true),
      sendDebugReport: vi.fn(async () => 'sent' as const),
      isSessionArchived: () => false,
      toast: vi.fn(),
    };

    const tm = getOrCreateWebTabMemory(SID, 1, 'tab-paste')!;
    tm.recordingReview = { startedAt: 1, includeNet: false, draft: 'old', pastedImagePaths: [], stepsScrollTop: 0 };

    await act(async () => {
      root.render(
        <WebWorkbenchHostProvider host={fakeHost}>
          <WebRecordingReview sessionId={SID} tabId="tab-paste" steps={steps} archived={false} onClose={onClose} />
        </WebWorkbenchHostProvider>,
      );
    });
    await flush();

    const sendBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('发送给 Agent')) as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });

    // 送出后用户在原 surface 启动新一次粘贴落盘（未 resolve 前）
    const ownerKey = makeWebPasteOwnerKey(1, 'tab-paste', 'recording-review');
    const postSubmitEpoch = beginPasteSave(SID, ownerKey, 'post-tok')!;

    await act(async () => {
      resolveDelivery({ cleared: true, outcome: 'sent' });
      await Promise.resolve();
    });

    // post-submit 贴图仍在途，不得被上次提交清理/作废
    expect(isPasteSaveValid(SID, ownerKey, postSubmitEpoch)).toBe(true);
    expect(peekWebTabMemory(SID, 1, 'tab-paste')?.recordingReview).not.toBeNull();
  });
});
