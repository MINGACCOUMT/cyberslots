/**
 * readOnlyPolicy — 只读侧聊分支的唯一纯函数策略叶模块（零适配器 / I/O 依赖）。
 *
 * 统一三件事，任何适配器都不得自建第二份：
 *  1. L3 辅助只读指令与 L2 拒止文案；
 *  2. 归一化工具动作模型（协议无关）；
 *  3. 「默认拒绝」的纯读白名单裁决器：未知 / 读写混合 / 写 / 执行 / 子代理 /
 *     计划退出 / 浏览器与桌面控制 / MCP / 未知工具一律拒绝，仅显式纯读动作放行。
 */

import { L } from '../i18n';

export const READONLY_SYSTEM_INSTRUCTION_ZH =
  '【只读问答分支】本会话是临时只读问答分支：只允许读取文件、代码搜索、目录列举、静态只读查询、纯读网络检索（WebFetch/WebSearch）、基于上下文问答与向用户提问。禁止一切文件创建/编辑/删除/重命名、非沙箱 Shell/命令执行、写型或独立子代理派发、浏览器/电脑控制、跨会话派发、外部 MCP 调用、计划实施、工作树写操作与文件级回退，也不要进入 Plan 工作流。若请求需要写入或有副作用操作，请明确说明只读限制，并基于已读取的信息直接用文字作答。';
export const READONLY_SYSTEM_INSTRUCTION_EN =
  '【Read-only Q&A branch】This session is a temporary read-only Q&A branch: you may only read files, search code, list directories, run static read-only queries, perform read-only web retrieval (WebFetch/WebSearch), answer from context, and ask the user questions. Do not create, edit, delete, or rename files; do not run shells/commands outside the sandbox; do not dispatch write or detached subagents; do not use browser/computer control or cross-session dispatch; do not call external MCP; do not implement plans, perform worktree write operations, or roll back files; do not enter any Plan workflow. If a request requires writes or side effects, state the read-only limit and answer in text from the information already read.';
export const READONLY_DENY_MESSAGE_ZH =
  '只读问答分支禁止执行该操作（写入/命令/子代理/计划实施/控制类工具等）。请基于已读取的信息直接用文字回答用户。';
export const READONLY_DENY_MESSAGE_EN =
  'The read-only Q&A branch forbids this operation (writes, commands, subagents, plan implementation, control tools, etc.). Answer the user in text from the information already read.';

/** 当前主进程界面语言对应的只读系统指令（随 mainLang 动态切换，不落盘）。 */
export function readOnlySystemInstruction(): string {
  return L(READONLY_SYSTEM_INSTRUCTION_ZH, READONLY_SYSTEM_INSTRUCTION_EN);
}

/** 当前主进程界面语言对应的只读拒绝文案。 */
export function readOnlyDenyMessage(): string {
  return L(READONLY_DENY_MESSAGE_ZH, READONLY_DENY_MESSAGE_EN);
}

/** 兼容旧导出（仅保留中文常量供既有测试/引用；生产路径必须调用 readOnlySystemInstruction）。 */
export const READONLY_SYSTEM_INSTRUCTION = READONLY_SYSTEM_INSTRUCTION_ZH;
export const READONLY_DENY_MESSAGE = READONLY_DENY_MESSAGE_ZH;

/** 归一化工具动作（协议无关）。 */
export type ReadOnlyToolAction =
  | 'read-file'
  | 'list-dir'
  | 'search'
  | 'lsp'
  | 'web-read'
  | 'ask-user'
  | 'write-file'
  | 'execute'
  | 'subagent'
  | 'plan-exit'
  | 'browser-control'
  | 'computer-control'
  | 'mcp'
  | 'unknown';

const READ_ONLY_ACTIONS: ReadonlySet<ReadOnlyToolAction> = new Set([
  'read-file',
  'list-dir',
  'search',
  'lsp',
  'web-read',
  'ask-user',
]);

const PURE_READ_TOOL_NAMES: Readonly<Record<string, ReadOnlyToolAction>> = {
  read: 'read-file',
  read_file: 'read-file',
  file_read: 'read-file',
  view_file: 'read-file',
  readfile: 'read-file',
  glob: 'search',
  grep: 'search',
  find: 'search',
  search: 'search',
  rg: 'search',
  ast_grep: 'search',
  ls: 'list-dir',
  list: 'list-dir',
  list_dir: 'list-dir',
  listdir: 'list-dir',
  lsp: 'lsp',
  ast_grep_search: 'search',
  webfetch: 'web-read',
  web_search: 'web-read',
  websearch: 'web-read',
  web_fetch: 'web-read',
  fetch: 'web-read',
  ask: 'ask-user',
  ask_user: 'ask-user',
  askuserquestion: 'ask-user',
  question: 'ask-user',
};

const WRITE_ACTIONS = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'patch',
  'ast_edit',
  'delete',
  'move',
  'rename',
]);
const EXECUTE_ACTIONS = new Set(['bash', 'shell', 'powershell', 'execute', 'eval', 'terminal', 'command', 'killbash', 'killshell']);
const SUBAGENT_ACTIONS = new Set(['task', 'agent', 'subagent', 'teamcreate', 'teamdelete']);
const PLAN_EXIT_ACTIONS = new Set(['exitplanmode', 'enterplanmode', 'todo_write', 'todowrite', 'taskcreate', 'taskupdate']);
const BROWSER_ACTIONS = new Set(['browser', 'browser_navigate', 'browser_click']);
const COMPUTER_ACTIONS = new Set(['computer', 'computer_use']);

/** 归一化任意引擎工具名 → 协议无关动作（未知一律 unknown）。 */
export function normalizeReadOnlyToolAction(toolName: string | undefined): ReadOnlyToolAction {
  const raw = (toolName ?? '').trim();
  if (!raw) return 'unknown';
  if (/^(?:mcp__|mcp:)/i.test(raw)) return 'mcp';
  const lower = raw.toLowerCase();
  const direct = PURE_READ_TOOL_NAMES[lower];
  if (direct) return direct;
  if (WRITE_ACTIONS.has(lower)) return 'write-file';
  if (EXECUTE_ACTIONS.has(lower)) return 'execute';
  if (SUBAGENT_ACTIONS.has(lower)) return 'subagent';
  if (PLAN_EXIT_ACTIONS.has(lower)) return 'plan-exit';
  if (BROWSER_ACTIONS.has(lower)) return 'browser-control';
  if (COMPUTER_ACTIONS.has(lower)) return 'computer-control';
  return 'unknown';
}

export interface ReadOnlyDecision {
  readonly allow: boolean;
  readonly action: ReadOnlyToolAction;
  readonly reason: string;
}

/** 只读白名单裁决器：默认拒绝，仅显式纯读动作放行。 */
export function decideReadOnlyTool(toolName: string | undefined): ReadOnlyDecision {
  const action = normalizeReadOnlyToolAction(toolName);
  const allow = READ_ONLY_ACTIONS.has(action);
  return {
    allow,
    action,
    reason: allow ? `read-only:${action}` : `denied:${action}`,
  };
}

/** 语义化只读 kind（ACP toolCall.kind 等协议提示）→ 动作。 */
const READ_ONLY_KIND_HINTS: Readonly<Record<string, ReadOnlyToolAction>> = {
  read: 'read-file',
  read_file: 'read-file',
  'read-file': 'read-file',
  list: 'list-dir',
  'list-dir': 'list-dir',
  search: 'search',
  grep: 'search',
  glob: 'search',
  find: 'search',
  lsp: 'lsp',
  fetch: 'web-read',
  webfetch: 'web-read',
  'web-read': 'web-read',
  web_search: 'web-read',
  ask: 'ask-user',
  ask_user: 'ask-user',
  ask_user_question: 'ask-user',
};

interface TitleAnalysis {
  readonly pureRead: ReadOnlyToolAction | undefined;
  readonly forbidden: ReadOnlyToolAction | undefined;
}

const TITLE_FORBIDDEN_ZH_RE = /删除|写入|编辑|修改文件|创建|新建|移动|重命名|执行|运行命令|终端|子代理|派发代理|进入计划|退出计划|实施计划|浏览器|电脑控制/;
const TITLE_PURE_READ_ZH_RE = /读取|查看|搜索|检索|查找|列出|目录列举|获取网页|网页检索|提问|询问/;

/** 标题里未收录进工具动作枚举、但语义明确是写/执行/控制的常见动词（出现即否决）。 */
const TITLE_FORBIDDEN_WORDS = new Set([
  'delete', 'remove', 'create', 'write', 'edit', 'modify', 'rename', 'move', 'copy', 'append',
  'overwrite', 'truncate', 'destroy', 'rm', 'mv', 'cp', 'touch', 'mkdir', 'rmdir', 'chmod', 'chown',
  'execute', 'run', 'exec', 'spawn', 'kill', 'terminate', 'install', 'uninstall', 'deploy', 'publish',
  'commit', 'push', 'pull', 'merge', 'rebase', 'reset', 'revert', 'patch', 'apply', 'upload', 'post',
  'put', 'command', 'shell', 'bash', 'powershell', 'cmd', 'terminal', 'subagent', 'agent', 'plan',
  'browser', 'computer', 'workflow', 'schedule', 'cron', 'worktree',
]);

/**
 * 分析自由文本标题：**不再取首词命中白名单**；必须扫描全部 token，
 * 任一写/执行/控制动作出现即否决，只有存在明确纯读动作且无写动作才可支持纯读。
 * 未知名词（文件名/路径/描述词）允许作为中性说明，不构成放行证据。
 */
function analyzeTitle(title: string): TitleAnalysis {
  if (TITLE_FORBIDDEN_ZH_RE.test(title)) {
    return { pureRead: undefined, forbidden: 'write-file' };
  }
  const tokens = title.match(/[A-Za-z_][A-Za-z0-9_-]*/g) ?? [];
  let pureRead: ReadOnlyToolAction | undefined;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (TITLE_FORBIDDEN_WORDS.has(lower)) {
      return { pureRead: undefined, forbidden: 'write-file' };
    }
    const action = normalizeReadOnlyToolAction(token);
    if (action === 'unknown') continue;
    if (!READ_ONLY_ACTIONS.has(action)) {
      return { pureRead: undefined, forbidden: action };
    }
    pureRead ??= action;
  }
  if (!pureRead && TITLE_PURE_READ_ZH_RE.test(title)) pureRead = 'read-file';
  return { pureRead, forbidden: undefined };
}

function kindDecision(kind: string): ReadOnlyDecision | undefined {
  if (!kind) return undefined;
  const key = kind.trim().toLowerCase();
  const hinted = READ_ONLY_KIND_HINTS[key];
  if (hinted) {
    return READ_ONLY_ACTIONS.has(hinted)
      ? { allow: true, action: hinted, reason: `read-only:${hinted}` }
      : { allow: false, action: hinted, reason: `denied:${hinted}` };
  }
  const normalized = normalizeReadOnlyToolAction(key);
  if (normalized === 'unknown') {
    return { allow: false, action: 'unknown', reason: 'denied:unknown-kind' };
  }
  return READ_ONLY_ACTIONS.has(normalized)
    ? { allow: true, action: normalized, reason: `read-only:${normalized}` }
    : { allow: false, action: normalized, reason: `denied:${normalized}` };
}

/**
 * 统一权限请求裁决（默认拒绝，多字段互证）：`toolName` / `kind` / `title`
 * 任一可信字段出现写、执行、控制或未知动作，或字段之间矛盾，立即拒绝；
 * 仅当所有有效证据都支持纯读且至少有一个纯读证据时放行。标题不再首词启发式。
 */
export function decideReadOnlyPermissionRequest(input: {
  toolName?: string | undefined;
  kind?: string | undefined;
  title?: string | undefined;
}): ReadOnlyDecision {
  let positive: ReadOnlyDecision | undefined;
  const toolName = (input.toolName ?? '').trim();
  if (toolName) {
    const named = decideReadOnlyTool(toolName);
    if (!named.allow) {
      return { allow: false, action: named.action, reason: `denied:tool-field:${named.reason}` };
    }
    positive = named;
  }
  const kind = (input.kind ?? '').trim();
  if (kind) {
    const kd = kindDecision(kind);
    if (kd && !kd.allow) return { allow: false, action: kd.action, reason: `denied:kind-field:${kd.reason}` };
    if (kd) positive ??= kd;
  }
  const title = (input.title ?? '').trim();
  if (title) {
    const analyzed = analyzeTitle(title);
    if (analyzed.forbidden) {
      return { allow: false, action: analyzed.forbidden, reason: `denied:title-field:${analyzed.forbidden}` };
    }
    if (!analyzed.pureRead) {
      return { allow: false, action: 'unknown', reason: 'denied:title-field:unverified' };
    }
    positive ??= { allow: true, action: analyzed.pureRead, reason: `read-only:${analyzed.pureRead}` };
  }
  if (!positive) return { allow: false, action: 'unknown', reason: 'denied:no-evidence' };
  return { allow: true, action: positive.action, reason: positive.reason };
}

export type ToolAction = ReadOnlyToolAction;

export function isReadOnlyToolAction(action: ReadOnlyToolAction): boolean {
  return READ_ONLY_ACTIONS.has(action);
}

export function isReadOnlyToolName(toolName: string | undefined): boolean {
  return decideReadOnlyTool(toolName).allow;
}

/** 日志摘要用的类别名（绝不携带文件内容 / 写入 payload / 完整路径）。 */
export function readOnlyToolCategory(toolName: string | undefined): string {
  return normalizeReadOnlyToolAction(toolName);
}

/** Claude 只读工具白名单（与 `--disallowedTools` 黑名单双层封堵）。 */
export const CLAUDE_READONLY_ALLOWED_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'AskUserQuestion',
] as const;

/** Claude 只读禁用内置工具清单（写 / 执行 / 子代理 / 计划 / 任务）。 */
export const CLAUDE_READONLY_DISALLOWED_TOOLS = [
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
  'PowerShell',
  'REPL',
  'Agent',
  'Task',
  'TeamCreate',
  'TeamDelete',
  'EnterPlanMode',
  'ExitPlanMode',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'KillShell',
  'KillBash',
] as const;

/** OMP 只读工具白名单（经 omp 19.6.0 实机探针核验：find/lsp 在 `--no-tools` 下不可用）。 */
export const OMP_READONLY_TOOLS = ['read', 'grep', 'glob', 'web_search', 'ask'] as const;

/** Pi 只读工具白名单（经 pi 1.10.0 实机探针核验）。 */
export const PI_READONLY_TOOLS = ['read', 'grep', 'find', 'ls'] as const;

/** 将工具名清单归一化为分类集合，供 attestation 校验（未知工具 → 'unknown' 触发 fail-closed）。 */
export function classifyReadOnlyToolList(toolNames: readonly string[]): {
  allowed: boolean;
  denied: string[];
} {
  const denied: string[] = [];
  for (const name of toolNames) {
    if (!isReadOnlyToolName(name)) denied.push(readOnlyToolCategory(name));
  }
  return { allowed: denied.length === 0, denied };
}
