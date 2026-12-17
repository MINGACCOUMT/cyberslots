// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PopupLayoutInsets, WebRecordingStep, WebViewState } from '@shared/webBrowser';
import { mountPopupWorkbench } from './PopupWorkbench';
import { PopupWorkbenchController } from './popupWorkbenchState';

type AvoidRect = { left: number; top: number; right: number; bottom: number };
type AvoidProvider = (() => AvoidRect | null) | null;

const tipMock = vi.hoisted(() => {
  let provider: AvoidProvider = null;
  return {
    setTipAvoidRectProvider: (next: AvoidProvider) => {
      provider = next;
    },
    getProvider: (): AvoidProvider => provider,
    reset: () => {
      provider = null;
    },
  };
});

vi.mock('../components/Tip', () => ({
  Tip: ({ children }: { children: unknown }) => children,
  setTipAvoidRectProvider: tipMock.setTipAvoidRectProvider,
}));

const originalCyberslots = window.cyberslots;
const layoutInsetsMock = vi.fn(async (_sessionId: string, _insets: PopupLayoutInsets) => undefined);

let cleanups: Array<() => void> = [];
let controllers: Array<{ dispose: () => void }> = [];

function setupDom(): void {
  document.documentElement.style.cssText = '';
  document.body.innerHTML = `
    <div id="workbench-shell">
      <div id="popup-toast-host"></div>
      <div id="workbench-right">
        <div id="workbench-right-react"></div>
        <div id="bm-overlay"></div>
      </div>
    </div>
    <div id="workbench-bottom"></div>
    <div id="workbench-react-mount"></div>
  `;
}

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
}

function makeController(sessionId = 's-popup', lang: 'zh' | 'en' = 'en'): PopupWorkbenchController {
  const controller = new PopupWorkbenchController(sessionId, lang);
  const dispose = controller.initLayoutBridge(vi.fn());
  controllers.push({ dispose });
  return controller;
}

function mountWorkbench(controller: PopupWorkbenchController): void {
  let unmount!: () => void;
  act(() => {
    unmount = mountPopupWorkbench(controller);
  });
  let done = false;
  cleanups.push(() => {
    if (done) return;
    done = true;
    act(() => unmount());
  });
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (btn) => btn.textContent?.trim() === text,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  layoutInsetsMock.mockClear();
  tipMock.reset();
  window.cyberslots = {
    ...(window.cyberslots ?? {}),
    webPopupLayoutInsets: layoutInsetsMock,
  } as unknown as typeof window.cyberslots;
  setViewport(1280, 800);
  setupDom();
});

afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
  for (const entry of controllers.reverse()) entry.dispose();
  controllers = [];
  vi.clearAllTimers();
  vi.useRealTimers();
  window.cyberslots = originalCyberslots;
  tipMock.reset();
  document.documentElement.style.cssText = '';
  document.body.innerHTML = '';
  setViewport(1024, 768);
});

describe('PopupWorkbenchController layout insets', () => {
  it('bookmark form slot reports 360px right inset, opens right slot and updates CSS vars', () => {
    const controller = makeController();
    controller.setBookmarkModal('form');

    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 360, bottomCss: 0 });
    expect(document.documentElement.style.getPropertyValue('--right-slot-w')).toBe('360px');
    expect(document.getElementById('workbench-right')?.dataset.open).toBe('true');
    expect(controller.getSnapshot().effectiveRightCss).toBe(360);
    expect(controller.getSnapshot().effectiveBottomCss).toBe(0);
  });

  it('keeps remaining web width positive on a narrow 520px window', () => {
    setViewport(520, 800);
    const controller = makeController();
    controller.setBookmarkModal('form');

    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 360, bottomCss: 0 });
    const snap = controller.getSnapshot();
    expect(snap.effectiveRightCss).toBeLessThan(520);
    expect(520 - snap.effectiveRightCss).toBeGreaterThan(0);
    expect(520 - snap.effectiveRightCss).toBe(234);
    expect(document.documentElement.style.getPropertyValue('--right-slot-w')).toBe('286px');
    expect(document.getElementById('workbench-right')?.dataset.open).toBe('true');
  });

  it('manager modal computes responsive width and closing resets the right slot to 0px', () => {
    setViewport(1000, 800);
    const controller = makeController();
    controller.setBookmarkModal('manager');

    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 450, bottomCss: 0 });
    expect(document.documentElement.style.getPropertyValue('--right-slot-w')).toBe('450px');
    expect(document.getElementById('workbench-right')?.dataset.open).toBe('true');

    controller.setBookmarkModal(null);
    expect(document.documentElement.style.getPropertyValue('--right-slot-w')).toBe('0px');
    expect(document.getElementById('workbench-right')?.dataset.open).toBe('false');
    expect(controller.getSnapshot().effectiveRightCss).toBe(0);
  });

  it('bookmark bar visibility toggles --chrome-top-h between 74px and 102px', () => {
    const controller = makeController();
    expect(document.documentElement.style.getPropertyValue('--chrome-top-h')).toBe('102px');

    controller.setBookmarkBarVisible(false);
    vi.advanceTimersByTime(50);
    expect(document.documentElement.style.getPropertyValue('--chrome-top-h')).toBe('74px');
    expect(controller.getSnapshot().chromeTopCss).toBe(74);

    controller.setBookmarkBarVisible(true);
    vi.advanceTimersByTime(50);
    expect(document.documentElement.style.getPropertyValue('--chrome-top-h')).toBe('102px');
    expect(controller.getSnapshot().chromeTopCss).toBe(102);
  });

  it('Tip avoid rect provider returns exact WCV CSS bounds excluding right/bottom slots', () => {
    const controller = makeController();
    controller.setBookmarkBarVisible(false);
    vi.advanceTimersByTime(50);
    controller.setBookmarkModal('form');

    const provider = tipMock.getProvider();
    expect(provider).not.toBeNull();
    expect(provider?.()).toEqual({ left: 0, top: 74, right: 920, bottom: 800 });
  });
});

describe('PopupWorkbench T1 toast and detail panel', () => {
  it('renders a short info toast without Details and auto-dismisses after timer', () => {
    const controller = makeController();
    mountWorkbench(controller);

    act(() => {
      controller.showToast({ message: 'Saved', kind: 'info' });
    });
    const toastHost = document.getElementById('popup-toast-host')!;
    expect(toastHost.querySelector('[role="status"]')?.textContent).toContain('Saved');
    expect(findButton(toastHost, 'Details')).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(2599);
    });
    expect(toastHost.querySelector('[role="status"]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(toastHost.querySelector('[role="status"]')).toBeNull();
  });

  it('long error toast opens the right detail panel with full message on Details click', () => {
    const controller = makeController();
    mountWorkbench(controller);
    const longMessage = 'A'.repeat(70);

    act(() => {
      controller.showToast({ message: longMessage, kind: 'error' });
    });
    const toastHost = document.getElementById('popup-toast-host')!;
    const alert = toastHost.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(longMessage);
    const detailsBtn = findButton(toastHost, 'Details');
    expect(detailsBtn).toBeDefined();

    act(() => {
      detailsBtn!.click();
    });
    expect(toastHost.querySelector('[role="alert"]')).toBeNull();
    const rightHost = document.getElementById('workbench-right-react')!;
    const panel = rightHost.querySelector('[role="region"]');
    expect(panel?.getAttribute('aria-label')).toBe('Notice Details');
    expect(panel?.textContent).toContain(longMessage);
    expect(document.documentElement.style.getPropertyValue('--right-slot-w')).toBe('380px');
  });

  it('toast action button fires callback and dismisses the pill', () => {
    const controller = makeController();
    mountWorkbench(controller);
    const onClick = vi.fn();

    act(() => {
      controller.showToast({ message: 'Saved', kind: 'info', action: { label: 'Go', onClick } });
    });
    const toastHost = document.getElementById('popup-toast-host')!;
    const goBtn = findButton(toastHost, 'Go');
    expect(goBtn).toBeDefined();

    act(() => {
      goBtn!.click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(toastHost.querySelector('[role="status"]')).toBeNull();
  });
});

describe('PopupWorkbench Esc stack and dirty draft locale deferral', () => {
  it('runTopEsc consumes handlers in LIFO order and respects unregister', () => {
    const controller = makeController();
    const calls: string[] = [];
    const offFirst = controller.registerPopupEsc(() => calls.push('first'));
    const offSecond = controller.registerPopupEsc(() => calls.push('second'));

    expect(controller.runTopEsc()).toBe(true);
    expect(calls).toEqual(['second']);

    offSecond();
    expect(controller.runTopEsc()).toBe(true);
    expect(calls).toEqual(['second', 'first']);

    offFirst();
    expect(controller.runTopEsc()).toBe(false);
    expect(calls).toEqual(['second', 'first']);
  });

  it('defers locale switch while dirty draft is active and flushes on clean report', () => {
    const controller = new PopupWorkbenchController('s-popup', 'zh');
    const onFlush = vi.fn();
    const dispose = controller.initLayoutBridge(onFlush);
    controllers.push({ dispose });

    controller.reportDirtyDraft('rec', true);
    expect(controller.requestLocaleSwitch('en')).toBe(false);
    expect(onFlush).not.toHaveBeenCalled();

    controller.reportDirtyDraft('rec', false);
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(onFlush).toHaveBeenCalledWith('en');
  });
});

function makeWebView(over: Partial<WebViewState> = {}): WebViewState {
  return {
    sessionId: 's-popup',
    epoch: 1,
    status: 'ready',
    url: 'https://example.com',
    title: 'Example',
    canBack: false,
    canForward: false,
    annotating: false,
    recording: { active: false, paused: false, stepCount: 0 },
    consoleErrorCount: 0,
    netErrorCount: 0,
    downloadActive: 0,
    downloadUnread: 0,
    downloadFailed: 0,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    visible: true,
    popped: true,
    ownership: 'local',
    annotateSupported: true,
    tabs: [{ id: 'tab-1', owner: 'user', sessionId: 's-popup', title: 'Example', url: 'https://example.com', frozen: false, keepAlive: true }],
    activeTabId: 'tab-1',
    tabLimit: 20,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
    ...over,
  };
}

describe('PopupWorkbench S3 docked recording review', () => {
  const sampleStep: WebRecordingStep = {
    id: 'step-1',
    createdAt: 1000,
    action: 'click',
    selector: '#submit',
    url: 'https://example.com',
    title: 'Example',
    ownership: 'local',
  };

  it('auto-opens docked WebRecordingReview once per user stopSeq and skips stopReason=other', async () => {
    const webRecordSnapshot = vi.fn(async () => ({
      sessionId: 's-popup',
      epoch: 1,
      tabId: 'tab-1',
      stopSeq: 1,
      stopReason: 'user' as const,
      active: false,
      paused: false,
      startedAt: 1000,
      steps: [sampleStep],
    }));
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      webPopupLayoutInsets: layoutInsetsMock,
      webRecordSnapshot,
    } as unknown as typeof window.cyberslots;

    const controller = makeController();
    mountWorkbench(controller);

    // stopReason='other' must not auto-open review
    await act(async () => {
      controller.setWebView(
        makeWebView({ recording: { active: false, paused: false, stepCount: 1, stopSeq: 1, stopReason: 'other', stoppedTabId: 'tab-1' } }),
      );
      await Promise.resolve();
    });
    expect(webRecordSnapshot).not.toHaveBeenCalled();

    // stopReason='user' auto-opens docked review inside #workbench-right-react
    await act(async () => {
      controller.setWebView(
        makeWebView({ recording: { active: false, paused: false, stepCount: 1, stopSeq: 2, stopReason: 'user', stoppedTabId: 'tab-1' } }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(webRecordSnapshot).toHaveBeenCalledWith('s-popup', 'tab-1', 1);
    const rightReact = document.getElementById('workbench-right-react')!;
    expect(rightReact.textContent).toContain('#submit');
    expect(rightReact.querySelector('[role="region"]')).not.toBeNull();
    expect(rightReact.querySelector('[aria-modal="true"]')).toBeNull();
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 400, bottomCss: 0 });

    // Closing review + receiving same stopSeq does NOT re-open
    act(() => controller.closeRightPanel());
    await act(async () => {
      controller.setWebView(
        makeWebView({ recording: { active: false, paused: false, stepCount: 1, stopSeq: 2, stopReason: 'user', stoppedTabId: 'tab-1' } }),
      );
      await Promise.resolve();
    });
    expect(controller.getSnapshot().rightPanel).toBe('none');
  });

  it('shows retryable error on snapshot failure, recovers on Retry, and closes on cleared deliverRecording', async () => {
    const webRecordSnapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error('ipc busy'))
      .mockResolvedValueOnce({
        sessionId: 's-popup',
        epoch: 1,
        tabId: 'tab-1',
        active: false,
        paused: false,
        startedAt: 1000,
        steps: [sampleStep],
      });
    const webPopupAction = vi.fn(async () => ({ requestId: 'r1', outcome: 'sent' as const, cleared: true }));
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      webPopupLayoutInsets: layoutInsetsMock,
      webRecordSnapshot,
      webPopupAction,
    } as unknown as typeof window.cyberslots;

    const controller = makeController('s-popup', 'en');
    mountWorkbench(controller);

    await act(async () => {
      await controller.openRecordingReview('tab-1');
    });
    const rightReact = document.getElementById('workbench-right-react')!;
    expect(controller.getSnapshot().rightPanel).toBe('recording-review');
    expect(rightReact.textContent).toContain('Failed to load recording snapshot');

    const retryBtn = findButton(rightReact, 'Retry');
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });
    expect(rightReact.textContent).toContain('#submit');

    const sendBtn = findButton(rightReact, 'Send to agent');
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn!.click();
      await Promise.resolve();
    });
    expect(webPopupAction).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's-popup', action: 'deliverRecording', mode: 'send', tabId: 'tab-1' }),
    );
    expect(controller.getSnapshot().rightPanel).toBe('none');
  });
});

describe('PopupWorkbench S4 error review & docked password interrupt', () => {
  it('mounts docked WebErrorReportReview and sends via relay while preserving Esc stacking with passwordAsk', async () => {
    const webErrorReport = vi.fn(async () => ({
      url: 'https://app.test/dashboard',
      title: 'Dashboard',
      consoleErrors: ['Uncaught ReferenceError: x'],
      netErrors: [],
      ownership: 'local' as const,
    }));
    const webPopupAction = vi.fn(async () => ({ requestId: 'err-1', outcome: 'sent' as const }));
    const webPasswordSaveAnswer = vi.fn(async () => undefined);
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      webPopupLayoutInsets: layoutInsetsMock,
      webErrorReport,
      webPopupAction,
      webPasswordSaveAnswer,
    } as unknown as typeof window.cyberslots;

    const controller = makeController('s-popup', 'en');
    mountWorkbench(controller);

    await act(async () => {
      controller.openErrorReview();
      await Promise.resolve();
      await Promise.resolve();
    });
    const rightReact = document.getElementById('workbench-right-react')!;
    expect(rightReact.textContent).toContain('Send errors to Agent');
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 400, bottomCss: 0 });

    // Type note then trigger interrupt password card -> underlying draft stays alive!
    const textarea = rightReact.querySelector('textarea')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(textarea, 'Preserve this note');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      controller.setPasswordAsk({
        requestId: 'pw-1',
        origin: 'https://app.test',
        username: 'alice',
        sessionId: 's-popup',
      });
    });
    expect(rightReact.textContent).toContain('Save password?');
    expect(rightReact.querySelector('textarea')!.value).toBe('Preserve this note');

    // Esc dismisses top-most password interrupt card FIRST, keeping error review intact
    act(() => {
      expect(controller.runTopEsc()).toBe(true);
    });
    expect(webPasswordSaveAnswer).toHaveBeenCalledWith('pw-1', 'cancel');
    expect(controller.getSnapshot().passwordAsk).toBeNull();
    expect(controller.getSnapshot().rightPanel).toBe('error-review');
    expect(rightReact.querySelector('textarea')!.value).toBe('Preserve this note');

    // Send error report closes slot cleanly
    const sendBtn = findButton(rightReact, 'Send to Agent');
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn!.click();
      await Promise.resolve();
    });
    expect(webPopupAction).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's-popup', action: 'sendErrorReport', note: 'Preserve this note' }),
    );
    expect(controller.getSnapshot().rightPanel).toBe('none');
  });
});

describe('PopupWorkbench S5 independent bottom panels (Debug / Downloads)', () => {
  function installBottomPanelApis(): { webDebugWatch: ReturnType<typeof vi.fn> } {
    const webDebugWatch = vi.fn(async () => undefined);
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      webPopupLayoutInsets: layoutInsetsMock,
      webDebugWatch,
      webDebugSnapshot: vi.fn(async () => ({ console: [], network: [] })),
      onWebDebugEvent: () => () => undefined,
      webLocalStorage: vi.fn(async () => ({ entries: [] })),
      webDownloadMarkRead: vi.fn(async () => undefined),
      webDownloadSnapshot: vi.fn(async () => []),
    } as unknown as typeof window.cyberslots;
    return { webDebugWatch };
  }

  it('shows only the selected panel, preserves hidden Debug and keeps independent heights', async () => {
    const { webDebugWatch } = installBottomPanelApis();
    const controller = makeController('s-popup', 'en');
    mountWorkbench(controller);

    await act(async () => {
      controller.toggleBottomPanel('debug');
      await Promise.resolve();
    });
    const bottomHost = document.getElementById('workbench-bottom')!;
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 0, bottomCss: 260 });
    expect(webDebugWatch).toHaveBeenCalledWith('s-popup', true, false);

    const searchInput = bottomHost.querySelector('input')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(searchInput, 'api/v2');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      controller.setBottomPanelHeightCss('debug', 300);
    });

    await act(async () => {
      controller.toggleBottomPanel('downloads');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bottomHost.querySelectorAll('[data-bottom-panel]:not([hidden])')).toHaveLength(1);
    expect(bottomHost.querySelector('[data-bottom-panel="downloads"]')!).not.toBeNull();
    expect(bottomHost.querySelector<HTMLElement>('[data-bottom-panel="debug"]')!.hidden).toBe(true);
    expect(bottomHost.querySelector<HTMLInputElement>('[data-bottom-panel="debug"] input')!.value).toBe('api/v2');
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 0, bottomCss: 240 });
    expect(webDebugWatch).not.toHaveBeenCalledWith('s-popup', false);

    act(() => controller.setBottomPanelHeightCss('downloads', 220));
    expect(controller.getSnapshot().bottomPanels.debug.heightCss).toBe(300);
    expect(controller.getSnapshot().bottomPanels.downloads.heightCss).toBe(220);
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 0, bottomCss: 220 });

    await act(async () => {
      controller.toggleBottomPanel('debug');
      await Promise.resolve();
    });
    expect(bottomHost.querySelectorAll('[data-bottom-panel]:not([hidden])')).toHaveLength(1);
    expect(bottomHost.querySelector('[data-bottom-panel="downloads"]')).toBeNull();
    expect(bottomHost.querySelector<HTMLElement>('[data-bottom-panel="debug"]')!.hidden).toBe(false);
    expect(bottomHost.querySelector<HTMLInputElement>('[data-bottom-panel="debug"] input')!.value).toBe('api/v2');
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 0, bottomCss: 300 });
    expect(webDebugWatch).not.toHaveBeenCalledWith('s-popup', false);

    await act(async () => {
      controller.toggleBottomPanel('downloads');
      await Promise.resolve();
    });
    const closeDownloads = bottomHost.querySelector<HTMLButtonElement>(
      '[data-bottom-panel="downloads"] button[aria-label="Collapse downloads"]',
    )!;
    await act(async () => {
      closeDownloads.click();
      await Promise.resolve();
    });
    expect(bottomHost.querySelectorAll('[data-bottom-panel]')).toHaveLength(0);
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 0, bottomCss: 0 });
    expect(webDebugWatch).toHaveBeenLastCalledWith('s-popup', false);
  });

  it('closes Debug through its own button and closes the visible Downloads panel on Esc', async () => {
    const { webDebugWatch } = installBottomPanelApis();
    const controller = makeController('s-popup', 'en');
    mountWorkbench(controller);
    const bottomHost = document.getElementById('workbench-bottom')!;

    await act(async () => {
      controller.toggleBottomPanel('debug');
      await Promise.resolve();
    });
    const closeDebug = bottomHost.querySelector<HTMLButtonElement>('button[aria-label="Close debug panel"]')!;
    await act(async () => {
      closeDebug.click();
      await Promise.resolve();
    });
    expect(bottomHost.querySelectorAll('[data-bottom-panel]')).toHaveLength(0);
    expect(webDebugWatch).toHaveBeenLastCalledWith('s-popup', false);

    await act(async () => {
      controller.toggleBottomPanel('debug');
      controller.toggleBottomPanel('downloads');
      await Promise.resolve();
    });
    expect(bottomHost.querySelectorAll('[data-bottom-panel]:not([hidden])')).toHaveLength(1);
    expect(bottomHost.querySelector('[data-bottom-panel="downloads"]')!).not.toBeNull();

    act(() => {
      expect(controller.runTopEsc()).toBe(true);
    });
    expect(bottomHost.querySelectorAll('[data-bottom-panel]')).toHaveLength(0);
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 0, bottomCss: 0 });
  });
});

describe('PopupWorkbench S6 docked permission slot', () => {
  it('allocates >= 400px right slot while permission ask is open without zeroing WCV bounds', () => {
    const controller = makeController('s-popup', 'en');
    mountWorkbench(controller);

    act(() => controller.setPermissionOpen(true));
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 400, bottomCss: 0 });
    expect(tipMock.getProvider()!()).toEqual({ left: 0, top: 102, right: 880, bottom: 800 });

    act(() => controller.setPermissionOpen(false));
    expect(layoutInsetsMock).toHaveBeenLastCalledWith('s-popup', { rightCss: 0, bottomCss: 0 });
  });
});

describe('PopupWorkbench S7 P0/P1 hardening regressions', () => {
  it('onWebZoom re-syncs CSS slot width and Tip avoid rect without window resize', () => {
    let zoomCb: ((state: { zoom: number; contentWidthDip: number; contentHeightDip: number }) => void) | null = null;
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      webPopupLayoutInsets: layoutInsetsMock,
      onWebZoom: (cb: typeof zoomCb) => {
        zoomCb = cb;
        return () => { zoomCb = null; };
      },
    } as unknown as typeof window.cyberslots;

    setViewport(520, 800);
    const controller = makeController();
    controller.setBookmarkBarVisible(false);
    vi.advanceTimersByTime(50);
    controller.setPermissionOpen(true);
    expect(document.documentElement.style.getPropertyValue('--right-slot-w')).toBe('286px');

    // Live zoom 1 -> 1.5 without firing resize
    act(() => {
      zoomCb?.({ zoom: 1.5, contentWidthDip: 520, contentHeightDip: 800 });
    });
    expect(document.documentElement.style.getPropertyValue('--right-slot-w')).toBe('191px');
    const avoid = tipMock.getProvider()!()!;
    expect(Math.round(avoid.right)).toBe(156);
  });

  it('clears pendingLocale on reverse locale switch and enforces interrupt > panel Esc priority', () => {
    const onFlush = vi.fn();
    const controller = new PopupWorkbenchController('s-popup', 'zh');
    const dispose = controller.initLayoutBridge(onFlush);
    controllers.push({ dispose });

    controller.reportDirtyDraft('recording-review', true);
    expect(controller.requestLocaleSwitch('en')).toBe(false);
    // Reverse back to 'zh' while still dirty cancels pending 'en'
    controller.clearPendingLocale();
    controller.reportDirtyDraft('recording-review', false);
    expect(onFlush).not.toHaveBeenCalled();

    // Esc tier: interrupt always beats panel even if panel was registered LAST
    const calls: string[] = [];
    controller.registerPopupEsc(() => calls.push('interrupt'), 'interrupt');
    controller.registerPopupEsc(() => calls.push('panel'), 'panel');
    expect(controller.runTopEsc()).toBe(true);
    expect(calls).toEqual(['interrupt']);
  });

  it('resets remoteSendGate and syncs layout on status off, preserves steps when discard fails, and sets inert under DockedOverlay', async () => {
    const webPopupAction = vi.fn(async () => ({ requestId: 'r1', outcome: 'failed' as const }));
    const webSendGatePopupAnswer = vi.fn(async () => undefined);
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      webPopupLayoutInsets: layoutInsetsMock,
      webPopupAction,
      webSendGatePopupAnswer,
      webRecordSnapshot: vi.fn(async () => ({
        sessionId: 's-popup',
        tabId: 't1',
        active: false,
        paused: false,
        startedAt: 1,
        steps: [{ id: 'st-1', createdAt: 1, action: 'click', selector: '#ok', ownership: 'local' }],
      })),
    } as unknown as typeof window.cyberslots;

    const controller = makeController('s-popup', 'en');
    mountWorkbench(controller);
    const host = controller.createHost();

    await controller.openRecordingReview('t1');
    expect(controller.getSnapshot().recordingSteps).toHaveLength(1);

    // Discard failing keeps steps instead of silently dropping them
    await act(async () => {
      await host.discardRecording();
    });
    expect(controller.getSnapshot().recordingSteps).toHaveLength(1);

    // RemoteSendGate sets inert on background right panel wrapper
    act(() => {
      controller.setRemoteSendGate({
        gateId: 'g1',
        sessionId: 's-popup',
        kind: 'network',
        n: 1,
        n2: 0,
        url: 'https://example.com',
        ownership: 'env',
        hits: [],
      });
    });
    const bg = document.getElementById('workbench-right-react')!.querySelector('.flex-1') as HTMLDivElement & { inert?: boolean };
    expect(bg.inert).toBe(true);

    // Status 'off' clears remoteSendGate + layout insets even if rightPanel was 'none'
    act(() => controller.closeRightPanel());
    act(() => controller.setWebView(makeWebView({ status: 'off' })));
    expect(controller.getSnapshot().remoteSendGate).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--right-slot-w')).toBe('0px');
  });

  it('guards initial seed vs pushed state, flushes locale on closeRightPanel, filters stale recording epoch, closes delivered(!cleared), inerts chrome under send gate, and restores password card on persist error', async () => {
    const onLocaleFlush = vi.fn();
    const controller = new PopupWorkbenchController('s-popup', 'en');
    const dispose = controller.initLayoutBridge(onLocaleFlush);
    controllers.push({ dispose });

    // 1) seedInitialWebView returns true before push, false once pushed
    expect(controller.seedInitialWebView(makeWebView({ epoch: 2 }))).toBe(true);
    controller.setWebView(makeWebView({ epoch: 3 }));
    expect(controller.seedInitialWebView(makeWebView({ epoch: 1 }))).toBe(false);
    expect(controller.getSnapshot().webView?.epoch).toBe(3);

    // 2) closeRightPanel clears dirty review draft and flushes deferred locale switch
    controller.openErrorReview();
    controller.reportDirtyDraft('error-review', true);
    expect(controller.requestLocaleSwitch('zh')).toBe(false);
    controller.closeRightPanel();
    expect(onLocaleFlush).toHaveBeenCalledWith('zh');

    // 3) Stale-epoch recording step ignored; stale-epoch snapshot refused; delivered(!cleared) closes panel
    const webRecordSnapshot = vi.fn(async () => ({
      sessionId: 's-popup',
      epoch: 2,
      tabId: 't1',
      active: false,
      paused: false,
      startedAt: 1,
      steps: [{ id: 'stale-s', createdAt: 1, action: 'click' as const, selector: '#a', ownership: 'local' as const }],
    }));
    const webPopupAction = vi.fn<() => Promise<{ requestId: string; outcome: 'sent' | 'failed'; cleared?: boolean }>>(async () => ({
      requestId: 'r-deliv',
      outcome: 'sent' as const,
      cleared: false,
    }));
    const webPasswordSaveAnswer = vi.fn(async () => ({ ok: false as const, error: 'persist-failed' as const }));
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      webPopupLayoutInsets: layoutInsetsMock,
      webRecordSnapshot,
      webPopupAction,
      webPasswordSaveAnswer,
    } as unknown as typeof window.cyberslots;

    await act(async () => {
      await controller.openRecordingReview('t1');
    });
    expect(controller.getSnapshot().rightPanel).toBe('none');

    webRecordSnapshot.mockResolvedValueOnce({
      sessionId: 's-popup',
      epoch: 3,
      tabId: 't1',
      active: false,
      paused: false,
      startedAt: 1,
      steps: [{ id: 'fresh-s', createdAt: 1, action: 'click' as const, selector: '#b', ownership: 'local' as const }],
    });
    await act(async () => {
      await controller.openRecordingReview('t1');
    });
    expect(controller.getSnapshot().rightPanel).toBe('recording-review');

    controller.onRecordingStep({
      sessionId: 's-popup',
      epoch: 2,
      tabId: 't1',
      index: 1,
      total: 2,
      step: { id: 'wrong-epoch', createdAt: 2, action: 'click', selector: '#x', ownership: 'local' },
    });
    expect(controller.getSnapshot().recordingSteps.map((s) => s.id)).toEqual(['fresh-s']);

    const host = controller.createHost();
    await act(async () => {
      const r = await host.deliverRecording('send');
      expect(r).toEqual({ cleared: false, outcome: 'sent' });
    });
    expect(controller.getSnapshot().rightPanel).toBe('none');

    // 4) remoteSendGate inerts popup chrome + bottom tray + bm-overlay + password slot and restores on close
    const chromeIds = ['tabs', 'bar', 'bookmarks-bar'] as const;
    const addedChromeEls = chromeIds.map((id) => {
      const div = document.createElement('div');
      div.id = id;
      document.getElementById('workbench-shell')!.appendChild(div);
      return div as HTMLDivElement & { inert?: boolean };
    });
    const bmOverlayEl = document.getElementById('bm-overlay') as HTMLDivElement & { inert?: boolean };
    const chromeEls = [...addedChromeEls, bmOverlayEl];
    const bottomEl = document.getElementById('workbench-bottom') as HTMLDivElement & { inert?: boolean };
    try {
      mountWorkbench(controller);
      act(() => {
        controller.setPasswordAsk({
          requestId: 'pw-1',
          sessionId: 's-popup',
          origin: 'https://login.example',
          username: 'alice',
        });
        controller.setRemoteSendGate({
          gateId: 'g-inert',
          sessionId: 's-popup',
          kind: 'network',
          n: 1,
          n2: 0,
          url: 'https://example.com',
          ownership: 'env',
          hits: [],
        });
      });
      for (const el of chromeEls) expect(el.inert).toBe(true);
      expect(bottomEl.inert).toBe(true);

      act(() => controller.answerRemoteSendGate(false));
      for (const el of chromeEls) expect(el.inert).toBe(false);
      expect(bottomEl.inert).toBe(false);

      // 5) answerPasswordSave persist-failed restores passwordAsk + shows error toast
      await act(async () => {
        controller.answerPasswordSave('save');
        await Promise.resolve();
      });
      expect(controller.getSnapshot().passwordAsk?.requestId).toBe('pw-1');
      expect(controller.getSnapshot().toast?.kind).toBe('error');

      // 6) Closing recorded tab t1 while t2 stays active auto-closes stale recording-review
      webRecordSnapshot.mockResolvedValueOnce({
        sessionId: 's-popup',
        epoch: 3,
        tabId: 't1',
        active: false,
        paused: false,
        startedAt: 1,
        steps: [{ id: 't1-s', createdAt: 1, action: 'click' as const, selector: '#t1', ownership: 'local' as const }],
      });
      act(() => {
        controller.setWebView(
          makeWebView({
            epoch: 3,
            activeTabId: 't1',
            tabs: [
              { id: 't1', title: 'One', url: 'https://one.test', frozen: false, keepAlive: false, owner: 'user', sessionId: 's-popup' },
              { id: 't2', title: 'Two', url: 'https://two.test', frozen: false, keepAlive: false, owner: 'user', sessionId: 's-popup' },
            ],
          }),
        );
      });
      await act(async () => {
        await controller.openRecordingReview('t1');
      });
      expect(controller.getSnapshot().rightPanel).toBe('recording-review');
      act(() => {
        controller.setWebView(
          makeWebView({
            epoch: 3,
            activeTabId: 't2',
            tabs: [
              { id: 't2', title: 'Two', url: 'https://two.test', frozen: false, keepAlive: false, owner: 'user', sessionId: 's-popup' },
            ],
          }),
        );
      });
      expect(controller.getSnapshot().rightPanel).toBe('none');
      expect(controller.getSnapshot().recordingSteps).toEqual([]);

      // 7) sendDebugReport preserves already-committed 'sent' outcome even if aborted late
      let finishRelay!: (res: { requestId: string; outcome: 'sent' }) => void;
      webPopupAction.mockImplementationOnce(
        () =>
          new Promise((r) => {
            finishRelay = r;
          }),
      );
      let abortedFlag = false;
      const sendPromise = host.sendDebugReport({
        kind: 'console',
        n: 1,
        url: 'https://two.test',
        ownership: 'local',
        hits: [],
        text: 'dbg',
        webDebugCard: { kind: 'console', url: 'https://two.test', n: 1, summary: ['err'] },
        shouldAbort: () => abortedFlag,
      });
      abortedFlag = true;
      finishRelay({ requestId: 'late-sent', outcome: 'sent' });
      await expect(sendPromise).resolves.toBe('sent');

      // 8) Switching/reopening openRecordingReview immediately clears stale recordingSteps while loading
      webRecordSnapshot.mockResolvedValueOnce({
        sessionId: 's-popup',
        epoch: 3,
        tabId: 't1',
        active: false,
        paused: false,
        startedAt: 1,
        steps: [{ id: 'tab-a-step', createdAt: 1, action: 'click' as const, selector: '#old-tab', ownership: 'local' as const }],
      });
      await act(async () => {
        await controller.openRecordingReview('t1');
      });
      expect(controller.getSnapshot().recordingSteps.map((s) => s.id)).toEqual(['tab-a-step']);

      let resolveTabBSnap!: (snap: Awaited<ReturnType<typeof webRecordSnapshot>>) => void;
      webRecordSnapshot.mockImplementationOnce(
        () => new Promise<Awaited<ReturnType<typeof webRecordSnapshot>>>((r) => { resolveTabBSnap = r; }),
      );
      let reopenPromise!: Promise<void>;
      act(() => {
        reopenPromise = controller.openRecordingReview('t2');
      });
      expect(controller.getSnapshot().recordingLoading).toBe(true);
      expect(controller.getSnapshot().recordingSteps).toEqual([]);
      expect(document.getElementById('workbench-right-react')?.textContent).not.toContain('#old-tab');
      await act(async () => {
        resolveTabBSnap({
          sessionId: 's-popup',
          epoch: 3,
          tabId: 't2',
          active: false,
          paused: false,
          startedAt: 2,
          steps: [{ id: 'tab-b-step', createdAt: 2, action: 'click' as const, selector: '#new-tab', ownership: 'local' as const }],
        });
        await reopenPromise;
      });
      expect(controller.getSnapshot().recordingSteps.map((s) => s.id)).toEqual(['tab-b-step']);

      // 9) discardRecording failure without server message uses accurate Discard toast wording (not Send failed)
      webPopupAction.mockResolvedValueOnce({ requestId: 'd-fail', outcome: 'failed' });
      await act(async () => {
        await host.discardRecording();
      });
      expect(controller.getSnapshot().toast?.message).toBe('Discard failed (main window unavailable)');

      // 10) closeRightPanel resets stale recordingSteps
      act(() => controller.closeRightPanel());
      expect(controller.getSnapshot().recordingSteps).toEqual([]);
    } finally {
      for (const el of addedChromeEls) el.remove();
    }
  });

  it('popupWorkbench.css compiles Tailwind --tw-* defaults, scoped border-style, and UI keyframes without global Preflight', async () => {
    const cssPath = resolve(process.cwd(), 'src/renderer/src/popup/popupWorkbench.css');
    const source = readFileSync(cssPath, 'utf8');
    const compiled = await postcss([tailwindcss({ config: resolve(process.cwd(), 'tailwind.config.js') })]).process(
      source,
      { from: cssPath },
    );
    expect(compiled.css).toContain('--tw-backdrop-blur:');
    expect(compiled.css).toContain('--tw-translate-x: 0');
    expect(compiled.css).toMatch(/:where\([^)]*#workbench-shell[^)]*\)[^}]*border-style:\s*solid/);
    expect(compiled.css).toContain('.brand-sparkle');
    expect(compiled.css).toContain('.pop-out');
    expect(compiled.css).toContain('.tip-in');
    expect(compiled.css).toContain('.tip-out');
    expect(source).not.toContain('@tailwind base;');
  });
});
