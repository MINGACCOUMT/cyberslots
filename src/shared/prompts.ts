/**
 * prompts — 双端自定义提示词（全局快捷插入）共享契约与纯函数规则层。
 *
 * P0 定位：无变量模板、无工作区作用域、仅交互式点选触发（快速复制粘贴到对话框）。
 * 零平台/DOM/React 依赖，供主进程存储、桌面渲染层与移动端 PWA 同源复用。
 */

import { cutText } from './text';

export const PROMPT_SCHEMA_VERSION = 1;
export const PROMPT_EXPORT_FORMAT = 'cyberslots-prompts';

export const MAX_PROMPTS = 500;
export const MAX_PROMPT_ID_CHARS = 128;
export const MAX_PROMPT_TITLE_CHARS = 120;
export const MAX_PROMPT_CONTENT_CHARS = 50_000;
export const MAX_PROMPT_DESC_CHARS = 240;
export const MAX_PROMPT_TAGS = 12;
export const MAX_PROMPT_TAG_CHARS = 32;
/** 磁盘文件与导入 JSON 统一字节上限（64 MiB，覆盖满库 UTF-8 CJK 导出体积）。 */
export const MAX_PROMPT_FILE_BYTES = 64 * 1024 * 1024;
/** 手机 RPC 导入导出预算（24 MiB），给 32 MiB 单帧硬闸保留协议与压缩边界余量。 */
export const MAX_PROMPT_REMOTE_FILE_BYTES = 24 * 1024 * 1024;

export interface PromptItem {
  id: string;
  title: string;
  content: string;
  description?: string;
  tags: string[];
  pinned: boolean;
  /** 置顶组内手动顺序（越小越靠前）；未置顶条目不保留该字段。 */
  sortOrder?: number;
  usageCount: number;
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface PromptSaveInput {
  id?: string;
  title: string;
  content: string;
  /** 传入 `undefined` 表示更新时保留原值；传入 `''` 表示清空。 */
  description?: string;
  /** 传入 `undefined` 表示更新时保留原值；传入 `[]` 表示清空。 */
  tags?: string[];
  /** 传入 `undefined` 表示更新时保留原值；传入 `false` 表示取消置顶。 */
  pinned?: boolean;
}

export interface PromptStoreFile {
  schemaVersion: number;
  items: PromptItem[];
}

export interface PromptExportBundle {
  format: typeof PROMPT_EXPORT_FORMAT;
  version: typeof PROMPT_SCHEMA_VERSION;
  exportedAt: number;
  items: PromptItem[];
}

export type PromptImportMode = 'merge' | 'replace';

export type PromptErrorCode =
  | 'empty_title'
  | 'empty_content'
  | 'max_prompts_reached'
  | 'file_too_large'
  | 'invalid_bundle'
  | 'unsupported_version'
  | 'empty_import'
  | 'prompt_not_found'
  | 'corrupt_file'
  | 'service_unavailable';

export interface PromptImportResult {
  ok: boolean;
  persisted: boolean;
  error?: PromptErrorCode;
  items: PromptItem[];
  added: number;
  updated: number;
  skipped: number;
}

export interface PromptChangedNotice {
  count: number;
  updatedAt: number;
}

export interface PromptFilterOptions {
  query?: string;
  /** `'all'` / `'pinned'` / 具体标签名（大小写不敏感匹配）。 */
  tag?: string;
}

export type PromptValidationError = 'empty_title' | 'empty_content';

const KNOWN_ERROR_CODES = new Set<PromptErrorCode>([
  'empty_title',
  'empty_content',
  'max_prompts_reached',
  'file_too_large',
  'invalid_bundle',
  'unsupported_version',
  'empty_import',
  'prompt_not_found',
  'corrupt_file',
  'service_unavailable',
]);

/** 从 Error / IPC 错误消息中提取已知提示词错误码。 */
export function extractPromptErrorCode(err: unknown): PromptErrorCode | null {
  const raw =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : '';
  if (!raw) return null;
  for (const code of KNOWN_ERROR_CODES) {
    if (raw === code || raw.includes(code)) return code;
  }
  return null;
}

/** 统一归一化换行符（`\r\n` 与孤立 `\r` → `\n`）。 */
export function normalizePromptNewlines(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

/** 比较两个标签数组是否完全一致（顺序敏感）。 */
export function samePromptTags(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => x === b[i]);
}

/** 归一化标签：去首尾空白、代理对安全限长、去重（大小写不敏感，保留首次出现大小写）、限数量。 */
export function normalizePromptTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = cutText(entry.trim(), MAX_PROMPT_TAG_CHARS);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_PROMPT_TAGS) break;
  }
  return out;
}

/** 从输入框文本解析用户输入的单个或多个标签（按中英文逗号/换行拆）。 */
export function parseTagInput(raw: string): string[] {
  return normalizePromptTags(raw.split(/[,，\n]+/));
}

function asFiniteNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
}

function asOptionalTimestamp(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

function asOptionalSortOrder(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** 单条提示词防御性清洗；缺少有效 id/title/content 时返回 null。 */
export function sanitizePromptItem(raw: unknown, now = Date.now()): PromptItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? cutText(r.id.trim(), MAX_PROMPT_ID_CHARS) : '';
  const title = typeof r.title === 'string' ? cutText(r.title.trim(), MAX_PROMPT_TITLE_CHARS) : '';
  const contentRaw = typeof r.content === 'string' ? r.content : '';
  const content = cutText(normalizePromptNewlines(contentRaw), MAX_PROMPT_CONTENT_CHARS);
  if (!id || !title || !content.trim()) return null;
  const descTrimmed =
    typeof r.description === 'string' ? cutText(r.description.trim(), MAX_PROMPT_DESC_CHARS) : '';
  const createdAt = asOptionalTimestamp(r.createdAt) ?? now;
  const updatedAt = asOptionalTimestamp(r.updatedAt) ?? createdAt;
  const lastUsedAt = asOptionalTimestamp(r.lastUsedAt);
  const pinned = r.pinned === true;
  const sortOrder = pinned ? asOptionalSortOrder(r.sortOrder) : undefined;
  return {
    id,
    title,
    content,
    ...(descTrimmed ? { description: descTrimmed } : {}),
    tags: normalizePromptTags(r.tags),
    pinned,
    ...(sortOrder !== undefined ? { sortOrder } : {}),
    usageCount: Math.floor(asFiniteNumber(r.usageCount, 0)),
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
    createdAt,
    updatedAt,
  };
}

/** 校验编辑表单输入；可选字段 `undefined` 原样保留以区分「未提供」与「显式清空」。 */
export function validatePromptInput(
  input: PromptSaveInput,
): { ok: true; value: PromptSaveInput } | { ok: false; error: PromptValidationError } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'empty_title' };
  const title = cutText((typeof input.title === 'string' ? input.title : '').trim(), MAX_PROMPT_TITLE_CHARS);
  const content = cutText(
    normalizePromptNewlines(typeof input.content === 'string' ? input.content : ''),
    MAX_PROMPT_CONTENT_CHARS,
  );
  if (!title) return { ok: false, error: 'empty_title' };
  if (!content.trim()) return { ok: false, error: 'empty_content' };
  const id = typeof input.id === 'string' && input.id.trim() ? cutText(input.id.trim(), MAX_PROMPT_ID_CHARS) : undefined;
  const value: PromptSaveInput = {
    ...(id ? { id } : {}),
    title,
    content,
  };
  if (input.description !== undefined) {
    value.description = typeof input.description === 'string'
      ? cutText(input.description.trim(), MAX_PROMPT_DESC_CHARS)
      : '';
  }
  if (input.tags !== undefined) {
    value.tags = normalizePromptTags(input.tags);
  }
  if (input.pinned !== undefined) {
    value.pinned = input.pinned === true;
  }
  return { ok: true, value };
}

/** 校验磁盘文件或导入包的顶层结构与版本号，返回待清洗的原始条目数组。 */
export function parsePromptContainer(
  raw: unknown,
): { ok: true; items: unknown[]; schemaVersion: number } | { ok: false; error: 'invalid_bundle' | 'unsupported_version' } {
  if (Array.isArray(raw)) {
    return { ok: true, items: raw, schemaVersion: PROMPT_SCHEMA_VERSION };
  }
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'invalid_bundle' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== undefined && obj.format !== PROMPT_EXPORT_FORMAT) {
    return { ok: false, error: 'invalid_bundle' };
  }
  const rawVer = obj.version !== undefined ? obj.version : obj.schemaVersion;
  let schemaVersion = PROMPT_SCHEMA_VERSION;
  if (rawVer !== undefined) {
    if (typeof rawVer !== 'number' || !Number.isInteger(rawVer) || rawVer < 1) {
      return { ok: false, error: 'invalid_bundle' };
    }
    if (rawVer > PROMPT_SCHEMA_VERSION) {
      return { ok: false, error: 'unsupported_version' };
    }
    schemaVersion = rawVer;
  }
  if (!Array.isArray(obj.items)) {
    return { ok: false, error: 'invalid_bundle' };
  }
  return { ok: true, items: obj.items, schemaVersion };
}

/** 清洗磁盘文件或导出包结构（兼容裸数组或 `{ items }`）。 */
export function sanitizePromptList(raw: unknown, now = Date.now()): PromptItem[] {
  const parsed = parsePromptContainer(raw);
  if (!parsed.ok) return [];
  const out: PromptItem[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.items) {
    const item = sanitizePromptItem(entry, now);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= MAX_PROMPTS) break;
  }
  return out;
}

/** 生成简洁的单行摘要：优先 description，否则取正文首个非空行。 */
export function formatPromptSnippet(item: Pick<PromptItem, 'description' | 'content'>): string {
  const desc = item.description?.trim();
  if (desc) return desc.replace(/\s+/g, ' ');
  for (const line of item.content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/** 收集全部标签并按频次降序（同频按字母序）返回。 */
export function collectPromptTags(items: readonly PromptItem[]): string[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const item of items) {
    for (const tag of item.tags) {
      const key = tag.toLowerCase();
      const prev = counts.get(key);
      if (prev) prev.count += 1;
      else counts.set(key, { label: tag, count: 1 });
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .map((x) => x.label);
}

function compareDefaultOrder(a: PromptItem, b: PromptItem): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned && b.pinned) {
    const sa = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
    const sb = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
  }
  const luA = a.lastUsedAt ?? 0;
  const luB = b.lastUsedAt ?? 0;
  if (luA !== luB) return luB - luA;
  if (a.usageCount !== b.usageCount) return b.usageCount - a.usageCount;
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
  return a.title.localeCompare(b.title);
}

function searchScore(item: PromptItem, q: string): number {
  if (item.title.toLowerCase() === q) return 0;
  if (item.title.toLowerCase().startsWith(q)) return 1;
  if (item.title.toLowerCase().includes(q)) return 2;
  if (item.tags.some((tag) => tag.toLowerCase().includes(q))) return 3;
  if (item.description && item.description.toLowerCase().includes(q)) return 4;
  if (item.content.toLowerCase().includes(q)) return 5;
  return -1;
}

/** 筛选 + 排序提示词：空查询按置顶/手动序/最近使用；有查询按命中权重。 */
export function filterAndSortPrompts(
  items: readonly PromptItem[],
  opts: PromptFilterOptions = {},
): PromptItem[] {
  const tag = opts.tag?.trim();
  const tagLower = tag && tag !== 'all' && tag !== 'pinned' ? tag.toLowerCase() : null;
  const q = opts.query?.trim().toLowerCase() ?? '';

  if (!q) {
    const filtered = items.filter((item) => {
      if (tag === 'pinned' && !item.pinned) return false;
      if (tagLower && !item.tags.some((x) => x.toLowerCase() === tagLower)) return false;
      return true;
    });
    return filtered.sort(compareDefaultOrder);
  }

  const scored: Array<{ item: PromptItem; score: number }> = [];
  for (const item of items) {
    if (tag === 'pinned' && !item.pinned) continue;
    if (tagLower && !item.tags.some((x) => x.toLowerCase() === tagLower)) continue;
    const score = searchScore(item, q);
    if (score >= 0) scored.push({ item, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || compareDefaultOrder(a.item, b.item))
    .map((x) => x.item);
}

const ASCII_WORD_END_RE = /[A-Za-z0-9]$/;
const ASCII_WORD_START_RE = /^[A-Za-z0-9]/;
const CJK_END_RE = /[\u3400-\u9fff]$/;
const CJK_START_RE = /^[\u3400-\u9fff]/;

function needsInlineSpace(left: string, right: string): boolean {
  if (!left || !right || /\s$/.test(left) || /^\s/.test(right)) return false;
  if (ASCII_WORD_END_RE.test(left) && ASCII_WORD_START_RE.test(right)) return true;
  if (CJK_END_RE.test(left) && ASCII_WORD_START_RE.test(right)) return true;
  if (ASCII_WORD_END_RE.test(left) && CJK_START_RE.test(right)) return true;
  return false;
}

/**
 * 计算在光标前后上下文中需要实际插入的文本（智能分隔符，避免粘连或多余空行）。
 * - 多行提示词且光标前有非换行正文（且正文自身不以换行开头）：前补 `\n\n`
 * - 单行提示词且两侧为 ASCII/ASCII 或 CJK/ASCII 相邻：补单个空格（纯中文直接衔接）
 */
export function formatPromptInsertion(before: string, after: string, content: string): string {
  const body = normalizePromptNewlines(content);
  if (!body) return '';
  const isMultiline = body.includes('\n');
  let prefix = '';
  if (before.length > 0 && !/\s$/.test(before) && !body.startsWith('\n')) {
    if (isMultiline) {
      prefix = '\n\n';
    } else if (needsInlineSpace(before, body)) {
      prefix = ' ';
    }
  }
  let suffix = '';
  if (after.length > 0 && !/^\s/.test(after) && !body.endsWith('\n')) {
    if (isMultiline) {
      suffix = '\n\n';
    } else if (needsInlineSpace(body, after)) {
      suffix = ' ';
    }
  }
  return `${prefix}${body}${suffix}`;
}

/** 纯函数：把提示词插入到给定文本与选区范围中，返回新文本与插入后光标偏移。 */
export function insertPromptText(
  currentText: string,
  selectionStart: number,
  selectionEnd: number,
  content: string,
): { text: string; caretOffset: number } {
  const len = currentText.length;
  const start = Math.max(0, Math.min(len, selectionStart));
  const end = Math.max(start, Math.min(len, selectionEnd));
  const before = currentText.slice(0, start);
  const after = currentText.slice(end);
  const inserted = formatPromptInsertion(before, after, content);
  return {
    text: `${before}${inserted}${after}`,
    caretOffset: before.length + inserted.length,
  };
}

/** 构建可导出 JSON 包。 */
export function buildPromptExportBundle(items: readonly PromptItem[], now = Date.now()): PromptExportBundle {
  return {
    format: PROMPT_EXPORT_FORMAT,
    version: PROMPT_SCHEMA_VERSION,
    exportedAt: now,
    items: items.map((item) => ({ ...item, tags: [...item.tags] })),
  };
}

function cloneList(items: readonly PromptItem[]): PromptItem[] {
  return items.map((item) => ({ ...item, tags: [...item.tags] }));
}

function sigOf(item: Pick<PromptItem, 'title' | 'content'>): string {
  return `${item.title.trim()}\u0000${item.content}`;
}

/**
 * 合并导入的提示词（严格校验导出包 `format` / `version` / `items` 结构，兼容裸数组）：
 * - 畸形载荷 / 未来版本：`ok: false`，原列表保持不变
 * - `replace`：若有效条目为空，拒绝清空并返回 `ok: false, error: 'empty_import'`
 * - `merge`：按 `id` 或 `(title, content)` 去重；同 `id` 更新时校验不与其他项签名碰撞，并保留使用次数与置顶顺序
 */
export function mergeImportedPrompts(
  existing: readonly PromptItem[],
  raw: unknown,
  mode: PromptImportMode,
  now = Date.now(),
): PromptImportResult {
  const parsed = parsePromptContainer(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      persisted: false,
      error: parsed.error,
      items: cloneList(existing),
      added: 0,
      updated: 0,
      skipped: 0,
    };
  }
  const rawList = parsed.items;
  const incoming: PromptItem[] = [];
  const seenIncomingIds = new Set<string>();
  let skippedInvalid = 0;
  for (const entry of rawList) {
    const item = sanitizePromptItem(entry, now);
    if (!item || seenIncomingIds.has(item.id)) {
      skippedInvalid += 1;
      continue;
    }
    seenIncomingIds.add(item.id);
    if (incoming.length >= MAX_PROMPTS) {
      skippedInvalid += 1;
      continue;
    }
    incoming.push(item);
  }

  if (mode === 'replace') {
    if (incoming.length === 0) {
      return {
        ok: false,
        persisted: false,
        error: 'empty_import',
        items: cloneList(existing),
        added: 0,
        updated: 0,
        skipped: skippedInvalid,
      };
    }
    return {
      ok: true,
      persisted: true,
      items: incoming,
      added: incoming.length,
      updated: 0,
      skipped: skippedInvalid,
    };
  }

  const next = cloneList(existing);
  const byId = new Map<string, number>();
  const sigOwner = new Map<string, string>();

  next.forEach((item, idx) => {
    byId.set(item.id, idx);
    sigOwner.set(sigOf(item), item.id);
  });

  let added = 0;
  let updated = 0;
  let skipped = skippedInvalid;

  for (const item of incoming) {
    const nextSig = sigOf(item);
    const existingIdx = byId.get(item.id);
    if (existingIdx !== undefined) {
      const prev = next[existingIdx]!;
      const collidingId = sigOwner.get(nextSig);
      if (collidingId && collidingId !== prev.id) {
        skipped += 1;
        continue;
      }
      const nextSortOrder = item.pinned ? (item.sortOrder ?? prev.sortOrder) : undefined;
      const unchanged =
        prev.title === item.title &&
        prev.content === item.content &&
        (prev.description ?? '') === (item.description ?? '') &&
        prev.pinned === item.pinned &&
        prev.sortOrder === nextSortOrder &&
        samePromptTags(prev.tags, item.tags);
      if (unchanged) {
        skipped += 1;
        continue;
      }
      sigOwner.delete(sigOf(prev));
      const merged: PromptItem = {
        ...item,
        ...(nextSortOrder !== undefined ? { sortOrder: nextSortOrder } : {}),
        usageCount: Math.max(prev.usageCount, item.usageCount),
        lastUsedAt: prev.lastUsedAt ?? item.lastUsedAt,
        createdAt: prev.createdAt,
        updatedAt: now,
      };
      if (nextSortOrder === undefined) delete merged.sortOrder;
      next[existingIdx] = merged;
      sigOwner.set(nextSig, merged.id);
      updated += 1;
      continue;
    }
    if (sigOwner.has(nextSig) || next.length >= MAX_PROMPTS) {
      skipped += 1;
      continue;
    }
    byId.set(item.id, next.length);
    sigOwner.set(nextSig, item.id);
    next.push(item);
    added += 1;
  }

  return {
    ok: true,
    persisted: added > 0 || updated > 0,
    items: next,
    added,
    updated,
    skipped,
  };
}

/** 仅在用户主动点击「导入示例」时生成的 4 条精炼编程提示词模板（带确定性 id，幂等去重）。 */
export function buildStarterPrompts(locale: 'zh' | 'en'): PromptItem[] {
  const now = Date.now();
  if (locale === 'zh') {
    return [
      {
        id: 'starter_zh_review',
        title: '代码评审',
        description: '从正确性、边界条件与可维护性审阅改动',
        tags: ['评审'],
        pinned: true,
        sortOrder: 0,
        usageCount: 0,
        createdAt: now,
        updatedAt: now,
        content: [
          '请作为资深工程师审阅以上代码改动，重点关注：',
          '1. 逻辑正确性、边界条件与异常处理',
          '2. 并发竞态、资源泄漏或状态不同步风险',
          '3. 是否存在不必要的复杂度或破坏既有约定',
          '请按严重程度列出问题，并给出最小修复建议；如果没有明显问题，也请简短说明。',
        ].join('\n'),
      },
      {
        id: 'starter_zh_root_cause',
        title: '先定位根因（不改代码）',
        description: '只调查并给出证据链，先不要修改文件',
        tags: ['调试'],
        pinned: false,
        usageCount: 0,
        createdAt: now,
        updatedAt: now,
        content: [
          '先不要修改任何代码。请帮我定位这个问题的根因：',
          '1. 列出最可能的原因并说明推理依据',
          '2. 给出对应的文件与关键代码证据',
          '3. 提出最小、低风险的修复方案，等我确认后再动手',
        ].join('\n'),
      },
      {
        id: 'starter_zh_tests',
        title: '补充定向单测',
        description: '覆盖核心路径与边界情况，仅运行相关测试',
        tags: ['测试'],
        pinned: false,
        usageCount: 0,
        createdAt: now,
        updatedAt: now,
        content: [
          '请为本次改动补充简洁、稳定的定向单元测试：',
          '- 覆盖正常路径、关键边界条件和错误分支',
          '- 复用项目现有测试风格与工具，不引入多余依赖',
          '- 只运行本次新增或相关的测试文件，并回报结果',
        ].join('\n'),
      },
      {
        id: 'starter_zh_explain',
        title: '解释这段实现',
        description: '用清晰结构梳理模块职责与数据流',
        tags: ['理解'],
        pinned: false,
        usageCount: 0,
        createdAt: now,
        updatedAt: now,
        content: [
          '请用简洁清晰的结构解释这部分代码：',
          '1. 它解决什么问题、整体职责是什么',
          '2. 关键数据流与调用顺序',
          '3. 阅读或修改时最容易踩坑的地方',
        ].join('\n'),
      },
    ];
  }
  return [
    {
      id: 'starter_en_review',
      title: 'Code review',
      description: 'Check correctness, edge cases, and maintainability',
      tags: ['Review'],
      pinned: true,
      sortOrder: 0,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
      content: [
        'Please review the changes above as a senior engineer, focusing on:',
        '1. Logic correctness, edge cases, and error handling',
        '2. Concurrency, resource leaks, or stale state risks',
        '3. Unnecessary complexity or broken conventions',
        'List findings by severity with minimal fix suggestions, or briefly note if everything looks solid.',
      ].join('\n'),
    },
    {
      id: 'starter_en_root_cause',
      title: 'Find root cause (read-only)',
      description: 'Investigate with evidence before touching any code',
      tags: ['Debug'],
      pinned: false,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
      content: [
        'Do not edit any files yet. Please investigate the root cause:',
        '1. Identify the most likely cause and explain your reasoning',
        '2. Point to the exact files and code evidence',
        '3. Propose the smallest safe fix and wait for confirmation',
      ].join('\n'),
    },
    {
      id: 'starter_en_tests',
      title: 'Add targeted tests',
      description: 'Cover core and edge cases, run only affected tests',
      tags: ['Tests'],
      pinned: false,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
      content: [
        'Please add focused unit tests for this change:',
        '- Cover the happy path, key edge cases, and failure branches',
        '- Match existing repository test conventions without extra dependencies',
        '- Run only the relevant test files and report the results',
      ].join('\n'),
    },
    {
      id: 'starter_en_explain',
      title: 'Explain this code',
      description: 'Summarize responsibilities, flow, and gotchas',
      tags: ['Explain'],
      pinned: false,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
      content: [
        'Please explain this code concisely:',
        '1. What problem it solves and its core responsibility',
        '2. Key data flow and call sequence',
        '3. Non-obvious gotchas to watch out for when modifying it',
      ].join('\n'),
    },
  ];
}
