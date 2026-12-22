// @vitest-environment jsdom
/**
 * piCatalogLoader 定向回归 —— 目录回写的身份门与 revision。
 *
 * 事故背景（M5 R4）：主进程身份解析失败时快照不带 `cliIdentity`，旧实现只按
 * `models.length` 回写，会把 authority 上旧 CLI 的模型当成新路径目录展示；
 * 配置快照随后又可能用空 Pi 段清掉它。这里钉住 loader 侧的入口纪律。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PiConfigModelView } from '@shared/types';
import { loadPiCatalogAction, resetPiCatalogLoaderForTest } from './piCatalogLoader';
import { getPiCatalogRevision, resetPiCatalogRevision } from './piCatalogRevision';

const modelA: PiConfigModelView = {
  slug: 'anthropic/faux-a',
  provider: 'anthropic',
  modelID: 'faux-a',
  displayName: 'Faux A',
  efforts: ['off'],
  defaultEffort: 'off',
};

interface Slice {
  piModels: PiConfigModelView[];
  piCatalogLoading?: boolean;
}

function harness(): {
  get: () => Slice;
  set: (patch: Partial<Slice>) => void;
  state: () => Slice;
} {
  let state: Slice = { piModels: [] };
  return {
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
    state: () => state,
  };
}

let prevCyberslots: unknown;

beforeEach(() => {
  prevCyberslots = (window as unknown as { cyberslots?: unknown }).cyberslots;
  resetPiCatalogLoaderForTest();
  resetPiCatalogRevision();
  (window as unknown as { cyberslots: unknown }).cyberslots = {};
});

afterEach(() => {
  (window as unknown as { cyberslots?: unknown }).cyberslots = prevCyberslots;
  vi.restoreAllMocks();
  resetPiCatalogLoaderForTest();
  resetPiCatalogRevision();
});

describe('loadPiCatalogAction', () => {
  it('★ 无 cliIdentity 的失败结果不得把旧模型回写（身份未解析 ≠ 新路径目录）', async () => {
    const h = harness();
    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = vi.fn().mockResolvedValue({
      models: [modelA],
      error: 'Pi catalog probe identity timed out',
    });
    const snap = await loadPiCatalogAction({ get: h.get, set: h.set });
    expect(snap?.error).toContain('identity timed out');
    expect(h.state().piModels).toEqual([]);
    expect(getPiCatalogRevision()).toBe(0);
  });

  it('★ 空串 cliIdentity 同属「无身份」：模型不得回写', async () => {
    const h = harness();
    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = vi.fn().mockResolvedValue({
      models: [modelA],
      cliIdentity: '',
    });
    await loadPiCatalogAction({ get: h.get, set: h.set });
    expect(h.state().piModels).toEqual([]);
    expect(getPiCatalogRevision()).toBe(0);
  });

  it('★ 同 CLI 的旧可靠目录（带 error）仍接受，并写入 revision', async () => {
    const h = harness();
    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = vi.fn().mockResolvedValue({
      models: [modelA],
      cliIdentity: '/opt/pi-a',
      revision: 7,
      error: 'Pi catalog probe cleanup timed out',
    });
    await loadPiCatalogAction({ get: h.get, set: h.set });
    expect(h.state().piModels).toEqual([modelA]);
    expect(getPiCatalogRevision()).toBe(7);
  });

  it('★ piCatalogLoading 随在途推进切换并在 force 竞态下由最新请求收口（迟到合法旧响应不得覆写）', async () => {
    const h = harness();
    const staleModel: PiConfigModelView = { ...modelA, slug: 'anthropic/stale', displayName: 'Stale' };
    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    const p1 = loadPiCatalogAction({ get: h.get, set: h.set });
    const p1Dup = loadPiCatalogAction({ get: h.get, set: h.set });
    expect(h.state().piCatalogLoading).toBe(true);
    expect((window as unknown as { cyberslots: { piCatalogGet: ReturnType<typeof vi.fn> } }).cyberslots.piCatalogGet).toHaveBeenCalledTimes(1);

    const p2 = loadPiCatalogAction({ get: h.get, set: h.set, force: true });
    resolveFirst({ models: [staleModel], cliIdentity: '/opt/pi-old', revision: 9 });
    await Promise.all([p1, p1Dup]);
    expect(h.state().piCatalogLoading).toBe(true);
    expect(h.state().piModels).toEqual([]);
    expect(getPiCatalogRevision()).toBe(0);

    resolveSecond({ models: [modelA], cliIdentity: '/opt/pi-a', revision: 1 });
    await p2;
    expect(h.state().piCatalogLoading).toBe(false);
    expect(h.state().piModels).toEqual([modelA]);
    expect(getPiCatalogRevision()).toBe(1);

    // 已有缓存的非 force 请求直接短路且不闪 loading
    await loadPiCatalogAction({ get: h.get, set: h.set });
    expect(h.state().piCatalogLoading).toBe(false);
    expect((window as unknown as { cyberslots: { piCatalogGet: ReturnType<typeof vi.fn> } }).cyberslots.piCatalogGet).toHaveBeenCalledTimes(2);
  });

  it('★ piCatalogGet 缺失或抛错时安全返回并复位 loading', async () => {
    const h = harness();
    expect(await loadPiCatalogAction({ get: h.get, set: h.set })).toBeUndefined();
    expect(h.state().piCatalogLoading).toBeUndefined();

    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = vi
      .fn()
      .mockRejectedValueOnce(new Error('probe boom'));
    const snap = await loadPiCatalogAction({ get: h.get, set: h.set });
    expect(snap).toEqual({ models: [], error: 'probe boom' });
    expect(h.state().piCatalogLoading).toBe(false);
  });

  it('★ set(loading=true) 同步重入 force=true 时，外层不得覆盖内层 inflight 或提前清零 loading', async () => {
    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    const piCatalogGet = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));
    (window as unknown as { cyberslots: { piCatalogGet: unknown } }).cyberslots.piCatalogGet = piCatalogGet;

    let state: Slice = { piModels: [] };
    let reentered = false;
    let innerPromise: Promise<unknown> | undefined;
    const get = () => state;
    const set = (patch: Partial<Slice>) => {
      state = { ...state, ...patch };
      if (!reentered && patch.piCatalogLoading === true) {
        reentered = true;
        innerPromise = loadPiCatalogAction({ get, set, force: true });
      }
    };

    const outerPromise = loadPiCatalogAction({ get, set });
    // 先置 loading:true 再调用 fn：同步重入 force=true 已推进 requestSeq，
    // 外层直接跳过废弃的旧 IPC（只发 1 次 force=true 请求），且不得覆盖内层 inflight 或清零 loading。
    expect(piCatalogGet).toHaveBeenCalledTimes(1);
    expect(piCatalogGet).toHaveBeenCalledWith(true);
    expect(state.piCatalogLoading).toBe(true);

    await outerPromise;
    expect(state.piCatalogLoading).toBe(true);

    const joined = loadPiCatalogAction({ get, set });
    expect(piCatalogGet).toHaveBeenCalledTimes(1);

    resolveFirst({ models: [modelA], cliIdentity: '/new', revision: 3 });
    await Promise.all([innerPromise, joined]);
    expect(state.piCatalogLoading).toBe(false);
    expect(state.piModels).toEqual([modelA]);
    expect(resolveSecond).toBeUndefined();
  });
});
