/**
 * ompCodec — 跨引擎交接「原生格式 codec」v3（oh-my-pi / omp 目标，第三个原生迁移引擎）。
 *
 * 与 `piCodec` 共用 `./piJsonlShared` 编码与落盘核心；本文件承载 omp 专有事实：
 *   1. 存储 = `<agentdir>/sessions/<slug>/<stamp>_<uuidv7>.jsonl`，slug 按 home / tmp / 绝对三分支编码；
 *   2. 图片 = `<agentdir>/blobs/<sha256>` 内容寻址实体 + `{type:'image', data:'blob:sha256:<hex>', mimeType}`，
 *      张数按未知 provider 最小预算截到 5（`OMP_MAX_IMAGES`）；
 *   3. 工具映射对齐 omp 内置工具表（含 `task` 单发子代理调用）；
 *   4. 注记行使用 `role:'user' + attribution:'agent' + synthetic:true`，保留 `completedAt/duration/ttft` 占位；
 *   5. 仅在 `ompSessionStorage().verified` 为真时开放 `available()`，避免写进引擎读不到的布局。
 */

import { mkdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { UnifiedMessage } from '@shared/types';

import { writeFileAtomicSync } from '../../util/atomicFile';
import { isAbsolutePath, relativePath } from '../../util/pathFlavor';
import { ompSessionStorage } from '../ompShared/ompHome';
import { publishContentAddressedFile, type NativeImagePayload } from './imagePayload';
import { DEFAULT_MAX_IMAGE_BYTES } from './inlineImages';
import {
  assertValidUuidSessionId,
  encodePiFamilyTranscript,
  piJsonlFileStamp,
  piJsonlLineId,
  piJsonlSessionFileName,
  uuidv7At,
  uuidv7Timestamp,
} from './piJsonlShared';
import { subagentGoalText, type SubagentCardMsg } from './subagentCard';
import type { NativeCodec, NativeCodecContext, NativeCodecStats } from './types';

export const OMP_MAX_IMAGES = 5;
export const OMP_MAX_IMAGE_BYTES = DEFAULT_MAX_IMAGE_BYTES;
export const OMP_TOOL_NAMES = ['read', 'write', 'edit', 'bash', 'grep', 'glob', 'web_search'] as const;

export { uuidv7At, uuidv7Timestamp };
export const ompLineId = piJsonlLineId;
export const ompFileStamp = piJsonlFileStamp;
export const ompSessionFileName = piJsonlSessionFileName;

// ─────────────────────────── slug（三分支，单一实现） ───────────────────────────

export function ompSessionSlug(cwd: string, homeDir: string, tempDir: string): string {
  const [cwdPath, homePath, tempPath] = realpathAll(cwd, homeDir, tempDir) ?? [cwd, homeDir, tempDir];
  const encode = (s: string): string => s.replace(/[/\\:]/g, '-');
  const rel = (root: string): string | undefined => {
    const r = safeRelative(root, cwdPath);
    return r === undefined || r.startsWith('..') || isAbsolutePath(r) ? undefined : r;
  };
  const homeRel = rel(homePath);
  if (homeRel !== undefined) return encodeRelative('-', homeRel);
  const tempRel = rel(tempPath);
  if (tempRel !== undefined) return encodeRelative('-tmp', tempRel);
  return `--${encode(cwdPath.replace(/^[/\\]/, ''))}--`;
}

function realpathAll(a: string, b: string, c: string): [string, string, string] | undefined {
  try {
    return [realpathSync(a), realpathSync(b), realpathSync(c)];
  } catch {
    return undefined;
  }
}

function encodeRelative(prefix: string, relative: string): string {
  const encoded = relative.replace(/[/\\:]/g, '-');
  return encoded ? (prefix.endsWith('-') ? `${prefix}${encoded}` : `${prefix}-${encoded}`) : prefix;
}

function safeRelative(root: string, target: string): string | undefined {
  return relativePath(root, target);
}

// ─────────────────────────── 工具名 / 入参映射 ───────────────────────────

export function ompToolCall(
  m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
  cwd: string,
): { name: string; args: Record<string, unknown> } | undefined {
  const firstPath = m.locations?.[0] ?? m.title;
  switch (m.toolKind) {
    case 'read':
      return { name: 'read', args: { path: firstPath } };
    case 'edit':
      return { name: 'edit', args: { input: m.content?.patch?.trim() || m.content?.text?.trim() || firstPath } };
    case 'search': {
      const args: Record<string, unknown> = { pattern: m.title };
      if (m.locations?.length) args.path = m.locations[0];
      return { name: 'grep', args };
    }
    case 'execute':
      return { name: 'bash', args: { command: m.content?.command ?? m.title, cwd } };
    case 'fetch':
      return { name: 'bash', args: { command: `curl -sL "${m.locations?.[0] ?? m.title}"`, cwd } };
    case 'think':
    case 'compact':
      return undefined;
    default:
      return { name: 'bash', args: { command: m.title, cwd } };
  }
}

export function ompSubagentTaskCall(m: SubagentCardMsg): { name: string; args: Record<string, unknown> } {
  const firstLine = (m.title ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  const agentType = m.content?.subagent?.agentType?.trim();
  const slotName = (firstLine || agentType || '').slice(0, 60);
  return {
    name: 'task',
    args: {
      ...(slotName ? { name: slotName } : {}),
      ...(agentType ? { agent: agentType } : {}),
      task: subagentGoalText(m),
    },
  };
}

// ─────────────────────────────── 编码 & 落盘 ───────────────────────────────

export interface OmpCodecContext extends NativeCodecContext {
  /** agent 目录覆盖；缺省 = `ompSessionStorage().agentDir`（`PI_CODING_AGENT_DIR` 或 `~/.omp/agent`）。 */
  agentDir?: string;
}

export function encodeOmpTranscript(
  messages: UnifiedMessage[],
  ctx: OmpCodecContext,
): { artifact: string; stats: NativeCodecStats } {
  const agentDir = ctx.agentDir ?? ompSessionStorage().agentDir;
  const blobsDir = join(agentDir, 'blobs');

  return encodePiFamilyTranscript(messages, ctx, {
    maxImages: OMP_MAX_IMAGES,
    maxImageBytes: OMP_MAX_IMAGE_BYTES,
    encodeImage: (img: NativeImagePayload) => {
      publishContentAddressedFile(join(blobsDir, img.sha256), img.bytes, img.sha256);
      return { type: 'image', data: `blob:sha256:${img.sha256}`, mimeType: img.mediaType };
    },
    buildUserMessage: (content, ms) => ({ role: 'user', content, attribution: 'user', timestamp: ms }),
    assistantTimingExtras: (ms) => ({ completedAt: ms + 1, duration: 1, ttft: 1 }),
    emitNote: (_emitEntry, emitMessage, text) => {
      emitMessage((ms) => ({
        role: 'user',
        content: [{ type: 'text', text }],
        attribution: 'agent',
        synthetic: true,
        timestamp: ms,
      }));
    },
    mapToolCall: (m, cwd, isSubagent) => (isSubagent ? ompSubagentTaskCall(m) : ompToolCall(m, cwd)),
    buildExtraStats: (codecCtx, subagentTally) => ({
      layout: codecCtx.agentDir ? 'agentDirOverride' : ompSessionStorage().layout,
      titleLine: 'omitted',
      imageBudget: OMP_MAX_IMAGES,
      ...(subagentTally.cards
        ? {
            subagentCards: subagentTally.cards,
            subagentPromptMissing: subagentTally.promptMissing,
            subagentPromptTruncated: subagentTally.promptTruncated,
          }
        : {}),
    }),
  });
}

/** Pi / omp 同源 v3 JSONL 原子落盘（契约 298：按次唯一 tmp + 退避 rename）。 */
export function writePiFamilyTranscriptFile(dir: string, fileName: string, artifact: string): string {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, fileName);
  writeFileAtomicSync(target, artifact);
  return target;
}

export function materializeOmpTranscript(artifact: string, ctx: OmpCodecContext): string {
  if (!artifact) throw new Error('empty omp transcript artifact (no encodable history)');
  assertValidUuidSessionId(ctx.sessionId, 'omp');
  const ms = ctx.now ?? Date.now();
  const sessionsRoot = join(ctx.agentDir ?? ompSessionStorage().agentDir, 'sessions');
  const dir = join(sessionsRoot, ompSessionSlug(ctx.cwd, homedir(), tmpdir()));
  return writePiFamilyTranscriptFile(dir, ompSessionFileName(ctx.sessionId, ms), artifact);
}

export const ompNativeCodec: NativeCodec = {
  engine: 'omp',
  tokenAccounting: {
    duplicateEditBody: true,
  },
  capability: {
    images: true,
    toolTurns: true,
    note: `文件级（<agentdir>/sessions/<slug>/<ISO>_<id>.jsonl）；真 toolCall/toolResult 块配对（进上下文已证实，重建为 provider tool_calls 未证）；**子代理目标+结果全文随行、内部过程不带**（子代理卡写自家 task 工具调用 + 配对 toolResult；单发形态，真实 store 只采样到 batch 形态，字段名按 18.1.18 的 taskSchema 核对。**边界**：omp 上游对异步任务的注入只给 ~5KB 的 preview 头部（FULL_OUTPUT_THRESHOLD = 5000），故 omp **作源**时结果本就可能只有预览 —— 那不是本档截的，本档只保证「到手的字节一个不丢」）；图片内联（blob:sha256:<hex> 块 + <agentdir>/blobs 实体，探针实证；单请求张数按未知 provider 预算截到 ${OMP_MAX_IMAGES}，超出的退化为路径文本并计数）；title/model_change/thinking_level_change 与 thinking/turn_end/system 不写`,
  },
  available: () => ompSessionStorage().verified,
  newSessionId: (ctx) => uuidv7At(ctx.now ?? Date.now()),
  encode: (messages: UnifiedMessage[], ctx: NativeCodecContext) => encodeOmpTranscript(messages, ctx),
  materialize: (artifact: string, ctx: NativeCodecContext) => materializeOmpTranscript(artifact, ctx),
};
