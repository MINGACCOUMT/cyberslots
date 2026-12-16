#!/usr/bin/env node
/**
 * pre-push git hook — 本地推送前最终隐私防火墙。
 *
 * 为什么在 pre-commit / commit-msg 之外还需要 pre-push：
 *   · `git commit --no-verify`、`git merge --no-verify`、`git cherry-pick`、`git rebase`
 *     均可能跳过本地提交钩子；
 *   · `pre-push` 在任何对象离开本机推往远端前，扫描本次待推送区间内**每一个提交**的：
 *       1. 作者与提交者身份（个人邮箱域 + 本地黑名单）；
 *       2. 提交信息正文（全套内置 PII + 本地黑名单 + Bearer token）；
 *       3. 触及文件路径（禁止提交本地黑名单文件 + 路径不含 PII/黑名单词）；
 *       4. 触及文本对象内容（全套内置 PII + 本地黑名单 + 录制夹具零容忍）。
 *   · 即使后续提交删除了敏感词，只要待推送的中间提交仍包含敏感信息，依然在推送前拦截，
 *     避免脏对象永久进入远端历史。
 *
 * 命令：
 *   node scripts/git-hooks/pre-push.mjs <remote> <url>  # 由 .git/hooks/pre-push 调用（stdin 读更新清单）
 *   node scripts/git-hooks/pre-push.mjs --selftest      # 临时仓 + 裸远端端到端自检
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatCommitRangeReport, scanCommitRange } from '../repo-pii-guard.mjs';
import { scanText as scanFixturePrivacy } from '../engine-fixture-privacy-guard.mjs';

const ZERO_SHA_RE = /^0+$/u;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function runGit(cwd, args, env = process.env) {
  return spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function commitExists(cwd, sha, env) {
  if (!sha || ZERO_SHA_RE.test(sha)) return false;
  const res = runGit(cwd, ['cat-file', '-e', `${sha}^{commit}`], env);
  return !res.error && res.status === 0;
}

function hasRemoteRefs(cwd, remoteName, env) {
  if (!remoteName) return false;
  const res = runGit(cwd, ['for-each-ref', '--count=1', `refs/remotes/${remoteName}`], env);
  return !res.error && res.status === 0 && Boolean(String(res.stdout ?? '').trim());
}

/** 解析 git pre-push stdin 行：`<localRef> <localSha> <remoteRef> <remoteSha>`。 */
export function parsePrePushStdin(stdinText) {
  const updates = [];
  for (const rawLine of String(stdinText ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/u);
    if (parts.length < 4) continue;
    updates.push({
      localRef: parts[0],
      localSha: parts[1],
      remoteRef: parts[2],
      remoteSha: parts[3],
    });
  }
  return updates;
}

/** 收集本次推送真正要发往远端的去重提交 SHA 清单。 */
export function collectPushCommits({ cwd = process.cwd(), remoteName = '', updates = [], env = process.env } = {}) {
  const commits = new Set();
  const useRemoteFilter = hasRemoteRefs(cwd, remoteName, env);

  for (const u of updates) {
    if (!u.localSha || ZERO_SHA_RE.test(u.localSha)) continue; // 删除远端分支/tag，无新对象推送
    let args;
    if (commitExists(cwd, u.remoteSha, env)) {
      args = ['rev-list', `${u.remoteSha}..${u.localSha}`];
    } else if (useRemoteFilter) {
      args = ['rev-list', u.localSha, '--not', `--remotes=${remoteName}`];
    } else {
      args = ['rev-list', u.localSha];
    }
    const res = runGit(cwd, args, env);
    if (res.error || res.status !== 0) {
      const detail = res.error?.message || String(res.stderr ?? '').trim() || `exit ${res.status}`;
      throw new Error(`无法枚举待推送提交（fail-closed）：${detail}`);
    }
    for (const line of String(res.stdout ?? '').split(/\r?\n/u)) {
      const sha = line.trim();
      if (sha) commits.add(sha);
    }
  }
  return [...commits];
}

export function checkPrePushUpdates({
  cwd = process.cwd(),
  remoteName = '',
  stdinText = '',
  env = process.env,
  quiet = false,
} = {}) {
  let commits;
  try {
    const updates = parsePrePushStdin(stdinText);
    commits = collectPushCommits({ cwd, remoteName, updates, env });
  } catch (err) {
    const msg = `[pre-push] 枚举待推送提交失败（fail-closed）：${err instanceof Error ? err.message : String(err)}`;
    if (!quiet) console.error(msg);
    return { ok: false, stage: 'rev-list', output: msg };
  }

  if (commits.length === 0) {
    const msg = '[pre-push] 隐私门禁：无新增待推送提交，放行。';
    if (!quiet) console.log(msg);
    return { ok: true, commits: 0, output: msg };
  }

  let res;
  try {
    res = scanCommitRange({
      root: cwd,
      commits,
      env,
      fixtureScanner: scanFixturePrivacy,
    });
  } catch (err) {
    const msg = `[pre-push] 隐私门禁执行失败（fail-closed）：${err instanceof Error ? err.message : String(err)}`;
    if (!quiet) console.error(msg);
    return { ok: false, stage: 'pii-error', output: msg };
  }

  const report = formatCommitRangeReport(res);
  if (!res.ok) {
    if (!quiet) console.error(report);
    return { ok: false, stage: 'pii', result: res, output: report };
  }
  if (!quiet) console.log(report);
  return { ok: true, commits: res.commits, result: res, output: report };
}

function selftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-pre-push-'));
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

  const g = (cwd, args, extraEnv = {}) =>
    execFileSync('git', args, { cwd, env: { ...cleanEnv, ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  const ZERO = '0'.repeat(40);
  try {
    const remoteDir = path.join(tmp, 'remote.git');
    const repoDir = path.join(tmp, 'repo');
    mkdirSync(remoteDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    g(remoteDir, ['init', '--bare', '-b', 'main']);
    g(repoDir, ['init', '-b', 'main']);
    g(repoDir, ['config', 'user.name', 'Selftest']);
    g(repoDir, ['config', 'user.email', 'selftest@example.com']);
    g(repoDir, ['config', 'commit.gpgsign', 'false']);
    g(repoDir, ['remote', 'add', 'origin', remoteDir]);

    writeFileSync(path.join(repoDir, '.gitignore'), '.dev/\n.dev/pii-denylist*\n');
    writeFileSync(path.join(repoDir, 'README.md'), 'init\n');
    g(repoDir, ['add', '-A']);
    g(repoDir, ['commit', '-m', 'chore: init']);
    const initSha = g(repoDir, ['rev-parse', 'HEAD']).trim();

    // 配置本地黑名单
    const secretWord = 'qwp' + 'PushSecret';
    mkdirSync(path.join(repoDir, '.dev'), { recursive: true });
    writeFileSync(path.join(repoDir, '.dev', 'pii-denylist.local.txt'), `${secretWord}\n`);

    // 1. 干净首次推送 → 放行
    const push1 = checkPrePushUpdates({
      cwd: repoDir,
      remoteName: 'origin',
      stdinText: `refs/heads/main ${initSha} refs/heads/main ${ZERO}\n`,
      env: cleanEnv,
      quiet: true,
    });
    assert(push1.ok, `干净首次推送应放行，实际：${push1.output}`);
    g(repoDir, ['push', '-u', 'origin', 'main']);

    // 2. 删除远端分支 → 放行
    const delPush = checkPrePushUpdates({
      cwd: repoDir,
      remoteName: 'origin',
      stdinText: `(delete) ${ZERO} refs/heads/old ${initSha}\n`,
      env: cleanEnv,
      quiet: true,
    });
    assert(delPush.ok && delPush.commits === 0, '删除远端分支应直接放行');

    // 3. 本地绕过提交写进黑名单词，即使后续提交删掉，待推送区间含该中间提交 → 必须拦截且零回显
    writeFileSync(path.join(repoDir, 'README.md'), `intermediate ${secretWord}\n`);
    g(repoDir, ['add', 'README.md']);
    g(repoDir, ['commit', '-m', 'chore: bypassed leak']);
    writeFileSync(path.join(repoDir, 'README.md'), 'cleaned in tip commit\n');
    g(repoDir, ['add', 'README.md']);
    g(repoDir, ['commit', '-m', 'chore: clean tip']);
    const tipSha = g(repoDir, ['rev-parse', 'HEAD']).trim();
    const leakPush = checkPrePushUpdates({
      cwd: repoDir,
      remoteName: 'origin',
      stdinText: `refs/heads/main ${tipSha} refs/heads/main ${initSha}\n`,
      env: cleanEnv,
      quiet: true,
    });
    assert(!leakPush.ok && leakPush.stage === 'pii', '中间提交含黑名单词即使 HEAD 已清理也必须在推送前拦截');
    assert(!leakPush.output.includes(secretWord) && !leakPush.output.includes('qwp'), 'pre-push 输出不得回显黑名单词');

    // 4. 重置后提交含敏感词的 commit message → 拦截
    g(repoDir, ['reset', '--hard', initSha]);
    writeFileSync(path.join(repoDir, 'README.md'), 'clean content\n');
    g(repoDir, ['add', 'README.md']);
    g(repoDir, ['commit', '-m', `chore: mention ${secretWord}`]);
    const msgLeakSha = g(repoDir, ['rev-parse', 'HEAD']).trim();
    const msgPush = checkPrePushUpdates({
      cwd: repoDir,
      remoteName: 'origin',
      stdinText: `refs/heads/main ${msgLeakSha} refs/heads/main ${initSha}\n`,
      env: cleanEnv,
      quiet: true,
    });
    assert(!msgPush.ok && msgPush.result?.messageFindings?.length > 0, '提交信息含黑名单词必须在 pre-push 拦截');

    // 5. 重置后作者为个人邮箱 → 拦截
    g(repoDir, ['reset', '--hard', initSha]);
    writeFileSync(path.join(repoDir, 'README.md'), 'clean content 2\n');
    g(repoDir, ['add', 'README.md']);
    g(repoDir, ['commit', '-m', 'chore: personal author'], { GIT_AUTHOR_EMAIL: `${'userreal' + '77'}@qq.com` });
    const authorLeakSha = g(repoDir, ['rev-parse', 'HEAD']).trim();
    const authorPush = checkPrePushUpdates({
      cwd: repoDir,
      remoteName: 'origin',
      stdinText: `refs/heads/main ${authorLeakSha} refs/heads/main ${initSha}\n`,
      env: cleanEnv,
      quiet: true,
    });
    assert(!authorPush.ok && authorPush.result?.identityFindings?.length > 0, '作者为个人邮箱必须在 pre-push 拦截');

    // 6. 重置后强制加入黑名单文件本身 → 拦截
    g(repoDir, ['reset', '--hard', initSha]);
    g(repoDir, ['add', '-f', '.dev/pii-denylist.local.txt']);
    g(repoDir, ['commit', '-m', 'chore: accidental denylist']);
    const dlLeakSha = g(repoDir, ['rev-parse', 'HEAD']).trim();
    const dlPush = checkPrePushUpdates({
      cwd: repoDir,
      remoteName: 'origin',
      stdinText: `refs/heads/main ${dlLeakSha} refs/heads/main ${initSha}\n`,
      env: cleanEnv,
      quiet: true,
    });
    assert(!dlPush.ok && dlPush.result?.pathFindings?.some((f) => f.rule === 'denylist-file-tracked'), '强制提交黑名单文件必须在 pre-push 拦截');

    // 7. 重置后夹具含 Bearer token → 拦截
    g(repoDir, ['reset', '--hard', initSha]);
    mkdirSync(path.join(repoDir, 'test', 'snapshots', 'kimi', 'basic'), { recursive: true });
    writeFileSync(
      path.join(repoDir, 'test', 'snapshots', 'kimi', 'basic', 'wire.jsonl'),
      `{"auth":"Bearer ${'liveToken1234567890'}"}\n`,
    );
    g(repoDir, ['add', 'test/snapshots/kimi/basic/wire.jsonl']);
    g(repoDir, ['commit', '-m', 'test: fixture with token']);
    const fxLeakSha = g(repoDir, ['rev-parse', 'HEAD']).trim();
    const fxPush = checkPrePushUpdates({
      cwd: repoDir,
      remoteName: 'origin',
      stdinText: `refs/heads/main ${fxLeakSha} refs/heads/main ${initSha}\n`,
      env: cleanEnv,
      quiet: true,
    });
    assert(!fxPush.ok && fxPush.result?.contentFindings?.some((f) => String(f.rule).startsWith('fixture:')), '夹具含 Bearer token 必须在 pre-push 拦截');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  if (fails.length) {
    for (const f of fails) console.error(`[pre-push selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[pre-push selftest] OK（首次推送放行 / 删除分支放行 / 中间脏提交零回显拦截 / 提交信息拦截 / 个人邮箱身份拦截 / 强制提交黑名单拦截 / 夹具 Bearer 拦截）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    process.exit(selftest());
  }
  const remoteName = args[0] ?? '';
  let stdinText = '';
  try {
    stdinText = readFileSync(0, 'utf8');
  } catch {
    stdinText = '';
  }
  const res = checkPrePushUpdates({ remoteName, stdinText });
  if (!res.ok) process.exit(1);
}
