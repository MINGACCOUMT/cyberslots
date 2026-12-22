// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OmpCatalog, SessionMeta } from '@shared/types';
import { useChatStore } from './chatStore';
import { resetOmpCatalogLoaderForTest } from './chatStoreCatalogInit';

const FAST_WITHOUT_CB: OmpCatalog = {
  models: [{ slug: 'trae/m1', provider: 'trae', modelID: 'm1' }],
};
const FULL_WITH_CB: OmpCatalog = {
  models: [
    { slug: 'trae/m1', provider: 'trae', modelID: 'm1' },
    { slug: 'codebuddy/c1', provider: 'codebuddy', modelID: 'c1' },
  ],
};

let prevCyberslots: unknown;

beforeEach(() => {
  prevCyberslots = (window as unknown as { cyberslots?: unknown }).cyberslots;
  resetOmpCatalogLoaderForTest();
  useChatStore.setState({
    ompCatalog: null,
    ompCatalogLoading: false,
    activeSessionId: 's-omp',
    sessions: [
      {
        id: 's-omp',
        engine: 'omp',
        title: 't',
        cwd: '',
        chatMode: 'chat',
        modelId: '',
        permissionMode: 'default',
        planMode: false,
        status: 'idle',
        createdAt: 0,
        updatedAt: 0,
        pinned: false,
      } satisfies SessionMeta,
    ],
  });
});

afterEach(() => {
  resetOmpCatalogLoaderForTest();
  (window as unknown as { cyberslots?: unknown }).cyberslots = prevCyberslots;
  useChatStore.setState({ ompCatalog: null, ompCatalogLoading: false });
  vi.restoreAllMocks();
});

describe('loadOmpCatalog', () => {
  it('正常加载时推进 ompCatalogLoading 并在非 force 命中非空成功缓存时短路', async () => {
    let resolve!: (c: OmpCatalog) => void;
    const ompCatalogGet = vi.fn(() => new Promise<OmpCatalog>((r) => { resolve = r; }));
    Object.assign(window, { cyberslots: { ompCatalogGet } });

    const p1 = useChatStore.getState().loadOmpCatalog(false);
    const p2 = useChatStore.getState().loadOmpCatalog(false);
    expect(useChatStore.getState().ompCatalogLoading).toBe(true);
    expect(ompCatalogGet).toHaveBeenCalledTimes(1);

    resolve(FULL_WITH_CB);
    await Promise.all([p1, p2]);
    expect(useChatStore.getState().ompCatalog).toEqual(FULL_WITH_CB);
    expect(useChatStore.getState().ompCatalogLoading).toBe(false);

    await useChatStore.getState().loadOmpCatalog(false);
    expect(ompCatalogGet).toHaveBeenCalledTimes(1);
  });

  it('契约 173：失败或空目录不得作为可用缓存短路，且 catch 分支复位 loading', async () => {
    const ompCatalogGet = vi
      .fn()
      .mockRejectedValueOnce(new Error('omp down'))
      .mockResolvedValueOnce({ models: [] })
      .mockResolvedValueOnce(FULL_WITH_CB);
    Object.assign(window, { cyberslots: { ompCatalogGet } });

    await useChatStore.getState().loadOmpCatalog(false);
    expect(useChatStore.getState().ompCatalog?.error).toContain('omp down');
    expect(useChatStore.getState().ompCatalogLoading).toBe(false);

    await useChatStore.getState().loadOmpCatalog(false);
    expect(useChatStore.getState().ompCatalog?.models).toEqual([]);
    expect(useChatStore.getState().ompCatalogLoading).toBe(false);

    await useChatStore.getState().loadOmpCatalog(false);
    expect(useChatStore.getState().ompCatalog).toEqual(FULL_WITH_CB);
    expect(ompCatalogGet).toHaveBeenCalledTimes(3);
  });

  it('缺 codebuddy 时只自动触发一次 full 自愈且交接期间 loading 保持 true 不闪烁', async () => {
    let resolveFast!: (c: OmpCatalog) => void;
    let resolveFull!: (c: OmpCatalog) => void;
    const loadingHistory: boolean[] = [];
    const unsub = useChatStore.subscribe((s, prev) => {
      if (s.ompCatalogLoading !== prev.ompCatalogLoading) {
        loadingHistory.push(Boolean(s.ompCatalogLoading));
      }
    });
    const ompCatalogGet = vi
      .fn()
      .mockImplementationOnce(() => new Promise<OmpCatalog>((r) => { resolveFast = r; }))
      .mockImplementationOnce(() => new Promise<OmpCatalog>((r) => { resolveFull = r; }));
    Object.assign(window, { cyberslots: { ompCatalogGet } });

    try {
      const p = useChatStore.getState().loadOmpCatalog(false);
      // 在 fast 返回前提前合流的调用方也必须等待自愈 full 完成，不得提前 resolve。
      const joinedEarly = useChatStore.getState().loadOmpCatalog(false);
      let joinedEarlyDone = false;
      void joinedEarly.then(() => { joinedEarlyDone = true; });
      expect(useChatStore.getState().ompCatalogLoading).toBe(true);

      resolveFast(FAST_WITHOUT_CB);
      await Promise.resolve();
      await Promise.resolve();
      expect(joinedEarlyDone).toBe(false);
      expect(ompCatalogGet).toHaveBeenNthCalledWith(1, false);
      expect(ompCatalogGet).toHaveBeenNthCalledWith(2, true);
      expect(useChatStore.getState().ompCatalogLoading).toBe(true);
      // 自愈期间不得提前落盘残缺 fast 目录，后续非 force 必须合流到正在自愈的 full 请求。
      expect(useChatStore.getState().ompCatalog).toBeNull();
      const joined = useChatStore.getState().loadOmpCatalog(false);
      let joinedDone = false;
      void joined.then(() => { joinedDone = true; });
      await Promise.resolve();
      expect(joinedDone).toBe(false);
      expect(joinedEarlyDone).toBe(false);
      expect(ompCatalogGet).toHaveBeenCalledTimes(2);

      resolveFull(FULL_WITH_CB);
      await Promise.all([p, joinedEarly, joined]);
      expect(joinedEarlyDone).toBe(true);
      expect(useChatStore.getState().ompCatalog).toEqual(FULL_WITH_CB);
      expect(useChatStore.getState().ompCatalogLoading).toBe(false);
      expect(loadingHistory).toEqual([true, false]);
    } finally {
      unsub();
    }
  });

  it('并发 force 请求下迟到的旧响应不得覆盖新目录或提前清零 loading', async () => {
    let resolveOld!: (c: OmpCatalog) => void;
    let resolveNew!: (c: OmpCatalog) => void;
    const ompCatalogGet = vi
      .fn()
      .mockImplementationOnce(() => new Promise<OmpCatalog>((r) => { resolveOld = r; }))
      .mockImplementationOnce(() => new Promise<OmpCatalog>((r) => { resolveNew = r; }));
    Object.assign(window, { cyberslots: { ompCatalogGet } });

    const pOld = useChatStore.getState().loadOmpCatalog(true);
    const pNew = useChatStore.getState().loadOmpCatalog(true);
    expect(useChatStore.getState().ompCatalogLoading).toBe(true);

    resolveOld(FAST_WITHOUT_CB);
    await pOld;
    expect(useChatStore.getState().ompCatalogLoading).toBe(true);
    expect(useChatStore.getState().ompCatalog).toBeNull();

    resolveNew(FULL_WITH_CB);
    await pNew;
    expect(useChatStore.getState().ompCatalog).toEqual(FULL_WITH_CB);
    expect(useChatStore.getState().ompCatalogLoading).toBe(false);
  });

  it('桥缺失或同步抛错不得污染 ompCatalogInFlight 导致后续非 force 死锁', async () => {
    (window as unknown as { cyberslots: unknown }).cyberslots = {};
    await useChatStore.getState().loadOmpCatalog(false);
    expect(useChatStore.getState().ompCatalogLoading).toBe(false);

    const ompCatalogGet = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('sync boom');
      })
      .mockResolvedValueOnce(FULL_WITH_CB);
    (window as unknown as { cyberslots: unknown }).cyberslots = { ompCatalogGet };

    await useChatStore.getState().loadOmpCatalog(false);
    expect(useChatStore.getState().ompCatalog?.error).toContain('sync boom');
    expect(useChatStore.getState().ompCatalogLoading).toBe(false);

    await useChatStore.getState().loadOmpCatalog(false);
    expect(ompCatalogGet).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().ompCatalog).toEqual(FULL_WITH_CB);
  });
});
