import { describe, expect, it, vi } from 'vitest';

import { PROMPT_EXPORT_FORMAT, PROMPT_SCHEMA_VERSION, type PromptItem } from '@shared/prompts';
import { PromptAppService, type PromptStorePort } from '../app/promptApp';
import { createPromptRoutes } from './rpcPromptRoutes';
import type { RpcCtx } from './rpcShared';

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

function makePort(): PromptStorePort {
  const items = [makeItem('p1')];
  return {
    getFilePath: () => '/tmp/prompts.json',
    list: () => items,
    save: (input) => makeItem(input.id ?? 'new'),
    delete: () => true,
    togglePin: (id) => makeItem(id),
    reorderPinned: vi.fn(() => [makeItem('p2'), makeItem('p1')]),
    duplicate: vi.fn((id: string) => makeItem(`${id}-copy`)),
    recordUse: (id) => makeItem(id),
    importBundle: vi.fn(() => ({
      ok: true,
      persisted: true,
      items,
      added: 1,
      updated: 0,
      skipped: 0,
    })),
    importStarters: () => ({ ok: true, persisted: true, items, added: 1, updated: 0, skipped: 0 }),
    exportBundle: () => ({
      format: PROMPT_EXPORT_FORMAT,
      version: PROMPT_SCHEMA_VERSION,
      exportedAt: 200,
      items,
    }),
  };
}

describe('rpcPromptRoutes management methods', () => {
  it('exposes reorder, duplicate, import and export through the shared app service', () => {
    const port = makePort();
    const routes = createPromptRoutes(() => ({
      apps: { prompts: new PromptAppService({ prompts: port }) },
    }));
    const ctx = {} as RpcCtx;

    expect(routes['prompts.reorderPinned']!({ ids: ['p2', 'p1'] }, ctx)).toEqual({
      items: [expect.objectContaining({ id: 'p2' }), expect.objectContaining({ id: 'p1' })],
    });
    expect(port.reorderPinned).toHaveBeenCalledWith(['p2', 'p1']);

    expect(routes['prompts.duplicate']!({ id: 'p1', suffix: '（副本）' }, ctx)).toEqual({
      item: expect.objectContaining({ id: 'p1-copy' }),
      items: [expect.objectContaining({ id: 'p1' })],
    });
    expect(port.duplicate).toHaveBeenCalledWith('p1', '（副本）');

    const raw = { format: PROMPT_EXPORT_FORMAT, version: 1, items: [] };
    expect(routes['prompts.import']!({ raw, mode: 'merge' }, ctx)).toEqual(
      expect.objectContaining({ ok: true, persisted: true, added: 1 }),
    );
    expect(port.importBundle).toHaveBeenCalledWith(raw, 'merge');

    expect(routes['prompts.export']!({}, ctx)).toEqual(
      expect.objectContaining({ format: PROMPT_EXPORT_FORMAT, version: PROMPT_SCHEMA_VERSION }),
    );
  });

  it('rejects malformed reorder ids and import mode before touching the store', () => {
    const port = makePort();
    const routes = createPromptRoutes(() => ({
      apps: { prompts: new PromptAppService({ prompts: port }) },
    }));
    const ctx = {} as RpcCtx;

    expect(() => routes['prompts.reorderPinned']!({ ids: 'p1' }, ctx)).toThrow('invalid_params: ids');
    expect(() => routes['prompts.import']!({ raw: {}, mode: 'invalid' }, ctx)).toThrow('invalid_params: mode');
    expect(port.reorderPinned).not.toHaveBeenCalled();
    expect(port.importBundle).not.toHaveBeenCalled();
  });
});
