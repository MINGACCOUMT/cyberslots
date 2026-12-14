#!/usr/bin/env node
/**
 * doc-budget-guard — 全仓文档体量与结构防膨胀守卫（契约 815）。
 *
 * 根治问题：单文件无限追加（如原 6 MB 的 00-changelog.md / index.md 被改 1000+ 次）
 * 会令 Git pack delta 失控并拖垮 clone 体积与上下文窗口。
 *
 * 守卫面：
 *   D1  docs/features/index.md —— 纯导航入口：≤ 32 KB，禁止包含 `> 🆕 ` 流水条目
 *   D2  docs/features/00-changelog.md —— 纯周索引：≤ 32 KB，禁止 `> 🆕 ` 正文，与 changelog/*.md 双向链接闭环
 *   D3  docs/features/changelog/*.md —— 严格 ISO 周命名 YYYY-Www.md，≤ 512 KB（历史超标走棘轮基线只减不增），
 *       每文件最多 1 行 `> 最后更新：`（防逐条复读）
 *   D4  docs/bug-patterns/** —— index.md ≤ 24 KB、活跃行 ≤ 30、禁内嵌归档大表（须落 archive*.md）、
 *       Top 5 高频与活跃表严格一致、跨 index + archive*.md 全局 BP ID 唯一、BP-*.md ≤ 32 KB、archive*.md ≤ 256 KB
 *   D5  docs/features/04-features/*.md ≤ 200 KB & 其余 docs/**\/*.md ≤ 256 KB（存量超标记入棘轮基线只减不增，
 *       降回预算内或删除后报陈旧基线）
 *
 * 命令：
 *   node scripts/doc-budget-guard.mjs                    # 真实扫描
 *   node scripts/doc-budget-guard.mjs --json             # 机器可读输出
 *   node scripts/doc-budget-guard.mjs --root <dir>       # 扫描指定目录
 *   node scripts/doc-budget-guard.mjs --selftest         # 合成反例自检 + 接线校验（契约 205）
 *
 * 退出码：0 通过 / 1 违规 / 2 用法或结构错误。
 * 零新增依赖（仅用 Node stdlib）。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASELINE_REL = 'scripts/doc-budget-baseline.json';

const WEEKLY_FILE_RE = /^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])\.md$/u;
const BP_ID_RE = /^BP-[A-Z]+-\d{3}$/u;
const CHANGELOG_LINK_RE = /\(changelog\/([^)\s]+\.md)\)/gu;
const NEW_ENTRY_RE = /^> 🆕 /gmu;
const LAST_UPDATED_RE = /^> 最后更新：/gmu;

const DEFAULT_POLICY = Object.freeze({
  indexMaxBytes: 32768,
  changelogIndexMaxBytes: 32768,
  weeklyChangelogMaxBytes: 524288,
  weeklyMaxLastUpdatedLines: 1,
  bugPatternIndexMaxBytes: 24576,
  bugPatternMaxActiveRows: 30,
  bugPatternDetailMaxBytes: 32768,
  bugPatternArchiveMaxBytes: 262144,
  featureModuleMaxBytes: 204800,
  genericDocMaxBytes: 262144,
});

function toPosix(p) {
  return p.replaceAll(path.sep, '/');
}

function walkMarkdown(dir, rootDir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, rootDir, out);
    else if (entry.name.endsWith('.md')) out.push(toPosix(path.relative(rootDir, full)));
  }
  return out.sort();
}

export function readBaseline(rootDir = ROOT) {
  const file = path.join(rootDir, BASELINE_REL);
  if (!existsSync(file)) throw new Error(`缺少基线文件：${BASELINE_REL}`);
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${BASELINE_REL} 顶层必须是 JSON object`);
  }
  if (parsed.version !== 1) throw new Error(`${BASELINE_REL} version 必须为 1`);
  if (!parsed.policy || typeof parsed.policy !== 'object' || Array.isArray(parsed.policy)) {
    throw new Error(`${BASELINE_REL} 缺少 policy`);
  }
  if (!parsed.grandfathered || typeof parsed.grandfathered !== 'object' || Array.isArray(parsed.grandfathered)) {
    throw new Error(`${BASELINE_REL} 缺少 grandfathered`);
  }
  const policy = { ...DEFAULT_POLICY };
  for (const key of Object.keys(DEFAULT_POLICY)) {
    const val = parsed.policy[key];
    if (!Number.isSafeInteger(val) || val <= 0) {
      throw new Error(`${BASELINE_REL} policy.${key} 必须是正整数`);
    }
    policy[key] = val;
  }
  const grandfathered = new Map();
  for (const [k, v] of Object.entries(parsed.grandfathered)) {
    if (!k.startsWith('docs/') || !k.endsWith('.md') || k.includes('\\') || k.includes('..')) {
      throw new Error(`${BASELINE_REL} grandfathered 键非法：${k}`);
    }
    if (!Number.isSafeInteger(v) || v <= 0) {
      throw new Error(`${BASELINE_REL} grandfathered["${k}"] 必须是正整数`);
    }
    grandfathered.set(k, v);
  }
  return { policy, grandfathered };
}

function defaultLimitFor(rel, policy) {
  if (rel === 'docs/features/index.md') return policy.indexMaxBytes;
  if (rel === 'docs/features/00-changelog.md') return policy.changelogIndexMaxBytes;
  if (rel.startsWith('docs/features/changelog/')) return policy.weeklyChangelogMaxBytes;
  if (rel === 'docs/bug-patterns/index.md') return policy.bugPatternIndexMaxBytes;
  if (/^docs\/bug-patterns\/BP-[A-Z]+-\d{3}\.md$/u.test(rel)) return policy.bugPatternDetailMaxBytes;
  if (/^docs\/bug-patterns\/archive(?:-[0-9]{4})?\.md$/u.test(rel)) return policy.bugPatternArchiveMaxBytes;
  if (rel.startsWith('docs/features/04-features/') && rel !== 'docs/features/04-features/README.md') {
    return policy.featureModuleMaxBytes;
  }
  return policy.genericDocMaxBytes;
}

function parseBpTableRows(sectionText) {
  const rows = [];
  for (const rawLine of sectionText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map((c) => c.trim());
    if (cells.length < 3) continue;
    if (!BP_ID_RE.test(cells[0])) continue;
    rows.push(cells);
  }
  return rows;
}

function splitSections(markdown) {
  const sections = new Map();
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
  let cur = '__preamble__';
  let buf = [];
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/u.exec(line);
    if (m) {
      sections.set(cur, buf.join('\n'));
      cur = m[1];
      buf = [];
    } else {
      buf.push(line);
    }
  }
  sections.set(cur, buf.join('\n'));
  return sections;
}

export function auditDocs(rootDir = ROOT) {
  const { policy, grandfathered } = readBaseline(rootDir);
  const violations = [];
  const stats = {
    scannedDocs: 0,
    weeklyShards: 0,
    featureModules: 0,
    bugPatternsActive: 0,
    bugPatternsArchived: 0,
    grandfatheredCount: grandfathered.size,
  };

  const docsDir = path.join(rootDir, 'docs');
  const mdFiles = walkMarkdown(docsDir, rootDir);
  stats.scannedDocs = mdFiles.length;
  if (mdFiles.length === 0) {
    violations.push('docs/ 扫描到 0 个 Markdown 文件（空扫描拒绝）');
    return { ok: false, violations, stats };
  }

  const fileSizes = new Map();
  for (const rel of mdFiles) {
    const abs = path.join(rootDir, rel);
    const bytes = statSync(abs).size;
    fileSizes.set(rel, bytes);
    if (rel.startsWith('docs/features/04-features/') && rel !== 'docs/features/04-features/README.md') {
      stats.featureModules += 1;
    }
  }

  // D1: docs/features/index.md
  const featIndexRel = 'docs/features/index.md';
  if (!fileSizes.has(featIndexRel)) {
    violations.push(`D1: 缺少 ${featIndexRel}`);
  } else {
    const text = readFileSync(path.join(rootDir, featIndexRel), 'utf8');
    const newEntries = (text.match(NEW_ENTRY_RE) ?? []).length;
    if (newEntries > 0) {
      violations.push(`D1: ${featIndexRel} 含 ${newEntries} 条 \`> 🆕\` 变更流水（禁止双写，只许放 docs/features/changelog/YYYY-Www.md）`);
    }
  }

  // D2 & D3: docs/features/00-changelog.md + docs/features/changelog/*.md
  const clIndexRel = 'docs/features/00-changelog.md';
  const weeklyFiles = mdFiles.filter((f) => f.startsWith('docs/features/changelog/'));
  stats.weeklyShards = weeklyFiles.length;
  if (weeklyFiles.length === 0) {
    violations.push('D3: docs/features/changelog/ 扫描到 0 个周分片文件（空扫描拒绝）');
  }
  const weeklyNames = new Set();
  for (const rel of weeklyFiles) {
    const base = path.basename(rel);
    weeklyNames.add(base);
    if (!WEEKLY_FILE_RE.test(base)) {
      violations.push(`D3: ${rel} 文件名不符合 ISO 周格式 YYYY-Www.md`);
    }
    const text = readFileSync(path.join(rootDir, rel), 'utf8');
    const luCount = (text.match(LAST_UPDATED_RE) ?? []).length;
    if (luCount > policy.weeklyMaxLastUpdatedLines) {
      violations.push(
        `D3: ${rel} 含 ${luCount} 行 \`> 最后更新：\`（上限 ${policy.weeklyMaxLastUpdatedLines}，禁止每条下面重复写总结行）`,
      );
    }
  }

  if (!fileSizes.has(clIndexRel)) {
    violations.push(`D2: 缺少 ${clIndexRel}`);
  } else {
    const clText = readFileSync(path.join(rootDir, clIndexRel), 'utf8');
    const newEntries = (clText.match(NEW_ENTRY_RE) ?? []).length;
    if (newEntries > 0) {
      violations.push(`D2: ${clIndexRel} 含 ${newEntries} 条 \`> 🆕\` 正文（入口页只保留周索引表，正文须写进 changelog/YYYY-Www.md）`);
    }
    const linked = new Set();
    for (const m of clText.matchAll(CHANGELOG_LINK_RE)) {
      linked.add(m[1]);
    }
    for (const name of weeklyNames) {
      if (!linked.has(name)) {
        violations.push(`D2: docs/features/changelog/${name} 未在 ${clIndexRel} 中登记链接`);
      }
    }
    for (const name of linked) {
      if (!weeklyNames.has(name)) {
        violations.push(`D2: ${clIndexRel} 引用了不存在的周分片 changelog/${name}`);
      }
    }
  }

  // D4: docs/bug-patterns/**
  const bpIndexRel = 'docs/bug-patterns/index.md';
  if (!fileSizes.has(bpIndexRel)) {
    violations.push(`D4: 缺少 ${bpIndexRel}`);
  } else {
    const bpText = readFileSync(path.join(rootDir, bpIndexRel), 'utf8');
    const sections = splitSections(bpText);
    const activeSec = sections.get('活跃模式');
    if (activeSec === undefined) {
      violations.push(`D4: ${bpIndexRel} 缺少 \`## 活跃模式\` 节`);
    } else {
      const activeRows = parseBpTableRows(activeSec);
      stats.bugPatternsActive = activeRows.length;
      if (activeRows.length === 0) {
        violations.push(`D4: ${bpIndexRel} 的 \`## 活跃模式\` 解析到 0 行（空扫描拒绝）`);
      }
      if (activeRows.length > policy.bugPatternMaxActiveRows) {
        violations.push(
          `D4: ${bpIndexRel} 活跃行 ${activeRows.length} > 上限 ${policy.bugPatternMaxActiveRows}（请将稳定/陈旧条目迁入 docs/bug-patterns/archive.md）`,
        );
      }

      // Disallow embedded archive rows inside index.md
      const embeddedArchive = sections.get('归档');
      if (embeddedArchive !== undefined && parseBpTableRows(embeddedArchive).length > 0) {
        violations.push(`D4: ${bpIndexRel} 仍内嵌 \`## 归档\` 表格行（归档条目必须迁出到 docs/bug-patterns/archive.md）`);
      }

      // Check global BP ID uniqueness across active + archive*.md
      const idLocation = new Map();
      const activeCounts = new Map();
      for (const row of activeRows) {
        const id = row[0];
        const count = Number(row[2]);
        if (idLocation.has(id)) {
          violations.push(`D4: BP ID 重复「${id}」（均出现在 ${bpIndexRel}）`);
        } else {
          idLocation.set(id, bpIndexRel);
          activeCounts.set(id, count);
        }
      }

      // Verify Top 5 table is an accurate projection of active table
      const top5Sec = sections.get('Top 5 高频');
      if (top5Sec !== undefined) {
        const top5Rows = parseBpTableRows(top5Sec);
        for (const row of top5Rows) {
          const id = row[0];
          const count = Number(row[2]);
          if (!activeCounts.has(id)) {
            violations.push(`D4: ${bpIndexRel} 的 Top 5 含非活跃条目「${id}」（Top 5 须为活跃表投影）`);
          } else if (activeCounts.get(id) !== count) {
            violations.push(`D4: ${bpIndexRel} 的 Top 5「${id}」次数(${count})与活跃表(${activeCounts.get(id)})不一致`);
          }
        }
      }

      // Scan archive*.md files for uniqueness
      const archiveFiles = mdFiles.filter((f) => /^docs\/bug-patterns\/archive(?:-[0-9]{4})?\.md$/u.test(f));
      if (archiveFiles.length === 0) {
        violations.push('D4: 缺少 docs/bug-patterns/archive.md');
      }
      for (const archRel of archiveFiles) {
        const archText = readFileSync(path.join(rootDir, archRel), 'utf8');
        const archRows = parseBpTableRows(archText);
        stats.bugPatternsArchived += archRows.length;
        for (const row of archRows) {
          const id = row[0];
          if (idLocation.has(id)) {
            violations.push(`D4: BP ID 重复「${id}」（${idLocation.get(id)} 与 ${archRel} 冲突）`);
          } else {
            idLocation.set(id, archRel);
          }
        }
      }
    }
  }

  // D5: Byte budgets + grandfathered ratchet + stale baseline check across all docs/**/*.md
  for (const [rel, bytes] of fileSizes) {
    const defLim = defaultLimitFor(rel, policy);
    const gfLim = grandfathered.get(rel);
    const effectiveLim = gfLim ?? defLim;
    if (bytes > effectiveLim) {
      const hint = rel.startsWith('docs/features/04-features/')
        ? '（大模块请拆分新子文档 04-XXX-<slug>.md 并在原文件留一行链接）'
        : rel.startsWith('docs/features/changelog/')
          ? '（周分片禁止超限或回写历史周）'
          : '（请拆分归档或精简正文）';
      violations.push(`D5: ${rel} 体积 ${bytes} B > 预算 ${effectiveLim} B${hint}`);
    }
  }

  for (const [rel, gfLim] of grandfathered) {
    if (!fileSizes.has(rel)) {
      violations.push(`D5: 基线陈旧 —— ${rel} 在磁盘上已不存在，请从 ${BASELINE_REL} 移除`);
      continue;
    }
    const bytes = fileSizes.get(rel);
    const defLim = defaultLimitFor(rel, policy);
    if (bytes <= defLim) {
      violations.push(
        `D5: 基线可退役 —— ${rel} 当前 ${bytes} B 已低于默认预算 ${defLim} B，请从 ${BASELINE_REL} 移除`,
      );
    } else if (gfLim <= defLim) {
      violations.push(`D5: ${BASELINE_REL} 中 ${rel} 上限 ${gfLim} B 无需登记（已 ≤ 默认预算 ${defLim} B）`);
    }
  }

  return { ok: violations.length === 0, violations, stats };
}

function writeSyntheticRepo(dir) {
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  mkdirSync(path.join(dir, 'docs/features/changelog'), { recursive: true });
  mkdirSync(path.join(dir, 'docs/features/04-features'), { recursive: true });
  mkdirSync(path.join(dir, 'docs/bug-patterns'), { recursive: true });

  writeFileSync(
    path.join(dir, BASELINE_REL),
    JSON.stringify(
      {
        version: 1,
        policy: { ...DEFAULT_POLICY },
        grandfathered: {
          'docs/features/04-features/04-12-big.md': 250000,
          'docs/features/changelog/2026-W40.md': 600000,
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(dir, 'docs/features/index.md'), '# Index\n\n导航页。\n');
  writeFileSync(
    path.join(dir, 'docs/features/00-changelog.md'),
    '# Changelog\n\n- [2026-W50.md](changelog/2026-W50.md)\n- [2026-W40.md](changelog/2026-W40.md)\n',
  );
  writeFileSync(
    path.join(dir, 'docs/features/changelog/2026-W50.md'),
    '# 2026-W50\n\n> 最后更新：2026-12-13\n\n> 🆕 **2026-12-13 追加（demo）**：正文\n',
  );
  writeFileSync(
    path.join(dir, 'docs/features/changelog/2026-W40.md'),
    `# 2026-W40\n\n> 最后更新：2026-10-04\n\n${'a'.repeat(550000)}\n`,
  );
  writeFileSync(path.join(dir, 'docs/features/04-features/04-12-big.md'), 'b'.repeat(240000));
  writeFileSync(path.join(dir, 'docs/features/04-features/04-01-small.md'), '# Small\n');
  writeFileSync(
    path.join(dir, 'docs/bug-patterns/index.md'),
    [
      '# BP',
      '',
      '## Top 5 高频',
      '| ID | 症状 | 次数 | 域 | 修复模式 |',
      '|---|---|---:|---|---|',
      '| BP-ENG-001 | 症状一 | 5 | engine | 修法一 |',
      '',
      '## 活跃模式',
      '| ID | 症状 | 次数 | 域 | 修复模式 | 状态 | 最后出现 |',
      '|---|---|---:|---|---|---|---|',
      '| BP-ENG-001 | 症状一 | 5 | engine | 修法一 | ✅ | 2026-12-10 |',
      '',
    ].join('\n'),
  );
  writeFileSync(
    path.join(dir, 'docs/bug-patterns/archive.md'),
    [
      '# Archive',
      '| ID | 症状 | 次数 | 域 | 修复模式 | 归档日期 | 备注 |',
      '|---|---|---:|---|---|---|---|',
      '| BP-ENG-002 | 症状二 | 1 | engine | 修法二 | 2026-12-15 | 归档 |',
      '',
    ].join('\n'),
  );
  writeFileSync(path.join(dir, 'docs/bug-patterns/BP-ENG-001.md'), '# BP-ENG-001\n');
}

function selftest() {
  const failures = [];
  const runCase = (name, mutate, expectSubstring) => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'cs-doc-budget-'));
    try {
      writeSyntheticRepo(tmp);
      mutate(tmp);
      const res = auditDocs(tmp);
      if (expectSubstring === null) {
        if (!res.ok) failures.push(`[${name}] 正例误红：${res.violations.join('；')}`);
      } else if (res.ok || !res.violations.some((v) => v.includes(expectSubstring))) {
        failures.push(
          `[${name}] 反例未命中「${expectSubstring}」：ok=${res.ok} violations=${res.violations.join('；')}`,
        );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Positive control
  runCase('clean-synthetic', () => {}, null);

  // D1 negative cases
  runCase(
    'D1-index-stream',
    (d) => writeFileSync(path.join(d, 'docs/features/index.md'), '# Index\n> 🆕 **2026-12-15 追加**：偷写\n'),
    'D1:',
  );
  runCase(
    'D1-index-size',
    (d) => writeFileSync(path.join(d, 'docs/features/index.md'), 'x'.repeat(33000)),
    'D5: docs/features/index.md',
  );

  // D2 negative cases
  runCase(
    'D2-changelog-body',
    (d) =>
      writeFileSync(
        path.join(d, 'docs/features/00-changelog.md'),
        '# CL\n> 🆕 **2026-12-15 追加**：偷写\n- [2026-W50.md](changelog/2026-W50.md)\n- [2026-W40.md](changelog/2026-W40.md)\n',
      ),
    'D2:',
  );
  runCase(
    'D2-unlinked-week',
    (d) => writeFileSync(path.join(d, 'docs/features/changelog/2026-W51.md'), '# W51\n'),
    '未在 docs/features/00-changelog.md 中登记链接',
  );
  runCase(
    'D2-dead-link',
    (d) =>
      writeFileSync(
        path.join(d, 'docs/features/00-changelog.md'),
        '# CL\n- [2026-W50.md](changelog/2026-W50.md)\n- [2026-W40.md](changelog/2026-W40.md)\n- [2026-W99.md](changelog/2026-W99.md)\n',
      ),
    '不存在的周分片',
  );

  // D3 negative cases
  runCase(
    'D3-bad-filename',
    (d) => {
      writeFileSync(path.join(d, 'docs/features/changelog/2026-12.md'), '# Monthly\n');
      writeFileSync(
        path.join(d, 'docs/features/00-changelog.md'),
        '# CL\n- [2026-W50.md](changelog/2026-W50.md)\n- [2026-W40.md](changelog/2026-W40.md)\n- [2026-12.md](changelog/2026-12.md)\n',
      );
    },
    '不符合 ISO 周格式',
  );
  runCase(
    'D3-duplicate-last-updated',
    (d) =>
      writeFileSync(
        path.join(d, 'docs/features/changelog/2026-W50.md'),
        '# W50\n> 最后更新：2026-12-12\n> 最后更新：2026-12-13\n',
      ),
    '行 `> 最后更新：`',
  );
  runCase(
    'D3-grandfathered-growth',
    (d) =>
      writeFileSync(
        path.join(d, 'docs/features/changelog/2026-W40.md'),
        `# 2026-W40\n\n> 最后更新：2026-10-04\n\n${'a'.repeat(600001)}\n`,
      ),
    'D5: docs/features/changelog/2026-W40.md',
  );

  // D4 negative cases
  runCase(
    'D4-active-over-30',
    (d) => {
      const rows = Array.from({ length: 31 }, (_, i) => `| BP-ENG-${String(i + 10).padStart(3, '0')} | s | 1 | engine | f | ✅ | 2026-12-10 |`);
      writeFileSync(
        path.join(d, 'docs/bug-patterns/index.md'),
        `# BP\n\n## 活跃模式\n| ID | 症状 | 次数 | 域 | 修复模式 | 状态 | 最后出现 |\n|---|---|---:|---|---|---|---|\n${rows.join('\n')}\n`,
      );
    },
    '活跃行 31 > 上限 30',
  );
  runCase(
    'D4-duplicate-id-cross-file',
    (d) =>
      writeFileSync(
        path.join(d, 'docs/bug-patterns/archive.md'),
        '# Arch\n| ID | 症状 | 次数 | 域 | 修复模式 | 归档日期 | 备注 |\n|---|---|---:|---|---|---|---| \n| BP-ENG-001 | 冲突 | 1 | engine | f | 2026-12-15 | x |\n',
      ),
    'BP ID 重复「BP-ENG-001」',
  );
  runCase(
    'D4-embedded-archive',
    (d) =>
      writeFileSync(
        path.join(d, 'docs/bug-patterns/index.md'),
        [
          '# BP',
          '## 活跃模式',
          '| ID | 症状 | 次数 | 域 | 修复模式 | 状态 | 最后出现 |',
          '|---|---|---:|---|---|---|---|',
          '| BP-ENG-001 | s | 5 | engine | f | ✅ | 2026-12-10 |',
          '## 归档',
          '| ID | 症状 | 次数 | 归档日期 | 备注 |',
          '|---|---|---:|---|---|',
          '| BP-ENG-009 | old | 1 | 2026-11-01 | x |',
        ].join('\n'),
      ),
    '仍内嵌 `## 归档`',
  );
  runCase(
    'D4-top5-mismatch',
    (d) =>
      writeFileSync(
        path.join(d, 'docs/bug-patterns/index.md'),
        [
          '# BP',
          '## Top 5 高频',
          '| ID | 症状 | 次数 | 域 | 修复模式 |',
          '|---|---|---:|---|---|',
          '| BP-ENG-001 | 症状一 | 99 | engine | 修法一 |',
          '## 活跃模式',
          '| ID | 症状 | 次数 | 域 | 修复模式 | 状态 | 最后出现 |',
          '|---|---|---:|---|---|---|---|',
          '| BP-ENG-001 | 症状一 | 5 | engine | 修法一 | ✅ | 2026-12-10 |',
        ].join('\n'),
      ),
    '次数(99)与活跃表(5)不一致',
  );
  runCase(
    'D4-detail-oversize',
    (d) => writeFileSync(path.join(d, 'docs/bug-patterns/BP-ENG-001.md'), 'd'.repeat(33000)),
    'D5: docs/bug-patterns/BP-ENG-001.md',
  );

  // D5 negative cases
  runCase(
    'D5-new-feature-oversize',
    (d) => writeFileSync(path.join(d, 'docs/features/04-features/04-99-huge.md'), 'f'.repeat(205000)),
    'D5: docs/features/04-features/04-99-huge.md',
  );
  runCase(
    'D5-grandfathered-feature-growth',
    (d) => writeFileSync(path.join(d, 'docs/features/04-features/04-12-big.md'), 'b'.repeat(250001)),
    'D5: docs/features/04-features/04-12-big.md',
  );
  runCase(
    'D5-stale-grandfathered',
    (d) => writeFileSync(path.join(d, 'docs/features/04-features/04-12-big.md'), '# shrunk\n'),
    '基线可退役',
  );
  runCase(
    'D5-generic-doc-oversize',
    (d) => writeFileSync(path.join(d, 'docs/huge-design.md'), 'g'.repeat(263000)),
    'D5: docs/huge-design.md',
  );

  // Real wiring checks (BP-PROC-001)
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const web = pkg.scripts?.['typecheck:web'] ?? '';
  if (!web.includes('node scripts/doc-budget-guard.mjs &&')) {
    failures.push('[wiring] package.json typecheck:web 未接真实 doc-budget-guard.mjs');
  }
  if (!web.includes('node scripts/doc-budget-guard.mjs --selftest')) {
    failures.push('[wiring] package.json typecheck:web 未接 doc-budget-guard.mjs --selftest');
  }
  const gatesSrc = readFileSync(path.join(ROOT, 'scripts/run-gates.mjs'), 'utf8');
  const ciStatic = /'ci-static':\s*\[([\s\S]*?)\]/u.exec(gatesSrc)?.[1] ?? '';
  if (!ciStatic.includes("'doc-budget'") || !ciStatic.includes("'doc-budget:selftest'")) {
    failures.push('[wiring] scripts/run-gates.mjs ci-static 未同时接 doc-budget 与 doc-budget:selftest');
  }

  if (failures.length) {
    console.error('doc-budget-guard --selftest 失败：');
    for (const f of failures) console.error('  ✗ ' + f);
    process.exit(1);
  }
  console.log('doc-budget-guard --selftest: OK（18 组正反例 + typecheck:web / ci-static 真实接线全通过）');
}

function parseArgs(argv) {
  let root = ROOT;
  let json = false;
  let doSelftest = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--selftest') doSelftest = true;
    else if (a === '--json') json = true;
    else if (a === '--root') {
      if (!argv[++i]) throw new Error('--root 缺少目录参数');
      root = path.resolve(argv[i]);
    } else if (a.startsWith('--root=')) root = path.resolve(a.slice(7));
    else if (a === '--help' || a === '-h') {
      console.log('用法：node scripts/doc-budget-guard.mjs [--root <dir>] [--json] [--selftest]');
      return null;
    } else if (a !== '--') {
      throw new Error(`未知参数：${a}`);
    }
  }
  return { root, json, doSelftest };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[doc-budget-guard] 参数错误：${err.message}`);
    process.exit(2);
  }
  if (opts === null) process.exit(0);
  if (opts.doSelftest) {
    selftest();
  } else {
    let res;
    try {
      res = auditDocs(opts.root);
    } catch (err) {
      console.error(`[doc-budget-guard] 执行错误：${err.message}`);
      process.exit(2);
    }
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res.ok) {
      console.error(`[doc-budget-guard] 失败（${res.violations.length} 项违规）：`);
      for (const v of res.violations) console.error('  ✗ ' + v);
    } else {
      console.log(
        `[doc-budget-guard] 通过（扫描 ${res.stats.scannedDocs} 篇 docs，${res.stats.weeklyShards} 周分片，${res.stats.featureModules} 模块，bug-patterns ${res.stats.bugPatternsActive} 活跃 / ${res.stats.bugPatternsArchived} 归档，${res.stats.grandfatheredCount} 项存量棘轮）。`,
      );
    }
    process.exit(res.ok ? 0 : 1);
  }
}
