/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KimiCatalogModel } from '@shared/types';
import { useChatStore } from './chatStore';

describe('Kimi KAP catalog loader', () => {
  beforeEach(() => {
    useChatStore.setState({ kimiCatalog: [], kimiCatalogLoading: false, kimiCatalogError: undefined });
  });

  it('懒加载单飞、强制刷新与失败保留旧目录', async () => {
    const models: KimiCatalogModel[] = [{ model: 'kap-only', displayName: 'KAP Only', provider: 'kimi' }];
    let resolve!: (value: KimiCatalogModel[]) => void;
    const pending = new Promise<KimiCatalogModel[]>((r) => { resolve = r; });
    const getCatalog = vi.fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(models)
      .mockRejectedValueOnce(new Error('kap unavailable'));
    Object.defineProperty(window, 'cyberslots', { value: { kimiCatalogGet: getCatalog }, configurable: true });

    const state = useChatStore.getState();
    const first = state.loadKimiCatalog();
    const coalesced = state.loadKimiCatalog();
    expect(getCatalog).toHaveBeenCalledTimes(1);
    resolve(models);
    await Promise.all([first, coalesced]);
    expect(useChatStore.getState().kimiCatalog).toEqual(models);

    await state.loadKimiCatalog();
    expect(getCatalog).toHaveBeenCalledTimes(1);
    await state.loadKimiCatalog(true);
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(getCatalog).toHaveBeenLastCalledWith(true);

    await state.loadKimiCatalog(true);
    expect(useChatStore.getState().kimiCatalog).toEqual(models);
    expect(useChatStore.getState().kimiCatalogError).toBe('kap unavailable');
    expect(useChatStore.getState().kimiCatalogLoading).toBe(false);
  });
});
