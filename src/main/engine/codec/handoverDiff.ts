/**
 * handoverDiff — 交接层专用的紧凑 unified diff 派生工具（单一真源）。
 *
 * 背景：
 *   Antigravity ACP 等源引擎在 `tool_call.content.diff` 中保存整文件级 `oldText/newText`
 *   前后快照（且常无 `content.patch`）；其余多家源引擎（Claude / Kimi / OMP / Pi / DSH）
 *   则常见 `diff + text`、无 `patch`。原样写入 Pi `edit` 参数会让单行改动膨胀几十至
 *   上百倍，而其余 7 个目标引擎与文本种子此前根本不读 `content.diff` 会静默丢掉改动内容。
 *
 * 分层铁律：
 *   - 仅在交接编码与估算层按需派生紧凑 unified diff，**严禁**回写 IR `content.patch`
 *     或裁剪源头 `content.diff`（UI EditCard、ChangeTracker E2 回执重放与远端投影
 *     仍依赖完整原始前后快照）。
 *   - 派生结果带显式来源标记，避免冒充引擎原始 toolResult。
 */

import { structuredPatch, type StructuredPatch } from 'diff';

import type { UnifiedMessage } from '@shared/types';
import { cutText } from '@shared/text';

import { L } from '../../i18n';

export const HANDOVER_DIFF_CONTEXT = 3;
/** Myers diff 编辑距离熔断上限（单位：行；收紧至 1,000 以防大文件整篇重写同步阻塞事件循环）。 */
const HANDOVER_DIFF_MAX_EDIT_LENGTH = 1_000;
/** 单次 diff 计算墙钟熔断上限（毫秒），双重防止极端输入冻结主进程。 */
const HANDOVER_DIFF_TIMEOUT_MS = 60;
/** 格式化后的 unified diff 最大字符上限（防止单行 300KB minified 文件绕过行数熔断）。 */
const HANDOVER_DIFF_MAX_OUTPUT_CHARS = 16_000;
/** 熔断回退时的最大摘录字符数（前/后各取一份，严禁退化回整文件快照）。 */
const HANDOVER_DIFF_FALLBACK_SIDE_CHARS = 3_000;

type ToolCallDiffSource = Pick<Extract<UnifiedMessage, { kind: 'tool_call' }>, 'title' | 'locations' | 'content'>;

const LINE_TOKEN_RE = /[^\n]*\n|[^\n]+/g;

function splitLinesKeepEol(text: string): string[] {
  if (!text) return [];
  return text.match(LINE_TOKEN_RE) ?? [];
}

function diffMarker(): string {
  return L(
    '（由结构化前后快照合成的 unified diff）',
    '(unified diff synthesized from structured before/after snapshots)',
  );
}

function formatHunks(
  oldHeader: string,
  newHeader: string,
  patch: StructuredPatch,
  lineOffset: number,
): string | undefined {
  if (patch.hunks.length === 0) return undefined;
  const out: string[] = [diffMarker(), `--- ${oldHeader}`, `+++ ${newHeader}`];
  for (const hunk of patch.hunks) {
    // 对齐 diff 包 formatPatch 语义：增删零行一侧的起始行号须减 1（如 @@ -0,0 +1,1 @@ / @@ -1,1 +0,0 @@）。
    const oldStart =
      hunk.oldLines === 0 ? Math.max(0, hunk.oldStart + lineOffset - 1) : hunk.oldStart + lineOffset;
    const newStart =
      hunk.newLines === 0 ? Math.max(0, hunk.newStart + lineOffset - 1) : hunk.newStart + lineOffset;
    out.push(`@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) out.push(line);
  }
  return out.join('\n');
}

function clipDiffSideLines(text: string): string[] {
  if (!text) return [];
  const clipped = cutText(text, HANDOVER_DIFF_FALLBACK_SIDE_CHARS);
  return splitLinesKeepEol(clipped).map((line) => line.replace(/\r?\n$/, ''));
}

function formatOversizedFallback(
  oldHeader: string,
  newHeader: string,
  oldText: string,
  newText: string,
  lineOffset: number,
): string {
  const oldClip = cutText(oldText, HANDOVER_DIFF_FALLBACK_SIDE_CHARS);
  const newClip = cutText(newText, HANDOVER_DIFF_FALLBACK_SIDE_CHARS);
  const oldOmitted = Math.max(0, oldText.length - oldClip.length);
  const newOmitted = Math.max(0, newText.length - newClip.length);
  const oldLines = clipDiffSideLines(oldText);
  const newLines = clipDiffSideLines(newText);
  const oldStart = oldLines.length === 0 ? Math.max(0, lineOffset) : lineOffset + 1;
  const newStart = newLines.length === 0 ? Math.max(0, lineOffset) : lineOffset + 1;
  const lines: string[] = [
    diffMarker(),
    L(
      `（差异过大，已按摘录收敛；省略旧 ${oldOmitted} / 新 ${newOmitted} 字符）`,
      `(diff too large; bounded excerpt shown — omitted ${oldOmitted} old / ${newOmitted} new chars)`,
    ),
    `--- ${oldHeader}`,
    `+++ ${newHeader}`,
    `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`,
  ];
  for (const line of oldLines) lines.push(`-${line}`);
  for (const line of newLines) lines.push(`+${line}`);
  return lines.join('\n');
}

/**
 * 由 `tool_call.content.diff` 合成紧凑标准 unified diff；仅在存在真实差异且
 * **无原始 `content.patch`** 时返回结果（原始 patch 永远优先，调用方可通过 `toolResultParts` 复用）。
 */
export function synthesizeHandoverDiff(m: ToolCallDiffSource): string | undefined {
  if (m.content?.patch?.trim()) return undefined;
  const diff = m.content?.diff;
  if (!diff) return undefined;
  const hasOld = typeof diff.oldText === 'string';
  const hasNew = typeof diff.newText === 'string';
  if (!hasOld && !hasNew) return undefined;
  const oldText = hasOld ? diff.oldText! : '';
  const newText = hasNew ? diff.newText! : '';
  if (oldText === newText) return undefined;

  const target = diff.path?.trim() || m.locations?.[0]?.trim() || m.title?.trim() || 'file';
  const oldHeader = hasOld ? `a/${target}` : '/dev/null';
  const newHeader = hasNew ? `b/${target}` : '/dev/null';

  // 先按行裁剪公共前后缀（两侧各保留 context 行），将大文件单点修改的 diff 计算量压至毫秒级。
  const oldLines = splitLinesKeepEol(oldText);
  const newLines = splitLinesKeepEol(newText);
  const minLen = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;
  if (prefix === oldLines.length && prefix === newLines.length) return undefined;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const sliceStart = Math.max(0, prefix - HANDOVER_DIFF_CONTEXT);
  const suffixKeep = Math.max(0, suffix - HANDOVER_DIFF_CONTEXT);
  const trimmedOld = oldLines.slice(sliceStart, oldLines.length - suffixKeep).join('');
  const trimmedNew = newLines.slice(sliceStart, newLines.length - suffixKeep).join('');

  // 若单侧差异行本就超过熔断阈值或含超大单行载荷，直接走有界摘录避免无意义的 Myers 搜索。
  const oldChangedLines = Math.max(0, oldLines.length - prefix - suffix);
  const newChangedLines = Math.max(0, newLines.length - prefix - suffix);
  if (
    oldChangedLines + newChangedLines > HANDOVER_DIFF_MAX_EDIT_LENGTH ||
    trimmedOld.length > HANDOVER_DIFF_MAX_OUTPUT_CHARS * 4 ||
    trimmedNew.length > HANDOVER_DIFF_MAX_OUTPUT_CHARS * 4
  ) {
    return formatOversizedFallback(oldHeader, newHeader, trimmedOld, trimmedNew, sliceStart);
  }

  const patch = structuredPatch(oldHeader, newHeader, trimmedOld, trimmedNew, undefined, undefined, {
    context: HANDOVER_DIFF_CONTEXT,
    maxEditLength: HANDOVER_DIFF_MAX_EDIT_LENGTH,
    timeout: HANDOVER_DIFF_TIMEOUT_MS,
  });
  if (!patch) {
    return formatOversizedFallback(oldHeader, newHeader, trimmedOld, trimmedNew, sliceStart);
  }
  const formatted = formatHunks(oldHeader, newHeader, patch, sliceStart);
  if (formatted && formatted.length > HANDOVER_DIFF_MAX_OUTPUT_CHARS) {
    return formatOversizedFallback(oldHeader, newHeader, trimmedOld, trimmedNew, sliceStart);
  }
  return formatted;
}

/** 统计一批消息中会在交接层被合成紧凑 unified diff 的有效工具卡条数（原生交接披露用）。 */
export function countSynthesizedHandoverDiffs(messages: ReadonlyArray<UnifiedMessage>): number {
  let count = 0;
  for (const m of messages) {
    if (m.kind !== 'tool_call' || m.toolKind === 'think' || m.toolKind === 'compact') continue;
    if (synthesizeHandoverDiff(m)) count++;
  }
  return count;
}
