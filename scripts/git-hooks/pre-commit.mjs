#!/usr/bin/env node
/**
 * pre-commit git hook — 秒级本地提交前双门禁：
 *   1. 暂存区隐私/个人信息与本地黑名单强检（repo-pii-guard --staged 语义：读 index `:0` blob、
 *      路径、禁止提交黑名单文件、录制夹具零容忍、git 作者/提交者身份，绝不放过任何纯文本/文档提交）；
 *   2. 暂存源码 oxlint 最小规则集（scripts/lint-guard.mjs --staged）。
 *
 * 重门禁一律留 CI，本钩子只做秒级暂存面检查（由 scripts/precommit-guard.mjs 硬守卫）。
 *
 * 命令：
 *   node scripts/git-hooks/pre-commit.mjs            # 执行预提交门禁（由 .git/hooks/pre-commit 调用）
 *   node scripts/git-hooks/pre-commit.mjs --selftest # 临时 git 仓端到端自检
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatStagedReport, scanStaged } from '../repo-pii-guard.mjs';
import { scanText as scanFixturePrivacy } from '../engine-fixture-privacy-guard.mjs';

export function runPreCommit({ cwd = process.cwd(), env = process.env, quiet = false } = {}) {
  // 1) 暂存区隐私与本地黑名单强检（优先执行，覆盖所有文件类型，不受 lint 后缀过滤影响）
  let piiRes;
  try {
    piiRes = scanStaged({
      root: cwd,
      env,
      fixtureScanner: scanFixturePrivacy,
    });
  } catch (err) {
    const msg = `[pre-commit] 隐私门禁执行失败（fail-closed）：${err instanceof Error ? err.message : String(err)}`;
    if (!quiet) console.error(msg);
    return { ok: false, stage: 'pii-error', output: msg };
  }

  const piiReport = formatStagedReport(piiRes);
  if (!piiRes.ok) {
    if (!quiet) console.error(piiReport);
    return { ok: false, stage: 'pii', result: piiRes, output: piiReport };
  }
  if (!quiet) console.log(piiReport);

  // 2) 暂存源码秒级 lint（scripts/lint-guard.mjs --staged）
  const lintScript = path.join(cwd, 'scripts', 'lint-guard.mjs');
  if (!existsSync(lintScript)) {
    const msg = '[pre-commit] 找不到 scripts/lint-guard.mjs（fail-closed 拒绝）';
    if (!quiet) console.error(msg);
    return { ok: false, stage: 'lint-missing', output: msg };
  }
  const lint = spawnSync(process.execPath, [lintScript, '--staged'], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    windowsHide: true,
  });
  if (lint.error) {
    const msg = `[pre-commit] lint-guard 启动失败：${lint.error.message}`;
    if (!quiet) console.error(msg);
    return { ok: false, stage: 'lint-error', output: msg };
  }
  if (lint.status !== 0) {
    const out = `${lint.stdout ?? ''}\n${lint.stderr ?? ''}`.trim();
    return { ok: false, stage: 'lint', code: lint.status ?? 1, output: out };
  }

  return { ok: true, stage: 'ok', result: piiRes, output: piiReport };
}

function selftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-pre-commit-'));
  const fails = [];
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  const cleanEnv = { ...process.env };
  delete cleanEnv.CS_PII_DENYLIST;
  delete cleanEnv.CS_PII_REQUIRE_DENYLIST;
  delete cleanEnv.GIT_AUTHOR_NAME;
  delete cleanEnv.GIT_AUTHOR_EMAIL;
  delete cleanEnv.GIT_COMMITTER_NAME;
  delete cleanEnv.GIT_COMMITTER_EMAIL;
  const emptyCfg = path.join(tmp, 'empty.gitconfig');
  writeFileSync(emptyCfg, '');
  cleanEnv.GIT_CONFIG_GLOBAL = emptyCfg;
  cleanEnv.GIT_CONFIG_NOSYSTEM = '1';

  const g = (cwd, args) =>
    execFileSync('git', args, { cwd, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  try {
    const repo = path.join(tmp, 'repo');
    mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    mkdirSync(path.join(repo, '.dev'), { recursive: true });
    g(repo, ['init', '-b', 'main']);
    g(repo, ['config', 'user.name', 'Selftest']);
    g(repo, ['config', 'user.email', 'selftest@example.com']);
    g(repo, ['config', 'commit.gpgsign', 'false']);

    writeFileSync(path.join(repo, '.gitignore'), '.dev/\n.dev/pii-denylist*\n');
    writeFileSync(path.join(repo, 'scripts', 'lint-guard.mjs'), 'process.exit(0);\n');
    writeFileSync(path.join(repo, 'README.md'), 'clean init\n');
    g(repo, ['add', '.gitignore', 'scripts/lint-guard.mjs', 'README.md']);

    // 1. 干净暂存 → 通过
    const ok1 = runPreCommit({ cwd: repo, env: cleanEnv, quiet: true });
    assert(ok1.ok, `干净暂存应通过，实际：${ok1.output}`);
    g(repo, ['commit', '-m', 'chore: init']);

    // 配置本地黑名单
    const secretWord = 'kxv' + 'PrivateWord';
    const denylistFile = path.join(repo, '.dev', 'pii-denylist.local.txt');
    writeFileSync(denylistFile, `# local denylist\n${secretWord}\n`);

    // 2. 暂存含本地黑名单词（且随后改干净工作区）→ 仍拦且零回显
    writeFileSync(path.join(repo, 'README.md'), `doc with ${secretWord}\n`);
    g(repo, ['add', 'README.md']);
    writeFileSync(path.join(repo, 'README.md'), 'cleaned in worktree only\n');
    const badDl = runPreCommit({ cwd: repo, env: cleanEnv, quiet: true });
    assert(!badDl.ok && badDl.stage === 'pii', '暂存含本地黑名单词必须被 pre-commit 拦截');
    assert(!badDl.output.includes(secretWord) && !badDl.output.includes('kxv'), 'pre-commit 输出不得回显黑名单词');
    g(repo, ['reset', 'HEAD', '--', 'README.md']);

    // 3. 强行 git add -f 黑名单文件本身 → 必须拦截
    g(repo, ['add', '-f', '.dev/pii-denylist.local.txt']);
    const badForce = runPreCommit({ cwd: repo, env: cleanEnv, quiet: true });
    assert(!badForce.ok && badForce.stage === 'pii', 'git add -f 黑名单文件必须被 pre-commit 拦截');
    g(repo, ['reset', 'HEAD', '--', '.dev/pii-denylist.local.txt']);

    // 4. 录制夹具含 Bearer token → 必须由夹具零容忍规则拦截
    mkdirSync(path.join(repo, 'test', 'snapshots', 'kimi', 'basic'), { recursive: true });
    writeFileSync(
      path.join(repo, 'test', 'snapshots', 'kimi', 'basic', 'wire.jsonl'),
      `{"authorization":"Bearer ${'secretTok1234567890'}"}\n`,
    );
    g(repo, ['add', 'test/snapshots/kimi/basic/wire.jsonl']);
    const badFixture = runPreCommit({ cwd: repo, env: cleanEnv, quiet: true });
    assert(!badFixture.ok && badFixture.stage === 'pii', '暂存夹具含 Bearer token 必须拦截');
    g(repo, ['reset', 'HEAD', '--', 'test/snapshots/kimi/basic/wire.jsonl']);

    // 5. 内置规则 home-path 命中 → 拦截
    writeFileSync(path.join(repo, 'README.md'), `path=/home/${'acme' + '-user'}/work\n`);
    g(repo, ['add', 'README.md']);
    const badHome = runPreCommit({ cwd: repo, env: cleanEnv, quiet: true });
    assert(!badHome.ok && badHome.stage === 'pii', '暂存含真实家目录路径必须拦截');
    g(repo, ['reset', 'HEAD', '--', 'README.md']);

    // 6. 个人邮箱作为 git 作者 → 拦截
    writeFileSync(path.join(repo, 'README.md'), 'clean again\n');
    g(repo, ['add', 'README.md']);
    const badAuthor = runPreCommit({
      cwd: repo,
      env: { ...cleanEnv, GIT_AUTHOR_EMAIL: `${'realperson' + '88'}@gmail.com` },
      quiet: true,
    });
    assert(!badAuthor.ok && badAuthor.stage === 'pii', '作者为个人邮箱必须被 pre-commit 拦截');

    // 7. 黑名单语法损坏 → fail-closed 拦截
    writeFileSync(denylistFile, 're:[broken\n');
    const badSyntax = runPreCommit({ cwd: repo, env: cleanEnv, quiet: true });
    assert(!badSyntax.ok && badSyntax.stage === 'pii-error', '黑名单语法非法必须 fail-closed 拦截');
    writeFileSync(denylistFile, `# ok\n${secretWord}\n`);

    // 8. 隐私通过但 staged lint 失败 → 仍由 lint 拦截
    writeFileSync(path.join(repo, 'scripts', 'lint-guard.mjs'), 'console.error("lint fail"); process.exit(1);\n');
    const badLint = runPreCommit({ cwd: repo, env: cleanEnv, quiet: true });
    assert(!badLint.ok && badLint.stage === 'lint', '隐私通过后 lint-guard 失败必须拦截');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  if (fails.length) {
    for (const f of fails) console.error(`[pre-commit selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[pre-commit selftest] OK（干净放行 / 本地黑名单零回显 / force-add 黑名单拦截 / 夹具 Bearer / home-path / 个人邮箱身份 / 坏黑名单 fail-closed / staged lint 串联）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    process.exit(selftest());
  }
  const res = runPreCommit();
  if (!res.ok) process.exit(res.code ?? 1);
}
