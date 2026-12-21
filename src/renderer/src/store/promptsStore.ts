/**
 * promptsStore — 桌面端全局自定义提示词 zustand store。
 *
 * 与主进程 `userData/prompts.json` 通过 IPC 同步：
 * - `prompts:changed` 为轻量失效通知，触发 `markStaleAndMaybeRefresh`；
 * - 具备请求代次（`storeSeq`）与 `pendingRefresh` 补拉保护，避免并发写/拉乱序回退或丢刷新；
 * - 加载失败不置 `loaded: true`，允许界面展示错误态并点击重试恢复。
 */

import { create } from 'zustand';

import {
  extractPromptErrorCode,
  type PromptErrorCode,
  type PromptImportMode,
  type PromptImportResult,
  type PromptItem,
  type PromptSaveInput,
} from '@shared/prompts';
import type { MsgKey } from '../i18n';
import { rlog } from '../log/logger';

const ERROR_CODE_KEY_MAP: Record<PromptErrorCode, MsgKey> = {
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

/** 将提示词错误码或异常映射为可展示的本地化文案。 */
export function formatPromptError(
  err: unknown,
  t: (key: MsgKey, params?: Record<string, string | number>) => string,
): string {
  const code = extractPromptErrorCode(err);
  if (code) return t(ERROR_CODE_KEY_MAP[code]);
  return err instanceof Error ? err.message : String(err);
}

interface PromptsStoreState {
  items: PromptItem[];
  loaded: boolean;
  loading: boolean;
  stale: boolean;
  error: string | null;
  filePath: string;
  hydrate: (force?: boolean) => Promise<void>;
  markStaleAndMaybeRefresh: () => void;
  loadInfo: () => Promise<void>;
  syncItems: (items: PromptItem[]) => void;
  save: (input: PromptSaveInput) => Promise<PromptItem>;
  remove: (id: string) => Promise<boolean>;
  togglePin: (id: string) => Promise<PromptItem | null>;
  reorderPinned: (ids: string[]) => Promise<PromptItem[]>;
  duplicate: (id: string) => Promise<PromptItem | null>;
  recordUse: (id: string) => Promise<void>;
  importItems: (raw: unknown, mode: PromptImportMode) => Promise<PromptImportResult>;
  importStarters: (locale: 'zh' | 'en') => Promise<PromptImportResult>;
  importFromFile: (mode: PromptImportMode) => Promise<{ canceled: boolean; result?: PromptImportResult; error?: string }>;
  exportToFile: () => Promise<{ canceled: boolean; count?: number; path?: string; error?: string }>;
  revealFile: () => Promise<boolean>;
}

let activeUnsub: (() => void) | null = null;
let hydrateInFlight: Promise<void> | null = null;
let pendingRefresh = false;
let storeSeq = 0;

export const usePromptsStore = create<PromptsStoreState>((set, get) => ({
  items: [],
  loaded: false,
  loading: false,
  stale: false,
  error: null,
  filePath: '',

  hydrate: async (force = false) => {
    ensurePromptsSubscription();
    if (!force && get().loaded && !get().stale && !get().error) return;
    if (hydrateInFlight) {
      if (force) pendingRefresh = true;
      return hydrateInFlight;
    }
    const api = window.cyberslots?.promptsList;
    if (!api) {
      set({ loaded: true, loading: false, stale: false, error: null });
      return;
    }
    set({ loading: true, error: null });
    const seq = ++storeSeq;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const list = await api();
        if (seq !== storeSeq) return;
        set({
          items: Array.isArray(list) ? list : [],
          loaded: true,
          loading: false,
          stale: pendingRefresh,
          error: null,
        });
      } catch (err) {
        if (seq !== storeSeq) return;
        const msg = err instanceof Error ? err.message : String(err);
        rlog.warn('prompts', 'hydrate failed', { err: msg });
        set({ loading: false, error: msg });
      } finally {
        if (hydrateInFlight === run) {
          hydrateInFlight = null;
          if (pendingRefresh) {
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
    if (!get().loaded && !hydrateInFlight) {
      set({ stale: true });
      return;
    }
    set({ stale: true });
    void get().hydrate(true);
  },

  loadInfo: async () => {
    try {
      const info = await window.cyberslots?.promptsInfo?.();
      if (info?.filePath) set({ filePath: info.filePath });
    } catch (err) {
      rlog.warn('prompts', 'loadInfo failed', { err: err instanceof Error ? err.message : String(err) });
    }
  },

  syncItems: (items) => {
    storeSeq += 1;
    set({ items: Array.isArray(items) ? items : [], loaded: true, loading: false, stale: false, error: null });
  },

  save: async (input) => {
    const api = window.cyberslots?.promptsSave;
    if (!api) throw new Error('service_unavailable');
    const saved = await api(input);
    storeSeq += 1;
    set((state) => {
      const idx = state.items.findIndex((it) => it.id === saved.id);
      const next = idx >= 0
        ? state.items.map((it) => (it.id === saved.id ? saved : it))
        : [saved, ...state.items];
      return { items: next, loaded: true, stale: false, error: null };
    });
    return saved;
  },

  remove: async (id) => {
    const api = window.cyberslots?.promptsDelete;
    if (!api) throw new Error('service_unavailable');
    const ok = await api(id);
    if (ok) {
      storeSeq += 1;
      set((state) => ({ items: state.items.filter((it) => it.id !== id) }));
    }
    return ok;
  },

  togglePin: async (id) => {
    const api = window.cyberslots?.promptsTogglePin;
    if (!api) throw new Error('service_unavailable');
    const updated = await api(id);
    if (updated) {
      storeSeq += 1;
      set((state) => ({ items: state.items.map((it) => (it.id === updated.id ? updated : it)) }));
    }
    return updated;
  },

  reorderPinned: async (ids) => {
    const api = window.cyberslots?.promptsReorderPinned;
    if (!api) throw new Error('service_unavailable');
    const next = await api(ids);
    if (Array.isArray(next)) {
      storeSeq += 1;
      set({ items: next });
    }
    return next;
  },

  duplicate: async (id) => {
    const api = window.cyberslots?.promptsDuplicate;
    if (!api) throw new Error('service_unavailable');
    const copy = await api(id);
    if (copy) {
      storeSeq += 1;
      set((state) => ({
        items: state.items.some((it) => it.id === copy.id)
          ? state.items
          : [copy, ...state.items],
      }));
    }
    return copy;
  },

  recordUse: async (id) => {
    try {
      await window.cyberslots?.promptsRecordUse?.(id);
    } catch (err) {
      rlog.warn('prompts', 'recordUse failed', { id, err: err instanceof Error ? err.message : String(err) });
    }
  },

  importItems: async (raw, mode) => {
    const api = window.cyberslots?.promptsImport;
    if (!api) throw new Error('service_unavailable');
    const result = await api(raw, mode);
    if (result.ok && result.persisted && Array.isArray(result.items)) {
      storeSeq += 1;
      set({ items: result.items, loaded: true, stale: false, error: null });
    }
    return result;
  },

  importStarters: async (locale) => {
    const api = window.cyberslots?.promptsImportStarters;
    if (!api) throw new Error('service_unavailable');
    const result = await api(locale);
    if (result.ok && result.persisted && Array.isArray(result.items)) {
      storeSeq += 1;
      set({ items: result.items, loaded: true, stale: false, error: null });
    }
    return result;
  },

  importFromFile: async (mode) => {
    const api = window.cyberslots?.promptsImportFile;
    if (!api) return { canceled: true };
    const res = await api(mode);
    if (!res.canceled && res.result?.ok && res.result.persisted && Array.isArray(res.result.items)) {
      storeSeq += 1;
      set({ items: res.result.items, loaded: true, stale: false, error: null });
    }
    return res;
  },

  exportToFile: async () => {
    const api = window.cyberslots?.promptsExportFile;
    if (!api) return { canceled: true };
    return api();
  },

  revealFile: async () => {
    const api = window.cyberslots?.promptsRevealFile;
    if (!api) return false;
    return api();
  },
}));

export function ensurePromptsSubscription(): () => void {
  if (activeUnsub) return activeUnsub;
  const sub = window.cyberslots?.onPromptsChanged;
  if (!sub) return () => {};
  const unsub = sub(() => {
    usePromptsStore.getState().markStaleAndMaybeRefresh();
  });
  activeUnsub = () => {
    unsub();
    activeUnsub = null;
  };
  return activeUnsub;
}
