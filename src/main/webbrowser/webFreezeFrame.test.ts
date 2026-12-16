// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, NativeImage, WebContentsView } from 'electron';

import type { WebGroup, WebTab } from './webBrowserTypes';
import { bumpFreezeSeq, captureFreezeFrameAndHide } from './webFreezeFrame';

function fakeImage(opts: {
  empty?: boolean;
  jpeg?: Buffer;
  compactJpeg?: Buffer;
} = {}): NativeImage {
  return {
    isEmpty: () => opts.empty === true,
    toJPEG: vi.fn((q: number) => {
      if (q <= 60 && opts.compactJpeg) return opts.compactJpeg;
      return opts.jpeg ?? Buffer.from('jpeg-bytes');
    }),
  } as unknown as NativeImage;
}

function fakeGroup(overrides: {
  visible?: boolean;
  popped?: boolean;
  dead?: boolean;
  frozen?: boolean;
  status?: WebTab['status'];
  bounds?: { x: number; y: number; width: number; height: number };
  capturePage?: () => Promise<NativeImage>;
} = {}): { g: WebGroup; tab: WebTab } {
  const capturePage = overrides.capturePage ?? vi.fn(async () => fakeImage());
  const bounds = overrides.bounds ?? { x: 10, y: 80, width: 640, height: 480 };
  const view = {
    getBounds: () => bounds,
    webContents: {
      isDestroyed: () => false,
      capturePage,
    },
  } as unknown as WebContentsView;
  const tab = {
    id: 'tab-1',
    owner: 'user',
    sessionId: 's1',
    view,
    dead: overrides.dead ?? false,
    frozen: overrides.frozen ?? false,
    keepAlive: true,
    zeroMounted: false,
    status: overrides.status ?? 'ready',
    url: 'https://example.test',
    title: 'Example',
    ownership: 'external',
  } as unknown as WebTab;
  const g = {
    sessionId: 's1',
    root: '',
    partition: 'persist:web-s1',
    epoch: 1,
    tabs: [tab],
    activeTabId: 'tab-1',
    tabSeq: 1,
    dockRect: bounds,
    dockCssRect: bounds,
    visible: overrides.visible ?? true,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    debugWatchWanted: false,
    popped: overrides.popped ?? false,
    popup: null,
    popupOverlayOpen: false,
    popupGuests: new Set(),
    permDecisions: new Map(),
  } as unknown as WebGroup;
  return { g, tab };
}

function fakeWin(overrides: { destroyed?: boolean; visible?: boolean; minimized?: boolean } = {}): BrowserWindow {
  return {
    isDestroyed: () => overrides.destroyed ?? false,
    isVisible: () => overrides.visible ?? true,
    isMinimized: () => overrides.minimized ?? false,
  } as unknown as BrowserWindow;
}

describe('webFreezeFrame', () => {
  it('captures visible view before hiding and returns compact JPEG data URL', async () => {
    const order: string[] = [];
    const { g } = fakeGroup({
      capturePage: vi.fn(async () => {
        order.push('capture');
        return fakeImage({ jpeg: Buffer.from('hello-jpeg') });
      }),
    });
    const hideView = vi.fn(() => order.push('hide'));

    const res = await captureFreezeFrameAndHide({
      group: g,
      win: fakeWin(),
      activeTab: (grp) => grp.tabs[0]!,
      hideView,
    });

    expect(order).toEqual(['capture', 'hide']);
    expect(res).toBe(`data:image/jpeg;base64,${Buffer.from('hello-jpeg').toString('base64')}`);
  });

  it('steps down JPEG quality if primary exceeds base64 budget and returns null if still too large', async () => {
    const huge = Buffer.alloc(170_000, 1); // base64 ~226,668 chars > 220,000
    const compact = Buffer.from('compact-ok');
    const { g } = fakeGroup({
      capturePage: vi.fn(async () => fakeImage({ jpeg: huge, compactJpeg: compact })),
    });
    const hideView = vi.fn();

    const okRes = await captureFreezeFrameAndHide({
      group: g,
      win: fakeWin(),
      activeTab: (grp) => grp.tabs[0]!,
      hideView,
    });
    expect(hideView).toHaveBeenCalledTimes(1);
    expect(okRes).toBe(`data:image/jpeg;base64,${compact.toString('base64')}`);

    const { g: g2 } = fakeGroup({
      capturePage: vi.fn(async () => fakeImage({ jpeg: huge, compactJpeg: huge })),
    });
    const tooBigRes = await captureFreezeFrameAndHide({
      group: g2,
      win: fakeWin(),
      activeTab: (grp) => grp.tabs[0]!,
      hideView: vi.fn(),
    });
    expect(tooBigRes).toBeNull();
  });

  it('still hides view and returns null on timeout or capturePage failure', async () => {
    const { g } = fakeGroup({
      capturePage: vi.fn(() => new Promise<NativeImage>(() => undefined)),
    });
    const hideOnTimeout = vi.fn();
    const resTimeout = await captureFreezeFrameAndHide({
      group: g,
      win: fakeWin(),
      activeTab: (grp) => grp.tabs[0]!,
      hideView: hideOnTimeout,
      timeoutMs: 15,
    });
    expect(resTimeout).toBeNull();
    expect(hideOnTimeout).toHaveBeenCalledTimes(1);

    const { g: gErr } = fakeGroup({
      capturePage: vi.fn(async () => {
        throw new Error('UnknownVizError');
      }),
    });
    const hideOnErr = vi.fn();
    const resErr = await captureFreezeFrameAndHide({
      group: gErr,
      win: fakeWin(),
      activeTab: (grp) => grp.tabs[0]!,
      hideView: hideOnErr,
    });
    expect(resErr).toBeNull();
    expect(hideOnErr).toHaveBeenCalledTimes(1);
  });

  it('ignores stale capture if freezeSeq bumped (overlay closed or tab switched in flight)', async () => {
    let resolveCap!: (img: NativeImage) => void;
    const { g } = fakeGroup({
      capturePage: vi.fn(
        () =>
          new Promise<NativeImage>((r) => {
            resolveCap = r;
          }),
      ),
    });
    const hideView = vi.fn();
    const pending = captureFreezeFrameAndHide({
      group: g,
      win: fakeWin(),
      activeTab: (grp) => grp.tabs[0]!,
      hideView,
      timeoutMs: 500,
    });

    // Simulate overlay closing / bounds restored before capture finishes
    bumpFreezeSeq(g);
    resolveCap(fakeImage({ jpeg: Buffer.from('stale') }));

    await expect(pending).resolves.toBeNull();
    expect(hideView).not.toHaveBeenCalled();
  });

  it('skips capturePage when view is hidden, popped, minimized, blocking, or 0x0', async () => {
    for (const badCase of [
      { visible: false },
      { popped: true },
      { dead: true },
      { frozen: true },
      { status: 'error' as const },
      { bounds: { x: 0, y: 0, width: 0, height: 0 } },
    ]) {
      const cap = vi.fn(async () => fakeImage());
      const { g } = fakeGroup({ ...badCase, capturePage: cap });
      const hideView = vi.fn();
      const res = await captureFreezeFrameAndHide({
        group: g,
        win: fakeWin(),
        activeTab: (grp) => grp.tabs[0]!,
        hideView,
      });
      expect(res).toBeNull();
      expect(cap).not.toHaveBeenCalled();
      expect(hideView).toHaveBeenCalledTimes(1);
    }

    const capMin = vi.fn(async () => fakeImage());
    const { g: gMin } = fakeGroup({ capturePage: capMin });
    expect(
      await captureFreezeFrameAndHide({
        group: gMin,
        win: fakeWin({ minimized: true }),
        activeTab: (grp) => grp.tabs[0]!,
        hideView: vi.fn(),
      }),
    ).toBeNull();
    expect(capMin).not.toHaveBeenCalled();
  });
});
