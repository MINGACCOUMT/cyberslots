#!/usr/bin/env node
/**
 * precommit-guard.mjs — pre-commit 钩子正文与执行体双层守卫。
 *
 * 为什么需要它：`.git/hooks/` **不进版本库**，钩子正文的唯一真源是
 * `scripts/install-hooks.mjs` 里的 `HOOK_BODY` 模板字符串 + `scripts/git-hooks/pre-commit.mjs`。
 * 一方面，往里面塞 `typecheck` / 全量单测会让每次提交多等几十秒，开发者随后就会用
 * `git commit --no-verify` 永久绕过钩子；另一方面，本地隐私门禁一旦被悄悄摘掉，敏感信息
 * 就会重新漏进提交历史。本守卫把「只跑秒级 staged 隐私门禁 + staged lint，禁重门禁」变成机器判据。
 *
 * 判据（全部静态求值，不执行安装、不碰 .git）：
 *   1. `HOOK_BODY` 必须保留 shebang 与归属标记 MARKER，经 `exec node "scripts/git-hooks/pre-commit.mjs"`
 *      启动（含 `cs-hooks` 兜底与 fail-closed `exit 1`），无无法静态求值的插值；
 *   2. `scripts/git-hooks/pre-commit.mjs` 必须串联暂存区隐私门禁（`scanStaged` + `fixtureScanner`）
 *      与暂存源码 lint（`lint-guard.mjs` + `--staged`）；
 *   3. 两处均严禁出现重门禁关键词：`--init` / `--force` / `typecheck` / `test:full` /
 *      `npm test` / `vitest` / `check:ci`（重门禁一律留 CI）。
 *
 * 命令：
 *   node scripts/precommit-guard.mjs             # 校验 install-hooks.mjs 与 pre-commit.mjs
 *   node scripts/precommit-guard.mjs --selftest  # 9 个变异体自检（证明每条判据真会红）
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_HOOKS = join(ROOT, 'scripts', 'install-hooks.mjs');
const PRECOMMIT_SCRIPT = join(ROOT, 'scripts', 'git-hooks', 'pre-commit.mjs');

/** 钩子壳唯一允许的直接入口命令（配合 cs-hooks 兜底）。 */
const EXPECTED_EXEC = 'exec node "scripts/git-hooks/pre-commit.mjs"';
const EXPECTED_FALLBACK_REL = 'cs-hooks/scripts/git-hooks/pre-commit.mjs';

/** 禁用项：命中即红（含注释里出现也算 —— 不用「注释藏命令」给自己开口子）。 */
const BANNED_TOKENS = ['--init', '--force', 'typecheck', 'test:full', 'npm test', 'vitest', 'check:ci'];

/** 源码里的 MARKER 常量（单双引号皆可；提取不到即 fail-closed）。 */
const MARKER_RE = /const MARKER = (['"])(.*?)\1;/u;
/** 源码里的 HOOK_BODY 模板字符串（保留 ${…} 原样，交给调用方求值/校验）。 */
const HOOK_BODY_RE = /const HOOK_BODY = `([\s\S]*?)`;/u;

function resolveHookBody(source) {
  const bodyMatch = source.match(HOOK_BODY_RE);
  if (!bodyMatch) throw new Error('install-hooks.mjs 中找不到 HOOK_BODY 模板字符串（结构变化，fail-closed）');
  const markerMatch = source.match(MARKER_RE);
  if (!markerMatch) throw new Error('install-hooks.mjs 中找不到 MARKER 常量（结构变化，fail-closed）');
  const marker = markerMatch[2];
  return { body: bodyMatch[1].replaceAll('${MARKER}', marker), marker };
}

/** 纯函数：校验 shell 壳 HOOK_BODY。返回问题列表；空数组 = 通过。 */
function validateHookBody(body, marker) {
  const problems = [];
  if (!body.trim()) return ['钩子正文为空'];

  const lines = body.split('\n');
  if (!lines[0].trim().startsWith('#!')) problems.push('钩子正文首行必须是 shebang（#!…）');
  if (!body.includes(marker)) problems.push(`钩子正文缺少归属标记 MARKER（${marker}）`);
  if (!body.includes(EXPECTED_EXEC)) {
    problems.push(`钩子正文必须经「${EXPECTED_EXEC}」执行秒级 pre-commit 脚本`);
  }
  if (!body.includes(EXPECTED_FALLBACK_REL)) {
    problems.push(`钩子正文缺少旧分支 worktree 兜底路径（${EXPECTED_FALLBACK_REL}）`);
  }
  if (!/\bexit 1\b/u.test(body)) {
    problems.push('钩子正文缺少缺脚本时的 fail-closed `exit 1`');
  }
  for (const token of BANNED_TOKENS) {
    if (body.includes(token)) {
      problems.push(`钩子正文禁止包含「${token}」（重门禁一律留 CI，钩子只做秒级暂存检查）`);
    }
  }
  const leftover = body.match(/\$\{[^}]+\}/u);
  if (leftover) problems.push(`钩子正文含无法静态求值的插值：${leftover[0]}`);
  return problems;
}

/** 纯函数：校验 scripts/git-hooks/pre-commit.mjs 执行体。 */
function validatePreCommitScript(scriptSource) {
  const problems = [];
  if (!scriptSource.trim()) return ['pre-commit.mjs 正文为空'];
  if (!/\bscanStaged\s*\(/u.test(scriptSource)) {
    problems.push('pre-commit.mjs 必须调用 scanStaged() 执行暂存区隐私与本地黑名单检查');
  }
  if (!/\bfixtureScanner\b/u.test(scriptSource)) {
    problems.push('pre-commit.mjs 必须向 scanStaged 传入 fixtureScanner 守住录制夹具零容忍');
  }
  if (!scriptSource.includes("'lint-guard.mjs'") && !scriptSource.includes('"lint-guard.mjs"')) {
    problems.push('pre-commit.mjs 必须保留 scripts/lint-guard.mjs 暂存源码检查');
  }
  if (!scriptSource.includes("'--staged'") && !scriptSource.includes('"--staged"')) {
    problems.push('pre-commit.mjs 调用 lint-guard.mjs 必须携带 --staged（禁止扫全仓）');
  }
  for (const token of BANNED_TOKENS) {
    if (scriptSource.includes(token)) {
      problems.push(`pre-commit.mjs 禁止包含「${token}」（重门禁一律留 CI）`);
    }
  }
  return problems;
}

/** --selftest：9 个变异体证明 HOOK_BODY 与 pre-commit.mjs 的每一条判据真会红（契约 203）。 */
function cmdSelftest() {
  const problems = [];
  let body;
  let marker;
  let scriptSource;
  try {
    ({ body, marker } = resolveHookBody(readFileSync(INSTALL_HOOKS, 'utf8')));
    scriptSource = readFileSync(PRECOMMIT_SCRIPT, 'utf8');
  } catch (err) {
    console.error(`[precommit] selftest 失败：${err.message}`);
    process.exit(1);
  }

  const baseHook = validateHookBody(body, marker);
  if (baseHook.length) problems.push(`真实 HOOK_BODY 未通过（守卫恒红）：${baseHook.join('；')}`);
  const baseScript = validatePreCommitScript(scriptSource);
  if (baseScript.length) problems.push(`真实 pre-commit.mjs 未通过（守卫恒红）：${baseScript.join('；')}`);

  const hookMutants = [
    {
      label: 'HOOK_BODY 塞 typecheck',
      body: body.replace(EXPECTED_EXEC, `${EXPECTED_EXEC}\nnpm run typecheck`),
      needle: 'typecheck',
    },
    {
      label: 'HOOK_BODY 塞 scope-guard --init',
      body: body.replace(EXPECTED_EXEC, `${EXPECTED_EXEC}\nnode scripts/scope-guard.mjs --init`),
      needle: '--init',
    },
    { label: 'HOOK_BODY 去掉 exec', body: body.replaceAll('exec node ', 'node '), needle: EXPECTED_EXEC },
    {
      label: 'HOOK_BODY 去掉 MARKER',
      body: body.split('\n').filter((l) => !l.includes(marker)).join('\n'),
      needle: 'MARKER',
    },
    {
      label: 'HOOK_BODY 去掉 cs-hooks 兜底',
      body: body.replace(EXPECTED_FALLBACK_REL, 'other/path.mjs'),
      needle: EXPECTED_FALLBACK_REL,
    },
  ];

  for (const mutant of hookMutants) {
    if (mutant.body === body) {
      problems.push(`变异体「${mutant.label}」未改变正文（反例构造失败）`);
      continue;
    }
    const got = validateHookBody(mutant.body, marker);
    if (!got.length) {
      problems.push(`变异体「${mutant.label}」未被检出`);
    } else if (!got.some((p) => p.includes(mutant.needle))) {
      problems.push(`变异体「${mutant.label}」虽报红，但未命中判据「${mutant.needle}」：${got.join('；')}`);
    }
  }

  const scriptMutants = [
    {
      label: 'pre-commit.mjs 摘掉 scanStaged',
      src: scriptSource.replaceAll('scanStaged(', 'noopScan('),
      needle: 'scanStaged',
    },
    {
      label: 'pre-commit.mjs 摘掉 fixtureScanner',
      src: scriptSource.replaceAll('fixtureScanner', 'unusedOpt'),
      needle: 'fixtureScanner',
    },
    {
      label: 'pre-commit.mjs 去掉 --staged',
      src: scriptSource.replaceAll("'--staged'", "'--all'"),
      needle: '--staged',
    },
    {
      label: 'pre-commit.mjs 塞进 vitest',
      src: `${scriptSource}\n// vitest run\n`,
      needle: 'vitest',
    },
  ];

  for (const mutant of scriptMutants) {
    if (mutant.src === scriptSource) {
      problems.push(`变异体「${mutant.label}」未改变源码（反例构造失败）`);
      continue;
    }
    const got = validatePreCommitScript(mutant.src);
    if (!got.length) {
      problems.push(`变异体「${mutant.label}」未被检出`);
    } else if (!got.some((p) => p.includes(mutant.needle))) {
      problems.push(`变异体「${mutant.label}」虽报红，但未命中判据「${mutant.needle}」：${got.join('；')}`);
    }
  }

  if (problems.length) {
    console.error(`[precommit] selftest 失败（${problems.length} 项）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log(
    `[precommit] selftest 通过：真实 HOOK_BODY 与 pre-commit.mjs 零问题 + ${hookMutants.length + scriptMutants.length} 个变异体全部报红。`,
  );
}

const argv = process.argv.slice(2);
try {
  if (argv.includes('--selftest')) {
    cmdSelftest();
  } else {
    const { body, marker } = resolveHookBody(readFileSync(INSTALL_HOOKS, 'utf8'));
    const scriptSource = readFileSync(PRECOMMIT_SCRIPT, 'utf8');
    const problems = [...validateHookBody(body, marker), ...validatePreCommitScript(scriptSource)];
    if (problems.length) {
      console.error('[precommit] 钩子正文守卫失败：');
      for (const p of problems) console.error('  ✗ ' + p);
      process.exit(1);
    }
    console.log(`[precommit] 钩子正文通过：入口 = ${EXPECTED_EXEC}（含 cs-hooks 兜底），串联 staged 隐私门禁 + staged lint，无重门禁。`);
  }
} catch (err) {
  console.error(`[precommit] ${err.message}`);
  process.exit(1);
}
