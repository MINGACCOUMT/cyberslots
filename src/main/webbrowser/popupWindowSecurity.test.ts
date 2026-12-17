// @vitest-environment node
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { log } from '../log/logger';
import {
  addPopupCleanup,
  attachPopupActiveViewOnReady,
  attachPopupNavigationGuards,
  buildPopupZoomPayload,
  cleanupPopupLifecycle,
  isAllowedPopupNavUrl,
  isPopupReady,
  markPopupPending,
  markPopupReady,
  probeAllowedUrl,
  trackPopupTimer,
} from './popupWindowSecurity';

describe('popupWindowSecurity', () => {
  it('only allows popup.html URL matching dev origin or prod file path', () => {
    const devOpts = { rendererUrl: 'http://localhost:5173', popupHtmlPath: '/app/dist/renderer/popup.html' };
    expect(isAllowedPopupNavUrl('http://localhost:5173/popup.html?lang=en', devOpts)).toBe(true);
    expect(isAllowedPopupNavUrl('https://evil.test/popup.html', devOpts)).toBe(false);
    expect(isAllowedPopupNavUrl('http://localhost:5173/index.html', devOpts)).toBe(false);

    const prodOpts = { popupHtmlPath: '/app/dist/renderer/popup.html' };
    const prodPopupUrl = pathToFileURL(prodOpts.popupHtmlPath);
    prodPopupUrl.searchParams.set('lang', 'zh');
    expect(isAllowedPopupNavUrl(prodPopupUrl.href, prodOpts)).toBe(true);
    expect(isAllowedPopupNavUrl('file:///etc/passwd', prodOpts)).toBe(false);
    expect(isAllowedPopupNavUrl('https://evil.test/', prodOpts)).toBe(false);
  });

  it('blocks disallowed will-navigate, subframe will-frame-navigate, and window.open', () => {
    const wc = new EventEmitter() as EventEmitter & { setWindowOpenHandler: (fn: (d: { url: string }) => { action: string }) => void };
    let openHandler!: (d: { url: string }) => { action: string };
    wc.setWindowOpenHandler = (fn) => {
      openHandler = fn;
    };
    const openExternal = vi.fn();
    attachPopupNavigationGuards({ webContents: wc } as never, {
      rendererUrl: 'http://localhost:5173',
      popupHtmlPath: '/app/popup.html',
      openExternal,
    });

    const blockedMain = { url: 'https://phish.example/steal', preventDefault: vi.fn() };
    wc.emit('will-navigate', blockedMain);
    expect(blockedMain.preventDefault).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://phish.example/steal');

    const allowedMain = { url: 'http://localhost:5173/popup.html?lang=en', preventDefault: vi.fn() };
    wc.emit('will-navigate', allowedMain);
    expect(allowedMain.preventDefault).not.toHaveBeenCalled();

    const blockedSub = { isMainFrame: false, url: 'https://sub.example', preventDefault: vi.fn() };
    wc.emit('will-frame-navigate', blockedSub);
    expect(blockedSub.preventDefault).toHaveBeenCalledTimes(1);

    expect(openHandler({ url: 'https://ext.example' })).toEqual({ action: 'deny' });
    expect(openExternal).toHaveBeenCalledWith('https://ext.example');
  });

  it('cleanupPopupLifecycle clears tracked timers and listener cleanups on popIn/close', () => {
    vi.useFakeTimers();
    const popup = {};
    const fired = vi.fn();
    const cleaned = vi.fn();
    const timer = setTimeout(fired, 800);
    trackPopupTimer(popup, timer);
    addPopupCleanup(popup, cleaned);

    cleanupPopupLifecycle(popup);
    vi.advanceTimersByTime(1000);

    expect(fired).not.toHaveBeenCalled();
    expect(cleaned).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('rejects UNC/foreign host file:// URLs, guards destroyed popup zoom payload, validates probe URLs, and gates pending popup view mounts', async () => {
    const prodOpts = { popupHtmlPath: '/app/dist/renderer/popup.html' };
    expect(isAllowedPopupNavUrl('file://evil-host/app/dist/renderer/popup.html', prodOpts)).toBe(false);

    const destroyedPopup = {
      isDestroyed: () => true,
      getContentBounds: () => ({ x: 0, y: 0, width: 900, height: 700 }),
      webContents: { getZoomFactor: () => 1 },
    };
    expect(buildPopupZoomPayload(destroyedPopup as never)).toBeNull();

    const alivePopup = {
      isDestroyed: () => false,
      getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      webContents: { getZoomFactor: () => 1.25 },
    };
    expect(buildPopupZoomPayload(alivePopup as never)).toEqual({
      zoom: 1.25,
      contentWidthDip: 800,
      contentHeightDip: 600,
    });

    const fetchSpy = vi.fn(async () => ({ status: 200 }));
    await expect(probeAllowedUrl('file:///etc/passwd', fetchSpy)).resolves.toBe(false);
    await expect(probeAllowedUrl('ftp://example.com', fetchSpy)).resolves.toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(probeAllowedUrl('https://example.com/health', fetchSpy)).resolves.toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const popupObj = { isDestroyed: () => false };
    expect(isPopupReady(popupObj)).toBe(true);
    markPopupPending(popupObj);
    expect(isPopupReady(popupObj)).toBe(false);
    markPopupReady(popupObj);
    expect(isPopupReady(popupObj)).toBe(true);

    // will-navigate 记录日志前须经 redactUrlForTool 脱敏（去除 user:pass@ / query / fragment）
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const navWc = new EventEmitter() as EventEmitter & { setWindowOpenHandler: (fn: (d: { url: string }) => { action: string }) => void };
    navWc.setWindowOpenHandler = () => undefined;
    attachPopupNavigationGuards({ webContents: navWc } as never, {
      popupHtmlPath: '/app/popup.html',
      openExternal: vi.fn(),
    });
    navWc.emit('will-navigate', {
      url: 'https://alice:secret@phish.example/steal?token=xyz#hash',
      preventDefault: vi.fn(),
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'web.popup',
      'blocked popup mainframe navigation',
      { url: 'https://phish.example/steal?token=***' },
    );
    warnSpy.mockRestore();

    // attachPopupActiveViewOnReady 挂载抛错时非兜底返回 false（保留兜底定时），兜底路径触发 onFailed
    const pObj = { isDestroyed: () => false } as never;
    markPopupPending(pObj);
    const fitSpy = vi.fn();
    expect(
      attachPopupActiveViewOnReady(
        pObj,
        {} as never,
        () => { throw new Error('attach boom'); },
        fitSpy,
        { isFallback: false },
      ),
    ).toBe(false);
    expect(fitSpy).not.toHaveBeenCalled();
    expect(isPopupReady(pObj)).toBe(true);

    const onFailed = vi.fn();
    expect(
      attachPopupActiveViewOnReady(
        pObj,
        {} as never,
        () => { throw new Error('fallback boom'); },
        fitSpy,
        { isFallback: true, onFailed },
      ),
    ).toBe(false);
    expect(onFailed).toHaveBeenCalledTimes(1);
  });
});
