/**
 * PromptAppService — 全局自定义提示词的跨端应用门面（桌面 IPC 与手机 RPC 共享）。
 *
 * 严格遵守 D6 / D9 / D11：不依赖 electron、remote、ipc 或具体存储实现。
 * 缺省无存储实例时读写统一 fail-closed 抛 `service_unavailable`，杜绝静默返回空库。
 */

import type {
  PromptExportBundle,
  PromptImportMode,
  PromptImportResult,
  PromptItem,
  PromptSaveInput,
} from '@shared/prompts';

export interface PromptStorePort {
  getFilePath(): string;
  list(): PromptItem[];
  save(input: PromptSaveInput): PromptItem;
  delete(id: string): boolean;
  togglePin(id: string): PromptItem | null;
  reorderPinned(orderedIds: readonly string[]): PromptItem[];
  duplicate(id: string, suffix?: string): PromptItem | null;
  recordUse(id: string): PromptItem | null;
  importBundle(raw: unknown, mode: PromptImportMode): PromptImportResult;
  importStarters(locale: 'zh' | 'en'): PromptImportResult;
  exportBundle(): PromptExportBundle;
}

export interface PromptAppDeps {
  prompts?: PromptStorePort;
}

export class PromptAppService {
  constructor(private readonly deps: PromptAppDeps) {}

  private requireStore(): PromptStorePort {
    if (!this.deps.prompts) {
      throw new Error('service_unavailable');
    }
    return this.deps.prompts;
  }

  getFilePath(): string {
    return this.requireStore().getFilePath();
  }

  list(): PromptItem[] {
    return this.requireStore().list();
  }

  save(input: PromptSaveInput): PromptItem {
    return this.requireStore().save(input);
  }

  delete(id: string): boolean {
    return this.requireStore().delete(id);
  }

  togglePin(id: string): PromptItem | null {
    return this.requireStore().togglePin(id);
  }

  reorderPinned(orderedIds: readonly string[]): PromptItem[] {
    return this.requireStore().reorderPinned(orderedIds);
  }

  duplicate(id: string, suffix?: string): PromptItem | null {
    return this.requireStore().duplicate(id, suffix);
  }

  recordUse(id: string): PromptItem | null {
    return this.requireStore().recordUse(id);
  }

  importBundle(raw: unknown, mode: PromptImportMode): PromptImportResult {
    return this.requireStore().importBundle(raw, mode);
  }

  importStarters(locale: 'zh' | 'en'): PromptImportResult {
    return this.requireStore().importStarters(locale);
  }

  exportBundle(): PromptExportBundle {
    return this.requireStore().exportBundle();
  }
}
