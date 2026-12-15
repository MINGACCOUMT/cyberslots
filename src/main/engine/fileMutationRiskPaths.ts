/**
 * fileMutationRiskPaths — shell / Python / Node 写路径提取纯函数叶模块。
 *
 * 从 fileMutationRisk 拆出以守住单文件体量预算；对上层只暴露与原先相同的
 * `commandMayWrite` / `shellNamedPaths` / `shellPathMatches` 口径。
 */

import { pathOpsForPaths } from '../util/pathFlavor';

/** 明确只读、无写信号时返回 false 的基础命令。 */
const READ_ONLY_BASE_COMMANDS = new Set([
  'cd', 'ls', 'dir', 'cat', 'type', 'head', 'tail', 'grep', 'rg', 'find', 'pwd',
  'which', 'where', 'whoami', 'echo', 'printf', 'wc', 'sort', 'uniq', 'diff',
  'stat', 'file', 'du', 'df',
]);

/** 只要出现即视为可能写盘的基础命令（未知命令同样保守视为可能写）。 */
const WRITE_BASE_COMMANDS = new Set([
  'rm', 'mv', 'cp', 'install', 'ln', 'touch', 'mkdir', 'truncate', 'dd',
  'chmod', 'chown', 'tee', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'cargo',
  'make', 'python', 'python3', 'node', 'deno', 'prettier', 'eslint', 'biome',
  'rustfmt', 'gofmt', 'black', 'ruff', 'clang-format', 'dotnet', 'swiftformat',
]);

/** git 的只读子命令（其余子命令 + 无子命令 = 保守视为可能写）。 */
const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'blame',
  'describe', 'remote',
]);

/** find 的「会执行外部命令/删除」参数：出现即视为可能写盘。 */
const FIND_EXEC_FLAGS = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir']);

/** sed/perl 的原地改写参数（-i / -i.bak / -pi / --in-place）。 */
const IN_PLACE_FLAG_RE = /^(?:-[A-Za-z]*i[A-Za-z.]*|--in-place(?:=.*)?)$/;

/** shell 串联符（同时也是片段分隔符）。 */
const SEGMENT_OPERATORS = new Set(['|', ';', '&']);

/** 词法切分：剥引号，把重定向/管道/串联符切成独立 token（不做变量展开）。 */
function tokenizeShell(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  const flush = (): void => {
    if (cur.length > 0) {
      out.push(cur);
      cur = '';
    }
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      flush();
      out.push(';');
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flush();
      continue;
    }
    if (ch === '>') {
      flush();
      if (command[i + 1] === '>') {
        out.push('>>');
        i += 1;
      } else {
        out.push('>');
      }
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&') {
      flush();
      // `&&` / `||` 折叠为一个片段分隔符（语义上仍是「下一条命令」）。
      if (command[i + 1] === ch) i += 1;
      out.push(ch);
      continue;
    }
    cur += ch;
  }
  flush();
  return out;
}

/** token → 以串联符为界的命令片段。 */
function shellSegments(tokens: string[]): string[][] {
  const segments: string[][] = [];
  let cur: string[] = [];
  for (const token of tokens) {
    if (SEGMENT_OPERATORS.has(token)) {
      if (cur.length > 0) segments.push(cur);
      cur = [];
      continue;
    }
    cur.push(token);
  }
  if (cur.length > 0) segments.push(cur);
  return segments;
}

/** 片段的基础命令 + 其后的 token（跳过 `FOO=bar` 环境变量前缀）。 */
function baseCommand(segment: string[]): { base: string; rest: string[] } | null {
  let i = 0;
  while (i < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[i]!)) i += 1;
  if (i >= segment.length) return null;
  return { base: segment[i]!.toLowerCase(), rest: segment.slice(i + 1) };
}

/** git 子命令（跳过 `-C <path>` / `-c <kv>` 等带参全局选项）。 */
function gitSubcommand(rest: string[]): string | null {
  const takesArg = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (SEGMENT_OPERATORS.has(token) || token === '>' || token === '>>') return null;
    if (takesArg.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return token.toLowerCase();
  }
  return null;
}

/** 非 shell 解释器宿主：其引号 heredoc 正文只喂脚本解析、不喂 shell 词法切分。 */
const NON_SHELL_HEREDOC_HOSTS = new Set(['cat', 'python', 'python3', 'node', 'nodejs']);

const HEREDOC_QUOTED_RE = /(?<!<)<<(-?)\s*(?:'([^'\n]+)'|"([^"\n]+)")/g;

function heredocHostWord(line: string, markerIndex: number): string | undefined {
  // 复合命令行（mkdir && cat ... ｜ cd && python3 ...）取 heredoc 标记前最后一个命令片段
  const beforeMarker = line.slice(0, markerIndex).trim();
  const segments = beforeMarker.split(/(?:&&|\|\||[;|])/);
  let rest = (segments[segments.length - 1] ?? '').trim();
  while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/.test(rest)) rest = rest.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, '');
  const word = rest.trimStart().split(/\s+/, 1)[0];
  if (!word) return undefined;
  const base = word.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (NON_SHELL_HEREDOC_HOSTS.has(base) || /^python3(?:\.\d+)?$/.test(base)) return base;
  return undefined;
}

/**
 * 剥离非 shell 解释器（cat/python/node）的引号 heredoc 正文，保留首行重定向与
 * 后续命令，避免正文内嵌代码的 `>` 干扰 shell 词法切分；`bash`/`sh`/`zsh`
 * 等 shell 解释器的 heredoc 维持原样供 shell 切分发现真实写命令。
 */
export function stripNonShellHeredocBodies(command: string): string {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const markers = [...line.matchAll(HEREDOC_QUOTED_RE)];
    if (markers.length === 0 || !heredocHostWord(line, markers[0]!.index ?? 0)) {
      out.push(line);
      i += 1;
      continue;
    }
    let cleaned = line;
    for (let j = markers.length - 1; j >= 0; j -= 1) {
      const marker = markers[j]!;
      cleaned = cleaned.slice(0, marker.index) + cleaned.slice(marker.index! + marker[0].length);
    }
    out.push(cleaned);
    i += 1;
    for (const marker of markers) {
      const stripTabs = marker[1] === '-';
      const tag = marker[2] ?? marker[3] ?? '';
      while (i < lines.length) {
        const bodyLine = stripTabs ? lines[i]!.replace(/^\t+/, '') : lines[i]!;
        i += 1;
        if (bodyLine === tag || bodyLine.trimEnd() === tag) break;
      }
    }
  }
  return out.join('\n');
}

/**
 * 该 shell 命令是否可能写工作区文件。
 *
 * 判定顺序：出现重定向（`>` / `>>`）→ 可能写；逐片段看基础命令：
 * 明确只读白名单（find 额外检查 -delete/-exec；sed/perl 额外检查 -i）→ 只读；
 * 写类命令/未知命令 → 可能写。整条命令都只读才返回 false。
 */
export function commandMayWrite(command: string): boolean {
  const trimmed = stripNonShellHeredocBodies(command).trim();
  if (!trimmed) return false;
  const tokens = tokenizeShell(trimmed);
  if (tokens.some((token) => token === '>' || token === '>>')) return true;
  for (const segment of shellSegments(tokens)) {
    const parsed = baseCommand(segment);
    if (!parsed) continue;
    const { base, rest } = parsed;
    if (base === 'git') {
      const sub = gitSubcommand(rest);
      if (sub === null) return true;
      if (sub === 'config') {
        const idx = rest.findIndex((token) => token.toLowerCase() === 'config');
        const after = idx >= 0 ? rest.slice(idx + 1) : [];
        if (!after.includes('--get')) return true;
        continue;
      }
      if (!GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
      continue;
    }
    if (WRITE_BASE_COMMANDS.has(base)) return true;
    if (base === 'sed' || base === 'perl') {
      if (rest.some((token) => IN_PLACE_FLAG_RE.test(token))) return true;
      continue; // 无 -i = 输出到 stdout，只读
    }
    if (base === 'find') {
      if (rest.some((token) => FIND_EXEC_FLAGS.has(token))) return true;
      continue;
    }
    if (!READ_ONLY_BASE_COMMANDS.has(base)) return true; // 未知命令保守按可能写
  }
  return false;
}

/** 会以「尾随参数即路径」形态出现的基础命令（tee 在前置分支单独处理）。 */
const FILE_ARG_COMMANDS = new Set(['rm', 'mv', 'cp', 'install', 'ln', 'touch', 'mkdir', 'truncate']);

/** 这些命令的带参选项：跳过其后一个 token（它不是路径）。 */
const OPTION_ARG_FLAGS: Record<string, Set<string>> = {
  touch: new Set(['-d', '-t', '-r', '--date', '--reference']),
  install: new Set(['-m', '-o', '-g', '-t', '--mode', '--owner', '--group', '--target-directory']),
  mkdir: new Set(['-m', '--mode']),
  truncate: new Set(['-s', '--size']),
  cp: new Set(['-t', '--target-directory', '-S', '--suffix']),
  mv: new Set(['-t', '--target-directory', '-S', '--suffix']),
  ln: new Set(['-t', '--target-directory', '-S', '--suffix']),
};

/** 格式化/检查工具（尾随的「像路径」参数才是被写的文件）。 */
const FORMATTER_COMMANDS = new Set([
  'prettier', 'eslint', 'biome', 'rustfmt', 'gofmt', 'black', 'ruff',
  'clang-format', 'swiftformat', 'dotnet',
]);

/** 格式化器自身的子命令（不是路径）。 */
const FORMATTER_SUBCOMMANDS = new Set(['check', 'format', 'lint', 'ci', 'fix', 'analyze', 'rule', 'config', 'clean', 'version']);

function isOperatorToken(token: string): boolean {
  return token === '>' || token === '>>' || SEGMENT_OPERATORS.has(token);
}

function isFlagToken(token: string): boolean {
  return token.startsWith('-') && token !== '-';
}

/** 形如 fd 编号的 token（`2` / `&1`）：`2>file` 里的 `2` 不是路径。 */
function isFdToken(token: string): boolean {
  return /^\d+$/.test(token) || /^&\d+$/.test(token);
}

/** 路径形态判定。allowBare = 文件命令的参数即使没有分隔符/扩展名也当路径（`rm foo`）。 */
function isPathLikeToken(token: string, allowBare: boolean): boolean {
  if (!token || token === '-' || isOperatorToken(token) || isFlagToken(token) || isFdToken(token)) return false;
  if (token.startsWith('&')) return false;
  if (allowBare) return true;
  return (
    token === '.' ||
    token === '..' ||
    token.startsWith('/') ||
    token.startsWith('./') ||
    token.startsWith('../') ||
    token.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(token) ||
    token.includes('/') ||
    token.includes('\\') ||
    token.includes('.')
  );
}

function pythonWritesVariable(body: string, variable: string): boolean {
  const escaped = variable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`open\\(\\s*${escaped}\\s*,\\s*(['"])([wax]\\+?)\\1`).test(body) ||
    new RegExp(`${escaped}\\.(?:write_text|write_bytes|unlink)\\(`).test(body) ||
    new RegExp(`Path\\(\\s*${escaped}\\s*\\)\\.(?:write_text|write_bytes|unlink)\\(`).test(body) ||
    new RegExp(`os\\.remove\\(\\s*${escaped}\\s*\\)`).test(body) ||
    new RegExp(`(?:pathlib\\.)?Path\\(\\s*${escaped}\\s*\\)\\.(?:write_text|write_bytes|unlink)\\(`).test(body);
}

function joinPathLiteral(base: string, tail?: string): string {
  if (!tail) return base;
  return `${base.replace(/[\\/]+$/, '')}/${tail.replace(/^[\\/]+/, '')}`;
}

function pythonNamedPaths(command: string, add: (token: string | undefined, allowBare: boolean) => void): void {
  type PyBinding = { index: number; end: number; variable: string; value: string };
  const bindings: PyBinding[] = [];
  const stringAssignment = /(?:^|\n|;)\s*([A-Za-z_]\w*)\s*=\s*(['"])([^'"\n]+)\2/g;
  for (const match of command.matchAll(stringAssignment)) {
    bindings.push({
      index: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      variable: match[1]!,
      value: match[3]!,
    });
  }
  const pathAssignment =
    /(?:^|\n|;)\s*([A-Za-z_]\w*)\s*=\s*\(?\s*(?:pathlib\.)?Path\(\s*(['"])([^'"\n]+)\2\s*\)(?:\s*\/\s*(['"])([^'"\n]+)\4)?\s*\)?/g;
  for (const match of command.matchAll(pathAssignment)) {
    bindings.push({
      index: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      variable: match[1]!,
      value: joinPathLiteral(match[3]!, match[5]),
    });
  }
  bindings.sort((a, b) => a.index - b.index);
  for (let i = 0; i < bindings.length; i += 1) {
    const binding = bindings[i]!;
    let end = command.length;
    for (let j = i + 1; j < bindings.length; j += 1) {
      if (bindings[j]!.variable === binding.variable) {
        end = bindings[j]!.index;
        break;
      }
    }
    const body = command.slice(binding.end, end);
    if (pythonWritesVariable(body, binding.variable)) add(binding.value, false);
  }
  const definitions = /(?:^|\n|;)\s*def\s+([A-Za-z_]\w*)\s*\(\s*([A-Za-z_]\w*)[^)]*\)\s*:/g;
  const definitionMatches = [...command.matchAll(definitions)];
  for (let i = 0; i < definitionMatches.length; i += 1) {
    const match = definitionMatches[i]!;
    const name = match[1]!;
    const parameter = match[2]!;
    const start = (match.index ?? 0) + match[0].length;
    const end = definitionMatches[i + 1]?.index ?? command.length;
    const body = command.slice(start, end);
    if (!pythonWritesVariable(body, parameter)) continue;
    const call = new RegExp(`${name}\\(\\s*(['"])([^'"\\n]+)\\1\\s*,`, 'g');
    for (const invocation of command.matchAll(call)) add(invocation[2], false);
  }
  const loops = /(?:^|\n|;)\s*for\s+([A-Za-z_]\w*)\s+in\s+\[([^\]\n]+)\]\s*:/g;
  const loopMatches = [...command.matchAll(loops)];
  for (let i = 0; i < loopMatches.length; i += 1) {
    const match = loopMatches[i]!;
    const variable = match[1]!;
    const start = (match.index ?? 0) + match[0].length;
    const end = loopMatches[i + 1]?.index ?? command.length;
    const body = command.slice(start, end);
    if (!pythonWritesVariable(body, variable)) continue;
    const literal = /(['"])([^'"\n]+)\1/g;
    for (const item of match[2]!.matchAll(literal)) add(item[2], false);
  }
  const collectionLoops = /(?:^|\n|;)\s*for\s+([A-Za-z_]\w*)(?:\s*,\s*[A-Za-z_]\w*)*\s+in\s+([A-Za-z_]\w*)(\.items\(\))?\s*:/g;
  for (const match of command.matchAll(collectionLoops)) {
    const variable = match[1]!;
    const collection = match[2]!;
    const start = (match.index ?? 0) + match[0].length;
    if (!pythonWritesVariable(command.slice(start), variable)) continue;
    const assignment = new RegExp(`${collection}\\s*=\\s*`, 'g');
    let assignedAt = -1;
    for (const candidate of command.matchAll(assignment)) {
      if ((candidate.index ?? 0) >= (match.index ?? 0)) break;
      assignedAt = candidate.index ?? -1;
    }
    if (assignedAt < 0) continue;
    const literal = command.slice(assignedAt, match.index);
    if (match[3]) {
      const key = /(?:^|\n|;)\s*(['"])([^'"\n]+)\1\s*:/g;
      for (const item of literal.matchAll(key)) add(item[2], false);
    } else {
      const item = /(['"])([^'"\n]+)\1/g;
      for (const value of literal.matchAll(item)) add(value[2], false);
    }
  }
  const globLoops = /(?:^|\n|;)\s*for\s+([A-Za-z_]\w*)\s+in\s+Path\(\s*(['"])([^'"\n]+)\2\s*\)\.(r?glob)\(\s*(['"])([^'"\n]+)\5\s*\)\s*:/g;
  const globMatches = [...command.matchAll(globLoops)];
  for (let i = 0; i < globMatches.length; i += 1) {
    const match = globMatches[i]!;
    const variable = match[1]!;
    const start = (match.index ?? 0) + match[0].length;
    const end = globMatches[i + 1]?.index ?? command.length;
    if (!pythonWritesVariable(command.slice(start, end), variable)) continue;
    const base = match[3]!.replace(/[\\/]+$/, '');
    const prefix = base === '.' ? '' : `${base}/`;
    add(`${prefix}${match[4] === 'rglob' ? '**/' : ''}${match[6]}`, false);
  }
  const direct = /open\(\s*(['"])([^'"\n]+)\1\s*,\s*(['"])([wax]\+?)\3/g;
  for (const match of command.matchAll(direct)) add(match[2], false);
  const directPath =
    /\(?\s*(?:pathlib\.)?Path\(\s*(['"])([^'"\n]+)\1\s*\)(?:\s*\/\s*(['"])([^'"\n]+)\3)?\s*\)?\s*(?:\.\s*(?:write_text|write_bytes|unlink)\s*\(|,\s*(['"])[wax]\+?\5)/g;
  for (const match of command.matchAll(directPath)) {
    add(joinPathLiteral(match[2]!, match[4]), false);
  }
  const directOpenPath =
    /open\(\s*\(?\s*(?:pathlib\.)?Path\(\s*(['"])([^'"\n]+)\1\s*\)(?:\s*\/\s*(['"])([^'"\n]+)\3)?\s*\)?\s*,\s*(['"])[wax]\+?\5/g;
  for (const match of command.matchAll(directOpenPath)) {
    add(joinPathLiteral(match[2]!, match[4]), false);
  }
  const directRemove = /os\.remove\(\s*(['"])([^'"\n]+)\1\s*\)/g;
  for (const match of command.matchAll(directRemove)) add(match[2], false);
}

// ---------------------------------------------------------------------------
// Node 写盘调用：仅识别显式 write/append/rm/unlink/rename（不认 read 路径）。
// ---------------------------------------------------------------------------

function stripMatchingQuotes(raw: string): string | undefined {
  const text = raw.trim();
  const quote = text[0];
  if ((quote !== '"' && quote !== "'") || text.length < 2) return undefined;
  const end = text.lastIndexOf(quote);
  if (end <= 0) return undefined;
  const inner = text.slice(1, end);
  return inner.includes('\n') ? undefined : inner;
}

function resolveNodePathExpr(
  raw: string,
  position: number,
  bindings: Array<{ index: number; name: string; value: string }>,
  depth = 0,
): string | undefined {
  if (depth > 4) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  const literal = stripMatchingQuotes(text);
  if (literal !== undefined) return literal;
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    let value: string | undefined;
    for (const binding of bindings) {
      if (binding.index >= position) break;
      if (binding.name === text) value = binding.value;
    }
    if (value === undefined) return undefined;
    return resolveNodePathExpr(value, position, bindings, depth + 1);
  }
  const join = /^(?:path\.)?(?:join|resolve)\(\s*(.*)\s*\)$/.exec(text);
  if (join) {
    const parts: string[] = [];
    for (const arg of join[1]!.split(',')) {
      const resolved = resolveNodePathExpr(arg, position, bindings, depth + 1);
      if (resolved === undefined) return undefined;
      parts.push(resolved);
    }
    return parts.join('/');
  }
  if (text.includes('+')) {
    let out = '';
    for (const part of text.split('+')) {
      const resolved = resolveNodePathExpr(part, position, bindings, depth + 1);
      if (resolved === undefined) return undefined;
      out += resolved;
    }
    return out;
  }
  return undefined;
}

function splitNodeCallArgs(raw: string): string[] {
  const args: string[] = [];
  let cur = '';
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      cur += ch;
      if (ch === '\\') {
        if (i + 1 < raw.length) cur += raw[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

function nodeCallArgsAt(command: string, openParen: number): string[] | undefined {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = openParen; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return splitNodeCallArgs(command.slice(openParen + 1, i));
    }
  }
  return undefined;
}

function nodeNamedPaths(command: string, add: (token: string | undefined, allowBare: boolean) => void): void {
  if (!/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|renameSync)\b|\bfs\.promises\.(?:writeFile|appendFile|rm|unlink|rename)\b|\b(?:rm|unlink|rename)\(/.test(command)) {
    return;
  }
  const bindings: Array<{ index: number; name: string; value: string }> = [];
  const bindingRe = /(?:^|[;\n]\s*)(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"\n]+)\2/g;
  for (const match of command.matchAll(bindingRe)) {
    bindings.push({
      index: match.index ?? 0,
      name: match[1]!,
      value: `${match[2]}${match[3]}${match[2]}`,
    });
  }
  const joinBindingRe =
    /(?:^|[;\n]\s*)(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(path\.(?:join|resolve)\([^;\n]*\))/g;
  for (const match of command.matchAll(joinBindingRe)) {
    bindings.push({
      index: match.index ?? 0,
      name: match[1]!,
      value: match[2]!,
    });
  }
  bindings.sort((a, b) => a.index - b.index);
  const callRe = /\b(writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|renameSync|rm|unlink|rename)\s*\(/g;
  for (const match of command.matchAll(callRe)) {
    const name = match[1]!;
    const openParen = (match.index ?? 0) + match[0].length - 1;
    const args = nodeCallArgsAt(command, openParen);
    if (!args || args.length === 0) continue;
    const resolvedFirst = resolveNodePathExpr(args[0]!, match.index ?? 0, bindings);
    if (resolvedFirst === undefined) continue;
    add(resolvedFirst, true);
    if (name === 'renameSync' || name === 'rename') {
      if (args.length > 1) {
        const resolvedSecond = resolveNodePathExpr(args[1]!, match.index ?? 0, bindings);
        if (resolvedSecond !== undefined) add(resolvedSecond, true);
      }
    }
  }
}

function globRegExp(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!;
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          source += '(?:.*/)?';
          i += 2;
        } else {
          source += '.*';
          i += 1;
        }
      } else {
        source += '[^/]*';
      }
    } else {
      source += /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;
    }
  }
  return new RegExp(`^${source}$`);
}

export const FLAVOR_SEP_NORMALIZER: Record<string, (p: string) => string> = {
  '\\': (p) => p.replace(/\\/g, '/'),
  '/': (p) => p,
};

const FLAVOR_MATCH_NORMALIZER: Record<string, (p: string) => string> = {
  '\\': (p) => p.replace(/\\/g, '/').toLowerCase(),
  '/': (p) => p,
};

/** 具名文件、目录后代及受限 glob 的统一匹配；`.` 代表整棵工作树。Windows 路径语义下同时折叠分隔符与大小写。 */
export function shellPathMatches(named: ReadonlySet<string>, rel: string, root = ''): boolean {
  const foldMatch = FLAVOR_MATCH_NORMALIZER[pathOpsForPaths(root).sep]!;
  const normalizedRel = foldMatch(rel).replace(/^\.\//, '');
  for (const raw of named) {
    const pattern = foldMatch(raw).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!pattern || pattern === '.') return true;
    if (pattern.includes('*')) {
      if (globRegExp(pattern).test(normalizedRel)) return true;
    } else if (normalizedRel === pattern || normalizedRel.startsWith(`${pattern}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 从 shell 命令里提取「被点名的路径」（相对/绝对原样返回，引号已剥）。
 *
 * 覆盖：`>` / `>>` 目标、tee 参数、`sed -i` / `perl -i` 的文件参数、
 * rm/mv/cp/install/ln/touch/mkdir/truncate 的尾随参数、格式化器尾随路径、
 * Python `open()`/`Path` 写调用的直接与变量绑定路径、Node 显式写盘调用。
 * 没有路径形态的 token 时返回 []。
 */
export function shellNamedPaths(command: string): string[] {
  const tokens = tokenizeShell(stripNonShellHeredocBodies(command));
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (token: string | undefined, allowBare: boolean): void => {
    if (token === undefined || !isPathLikeToken(token, allowBare) || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  pythonNamedPaths(command, add);
  nodeNamedPaths(command, add);
  for (const segment of shellSegments(tokens)) {
    // 重定向目标：`>` / `>>` 后的第一个 token。
    for (let i = 0; i < segment.length - 1; i++) {
      if (segment[i] === '>' || segment[i] === '>>') add(segment[i + 1], true);
    }
    const parsed = baseCommand(segment);
    if (!parsed) continue;
    const { base, rest } = parsed;
    if (base === 'tee') {
      for (const token of rest) add(token, true);
      continue;
    }
    if (base === 'sed' || base === 'perl') {
      if (!rest.some((token) => IN_PLACE_FLAG_RE.test(token))) continue;
      // 第一个位置参数是脚本/表达式（`s/a/b/`），其余才是文件。
      let skippedScript = false;
      for (const token of rest) {
        if (isOperatorToken(token) || isFlagToken(token) || isFdToken(token)) continue;
        if (!skippedScript) {
          skippedScript = true;
          continue;
        }
        add(token, true);
      }
      continue;
    }
    if (FILE_ARG_COMMANDS.has(base)) {
      const optionArgs = OPTION_ARG_FLAGS[base];
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i]!;
        if (isOperatorToken(token)) continue;
        if (optionArgs?.has(token)) {
          i += 1; // 跳过该选项的参数（模式/日期/目录等，不是被写文件）
          continue;
        }
        add(token, true);
      }
      continue;
    }
    if (FORMATTER_COMMANDS.has(base)) {
      // ruff/biome 有 check/format 等子命令，dotnet 只有 `dotnet format` 形态；
      // 子命令本身不是路径，其余只收「像路径」的 token（避免把 --write 的值臆造成路径）。
      const hasSubcommands = base === 'ruff' || base === 'biome' || base === 'dotnet';
      for (const token of rest) {
        if (hasSubcommands && FORMATTER_SUBCOMMANDS.has(token.toLowerCase())) continue;
        add(token, false);
      }
    }
  }
  return out;
}
