import { statSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';

import type { SessionChangeEntry } from '@shared/ipc';
import type { EngineEvent } from '@shared/types';
import { isVirtualPath } from '@shared/virtualPath';
import { pathKeyOf, pathOpsForPaths, relativePathOr } from '../util/pathFlavor';
import { commandMayWrite, FLAVOR_SEP_NORMALIZER, shellNamedPaths, shellPathMatches } from './fileMutationRiskPaths';
import { collectLinkedDescendants } from './changeTrackerClaimArbiter';
export { commandMayWrite, shellNamedPaths, shellPathMatches } from './fileMutationRiskPaths';

/** tool.upsert 事件的窄类型 — 只读取判断「工具是否可能改动工作区文件」所需字段。 */
export type ToolUpsertEvent = Extract<EngineEvent, { type: 'tool.upsert' }>;

type TranscriptInput = Record<string, unknown>;

function parseTranscriptInput(raw: string | undefined): TranscriptInput {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as TranscriptInput) : {};
  } catch {
    return {};
  }
}

function transcriptString(input: TranscriptInput, keys: readonly string[], allowEmpty = false): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && (allowEmpty || value.length > 0)) return value;
  }
  return undefined;
}

/** 子代理过程流里的真实工具事件也走父会话归因；id 加父卡命名空间，避免多子代理撞号。 */
export function withSubagentAttribution(event: ToolUpsertEvent): ToolUpsertEvent[] {
  const transcript = event.content?.progress?.transcript;
  if (!transcript || transcript.length === 0) return [event];
  // XAgent 宿主镜像卡由子会话自身台账经基础设施挂接/吸纳作为唯一真源，绝不投影双写抢权。
  if ((event.toolCallId ?? '').trim().startsWith('xagent:')) return [event];
  const out: ToolUpsertEvent[] = [event];
  for (const entry of transcript) {
    if (entry.kind !== 'tool_call' && entry.kind !== 'tool_result') continue;
    const toolCallId = `${event.toolCallId}:subagent:${entry.toolCallId?.trim() || `seq-${entry.seq}`}`;
    if (entry.kind === 'tool_result') {
      out.push({ type: 'tool.upsert', turnId: event.turnId, toolCallId, status: entry.ok === false ? 'failed' : 'completed' });
      continue;
    }
    const input = parseTranscriptInput(entry.input);
    const structuredLocations = (entry.locations ?? []).filter(
      (p): p is string => typeof p === 'string' && p.trim().length > 0,
    );
    const entryDiff = entry.diff && typeof entry.diff.path === 'string' && entry.diff.path.trim() ? entry.diff : undefined;
    const path =
      transcriptString(input, [
        'path', 'file_path', 'filePath', 'Path', 'TargetFile', 'target_file', 'AbsolutePath', 'file', 'filename',
      ]) ??
      entryDiff?.path ??
      structuredLocations[0];
    const oldText = transcriptString(input, ['old_string', 'oldText', 'old_str', 'Target'], true);
    const newText = transcriptString(input, ['new_string', 'newText', 'Replacement', 'content', 'Content', 'CodeContent'], true);
    const command = transcriptString(input, ['command', 'CommandLine', 'cmd']) ??
      (['execute', 'shell', 'bash', 'command'].includes((entry.toolKind ?? '').toLowerCase()) && entry.input
        ? entry.input
        : undefined);
    const status = entry.ok === false ? 'failed' : entry.ok === true && entry.streaming !== true ? 'completed' : 'in_progress';
    const diff =
      entryDiff ??
      (path && (oldText !== undefined || newText !== undefined)
        ? { path, ...(oldText === undefined ? {} : { oldText }), ...(newText === undefined ? {} : { newText }) }
        : undefined);
    const patch = typeof entry.patch === 'string' && entry.patch.length > 0 ? entry.patch : undefined;
    const locations = structuredLocations.length > 0 ? structuredLocations : path ? [path] : undefined;
    const hasContent = command !== undefined || diff !== undefined || patch !== undefined;
    out.push({
      type: 'tool.upsert',
      turnId: event.turnId,
      toolCallId,
      status,
      ...(entry.text === undefined ? {} : { title: entry.text }),
      ...(entry.toolKind === undefined ? {} : { toolKind: entry.toolKind }),
      ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
      ...(locations ? { locations } : {}),
      ...(!hasContent
        ? {}
        : {
            content: {
              ...(command !== undefined ? { command } : {}),
              ...(diff !== undefined ? { diff } : {}),
              ...(patch !== undefined ? { patch } : {}),
            },
          }),
    });
  }
  return out;
}

/** 一次编辑工具的内容回执（E2「预测-实际」校验的唯一内容证据）。
 *
 *  只由 `content.diff.path` / `patch` 显式路径绑定：`event.locations` 里的其它路径可能只是工具
 *  读取/提及的文件，不能拿来当写盘证据。`full` = Write/Create（newText 即完整
 *  文件内容）；`replace` = Edit（oldText 单点/全量替换）；`replaceAll` = 明确全量替换；
 *  `patch` = unified diff / `*** Begin Patch` hunk 集合。 */
export interface EditReceipt {
  /** 引擎上报的 diff 路径原文（绑定前由调用方规范化后比较）。 */
  path: string;
  /** 产出该回执的工具调用 id（必须与 noteEdit 的 toolCallId 一致）。 */
  toolCallId: string;
  kind: 'full' | 'replace' | 'replaceAll' | 'patch';
  oldText?: string;
  newText: string;
  /** `kind === 'patch'` 时保存单文件 unified diff / `*** Begin Patch` 片段。 */
  patch?: string;
  /** `*** Begin Patch` 等无 `\ No newline at end of file` 语法的格式允许末尾换行弹性匹配。 */
  allowNoTrailingNewline?: boolean;
  /** 仅由明确新建文件的补丁语法置 true（`*** Add File:` 或 unified diff 旧侧 `/dev/null`）；普通整文件 Write 不可置 true。 */
  created?: true;
}

/** 明确是「整文件写入」的工具名（小写比较）。 */
const WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'writefile',
  'create_file',
  'createfile',
  'create',
  'new_file',
  'newfile',
]);

/** 只有 toolKind 与 toolName 都缺失时才允许用标题兜底判 Write/Create。 */
const WRITE_TITLE_RE = /^(?:writing|creating|写入|创建)/i;

/** 已知只读子代理角色（Explore / Research / Plan / Scout / Reviewer）：
 *  禁止将同回合主代理的 E2 编辑误废成 `opaqueWrites`。 */
const READ_ONLY_SUBAGENT_ROLES = new Set([
  'research',
  'researcher',
  'explore',
  'explorer',
  'plan',
  'planner',
  'scout',
  'reviewer',
  'security-reviewer',
  'code-reviewer',
  'code-auditor',
  'read-only',
  'readonly',
]);

/** 判断子代理任务卡是否属于已知只读角色。 */
export function isReadOnlySubagent(event: Pick<ToolUpsertEvent, 'toolKind' | 'content'>): boolean {
  if (event.toolKind?.toLowerCase() !== 'task') return false;
  const raw = event.content?.subagent?.agentType?.trim().toLowerCase();
  if (!raw) return false;
  return READ_ONLY_SUBAGENT_ROLES.has(raw.slice(raw.lastIndexOf(':') + 1));
}

interface ParsedHunk {
  oldStart?: number;
  oldCount?: number;
  anchor?: string;
  oldLines: string[];
  newLines: string[];
  plusNoNewline: boolean;
  atEof: boolean;
}

function linesMatchAt(lines: readonly string[], start: number, expected: readonly string[]): boolean {
  if (start < 0 || start + expected.length > lines.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (lines[start + i] !== expected[i]) return false;
  }
  return true;
}

function parsePatchHunks(patchText: string): ParsedHunk[] | null {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const hunks: ParsedHunk[] = [];
  let cur: ParsedHunk | null = null;
  let lastSide: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith('@@')) {
      const std = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/.exec(line);
      const anchor = std ? std[5]?.trim() : line.slice(2).trim();
      if (cur) hunks.push(cur);
      cur = {
        ...(std ? { oldStart: Number(std[1]), oldCount: Number(std[2] ?? 1) } : {}),
        ...(anchor ? { anchor } : {}),
        oldLines: [],
        newLines: [],
        plusNoNewline: false,
        atEof: false,
      };
      lastSide = null;
      continue;
    }
    if (!cur) {
      if (line.trim() === '') continue;
      return null;
    }
    if (line === '*** End of File') {
      cur.atEof = true;
      continue;
    }
    if (line === '\\ No newline at end of file') {
      if (lastSide === '+') cur.plusNoNewline = true;
      continue;
    }
    if ([' ', '-', '+'].includes(line.slice(0, 1))) {
      const ch = line[0]!;
      const body = line.slice(1);
      if (ch !== '+') cur.oldLines.push(body);
      if (ch !== '-') cur.newLines.push(body);
      lastSide = ch;
    } else if (line === '' && i < lines.length - 1) {
      // 某些生成器会裁掉空上下文行末尾的空格
      cur.oldLines.push('');
      cur.newLines.push('');
      lastSide = ' ';
    } else if (line !== '') {
      return null;
    }
  }
  if (cur) hunks.push(cur);
  return hunks.length > 0 ? hunks : null;
}

/** 将单文件 unified diff / `apply_patch` hunk 集合应用到已知基线内容上；模糊或歧义时返回 null。 */
export function applyPatchReceipt(baseContent: string, patchText: string): string | null {
  const hunks = parsePatchHunks(patchText);
  if (!hunks) return null;
  const normalizedBase = baseContent.replace(/\r\n/g, '\n');
  const baseEndsWithNl = normalizedBase.endsWith('\n');
  const lines = normalizedBase === '' ? [] : normalizedBase.split('\n');
  if (baseEndsWithNl && lines.length > 0) lines.pop();

  let cursor = 0;
  const out: string[] = [];
  let noNewlineAtEof = false;
  let touchedEnd = false;

  for (const hunk of hunks) {
    if (hunk.oldCount !== undefined && hunk.oldLines.length !== hunk.oldCount) return null;
    let matchIdx = -1;
    if (hunk.oldStart && hunk.oldStart - 1 >= cursor && linesMatchAt(lines, hunk.oldStart - 1, hunk.oldLines)) {
      matchIdx = hunk.oldStart - 1;
    }
    if (matchIdx < 0) {
      if (hunk.oldLines.length === 0) {
        if (lines.length !== 0 || cursor !== 0) return null;
        matchIdx = 0;
      } else if (hunk.atEof) {
        const eofIdx = lines.length - hunk.oldLines.length;
        if (eofIdx >= cursor && linesMatchAt(lines, eofIdx, hunk.oldLines)) matchIdx = eofIdx;
      } else {
        let searchFrom = cursor;
        if (hunk.anchor) {
          const first = lines.findIndex((l, idx) => idx >= cursor && l.includes(hunk.anchor!));
          if (first >= cursor && first === lines.findLastIndex((l) => l.includes(hunk.anchor!))) {
            searchFrom = first;
          }
        }
        const matches: number[] = [];
        for (let i = searchFrom; i <= lines.length - hunk.oldLines.length; i += 1) {
          if (linesMatchAt(lines, i, hunk.oldLines)) matches.push(i);
        }
        if (matches.length !== 1) return null;
        matchIdx = matches[0]!;
      }
    }
    if (matchIdx < cursor) return null;
    for (let i = cursor; i < matchIdx; i += 1) out.push(lines[i]!);
    out.push(...hunk.newLines);
    cursor = matchIdx + hunk.oldLines.length;
    if (cursor === lines.length) touchedEnd = true;
    if (hunk.plusNoNewline) noNewlineAtEof = true;
  }

  for (let i = cursor; i < lines.length; i += 1) out.push(lines[i]!);
  if (out.length === 0) return '';
  const hasNl = !noNewlineAtEof && (touchedEnd || baseEndsWithNl);
  return out.join('\n') + (hasNl ? '\n' : '');
}

function parseBeginPatchReceipts(patchText: string, toolCallId: string): EditReceipt[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const startIdx = lines.findIndex((l) => l.trim() === '*** Begin Patch');
  const endIdx = lines.findLastIndex((l) => l.trim() === '*** End Patch');
  if (startIdx < 0 || endIdx <= startIdx) return [];

  const out: EditReceipt[] = [];
  let i = startIdx + 1;
  while (i < endIdx) {
    const sec = /^\*\*\*\s+(Add|Update|Delete)\s+File:\s*(.+)$/.exec(lines[i++]!);
    if (!sec) continue;
    const op = sec[1]!;
    const path = sec[2]!.trim();
    const moved = op === 'Update' && lines[i]!.startsWith('*** Move to:');
    if (moved) i += 1;
    const body: string[] = [];
    while (i < endIdx && !/^\*\*\* (?!End of File$)/.test(lines[i]!)) {
      body.push(lines[i++]!);
    }
    if (!path || moved) continue;
    if (op === 'Delete') {
      out.push({ path, toolCallId, kind: 'full', newText: '', allowNoTrailingNewline: true });
    } else if (op === 'Add' && body.every((l) => l.startsWith('+'))) {
      out.push({
        path,
        toolCallId,
        kind: 'full',
        newText: body.length > 0 ? `${body.map((l) => l.slice(1)).join('\n')}\n` : '',
        allowNoTrailingNewline: true,
        created: true,
      });
    } else if (op === 'Update') {
      const patch = body.join('\n').trim();
      if (patch.includes('@@')) out.push({ path, toolCallId, kind: 'patch', newText: '', patch, allowNoTrailingNewline: true });
    }
  }
  return out;
}

function parseUnifiedDiffReceipts(patchText: string, toolCallId: string, fallbackPath?: string): EditReceipt[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  if (!/^(?:---|\+\+\+) /m.test(patchText)) {
    return fallbackPath && /^@@/m.test(patchText)
      ? [{ path: fallbackPath, toolCallId, kind: 'patch', newText: '', patch: patchText }]
      : [];
  }

  const out: EditReceipt[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i]!.startsWith('--- ')) {
      i += 1;
      continue;
    }
    const oldRaw = lines[i]!.slice(4).split('\t')[0]!.trim();
    const plusLine = lines[i + 1];
    if (!plusLine?.startsWith('+++ ')) {
      i += 1;
      continue;
    }
    const newRaw = plusLine.slice(4).split('\t')[0]!.trim();
    i += 2;
    const body: string[] = [];
    while (i < lines.length && !/^(?:diff --git |--- )/.test(lines[i]!)) {
      body.push(lines[i++]!);
    }
    const isNewFile = oldRaw === '/dev/null';
    const path = /^(?:\/dev\/null|a\/)/.test(oldRaw) && newRaw.startsWith('b/') ? newRaw.slice(2) : newRaw;
    const patch = body.join('\n').trim();
    if (newRaw !== '/dev/null' && path && patch.includes('@@')) {
      out.push({ path, toolCallId, kind: 'patch', newText: '', patch, ...(isNewFile ? { created: true } : {}) });
    }
  }
  return out;
}

function extractPatchTextFromEvent(
  event: ToolUpsertEvent,
  name: string,
): { text: string; isBeginPatch: boolean; fallbackPath?: string } | undefined {
  let text = typeof event.content?.patch === 'string' ? event.content.patch : '';
  if (!text.trim() && (name === 'apply_patch' || name === 'patch')) {
    const raw = event.content?.text?.trim() ?? '';
    if (raw.startsWith('*** Begin Patch')) {
      text = event.content!.text!;
    } else if (raw.startsWith('{')) {
      try {
        const input = (JSON.parse(raw) as { input?: unknown }).input;
        if (typeof input === 'string') text = input;
      } catch {
        /* ignore non-JSON or truncated JSON */
      }
    }
  }
  if (!text.trim()) return undefined;
  const fallbackPath =
    event.content?.diff?.path ??
    (event.locations?.length === 1 ? event.locations[0] : undefined);
  return { text, isBeginPatch: text.includes('*** Begin Patch'), fallbackPath };
}

function editDiffReceiptFor(event: ToolUpsertEvent, toolCallId: string, name: string, kind: string): EditReceipt | undefined {
  const diff = event.content?.diff;
  if (typeof diff?.path !== 'string' || !diff.path || typeof diff.newText !== 'string') return undefined;
  // MultiEdit 的 diff 是多段编辑的聚合（或仅最终片段），无法按事件顺序重放。
  if (name === 'multiedit' || name === 'multi_edit') return undefined;
  // 已识别 Edit：只有 old+new 才能构成 replace；缺 old 时不得靠 kind/title 升级成 Write。
  const full =
    WRITE_TOOL_NAMES.has(name) ||
    (name !== 'edit' && kind === 'write') ||
    (!name && !kind && WRITE_TITLE_RE.test(event.title ?? ''));
  if (full) return { path: diff.path, toolCallId, kind: 'full', newText: diff.newText };
  if (typeof diff.oldText !== 'string' || !diff.oldText) return undefined;
  return { path: diff.path, toolCallId, kind: 'replace', oldText: diff.oldText, newText: diff.newText };
}

/**
 * 从 tool.upsert 构造全部可重放的内容回执（支持多文件 `apply_patch` 与 `content.patch`）。
 */
export function editReceiptsFor(event: ToolUpsertEvent): EditReceipt[] {
  const toolCallId = (event.toolCallId ?? '').trim();
  if (!toolCallId) return [];
  const name = (event.toolName ?? '').trim().toLowerCase();
  const kind = (event.toolKind ?? '').trim().toLowerCase();
  const fromDiff = editDiffReceiptFor(event, toolCallId, name, kind);
  if (fromDiff) return [fromDiff];
  const patchSrc = extractPatchTextFromEvent(event, name);
  if (!patchSrc) return [];
  return patchSrc.isBeginPatch
    ? parseBeginPatchReceipts(patchSrc.text, toolCallId)
    : parseUnifiedDiffReceipts(patchSrc.text, toolCallId, patchSrc.fallbackPath);
}

/**
 * 从 tool.upsert 构造内容回执（undefined = 该工具没有可重放的内容证据）。
 *
 * 判定顺序（宁可 no-receipt，不可把 Edit 当 Write）：
 *  1. toolName 命中 Write/Create 家族 → full；
 *  2. toolName 是已识别的 Edit/MultiEdit → 永不被 toolKind/title 改判
 *     （MultiEdit 仅带 content.diff 时无法链式重放 → no-receipt）；
 *  3. toolKind === 'write' → full；
 *  4. toolKind 与 toolName 都缺失时，title 以 writing/creating/写入/创建 开头 → full；
 *  5. oldText（非空）+ newText 同时存在 → replace；
 *  6. 否则若携带完整 `content.patch` 或 `apply_patch` `*** Begin Patch` → patch/full。
 */
export function editReceiptFor(event: ToolUpsertEvent): EditReceipt | undefined {
  return editReceiptsFor(event)[0];
}

/** 统一定义的「会写文件/可能间接写文件」的 toolKind。 */
const MUTATING_KINDS = new Set(['edit', 'write', 'delete', 'move', 'execute', 'shell', 'bash', 'command', 'task']);

/** 与 SessionManager 的 editish 判定同口径：适配器可能不给 toolKind，只给标题。 */
const EDITISH_TITLE_RE = /^(?:writing|editing|creating|deleting|moving|修改|创建|删除|写入)/i;

/** shell/脚本类工具名（bash、shell、python、node、terminal 等）。 */
const SHELLISH_NAME_RE =
  /(?:^|[_\s\-/:.])(?:bash|shell|sh|cmd|command|terminal|powershell|pwsh|exec|execute|python|node)(?:$|[_\s\-/:.])/i;

/** 直接写文件的工具名（write_file、edit_file、apply_patch 等）。 */
const FILE_MUTATOR_NAME_RE =
  /(?:^|[_\s\-/:.])(?:edit_file|write_file|write|create_file|delete_file|move_file|remove_file|apply_patch|patch)(?:$|[_\s\-/:.])/i;

/**
 * 判断一个工具调用是否「有能力」改动工作区文件。
 *
 * 用途：ChangeTracker 在回合结束时会把「没有 fileChange 事件、也未被其他
 * 会话认领」的树间 diff 归因给本会话（用于捕获 shell 写文件）。但纯读回合
 * （浏览器导航、搜索、任务清单等）磁盘上若有并发改动，也会被误挂到本对话。
 * 只有本回合出现过这里判定为 true 的工具时，才允许这种无事件兜底归因。
 *
 * 注意：宁可在这里对「可能写」的工具放行（假阳性只影响归因），也不能漏掉
 * shell / 子代理等没有文件路径直报的工具（漏判会丢真实变更）。
 */
export function mayMutateWorkspaceFiles(event: Pick<ToolUpsertEvent, 'toolKind' | 'toolName' | 'title'>): boolean {
  const kind = (event.toolKind ?? '').toLowerCase();
  if (MUTATING_KINDS.has(kind)) return true;
  const name = (event.toolName ?? '').toLowerCase();
  if (SHELLISH_NAME_RE.test(name) || FILE_MUTATOR_NAME_RE.test(name)) return true;
  return EDITISH_TITLE_RE.test(event.title ?? '');
}

/**
 * 是否允许为一次工具调用打开「无事件归因」窗口（SessionManager → noteFileCapable）。
 *
 * 与 mayMutateWorkspaceFiles 的分工：后者回答「这个工具有没有写文件能力」，
 * 前者回答「**要不要按工具执行窗口去兜底归因**」。编辑类工具自带路径直报
 * （noteEdit = E2 铁证）；子代理父卡不开窗口，过程流里的实际工具事件单独投影归因；
 * 只有 shell/execute（以及未知 toolKind，可能经工具名/标题识别为 shell）才需
 * 要按时间窗兜底。避免编辑/子代理工具把窗口内别人的并发写入误挂到本会话。
 */
export function mayOpenAttributionWindow(
  event: Pick<ToolUpsertEvent, 'toolKind' | 'toolName' | 'title'>,
): boolean {
  const kind = (event.toolKind ?? '').toLowerCase();
  if (kind === 'task' || kind === 'edit' || kind === 'write' || kind === 'delete' || kind === 'move') return false;
  return mayMutateWorkspaceFiles(event);
}

/**
 * 一次工具调用应传给 ChangeTracker.noteFileCapable 的窗口类型（null = 不开窗口）。
 *
 * 单一真源：`mayOpenAttributionWindow` 与「kind 映射」必须同源判定。旧实现
 * 在调用侧把「未知 toolKind、靠 toolName/标题识别出的写类 MCP」映射成
 * `other`，而 `other` 分支只记 toolStatus、不开窗口 —— 于是这些工具（如
 * `mcp__shell__bash`、`apply_patch`）的写入既进不了清单也进不了审计轨
 * （归因丢失回归）。窗口语义本质上只有一种：无路径证据、按时间窗兜底，
 * 与 shell 完全一致，因此这里一律归到 `shell`。
 */
export function attributionWindowKind(
  event: Pick<ToolUpsertEvent, 'toolKind' | 'toolName' | 'title'>,
): 'shell' | null {
  return mayOpenAttributionWindow(event) ? 'shell' : null;
}

export interface ToolAttributionSink {
  noteFileCapable(sessionId: string, toolCallId: string | undefined, status: ToolUpsertEvent['status'], kind: 'shell'): void;
  noteShellPaths(sessionId: string, paths: readonly string[], root: string, opts?: { toolCallId?: string }): void;
  noteOpaqueWrite(sessionId: string, toolCallId?: string): void;
  noteEdit(
    sessionId: string,
    rawPath: string,
    root: string,
    opts?: { toolCallId?: string; status?: ToolUpsertEvent['status']; receipt?: EditReceipt },
  ): void;
  noteToolTerminal(sessionId: string, toolCallId: string | undefined, status: NonNullable<ToolUpsertEvent['status']>): void;
  noteTaskAuditStart?(sessionId: string, toolCallId: string | undefined): void;
  noteTaskAuditEnd?(sessionId: string, toolCallId: string | undefined): void;
}

function hasSubagentToolTranscript(event: ToolUpsertEvent): boolean {
  const progress = event.content?.progress;
  if (progress?.transcript?.some((entry) => entry.kind === 'tool_call' || entry.kind === 'tool_result')) return true;
  return (progress?.transcriptCount ?? 0) > 0;
}

function mutationPathsForEvent(event: ToolUpsertEvent): string[] | null {
  const editish = ['edit', 'write', 'delete', 'move'].includes((event.toolKind ?? '').toLowerCase()) ||
    /^(writing|editing|creating|deleting|moving|\u4fee\u6539|\u521b\u5efa|\u5220\u9664|\u5199\u5165)/i.test(event.title ?? '');
  if (!editish) return null;
  const paths = new Set<string>(event.locations ?? []);
  if (event.content?.diff?.path) paths.add(event.content.diff.path);
  for (const r of editReceiptsFor(event)) paths.add(r.path);
  return [...paths];
}

function receiptForPath(receipts: readonly EditReceipt[], targetPath: string, root: string): EditReceipt | undefined {
  if (receipts.length === 0) return undefined;
  const ops = pathOpsForPaths(root, targetPath);
  const targetKey = pathKeyOf(ops.resolve(root, targetPath));
  return receipts.find((r) => pathKeyOf(pathOpsForPaths(root, r.path).resolve(root, r.path)) === targetKey);
}

/** 主代理与过程流子代理共用同一条归因入口，SessionManager 只委托、不持有判定分支。 */
export function trackToolUpsertAttribution(
  sink: ToolAttributionSink,
  sessionId: string,
  root: string,
  parentEvent: ToolUpsertEvent,
): void {
  if ((parentEvent.toolCallId ?? '').trim().startsWith('xagent:')) return;
  for (const event of withSubagentAttribution(parentEvent)) {
    const rawKind = event.toolKind ?? '';
    const eventKind = rawKind.toLowerCase();
    const kind: 'shell' | 'edit' | 'task' | 'other' = ['execute', 'shell', 'bash', 'command'].includes(eventKind)
      ? 'shell'
      : ['edit', 'write', 'delete', 'move'].includes(eventKind)
        ? 'edit'
        : eventKind === 'task'
          ? 'task'
          : 'other';
    const windowKind = attributionWindowKind(event);
    if (windowKind === 'shell') {
      const command = event.content?.command;
      if (command) {
        if (commandMayWrite(command)) {
          sink.noteFileCapable(sessionId, event.toolCallId, event.status, windowKind);
          sink.noteShellPaths(sessionId, shellNamedPaths(command), root, { toolCallId: event.toolCallId });
        }
      } else {
        sink.noteFileCapable(sessionId, event.toolCallId, event.status, windowKind);
      }
    }
    const editPaths = mutationPathsForEvent(event);
    const terminalBad = event.status === 'failed' || event.status === 'canceled';
    if (!terminalBad && ((kind === 'task' && !isReadOnlySubagent(event)) || editPaths?.length === 0)) {
      sink.noteOpaqueWrite(sessionId, event.toolCallId);
    }
    if (kind === 'task' && !isReadOnlySubagent(event) && !hasSubagentToolTranscript(event)) {
      const terminal = event.status === 'completed' || terminalBad;
      if (terminal) sink.noteTaskAuditEnd?.(sessionId, event.toolCallId);
      else if (event.status !== 'pending') sink.noteTaskAuditStart?.(sessionId, event.toolCallId);
    }
    if (editPaths) {
      const receipts = editReceiptsFor(event);
      for (const p of editPaths) {
        if (isVirtualPath(p)) continue;
        const receipt = receiptForPath(receipts, p, root);
        sink.noteEdit(sessionId, p, root, {
          toolCallId: event.toolCallId,
          status: event.status,
          ...(receipt ? { receipt } : {}),
        });
      }
    }
    if (event.status === 'completed' || event.status === 'failed' || event.status === 'canceled') {
      sink.noteToolTerminal(sessionId, event.toolCallId, event.status);
    }
  }
}

/** 历史恢复只认已成功的路径级编辑；调用与结果先按 id 合并，失败/在途一律不补账。 */
export function successfulSubagentEdits(parentEvent: ToolUpsertEvent): ToolUpsertEvent[] {
  const merged = new Map<string, ToolUpsertEvent>();
  for (const event of withSubagentAttribution(parentEvent).slice(1)) {
    const prev = merged.get(event.toolCallId);
    const terminal = event.status === 'completed' || event.status === 'failed' || event.status === 'canceled';
    if (!prev || terminal) merged.set(event.toolCallId, { ...prev, ...event });
  }
  return [...merged.values()].filter((event) => event.status === 'completed' && (mutationPathsForEvent(event)?.length ?? 0) > 0);
}

function shellEvidenceMatches(
  root: string,
  rawPath: string,
  candidates?: readonly string[],
): Array<{ rel: string; abs: string }> {
  const ops = pathOpsForPaths(root, rawPath);
  const abs = ops.resolve(root, rawPath);
  const scope = FLAVOR_SEP_NORMALIZER[ops.sep]!(relativePathOr(root, abs));
  const named = new Set([scope]);
  return (candidates ?? [scope])
    .filter((rel) => shellPathMatches(named, rel, root))
    .map((rel) => ({ rel: FLAVOR_SEP_NORMALIZER[ops.sep]!(rel), abs: ops.join(root, rel) }));
}

function indexKeysByPathKey(keys: Iterable<string> | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!keys) return out;
  for (const k of keys) out.set(pathKeyOf(k), k);
  return out;
}

export interface ApplyEvidenceOptions {
  shouldSkip?: (rel: string, abs: string) => boolean | string | undefined;
}

export interface ApplyEvidenceResult {
  matched: string[];
  added: string[];
  skipped: Array<{ rel: string; abs: string; reason: string }>;
  alreadyPresent: string[];
  dirty: boolean;
}

export function applyEvidence(
  state: {
    touched: { has(path: string): boolean; set(path: string, ts: number): void; keys?(): Iterable<string> };
    evidence: { get(path: string): string | undefined; set(path: string, tier: 'E3'): void };
    accepted?: { has(path: string): boolean; keys?(): Iterable<string> };
  },
  root: string,
  rawPath: string,
  candidates?: readonly string[],
  opts?: ApplyEvidenceOptions,
): ApplyEvidenceResult {
  if (!rawPath || isVirtualPath(rawPath)) {
    return { matched: [], added: [], skipped: [], alreadyPresent: [], dirty: false };
  }
  const entries = shellEvidenceMatches(root, rawPath, candidates);
  const touchedKeys = entries.length > 0 ? indexKeysByPathKey(state.touched.keys?.()) : new Map<string, string>();
  const acceptedKeys = entries.length > 0 ? indexKeysByPathKey(state.accepted?.keys?.()) : new Map<string, string>();
  const matched: string[] = [];
  const added: string[] = [];
  const skipped: Array<{ rel: string; abs: string; reason: string }> = [];
  const alreadyPresent: string[] = [];
  let dirty = false;
  for (const { rel, abs } of entries) {
    const absKey = pathKeyOf(abs);
    const targetAbs = state.touched.has(abs) ? abs : (touchedKeys.get(absKey) ?? abs);
    const inTouched = state.touched.has(targetAbs);
    const prevEvidence = state.evidence.get(targetAbs);
    if (inTouched && (prevEvidence === 'E1' || prevEvidence === 'E2' || prevEvidence === 'E3')) {
      alreadyPresent.push(targetAbs);
      matched.push(targetAbs);
      continue;
    }
    if (!inTouched && (state.accepted?.has(targetAbs) || acceptedKeys.has(absKey))) {
      alreadyPresent.push(targetAbs);
      continue;
    }
    const skip = opts?.shouldSkip?.(rel, targetAbs);
    if (skip) {
      skipped.push({ rel, abs: targetAbs, reason: typeof skip === 'string' ? skip : 'skipped' });
      continue;
    }
    if (!inTouched) {
      state.touched.set(targetAbs, Date.now());
      touchedKeys.set(absKey, targetAbs);
    }
    state.evidence.set(targetAbs, 'E3');
    added.push(targetAbs);
    matched.push(targetAbs);
    dirty = true;
  }
  return { matched, added, skipped, alreadyPresent, dirty };
}

export function statForAttribution(root: string, rel: string): Stats | null {
  try {
    return statSync(join(root, rel));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    let dir = dirname(join(root, rel));
    for (;;) {
      try {
        return statSync(dir);
      } catch (ancestorErr) {
        if ((ancestorErr as NodeJS.ErrnoException).code !== 'ENOENT' || dir === root) return null;
        const parent = dirname(dir);
        if (parent === dir) return null;
        dir = parent;
      }
    }
  }
}

export async function pathsFor(
  baseline: string | null,
  root: string,
  diff: (root: string, hash: string) => Promise<ReadonlyMap<string, unknown>>,
): Promise<string[]> {
  return baseline ? [...(await diff(root, baseline)).keys()] : [];
}

export async function mergeChanges(args: {
  own: SessionChangeEntry[];
  audited?: SessionChangeEntry[];
  linked?: Iterable<readonly [string, string]>;
  getLinked?: (sessionId: string) => ReadonlyMap<string, string> | undefined;
  hostSessionId: string;
  list(sessionId: string, root: string): Promise<SessionChangeEntry[]>;
}): Promise<SessionChangeEntry[]> {
  const merged = new Map(args.own.map((entry) => [pathKeyOf(entry.path), entry] as const));
  for (const entry of args.audited ?? []) {
    const key = pathKeyOf(entry.path);
    if (!merged.has(key)) merged.set(key, entry);
  }
  const descendants = args.getLinked
    ? collectLinkedDescendants(args.hostSessionId, args.getLinked)
    : [...(args.linked ?? [])];
  for (const [sourceId, sourceRoot] of descendants) {
    if (sourceId === args.hostSessionId || !sourceRoot) continue;
    for (const entry of await args.list(sourceId, sourceRoot)) {
      const key = pathKeyOf(entry.path);
      const prev = merged.get(key);
      if (!prev || (prev.status === 'accepted' && entry.status !== 'accepted')) merged.set(key, entry);
    }
  }
  return [...merged.values()];
}
