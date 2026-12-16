/**
 * mdCodeHighlight — Markdown 围栏代码块的语言解析、归一与语法高亮纯内核（双端唯一真源）。
 *
 * 为什么下沉到 `@shared` 且采用「依赖注入 HighlighterLike」设计：
 *  1. 桌面（`highlight.js` 全量包）与移动端（`highlight.js/lib/common`）共用完全一致的
 *     info-string 解析、语言别名归一、超长/流式保护、裸围栏自动识别与 HTML 输出校验；
 *  2. 严格遵守 check-reuse R2 纯净性：不直接 `import` 也不 `import type` 三方包，
 *     不持有模块级缓存 Map（避免触发 perf-hygiene P7 无界缓存门禁）。
 *
 * 借鉴 VS Code Markdown Preview（`markdownEngine.ts` + `markdownRenderer.ts`）：
 *  - `ignoreIllegals: true`：容忍代码块里的省略号、伪代码与非标准语法片段；
 *  - `getLanguage()` 校验 + `try/catch` 回退：未知显式语言保持纯文本，绝不回落猜语言；
 *  - 修正 VS Code `postProcessCodeBlockLanguageId` 分隔正则（去掉 `+`），避免把 `c++` 截断为 `c`。
 */

import { LANG_BY_EXT } from './highlightLangs';

export interface HighlightResultLike {
  value: string;
  relevance?: number;
  language?: string;
}

export interface HighlighterLike {
  getLanguage(languageName: string): unknown;
  highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): HighlightResultLike;
  highlightAuto?(code: string, languageSubset?: string[]): HighlightResultLike;
}

export interface MdHighlightLimits {
  /** 允许高亮的最大字符数（超出直接回退纯文本，防主线程卡顿）。 */
  maxChars: number;
  /** 允许高亮的最大行数。 */
  maxLines: number;
  /** 流式/未闭合期间仍允许显式语言实时高亮的上限；0 = 流式期统一纯文本。 */
  streamExplicitMaxChars: number;
  /** 流式/未闭合期间仍允许显式语言实时高亮的最大行数。 */
  streamExplicitMaxLines: number;
  /** 裸围栏（无语言标签）自动识别的最大字符数。 */
  autoMaxChars: number;
  /** 两阶段自动识别采样前缀上限（先取样本测高置信度语言，再全文单语言高亮）。 */
  autoSampleChars: number;
  /** 自动识别最低相关性门槛（宁漏不误，防英文正文/日志误染色）。 */
  minRelevance: number;
}

export interface MdHighlightOptions {
  /** 消息处于流式输出或存在未闭合围栏。 */
  streaming?: boolean;
  /** 端内熔断与采样阈值（桌面 / 移动各自传对应档位）。 */
  limits: MdHighlightLimits;
}

export interface MdHighlightResult {
  /** 高亮后的安全 HTML（仅含 `<span class="...">` 与 `</span>`）；null = 保持纯文本。 */
  html: string | null;
  /** 实际使用的 highlight.js 语言 ID（裸围栏仅用于内部着色，不回写头栏展示）。 */
  detectedLang: string | null;
}

/** 桌面端预算：已挂 64ms 渲染节流，显式语言覆盖绝大多数常见片段实时高亮，避免收尾闪变。 */
export const DESKTOP_MD_HL_LIMITS: MdHighlightLimits = {
  maxChars: 60_000,
  maxLines: 3_000,
  streamExplicitMaxChars: 16_000,
  streamExplicitMaxLines: 400,
  autoMaxChars: 6_000,
  autoSampleChars: 2_000,
  minRelevance: 6,
};

/** 移动端预算：无 64ms 渲染节流（40ms 滴漏），流式期统一保持纯文本以保 60fps 滑动与跟手。 */
export const MOBILE_MD_HL_LIMITS: MdHighlightLimits = {
  maxChars: 32_000,
  maxLines: 2_000,
  streamExplicitMaxChars: 0,
  streamExplicitMaxLines: 0,
  autoMaxChars: 3_000,
  autoSampleChars: 2_000,
  minRelevance: 6,
};

/**
 * 裸围栏两阶段自动识别的白名单语言子集：
 * 严格取桌面全量（192 门）与移动 `highlight.js/lib/common`（36 门）交集中的主流高信号语言，
 * 排除 `plaintext` / `markdown` / `shell` / `vbnet` / `php-template` / `wasm` 等易误判噪音语法，
 * 确保两端对同一裸块得出一致结果。
 */
export const AUTO_DETECT_LANGS: readonly string[] = [
  'typescript',
  'javascript',
  'python',
  'json',
  'bash',
  'sql',
  'yaml',
  'xml',
  'css',
  'go',
  'rust',
  'java',
  'cpp',
  'csharp',
  'diff',
  'ini',
];

/** 显式标明纯文本的标签：直接跳过高亮，且绝不转入 `highlightAuto`。 */
const PLAIN_TEXT_LANGS = new Set(['plaintext', 'text', 'txt', 'plain', 'none', 'nohighlight', 'raw']);

/**
 * Markdown 围栏语言常见别名补充表（补齐 `LANG_BY_EXT` 与 `highlight.js@11.11.1` 之间的真实缺口）。
 * 注意：11.11.1 已原生内置 `tsx` → `typescript` 与 `jsonc` → `json` 别名，此处只覆盖缺失写法；
 * `shell` 需结合正文是否含 `$ ` 提示符判定，不在静态表里一刀切。
 */
const MD_LANG_ALIASES: Record<string, string> = {
  py3: 'python',
  python3: 'python',
  py2: 'python',
  typescriptreact: 'typescript',
  javascriptreact: 'javascript',
  json5: 'json',
  'c#': 'cs',
  csharp: 'cs',
  'f#': 'fsharp',
  fs: 'fsharp',
  'objective-c': 'objectivec',
  objc: 'objectivec',
  'obj-c': 'objectivec',
  'vb.net': 'vbnet',
  svelte: 'xml',
  mdx: 'markdown',
  mdown: 'markdown',
  pwsh: 'powershell',
  conf: 'ini',
  cfg: 'ini',
  env: 'ini',
  dotenv: 'ini',
  fish: 'bash',
  docker: 'dockerfile',
  bat: 'dos',
  cmd: 'dos',
};

/** 真实 Shell Session 提示符行（如 `$ npm test`、`user@host:~$ ls`）；刻意不把 `#` 算作提示符，避免误伤 bash 注释。 */
const SHELL_PROMPT_LINE_RE = /^\s{0,3}(?:[/~\w.-]*@[\w.-]+[:~/\w.-]*)?\$\s+\S/m;

/** 剥离 `language-` 后的 info-string 尾随元数据分隔符（保留 `+` `#` `.` `-` `_` 以保护 `c++`/`c#`/`vb.net`）。 */
const LANG_META_SPLIT_RE = /[\s|:,{?;[\]]/;

const TAG_RE = /<\/?[^>]*>/g;
const OPEN_SPAN_RE = /^<span\s+class="[^"<>]+">$/;
const ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#x27;': "'",
  '&#39;': "'",
};
const ENTITY_RE = /&(amp|lt|gt|quot|#x27|#39);/g;

/** 框线 / 块元素字符（ASCII 示意图 / 面板线框）：裸围栏命中时一律禁止自动识别染色。 */
const MONO_GLYPH_RE = /[\u2500-\u259F\u2800-\u28FF]/;

/**
 * 裸围栏「示意图 / 表格列对齐」守卫：
 * 与 `mdFence.isAlignmentDependent` 的区别在于不把行首缩进（2/4 空格）当对齐列，
 * 仅拦截含框线字符或 ≥2 行内部列间隙（`\S {2,}\S`）的 ASCII 图与对齐日志。
 */
function isBareDiagramOrColumnar(body: string): boolean {
  if (MONO_GLYPH_RE.test(body)) return true;
  let colAligned = 0;
  for (const line of body.split('\n')) {
    if (/\S {2,}\S/.test(line) && ++colAligned >= 2) return true;
  }
  return false;
}

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function extractSample(code: string, maxChars: number): string {
  if (code.length <= maxChars) return code;
  const head = code.slice(0, maxChars);
  const lastNewline = head.lastIndexOf('\n');
  return lastNewline > maxChars * 0.4 ? head.slice(0, lastNewline) : head;
}

/**
 * 纵深校验高亮 HTML：
 *  1. 只允许平衡的 `<span class="...">` 与 `</span>`，绝不放行任何其它 HTML 标签或属性；
 *  2. 单趟反转义后的纯文本必须与原文逐字符完全相等（防链式 replace 二次解码及文本失真）。
 */
function verifyHighlightedHtml(html: string, expectedSourceText: string): boolean {
  let depth = 0;
  let m: RegExpExecArray | null;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(html)) !== null) {
    const tag = m[0];
    if (tag === '</span>') {
      depth--;
      if (depth < 0) return false;
    } else if (OPEN_SPAN_RE.test(tag)) {
      depth++;
    } else {
      return false;
    }
  }
  if (depth !== 0) return false;
  const stripped = html.replace(TAG_RE, '');
  if (stripped.includes('<') || stripped.includes('>')) return false;
  const plain = stripped.replace(ENTITY_RE, (entity) => ENTITY_MAP[entity] ?? entity);
  return plain === expectedSourceText;
}

/**
 * 从 `code` 元素的 `className` 解析围栏语言 ID。
 *  - 先按空白分词找首个以 `language-` 开头的 token（避免误匹配 `my-language-foo`）；
 *  - 再剥离 `:path` / `{1,3}` / `?meta` 等附加参数，同时保留 `c++` / `c#` / `objective-c` / `vb.net`。
 */
export function parseFenceLang(className: unknown): string {
  if (typeof className !== 'string' || !className) return '';
  const tokens = className.trim().split(/\s+/);
  for (const token of tokens) {
    if (!token.startsWith('language-')) continue;
    const raw = token.slice('language-'.length);
    const head = raw.split(LANG_META_SPLIT_RE, 1)[0] ?? '';
    return head.trim();
  }
  return '';
}

/**
 * 将 Markdown 围栏语言标识归一为 highlight.js 语言 ID。
 *  - 显式纯文本标签（`text` / `plaintext` / `txt` 等）或空标签返回 `null`；
 *  - `shell` 在 11.11.1 中为 Shell Session 语法（无 `$ ` 提示符时整块不着色），故无提示符行时归并至 `bash`；
 *  - 未知显式标签原样返回小写形式，交由调用方检查 `getLanguage()` 后按纯文本回退。
 */
export function normalizeMdCodeLang(rawLang: string, sourceText?: string): string | null {
  const key = rawLang.trim().toLowerCase();
  if (!key || PLAIN_TEXT_LANGS.has(key)) return null;
  if (key === 'shell') {
    return sourceText && SHELL_PROMPT_LINE_RE.test(sourceText) ? 'shell' : 'bash';
  }
  return MD_LANG_ALIASES[key] ?? LANG_BY_EXT[key] ?? key;
}

function resolveLangCandidates(rawLower: string, sourceText: string): string[] {
  const primary = normalizeMdCodeLang(rawLower, sourceText);
  if (!primary) return [];
  // properties 在桌面全量包有原生 grammar，而移动 common 缺失 → 优先 properties，缺失时回落 ini。
  if (primary === 'properties') return ['properties', 'ini'];
  if (primary !== rawLower) return [primary];
  return [primary];
}

/**
 * 对围栏代码文本执行安全高亮（双端统一入口）。
 *
 * 注意：`sourceText` 必须保留原始末尾换行（若有），保证与 DOM `pre.textContent` 逐字节一致；
 * `rawText`（去掉末尾单个换行）仅用于空白判定与对齐守卫。
 */
export function highlightMdCode(
  sourceText: string,
  rawLang: string,
  hljs: HighlighterLike,
  options: MdHighlightOptions,
): MdHighlightResult {
  const rawText = sourceText.replace(/\n$/, '');
  if (!rawText.trim()) return { html: null, detectedLang: null };

  const { limits, streaming = false } = options;
  const lineCount = countLines(sourceText);
  if (sourceText.length > limits.maxChars || lineCount > limits.maxLines) {
    return { html: null, detectedLang: null };
  }

  const rawLower = rawLang.trim().toLowerCase();
  if (rawLower !== '') {
    if (PLAIN_TEXT_LANGS.has(rawLower)) return { html: null, detectedLang: null };
    if (
      streaming &&
      (limits.streamExplicitMaxChars <= 0 ||
        sourceText.length > limits.streamExplicitMaxChars ||
        lineCount > limits.streamExplicitMaxLines)
    ) {
      return { html: null, detectedLang: null };
    }

    const candidates = resolveLangCandidates(rawLower, sourceText);
    const targetLang = candidates.find((lang) => Boolean(hljs.getLanguage(lang)));
    if (!targetLang) return { html: null, detectedLang: null };

    try {
      const res = hljs.highlight(sourceText, { language: targetLang, ignoreIllegals: true });
      if (!verifyHighlightedHtml(res.value, sourceText)) return { html: null, detectedLang: null };
      return { html: res.value, detectedLang: targetLang };
    } catch {
      return { html: null, detectedLang: null };
    }
  }

  // 裸围栏（无语言标签）：严格门控两阶段自动识别。
  if (streaming || !hljs.highlightAuto) return { html: null, detectedLang: null };
  if (sourceText.length > limits.autoMaxChars) return { html: null, detectedLang: null };
  if (isBareDiagramOrColumnar(rawText)) return { html: null, detectedLang: null };

  const subset = AUTO_DETECT_LANGS.filter((lang) => Boolean(hljs.getLanguage(lang)));
  if (subset.length === 0) return { html: null, detectedLang: null };

  try {
    const sample = extractSample(sourceText, limits.autoSampleChars);
    const autoRes = hljs.highlightAuto(sample, subset);
    const detected = autoRes.language?.toLowerCase() ?? '';
    const relevance = autoRes.relevance ?? 0;
    if (!detected || detected === 'plaintext' || relevance < limits.minRelevance) {
      return { html: null, detectedLang: null };
    }
    const finalHtml =
      sample === sourceText
        ? autoRes.value
        : hljs.highlight(sourceText, { language: detected, ignoreIllegals: true }).value;
    if (!verifyHighlightedHtml(finalHtml, sourceText)) return { html: null, detectedLang: null };
    return { html: finalHtml, detectedLang: detected };
  } catch {
    return { html: null, detectedLang: null };
  }
}
