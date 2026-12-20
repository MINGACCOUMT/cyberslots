/**
 * piJsonlShared — Pi 与 oh-my-pi（omp）同源 v3 JSONL 会话格式的共享编码与落盘核心。
 *
 * 两引擎共用的协议不变量（均经源码核对 + 真机实测）：
 *   1. 第 1 行必须是 `{ type: 'session', version: 3, id: <UUIDv7>, timestamp, cwd }`；
 *   2. 后续条目用 8 位十六进制 `id` / `parentId` 串成追加式链（首条 `parentId: null`）；
 *   3. 工具调用回合以 `assistant(content:[{type:'toolCall',...}], stopReason:'toolUse')`
 *      紧接 `toolResult(toolCallId, toolName, content, details:{}, isError, timestamp)` 配对；
 *   4. 文件名为 `<ISO 去冒号点>_<UUIDv7>.jsonl`，前 48 bit 时间戳与文件名同源；
 *   5. 落盘一律使用唯一临时文件原子替换（契约 298），空产物与非法 UUID 明确抛错。
 *
 * 差异（图片载体、注记行形态、工具名与入参、子代理降级策略、落盘目录）由调用方经
 * `PiFamilyDialect` 参数化注入，杜绝复制粘贴两套编码循环。
 */

import { randomBytes } from 'node:crypto';

import type { UnifiedMessage } from '@shared/types';

import { collectNativeImages, type NativeImagePayload } from './imagePayload';
import {
  appendPlainAttachments,
  formatAskUserNote,
  formatErrorNote,
  formatPermissionNote,
  formatPlanNote,
  noOutputMark,
  toolResultBody,
  unfinishedMark,
  userMessageTextWithSelections,
} from './nativeShared';
import { subagentResultText, tallySubagentCard, type SubagentTally } from './subagentCard';
import type { NativeCodecContext, NativeCodecStats } from './types';

export const PI_JSONL_TRANSCRIPT_VERSION = 3;
export const PI_JSONL_API_LABEL = 'openai-completions';
export const PI_JSONL_MODEL_PLACEHOLDER = 'unknown';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 8-hex 行 id（Pi / omp 真实样本的 `id`/`parentId` 均为 8 位十六进制）。 */
export function piJsonlLineId(): string {
  return randomBytes(4).toString('hex');
}

/** 毫秒时间戳 → UUIDv7 字符串（前 48 bit = 毫秒时间戳，与文件名时间戳同源）。 */
export function uuidv7At(ms: number): string {
  const b = randomBytes(16);
  let t = BigInt(Math.max(0, Math.floor(ms)));
  for (let i = 5; i >= 0; i--) {
    b[i] = Number(t & 0xffn);
    t >>= 8n;
  }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** UUIDv7 → 前 48 bit 毫秒时间戳；非 v7/非法形状返回 undefined。 */
export function uuidv7Timestamp(id: string): number | undefined {
  const hex = id.replace(/-/g, '');
  if (hex.length !== 32 || !/^[0-9a-fA-F]{32}$/.test(hex)) return undefined;
  if (hex[12] !== '7') return undefined;
  return Number(BigInt(`0x${hex.slice(0, 12)}`));
}

/** 文件名时间戳：ISO 里的 `:` 与 `.` 全换成 `-`。 */
export function piJsonlFileStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

/** 产物文件名 `<stamp>_<id>.jsonl`。 */
export function piJsonlSessionFileName(sessionId: string, ms: number): string {
  return `${piJsonlFileStamp(ms)}_${sessionId}.jsonl`;
}

/** 模型标签拆分为 `{ provider, model }`；无 `/` 时两处同写该值，空串回落 `unknown`。 */
export function splitProviderModel(model: string): { provider: string; model: string } {
  const s = model.trim();
  if (!s) return { provider: PI_JSONL_MODEL_PLACEHOLDER, model: PI_JSONL_MODEL_PLACEHOLDER };
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) return { provider: s, model: s };
  return { provider: s.slice(0, i), model: s.slice(i + 1) };
}

export function assertValidUuidSessionId(sessionId: string, engineLabel: string): void {
  if (!UUID_RE.test(sessionId)) {
    throw new Error(`invalid ${engineLabel} session id: ${sessionId}`);
  }
}

export type EmitRawEntry = (fields: Record<string, unknown>) => string;
export type EmitMessageEntry = (build: (ms: number) => unknown) => string;

export interface MappedPiFamilyToolCall {
  name: string;
  args: Record<string, unknown>;
  /** 可选前置注记（如无子代理工具的引擎需先发 `【子代理】` 降级声明）。 */
  preNote?: string;
}

export interface PiFamilyDialect<TCtx extends NativeCodecContext> {
  /** 允许的最大内联图片张数（硬上限，调用方 `ctx.maxImages` 只能更小）。 */
  maxImages: number;
  maxImageBytes: number;
  encodeImage: (img: NativeImagePayload, ctx: TCtx) => unknown;
  buildUserMessage: (content: unknown[], ms: number) => Record<string, unknown>;
  assistantTimingExtras?: (ms: number) => Record<string, unknown>;
  emitNote: (emitEntry: EmitRawEntry, emitMessage: EmitMessageEntry, text: string) => void;
  mapToolCall: (
    m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
    cwd: string,
    isSubagent: boolean,
  ) => MappedPiFamilyToolCall | undefined;
  buildExtraStats: (ctx: TCtx, subagentTally: SubagentTally) => Record<string, string | number | boolean>;
}

/** IR → Pi / omp 同源 v3 JSONL 共享编码核心。 */
export function encodePiFamilyTranscript<TCtx extends NativeCodecContext>(
  messages: UnifiedMessage[],
  ctx: TCtx,
  dialect: PiFamilyDialect<TCtx>,
): { artifact: string; stats: NativeCodecStats } {
  const now = ctx.now ?? Date.now();
  const stats: NativeCodecStats = {
    turns: 0,
    toolCalls: 0,
    images: 0,
    imagesSkipped: 0,
    skipped: { thinking: 0, turnEnd: 0, system: 0 },
  };
  const { provider, model } = splitProviderModel(ctx.model);
  const lines: string[] = [];

  lines.push(
    JSON.stringify({
      type: 'session',
      version: PI_JSONL_TRANSCRIPT_VERSION,
      id: ctx.sessionId,
      timestamp: new Date(now).toISOString(),
      cwd: ctx.cwd,
    }),
  );

  let ts = now;
  let parentId: string | null = null;
  const usedIds = new Set<string>();
  const nextLineId = (): string => {
    let id = piJsonlLineId();
    while (usedIds.has(id)) id = piJsonlLineId();
    usedIds.add(id);
    return id;
  };

  const emitEntry: EmitRawEntry = (fields) => {
    const id = nextLineId();
    ts += 1;
    lines.push(
      JSON.stringify({
        ...fields,
        id,
        parentId,
        timestamp: new Date(ts).toISOString(),
      }),
    );
    parentId = id;
    return id;
  };

  const emitMessage: EmitMessageEntry = (build) => {
    const id = nextLineId();
    ts += 1;
    lines.push(
      JSON.stringify({
        type: 'message',
        id,
        parentId,
        timestamp: new Date(ts).toISOString(),
        message: build(ts),
      }),
    );
    parentId = id;
    return id;
  };

  const assistantMsg = (ms: number, content: unknown[], stopReason: 'stop' | 'toolUse'): unknown => ({
    role: 'assistant',
    content,
    api: PI_JSONL_API_LABEL,
    provider,
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: ms,
    ...(dialect.assistantTimingExtras ? dialect.assistantTimingExtras(ms) : {}),
  });

  const noteLine = (text: string): void => {
    dialect.emitNote(emitEntry, emitMessage, text);
  };

  const userContent = (m: Extract<UnifiedMessage, { kind: 'user' }>): { text: string; images: unknown[] } => {
    const { images, plain, skippedImages } = collectNativeImages(m.attachments ?? [], {
      maxImages: Math.min(ctx.maxImages ?? dialect.maxImages, dialect.maxImages),
      maxImageBytes: ctx.maxImageBytes ?? dialect.maxImageBytes,
      used: stats.images,
    });
    stats.images += images.length;
    stats.imagesSkipped += skippedImages;
    const baseText = userMessageTextWithSelections(m);
    return {
      text: appendPlainAttachments(baseText, plain),
      images: images.map((img) => dialect.encodeImage(img, ctx)),
    };
  };

  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;
  const subagentTally: SubagentTally = { cards: 0, promptMissing: 0, promptTruncated: 0 };

  for (const m of messages) {
    switch (m.kind) {
      case 'user': {
        const { text, images } = userContent(m);
        if (!text.trim() && !images.length) break;
        const content: unknown[] = text.trim() ? [{ type: 'text', text }, ...images] : images;
        emitMessage((ms) => dialect.buildUserMessage(content, ms));
        stats.turns++;
        break;
      }
      case 'text': {
        if (!m.text.trim()) break;
        emitMessage((ms) => assistantMsg(ms, [{ type: 'text', text: m.text }], 'stop'));
        break;
      }
      case 'tool_call': {
        const subagent = tallySubagentCard(subagentTally, m);
        const tool = dialect.mapToolCall(m, ctx.cwd, subagent);
        if (!tool) break;
        if (tool.preNote) noteLine(tool.preNote);
        const callId = `call_${100000 + stats.toolCalls}`;
        emitMessage((ms) =>
          assistantMsg(ms, [{ type: 'toolCall', id: callId, name: tool.name, arguments: tool.args }], 'toolUse'),
        );
        stats.toolCalls++;
        const done = m.status === 'completed' || m.status === 'failed';
        const body = toolResultBody(m);
        const unfinished = unfinishedMark();
        const empty = noOutputMark();
        const text = subagent
          ? subagentResultText(m, { unfinished, empty })
          : done
            ? body || empty
            : body
              ? `${unfinished}\n\n${body}`
              : unfinished;
        emitMessage((ms) => ({
          role: 'toolResult',
          toolCallId: callId,
          toolName: tool.name,
          content: [{ type: 'text', text }],
          details: {},
          isError: m.status === 'failed',
          timestamp: ms,
        }));
        break;
      }
      case 'plan': {
        if (m.id !== lastPlanId) break;
        noteLine(formatPlanNote(m.entries));
        break;
      }
      case 'permission': {
        noteLine(formatPermissionNote(m));
        break;
      }
      case 'ask_user': {
        noteLine(formatAskUserNote(m));
        break;
      }
      case 'error': {
        noteLine(formatErrorNote(m.message));
        break;
      }
      case 'thinking': {
        stats.skipped.thinking++;
        break;
      }
      case 'turn_end': {
        stats.skipped.turnEnd++;
        break;
      }
      case 'system': {
        stats.skipped.system++;
        break;
      }
    }
  }

  stats.extra = dialect.buildExtraStats(ctx, subagentTally);
  return { artifact: lines.length > 1 ? `${lines.join('\n')}\n` : '', stats };
}
