/**
 * piAdapterInputs — pi 适配器的三处纯输入映射（P3 第九刀）。
 *
 * 搬出三小段「输入 → 输出」逻辑，都是反复踩过的点：
 *   · `buildPiLaunchArgs`：启动参数。resume 优先于 fork；模型/思考档 trim 后才判断；
 *     **思考档缺省必须是 `max`**（用户口径「默认 max」，Pi 按模型 clamp）；
 *     `--append-system-prompt` 传原文（只在 trim 非空时追加）。
 *   · `piMessageModelSlug`：消息级 `provider/model`，缺任一半才回落到会话模型
 *     （引擎未回报时不能把 `provider/` 当模型名）。
 *   · `piToolStartContent`：开卡正文。execute 只认 `command`；edit 优先 diff 三件套，
 *     其次「写入内容 + path」；两者不全时**宁可不给正文**，不拼半截。
 */
import type { buildToolCard } from '../toolCard';
import { PI_READONLY_TOOLS, readOnlySystemInstruction } from '../readOnlyPolicy';
import { piToolDiff, piToolWriteContent } from './piProtocol';

type PiToolContent = Parameters<typeof buildToolCard>[0]['content'];

export interface PiLaunchArgsInput {
  sessionDir: string;
  modelId?: string;
  effort?: string;
  systemPrompt?: string;
  resumePath?: string;
  forkFrom?: string;
  /** 只读 sidechat：本机 CLI 已实证支持读白名单时用 read-only-tools，否则回落全关工具。 */
  readOnly?: boolean;
  readOnlyToolMode?: 'read-only-tools' | 'tools-disabled';
}

/** 经实机探针核验支持 `--tools` 读白名单的最低 Pi CLI 版本（1.10.0 已实证）。 */
export const PI_READONLY_TOOL_ALLOWLIST_MIN_VERSION = '1.10.0';

export function supportsPiReadOnlyToolAllowlist(version: string | undefined): boolean {
  if (!version) return false;
  const m = version.match(/v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const [major, minor, patch] = [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)];
  const minParts = PI_READONLY_TOOL_ALLOWLIST_MIN_VERSION.split('.').map((v) => Number(v) || 0);
  const minMajor = minParts[0] ?? 0;
  const minMinor = minParts[1] ?? 0;
  const minPatch = minParts[2] ?? 0;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

export function buildPiLaunchArgs(input: PiLaunchArgsInput): string[] {
  const args = ['--mode', 'rpc', '--session-dir', input.sessionDir];
  if (input.resumePath) args.push('--session', input.resumePath);
  else if (input.forkFrom) args.push('--fork', input.forkFrom);
  const model = input.modelId?.trim();
  if (model) args.push('--model', model);
  // 用户口径「默认 max」：未显式给档位时以 max 起跑（Pi 按模型 clamp）。
  args.push('--thinking', input.effort?.trim() || 'max');
  if (input.readOnly) {
    if (input.readOnlyToolMode === 'tools-disabled') {
      args.push('--no-tools');
    } else {
      args.push('--tools', PI_READONLY_TOOLS.join(','));
    }
    args.push('--no-mcp', '--no-extensions', '--no-skills');
  }
  const systemPrompt = input.readOnly
    ? [readOnlySystemInstruction(), input.systemPrompt?.trim()].filter(Boolean).join('\n\n')
    : input.systemPrompt;
  if (systemPrompt?.trim()) args.push('--append-system-prompt', systemPrompt);
  return args;
}

export function piMessageModelSlug(
  message: Record<string, unknown>,
  fallbackSlug: string,
): string | undefined {
  const provider = typeof message.provider === 'string' ? message.provider : undefined;
  const model = typeof message.model === 'string' ? message.model : undefined;
  if (provider && model) return `${provider}/${model}`;
  return fallbackSlug || undefined;
}

export function piToolStartContent(
  kind: string,
  args: Record<string, unknown>,
): PiToolContent | undefined {
  if (kind === 'execute') {
    const command = typeof args.command === 'string' ? args.command : undefined;
    return command ? { command } : undefined;
  }
  if (kind === 'edit') {
    const diff = piToolDiff(args);
    const written = piToolWriteContent(args);
    const path = typeof args.path === 'string' ? args.path : undefined;
    if (diff && path) return { diff: { path, oldText: diff.oldText, newText: diff.newText } };
    if (written !== undefined && path) return { diff: { path, newText: written } };
  }
  return undefined;
}
