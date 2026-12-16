#!/usr/bin/env node
/**
 * repo-pii-guard — 全仓与本地提交/推送的个人信息红线（严格可执行门禁，不是人工巡检）。
 *
 * 覆盖两层防护：
 *   1. 内置通用隐私/凭据红线（全仓 CI + 本地 pre-commit / commit-msg / pre-push 共用单一真源）：
 *      · 家目录绝对路径：`/home/<user>` / `/Users/<user>` / `C:\Users\<user>`；
 *      · dash 编码家目录：`-home-<user>-…` / `-Users-<user>-…`（claude/codex 临时目录 slug）；
 *      · 私有路径段（哈希黑名单，含嵌套/POSIX 形态）与数字前缀 `2api` 的私有项目命名式；
 *      · 个人邮箱域：gmail / qq / 163 / 126 / outlook / hotmail / yahoo / icloud / proton 等；
 *      · 公网端点：URL 或 `IP:port` / `<ip>.sslip.io` 形式出现的非保留 IPv4；
 *      · 凭证形态：sk- / gh[pou]_ / github_pat_ / glpat- / npm_ / pypi- / AKIA / xox?- / AIza / PEM（含正文）/ JWT；
 *      · 赋值型长 hex 密钥：`HOST_SECRET = '<40+ hex>'`；
 *      · 手机号：`1[3-9]xxxxxxxxx`（公共占位值 13800138000 放行）。
 *   2. 本地特殊词黑名单（`.dev/pii-denylist.local.txt`，严格留在 `.gitignore`，永不入库、永不回显原文）：
 *      · 自动跨主仓与 linked worktree 共享（`git rev-parse --git-common-dir`），也支持 `CS_PII_DENYLIST`；
 *      · 支持默认不区分大小写子串、`exact:`、`word:`、`re:` 四种规则；
 *      · 同步扫描文件内容、文件路径、提交信息与 git 作者/提交者身份；
 *      · 零容忍（永不进入基线）+ 多层强拦防止黑名单文件自身被 `git add -f` 误提交。
 *
 * 命令：
 *   node scripts/repo-pii-guard.mjs                     # 扫全仓受控文件，新增即红
 *   node scripts/repo-pii-guard.mjs --staged            # 仅扫暂存区（index 真实 blob + 路径 + 作者身份，秒级）
 *   node scripts/repo-pii-guard.mjs --commits <range>   # 扫提交区间（提交信息 + 作者 + 触及路径与 blob）
 *   node scripts/repo-pii-guard.mjs --init-denylist     # 初始化 gitignored 本地黑名单模板（不覆盖既有文件）
 *   node scripts/repo-pii-guard.mjs --require-denylist  # 强制要求本地黑名单存在（缺则 fail-closed）
 *   node scripts/repo-pii-guard.mjs --json              # 机器可读
 *   node scripts/repo-pii-guard.mjs --update-baseline   # 收紧基线（拒绝增长，且拒绝把本地黑名单记入基线）
 *   node scripts/repo-pii-guard.mjs --selftest          # 全规则正反例 + 本地黑名单 + 暂存/提交/推送自检
 *
 * 退出码：0 通过 / 1 有违规 / 2 用法、黑名单语法错误或自检失败。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_DENYLIST_REL,
  initLocalDenylist,
  isForbiddenDenylistPath,
  loadLocalDenylist,
  maskDenylistFinding,
  normalizePosixPath,
  parseDenylistContent,
  scanTextWithDenylist,
} from './lib/piiDenylist.mjs';

export {
  DEFAULT_DENYLIST_REL,
  initLocalDenylist,
  isForbiddenDenylistPath,
  loadLocalDenylist,
  parseDenylistContent,
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_PATH = join(ROOT, 'scripts', 'repo-pii-baseline.json');
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/** 占位用户名：测试夹具里的通用假人，不算个人信息。 */
const PLACEHOLDER_USERS = new Set([
  'user', 'testuser', 'alice', 'bob', 'u', 'x', 'me', 'me2', 'my', 'test', 'runner', 'node', 'app',
  'example', 'project', 'dev', 'your', 'username', 'name', 'foo', 'bar', 'public', 'shared', 'ci',
  'vscode', 'default', 'admin', 'end', 'someone', 'conductor', 'you', 'yourname', 'secret',
  'other-ide', 'o',
]);

/** 标准假人名（alice/bob 等 RFC 2606 式的测试惯例）：本地名即占位符，不算个人信息。 */
const PLACEHOLDER_EMAIL_LOCALS = new Set(['alice', 'bob', 'user', 'test', 'demo', 'example', 'someone', 'member']);

/** 公共测试占位手机号（测试夹具通用假号，不是任何人的真实号码）。 */
const PLACEHOLDER_PHONES = new Set(['13800138000']);

/** 录制夹具的固定文件名（暂存/推送时追加夹具零容忍隐私扫描）。 */
const SNAPSHOT_FIXTURE_FILES = new Set(['wire.jsonl', 'snapshot.json', 'expected.json', 'incident.json']);

/** 二进制/归档扩展名：不做文本规则扫描（仍计入「跳过」自陈）。 */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.icns', '.bmp', '.tif', '.tiff',
  '.mp4', '.webm', '.mov', '.mp3', '.wav', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.pdf', '.zip', '.gz', '.br', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib', '.node',
  '.asar', '.jar', '.class', '.wasm', '.psd', '.sketch', '.db', '.sqlite',
]);

const HOME_RE = /(?:\/home\/|\/Users\/|[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2})([A-Za-z0-9._-]+)/gu;
/** dash 编码：只认路径分隔符或引号后的 slug，避开 `04-81-mobile-home-branding-…` 这类文件名。 */
const HOME_SLUG_RE = /(?<![A-Za-z0-9])-(?:home|Users)-([A-Za-z0-9._]+)-(?=[A-Za-z0-9._-]+)/gu;
const PERSONAL_EMAIL_RE =
  /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|qq|163|126|outlook|hotmail|live|yahoo|icloud|proton|protonmail|foxmail|sina|sohu)\.(?:com|cn|me|net)\b/giu;
const CREDENTIAL_RE = new RegExp(
  [
    String.raw`\bsk-ant-[A-Za-z0-9_-]{20,}`,
    String.raw`\bsk-[A-Za-z0-9_-]{32,}`,
    String.raw`\bgh[pou]_[A-Za-z0-9]{30,}`,
    String.raw`\bgithub_pat_[A-Za-z0-9_]{40,}`,
    String.raw`\bglpat-[A-Za-z0-9_-]{20,}`,
    String.raw`\bnpm_[A-Za-z0-9]{36}\b`,
    String.raw`\bpypi-[A-Za-z0-9_-]{40,}`,
    String.raw`\bAKIA[0-9A-Z]{16}\b`,
    String.raw`\bxox[baprs]-[A-Za-z0-9-]{30,}`,
    String.raw`\bAIza[0-9A-Za-z_-]{35,}`,
    String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,2000}?[A-Za-z0-9+/]{64,}`,
    String.raw`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{32,}`,
  ].join('|'),
  'gu',
);
const BEARER_TOKEN_RE = /Bearer\s+(?!<)[A-Za-z0-9._~+/-]{12,}=*/giu;
/** 赋值语句里的长 hex（`HOST_SECRET = '<56 hex>'`）；裸哈希不在此列。 */
const SECRET_ASSIGN_RE =
  /(?:secret|token|password|passwd|api[_-]?key|apikey|auth)[^\n]{0,20}[=:]\s*['"]([0-9a-fA-F]{40,128})['"]/giu;
const PHONE_RE = /\b1[3-9]\d{9}\b/gu;
const IPV4 = String.raw`\d{1,3}(?:\.\d{1,3}){3}`;
const ENDPOINT_RES = [
  new RegExp(String.raw`(?:wss?|https?|ftp):\/\/(${IPV4})`, 'giu'),
  new RegExp(String.raw`(${IPV4}):\d{2,5}\b`, 'gu'),
  new RegExp(String.raw`(${IPV4})\.sslip\.io`, 'giu'),
];

/**
 * 私有顶层目录的段名哈希（sha256 前 16 位）：作者本机的私有服务器根目录等。
 * 门禁本身要随仓库公开，所以这里只存哈希、不落原文；新增私有目录时用
 * `printf '%s' '<dir>' | sha256sum | cut -c1-16` 生成后追加。
 */
const PRIVATE_DIR_SEGMENT_SHA256 = new Set([
  '43c77cd2d4fd6565', // 私有服务器根目录
  '3d801ce607e1c652', // 私有项目（只存哈希，勿回填原文）
  '290abd3147a14f4d', // 私有项目（只存哈希，勿回填原文）
]);
/**
 * 路径候选：盘符绝对路径或 POSIX 绝对路径。逐段比对黑名单（不只首段），覆盖
 * `D:/work/<private>/x`、`/opt/<private>/x` 这类嵌套形态；URL 的 `://` 与 `//`
 * 因前一字符是 `:` / `/` 被 lookbehind 排除。
 */
const PATH_CANDIDATE_RE =
  /(?<![A-Za-z0-9:/])(?:[A-Za-z]:[\\/]{1,2}|\/)([A-Za-z0-9._-]+(?:[\\/]{1,2}[A-Za-z0-9._-]+)*)/gu;
const segmentHashCache = new Map();
const sha16 = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const segmentHash = (segment) => {
  const key = segment.toLowerCase();
  let hash = segmentHashCache.get(key);
  if (hash === undefined) {
    hash = sha16(key);
    segmentHashCache.set(key, hash);
  }
  return hash;
};
/** 私有网关项目名带数字前缀（`2` 紧接 `api`）：公开仓库不应出现。 */
const PRIVATE_PROJECT_SUFFIX_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9])[A-Za-z0-9_-]{2,}2` + 'api' + String.raw`(?![A-Za-z0-9])`,
  'gu',
);

/** 规则名 → 是否命中；保持顺序稳定，便于基线 diff 阅读。 */
export const RULE_NAMES = Object.freeze([
  'home-path',
  'home-slug',
  'private-path',
  'private-project-suffix',
  'personal-email',
  'public-endpoint',
  'credential',
  'secret-literal',
  'phone',
  'local-denylist',
  'denylist-file-tracked',
]);

/** 零容忍规则：永不豁免、永不进入提交的基线文件。 */
const ZERO_TOLERANCE_RULES = new Set(['local-denylist', 'denylist-file-tracked', 'bearer-token']);

export function isPlaceholderUser(name) {
  const lower = name.toLowerCase();
  return PLACEHOLDER_USERS.has(lower) || lower.startsWith('.') || name.startsWith('<');
}

export function isSnapshotFixturePath(relPath) {
  const norm = normalizePosixPath(relPath);
  if (!norm.startsWith('test/snapshots/')) return false;
  const slash = norm.lastIndexOf('/');
  const base = slash >= 0 ? norm.slice(slash + 1) : norm;
  return SNAPSHOT_FIXTURE_FILES.has(base);
}

function isPublicIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmark / fake-ip
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) {
    return false; // RFC 5737 文档保留段
  }
  return true;
}

function mask(value) {
  if (value.length <= 4) return '**';
  return `${value.slice(0, 2)}**（长度 ${value.length}）`;
}

function formatMask(finding) {
  if (finding.rule === 'local-denylist') return maskDenylistFinding(finding);
  if (finding.rule === 'denylist-file-tracked') return '***（本地黑名单文件严禁入库）';
  if (finding.masked) return finding.masked;
  return mask(String(finding.value ?? ''));
}

function isZeroToleranceRule(rule) {
  return ZERO_TOLERANCE_RULES.has(rule) || String(rule).startsWith('fixture:');
}

/** 扫一段文本，返回 `{ rule, value, index, ... }[]`。 */
export function scanText(
  text,
  { privateDirSegmentSha256 = PRIVATE_DIR_SEGMENT_SHA256, isPublicIp = isPublicIpv4, denylist = null } = {},
) {
  const findings = [];
  const push = (rule, value, index, identity = `${index}\0${value}`, extra = null) =>
    findings.push(extra ? { rule, value, index, identity, ...extra } : { rule, value, index, identity });

  for (const match of text.matchAll(HOME_RE)) {
    if (isPlaceholderUser(match[1])) continue;
    push('home-path', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(HOME_SLUG_RE)) {
    if (isPlaceholderUser(match[1])) continue;
    push('home-slug', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(PATH_CANDIDATE_RE)) {
    const segments = match[0].split(/[\\/]+/u).filter(Boolean);
    if (!segments.some((segment) => privateDirSegmentSha256.has(segmentHash(segment)))) continue;
    push('private-path', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(PRIVATE_PROJECT_SUFFIX_RE)) {
    push('private-project-suffix', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(PERSONAL_EMAIL_RE)) {
    const local = match[0].slice(0, match[0].lastIndexOf('@')).toLowerCase().split('+')[0];
    if (PLACEHOLDER_EMAIL_LOCALS.has(local)) continue;
    push('personal-email', match[0], match.index ?? 0);
  }
  for (const pattern of ENDPOINT_RES) {
    for (const match of text.matchAll(pattern)) {
      if (!isPublicIp(match[1])) continue;
      const index = match.index ?? 0;
      push('public-endpoint', match[1], index, `${match[1]}#${lineOf(text, index)}`);
    }
  }
  for (const match of text.matchAll(CREDENTIAL_RE)) {
    // 公共示例值（AWS 文档的 AKIA…EXAMPLE、测试用 Dummy / 字母表占位）不是泄漏。
    if (/EXAMPLE|DUMMY|FAKE|PLACEHOLDER|abcdefghijkl/i.test(match[0])) continue;
    push('credential', match[0], match.index ?? 0);
  }
  for (const match of text.matchAll(SECRET_ASSIGN_RE)) {
    push('secret-literal', match[1], match.index ?? 0);
  }
  for (const match of text.matchAll(PHONE_RE)) {
    if (PLACEHOLDER_PHONES.has(match[0])) continue;
    push('phone', match[0], match.index ?? 0);
  }
  if (denylist) {
    for (const hit of scanTextWithDenylist(text, denylist)) {
      push('local-denylist', hit.value, hit.index, `${hit.index}\0${hit.denylistLine}\0${hit.value.length}`, {
        denylistLine: hit.denylistLine,
        denylistSource: hit.denylistSource,
      });
    }
  }
  // 同一个值可能被多条端点规则同时命中（`wss://<ip>:<port>` 既是 URL 又是 IP:port）：
  // 按「规则 + 位置 + 值」去重，避免重复计数把基线撑大、把报告刷屏。
  const seen = new Set();
  return findings
    .filter((finding) => {
      const key = `${finding.rule}\0${finding.identity}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ identity: _identity, ...rest }) => rest);
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function isBinaryPath(file) {
  const dot = file.lastIndexOf('.');
  if (dot < 0) return false;
  return BINARY_EXTENSIONS.has(file.slice(dot).toLowerCase());
}

function runGitChecked(cwd, args, { input = undefined, encoding = 'utf8' } = {}) {
  const res = spawnSync('git', ['-c', 'diff.relative=false', ...args], {
    cwd,
    input,
    encoding,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? '');
    throw new Error(`git ${args.join(' ')} 失败（exit=${res.status}）：${stderr.trim()}`);
  }
  return res.stdout;
}

function gitConfigGet(cwd, key) {
  const res = spawnSync('git', ['config', '--get', key], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return '';
  return String(res.stdout ?? '').trim();
}

/** 剥离 git 提交编辑器的 `#` 注释行与 scissors 剪切线下方内容。 */
function stripGitCommitComments(message) {
  const lines = String(message ?? '').split(/\r?\n/u);
  const kept = [];
  for (const line of lines) {
    if (/^#\s*-{8,}\s*>8\s*-{8,}/u.test(line)) break;
    if (line.startsWith('#')) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/** 校验指定的作者/提交者名与邮箱（个人邮箱域 + 本地特殊词黑名单）。 */
export function scanIdentityValues({
  authorName = '',
  authorEmail = '',
  committerName = '',
  committerEmail = '',
  denylist = null,
} = {}) {
  const findings = [];
  const checkEmail = (field, email) => {
    const val = String(email ?? '').trim();
    if (!val) return;
    for (const match of val.matchAll(PERSONAL_EMAIL_RE)) {
      const local = match[0].slice(0, match[0].lastIndexOf('@')).toLowerCase().split('+')[0];
      if (PLACEHOLDER_EMAIL_LOCALS.has(local)) continue;
      findings.push({
        field,
        rule: 'personal-email',
        value: match[0],
        masked: mask(match[0]),
      });
    }
    if (denylist) {
      for (const hit of scanTextWithDenylist(val, denylist)) {
        findings.push({
          field,
          rule: 'local-denylist',
          value: hit.value,
          denylistLine: hit.denylistLine,
          denylistSource: hit.denylistSource,
          masked: maskDenylistFinding(hit),
        });
      }
    }
  };
  const checkName = (field, name) => {
    const val = String(name ?? '').trim();
    if (!val || !denylist) return;
    for (const hit of scanTextWithDenylist(val, denylist)) {
      findings.push({
        field,
        rule: 'local-denylist',
        value: hit.value,
        denylistLine: hit.denylistLine,
        denylistSource: hit.denylistSource,
        masked: maskDenylistFinding(hit),
      });
    }
  };

  checkName('author.name', authorName);
  checkEmail('author.email', authorEmail);
  checkName('committer.name', committerName);
  checkEmail('committer.email', committerEmail);
  return findings;
}

/** 读取当前 git 环境的有效作者与提交者身份并扫描。 */
export function scanIdentity({ root = process.cwd(), env = process.env, denylist = null, requireDenylist = false } = {}) {
  const effectiveDenylist = denylist ?? loadLocalDenylist({ root, env, requireDenylist });
  const cfgName = gitConfigGet(root, 'user.name');
  const cfgEmail = gitConfigGet(root, 'user.email');
  return scanIdentityValues({
    authorName: env.GIT_AUTHOR_NAME || cfgName,
    authorEmail: env.GIT_AUTHOR_EMAIL || cfgEmail,
    committerName: env.GIT_COMMITTER_NAME || cfgName,
    committerEmail: env.GIT_COMMITTER_EMAIL || cfgEmail,
    denylist: effectiveDenylist,
  });
}

/** 扫描提交信息正文（含全套内置隐私规则 + 本地特殊词黑名单 + Bearer token）。 */
export function scanCommitMessage({
  message,
  root = process.cwd(),
  env = process.env,
  denylist = null,
  requireDenylist = false,
} = {}) {
  const effectiveDenylist = denylist ?? loadLocalDenylist({ root, env, requireDenylist });
  const clean = stripGitCommitComments(message);
  const findings = scanText(clean, { denylist: effectiveDenylist }).map((f) => ({
    ...f,
    line: lineOf(clean, f.index),
    masked: formatMask(f),
  }));
  for (const match of clean.matchAll(BEARER_TOKEN_RE)) {
    if (/EXAMPLE|DUMMY|FAKE|PLACEHOLDER|abcdefghijkl/i.test(match[0])) continue;
    findings.push({
      rule: 'bearer-token',
      value: match[0],
      index: match.index ?? 0,
      line: lineOf(clean, match.index ?? 0),
      masked: mask(match[0]),
    });
  }
  return {
    ok: findings.length === 0,
    findings,
    denylistRuleCount: effectiveDenylist.rules.length,
    denylistFiles: effectiveDenylist.files,
  };
}

/** 解析 `git diff --raw --no-renames -z` 或 `git diff-tree --raw --no-renames -z` 输出。 */
function parseRawDiffZ(rawText) {
  const tokens = String(rawText ?? '').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const header = tokens[i];
    if (!header) continue;
    if (!header.startsWith(':')) continue;
    const parts = header.slice(1).split(' ');
    if (parts.length < 5) continue;
    const dstMode = parts[1];
    const dstSha = parts[3];
    const status = parts[4];
    const filePath = tokens[i + 1];
    i += 1;
    if (!filePath) continue;
    entries.push({ path: normalizePosixPath(filePath), dstMode, dstSha, status });
  }
  return entries;
}

/** 通过单次 `git cat-file --batch` 批量读取多个 blob（无流拼接 O(N^2) 退化）。 */
function readGitBlobs(root, shas) {
  const unique = [...new Set(shas.filter((s) => s && !/^0+$/u.test(s)))];
  const map = new Map();
  if (unique.length === 0) return map;

  const out = runGitChecked(root, ['cat-file', '--batch'], {
    input: `${unique.join('\n')}\n`,
    encoding: null,
  });
  let offset = 0;
  while (offset < out.length) {
    const nl = out.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = out.subarray(offset, nl).toString('utf8').trim();
    offset = nl + 1;
    if (!header) continue;
    const parts = header.split(' ');
    const sha = parts[0];
    const type = parts[1];
    if (type === 'missing') {
      throw new Error(`git 对象缺失（fail-closed）：${sha}`);
    }
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0 || offset + size > out.length) {
      throw new Error(`git cat-file 输出畸形（fail-closed）：${header}`);
    }
    const buffer = out.subarray(offset, offset + size);
    offset += size + 1; // +1 跳过尾部换行
    map.set(sha, { type, size, buffer });
  }
  return map;
}

function readBaseline(path = BASELINE_PATH) {
  if (!path || !existsSync(path)) return new Map();
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const entries = parsed?.entries;
  if (!entries || typeof entries !== 'object') throw new Error('基线格式非法：缺少 entries');
  return new Map(Object.entries(entries));
}

function filterFindingsAgainstBaseline(findings, baseline) {
  const zeroTolerance = [];
  const baselined = [];
  for (const f of findings) {
    if (isZeroToleranceRule(f.rule)) zeroTolerance.push(f);
    else baselined.push(f);
  }
  const current = countFindings(baselined);
  const diff = diffBaseline(current, baseline);
  const addedKeys = new Set(diff.added.map((item) => item.key));
  const addedFindings = baselined.filter((f) => addedKeys.has(baselineKey(f)));
  return {
    violations: [...zeroTolerance, ...addedFindings],
    zeroTolerance,
    addedBaselineFindings: addedFindings,
    baselineDiff: diff,
  };
}

function scanPathAndBlob({ filePath, blob, denylist, fixtureScanner, commitSha = null }) {
  const pathFindings = [];
  const contentFindings = [];
  let scanned = 0;
  let skippedBinary = 0;
  let skippedLarge = 0;

  if (isForbiddenDenylistPath(filePath, denylist.repoRelativeForbidden)) {
    pathFindings.push({
      rule: 'denylist-file-tracked',
      file: filePath,
      line: 0,
      value: filePath,
      masked: '***（本地黑名单文件严禁入库）',
      ...(commitSha ? { commit: commitSha } : {}),
    });
  }

  for (const finding of scanText(filePath, { denylist })) {
    pathFindings.push({
      ...finding,
      file: filePath,
      line: 0,
      masked: formatMask(finding),
      ...(commitSha ? { commit: commitSha } : {}),
    });
  }

  if (isBinaryPath(filePath)) {
    return { pathFindings, contentFindings, scanned, skippedBinary: 1, skippedLarge };
  }
  if (!blob) {
    return { pathFindings, contentFindings, scanned, skippedBinary, skippedLarge };
  }
  if (blob.type !== 'blob') {
    return { pathFindings, contentFindings, scanned, skippedBinary: 1, skippedLarge };
  }
  if (blob.buffer.byteLength > MAX_TEXT_BYTES) {
    return { pathFindings, contentFindings, scanned, skippedBinary, skippedLarge: 1 };
  }
  if (blob.buffer.subarray(0, 8192).includes(0)) {
    return { pathFindings, contentFindings, scanned, skippedBinary: 1, skippedLarge };
  }

  scanned = 1;
  const text = blob.buffer.toString('utf8');
  for (const finding of scanText(text, { denylist })) {
    contentFindings.push({
      ...finding,
      file: filePath,
      line: lineOf(text, finding.index),
      masked: formatMask(finding),
      ...(commitSha ? { commit: commitSha } : {}),
    });
  }
  if (fixtureScanner && isSnapshotFixturePath(filePath)) {
    for (const hit of fixtureScanner(text)) {
      contentFindings.push({
        rule: `fixture:${hit.rule}`,
        file: filePath,
        line: lineOf(text, hit.index),
        value: hit.masked,
        masked: hit.masked,
        ...(commitSha ? { commit: commitSha } : {}),
      });
    }
  }
  return { pathFindings, contentFindings, scanned, skippedBinary, skippedLarge };
}

/**
 * 扫描当前暂存区（直接读取 git index `:0` blob，绝不被工作区未暂存编辑干扰）：
 *   1. 作者/提交者身份；
 *   2. 暂存路径（禁提交本地黑名单文件 + 路径自身不含 PII/黑名单词）；
 *   3. 暂存文本 blob（全套内置 PII + 本地黑名单 + 录制夹具零容忍）。
 */
export function scanStaged({
  root = process.cwd(),
  env = process.env,
  requireDenylist = false,
  fixtureScanner = null,
  baselinePath = null,
} = {}) {
  const denylist = loadLocalDenylist({ root, env, requireDenylist });
  const identityFindings = scanIdentity({ root, env, denylist });

  const raw = runGitChecked(root, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z', '--diff-filter=ACMRT']);
  const entries = parseRawDiffZ(raw);
  const blobShas = entries
    .filter((e) => e.dstMode !== '160000' && !/^0+$/u.test(e.dstSha) && !isBinaryPath(e.path))
    .map((e) => e.dstSha);
  const blobs = readGitBlobs(root, blobShas);

  const allPathFindings = [];
  const allContentFindings = [];
  let scanned = 0;
  let skippedBinary = 0;
  let skippedLarge = 0;

  for (const entry of entries) {
    const expectsBlob = entry.dstMode !== '160000' && !/^0+$/u.test(entry.dstSha) && !isBinaryPath(entry.path);
    const blob = expectsBlob ? blobs.get(entry.dstSha) : null;
    if (expectsBlob && !blob) {
      throw new Error(`无法读取暂存对象（fail-closed）：${entry.path}（${entry.dstSha}）`);
    }
    const one = scanPathAndBlob({ filePath: entry.path, blob, denylist, fixtureScanner });
    allPathFindings.push(...one.pathFindings);
    allContentFindings.push(...one.contentFindings);
    scanned += one.scanned;
    skippedBinary += one.skippedBinary;
    skippedLarge += one.skippedLarge;
  }

  const effectiveBaselinePath = baselinePath ?? join(root, 'scripts', 'repo-pii-baseline.json');
  const baseline = readBaseline(effectiveBaselinePath);
  const pathFiltered = filterFindingsAgainstBaseline(allPathFindings, baseline);
  const contentFiltered = filterFindingsAgainstBaseline(allContentFindings, baseline);

  const totalViolations =
    identityFindings.length + pathFiltered.violations.length + contentFiltered.violations.length;

  return {
    ok: totalViolations === 0,
    stagedFiles: entries.length,
    scanned,
    skippedBinary,
    skippedLarge,
    denylistFiles: denylist.files,
    denylistRuleCount: denylist.rules.length,
    identityFindings,
    pathFindings: pathFiltered.violations,
    contentFindings: contentFiltered.violations,
    totalViolations,
  };
}

/**
 * 扫描一组待推送或指定的 git 提交区间（提交作者/提交者 + 提交信息 + 触及路径与 blob）。
 * 即使本地提交曾用 `--no-verify` 绕过 pre-commit / commit-msg，也会在推送前被拦截。
 */
export function scanCommitRange({
  root = process.cwd(),
  revListArgs = [],
  commits: explicitCommits = null,
  env = process.env,
  requireDenylist = false,
  fixtureScanner = null,
  baselinePath = null,
} = {}) {
  const denylist = loadLocalDenylist({ root, env, requireDenylist });
  let commits;
  if (Array.isArray(explicitCommits)) {
    commits = [...new Set(explicitCommits.map((s) => String(s).trim()).filter(Boolean))];
  } else {
    const revRaw = runGitChecked(root, ['rev-list', ...revListArgs]);
    commits = revRaw.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
  }

  if (commits.length === 0) {
    return {
      ok: true,
      commits: 0,
      scannedBlobs: 0,
      skippedBinary: 0,
      skippedLarge: 0,
      denylistFiles: denylist.files,
      denylistRuleCount: denylist.rules.length,
      identityFindings: [],
      messageFindings: [],
      pathFindings: [],
      contentFindings: [],
      totalViolations: 0,
    };
  }

  // 1) 一次性读取区间内全部提交的作者、提交者与提交信息（走 stdin 防命令行过长）。
  const metaRaw = runGitChecked(
    root,
    ['log', '--stdin', '--no-walk=unsorted', '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e'],
    { input: `${commits.join('\n')}\n` },
  );

  const identityFindings = [];
  const messageFindings = [];

  for (const record of metaRaw.split('\x1e')) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\x1f');
    if (parts.length < 6) continue;
    const [sha, an, ae, cn, ce, body] = parts;
    for (const hit of scanIdentityValues({
      authorName: an,
      authorEmail: ae,
      committerName: cn,
      committerEmail: ce,
      denylist,
    })) {
      identityFindings.push({ ...hit, commit: sha.slice(0, 10) });
    }
    const msgRes = scanCommitMessage({ message: body, root, env, denylist });
    for (const hit of msgRes.findings) {
      messageFindings.push({ ...hit, commit: sha.slice(0, 10) });
    }
  }

  // 2) 收集区间内每个提交新增/修改的文件与去重后的 blob OID。
  //    `-m --first-parent` 同时覆盖普通提交、根提交与合并提交冲突改写（防 evil merge）。
  const touched = [];
  const seenBlobPath = new Set();
  const blobShas = [];
  for (const sha of commits) {
    const diffRaw = runGitChecked(root, [
      'diff-tree',
      '--root',
      '-m',
      '--first-parent',
      '--no-commit-id',
      '-r',
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '-z',
      '--diff-filter=ACMRT',
      sha,
    ]);
    for (const entry of parseRawDiffZ(diffRaw)) {
      const dedupeKey = `${entry.dstSha}\0${entry.path}`;
      if (seenBlobPath.has(dedupeKey)) continue;
      seenBlobPath.add(dedupeKey);
      touched.push({ ...entry, commit: sha.slice(0, 10) });
      if (entry.dstMode !== '160000' && !/^0+$/u.test(entry.dstSha) && !isBinaryPath(entry.path)) {
        blobShas.push(entry.dstSha);
      }
    }
  }

  const blobs = readGitBlobs(root, blobShas);
  const allPathFindings = [];
  const allContentFindings = [];
  let scannedBlobs = 0;
  let skippedBinary = 0;
  let skippedLarge = 0;

  for (const entry of touched) {
    const expectsBlob = entry.dstMode !== '160000' && !/^0+$/u.test(entry.dstSha) && !isBinaryPath(entry.path);
    const blob = expectsBlob ? blobs.get(entry.dstSha) : null;
    if (expectsBlob && !blob) {
      throw new Error(`无法读取提交对象（fail-closed）：${entry.commit} ${entry.path}（${entry.dstSha}）`);
    }
    const one = scanPathAndBlob({
      filePath: entry.path,
      blob,
      denylist,
      fixtureScanner,
      commitSha: entry.commit,
    });
    allPathFindings.push(...one.pathFindings);
    allContentFindings.push(...one.contentFindings);
    scannedBlobs += one.scanned;
    skippedBinary += one.skippedBinary;
    skippedLarge += one.skippedLarge;
  }

  const effectiveBaselinePath = baselinePath ?? join(root, 'scripts', 'repo-pii-baseline.json');
  const baseline = readBaseline(effectiveBaselinePath);
  const pathFiltered = filterFindingsAgainstBaseline(allPathFindings, baseline);
  const contentFiltered = filterFindingsAgainstBaseline(allContentFindings, baseline);

  const totalViolations =
    identityFindings.length +
    messageFindings.length +
    pathFiltered.violations.length +
    contentFiltered.violations.length;

  return {
    ok: totalViolations === 0,
    commits: commits.length,
    scannedBlobs,
    skippedBinary,
    skippedLarge,
    denylistFiles: denylist.files,
    denylistRuleCount: denylist.rules.length,
    identityFindings,
    messageFindings,
    pathFindings: pathFiltered.violations,
    contentFindings: contentFiltered.violations,
    totalViolations,
  };
}

function denylistBadge(denylistFiles, denylistRuleCount) {
  if (denylistFiles.length === 0) return `未配置本地黑名单 ${DEFAULT_DENYLIST_REL}`;
  return `本地黑名单 ${denylistRuleCount} 条`;
}

export function formatStagedReport(res, { json = false } = {}) {
  if (json) {
    return JSON.stringify(
      {
        ok: res.ok,
        stagedFiles: res.stagedFiles,
        scanned: res.scanned,
        skippedBinary: res.skippedBinary,
        skippedLarge: res.skippedLarge,
        denylistRuleCount: res.denylistRuleCount,
        totalViolations: res.totalViolations,
        identityFindings: res.identityFindings.map(({ field, rule, masked }) => ({ field, rule, masked })),
        pathFindings: res.pathFindings.map(({ file, rule, masked }) => ({ file, rule, masked })),
        contentFindings: res.contentFindings.map(({ file, line, rule, masked }) => ({ file, line, rule, masked })),
      },
      null,
      2,
    );
  }
  const badge = denylistBadge(res.denylistFiles, res.denylistRuleCount);
  const head = `[repo-pii] staged：扫描 ${res.scanned}/${res.stagedFiles} 个暂存文件（跳过二进制 ${res.skippedBinary}、超大 ${res.skippedLarge}；${badge}）`;
  if (res.ok) return `${head}；0 条敏感信息`;

  const lines = [`${head}；**拦截 ${res.totalViolations} 条隐私/敏感信息**：`];
  for (const f of res.identityFindings.slice(0, 10)) {
    lines.push(`  [git身份] ${f.field}  ${f.rule}  ${f.masked}`);
  }
  for (const f of res.pathFindings.slice(0, 20)) {
    lines.push(`  [文件路径] ${f.file}  ${f.rule}  ${f.masked}`);
  }
  for (const f of res.contentFindings.slice(0, 40)) {
    lines.push(`  ${f.file}:${f.line}  ${f.rule}  ${f.masked}`);
  }
  if (res.contentFindings.length > 40) {
    lines.push(`  …其余 ${res.contentFindings.length - 40} 条内容命中省略`);
  }
  lines.push('  修法：删除/脱敏后重新 git add；本地黑名单文件严禁入库（如已误 add 请 git reset HEAD -- <文件>）。');
  return lines.join('\n');
}

export function formatCommitRangeReport(res, { json = false } = {}) {
  if (json) {
    return JSON.stringify(
      {
        ok: res.ok,
        commits: res.commits,
        scannedBlobs: res.scannedBlobs,
        skippedBinary: res.skippedBinary,
        skippedLarge: res.skippedLarge,
        denylistRuleCount: res.denylistRuleCount,
        totalViolations: res.totalViolations,
        identityFindings: res.identityFindings.map(({ commit, field, rule, masked }) => ({ commit, field, rule, masked })),
        messageFindings: res.messageFindings.map(({ commit, line, rule, masked }) => ({ commit, line, rule, masked })),
        pathFindings: res.pathFindings.map(({ commit, file, rule, masked }) => ({ commit, file, rule, masked })),
        contentFindings: res.contentFindings.map(({ commit, file, line, rule, masked }) => ({ commit, file, line, rule, masked })),
      },
      null,
      2,
    );
  }
  const badge = denylistBadge(res.denylistFiles, res.denylistRuleCount);
  const head = `[repo-pii] commits：检查 ${res.commits} 个提交 / ${res.scannedBlobs} 个文本对象（跳过二进制 ${res.skippedBinary}、超大 ${res.skippedLarge}；${badge}）`;
  if (res.ok) return `${head}；0 条敏感信息`;

  const lines = [`${head}；**拦截 ${res.totalViolations} 条隐私/敏感信息**：`];
  for (const f of res.identityFindings.slice(0, 10)) {
    lines.push(`  [${f.commit} 身份] ${f.field}  ${f.rule}  ${f.masked}`);
  }
  for (const f of res.messageFindings.slice(0, 20)) {
    lines.push(`  [${f.commit} 提交信息:L${f.line}] ${f.rule}  ${f.masked}`);
  }
  for (const f of res.pathFindings.slice(0, 20)) {
    lines.push(`  [${f.commit} 路径] ${f.file}  ${f.rule}  ${f.masked}`);
  }
  for (const f of res.contentFindings.slice(0, 40)) {
    lines.push(`  [${f.commit}] ${f.file}:${f.line}  ${f.rule}  ${f.masked}`);
  }
  if (res.contentFindings.length > 40) {
    lines.push(`  …其余 ${res.contentFindings.length - 40} 条内容命中省略`);
  }
  lines.push('  修法：在推送前重写/修正含隐私信息的本地提交（git commit --amend 或 git rebase -i），严禁带隐私信息推送远端。');
  return lines.join('\n');
}

export function collectTrackedFiles(root = ROOT) {
  const raw = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  return raw.toString('utf8').split('\0').filter(Boolean).sort();
}

/** 扫全仓受控文本文件；返回 findings + 覆盖统计（契约 205③：必须自陈扫了多少、跳了多少）。 */
export function scanRepo(
  root = ROOT,
  { env = process.env, requireDenylist = false, includeLocalDenylist = true } = {},
) {
  const denylist = includeLocalDenylist
    ? loadLocalDenylist({ root, env, requireDenylist })
    : { files: [], rules: [], repoRelativeForbidden: [] };
  const files = collectTrackedFiles(root);
  const findings = [];
  let scanned = 0;
  let skippedBinary = 0;
  let skippedLarge = 0;
  for (const file of files) {
    const norm = normalizePosixPath(file);
    if (isForbiddenDenylistPath(norm, denylist.repoRelativeForbidden)) {
      findings.push({
        rule: 'denylist-file-tracked',
        file: norm,
        line: 0,
        value: norm,
        masked: '***（本地黑名单文件严禁入库）',
      });
    }
    for (const pathFinding of scanText(norm, { denylist })) {
      findings.push({ ...pathFinding, file: norm, line: 0, masked: formatMask(pathFinding) });
    }
    if (isBinaryPath(norm)) {
      skippedBinary += 1;
      continue;
    }
    let buffer;
    try {
      buffer = readFileSync(join(root, file));
    } catch {
      skippedBinary += 1;
      continue;
    }
    if (buffer.byteLength > MAX_TEXT_BYTES) {
      skippedLarge += 1;
      continue;
    }
    if (buffer.subarray(0, 8192).includes(0)) {
      skippedBinary += 1;
      continue;
    }
    scanned += 1;
    const text = buffer.toString('utf8');
    for (const finding of scanText(text, { denylist })) {
      findings.push({ ...finding, file: norm, line: lineOf(text, finding.index), masked: formatMask(finding) });
    }
  }
  return {
    files: files.length,
    scanned,
    skippedBinary,
    skippedLarge,
    denylistFiles: denylist.files,
    denylistRuleCount: denylist.rules.length,
    findings,
  };
}

const sha12 = (rule, value) => createHash('sha256').update(`${rule}\0${value}`).digest('hex').slice(0, 12);

/** 基线键 = 规则 + 文件 + 值哈希；值不落盘，行号漂移不影响棘轮。 */
export function baselineKey(finding) {
  return `${finding.rule}|${finding.file}|${sha12(finding.rule, finding.value)}`;
}

export function countFindings(findings) {
  const counts = new Map();
  for (const finding of findings) {
    const key = baselineKey(finding);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function diffBaseline(current, baseline) {
  const added = [];
  const shrunk = [];
  for (const [key, count] of current) {
    const before = baseline.get(key) ?? 0;
    if (count > before) added.push({ key, count, before });
  }
  for (const [key, count] of baseline) {
    const now = current.get(key) ?? 0;
    if (now < count) shrunk.push({ key, count, before: now });
  }
  return { added, shrunk };
}

function writeBaseline(current, path = BASELINE_PATH) {
  const entries = Object.fromEntries([...current].sort(([a], [b]) => a.localeCompare(b)));
  const document = {
    version: 1,
    note: '全仓个人信息红线基线（只减不增）。键 = 规则|文件|sha256(规则+值) 前12位；只存哈希，不存原文。更新：node scripts/repo-pii-guard.mjs --update-baseline',
    entries,
  };
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
}

function report({ result, baseline, filtered, json }) {
  const byRule = {};
  for (const finding of result.findings) byRule[finding.rule] = (byRule[finding.rule] ?? 0) + 1;
  const baselinedFindings = result.findings.filter((f) => !isZeroToleranceRule(f.rule));
  const summary = {
    files: result.files,
    scanned: result.scanned,
    skippedBinary: result.skippedBinary,
    skippedLarge: result.skippedLarge,
    denylistRuleCount: result.denylistRuleCount,
    baselineEntries: baseline.size,
    currentEntries: countFindings(baselinedFindings).size,
    zeroToleranceHits: filtered.zeroTolerance.length,
    added: filtered.baselineDiff.added.length,
    shrunk: filtered.baselineDiff.shrunk.length,
    byRule,
  };
  const totalFailed = filtered.violations.length;
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ...summary,
          findings: filtered.violations.map((f) => ({
            file: f.file,
            line: f.line,
            rule: f.rule,
            masked: f.masked,
          })),
        },
        null,
        2,
      )}\n`,
    );
    return totalFailed === 0 ? 0 : 1;
  }
  const composition = Object.entries(byRule)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rule, count]) => `${rule} ${count}`)
    .join(' / ');
  const dlInfo = result.denylistFiles.length > 0 ? `；本地黑名单 ${result.denylistRuleCount} 条` : '';
  const head = `[repo-pii] 扫描 ${summary.scanned}/${summary.files} 个受控文件（跳过二进制 ${summary.skippedBinary}、超大 ${summary.skippedLarge}${dlInfo}）；基线 ${summary.baselineEntries} 条，当前 ${summary.currentEntries} 条${composition ? `（命中：${composition}）` : ''}`;
  if (totalFailed === 0) {
    console.log(
      `${head}；新增 0 条${filtered.baselineDiff.shrunk.length > 0 ? `（基线可收紧 ${filtered.baselineDiff.shrunk.length} 条，跑 --update-baseline）` : ''}`,
    );
    return 0;
  }
  console.error(`${head}；**拦截 ${totalFailed} 条**（基线外新增 ${summary.added} / 零容忍 ${summary.zeroToleranceHits}）：`);
  for (const finding of filtered.violations.slice(0, 40)) {
    const loc = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
    console.error(`  ${loc}  ${finding.rule}  ${finding.masked}`);
  }
  if (filtered.violations.length > 40) console.error(`  …其余 ${filtered.violations.length - 40} 条省略`);
  console.error('  修法：删除/替换该值；确属公共占位符时改写成 example.com / <user> / 203.0.113.x。基线不接受增长，本地黑名单零容忍。');
  return 1;
}

async function loadFixtureScanner() {
  const mod = await import('./engine-fixture-privacy-guard.mjs');
  return mod.scanText;
}

async function main(argv) {
  if (argv.includes('--selftest')) return selftest();
  const json = argv.includes('--json');
  const update = argv.includes('--update-baseline');
  const allowGrowth = argv.includes('--allow-growth');
  const staged = argv.includes('--staged');
  const initDenylistFlag = argv.includes('--init-denylist');
  const requireDenylist = argv.includes('--require-denylist');
  const commitsIdx = argv.indexOf('--commits');

  if (initDenylistFlag) {
    const out = initLocalDenylist({ root: ROOT });
    if (json) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    } else if (out.created) {
      console.log(`[repo-pii] 已初始化本地黑名单模板（.gitignore 保护，权限 600）：${out.path}`);
    } else {
      console.log(`[repo-pii] 本地黑名单已存在（未覆盖）：${out.path}`);
    }
    return 0;
  }

  if (staged) {
    const fixtureScanner = await loadFixtureScanner();
    const res = scanStaged({ root: ROOT, requireDenylist, fixtureScanner });
    const text = formatStagedReport(res, { json });
    if (res.ok || json) console.log(text);
    else console.error(text);
    return res.ok ? 0 : 1;
  }

  if (commitsIdx >= 0) {
    const range = argv[commitsIdx + 1];
    if (!range || range.startsWith('-')) {
      console.error('[repo-pii] --commits 缺少提交区间参数（例如 origin/main..HEAD）');
      return 2;
    }
    const fixtureScanner = await loadFixtureScanner();
    const res = scanCommitRange({ root: ROOT, revListArgs: [range], requireDenylist, fixtureScanner });
    const text = formatCommitRangeReport(res, { json });
    if (res.ok || json) console.log(text);
    else console.error(text);
    return res.ok ? 0 : 1;
  }

  const result = scanRepo(ROOT, { requireDenylist });
  const baseline = readBaseline();
  const filtered = filterFindingsAgainstBaseline(result.findings, baseline);

  if (!update) return report({ result, baseline, filtered, json });

  if (filtered.zeroTolerance.length > 0) {
    console.error(`[repo-pii] 拒绝更新基线：存在 ${filtered.zeroTolerance.length} 条本地黑名单/禁止文件零容忍命中（不可记入基线）`);
    return 2;
  }
  const baselinedFindings = result.findings.filter((f) => !isZeroToleranceRule(f.rule));
  const current = countFindings(baselinedFindings);
  if (filtered.baselineDiff.added.length > 0 && baseline.size > 0 && !allowGrowth) {
    console.error(`[repo-pii] 拒绝更新基线：新增 ${filtered.baselineDiff.added.length} 条（棘轮只减不增；确需收录请显式 --allow-growth 并说明理由）`);
    return 2;
  }
  writeBaseline(current);
  console.log(
    `[repo-pii] 基线已更新：${baseline.size} → ${current.size} 条（新增 ${filtered.baselineDiff.added.length}，收紧 ${filtered.baselineDiff.shrunk.length}）`,
  );
  return 0;
}

function selftest() {
  let failed = 0;
  const check = (name, ok, detail) => {
    if (ok) {
      console.log(`  [PASS] ${name}`);
      return;
    }
    failed += 1;
    console.error(`  [FAIL] ${name}${detail === undefined ? '' : `：${detail}`}`);
  };
  const rulesOf = (text, options) => scanText(text, options).map((f) => f.rule);

  const tmp = mkdtempSync(join(os.tmpdir(), 'cs-repo-pii-self-'));
  try {
    const clean = [
      '{"cwd":"/home/user/project","win":"C:\\\\Users\\\\me\\\\x"}',
      '{"version":"2.5.2.1","endpoint":"127.0.0.1:9190","lan":"192.168.1.5:9190"}',
      '{"author":"alice@example.com"}',
      '{"dir":"D:/work/demo-app","group":"trae"}',
      'docs/04-81-mobile-home-branding-and-state-parity.md',
      '{"phone":"13800138000"}',
    ].join('\n');
    check('干净样本不误报（占位用户名/私网/回环/示例邮箱/文件名 slug/公共假号）', rulesOf(clean).length === 0, JSON.stringify(rulesOf(clean)));

    // 反例值一律用虚构占位并在运行时拼接：门禁自身也在扫描面内，真实值与连续敏感词会把门禁自己扫红。
    const cases = [
      ['home-path', `{"cwd":"/home/${'acme' + '-user'}/ai-agent/cyberslots"}`],
      ['home-path', '{"cwd":"C:\\\\Users\\\\' + 'acme' + '-user' + '\\\\work"}'],
      ['home-slug', `"<tmp>/claude-1000/-home-${'demo' + 'acct'}-ai-agent-cyberslots-node-modules--wire"`],
      ['private-project-suffix', `{"group":"${'acme' + '2' + 'api'}"}`],
      ['personal-email', `{"email":"${'person' + '8472'}@gmail.com"}`],
      ['public-endpoint', '{"relay":"wss://203.0.113.9:9190/ws"}', { isPublicIp: () => true }],
      ['public-endpoint', '{"relay":"https://203.0.113.9.sslip.io"}', { isPublicIp: () => true }],
      ['credential', `{"key":"sk-${'a'.repeat(40)}"}`],
      ['credential', `{"gl":"${'glpat-' + '9'.repeat(22)}"}`],
      ['credential', `{"npm":"${'npm_' + 'A'.repeat(36)}"}`],
      ['credential', `{"pypi":"${'pypi-' + 'Z'.repeat(44)}"}`],
      ['credential', `-----BEGIN RSA PRIVATE KEY-----\n${'MIIEow'.repeat(20)}\n-----END RSA PRIVATE KEY-----`],
      ['credential', `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(450)}\n${'MIIEow'.repeat(20)}\n-----END PRIVATE KEY-----`],
      ['secret-literal', `const HOST_SECRET = '${'abcd'.repeat(14)}';`],
      ['phone', `{"tel":"139${'12345678'}"}`],
    ];
    for (const [rule, content, options] of cases) {
      const found = rulesOf(`${content}\n`, options);
      check(`${rule} 必须命中（${content.slice(0, 28)}）`, found.includes(rule), JSON.stringify(found));
    }

    // 私有目录段规则用注入的假黑名单验证
    const fakePrivateDir = 'acme' + '-private';
    const fakeSegments = new Set([sha16(fakePrivateDir)]);
    for (const [label, content] of [
      ['盘符嵌套段', `{"cwd":"D:/work/${fakePrivateDir}/x"}`],
      ['POSIX 嵌套段', `"/opt/${fakePrivateDir}/x"`],
    ]) {
      const found = rulesOf(`${content}\n`, { privateDirSegmentSha256: fakeSegments });
      check(`private-path 必须命中（${label}）`, found.includes('private-path'), JSON.stringify(found));
    }

    const sampleUser = 'demo' + 'acct';
    const masked = scanText(`{"cwd":"/home/${sampleUser}/x"}`)[0];
    check('报告掩码不回显原文', masked !== undefined && !mask(masked.value).includes(sampleUser), mask(masked?.value ?? ''));
    const sampleRelay = '{"relay":"wss://203.0.113.9:9190"}';
    check(
      '同一端点不重复计数（URL 与 IP:port 两条规则只报一次）',
      scanText(sampleRelay, { isPublicIp: () => true }).filter((f) => f.rule === 'public-endpoint').length === 1,
      JSON.stringify(scanText(sampleRelay, { isPublicIp: () => true })),
    );

    // 基线棘轮语义
    const current = new Map([
      ['home-path|a.ts|aaa', 1],
      ['personal-email|b.ts|bbb', 2],
    ]);
    const baseline = new Map([
      ['home-path|a.ts|aaa', 1],
      ['personal-email|b.ts|bbb', 2],
    ]);
    check('基线一致时无新增', diffBaseline(current, baseline).added.length === 0);
    const grown = new Map(baseline);
    grown.set('home-path|a.ts|aaa', 2);
    check('同键计数增长算新增（防重复行绕过）', diffBaseline(grown, baseline).added.length === 1);
    const fresh = new Map(baseline);
    fresh.set('phone|c.ts|ccc', 1);
    check('新键算新增', diffBaseline(fresh, baseline).added.length === 1);
    check('收紧可识别', diffBaseline(new Map([['home-path|a.ts|aaa', 0]]), baseline).shrunk.length === 2);

    // 本地黑名单解析：literal / exact / word / re + 零回显 + 非法语法 fail-closed
    const secretWord = 'zqx' + 'Handle';
    const cjkWord = '测试' + '暗语';
    const dlRules = parseDenylistContent(
      [
        '# comment',
        secretWord,
        cjkWord,
        'exact:CaseTag',
        'word:klo',
        're:corp_[0-9]{4}',
      ].join('\n'),
      'test-denylist',
    );
    const dl = { files: ['test-denylist'], rules: dlRules, repoRelativeForbidden: [] };
    const dlHits = scanText(`hello ${secretWord.toLowerCase()} ${cjkWord} CaseTag casetag klo klondike corp_8899`, { denylist: dl });
    const dlOnly = dlHits.filter((h) => h.rule === 'local-denylist');
    check('本地黑名单四类规则（literal/CJK/exact/word/re）精准命中且不误伤', dlOnly.length === 5, JSON.stringify(dlOnly.map((h) => h.denylistLine)));
    check(
      '本地黑名单掩码零回显（连 1 个字符都不暴露）',
      dlOnly.every((h) => {
        const m = formatMask(h);
        return !m.includes(secretWord.slice(0, 2)) && !m.includes(cjkWord.slice(0, 1)) && m.includes('#L');
      }),
    );

    for (const [label, badText] of [
      ['过短 1 字符', 'x\n'],
      ['exact 仅空白', 'exact:   \n'],
      ['空正则', 're:\n'],
      ['坏正则', 're:[unclosed\n'],
      ['可匹配空串正则', 're:.*\n'],
    ]) {
      let threw = false;
      try {
        parseDenylistContent(badText, 'bad');
      } catch (err) {
        threw = !String(err.message).includes('[unclosed');
      }
      check(`黑名单非法语法 fail-closed 且不回显（${label}）`, threw);
    }

    // 禁止提交黑名单文件本身（含自定义路径）
    check('禁止提交 .dev/pii-denylist.local.txt', isForbiddenDenylistPath('.dev/pii-denylist.local.txt'));
    check('禁止提交嵌套 .pii-denylist.txt', isForbiddenDenylistPath('sub/.pii-denylist.txt'));
    check('禁止提交自定义 CS_PII_DENYLIST 仓内路径', isForbiddenDenylistPath('notes/my-words.txt', ['notes/my-words.txt']));
    check('正常文件不被误判为黑名单路径', !isForbiddenDenylistPath('scripts/repo-pii-guard.mjs'));

    // 临时 git 仓实测：unborn HEAD、staged index 与工作区分离、force add 黑名单、提交信息、作者邮箱、linked worktree 共享黑名单、区间扫描
    const repoDir = join(tmp, 'repo');
    const wtDir = join(tmp, 'wt');
    mkdirSync(repoDir, { recursive: true });
    const cleanEnv = { ...process.env };
    delete cleanEnv.CS_PII_DENYLIST;
    delete cleanEnv.CS_PII_REQUIRE_DENYLIST;
    delete cleanEnv.GIT_AUTHOR_NAME;
    delete cleanEnv.GIT_AUTHOR_EMAIL;
    delete cleanEnv.GIT_COMMITTER_NAME;
    delete cleanEnv.GIT_COMMITTER_EMAIL;
    const emptyCfg = join(tmp, 'empty.gitconfig');
    writeFileSync(emptyCfg, '');
    cleanEnv.GIT_CONFIG_GLOBAL = emptyCfg;
    cleanEnv.GIT_CONFIG_NOSYSTEM = '1';

    const g = (cwd, args) =>
      execFileSync('git', args, { cwd, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    g(repoDir, ['init', '-b', 'main']);
    g(repoDir, ['config', 'user.name', 'Selftest']);
    g(repoDir, ['config', 'user.email', 'selftest@example.com']);
    g(repoDir, ['config', 'commit.gpgsign', 'false']);

    // 未配置 .gitignore 时 --init-denylist 必须 fail-closed 拒绝
    let initBlockedWithoutIgnore = false;
    try {
      initLocalDenylist({ root: repoDir, env: cleanEnv });
    } catch {
      initBlockedWithoutIgnore = true;
    }
    check('未在 .gitignore 忽略时 --init-denylist 拒绝创建', initBlockedWithoutIgnore);

    writeFileSync(join(repoDir, '.gitignore'), '.dev/\n.dev/pii-denylist*\n');
    const initRes = initLocalDenylist({ root: repoDir, env: cleanEnv });
    check('已在 .gitignore 忽略时 --init-denylist 创建模板', initRes.created === true && existsSync(initRes.path));
    writeFileSync(initRes.path, `# local\n${secretWord}\n`, 'utf8');

    // unborn HEAD 暂存含黑名单词 → 必须拦截（并验证只读 index blob：工作区改干净后暂存区仍拦！）
    writeFileSync(join(repoDir, 'a.txt'), `leak=${secretWord}\n`);
    g(repoDir, ['add', '.gitignore', 'a.txt']);
    writeFileSync(join(repoDir, 'a.txt'), 'clean in working tree only\n');
    const stagedBad = scanStaged({ root: repoDir, env: cleanEnv });
    check('unborn HEAD 暂存含黑名单词且工作区已改干净仍必须拦截（读 index 而非工作区）', !stagedBad.ok && stagedBad.contentFindings.some((f) => f.rule === 'local-denylist'));

    // git add -f 黑名单文件本身 → 必须硬拦截
    g(repoDir, ['add', '-f', DEFAULT_DENYLIST_REL]);
    const stagedForceDl = scanStaged({ root: repoDir, env: cleanEnv });
    check('git add -f 黑名单文件本身必须被 denylist-file-tracked 拦截', !stagedForceDl.ok && stagedForceDl.pathFindings.some((f) => f.rule === 'denylist-file-tracked'));
    g(repoDir, ['reset', 'HEAD', '--', DEFAULT_DENYLIST_REL]);

    // 清理后首次提交放行
    g(repoDir, ['add', 'a.txt']);
    const stagedClean = scanStaged({ root: repoDir, env: cleanEnv });
    check('干净暂存区放行', stagedClean.ok, formatStagedReport(stagedClean));
    g(repoDir, ['commit', '-m', 'chore: init']);

    // 作者为个人邮箱 → scanStaged 拦截
    const personalEmailEnv = { ...cleanEnv, GIT_AUTHOR_EMAIL: `${'realperson' + '99'}@gmail.com` };
    const badIdentity = scanStaged({ root: repoDir, env: personalEmailEnv });
    check('作者为个人邮箱时拦截', !badIdentity.ok && badIdentity.identityFindings.some((f) => f.rule === 'personal-email'));

    // 提交信息含黑名单词 / Bearer token → scanCommitMessage 拦截；# 注释中的词不误报
    const msgBadDl = scanCommitMessage({ message: `feat: touch ${secretWord}\n# comment`, root: repoDir, env: cleanEnv });
    check('提交信息含黑名单词必须拦截', !msgBadDl.ok && msgBadDl.findings.some((f) => f.rule === 'local-denylist'));
    const msgBadBearer = scanCommitMessage({ message: `fix: log Bearer ${'tok9876543210xyz'}`, root: repoDir, env: cleanEnv });
    check('提交信息含 Bearer token 必须拦截', !msgBadBearer.ok && msgBadBearer.findings.some((f) => f.rule === 'bearer-token'));
    const msgCommentOnly = scanCommitMessage({ message: `chore: ok\n# ${secretWord}\n`, root: repoDir, env: cleanEnv });
    check('提交信息 # 注释行不误报', msgCommentOnly.ok);

    // linked worktree 自动共享主仓 .dev/pii-denylist.local.txt
    g(repoDir, ['worktree', 'add', wtDir, '-b', 'feat/wt']);
    writeFileSync(join(wtDir, `note-${secretWord}.txt`), 'plain\n');
    g(wtDir, ['add', `note-${secretWord}.txt`]);
    const wtPathHit = scanStaged({ root: wtDir, env: cleanEnv });
    check('linked worktree 自动共享主仓黑名单且拦截含黑名单词的文件名', !wtPathHit.ok && wtPathHit.denylistRuleCount === 1 && wtPathHit.pathFindings.some((f) => f.rule === 'local-denylist'));
    // 强行提交该文件到分支，测试 scanCommitRange 拦截（模拟 pre-push）
    g(wtDir, ['commit', '-m', 'chore: bypassed commit']);
    const rangeHit = scanCommitRange({ root: wtDir, revListArgs: ['main..HEAD'], env: cleanEnv });
    check('scanCommitRange 捕获已绕过提交的路径/黑名单违规', !rangeHit.ok && rangeHit.pathFindings.some((f) => f.rule === 'local-denylist'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (failed > 0) {
    console.error(`\n结果：${failed} 项失败`);
    return 2;
  }
  console.log('\n结果：自检通过');
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[repo-pii] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 2;
    });
}
