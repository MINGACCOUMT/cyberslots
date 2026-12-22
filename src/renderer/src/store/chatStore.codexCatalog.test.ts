// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CodexProviderCatalog } from '@shared/codexProvider';
import { useChatStore } from './chatStore';
import { resetCodexProviderCatalogLoaderForTest } from './chatStoreSessionActions';

const cat = (providerId: string, slug: string): CodexProviderCatalog => ({
  providerId,
  providerLabel: providerId,
  models: [{ slug, displayName: slug }],
  source: 'probe',
  ready: true,
});

let prevCyberslots: unknown;

beforeEach(() => {
  prevCyberslots = (window as unknown as { cyberslots?: unknown }).cyberslots;
  resetCodexProviderCatalogLoaderForTest();
  useChatStore.setState({
    codexProviderCatalogs: {},
    codexProviderCatalogLoading: {},
  });
});

afterEach(() => {
  resetCodexProviderCatalogLoaderForTest();
  (window as unknown as { cyberslots?: unknown }).cyberslots = prevCyberslots;
  useChatStore.setState({
    codexProviderCatalogs: {},
    codexProviderCatalogLoading: {},
  });
  vi.restoreAllMocks();
});

describe('loadCodexProviderCatalog', () => {
  it('按 providerId 隔离加载态；并发 force 竞态下旧响应不得覆盖新目录且返回值取最新缓存', async () => {
    let resolveP1Old!: (c: CodexProviderCatalog) => void;
    let resolveP1New!: (c: CodexProviderCatalog) => void;
    let resolveP2!: (c: CodexProviderCatalog) => void;
    const codexProviderCatalog = vi.fn((pid: string, opts?: { force?: boolean }) => {
      if (pid === 'p1' && !opts?.force) return new Promise<CodexProviderCatalog>((r) => { resolveP1Old = r; });
      if (pid === 'p1' && opts?.force) return new Promise<CodexProviderCatalog>((r) => { resolveP1New = r; });
      return new Promise<CodexProviderCatalog>((r) => { resolveP2 = r; });
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = { codexProviderCatalog };

    const p1Old = useChatStore.getState().loadCodexProviderCatalog('p1', false);
    const p1Join = useChatStore.getState().loadCodexProviderCatalog('p1', false);
    const p2 = useChatStore.getState().loadCodexProviderCatalog('p2', false);
    expect(codexProviderCatalog).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({ p1: true, p2: true });

    const p1New = useChatStore.getState().loadCodexProviderCatalog('p1', true);
    resolveP1New(cat('p1', 'p1/fresh'));
    await p1New;
    expect(useChatStore.getState().codexProviderCatalogs?.p1?.models[0]?.slug).toBe('p1/fresh');
    expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({ p2: true });

    resolveP1Old(cat('p1', 'p1/stale'));
    const [oldResult, joinResult] = await Promise.all([p1Old, p1Join]);
    expect(oldResult?.models[0]?.slug).toBe('p1/fresh');
    expect(joinResult?.models[0]?.slug).toBe('p1/fresh');
    expect(useChatStore.getState().codexProviderCatalogs?.p1?.models[0]?.slug).toBe('p1/fresh');
    expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({ p2: true });

    resolveP2(cat('p2', 'p2/ok'));
    await p2;
    expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({});
    expect(useChatStore.getState().codexProviderCatalogs?.p2?.models[0]?.slug).toBe('p2/ok');
  });

  it('桥缺失或同步抛错不得污染 inFlight 或残留 loading，且 fail TTL 内非 force 短路不重打 IPC', async () => {
    (window as unknown as { cyberslots: unknown }).cyberslots = {};
    expect(await useChatStore.getState().loadCodexProviderCatalog('  ', false)).toBeNull();
    expect(await useChatStore.getState().loadCodexProviderCatalog('p1', false)).toBeNull();
    expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({});

    const loadingHistory: boolean[] = [];
    const unsub = useChatStore.subscribe((s, prev) => {
      const cur = Boolean(s.codexProviderCatalogLoading?.p1);
      const old = Boolean(prev.codexProviderCatalogLoading?.p1);
      if (cur !== old) loadingHistory.push(cur);
    });
    const codexProviderCatalog = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('sync boom');
      })
      .mockResolvedValueOnce(cat('p1', 'p1/recovered'));
    (window as unknown as { cyberslots: unknown }).cyberslots = { codexProviderCatalog };

    try {
      expect(await useChatStore.getState().loadCodexProviderCatalog('p1', false)).toBeNull();
      expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({});
      expect(loadingHistory).toEqual([true, false]);

      // 失败 TTL 内非 force 短路不重打 IPC
      expect(await useChatStore.getState().loadCodexProviderCatalog('p1', false)).toBeNull();
      expect(codexProviderCatalog).toHaveBeenCalledTimes(1);

      const recovered = await useChatStore.getState().loadCodexProviderCatalog('p1', true);
      expect(recovered?.models[0]?.slug).toBe('p1/recovered');
      expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({});
    } finally {
      unsub();
    }
  });

  it('反向竞态：新请求失败时旧响应不得回写或泄漏 stale 返回值；旧请求失败不得污染新成功缓存', async () => {
    let resolveOld!: (c: CodexProviderCatalog) => void;
    let rejectNew!: (err: Error) => void;
    let rejectOld2!: (err: Error) => void;
    let resolveNew2!: (c: CodexProviderCatalog) => void;
    const codexProviderCatalog = vi
      .fn()
      .mockImplementationOnce(() => new Promise<CodexProviderCatalog>((r) => { resolveOld = r; }))
      .mockImplementationOnce(() => new Promise<CodexProviderCatalog>((_r, rej) => { rejectNew = rej; }))
      .mockImplementationOnce(() => new Promise<CodexProviderCatalog>((_r, rej) => { rejectOld2 = rej; }))
      .mockImplementationOnce(() => new Promise<CodexProviderCatalog>((r) => { resolveNew2 = r; }));
    (window as unknown as { cyberslots: unknown }).cyberslots = { codexProviderCatalog };

    const pOld = useChatStore.getState().loadCodexProviderCatalog('p3', false);
    const pNew = useChatStore.getState().loadCodexProviderCatalog('p3', true);
    rejectNew(new Error('new fail'));
    expect(await pNew).toBeNull();
    resolveOld(cat('p3', 'p3/stale'));
    expect(await pOld).toBeNull();
    expect(useChatStore.getState().codexProviderCatalogs?.p3).toBeUndefined();
    expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({});

    const pOld2 = useChatStore.getState().loadCodexProviderCatalog('p4', false);
    const pNew2 = useChatStore.getState().loadCodexProviderCatalog('p4', true);
    resolveNew2(cat('p4', 'p4/fresh'));
    expect((await pNew2)?.models[0]?.slug).toBe('p4/fresh');
    rejectOld2(new Error('stale fail'));
    expect((await pOld2)?.models[0]?.slug).toBe('p4/fresh');
    expect(useChatStore.getState().codexProviderCatalogs?.p4?.models[0]?.slug).toBe('p4/fresh');
    expect(useChatStore.getState().codexProviderCatalogLoading).toEqual({});

    // p4 成功缓存命中，不触发第 5 次 IPC
    expect((await useChatStore.getState().loadCodexProviderCatalog('p4', false))?.models[0]?.slug).toBe('p4/fresh');
    expect(codexProviderCatalog).toHaveBeenCalledTimes(4);
  });
});
