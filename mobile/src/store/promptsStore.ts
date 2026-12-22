/**
 * mobile/src/store/promptsStore.ts — 移动端全局自定义提示词 zustand store。
 *
 * 与宿主桌面共用同一份 `prompts.json`（经 `prompts.*` RPC 读写）：
 * - 宿主代次（`hostGeneration`）防止换主机/解绑后旧在途回包跨宿主污染；
 * - 请求代次（`storeSeq`）+ `pendingRefresh` 补拉保护，避免并发 `prompts.changed` 丢刷新或旧回包回退；
 * - 自动识别旧宿主 `-32601` / `method_not_found` 并置 `hostSupported: false`。
 */

import { create } from 'zustand';

import {
  extractPromptErrorCode,
  type PromptErrorCode,
  type PromptExportBundle,
  type PromptImportMode,
  type PromptImportResult,
  type PromptItem,
  type PromptSaveInput,
} from '@shared/prompts';
import type { MobileMsgKey } from '../i18n';

export interface MobilePromptsRpcClient {
  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

const ERROR_CODE_KEY_MAP: Record<PromptErrorCode, MobileMsgKey> = {
  empty_title: 'promptsValidationEmptyTitle',
  empty_content: 'promptsValidationEmptyContent',
  max_prompts_reached: 'promptsErrMaxReached',
  file_too_large: 'promptsErrFileTooLarge',
  invalid_bundle: 'promptsErrInvalidBundle',
  unsupported_version: 'promptsErrUnsupportedVersion',
  empty_import: 'promptsErrEmptyImport',
  prompt_not_found: 'promptsErrNotFound',
  corrupt_file: 'promptsErrCorruptFile',
  service_unavailable: 'promptsErrServiceUnavailable',
};

export function formatMobilePromptError(
  err: unknown,
  t: (key: MobileMsgKey, params?: Record<string, string | number>) => string,
): string {
  const code = extractPromptErrorCode(err);
  if (code) return t(ERROR_CODE_KEY_MAP[code]);
  if (isMethodNotFoundError(err)) return t('promptsHostUpgradeHint');
  return err instanceof Error ? err.message : String(err);
}

function isMethodNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code === -32601) return true;
  if (typeof e.message === 'string' && /method_not_found/i.test(e.message)) return true;
  return false;
}

let boundRpcClient: MobilePromptsRpcClient | null = null;
let hydrateInFlight: Promise<void> | null = null;
let pendingRefresh = false;
let hostGeneration = 0;
let storeSeq = 0;

export function bindMobilePromptsRpc(rpc: MobilePromptsRpcClient): void {
  boundRpcClient = rpc;
  hostGeneration += 1;
  storeSeq += 1;
  hydrateInFlight = null;
  pendingRefresh = false;
}

export interface MobilePromptsStoreState {
  items: PromptItem[];
  loaded: boolean;
  loading: boolean;
  stale: boolean;
  hostSupported: boolean;
  error: string | null;
  hydrate: (force?: boolean) => Promise<void>;
  markStaleAndMaybeRefresh: () => void;
  save: (input: PromptSaveInput) => Promise<PromptItem>;
  remove: (id: string) => Promise<boolean>;
  togglePin: (id: string) => Promise<PromptItem | null>;
  reorderPinned: (ids: string[]) => Promise<PromptItem[]>;
  duplicate: (id: string, suffix?: string) => Promise<PromptItem | null>;
  importItems: (raw: unknown, mode: PromptImportMode) => Promise<PromptImportResult>;
  exportBundle: () => Promise<PromptExportBundle>;
  importStarters: (locale: 'zh' | 'en') => Promise<PromptImportResult>;
  recordUse: (id: string) => Promise<void>;
  resetHostState: () => void;
}

export const useMobilePromptsStore = create<MobilePromptsStoreState>((set, get) => ({
  items: [],
  loaded: false,
  loading: false,
  stale: false,
  hostSupported: true,
  error: null,

  hydrate: async (force = false) => {
    const rpc = boundRpcClient;
    if (!rpc || !get().hostSupported) return;
    if (!force && get().loaded && !get().stale && !get().error) return;
    if (hydrateInFlight) {
      if (force) pendingRefresh = true;
      return hydrateInFlight;
    }
    set({ loading: true, error: null });
    const gen = hostGeneration;
    const seq = ++storeSeq;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const res = await rpc.call<{ items?: PromptItem[] }>('prompts.list', {}, 15_000);
        if (gen !== hostGeneration || seq !== storeSeq) return;
        const list = Array.isArray(res?.items) ? res.items : [];
        set({
          items: list,
          loaded: true,
          loading: false,
          stale: pendingRefresh,
          hostSupported: true,
          error: null,
        });
      } catch (err) {
        if (gen !== hostGeneration || seq !== storeSeq) return;
        if (isMethodNotFoundError(err)) {
          set({ loading: false, hostSupported: false, stale: false, error: 'method_not_found' });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        set({ loading: false, error: msg });
      } finally {
        if (hydrateInFlight === run) {
          hydrateInFlight = null;
          if (pendingRefresh && gen === hostGeneration && get().hostSupported) {
            pendingRefresh = false;
            void get().hydrate(true);
          }
        }
      }
    })();
    hydrateInFlight = run;
    return run;
  },

  markStaleAndMaybeRefresh: () => {
    if (!get().hostSupported) return;
    if (!get().loaded && !hydrateInFlight) {
      set({ stale: true });
      return;
    }
    set({ stale: true });
    void get().hydrate(true);
  },

  save: async (input) => {
    const rpc = boundRpcClient;
    if (!rpc) throw new Error('service_unavailable');
    const gen = hostGeneration;
    const res = await rpc.call<{ item?: PromptItem; items?: PromptItem[] }>(
      'prompts.save',
      input as unknown as Record<string, unknown>,
      15_000,
    );
    if (gen !== hostGeneration) throw new Error('service_unavailable');
    if (!res?.item || typeof res.item.id !== 'string') {
      throw new Error('invalid_response');
    }
    const saved = res.item;
    storeSeq += 1;
    const nextItems = Array.isArray(res.items)
      ? res.items
      : get().items.some((it) => it.id === saved.id)
        ? get().items.map((it) => (it.id === saved.id ? saved : it))
        : [saved, ...get().items];
    set({ items: nextItems, loaded: true, stale: false, error: null });
    return saved;
  },

  remove: async (id) => {
    const rpc = boundRpcClient;
    if (!rpc) throw new Error('service_unavailable');
    const gen = hostGeneration;
    const res = await rpc.call<{ ok?: boolean; items?: PromptItem[] }>('prompts.delete', { id }, 15_000);
    if (gen !== hostGeneration) return false;
    storeSeq += 1;
    if (Array.isArray(res?.items)) {
      set({ items: res.items, loaded: true, stale: false });
    } else if (res?.ok) {
      set((s) => ({ items: s.items.filter((it) => it.id !== id) }));
    }
    return res?.ok === true;
  },

  togglePin: async (id) => {
    const rpc = boundRpcClient;
    if (!rpc) throw new Error('service_unavailable');
    const gen = hostGeneration;
    const res = await rpc.call<{ item?: PromptItem | null; items?: PromptItem[] }>('prompts.togglePin', { id }, 15_000);
    if (gen !== hostGeneration) return null;
    storeSeq += 1;
    if (Array.isArray(res?.items)) {
      set({ items: res.items, loaded: true, stale: false });
    }
    return res?.item ?? null;
  },

  reorderPinned: async (ids) => {
    const rpc = boundRpcClient;
    if (!rpc) throw new Error('service_unavailable');
    const gen = hostGeneration;
    const res = await rpc.call<{ items?: PromptItem[] }>('prompts.reorderPinned', { ids }, 15_000);
    if (gen !== hostGeneration) throw new Error('service_unavailable');
    if (!Array.isArray(res?.items)) throw new Error('invalid_response');
    storeSeq += 1;
    set({ items: res.items, loaded: true, stale: false, error: null });
    return res.items;
  },

  duplicate: async (id, suffix) => {
    const rpc = boundRpcClient;
    if (!rpc) throw new Error('service_unavailable');
    const gen = hostGeneration;
    const res = await rpc.call<{ item?: PromptItem | null; items?: PromptItem[] }>(
      'prompts.duplicate',
      { id, ...(suffix !== undefined ? { suffix } : {}) },
      15_000,
    );
    if (gen !== hostGeneration) return null;
    const duplicated = res?.item ?? null;
    storeSeq += 1;
    if (Array.isArray(res?.items)) {
      set({ items: res.items, loaded: true, stale: false, error: null });
    } else if (duplicated) {
      set((state) => ({ items: [duplicated, ...state.items], loaded: true, stale: false, error: null }));
    }
    return duplicated;
  },

  importItems: async (raw, mode) => {
    const rpc = boundRpcClient;
    if (!rpc) throw new Error('service_unavailable');
    const gen = hostGeneration;
    const res = await rpc.call<PromptImportResult>('prompts.import', { raw, mode }, 30_000);
    if (gen !== hostGeneration) {
      return { ok: false, persisted: false, error: 'service_unavailable', items: [], added: 0, updated: 0, skipped: 0 };
    }
    if (res?.ok && res.persisted && Array.isArray(res.items)) {
      storeSeq += 1;
      set({ items: res.items, loaded: true, stale: false, error: null });
    }
    return res;
  },

  exportBundle: async () => {
    const rpc = boundRpcClient;
    if (!rpc) throw new Error('service_unavailable');
    const gen = hostGeneration;
    const res = await rpc.call<PromptExportBundle>('prompts.export', {}, 30_000);
    if (gen !== hostGeneration) throw new Error('service_unavailable');
    if (!res || res.format !== 'cyberslots-prompts' || !Array.isArray(res.items)) {
      throw new Error('invalid_response');
    }
    return res;
  },

  importStarters: async (locale) => {
    const rpc = boundRpcClient;
    if (!rpc) throw new Error('service_unavailable');
    const gen = hostGeneration;
    const res = await rpc.call<PromptImportResult>('prompts.importStarters', { locale }, 15_000);
    if (gen !== hostGeneration) {
      return { ok: false, persisted: false, error: 'service_unavailable', items: [], added: 0, updated: 0, skipped: 0 };
    }
    if (res?.ok && res.persisted && Array.isArray(res.items)) {
      storeSeq += 1;
      set({ items: res.items, loaded: true, stale: false, error: null });
    }
    return res;
  },

  recordUse: async (id) => {
    const rpc = boundRpcClient;
    if (!rpc || !get().hostSupported) return;
    try {
      await rpc.call('prompts.recordUse', { id }, 10_000);
    } catch {
      /* 统计失败不阻断插入 */
    }
  },

  resetHostState: () => {
    hostGeneration += 1;
    storeSeq += 1;
    hydrateInFlight = null;
    pendingRefresh = false;
    set({ items: [], loaded: false, loading: false, stale: false, hostSupported: true, error: null });
  },
}));
