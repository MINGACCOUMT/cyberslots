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
 *   node scripts/release-notes.mjs --selftest
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const CONV_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i;
const SHIPPING_KINDS = new Set(['feat', 'fix', 'perf']);
const KIND_ICON = { fix: '🐛 ', perf: '⚡ ' };
const BREAKING_ICON = '⚠️ ';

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

/** Format full GitHub Release Markdown body. */
export function formatReleaseNotes({ repo, tag, prevTag, commits, subjects, assetNames, highlights = '' }) {
  const entries = parseConventionalCommits(commits ?? subjects ?? []);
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

function readGitCommits(prevTag, tag) {
  const range = prevTag ? `${prevTag}..${tag}` : tag;
  const out = execFileSync('git', ['log', '--no-merges', '--format=%h%x09%s', range], { encoding: 'utf8' });
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      if (tab < 0) return { shortSha: '', subject: line };
      return { shortSha: line.slice(0, tab), subject: line.slice(tab + 1) };
    });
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

  console.log('[release-notes] selftest OK');
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    runSelftest();
    return;
  }
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] ?? '' : '';
  };
  const repo = get('--repo');
  const tag = get('--tag');
  if (!repo || !tag) {
    console.error(
      'Usage: release-notes.mjs --repo owner/name --tag vX.Y.Z [--assets a,b] [--prev vX.Y.W] [--highlights file] [--out file]',
    );
    process.exit(2);
  }
  const prevTag = get('--prev') || detectPrevTag(tag);
  const assetsArg = get('--assets');
  const assetNames = assetsArg ? assetsArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const commits = readGitCommits(prevTag, tag);
  const highlights = resolveHighlights({ tag, highlightsPath: get('--highlights') });
  const md = formatReleaseNotes({ repo, tag, prevTag, commits, assetNames, highlights });
  const out = get('--out');
  if (out) writeFileSync(out, md, 'utf8');
  else process.stdout.write(md);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
