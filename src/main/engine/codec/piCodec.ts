/**
 * piCodec — 跨引擎交接「原生格式 codec」（Pi `@earendil-works/pi-coding-agent`）。
 *
 * 与 `ompCodec` 共享 `./piJsonlShared` v3 JSONL 编码核心，仅参数化 Pi 1.10.0 的真实差异
 * （全部经 Pi 1.10.0 源码核对 + 本地 RPC/wire 实测探针验证）：
 *   1. 存储目录 = CyberSlots 自管的 `<userDataDir>/pi-sessions/<stamp>_<uuidv7>.jsonl`
 *      （绝不写用户 `~/.pi/agent/sessions`）；恢复参数为 `--session <绝对路径>`，故设置
 *      `resumeTargetFromPath: true`，使 `SessionMeta.engineSessionId` 持有最终落盘路径；
 *   2. 图片为内联 base64 `{ type: 'image', data: '<base64>', mimeType }`（无需外部 blob 实体），
 *      经 `pi-ai` 转换为 provider 图片块（实测 OpenAI `image_url` data URL，非视觉模型自动降级占位）；
 *   3. 工具名严格收敛至 Pi 默认活跃四件套（`read` / `edit` / `write` / `bash`），避免在严格
 *      OpenAI/Anthropic/Google 代理上因历史里出现未声明工具名而触发 400：
 *        - `read` → `{ path }`；
 *        - `edit` → `{ path, edits: [{ oldText, newText }] }`（对齐 Pi `editSchema`）；
 *        - `search` / `execute` / `fetch` / 其余 → `bash` `{ command }`；
 *        - 子代理卡（Pi 无内置 `task` 工具）：先发 `custom_message` 显式声明「子代理降级为命令文本」，
 *          再配对 `bash` toolCall + 完整 `subagentResultText` toolResult（不伪造 `task` 工具名）；
 *   4. 注记（计划/权限/提问/错误/子代理声明）走 Pi 原生 `custom_message`（`convertToLlm` 映射为 user）；
 *   5. 刻意不写 `role: 'system'`、`model_change`、`thinking_level_change`：Pi 恢复时按实时
 *      `--model` / `--thinking` / `--append-system-prompt` 与当前活跃工具表自动重建最新系统提示。
 */

import type { UnifiedMessage } from '@shared/types';

import { L } from '../../i18n';
import { piSessionsDir } from '../pi/resolvePi';
import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGES } from './inlineImages';
import { writePiFamilyTranscriptFile } from './ompCodec';
import {
  assertValidUuidSessionId,
  encodePiFamilyTranscript,
  piJsonlSessionFileName,
  uuidv7At,
} from './piJsonlShared';
import { subagentGoalText, type SubagentCardMsg } from './subagentCard';
import type { NativeCodec, NativeCodecContext, NativeCodecStats } from './types';

/** Pi 单次原生交接内联图片张数上限（沿用共享默认 8 张）。 */
export const PI_MAX_IMAGES = DEFAULT_MAX_IMAGES;
/** Pi 单张内联图片字节上限（沿用共享默认 4MB）。 */
export const PI_MAX_IMAGE_BYTES = DEFAULT_MAX_IMAGE_BYTES;
/** Pi 默认活跃工具名清单（源码 `DEFAULT_TOOL_NAMES` + 实测 wire `tools` 列表）。 */
export const PI_DEFAULT_TOOL_NAMES = ['read', 'bash', 'edit', 'write'] as const;

export interface PiCodecContext extends NativeCodecContext {
  /** 会话目录覆盖（测试落临时目录用；生产由 `userDataDir` 经 `piSessionsDir` 派生）。 */
  sessionDir?: string;
}

/** IR `tool_call` → Pi 默认活跃工具（严格落在 `read` / `write` / `edit` / `bash`）。 */
export function piToolCall(
  m: Extract<UnifiedMessage, { kind: 'tool_call' }>,
): { name: string; args: Record<string, unknown> } | undefined {
  const firstPath = m.locations?.[0] ?? m.title;
  switch (m.toolKind) {
    case 'read':
      return { name: 'read', args: { path: firstPath } };
    case 'edit': {
      const diff = m.content?.diff;
      const editPath = m.locations?.[0] ?? diff?.path ?? m.title;
      if (diff) {
        if ((diff.oldText === undefined || diff.oldText === '') && typeof diff.newText === 'string') {
          return { name: 'write', args: { path: editPath, content: diff.newText } };
        }
        if (typeof diff.oldText === 'string' && typeof diff.newText === 'string') {
          return {
            name: 'edit',
            args: { path: editPath, edits: [{ oldText: diff.oldText, newText: diff.newText }] },
          };
        }
      }
      // 仅有 unified patch / 文本结果、或 diff 缺少必填 oldText/newText 时不伪造违反 editSchema 的 edit；
      // 补丁正文已在配对的 toolResult 中完整保留，命令侧用只读 git diff 表达文件变更。
      return { name: 'bash', args: { command: `git diff -- ${JSON.stringify(editPath)}` } };
    }
    case 'search': {
      const cmd = m.locations?.length
        ? `rg ${JSON.stringify(m.title)} ${JSON.stringify(m.locations[0])}`
        : `rg ${JSON.stringify(m.title)}`;
      return { name: 'bash', args: { command: cmd } };
    }
    case 'execute':
      return { name: 'bash', args: { command: m.content?.command ?? m.title } };
    case 'fetch':
      return { name: 'bash', args: { command: `curl -sL ${JSON.stringify(m.locations?.[0] ?? m.title)}` } };
    case 'think':
    case 'compact':
      return undefined;
    default:
      return { name: 'bash', args: { command: m.title } };
  }
}

/** 子代理卡 → Pi `bash` 命令文本（只打印任务书、无副作用，不伪造不存在的 `task` 工具名）。 */
export function piSubagentCommand(m: SubagentCardMsg): string {
  const goal = subagentGoalText(m);
  return `cat <<'PI_SUBAGENT'\n${goal}\nPI_SUBAGENT`;
}

function piSubagentNoteText(m: SubagentCardMsg): string {
  const firstLine = (m.title ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  return [
    `${L('【子代理】', '[Subagent] ')}${firstLine || L('（无标题）', '(untitled)')}`,
    L(
      '（Pi 无内置子代理工具：本次派发降级为命令文本，该命令未被真实执行）',
      '(Pi has no built-in subagent tool: this dispatch was downgraded to command text and was NOT actually executed)',
    ),
    `${L('目标：', 'Goal:')}\n${subagentGoalText(m)}`,
    L('结果：见紧随其后的命令回执', 'Result: see the command output immediately following'),
  ].join('\n');
}

/** IR → Pi v3 JSONL（纯函数，无磁盘副作用）。 */
export function encodePiTranscript(
  messages: UnifiedMessage[],
  ctx: PiCodecContext,
): { artifact: string; stats: NativeCodecStats } {
  return encodePiFamilyTranscript(messages, ctx, {
    maxImages: PI_MAX_IMAGES,
    maxImageBytes: PI_MAX_IMAGE_BYTES,
    encodeImage: (img) => ({
      type: 'image',
      data: img.bytes.toString('base64'),
      mimeType: img.mediaType,
    }),
    buildUserMessage: (content, ms) => ({ role: 'user', content, timestamp: ms }),
    emitNote: (emitEntry, _emitMessage, text) => {
      emitEntry({
        type: 'custom_message',
        customType: 'cyberslots-note',
        content: [{ type: 'text', text }],
        display: false,
      });
    },
    mapToolCall: (m, _cwd, isSubagent) => {
      if (isSubagent) {
        return {
          name: 'bash',
          args: { command: piSubagentCommand(m) },
          preNote: piSubagentNoteText(m),
        };
      }
      return piToolCall(m);
    },
    buildExtraStats: (_ctx, subagentTally) => ({
      imageMode: 'inline-base64',
      imageBudget: PI_MAX_IMAGES,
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

/** 将 Pi JSONL 原子落盘至 `<userDataDir>/pi-sessions/<stamp>_<uuidv7>.jsonl`，返回绝对路径。 */
export function materializePiTranscript(artifact: string, ctx: PiCodecContext): string {
  if (!artifact) throw new Error('empty pi transcript artifact (no encodable history)');
  assertValidUuidSessionId(ctx.sessionId, 'pi');
  const dir = ctx.sessionDir ?? (ctx.userDataDir ? piSessionsDir(ctx.userDataDir) : undefined);
  if (!dir) throw new Error('pi native handover requires userDataDir or sessionDir');
  const ms = ctx.now ?? Date.now();
  return writePiFamilyTranscriptFile(dir, piJsonlSessionFileName(ctx.sessionId, ms), artifact);
}

/** `NativeCodec` 的 Pi 实现（v3 JSONL，文件级，恢复目标为落盘绝对路径）。 */
export const piNativeCodec: NativeCodec = {
  engine: 'pi',
  resumeTargetFromPath: true,
  tokenAccounting: {
    duplicateSubagentGoal: true,
    includeEditDiffArgs: true,
    includeDualTextAndPatch: true,
  },
  capability: {
    images: true,
    toolTurns: true,
    note: `文件级（<userDataDir>/pi-sessions/<ISO>_<uuidv7>.jsonl，--session <路径> 恢复）；工具严格映射至 Pi 默认活跃四件套（read/edit/write/bash）；子代理卡附 custom_message 降级注记 + bash 回执全文（不伪造 task 工具）；图片内联 base64（上限 ${PI_MAX_IMAGES} 张，超出退化路径文本并计数）；不写 system/model_change/thinking_level_change（由实时启动参数重建）`,
  },
  newSessionId: (ctx) => uuidv7At(ctx.now ?? Date.now()),
  encode: (messages: UnifiedMessage[], ctx: NativeCodecContext) => encodePiTranscript(messages, ctx),
  materialize: (artifact: string, ctx: NativeCodecContext) => materializePiTranscript(artifact, ctx),
};
