/**
 * PromptStore — 全局自定义提示词持久化存储（`userData/prompts.json`）。
 *
 * 安全性与一致性契约：
 * - 先构造不可变候选列表并原子写盘（`writeJsonAtomicSync`），成功后再提交内存与通知（零幽灵状态）；
 * - 加载失败不静默清空：仅 `SyntaxError`/不可识别结构做 `.corrupt-*` 留证，瞬时 I/O 错与高版本文件保持未加载并阻断写覆盖；
 * - 覆盖导入前若原文件非空先写 `*.bak-<stamp>`；`recordUse` 走延迟节流落盘且不触发全量跨端推送。
 */

import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

import {
  MAX_PROMPTS,
  MAX_PROMPT_FILE_BYTES,
  MAX_PROMPT_TITLE_CHARS,
  PROMPT_SCHEMA_VERSION,
  buildPromptExportBundle,
  buildStarterPrompts,
  mergeImportedPrompts,
  parsePromptContainer,
  sanitizePromptItem,
  validatePromptInput,
  type PromptExportBundle,
  type PromptImportMode,
  type PromptImportResult,
  type PromptItem,
  type PromptSaveInput,
} from '@shared/prompts';
import { cutText } from '@shared/text';
import { L } from '../i18n';
import { log } from '../log/logger';
import { reportPersistError, retainCorruptCopy, writeJsonAtomicSync } from '../util/atomicFile';

const SCOPE = 'prompts';
const USAGE_FLUSH_DELAY_MS = 1_500;

export interface PromptStoreOptions {
  onChanged?: (items: PromptItem[]) => void;
}

function cloneItem(item: PromptItem): PromptItem {
  return { ...item, tags: [...item.tags] };
}

function cloneList(items: readonly PromptItem[]): PromptItem[] {
  return items.map(cloneItem);
}

function makeBackupStamp(): string {
  return new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .replace(/\..+$/, '')
    .replace(/^(\d{8})(\d{6})$/, '$1-$2');
}

export class PromptStore {
  private loaded = false;
  private items: PromptItem[] = [];
  private readonly onChanged?: (items: PromptItem[]) => void;
  private usageFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private corruptBackedUpMtime: number | null = null;

  constructor(
    private readonly filePathOf: () => string,
    opts?: PromptStoreOptions,
  ) {
    this.onChanged = opts?.onChanged;
  }

  getFilePath(): string {
    return this.filePathOf();
  }

  private clearUsageTimer(): void {
    if (this.usageFlushTimer) {
      clearTimeout(this.usageFlushTimer);
      this.usageFlushTimer = null;
    }
  }

  private scheduleUsageFlush(): void {
    this.clearUsageTimer();
    this.usageFlushTimer = setTimeout(() => {
      this.usageFlushTimer = null;
      try {
        this.writeFile(this.items);
      } catch {
        /* reportPersistError 已在 writeFile 内留痕与节流告警 */
      }
    }, USAGE_FLUSH_DELAY_MS);
    this.usageFlushTimer.unref?.();
  }

  /** 若有尚未落盘的使用统计计数，立即同步写盘。 */
  flush(): void {
    if (!this.usageFlushTimer) return;
    this.clearUsageTimer();
    this.writeFile(this.items);
  }

  private retainCorruptOnce(file: string, mtimeMs: number | null): void {
    if (mtimeMs !== null && this.corruptBackedUpMtime === mtimeMs) return;
    this.corruptBackedUpMtime = mtimeMs;
    retainCorruptCopy(file);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    const file = this.filePathOf();
    if (!existsSync(file)) {
      this.items = [];
      this.loaded = true;
      return;
    }
    let stMtime: number | null = null;
    const st = statSync(file);
    stMtime = st.mtimeMs;
    if (st.size > MAX_PROMPT_FILE_BYTES) {
      log.error(SCOPE, 'prompts.json exceeds size cap; refusing load', { file, size: st.size });
      throw new Error('file_too_large');
    }

    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (err instanceof SyntaxError) {
        log.error(SCOPE, 'prompts.json parse failed; retaining corrupt copy', { file }, err);
        this.retainCorruptOnce(file, stMtime);
        throw new Error('corrupt_file');
      }
      throw err;
    }

    const container = parsePromptContainer(parsed);
    if (!container.ok) {
      if (container.error === 'unsupported_version') {
        log.error(SCOPE, 'prompts.json schemaVersion newer than supported; refusing load', { file });
        throw new Error('unsupported_version');
      }
      log.error(SCOPE, 'prompts.json structure unrecognized; retaining corrupt copy', { file });
      this.retainCorruptOnce(file, stMtime);
      throw new Error('corrupt_file');
    }

    const sanitized: PromptItem[] = [];
    const seen = new Set<string>();
    const now = Date.now();
    for (const entry of container.items) {
      const item = sanitizePromptItem(entry, now);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      sanitized.push(item);
      if (sanitized.length >= MAX_PROMPTS) break;
    }
    this.items = sanitized;
    this.loaded = true;
    this.corruptBackedUpMtime = null;
  }

  private writeFile(nextItems: readonly PromptItem[]): void {
    const file = this.filePathOf();
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeJsonAtomicSync(file, {
        schemaVersion: PROMPT_SCHEMA_VERSION,
        items: nextItems,
      });
    } catch (err) {
      reportPersistError(SCOPE, file, err);
      throw err;
    }
  }

  private commit(nextItems: PromptItem[], emitChange = true): void {
    this.writeFile(nextItems);
    this.clearUsageTimer();
    this.items = nextItems;
    if (emitChange) {
      try {
        this.onChanged?.(cloneList(this.items));
      } catch (err) {
        log.warn(SCOPE, 'onChanged listener failed', undefined, err instanceof Error ? err : undefined);
      }
    }
  }

  private nextPinnedSortOrder(items: readonly PromptItem[]): number {
    let minOrder = 0;
    let found = false;
    for (const item of items) {
      if (!item.pinned) continue;
      const ord = item.sortOrder ?? 0;
      if (!found || ord < minOrder) {
        minOrder = ord;
        found = true;
      }
    }
    return found ? minOrder - 1 : 0;
  }

  list(): PromptItem[] {
    this.ensureLoaded();
    return cloneList(this.items);
  }

  save(input: PromptSaveInput): PromptItem {
    this.ensureLoaded();
    const validated = validatePromptInput(input);
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    const data = validated.value;
    const now = Date.now();

    if (data.id) {
      const idx = this.items.findIndex((it) => it.id === data.id);
      if (idx < 0) {
        throw new Error('prompt_not_found');
      }
      const prev = this.items[idx]!;
      const nextPinned = data.pinned !== undefined ? data.pinned : prev.pinned;
      const nextTags = data.tags !== undefined ? data.tags : [...prev.tags];
      const nextDesc = data.description !== undefined ? data.description : prev.description;
      const next: PromptItem = {
        ...prev,
        title: data.title,
        content: data.content,
        tags: nextTags,
        pinned: nextPinned,
        updatedAt: now,
      };
      if (nextDesc) next.description = nextDesc;
      else delete next.description;
      if (nextPinned && !prev.pinned) next.sortOrder = this.nextPinnedSortOrder(this.items);
      if (!nextPinned) delete next.sortOrder;

      const candidate = this.items.map((it, i) => (i === idx ? next : cloneItem(it)));
      this.commit(candidate);
      return cloneItem(next);
    }

    if (this.items.length >= MAX_PROMPTS) {
      throw new Error('max_prompts_reached');
    }

    const pinned = data.pinned === true;
    const item: PromptItem = {
      id: `prm_${randomUUID().slice(0, 12)}`,
      title: data.title,
      content: data.content,
      ...(data.description ? { description: data.description } : {}),
      tags: data.tags ?? [],
      pinned,
      ...(pinned ? { sortOrder: this.nextPinnedSortOrder(this.items) } : {}),
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    const candidate = [item, ...cloneList(this.items)];
    this.commit(candidate);
    return cloneItem(item);
  }

  delete(id: string): boolean {
    this.ensureLoaded();
    const idx = this.items.findIndex((it) => it.id === id);
    if (idx < 0) return false;
    const candidate = this.items.filter((_, i) => i !== idx).map(cloneItem);
    this.commit(candidate);
    return true;
  }

  togglePin(id: string): PromptItem | null {
    this.ensureLoaded();
    const idx = this.items.findIndex((it) => it.id === id);
    if (idx < 0) return null;
    const prev = this.items[idx]!;
    const pinned = !prev.pinned;
    const next: PromptItem = {
      ...prev,
      pinned,
      updatedAt: Date.now(),
    };
    if (pinned) next.sortOrder = this.nextPinnedSortOrder(this.items);
    else delete next.sortOrder;

    const candidate = this.items.map((it, i) => (i === idx ? next : cloneItem(it)));
    this.commit(candidate);
    return cloneItem(next);
  }

  reorderPinned(orderedIds: readonly string[]): PromptItem[] {
    this.ensureLoaded();
    if (!Array.isArray(orderedIds)) return cloneList(this.items);
    const rank = new Map<string, number>();
    orderedIds.forEach((id, i) => {
      if (typeof id === 'string' && !rank.has(id)) rank.set(id, i);
    });
    const pinned = this.items.filter((it) => it.pinned);
    const sortedPinned = [...pinned].sort((a, b) => {
      const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER);
    });
    const nextOrders = new Map<string, number>();
    let changed = false;
    sortedPinned.forEach((it, idx) => {
      nextOrders.set(it.id, idx);
      if (it.sortOrder !== idx) changed = true;
    });
    if (!changed) return cloneList(this.items);

    const candidate = this.items.map((it) => {
      const copy = cloneItem(it);
      const ord = nextOrders.get(copy.id);
      if (ord !== undefined) copy.sortOrder = ord;
      return copy;
    });
    this.commit(candidate);
    return cloneList(this.items);
  }

  duplicate(id: string, suffix?: string): PromptItem | null {
    this.ensureLoaded();
    const src = this.items.find((it) => it.id === id);
    if (!src) return null;
    if (this.items.length >= MAX_PROMPTS) {
      throw new Error('max_prompts_reached');
    }
    const now = Date.now();
    const tail = suffix ?? L('（副本）', ' (copy)');
    const maxBase = Math.max(1, MAX_PROMPT_TITLE_CHARS - tail.length);
    const copy: PromptItem = {
      id: `prm_${randomUUID().slice(0, 12)}`,
      title: `${cutText(src.title, maxBase)}${tail}`,
      content: src.content,
      ...(src.description ? { description: src.description } : {}),
      tags: [...src.tags],
      pinned: false,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    const candidate = [copy, ...cloneList(this.items)];
    this.commit(candidate);
    return cloneItem(copy);
  }

  /** 使用频次统计：内存即时生效，延迟节流原子落盘，不触发全量跨端推送。 */
  recordUse(id: string): PromptItem | null {
    this.ensureLoaded();
    const idx = this.items.findIndex((it) => it.id === id);
    if (idx < 0) return null;
    const prev = this.items[idx]!;
    const next: PromptItem = {
      ...prev,
      usageCount: prev.usageCount + 1,
      lastUsedAt: Date.now(),
    };
    this.items = this.items.map((it, i) => (i === idx ? next : it));
    this.scheduleUsageFlush();
    return cloneItem(next);
  }

  importBundle(raw: unknown, mode: PromptImportMode): PromptImportResult {
    this.ensureLoaded();
    const result = mergeImportedPrompts(this.items, raw, mode);
    if (!result.ok || !result.persisted) {
      return {
        ...result,
        persisted: false,
        items: cloneList(this.items),
      };
    }
    if (mode === 'replace' && this.items.length > 0) {
      const file = this.filePathOf();
      if (existsSync(file)) {
        try {
          copyFileSync(file, `${file}.bak-${makeBackupStamp()}`);
        } catch (err) {
          log.warn(SCOPE, 'backup before replace import failed', { file }, err instanceof Error ? err : undefined);
        }
      }
    }
    this.commit(result.items);
    return {
      ...result,
      items: cloneList(this.items),
    };
  }

  importStarters(locale: 'zh' | 'en'): PromptImportResult {
    return this.importBundle(buildStarterPrompts(locale === 'en' ? 'en' : 'zh'), 'merge');
  }

  exportBundle(): PromptExportBundle {
    this.ensureLoaded();
    return buildPromptExportBundle(this.items);
  }
}
