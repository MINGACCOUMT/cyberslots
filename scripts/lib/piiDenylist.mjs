/**
 * piiDenylist — 本地特殊词隐私黑名单（严格留在 .gitignore，永不入库、永不回显原文）。
 *
 * 设计要点：
 *   1. 默认落点：`<主仓根>/.dev/pii-denylist.local.txt`（通过 `git rev-parse --git-common-dir`
 *      自动跨 linked worktree 共享，隔离工作树同样生效）；也支持 `CS_PII_DENYLIST=<路径>` 显式指定。
 *   2. 严格防误提交：`.gitignore` 屏蔽常规 add，`isForbiddenDenylistPath()` 与
 *      `verify-tracked-artifacts` 在暂存/提交/推送/CI 四层均硬拦截（即便 `git add -f`）。
 *   3. 零回显：任何错误提示、命中报告、JSON 输出均绝不回显黑名单词本身，仅报规则行号与命中长度。
 *   4. fail-closed：黑名单文件存在但不可读 / 语法非法（空正则、匹配空串、词过短）、或显式指定
 *      `CS_PII_DENYLIST` 路径不存在时，一律硬阻断而非静默跳过。
 *
 * 语法（UTF-8，每行一条，空行与 `#` 开头注释忽略）：
 *   <词>         默认：不区分大小写的子串匹配（适合中文姓名、用户名、域名、代号、路径段，至少 2 字符）
 *   exact:<词>   区分大小写的子串匹配（至少 2 字符）
 *   word:<词>    不区分大小写的 ASCII 词边界匹配（适合短英文词，至少 2 字符）
 *   re:<正则>    自定义正则（`giu` 标志，禁止可匹配空串的正则）
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_DENYLIST_REL = '.dev/pii-denylist.local.txt';

/** 任何位置命中的本地黑名单文件名形态：一律禁止进入 git 索引/提交/推送。 */
const FORBIDDEN_DENYLIST_PATH_RES = [
  /(?:^|\/)\.dev\/pii-denylist/iu,
  /(?:^|\/)\.pii-denylist/iu,
  /(?:^|\/)pii-denylist\.local/iu,
];

export const DENYLIST_TEMPLATE = `# 本地隐私特殊词黑名单（严格处于 .gitignore，严禁提交进 git；钩子与 CI 均会强制拦截）
#
# 使用方法：每行填写一个你绝不允许出现在代码、文档、测试、文件名、提交信息或 git 作者里的词。
# 命中时终端只会显示「本地黑名单 #L<行号>」，绝不会回显敏感词原文。
#
# 语法说明（空行与 # 开头行自动忽略）：
#   某敏感词          默认：不区分大小写的子串匹配（支持中文/英文/域名/路径段/代号，至少 2 字符）
#   exact:AbCd        区分大小写的子串匹配（适合短缩写，至少 2 字符）
#   word:shortname    不区分大小写的 ASCII 词边界匹配（避免误伤长单词内部，至少 2 字符）
#   re:secret_[0-9]+  自定义正则（giu 标志，禁止匹配空串）
#
# 示例（去掉行首 # 生效，请替换为你自己的真实词）：
# your_real_username
# 你的真实姓名
# internal.private-domain.example
# exact:MySecretCode
# word:myhandle
`;

export function normalizePosixPath(p) {
  return String(p ?? '').replace(/\\/gu, '/').replace(/^\.\//u, '');
}

export function isForbiddenDenylistPath(relPath, extraNormalizedPaths = []) {
  const norm = normalizePosixPath(relPath);
  if (!norm) return false;
  if (FORBIDDEN_DENYLIST_PATH_RES.some((re) => re.test(norm))) return true;
  const lower = norm.toLowerCase();
  return extraNormalizedPaths.some((p) => normalizePosixPath(p).toLowerCase() === lower);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function tryResolveGitCommonDir(root) {
  try {
    const raw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!raw) return null;
    return path.resolve(root, raw);
  } catch {
    return null;
  }
}

function canonicalPath(absPath) {
  try {
    return realpathSync(absPath);
  } catch {
    return path.resolve(absPath);
  }
}

function toRepoRelativeIfInside(root, absPath) {
  const rel = path.relative(path.resolve(root), path.resolve(absPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return normalizePosixPath(rel);
}

/**
 * 解析当前生效的本地黑名单文件清单（支持主仓与 linked worktree 共享）。
 * 若显式设置了 `CS_PII_DENYLIST` 但文件不存在，fail-closed 抛错。
 */
export function resolveLocalDenylistPaths({ root, env = process.env } = {}) {
  const repoRoot = path.resolve(root ?? process.cwd());
  const explicitRaw = String(env.CS_PII_DENYLIST ?? '').trim();
  const repoRelativeForbidden = [];

  if (explicitRaw) {
    const abs = path.resolve(repoRoot, explicitRaw);
    const relInside = toRepoRelativeIfInside(repoRoot, abs);
    if (relInside) repoRelativeForbidden.push(relInside);
    if (!existsSync(abs)) {
      throw new Error(`CS_PII_DENYLIST 指向的本地黑名单文件不存在：${explicitRaw}`);
    }
    return { files: [abs], explicit: true, repoRelativeForbidden };
  }

  const candidates = [path.resolve(repoRoot, DEFAULT_DENYLIST_REL)];
  const commonDir = tryResolveGitCommonDir(repoRoot);
  if (commonDir && path.basename(commonDir) === '.git') {
    candidates.push(path.resolve(path.dirname(commonDir), DEFAULT_DENYLIST_REL));
  }

  const files = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const canon = canonicalPath(candidate);
    if (seen.has(canon)) continue;
    seen.add(canon);
    files.push(candidate);
  }

  return { files, explicit: false, repoRelativeForbidden };
}

/**
 * 解析本地黑名单正文。非法语法（过短词、坏正则、可匹配空串的正则）一律 fail-closed 抛错，
 * 且错误信息绝不回显规则原文。
 */
export function parseDenylistContent(content, sourceLabel = DEFAULT_DENYLIST_REL) {
  const clean = String(content ?? '').replace(/^\uFEFF/u, '');
  const lines = clean.split(/\r?\n/u);
  const rules = [];

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('re:')) {
      const pattern = trimmed.slice(3);
      if (!pattern.trim()) {
        throw new Error(`本地黑名单 ${sourceLabel} 第 ${lineNo} 行：re: 规则为空`);
      }
      let regex;
      try {
        regex = new RegExp(pattern, 'giu');
      } catch (err) {
        const reason = err instanceof Error ? err.name : 'SyntaxError';
        throw new Error(`本地黑名单 ${sourceLabel} 第 ${lineNo} 行：re: 正则语法非法（${reason}）`);
      }
      if (regex.test('')) {
        throw new Error(`本地黑名单 ${sourceLabel} 第 ${lineNo} 行：re: 正则允许匹配空串，已拒绝`);
      }
      regex.lastIndex = 0;
      rules.push({ kind: 'regex', lineNo, source: sourceLabel, regex });
      continue;
    }

    if (trimmed.startsWith('exact:')) {
      const term = trimmed.slice(6);
      if (term.trim().length < 2) {
        throw new Error(`本地黑名单 ${sourceLabel} 第 ${lineNo} 行：exact: 词长度不能少于 2 个非空字符`);
      }
      rules.push({ kind: 'exact', lineNo, source: sourceLabel, term });
      continue;
    }

    if (trimmed.startsWith('word:')) {
      const term = trimmed.slice(5);
      if (term.trim().length < 2) {
        throw new Error(`本地黑名单 ${sourceLabel} 第 ${lineNo} 行：word: 词长度不能少于 2 个非空字符`);
      }
      const regex = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(term)}(?![A-Za-z0-9_])`, 'giu');
      rules.push({ kind: 'word', lineNo, source: sourceLabel, regex });
      continue;
    }

    if (trimmed.length < 2) {
      throw new Error(`本地黑名单 ${sourceLabel} 第 ${lineNo} 行：黑名单词长度不能少于 2 个字符`);
    }
    rules.push({
      kind: 'literal',
      lineNo,
      source: sourceLabel,
      term: trimmed,
      lowerTerm: trimmed.toLowerCase(),
    });
  }

  return rules;
}

/**
 * 加载本地黑名单（支持 `--require-denylist` 或 `CS_PII_REQUIRE_DENYLIST=1` 强制要求存在）。
 */
export function loadLocalDenylist({ root, env = process.env, requireDenylist = false } = {}) {
  const repoRoot = path.resolve(root ?? process.cwd());
  const { files, explicit, repoRelativeForbidden } = resolveLocalDenylistPaths({ root: repoRoot, env });

  if (files.length === 0) {
    if (requireDenylist || env.CS_PII_REQUIRE_DENYLIST === '1') {
      throw new Error(
        `严格模式要求本地黑名单存在（${DEFAULT_DENYLIST_REL}）；请先运行 node scripts/repo-pii-guard.mjs --init-denylist 初始化`,
      );
    }
    return { files: [], rules: [], explicit, repoRelativeForbidden };
  }

  const rules = [];
  for (const file of files) {
    const label = toRepoRelativeIfInside(repoRoot, file) ?? path.basename(file);
    let content;
    try {
      content = readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error(`无法读取本地黑名单 ${label}：${err instanceof Error ? err.message : String(err)}`);
    }
    rules.push(...parseDenylistContent(content, label));
  }

  return { files, rules, explicit, repoRelativeForbidden };
}

/**
 * 用已加载的本地黑名单扫描一段文本。
 * 返回 `{ rule: 'local-denylist', value, index, denylistLine, denylistSource }[]`。
 */
export function scanTextWithDenylist(text, denylist) {
  const rules = denylist?.rules;
  if (!Array.isArray(rules) || rules.length === 0 || !text) return [];

  const findings = [];
  let textLower = null;

  for (const rule of rules) {
    if (rule.kind === 'literal') {
      if (textLower === null) textLower = text.toLowerCase();
      let pos = 0;
      const needle = rule.lowerTerm;
      const len = rule.term.length;
      while (pos <= textLower.length - needle.length) {
        const idx = textLower.indexOf(needle, pos);
        if (idx < 0) break;
        findings.push({
          rule: 'local-denylist',
          value: text.slice(idx, idx + len),
          index: idx,
          denylistLine: rule.lineNo,
          denylistSource: rule.source,
        });
        pos = idx + Math.max(1, needle.length);
      }
      continue;
    }

    if (rule.kind === 'exact') {
      let pos = 0;
      const needle = rule.term;
      while (pos <= text.length - needle.length) {
        const idx = text.indexOf(needle, pos);
        if (idx < 0) break;
        findings.push({
          rule: 'local-denylist',
          value: needle,
          index: idx,
          denylistLine: rule.lineNo,
          denylistSource: rule.source,
        });
        pos = idx + Math.max(1, needle.length);
      }
      continue;
    }

    if (rule.kind === 'word' || rule.kind === 'regex') {
      rule.regex.lastIndex = 0;
      for (const m of text.matchAll(rule.regex)) {
        if (!m[0]) continue;
        findings.push({
          rule: 'local-denylist',
          value: m[0],
          index: m.index ?? 0,
          denylistLine: rule.lineNo,
          denylistSource: rule.source,
        });
      }
    }
  }

  return findings;
}

/** 零回显脱敏：绝不暴露黑名单词的哪怕 1 个字符（防 2 字中文名/短代号被前 2 字符完整泄露）。 */
export function maskDenylistFinding(finding) {
  const linePart = finding?.denylistLine ? ` #L${finding.denylistLine}` : '';
  const len = typeof finding?.value === 'string' ? finding.value.length : 0;
  return `***（本地黑名单${linePart}，命中长度 ${len}）`;
}

/** 检查路径是否在 git 仓库中被 .gitignore 严格忽略。 */
export function isPathGitIgnored(root, absPath) {
  const repoRoot = path.resolve(root);
  const rel = toRepoRelativeIfInside(repoRoot, absPath);
  if (!rel) return true; // 仓外路径天然不在 git 仓库内
  const res = spawnSync('git', ['check-ignore', '-q', '--no-index', rel], {
    cwd: repoRoot,
    stdio: 'ignore',
    windowsHide: true,
  });
  return res.status === 0;
}

/**
 * 初始化本地黑名单模板文件（不覆盖已有文件；若在仓内则必须先确认已被 .gitignore 忽略）。
 */
export function initLocalDenylist({ root, env = process.env } = {}) {
  const repoRoot = path.resolve(root ?? process.cwd());
  const explicitRaw = String(env.CS_PII_DENYLIST ?? '').trim();
  const target = explicitRaw ? path.resolve(repoRoot, explicitRaw) : path.resolve(repoRoot, DEFAULT_DENYLIST_REL);

  if (tryResolveGitCommonDir(repoRoot) && !isPathGitIgnored(repoRoot, target)) {
    throw new Error(
      `拒绝初始化本地黑名单：${toRepoRelativeIfInside(repoRoot, target) ?? target} 未被 .gitignore 忽略，存在误提交风险`,
    );
  }

  if (existsSync(target)) {
    return { path: target, created: false, ignored: true };
  }

  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, DENYLIST_TEMPLATE, { encoding: 'utf8', mode: 0o600 });
  return { path: target, created: true, ignored: true };
}
