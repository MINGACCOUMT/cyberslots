import {
  antigravityChannelForModel,
  antigravityEffectiveQuotaWindows,
  antigravityRequiredQuotaWindows,
  antigravityUsageModelsInclude,
  type AntigravityAccountQuotaView,
  type AntigravityQuotaChannel as KnownQuotaChannel,
  type AntigravityQuotaModelChannel,
  type AntigravityQuotaWindowId,
  type AntigravityQuotaWindowView,
} from '@shared/antigravity';

import type { AntigravityHeadlessResult } from '../../engine/antigravity/antigravityHeadless';
import { isRecord, num, str } from '../../engine/antigravity/antigravityProtocol';
import type { AntigravityQuotaClassifier } from './ports';
import { L } from '../../i18n';

export type AntigravityQuotaChannel = AntigravityQuotaModelChannel;
export type AntigravityQuotaWindow = AntigravityQuotaWindowId;

export { antigravityChannelForModel, antigravityRequiredQuotaWindows, antigravityUsageModelsInclude };

export class AntigravityUsageError extends Error {
  constructor(readonly kind: 'auth-required' | 'restricted' | 'protocol' | 'unavailable', message: string) {
    super(message);
    this.name = 'AntigravityUsageError';
  }
}

export function classifyAntigravityAccountError(message: string): 'auth-required' | 'restricted' | 'unavailable' {
  if (/authentication (?:required|failed)|not signed in|login required|please sign in|invalid_grant/i.test(message)) return 'auth-required';
  if (/terms of service|\bToS\b|suspended|blocked account|\b403\b/i.test(message)) return 'restricted';
  return 'unavailable';
}

function channelForGroup(value: unknown): KnownQuotaChannel | undefined {
  const name = str(value)?.toLowerCase() ?? '';
  if (name.includes('claude') || name.includes('gpt')) return 'thirdParty';
  // Argon 已并入 Gemini 主池；若旧版响应仍附带独立 Argon 组则忽略，避免重复写入 gemini 窗口
  if (name.includes('argon')) return undefined;
  if (name.includes('gemini')) return 'gemini';
  return undefined;
}

export interface AntigravityUsageGroupMeta {
  /** `/usage` 各通道 `description` 列出的模型数（未运行 ACP 目录探测时的只读能力覆盖面信号）。 */
  groupModelCounts: Partial<Record<KnownQuotaChannel, number>>;
  /** `/usage` 各通道列出的去重模型显示名（供冷启动零硬编码确认单槽是否支持目标模型）。 */
  groupModels?: Partial<Record<KnownQuotaChannel, string[]>>;
  /** 通道与模型清单文本的归一化指纹；变化时说明账号权限/订阅或上游模型池发生变动，应作废旧目录缓存。 */
  signature: string;
}

const USAGE_GROUP_MODELS_PREFIX = /models\s+within\s+this\s+group\s*:\s*(.+)$/i;

/** 括号外按逗号拆分模型清单，并在句末英文句点（非版本号小数点）处截断尾注。 */
function parseGroupModelNames(description: string | undefined): string[] | undefined {
  if (!description) return undefined;
  const firstLine = description.split(/\r?\n/)[0]?.trim() ?? '';
  const match = USAGE_GROUP_MODELS_PREFIX.exec(firstLine);
  if (!match?.[1]) return undefined;
  // 只在句末句点或「句点+空格+非数字」处截断，保留 3.8 / 4.6 / 5.5 等版本号小数点。
  const listText = match[1].replace(/\.(?:\s+[^0-9].*)?$/, '').trim();
  if (!listText) return undefined;
  const items: string[] = [];
  let current = '';
  let depth = 0;
  for (const ch of listText) {
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (ch === ',' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) items.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) items.push(tail);
  return items.length > 0 ? items : undefined;
}

/** 从 `agy -p /usage` 的结构化 `groups` 中提取通道模型数量、模型名列表与变更指纹（同通道多组累加不覆写，零硬编码模型名）。 */
export function extractAntigravityUsageGroupMeta(
  result: AntigravityHeadlessResult,
): AntigravityUsageGroupMeta | undefined {
  if (
    result.status !== 'SUCCESS' ||
    result.command?.name !== 'usage' ||
    !isRecord(result.command.data) ||
    !Array.isArray(result.command.data.groups)
  ) {
    return undefined;
  }
  const groupModelCounts: Partial<Record<KnownQuotaChannel, number>> = {};
  const groupModels: Partial<Record<KnownQuotaChannel, string[]>> = {};
  const seenModelKeys = new Map<KnownQuotaChannel, Set<string>>();
  const descriptionsByChannel = new Map<KnownQuotaChannel, string[]>();
  for (const group of result.command.data.groups) {
    if (!isRecord(group)) continue;
    const channel = channelForGroup(group.name);
    if (!channel) continue;
    const rawDesc = str(group.description) ?? '';
    const desc = rawDesc.trim().replace(/\s+/g, ' ');
    let descs = descriptionsByChannel.get(channel);
    if (!descs) {
      descs = [];
      descriptionsByChannel.set(channel, descs);
    }
    descs.push(desc);
    const names = parseGroupModelNames(rawDesc);
    if (names) {
      let seen = seenModelKeys.get(channel);
      if (!seen) {
        seen = new Set();
        seenModelKeys.set(channel, seen);
      }
      const list = groupModels[channel] ?? (groupModels[channel] = []);
      for (const name of names) {
        const key = name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          list.push(name);
        }
      }
      groupModelCounts[channel] = list.length;
    }
  }
  if (descriptionsByChannel.size === 0) return undefined;
  const signature = [...descriptionsByChannel.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([channel, descs]) => `${channel}:${descs.join(';')}`)
    .join('|');
  const hasGroupModels = Object.keys(groupModels).length > 0;
  return {
    groupModelCounts,
    ...(hasGroupModels ? { groupModels } : {}),
    signature,
  };
}

export function parseAntigravityUsage(result: AntigravityHeadlessResult, queriedAt: number): AntigravityAccountQuotaView {
  const errorText = result.error ?? result.response ?? result.status;
  if (result.status !== 'SUCCESS') throw new AntigravityUsageError(classifyAntigravityAccountError(errorText), errorText);
  if (result.command?.name !== 'usage' || !isRecord(result.command.data) || !Array.isArray(result.command.data.groups)) {
    throw new AntigravityUsageError(
      'protocol',
      L('agy /usage 未返回结构化额度数据', 'agy /usage did not return structured quota data'),
    );
  }
  const windows: AntigravityQuotaWindowView[] = [];
  for (const group of result.command.data.groups) {
    if (!isRecord(group)) continue;
    const channel = channelForGroup(group.name);
    if (!channel || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      const window = bucket.window === '5h' || bucket.window === 'weekly' ? bucket.window : undefined;
      const fraction = num(bucket.remaining_fraction);
      if (!window) continue;
      if (fraction === undefined || fraction < 0 || fraction > 1) {
        throw new AntigravityUsageError(
          'protocol',
          L(
            `agy /usage 的 ${channel} 额度桶格式不完整`,
            `agy /usage ${channel} quota bucket format is incomplete`,
          ),
        );
      }
      const reset = str(bucket.reset_time) ? Date.parse(str(bucket.reset_time)!) : Number.NaN;
      windows.push({
        channel,
        window,
        remainingFraction: fraction,
        ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
      });
    }
  }
  if (!windows.length) {
    throw new AntigravityUsageError(
      'protocol',
      L('agy /usage 未返回任何已知额度通道', 'agy /usage did not return any known quota channels'),
    );
  }
  return { windows, queriedAt };
}

const TRANSPORT_HTTP_429_SOURCE =
  '(?:HTTP(?:\\/\\d(?:\\.\\d)?)?[ \\t]+)?429(?:[ \\t]*(?:[-:,][ \\t]*)?Too[ \\t]+Many[ \\t]+Requests)?';
/** 仅受信任的 Antigravity / gRPC 429 传输包装前缀（严格限定状态词与线性边界，避免误吞第三方错误或回溯）。 */
export const ANTIGRAVITY_QUOTA_TRANSPORT_PREFIX_SOURCE =
  `transport[ \\t]+error[ \\t]*\\([ \\t]*(?:ResourceExhausted(?:[ \\t]*(?:[,:-][ \\t]*)?(?:code[ \\t]+|HTTP(?:\\/\\d(?:\\.\\d)?)?[ \\t]+)?429(?:[ \\t]*(?:[-:,][ \\t]*)?Too[ \\t]+Many[ \\t]+Requests)?)?|${TRANSPORT_HTTP_429_SOURCE})[ \\t]*\\)[ \\t]*:`;

/** agy /usage 返回单精度浮点余量，偶现 0.0004–0.0008（UI 取整为 0%）却已拒收；仅吸收浮点底噪，不影响 1%+ 真余量。 */
const ANTIGRAVITY_QUOTA_EXHAUSTED_EPSILON = 0.001;
const QUOTA_NOTICE_DURATION_SOURCE =
  '(?=\\d+(?:\\.\\d+)?[dhms])(?:(\\d+)d)?(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+(?:\\.\\d+)?)s)?(?![0-9A-Za-z_])';
const QUOTA_NOTICE_WINDOW_PREFIX_SOURCE = '(?:5[- \\t]?hour|weekly|daily)';
const QUOTA_NOTICE_SCOPE_SOURCE = '(?:individual|third-party)';
const QUOTA_NOTICE_LIMIT_PHRASE_SOURCE = '(?:usage|quota)[ \\t]+limit[ \\t]+reached';
const QUOTA_NOTICE_END_BOUNDARY_SOURCE = '\\b(?=[.!?,;\\r\\n]|$)';
const QUOTA_NOTICE_HEAD_CORE_SOURCE =
  `(?:${QUOTA_NOTICE_WINDOW_PREFIX_SOURCE}[ \\t]+(?:${QUOTA_NOTICE_SCOPE_SOURCE}[ \\t]+)?|${QUOTA_NOTICE_SCOPE_SOURCE}[ \\t]+)(?:quota[ \\t]+reached|${QUOTA_NOTICE_LIMIT_PHRASE_SOURCE})${QUOTA_NOTICE_END_BOUNDARY_SOURCE}`;
const QUOTA_NOTICE_LINE_START_USAGE_HEAD_SOURCE =
  `${QUOTA_NOTICE_LIMIT_PHRASE_SOURCE}${QUOTA_NOTICE_END_BOUNDARY_SOURCE}`;
const QUOTA_NOTICE_KNOWN_PREFIX_SOURCE =
  `(?:RESOURCE_EXHAUSTED(?:[ \\t]*\\(code[ \\t]*\\d{3}\\))?[ \\t]*:|Resource[ \\t]+has[ \\t]+been[ \\t]+exhausted[ \\t]*\\(e\\.g\\.[ \\t]*check[ \\t]+quota\\)\\.|Antigravity[ \\t]+(?:当前账号或模型通道额度已耗尽[ \\t]*：|quota[ \\t]+is[ \\t]+exhausted(?:[ \\t]+for[ \\t]+the[ \\t]+current[ \\t]+account[ \\t]+or[ \\t]+model[ \\t]+channel)?[ \\t]*:)|(?:agent[ \\t]+executor[ \\t]+error|failed[ \\t]+to[ \\t]+construct[ \\t]+executor|generating[ \\t]+and[ \\t]+executing)[ \\t]*:|${ANTIGRAVITY_QUOTA_TRANSPORT_PREFIX_SOURCE})`;
const QUOTA_NOTICE_UPGRADE_OR_WAIT_SOURCE =
  '(?:upgrade\\s+your\\s+subscription(?:\\s+to\\s+increase\\s+your\\s+limits)?|wait\\s+for\\s+your\\s+limits?\\s+to\\s+reset)';
const QUOTA_NOTICE_ACTION_SOURCE =
  `(?:Please\\s+)?(?:(?:switch\\s+to|select)\\s+(?:Gemini(?:\\s+models)?|another\\s+model)(?:\\s+or\\s+${QUOTA_NOTICE_UPGRADE_OR_WAIT_SOURCE})?|${QUOTA_NOTICE_UPGRADE_OR_WAIT_SOURCE})`;
const QUOTA_NOTICE_TAIL_SOURCE =
  `(?:\\.\\s+${QUOTA_NOTICE_ACTION_SOURCE})?\\.\\s+Resets\\s+in\\s+${QUOTA_NOTICE_DURATION_SOURCE}`;

const GLOG_LINE_PREFIX_RE =
  /^[EIWF]\d{4}[ \t]+\d{2}:\d{2}:\d{2}(?:\.\d+)?[ \t]+\d+[ \t]+[^\s\]]+\][ \t]*/;
const QUOTA_KNOWN_PREFIX_STEP_RE = new RegExp(`^(?:${QUOTA_NOTICE_KNOWN_PREFIX_SOURCE})[ \\t]*`, 'i');
const QUOTA_NOTICE_HEAD_CORE_RE = new RegExp(`^${QUOTA_NOTICE_HEAD_CORE_SOURCE}`, 'i');
const QUOTA_NOTICE_BARE_USAGE_HEAD_RE = new RegExp(`^${QUOTA_NOTICE_LINE_START_USAGE_HEAD_SOURCE}`, 'i');
const QUOTA_NOTICE_BODY_SOURCE =
  `^(?:${QUOTA_NOTICE_HEAD_CORE_SOURCE}|${QUOTA_NOTICE_LINE_START_USAGE_HEAD_SOURCE})${QUOTA_NOTICE_TAIL_SOURCE}`;
const QUOTA_NOTICE_FULL_RE = new RegExp(`${QUOTA_NOTICE_BODY_SOURCE}\\.?[ \\t\\r\\n]*$`, 'i');
const QUOTA_NOTICE_WITH_CHAINED_GRPC_RE = new RegExp(
  `${QUOTA_NOTICE_BODY_SOURCE}\\.?(?:[ \\t\\r\\n]*$|[ \\t]*:[ \\t]*(?:RESOURCE_EXHAUSTED\\b|Resource[ \\t]+has[ \\t]+been[ \\t]+exhausted\\b|${ANTIGRAVITY_QUOTA_TRANSPORT_PREFIX_SOURCE})[^\\r\\n]*$)`,
  'i',
);

/** 完整配额通知（头部 + 可选行动提示 + `Resets in ...`）在剥离受信任前缀后的最大合理字符长度；用于阻止多行长文本上的全尾切片二次退化。 */
const MAX_QUOTA_NOTICE_MATCH_LEN = 2048;

interface TrustedQuotaLineScan {
  candidate: string;
  lineStart: number;
  lineEnd: number;
  noticeStart: number;
  hadWarningMark: boolean;
  hadTrustedPrefix: boolean;
}

function stripTrustedQuotaLinePrefixes(trimmedLeft: string): {
  candidate: string;
  noticeOffset: number;
  hadWarningMark: boolean;
  hadTrustedPrefix: boolean;
} {
  let cur = trimmedLeft;
  let noticeOffset = 0;
  let hadWarningMark = false;
  let hadTrustedPrefix = false;
  const glogMatch = GLOG_LINE_PREFIX_RE.exec(cur);
  if (glogMatch) {
    cur = cur.slice(glogMatch[0].length);
    noticeOffset += glogMatch[0].length;
  }
  let initialWarnDelta = 0;
  const consumeWarn = (): void => {
    if (!cur.startsWith('⚠')) return;
    hadWarningMark = true;
    const after = cur.slice(1).replace(/^[ \t]+/, '');
    const delta = cur.length - after.length;
    if (!hadTrustedPrefix) {
      // 未经历包装头时的 ⚠ 保留为公告文本起点，兼容既有 notice 字符串切片口径；
      // 若后续识别到受信任包装头，则补计该前导 ⚠ 与空白偏移。
      initialWarnDelta = delta;
    } else {
      noticeOffset += delta;
    }
    cur = after;
  };
  consumeWarn();
  for (let i = 0; i < 8; i += 1) {
    const step = QUOTA_KNOWN_PREFIX_STEP_RE.exec(cur);
    if (!step) break;
    if (!hadTrustedPrefix && initialWarnDelta > 0) {
      noticeOffset += initialWarnDelta;
    }
    hadTrustedPrefix = true;
    cur = cur.slice(step[0].length);
    noticeOffset += step[0].length;
    consumeWarn();
  }
  if (!hadTrustedPrefix && trimmedLeft.startsWith('⚠')) {
    noticeOffset = glogMatch ? glogMatch[0].length : 0;
  }
  return { candidate: cur, noticeOffset, hadWarningMark, hadTrustedPrefix };
}

/** 逐行扫描受信任的配额上下文（行首或受信任包装头串联后，禁止前一行冒号引出或行中第三方前缀夹带）。 */
function scanTrustedQuotaLines(text: string): TrustedQuotaLineScan[] {
  const results: TrustedQuotaLineScan[] = [];
  let lineStart = 0;
  let seenNonEmptyPrevLine = false;
  let prevLineEndedWithColon = false;
  while (lineStart <= text.length) {
    const nlIdx = text.indexOf('\n', lineStart);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    const rawLine = text.slice(lineStart, lineEnd).replace(/\r$/, '');
    const leadingWsMatch = /^[ \t]*/.exec(rawLine);
    const leadingWsLen = leadingWsMatch ? leadingWsMatch[0].length : 0;
    const trimmedLeft = rawLine.slice(leadingWsLen);
    if (trimmedLeft.length > 0) {
      const stripped = stripTrustedQuotaLinePrefixes(trimmedLeft);
      const eligible = !seenNonEmptyPrevLine || ((stripped.hadWarningMark || stripped.hadTrustedPrefix) && !prevLineEndedWithColon);
      if (eligible && stripped.candidate.length > 0) {
        const noticeStart = lineStart + leadingWsLen + stripped.noticeOffset;
        results.push({
          candidate: stripped.candidate,
          lineStart,
          lineEnd,
          noticeStart,
          hadWarningMark: stripped.hadWarningMark,
          hadTrustedPrefix: stripped.hadTrustedPrefix,
        });
      }
      seenNonEmptyPrevLine = true;
      prevLineEndedWithColon = /[:：][ \t]*$/.test(trimmedLeft) && !(stripped.hadTrustedPrefix && stripped.candidate.length === 0);
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  return results;
}

const QUOTA_WRAPPER_ONLY_STEP_RE = new RegExp(
  `^(?:Antigravity[ \\t]+(?:当前账号或模型通道额度已耗尽[ \\t]*：|quota[ \\t]+is[ \\t]+exhausted(?:[ \\t]+for[ \\t]+the[ \\t]+current[ \\t]+account[ \\t]+or[ \\t]+model[ \\t]+channel)?[ \\t]*:)|(?:agent[ \\t]+executor[ \\t]+error|failed[ \\t]+to[ \\t]+construct[ \\t]+executor|generating[ \\t]+and[ \\t]+executing)[ \\t]*:|${ANTIGRAVITY_QUOTA_TRANSPORT_PREFIX_SOURCE})[ \\t]*`,
  'i',
);
const GRPC_RESOURCE_EXHAUSTED_HEAD_RE = /^(?:429[ \t]+)?RESOURCE_EXHAUSTED\b/i;

/** 是否在行首或受信任 Antigravity 包装头之后出现 gRPC `RESOURCE_EXHAUSTED`（排除 `GitHub API: RESOURCE_EXHAUSTED` 等第三方错误）。 */
export function hasAntigravityGrpcResourceExhaustedPrefix(text: string): boolean {
  let lineStart = 0;
  let seenNonEmptyPrevLine = false;
  let prevLineEndedWithColon = false;
  while (lineStart <= text.length) {
    const nlIdx = text.indexOf('\n', lineStart);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;
    const trimmedLeft = text.slice(lineStart, lineEnd).replace(/\r$/, '').replace(/^[ \t]+/, '');
    if (trimmedLeft.length > 0) {
      let cur = trimmedLeft;
      let hadWarningMark = false;
      let hadTrustedWrapper = false;
      const glog = GLOG_LINE_PREFIX_RE.exec(cur);
      if (glog) cur = cur.slice(glog[0].length);
      if (cur.startsWith('⚠')) {
        hadWarningMark = true;
        cur = cur.slice(1).replace(/^[ \t]+/, '');
      }
      for (let i = 0; i < 8; i += 1) {
        const step = QUOTA_WRAPPER_ONLY_STEP_RE.exec(cur);
        if (!step) break;
        hadTrustedWrapper = true;
        cur = cur.slice(step[0].length);
        if (cur.startsWith('⚠')) {
          hadWarningMark = true;
          cur = cur.slice(1).replace(/^[ \t]+/, '');
        }
      }
      const eligible = !seenNonEmptyPrevLine || ((hadWarningMark || hadTrustedWrapper) && !prevLineEndedWithColon);
      if (eligible && GRPC_RESOURCE_EXHAUSTED_HEAD_RE.test(cur)) {
        return true;
      }
      seenNonEmptyPrevLine = true;
      prevLineEndedWithColon = /[:：][ \t]*$/.test(trimmedLeft) && !(hadTrustedWrapper && cur.length === 0);
    }
    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }
  return false;
}

export function isAntigravityQuotaFractionExhausted(remainingFraction: number): boolean {
  return remainingFraction <= ANTIGRAVITY_QUOTA_EXHAUSTED_EPSILON;
}

/** 是否包含受信任上下文下的 Antigravity 官方硬额度提示头（如 `Individual/Third-party quota reached` 或 `5-hour (third-party) usage limit reached`）。 */
export function hasAntigravityQuotaReachedHeader(text: string): boolean {
  return scanTrustedQuotaLines(text).some((line) => QUOTA_NOTICE_HEAD_CORE_RE.test(line.candidate));
}

/** 是否包含应记入协议漂移审计的硬额度提示头（含独立通知行上带 `⚠` 前缀的裸 `Usage/Quota limit reached`）。 */
export function hasAntigravityUnrecognizedQuotaHeader(text: string): boolean {
  return scanTrustedQuotaLines(text).some(
    (line) =>
      QUOTA_NOTICE_HEAD_CORE_RE.test(line.candidate) ||
      (line.hadWarningMark && QUOTA_NOTICE_BARE_USAGE_HEAD_RE.test(line.candidate)),
  );
}

function trimmedTextEndIndex(text: string): number {
  let end = text.length;
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code !== 32 && code !== 9 && code !== 13 && code !== 10) break;
    end -= 1;
  }
  return end;
}

/** 仅按需从末尾向上校验 `QUOTA_NOTICE_FULL_RE`，避免每行预先构造全尾串导致的 O(N^2) 切片。 */
function matchTrustedQuotaNotice(
  text: string,
  options?: { rejectTrustedPrefix?: boolean; allowChainedGrpcTail?: boolean },
): { match: RegExpExecArray; noticeText: string } | undefined {
  const trimmedEnd = trimmedTextEndIndex(text);
  if (trimmedEnd === 0) return undefined;
  const fullRe = options?.allowChainedGrpcTail ? QUOTA_NOTICE_WITH_CHAINED_GRPC_RE : QUOTA_NOTICE_FULL_RE;
  const lines = scanTrustedQuotaLines(text);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (trimmedEnd - line.noticeStart > MAX_QUOTA_NOTICE_MATCH_LEN) break;
    if (options?.rejectTrustedPrefix && line.hadTrustedPrefix) continue;
    if (!QUOTA_NOTICE_HEAD_CORE_RE.test(line.candidate) && !QUOTA_NOTICE_BARE_USAGE_HEAD_RE.test(line.candidate)) {
      continue;
    }
    const remainder =
      line.lineEnd >= trimmedEnd ? line.candidate : line.candidate + text.slice(line.lineEnd, trimmedEnd);
    const match = fullRe.exec(remainder);
    if (!match) continue;
    return {
      match,
      noticeText: text.slice(line.noticeStart, trimmedEnd),
    };
  }
  return undefined;
}

/** 从官方硬额度通知原文（含 `Resets in ...`）提取重置剩余毫秒数；非官方额度原文或尾部夹带正文时返回 undefined。 */
export function parseAntigravityQuotaResetMs(text: string): number | undefined {
  const matched = matchTrustedQuotaNotice(text, { allowChainedGrpcTail: true });
  if (!matched) return undefined;
  const { match } = matched;
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const minutes = match[3] ? Number(match[3]) : 0;
  const seconds = match[4] ? Number(match[4]) : 0;
  const totalMs = Math.round((((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000);
  return Number.isFinite(totalMs) && totalMs >= 0 ? totalMs : undefined;
}

export function antigravityQuotaNotice(text: string): string | undefined {
  return matchTrustedQuotaNotice(text, { rejectTrustedPrefix: true })?.noticeText;
}

export function isAntigravityQuotaNoticeText(text: string): boolean {
  return antigravityQuotaNotice(text) !== undefined;
}

export function antigravityQuotaStatus(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaChannel,
): 'available' | 'exhausted' | 'unknown' {
  if (!quota || channel === 'unknown') return 'unknown';
  const required = antigravityEffectiveQuotaWindows(quota, channel);
  const windows = required.map((window) => quota.windows.find((item) => item.channel === channel && item.window === window));
  if (windows.some((item) => !item)) return 'unknown';
  return windows.some((item) => isAntigravityQuotaFractionExhausted(item!.remainingFraction)) ? 'exhausted' : 'available';
}

export function antigravityQuotaResetAt(quota: AntigravityAccountQuotaView, channel: KnownQuotaChannel): number | undefined {
  const required = antigravityEffectiveQuotaWindows(quota, channel);
  const matching = quota.windows.filter((item) => item.channel === channel && required.includes(item.window));
  const exhausted = matching.filter((item) => isAntigravityQuotaFractionExhausted(item.remainingFraction));
  // 哪个窗口归零就只等哪个窗口重置：5h 耗尽而 weekly 仍有余额时，绝不能把 weekly 的几天重置时间当成冷却期。
  const source = exhausted.length > 0 ? exhausted : matching;
  const times = source
    .map((item) => item.resetsAt)
    .filter((value): value is number => value !== undefined);
  return times.length ? Math.max(...times) : undefined;
}

export const DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER: AntigravityQuotaClassifier = {
  quotaNotice: antigravityQuotaNotice,
  classifyAccountError: classifyAntigravityAccountError,
};
