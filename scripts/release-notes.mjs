#!/usr/bin/env node
/**
 * Generate formatted GitHub Release notes:
 *   - optional bilingual highlights layer (.github/release-notes/<tag>.md, or --highlights <file>):
 *     English highlights on top + <details><summary>🇨🇳 中文更新说明</summary>...</details>
 *   - when highlights exist, automated commit log (module groups + Maintenance) collapses into
 *     <details><summary>📋 Commit Log (...)</summary>; otherwise falls back to expanded "What's Changed"
 *   - download badge + OS download table + ChangeLog link
 *
 * Usage:
 *   node scripts/release-notes.mjs --repo owner/name --tag v1.0.2 --assets a.exe,b.dmg [--prev v1.0.1] [--out notes.md]
 *   node scripts/release-notes.mjs --repo owner/name --tag v1.0.2 [--highlights path/to/notes.md]
 *   node scripts/release-notes.mjs --check [--root dir]
 *   node scripts/release-notes.mjs --selftest
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { isDirectExecution } from './module-main.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CONV_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i;
const SHIPPING_KINDS = new Set(['feat', 'fix', 'perf']);
const KIND_ICON = { fix: '🐛 ', perf: '⚡ ' };
const BREAKING_ICON = '⚠️ ';
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const NOREPLY_EMAIL_RE = /^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i;
const CO_AUTHOR_RE = /^co-authored-by:\s*(.+?)(?:\s*<([^>]*)>)?\s*$/gim;
const KNOWN_BOT_NAMES = new Set(['dependabot', 'renovate', 'github-actions']);
const CONTRIBUTORS_HEADING_RE = /^#{1,6}\s*(?:🙌\s*|❤️\s*)?(?:New\s+)?Contributors\b/im;

/** Functional modules, in display order. Last entry is the catch-all. */
const MODULES = [
  {
    id: 'engines',
    title: '⚙️ Engines',
    scopes: new Set([
      'engine', 'engines', 'antigravity', 'agy', 'codex', 'claude', 'kimi', 'opencode', 'omp', 'pi', 'dsh',
      'provider', 'providers', 'model', 'models', 'xagent', 'subagent', 'cli', 'compat',
    ]),
  },
  { id: 'race', title: '🏁 Model Racing', scopes: new Set(['race']) },
  {
    id: 'chat',
    title: '💬 Chat & Sessions',
    scopes: new Set([
      'session', 'sessions', 'chat', 'composer', 'queue', 'stream', 'sidechat', 'message', 'messages',
      'compact', 'compaction', 'goal', 'share', 'transcript', 'prompt',
    ]),
  },
  {
    id: 'workspace',
    title: '🗂️ Workspace & Files',
    scopes: new Set(['workspace', 'worktree', 'git', 'files', 'fs', 'editor', 'preview', 'shell', 'terminal', 'search']),
  },
  {
    id: 'browser',
    title: '🌐 Built-in Browser & Computer Use',
    scopes: new Set(['webbrowser', 'browser', 'computer', 'computer-use']),
  },
  {
    id: 'remote',
    title: '📱 Mobile & Remote',
    scopes: new Set(['remote', 'mobile', 'pwa', 'sessionlink', 'link', 'push', 'relay']),
  },
  {
    id: 'ui',
    title: '🎨 Interface',
    scopes: new Set([
      'ui', 'renderer', 'theme', 'settings', 'sidebar', 'dock', 'rail', 'layout', 'i18n', 'toprails',
      'mission', 'usage', 'quota', 'stt', 'voice',
    ]),
  },
  {
    id: 'platform',
    title: '📦 Platform & Packaging',
    scopes: new Set(['platform', 'packaging', 'release', 'dist', 'build', 'install', 'updater', 'update', 'linux', 'macos', 'windows']),
  },
  {
    id: 'security',
    title: '🔒 Security & Privacy',
    scopes: new Set(['security', 'privacy', 'pii', 'auth', 'permission', 'permissions']),
  },
  { id: 'other', title: '🧩 Other Changes', scopes: null },
];

/** Parse conventional commits into structured entries (either subject strings or { shortSha, subject }). */
export function parseConventionalCommits(commits) {
  const entries = [];
  for (const raw of commits) {
    const item = typeof raw === 'string' ? { subject: raw, shortSha: '' } : raw;
    const line = (item.subject ?? '').trim();
    if (!line) continue;
    const m = CONV_RE.exec(line);
    if (!m) continue;
    const [, kind, scope, bang, desc] = m;
    entries.push({
      kind: kind.toLowerCase(),
      scope: scope ? scope.trim().toLowerCase() : '',
      breaking: Boolean(bang),
      desc: desc.trim(),
      shortSha: item.shortSha ?? '',
    });
  }
  return entries;
}

function moduleForScope(scope) {
  for (const mod of MODULES) {
    if (mod.scopes?.has(scope)) return mod;
  }
  return MODULES[MODULES.length - 1];
}

function commitLink(repo, shortSha) {
  return shortSha ? ` ([${shortSha}](https://github.com/${repo}/commit/${shortSha}))` : '';
}

function formatEntry(entry, repo) {
  const icons = `${entry.breaking ? BREAKING_ICON : ''}${KIND_ICON[entry.kind] ?? ''}`;
  const scope = entry.scope ? `**${entry.scope}** ` : '';
  return `- ${icons}${scope}${entry.desc}${commitLink(repo, entry.shortSha)}`;
}

function formatMaintenanceEntry(entry, repo) {
  const label = entry.kind + (entry.scope ? `(${entry.scope})` : '');
  return `- **${label}** ${entry.desc}${commitLink(repo, entry.shortSha)}`;
}

/** Group shipping entries by functional module; keep maintenance entries separate. */
export function groupChanges(entries, repo) {
  const byModule = new Map();
  const maintenance = [];
  for (const entry of entries) {
    if (!SHIPPING_KINDS.has(entry.kind)) {
      maintenance.push(entry);
      continue;
    }
    const mod = moduleForScope(entry.scope);
    if (!byModule.has(mod.id)) byModule.set(mod.id, []);
    byModule.get(mod.id).push(entry);
  }
  const sections = [];
  for (const mod of MODULES) {
    const list = byModule.get(mod.id);
    if (!list?.length) continue;
    sections.push(`### ${mod.title}\n\n` + list.map((e) => formatEntry(e, repo)).join('\n'));
  }
  return { sections, maintenance };
}

function badgeLink(label, msg, color, logo, url) {
  const enc = (s) => encodeURIComponent(s).replaceAll('-', '--').replaceAll('_', '__');
  const img = `https://img.shields.io/badge/${enc(label)}-${enc(msg)}-${color}?style=for-the-badge&logo=${logo}&logoColor=white`;
  return `[![${label} ${msg}](${img})](${url})`;
}

/** Build OS download rows from actual uploaded asset filenames. */
export function buildOsDownloadRows(repo, tag, assetNames) {
  const base = `https://github.com/${repo}/releases/download/${tag}`;
  const find = (re) => assetNames.find((n) => re.test(n));

  const specs = [
    {
      os: 'Windows',
      items: [
        [/-win-x64-setup\.exe$/i, 'Setup', 'x64', '0078D6', 'windows'],
        [/-win-x64-portable\.zip$/i, 'Portable', 'x64', '2B88D8', 'windows'],
        [/-win-arm64-setup\.exe$/i, 'Setup', 'ARM64', '0078D6', 'windows'],
        [/-win-arm64-portable\.zip$/i, 'Portable', 'ARM64', '2B88D8', 'windows'],
      ],
    },
    {
      os: 'macOS',
      items: [
        [/-mac-arm64\.dmg$/i, 'DMG', 'Apple Silicon', '111111', 'apple'],
        [/-mac-arm64\.zip$/i, 'ZIP', 'Apple Silicon', '555555', 'apple'],
        [/-mac-x64\.dmg$/i, 'DMG', 'Intel x64', '0071C5', 'apple'],
        [/-mac-x64\.zip$/i, 'ZIP', 'Intel x64', '555555', 'apple'],
      ],
    },
    {
      os: 'Linux',
      items: [
        [/-linux-.*\.AppImage$/i, 'AppImage', 'x64', 'E95420', 'linux'],
        [/-linux-amd64\.deb$/i, 'DebPackage', 'x64', 'A81D33', 'debian'],
        [/-linux-x64\.tar\.gz$/i, 'Tarball', 'x64', '333333', 'linux'],
        [/-linux-arm64\.deb$/i, 'DebPackage', 'ARM64', 'A81D33', 'debian'],
        [/-linux-arm64\.tar\.gz$/i, 'Tarball', 'ARM64', '333333', 'linux'],
      ],
    },
  ];

  const rows = [];
  for (const group of specs) {
    const badges = [];
    for (const [re, label, msg, color, logo] of group.items) {
      const file = find(re);
      if (file) badges.push(badgeLink(label, msg, color, logo, `${base}/${encodeURIComponent(file)}`));
    }
    if (badges.length > 0) {
      rows.push(`| ${group.os} | ${badges.join('<br>')} |`);
    }
  }
  return rows;
}

function isBotAuthor(name, login) {
  const candidates = [name, login].filter(Boolean).map((s) => s.trim().toLowerCase());
  return candidates.some((s) => s.endsWith('[bot]') || KNOWN_BOT_NAMES.has(s));
}

function sanitizeDisplayName(raw) {
  const cleaned = String(raw ?? '').replace(/<[^>]*>/g, '').trim();
  if (!cleaned || cleaned.includes('@')) return '';
  return cleaned;
}

function extractGitHubLogin(email, explicitLogin = '') {
  const explicit = String(explicitLogin ?? '').trim().replace(/^@/, '');
  if (explicit && GITHUB_LOGIN_RE.test(explicit)) return explicit;
  const mailMatch = NOREPLY_EMAIL_RE.exec(String(email ?? '').trim());
  if (mailMatch && GITHUB_LOGIN_RE.test(mailMatch[1])) return mailMatch[1];
  return '';
}

/** Parse Co-authored-by trailers from a commit body without retaining raw emails in output. */
export function parseCoAuthors(body) {
  const out = [];
  if (!body) return out;
  CO_AUTHOR_RE.lastIndex = 0;
  let m;
  while ((m = CO_AUTHOR_RE.exec(String(body))) !== null) {
    out.push({ author: (m[1] ?? '').trim(), authorEmail: (m[2] ?? '').trim() });
  }
  return out;
}

/** Collect deduplicated external human contributors from commit objects (no emails emitted). */
export function collectExternalContributors(commits, { repo = '', excludeAuthors = [] } = {}) {
  const repoOwner = String(repo).split('/')[0]?.trim().toLowerCase() ?? '';
  const excluded = new Set(
    [repoOwner, ...excludeAuthors.map((s) => String(s).trim().toLowerCase())].filter(Boolean),
  );
  const byKey = new Map();

  const record = (person, shortSha) => {
    const rawName = String(person?.author ?? '').trim();
    const rawEmail = String(person?.authorEmail ?? '').trim();
    const login = extractGitHubLogin(rawEmail, person?.login);
    const displayName = sanitizeDisplayName(rawName);
    if (isBotAuthor(rawName, login)) return;
    if (login && excluded.has(login.toLowerCase())) return;
    if (displayName && excluded.has(displayName.toLowerCase())) return;
    if (!login && !displayName) return;

    const key = login ? `gh:${login.toLowerCase()}` : `name:${displayName.toLowerCase()}`;
    if (!byKey.has(key)) {
      byKey.set(key, { login, name: login || displayName, commits: [] });
    }
    const entry = byKey.get(key);
    if (!entry.login && login) {
      entry.login = login;
      entry.name = login;
    }
    if (shortSha && !entry.commits.includes(shortSha)) {
      entry.commits.push(shortSha);
    }
  };

  for (const raw of commits ?? []) {
    if (!raw || typeof raw === 'string') continue;
    const shortSha = String(raw.shortSha ?? '').trim();
    if (raw.author || raw.authorEmail || raw.login) {
      record(raw, shortSha);
    }
    const coAuthors = Array.isArray(raw.coAuthors) ? raw.coAuthors : parseCoAuthors(raw.body);
    for (const co of coAuthors) {
      record(co, shortSha);
    }
  }

  return [...byKey.values()];
}

function formatContributorsSection(contributors, repo) {
  const lines = contributors.map((c) => {
    const who = c.login ? `[@${c.login}](https://github.com/${c.login})` : c.name;
    const refs =
      repo && c.commits.length > 0
        ? ` (${c.commits.map((sha) => `[${sha}](https://github.com/${repo}/commit/${sha})`).join(', ')})`
        : '';
    return `- ${who}${refs}`;
  });
  return `## 🙌 Contributors\n\nThanks to the community contributors in this release:\n\n${lines.join('\n')}`;
}

/** Format full GitHub Release Markdown body. */
export function formatReleaseNotes({
  repo,
  tag,
  prevTag,
  commits,
  subjects,
  assetNames,
  highlights = '',
  excludeAuthors = [],
}) {
  const rawCommits = commits ?? subjects ?? [];
  const entries = parseConventionalCommits(rawCommits);
  const { sections, maintenance } = groupChanges(entries, repo);
  const parts = [];

  const intro = (highlights ?? '').trim();
  if (intro) {
    parts.push(intro);
    const logSections = [...sections];
    if (maintenance.length > 0) {
      const lines = maintenance.map((e) => formatMaintenanceEntry(e, repo)).join('\n');
      logSections.push(`### 🔧 Maintenance (${maintenance.length})\n\n${lines}`);
    }
    if (logSections.length > 0) {
      const noun = entries.length === 1 ? 'commit' : 'commits';
      parts.push(
        `<details>\n<summary>📋 Commit Log (${entries.length} ${noun})</summary>\n\n${logSections.join('\n\n')}\n\n</details>`,
      );
    }
  } else {
    if (sections.length > 0) {
      parts.push(`## 📋 What's Changed\n\n${sections.join('\n\n')}`);
    }
    if (maintenance.length > 0) {
      const lines = maintenance.map((e) => formatMaintenanceEntry(e, repo)).join('\n');
      parts.push(`<details>\n<summary>Maintenance (${maintenance.length})</summary>\n\n${lines}\n\n</details>`);
    }
    if (entries.length === 0) {
      parts.push(`## What's Changed\n\nRelease ${tag}.`);
    }
  }

  const externalContributors = collectExternalContributors(rawCommits, { repo, excludeAuthors });
  if (externalContributors.length > 0 && !CONTRIBUTORS_HEADING_RE.test(intro)) {
    parts.push(formatContributorsSection(externalContributors, repo));
  }

  const dlBadge = `[![downloads@${tag}](https://img.shields.io/github/downloads/${repo}/${tag}/total?style=flat-square&logo=github)](https://github.com/${repo}/releases/tag/${tag})`;
  parts.push(`<div align="center">\n\n${dlBadge}\n\n</div>`);

  const rows = buildOsDownloadRows(repo, tag, assetNames);
  if (rows.length > 0) {
    parts.push(
      '### Download based on your OS:\n\n| OS | Download |\n| --- | --- |\n' + rows.join('\n'),
    );
  }

  if (prevTag) {
    parts.push(`**List of all changes**: [ChangeLog](https://github.com/${repo}/compare/${prevTag}...${tag})`);
  }

  return parts.join('\n\n') + '\n';
}

/** Resolve optional highlights markdown: explicit path, else .github/release-notes/<tag>.md. */
export function resolveHighlights({ tag, highlightsPath, repoRoot = process.cwd() }) {
  const file = highlightsPath
    ? resolve(repoRoot, highlightsPath)
    : resolve(repoRoot, '.github', 'release-notes', `${tag}.md`);
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8').trim();
}

/** Parse `git log --format=%h%x1f%an%x1f%ae%x1f%s%x1f%b%x1e` output into structured commit records. */
export function parseGitLogOutput(raw) {
  return String(raw ?? '')
    .split('\x1e')
    .map((rec) => rec.replace(/^\r?\n+/, ''))
    .filter(Boolean)
    .map((rec) => {
      const fields = rec.split('\x1f');
      if (fields.length < 4) return { shortSha: '', subject: rec.trim() };
      const [shortSha, author, authorEmail, subject, ...rest] = fields;
      const body = rest.join('\x1f');
      return {
        shortSha: shortSha.trim(),
        author: author.trim(),
        authorEmail: authorEmail.trim(),
        subject: subject.trim(),
        coAuthors: parseCoAuthors(body),
      };
    });
}

function readGitCommits(prevTag, tag) {
  const range = prevTag ? `${prevTag}..${tag}` : tag;
  const out = execFileSync(
    'git',
    ['log', '--no-merges', '--format=%h%x1f%an%x1f%ae%x1f%s%x1f%b%x1e', range],
    { encoding: 'utf8' },
  );
  return parseGitLogOutput(out);
}

function detectPrevTag(tag) {
  try {
    return execFileSync('git', ['describe', '--tags', '--abbrev=0', `${tag}^`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff01-\uff60\u{20000}-\u{2a6df}\uf900-\ufaff]/u;
const FENCE_LINE_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const DETAILS_TAG_RE = /<\/?details\b[^>]*>/gi;
const SUMMARY_BLOCK_RE = /<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/i;
const ZH_FOLD_SUMMARY_RE = /中文更新说明|中文说明|简体中文|中文版/i;
const ZH_FOLD_COMMENT_RE = /<!--\s*release-notes:zh\s*-->/i;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const CONTRACT_REF_RE = /契约\s*\d+/u;
const RELEASE_NOTE_FILENAME_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.md$/;

/** 按 CommonMark 代码围栏把正文切分为「围栏内 / 围栏外」连续片段。 */
function splitFenceChunks(text) {
  const lines = text.split('\n');
  const chunks = [];
  let fence = null;
  let buf = [];
  let bufFenced = false;

  const flush = () => {
    if (buf.length === 0) return;
    chunks.push({ fenced: bufFenced, text: buf.join('') });
    buf = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const suffix = i < lines.length - 1 ? '\n' : '';
    let lineFenced = fence !== null;

    if (!fence) {
      const m = FENCE_LINE_RE.exec(line);
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        fence = { ch: m[1][0], len: m[1].length };
        lineFenced = true;
      }
    } else {
      const trimmed = line.trim();
      if (trimmed.length >= fence.len && [...trimmed].every((c) => c === fence.ch)) {
        fence = null;
      }
    }

    if (buf.length > 0 && bufFenced !== lineFenced) {
      flush();
    }
    bufFenced = lineFenced;
    buf.push(line + suffix);
  }
  flush();
  return { chunks, unclosedFence: fence !== null };
}

/** 从围栏外片段提取顶层 `<details>...</details>` 折叠块并严格校验标签配对。 */
function parseDetailsFolds(chunks) {
  const outside = [];
  const folds = [];
  let depth = 0;
  let extraClose = false;
  let currentFold = [];

  const pushChunk = (target, fenced, text) => {
    if (!text) return;
    const prev = target[target.length - 1];
    if (prev && prev.fenced === fenced) prev.text += text;
    else target.push({ fenced, text });
  };

  for (const chunk of chunks) {
    if (chunk.fenced) {
      pushChunk(depth > 0 ? currentFold : outside, true, chunk.text);
      continue;
    }
    DETAILS_TAG_RE.lastIndex = 0;
    let cursor = 0;
    let m;
    while ((m = DETAILS_TAG_RE.exec(chunk.text)) !== null) {
      const before = chunk.text.slice(cursor, m.index);
      const isClose = m[0].startsWith('</');
      if (depth === 0) {
        pushChunk(outside, false, before);
        if (isClose) {
          extraClose = true;
        } else {
          depth = 1;
          currentFold = [];
        }
      } else {
        pushChunk(currentFold, false, before);
        if (!isClose) {
          depth += 1;
          pushChunk(currentFold, false, m[0]);
        } else {
          depth -= 1;
          if (depth === 0) {
            folds.push(currentFold);
            currentFold = [];
          } else {
            pushChunk(currentFold, false, m[0]);
          }
        }
      }
      cursor = m.index + m[0].length;
    }
    pushChunk(depth > 0 ? currentFold : outside, false, chunk.text.slice(cursor));
  }

  return { outside, folds, unclosedDetails: depth > 0, extraClose };
}

/** 校验单份 `.github/release-notes/<tag>.md` 精选说明是否符合双语出版规范（契约 841）。 */
export function validateReleaseNotesHighlight(content, fileLabel = 'release-notes.md') {
  const problems = [];
  const normalized = String(content ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) {
    problems.push(`${fileLabel}: 内容为空`);
    return problems;
  }

  if (CONTRACT_REF_RE.test(normalized)) {
    problems.push(`${fileLabel}: 禁止出现内部契约编号（不得向终端用户暴露内部术语）`);
  }

  const { chunks, unclosedFence } = splitFenceChunks(normalized);
  if (unclosedFence) {
    problems.push(`${fileLabel}: 存在未闭合的代码围栏`);
  }

  const { outside, folds, unclosedDetails, extraClose } = parseDetailsFolds(chunks);
  if (extraClose) {
    problems.push(`${fileLabel}: 存在多余的 </details> 闭合标签`);
  }
  if (unclosedDetails) {
    problems.push(`${fileLabel}: 存在未闭合的 <details> 折叠块`);
  }

  const outsideAllText = outside.map((c) => c.text).join('');
  const outsideNonFence = outside.filter((c) => !c.fenced).map((c) => c.text).join('');
  if (!outsideAllText.trim()) {
    problems.push(`${fileLabel}: <details> 之外缺少英文主屏更新说明`);
  } else {
    const cjkLineIdx = outsideAllText.split('\n').findIndex((line) => CJK_RE.test(line));
    if (cjkLineIdx >= 0) {
      problems.push(`${fileLabel}: 英文主屏（<details> 之外）禁止出现中文或全角标点（第 ${cjkLineIdx + 1} 行）`);
    }
  }
  if (/<summary\b/i.test(outsideNonFence)) {
    problems.push(`${fileLabel}: <summary> 必须位于 <details> 折叠块内部`);
  }

  const zhFolds = [];
  for (const fold of folds) {
    const foldNonFence = fold.filter((c) => !c.fenced).map((c) => c.text).join('');
    const foldAll = fold.map((c) => c.text).join('');
    const summaryMatch = SUMMARY_BLOCK_RE.exec(foldNonFence);
    const summaryText = (summaryMatch?.[1] ?? '').trim();
    const isZh = ZH_FOLD_SUMMARY_RE.test(summaryText) || ZH_FOLD_COMMENT_RE.test(foldNonFence);
    if (!isZh) continue;
    const bodyWithoutSummary = foldAll
      .replace(SUMMARY_BLOCK_RE, '')
      .replace(HTML_COMMENT_RE, '')
      .trim();
    zhFolds.push({ summaryText, bodyWithoutSummary });
  }
  if (zhFolds.length === 0) {
    problems.push(
      `${fileLabel}: 缺少中文折叠块（需包含 <details><summary>🇨🇳 中文更新说明</summary> 或 <!-- release-notes:zh -->）`,
    );
  } else if (zhFolds.every((z) => !z.bodyWithoutSummary)) {
    problems.push(`${fileLabel}: 中文折叠块正文为空`);
  }

  const allNonFence = chunks.filter((c) => !c.fenced).map((c) => c.text).join('');
  if (/^#{1,6}\s*(?:📋\s*)?What's Changed\b/im.test(allNonFence)) {
    problems.push(`${fileLabel}: 禁止手写 "## 📋 What's Changed"（由脚本自动汇总并折叠）`);
  }
  if (/^#{1,6}\s*Download based on your OS\b/im.test(allNonFence)) {
    problems.push(`${fileLabel}: 禁止手写 "### Download based on your OS:" 下载表（由脚本自动生成）`);
  }
  if (/<summary\b[^>]*>[^<]*(?:📋\s*Commit Log|Maintenance\s*\(\d+\))/i.test(allNonFence)) {
    problems.push(`${fileLabel}: 禁止手写 Commit Log / Maintenance 折叠块（由脚本自动汇总）`);
  }
  if (/img\.shields\.io\/github\/downloads\//i.test(allNonFence)) {
    problems.push(`${fileLabel}: 禁止手写下载量徽章（由脚本自动生成）`);
  }
  if (/^\*\*List of all changes\*\*:\s*\[ChangeLog\]/im.test(allNonFence)) {
    problems.push(`${fileLabel}: 禁止手写 ChangeLog 对比链接（由脚本自动生成）`);
  }

  return problems;
}

/** 扫描并校验指定仓库根目录下的 `.github/release-notes/v*.md`。 */
export function checkReleaseNotesDir(rootDir = ROOT) {
  const notesDir = resolve(rootDir, '.github', 'release-notes');
  if (!existsSync(notesDir)) {
    return { checkedCount: 0, problems: ['缺少 .github/release-notes 目录'] };
  }
  const entries = readdirSync(notesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const problems = [];
  const noteFiles = [];
  for (const entry of entries) {
    const abs = join(notesDir, entry.name);
    if (entry.isSymbolicLink() || lstatSync(abs).isSymbolicLink()) continue;
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    if (entry.name.toLowerCase() === 'readme.md') continue;
    if (!RELEASE_NOTE_FILENAME_RE.test(entry.name)) {
      problems.push(`.github/release-notes/${entry.name}: 文件名必须带 v 前缀并符合 vX.Y.Z.md 格式`);
      continue;
    }
    noteFiles.push(entry.name);
  }
  if (noteFiles.length === 0) {
    problems.push('.github/release-notes/ 下扫描到 0 个 v*.md 文件（空扫描拒绝）');
    return { checkedCount: 0, problems };
  }
  for (const name of noteFiles) {
    const rel = `.github/release-notes/${name}`;
    const content = readFileSync(join(notesDir, name), 'utf8');
    problems.push(...validateReleaseNotesHighlight(content, rel));
  }
  return { checkedCount: noteFiles.length, problems };
}

/** 校验门禁双处真实接线：package.json `typecheck:web` 与 scripts/run-gates.mjs `ci-static`。 */
export function checkWiring({ pkg, gatesSrc }) {
  const problems = [];
  const typecheckWeb = pkg?.scripts?.['typecheck:web'];
  if (typeof typecheckWeb !== 'string') {
    problems.push('package.json 缺少 scripts["typecheck:web"]');
  } else {
    const segments = typecheckWeb.split('&&').map((s) => s.trim());
    if (!segments.includes('node scripts/release-notes.mjs --check')) {
      problems.push('package.json typecheck:web 未接入真实校验：node scripts/release-notes.mjs --check');
    }
    if (!segments.includes('node scripts/release-notes.mjs --selftest')) {
      problems.push('package.json typecheck:web 未接入自检：node scripts/release-notes.mjs --selftest');
    }
  }

  const checkGateBlock = /'release-notes:check'\s*:\s*\{([\s\S]*?)\}/u.exec(gatesSrc)?.[1] ?? '';
  if (!checkGateBlock.includes("'scripts/release-notes.mjs'") || !checkGateBlock.includes("'--check'")) {
    problems.push('scripts/run-gates.mjs GATES 缺少 release-notes:check 门禁定义');
  }
  const selftestGateBlock = /'release-notes:selftest'\s*:\s*\{([\s\S]*?)\}/u.exec(gatesSrc)?.[1] ?? '';
  if (!selftestGateBlock.includes("'scripts/release-notes.mjs'") || !selftestGateBlock.includes("'--selftest'")) {
    problems.push('scripts/run-gates.mjs GATES 缺少 release-notes:selftest 门禁定义');
  }
  const ciStatic = /'ci-static'\s*:\s*\[([\s\S]*?)\]/u.exec(gatesSrc)?.[1] ?? '';
  if (!ciStatic.includes("'release-notes:check'") || !ciStatic.includes("'release-notes:selftest'")) {
    problems.push('scripts/run-gates.mjs ci-static 未同时接入 release-notes:check 与 release-notes:selftest');
  }
  return problems;
}

function readActualWiring(rootDir = ROOT) {
  return {
    pkg: JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8')),
    gatesSrc: readFileSync(resolve(rootDir, 'scripts/run-gates.mjs'), 'utf8'),
  };
}

function runCheck(rootDir = ROOT, verifyWiring = true) {
  const { checkedCount, problems } = checkReleaseNotesDir(rootDir);
  if (verifyWiring) {
    problems.push(...checkWiring(readActualWiring(rootDir)));
  }
  if (problems.length > 0) {
    console.error(`[release-notes] check 失败（${problems.length} 项）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log(`[release-notes] check 通过（已校验 ${checkedCount} 份发布说明${verifyWiring ? ' + 双处门禁接线' : ''}）。`);
}

function runSelftest() {
  const assets = [
    'CyberSlots-1.0.2-win-x64-setup.exe',
    'CyberSlots-1.0.2-win-x64-portable.zip',
    'CyberSlots-1.0.2-mac-arm64.dmg',
    'CyberSlots-1.0.2-mac-arm64.zip',
    'CyberSlots-1.0.2-mac-x64.dmg',
    'CyberSlots-1.0.2-mac-x64.zip',
    'CyberSlots-1.0.2-linux-x86_64.AppImage',
    'CyberSlots-1.0.2-linux-amd64.deb',
    'CyberSlots-1.0.2-linux-x64.tar.gz',
  ];
  const commits = [
    { shortSha: 'abc1234', subject: 'feat(session): add archive delete flow' },
    { shortSha: 'def5678', subject: 'fix(ui): clear skill proposal recheck timer on unmount' },
    { shortSha: 'aaa1111', subject: 'perf(engine): trim wire capture frames' },
    { shortSha: 'bbb2222', subject: 'feat(race): add configurable judge turn' },
    { shortSha: 'ccc3333', subject: 'feat!: drop legacy transport' },
    { shortSha: 'ddd4444', subject: 'chore(release): bump version to 1.0.2' },
    { shortSha: 'eee5555', subject: 'test(engine): add replay scenario' },
  ];
  const md = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.2',
    prevTag: 'v1.0.1',
    commits,
    assetNames: assets,
  });
  assert.match(md, /## 📋 What's Changed/);
  assert.match(md, /### ⚙️ Engines/);
  assert.match(md, /### 🏁 Model Racing/);
  assert.match(md, /### 💬 Chat & Sessions/);
  assert.match(md, /### 🎨 Interface/);
  assert.match(
    md,
    /- \*\*session\*\* add archive delete flow \(\[abc1234\]\(https:\/\/github\.com\/seeyaSisyphus\/cyberslots\/commit\/abc1234\)\)/,
  );
  assert.match(md, /- 🐛 \*\*ui\*\* clear skill proposal recheck timer on unmount/);
  assert.match(md, /- ⚡ \*\*engine\*\* trim wire capture frames/);
  assert.match(md, /- ⚠️ drop legacy transport/);
  assert.match(md, /<details>[\s\S]*<summary>Maintenance \(2\)<\/summary>/);
  assert.match(md, /- \*\*chore\(release\)\*\* bump version to 1\.0\.2/);
  assert.match(md, /- \*\*test\(engine\)\*\* add replay scenario/);
  assert.doesNotMatch(md, /^## Features/m);
  assert.match(md, /### Download based on your OS:/);
  assert.match(md, /\| Windows \| /);
  assert.match(md, /\| macOS \| /);
  assert.match(md, /\| Linux \| /);
  assert.match(md, /\[ChangeLog\]\(https:\/\/github\.com\/seeyaSisyphus\/cyberslots\/compare\/v1\.0\.1\.\.\.v1\.0\.2\)/);

  const withHighlights = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.2',
    prevTag: 'v1.0.1',
    commits,
    assetNames: assets,
    highlights:
      '## ✨ New in this release\n\n- ⚙️ **Big news**\n\n<details>\n<summary>🇨🇳 中文更新说明</summary>\n\n### ✨ 本版本新增\n\n- ⚙️ **重磅更新**\n\n</details>',
  });
  assert.match(
    withHighlights,
    /^## ✨ New in this release\n\n- ⚙️ \*\*Big news\*\*[\s\S]*<summary>🇨🇳 中文更新说明<\/summary>[\s\S]*<details>\n<summary>📋 Commit Log \(7 commits\)<\/summary>/,
  );
  assert.doesNotMatch(withHighlights, /^## 📋 What's Changed/m);
  assert.match(withHighlights, /### ⚙️ Engines/);
  assert.match(withHighlights, /### 🔧 Maintenance \(2\)/);
  assert.doesNotMatch(withHighlights, /<summary>Maintenance \(2\)<\/summary>/);

  const withHighlightsSingle = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.2',
    commits: [{ shortSha: 'abc1234', subject: 'feat(race): single commit' }],
    assetNames: [],
    highlights: '## ✨ New in this release\n\n- 🏁 **Race**',
  });
  assert.match(withHighlightsSingle, /<summary>📋 Commit Log \(1 commit\)<\/summary>/);

  const withHighlightsEmpty = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.2',
    commits: [],
    assetNames: [],
    highlights: '## ✨ New in this release\n\n- Notes only',
  });
  assert.doesNotMatch(withHighlightsEmpty, /Commit Log/);
  assert.doesNotMatch(withHighlightsEmpty, /## What's Changed/);

  const plain = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.2',
    subjects: ['fix(session): handle empty state'],
    assetNames: [],
  });
  assert.match(plain, /- 🐛 \*\*session\*\* handle empty state/);

  const fallback = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.2',
    commits: [],
    assetNames: [],
  });
  assert.match(fallback, /## What's Changed\n\nRelease v1\.0\.2\./);

  // --- 外部贡献者汇总与脱敏正反例 ---
  const parsedLog = parseGitLogOutput(
    [
      '111aaaa\x1fseeyaSisyphus\x1f123+seeyaSisyphus@users.noreply.github.com\x1ffix(ui): maintainer\x1f\n\x1e',
      '222bbbb\x1fAlice\x1f456+alice-dev@users.noreply.github.com\x1ffix(win): detect path\x1fCloses #37\nCo-authored-by: Bob Helper <bob@users.noreply.github.com>\nCo-authored-by: Carol Name <carol@example.org>\n\x1e',
      '333cccc\x1fAlice\x1f456+alice-dev@users.noreply.github.com\x1ffeat(win): second commit\x1f\n\x1e',
      '444dddd\x1fdependabot[bot]\x1f49699333+dependabot[bot]@users.noreply.github.com\x1fchore(deps): bump\x1f\n\x1e',
      '555eeee\x1fDave Helper\x1fdave@example.org\x1ffix(cli): plain name\x1f\n\x1e',
      '666ffff\x1fexcluded-user\x1fexcluded-user@users.noreply.github.com\x1ffix(cli): skip me\x1f\n\x1e',
    ].join(''),
  );
  assert.equal(parsedLog.length, 6);
  const withContribs = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.3',
    prevTag: 'v1.0.2',
    commits: parsedLog,
    assetNames: [],
    excludeAuthors: ['excluded-user'],
    highlights: '## ✨ New in this release\n\n- A',
  });
  assert.match(withContribs, /## 🙌 Contributors/);
  assert.match(withContribs, /- \[@alice-dev\]\(https:\/\/github\.com\/alice-dev\) \(\[222bbbb\]\(https:\/\/github\.com\/seeyaSisyphus\/cyberslots\/commit\/222bbbb\), \[333cccc\]\(https:\/\/github\.com\/seeyaSisyphus\/cyberslots\/commit\/333cccc\)\)/);
  assert.match(withContribs, /- \[@bob\]\(https:\/\/github\.com\/bob\) \(\[222bbbb\]/);
  assert.match(withContribs, /- Carol Name \(\[222bbbb\]/);
  assert.match(withContribs, /- Dave Helper \(\[555eeee\]/);
  assert.doesNotMatch(withContribs, /seeyaSisyphus\]\(https:\/\/github\.com\/seeyaSisyphus/);
  assert.doesNotMatch(withContribs, /dependabot/i);
  assert.doesNotMatch(withContribs, /excluded-user/i);
  assert.doesNotMatch(withContribs, /@example\.org|@users\.noreply\.github\.com/i);
  assert.doesNotMatch(withContribs, /github\.com\/Carol Name|github\.com\/Dave Helper/);

  const withManualContribs = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.3',
    commits: parsedLog,
    assetNames: [],
    highlights: '## ✨ New in this release\n\n- A\n\n## 🙌 Contributors\n\n- [@alice-dev](https://github.com/alice-dev) (#38)',
  });
  assert.equal((withManualContribs.match(/## 🙌 Contributors/g) ?? []).length, 1);

  const withoutExternal = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.3',
    commits: [parsedLog[0], parsedLog[3]],
    assetNames: [],
  });
  assert.doesNotMatch(withoutExternal, /## 🙌 Contributors/);

  // --- 双语校验正反例 ---
  const validBilingual = [
    '## ✨ New in this release',
    '',
    '- ⚙️ **Faster startup** — trims initial load latency.',
    '',
    '## 🐛 Bug fixes',
    '',
    '- 🧹 **Session cleanup** — removes stale temp files on exit.',
    '',
    '<details>',
    '<summary>🇨🇳 中文更新说明</summary>',
    '',
    '### ✨ 本版本新增',
    '',
    '- ⚙️ **启动更快** — 缩短冷启动耗时。',
    '',
    '</details>',
    '',
  ].join('\n');
  assert.deepEqual(validateReleaseNotesHighlight(validBilingual, 'valid.md'), []);

  const validZhComment = [
    '## ✨ New in this release',
    '',
    '- ⚙️ **Feature** — user summary.',
    '',
    '<details>',
    '<summary>Localized Notes</summary>',
    '<!-- release-notes:zh -->',
    '',
    '- ⚙️ **功能** — 用户向说明。',
    '',
    '</details>',
  ].join('\n');
  assert.deepEqual(validateReleaseNotesHighlight(validZhComment, 'zh-comment.md'), []);

  const validWithFence = [
    '## ✨ New in this release',
    '',
    '- ⚙️ **Markdown rendering** — preserves fenced tags:',
    '',
    '```html',
    '<details><summary>literal sample</summary></details>',
    '```',
    '',
    '<details>',
    '<summary>🇨🇳 中文更新说明</summary>',
    '',
    '- ⚙️ **渲染优化** — 围栏内的折叠标签字面量不会误触折叠。',
    '',
    '</details>',
  ].join('\n');
  assert.deepEqual(validateReleaseNotesHighlight(validWithFence, 'fenced.md'), []);

  const expectInvalid = (label, text, needle) => {
    const errs = validateReleaseNotesHighlight(text, `${label}.md`);
    assert.ok(
      errs.some((e) => e.includes(needle)),
      `${label} 应检出「${needle}」，实际：${errs.join('；') || '（空）'}`,
    );
  };
  expectInvalid('empty', '   \n', '内容为空');
  expectInvalid('unclosed-fence', '## ✨ New\n\n```ts\nconst x = 1;\n', '未闭合的代码围栏');
  expectInvalid('unclosed-details', '## ✨ New\n\n- A\n\n<details>\n<summary>🇨🇳 中文更新说明</summary>\n\n- 甲\n', '未闭合的 <details>');
  expectInvalid('extra-close', '## ✨ New\n\n- A\n</details>\n', '多余的 </details>');
  expectInvalid('stray-summary', '## ✨ New\n\n<summary>🇨🇳 中文更新说明</summary>\n', '必须位于 <details> 折叠块内部');
  expectInvalid('missing-en-main', '<details>\n<summary>🇨🇳 中文更新说明</summary>\n\n- 甲\n</details>', '缺少英文主屏');
  expectInvalid('cjk-in-en', validBilingual.replace('trims initial load latency', '缩短加载耗时'), '禁止出现中文');
  expectInvalid('fullwidth-in-en', validBilingual.replace('load latency.', 'load latency，'), '禁止出现中文');
  expectInvalid('missing-zh-fold', '## ✨ New in this release\n\n- ⚙️ **Feature** — summary.', '缺少中文折叠块');
  expectInvalid(
    'empty-zh-fold',
    '## ✨ New\n\n- A\n\n<details>\n<summary>🇨🇳 中文更新说明</summary>\n\n</details>',
    '中文折叠块正文为空',
  );
  // 动态拼接占位编号，避免被 scripts/agents-md.mjs 的 CODE_REF_RE 识别为代码引用
  const fakeContractRef = '契' + '约 999';
  expectInvalid('contract-in-en', validBilingual.replace('trims initial load latency', `see ${fakeContractRef}`), '内部契约编号');
  expectInvalid('contract-in-zh', validBilingual.replace('缩短冷启动耗时', `见${fakeContractRef}`), '内部契约编号');
  expectInvalid('dup-whats-changed', `${validBilingual}\n## 📋 What's Changed\n\n- foo\n`, "What's Changed");
  expectInvalid('dup-os-table', `${validBilingual}\n### Download based on your OS:\n`, 'Download based on your OS');
  expectInvalid(
    'dup-commit-log',
    `${validBilingual}\n<details>\n<summary>📋 Commit Log (3 commits)</summary>\n\n- a\n\n</details>\n`,
    'Commit Log',
  );
  expectInvalid(
    'dup-maintenance',
    `${validBilingual}\n<details>\n<summary>Maintenance (2)</summary>\n\n- chore\n\n</details>\n`,
    'Maintenance',
  );
  expectInvalid(
    'dup-dl-badge',
    `${validBilingual}\n![dl](https://img.shields.io/github/downloads/a/b/v1.0.0/total)\n`,
    '下载量徽章',
  );
  expectInvalid(
    'dup-changelog',
    `${validBilingual}\n**List of all changes**: [ChangeLog](https://github.com/a/b/compare/v1.0.0...v1.0.1)\n`,
    'ChangeLog',
  );

  // --- 目录扫描正反例 ---
  const tmpRoot = mkdtempSync(join(tmpdir(), 'cs-release-notes-'));
  try {
    const missingRes = checkReleaseNotesDir(tmpRoot);
    assert.ok(missingRes.problems.some((p) => p.includes('缺少 .github/release-notes')));

    const notesDir = join(tmpRoot, '.github', 'release-notes');
    mkdirSync(notesDir, { recursive: true });
    const emptyDirRes = checkReleaseNotesDir(tmpRoot);
    assert.ok(emptyDirRes.problems.some((p) => p.includes('空扫描拒绝')));

    writeFileSync(join(notesDir, '1.1.4.md'), validBilingual, 'utf8');
    const badNameRes = checkReleaseNotesDir(tmpRoot);
    assert.ok(badNameRes.problems.some((p) => p.includes('必须带 v 前缀')));

    rmSync(join(notesDir, '1.1.4.md'));
    writeFileSync(join(notesDir, 'v1.1.4.md'), validBilingual, 'utf8');
    writeFileSync(join(notesDir, 'README.md'), '# Release notes\n', 'utf8');
    assert.equal(resolveHighlights({ tag: 'v1.1.4', repoRoot: tmpRoot }), validBilingual.trim());
    assert.equal(resolveHighlights({ tag: 'v9.9.9', repoRoot: tmpRoot }), '');
    const goodDirRes = checkReleaseNotesDir(tmpRoot);
    assert.deepEqual(goodDirRes.problems, []);
    assert.equal(goodDirRes.checkedCount, 1);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  // --- 真实仓库发布说明 + 真实双处接线校验 ---
  const realDirRes = checkReleaseNotesDir(ROOT);
  assert.deepEqual(realDirRes.problems, [], `真实 .github/release-notes/ 校验失败：${realDirRes.problems.join('；')}`);
  assert.ok(realDirRes.checkedCount >= 1);

  const realWiring = readActualWiring(ROOT);
  assert.deepEqual(checkWiring(realWiring), [], `真实门禁接线校验失败：${checkWiring(realWiring).join('；')}`);

  const goodWiring = {
    pkg: {
      scripts: {
        'typecheck:web': 'tsc --noEmit && node scripts/release-notes.mjs --check && node scripts/release-notes.mjs --selftest',
      },
    },
    gatesSrc: [
      "'release-notes:check': { cmd: process.execPath, args: ['scripts/release-notes.mjs', '--check'] },",
      "'release-notes:selftest': { cmd: process.execPath, args: ['scripts/release-notes.mjs', '--selftest'] },",
      "'ci-static': ['typecheck', 'release-notes:check', 'release-notes:selftest'],",
    ].join('\n'),
  };
  assert.deepEqual(checkWiring(goodWiring), []);
  assert.ok(
    checkWiring({
      ...goodWiring,
      pkg: { scripts: { 'typecheck:web': 'tsc --noEmit && node scripts/release-notes.mjs --selftest' } },
    }).some((p) => p.includes('--check')),
  );
  assert.ok(
    checkWiring({
      ...goodWiring,
      pkg: { scripts: { 'typecheck:web': 'tsc --noEmit && node scripts/release-notes.mjs --check' } },
    }).some((p) => p.includes('--selftest')),
  );
  assert.ok(
    checkWiring({
      ...goodWiring,
      gatesSrc: goodWiring.gatesSrc.replace("'release-notes:check', ", ''),
    }).some((p) => p.includes('ci-static')),
  );
  assert.ok(
    checkWiring({
      ...goodWiring,
      gatesSrc: goodWiring.gatesSrc.replace(", 'release-notes:selftest'", ''),
    }).some((p) => p.includes('ci-static')),
  );

  console.log('[release-notes] selftest OK（格式化 + 双语/目录正反例 + 真实仓库 + typecheck:web/ci-static 接线全通过）');
}

function main() {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] ?? '' : '';
  };
  if (args.includes('--selftest')) {
    runSelftest();
    return;
  }
  if (args.includes('--check')) {
    const eqRoot = args.find((a) => a.startsWith('--root='));
    const customRoot = eqRoot ? eqRoot.slice('--root='.length) : get('--root');
    const rootDir = customRoot ? resolve(customRoot) : ROOT;
    runCheck(rootDir, !customRoot);
    return;
  }
  const repo = get('--repo');
  const tag = get('--tag');
  if (!repo || !tag) {
    console.error(
      'Usage: release-notes.mjs --repo owner/name --tag vX.Y.Z [--assets a,b] [--prev vX.Y.W] [--highlights file] [--exclude-authors a,b] [--out file] | --check | --selftest',
    );
    process.exit(2);
  }
  const prevTag = get('--prev') || detectPrevTag(tag);
  const assetsArg = get('--assets');
  const assetNames = assetsArg ? assetsArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const excludeArg = get('--exclude-authors');
  const excludeAuthors = excludeArg ? excludeArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const commits = readGitCommits(prevTag, tag);
  const highlights = resolveHighlights({ tag, highlightsPath: get('--highlights') });
  const md = formatReleaseNotes({ repo, tag, prevTag, commits, assetNames, highlights, excludeAuthors });
  const out = get('--out');
  if (out) writeFileSync(out, md, 'utf8');
  else process.stdout.write(md);
}

if (isDirectExecution(import.meta.url)) {
  main();
}
