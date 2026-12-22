import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PROMPT_EXPORT_FORMAT,
  PROMPT_SCHEMA_VERSION,
  type PromptItem,
} from '@shared/prompts';
import { bindMobilePromptsRpc, useMobilePromptsStore, type MobilePromptsRpcClient } from './promptsStore';

function makeItem(id: string): PromptItem {
  return {
    id,
    title: `Title ${id}`,
    content: `Content ${id}`,
    tags: [],
    pinned: true,
    usageCount: 0,
    createdAt: 100,
    updatedAt: 100,
  };
}

describe('mobile promptsStore management RPC', () => {
  beforeEach(() => {
    useMobilePromptsStore.getState().resetHostState();
  });

  it('synchronizes reorder, duplicate and import results and exports the host bundle', async () => {
    const p1 = makeItem('p1');
    const p2 = makeItem('p2');
    const copy = makeItem('p1-copy');
    const bundle = {
      format: PROMPT_EXPORT_FORMAT,
      version: PROMPT_SCHEMA_VERSION,
      exportedAt: 200,
      items: [p2, p1],
    };
    const callMock = vi.fn();
    const call: MobilePromptsRpcClient['call'] = <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      timeoutMs?: number,
    ): Promise<T> => {
      callMock(method, params, timeoutMs);
      let response: unknown;
      if (method === 'prompts.reorderPinned') response = { items: [p2, p1] };
      else if (method === 'prompts.duplicate') response = { item: copy, items: [copy, p1] };
      else if (method === 'prompts.import') {
        response = { ok: true, persisted: true, items: [p2], added: 1, updated: 0, skipped: 0 };
      } else if (method === 'prompts.export') response = bundle;
      else return Promise.reject(new Error(`unexpected method: ${method}`));
      return Promise.resolve(response as T);
    };
    bindMobilePromptsRpc({ call });
    const store = useMobilePromptsStore.getState();

    await expect(store.reorderPinned(['p2', 'p1'])).resolves.toEqual([p2, p1]);
    expect(callMock).toHaveBeenCalledWith('prompts.reorderPinned', { ids: ['p2', 'p1'] }, 15_000);
    expect(useMobilePromptsStore.getState().items).toEqual([p2, p1]);

    await expect(store.duplicate('p1', '（副本）')).resolves.toEqual(copy);
    expect(callMock).toHaveBeenCalledWith('prompts.duplicate', { id: 'p1', suffix: '（副本）' }, 15_000);
    expect(useMobilePromptsStore.getState().items).toEqual([copy, p1]);

    const raw = { format: PROMPT_EXPORT_FORMAT, version: 1, items: [] };
    const imported = await store.importItems(raw, 'merge');
    expect(imported).toEqual(expect.objectContaining({ ok: true, persisted: true }));
    expect(callMock).toHaveBeenCalledWith('prompts.import', { raw, mode: 'merge' }, 30_000);
    expect(useMobilePromptsStore.getState().items).toEqual([p2]);

    await expect(store.exportBundle()).resolves.toEqual(bundle);
    expect(callMock).toHaveBeenCalledWith('prompts.export', {}, 30_000);
  });
});
