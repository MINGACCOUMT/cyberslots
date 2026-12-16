#!/usr/bin/env node
/**
 * install-hooks.mjs — 安装本地 git 钩子（pre-commit / commit-msg / pre-push）。
 *
 * 为什么需要安装器：`.git/hooks/` **不进版本库**，克隆下来是空的。若只把钩子脚本
 * 提交进 `scripts/`，新克隆的机器上它永远不会执行 —— 门禁就成了摆设。故这里把
 * 钩子内容写成可提交的脚本（本文件），由它负责落到 `.git/hooks/`，并把辅助脚
 * 本镜像一份到 `<git-common-dir>/cs-hooks/`（让尚未合入 `scripts/git-hooks/` 的
 * 旧分支 worktree 也能跑通且不因缺文件阻断）。
 *
 * 钩子职责：
 *   - `pre-commit`（秒级）：1) 暂存区隐私/个人信息与本地黑名单强检（repo-pii-guard --staged 语义）；
 *     2) 暂存源码 oxlint 最小规则集（lint-guard --staged）。由 precommit-guard.mjs 硬守卫；
 *   - `commit-msg`：提交信息与作者/提交者隐私红线强检（禁旁路）+ fix 提交的 `Defect-Class` /
 *     `Found-By`、快照期望修改的 `Behavior-Change`、基线防膨胀 `Baseline-Regression`；
 *   - `pre-push`：本地推送前最终隐私防火墙，扫描待推送区间内每个提交的身份、信息、路径与对象
 *     （即使曾用 `git commit --no-verify` 绕过本地提交钩子，推送前仍会被拦截）。
 *
 * 已下线：`reference-transaction`（main 合入回执闸）。安装器会在 install/remove 时顺手清理
 * 旧版残留安装（只动带归属标记的）。
 *
 * 命令：
 *   node scripts/install-hooks.mjs           # 安装（已存在则覆盖，先备份）
 *   node scripts/install-hooks.mjs --remove  # 卸载（仅当是本工具安装的钩子）
 *   node scripts/install-hooks.mjs --status  # 查看当前状态
 *   node scripts/install-hooks.mjs --selftest # 临时仓自检（含旧分支 worktree 兜底与三层隐私拦截验证）
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOOK_NAME = 'pre-commit';

/** 钩子内容里的标记：卸载/覆盖时据此判断「这个钩子是不是我们装的」。 */
const MARKER = '# installed-by: scripts/install-hooks.mjs';

const HOOK_BODY = `#!/bin/sh
${MARKER}
# 本地秒级预提交门禁：暂存区隐私/本地黑名单强检 + 暂存源码 oxlint。重门禁一律留 CI。
if [ -f "scripts/git-hooks/pre-commit.mjs" ]; then
  exec node "scripts/git-hooks/pre-commit.mjs"
fi
COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)"
case "$COMMON_DIR" in
  /*|[A-Za-z]:/*|[A-Za-z]:\\\\*) ;;
  "") ;;
  *) COMMON_DIR="$PWD/$COMMON_DIR" ;;
esac
FALLBACK="$COMMON_DIR/cs-hooks/scripts/git-hooks/pre-commit.mjs"
if [ -n "$COMMON_DIR" ] && [ -f "$FALLBACK" ]; then
  exec node "$FALLBACK"
fi
echo "[git-hook] 找不到 scripts/git-hooks/pre-commit.mjs 且无 cs-hooks 兜底，fail-closed 拒绝" >&2
exit 1
`;

function buildHookWrapper({ comment, relScript, passArgs }) {
  const argSuffix = passArgs ? ` ${passArgs}` : '';
  return `#!/bin/sh
${MARKER}
${comment}
if [ -f "${relScript}" ]; then
  exec node "${relScript}"${argSuffix}
fi
COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)"
case "$COMMON_DIR" in
  /*|[A-Za-z]:/*|[A-Za-z]:\\\\*) ;;
  "") ;;
  *) COMMON_DIR="$PWD/$COMMON_DIR" ;;
esac
FALLBACK="$COMMON_DIR/cs-hooks/${relScript}"
if [ -n "$COMMON_DIR" ] && [ -f "$FALLBACK" ]; then
  exec node "$FALLBACK"${argSuffix}
fi
echo "[git-hook] 找不到 ${relScript} 且无 cs-hooks 兜底，fail-closed 拒绝" >&2
exit 1
`;
}

const COMMIT_MSG_BODY = buildHookWrapper({
  comment: '# P0 提交规范与隐私红线：提交信息/作者隐私禁旁路 + Defect-Class / Found-By / Behavior-Change / Baseline-Regression。',
  relScript: 'scripts/git-hooks/commit-msg.mjs',
  passArgs: '"$1"',
});

const PRE_PUSH_BODY = buildHookWrapper({
  comment: '# 本地推送前最终隐私防火墙：扫描待推送区间内全部提交的身份、信息、路径与对象（含本地黑名单）。',
  relScript: 'scripts/git-hooks/pre-push.mjs',
  passArgs: '"$1" "$2"',
});

const EXTRA_HOOKS = [
  { name: 'commit-msg', body: COMMIT_MSG_BODY },
  { name: 'pre-push', body: PRE_PUSH_BODY },
];

/** 旧版会安装、现已下线的钩子：只清理带归属标记的残留（其它来源一律不动）。 */
const LEGACY_HOOKS = [
  { name: 'reference-transaction', reason: 'main 合入回执闸已下线，本地 main 提交不再被回执拦截' },
];

const SYNC_FILES = [
  'scripts/git-hooks/pre-commit.mjs',
  'scripts/git-hooks/commit-msg.mjs',
  'scripts/git-hooks/pre-push.mjs',
  'scripts/repo-pii-guard.mjs',
  'scripts/engine-fixture-privacy-guard.mjs',
  'scripts/lib/piiDenylist.mjs',
  'scripts/lib/gitTrailers.mjs',
  'scripts/lib/gitBypass.mjs',
  'scripts/lib/baselineDiff.mjs',
];

/** 旧版同步过的镜像脚本（对应钩子已下线）：同步时顺手清掉，别留一个没人执行的死副本。 */
const LEGACY_SYNC_FILES = ['scripts/git-hooks/reference-transaction.mjs'];

/** 解析 git 钩子目录（兼容 worktree / 自定义 core.hooksPath）。 */
function resolveHooksDir(root = ROOT) {
  let dir;
  try {
    dir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  } catch (err) {
    throw new Error(`无法定位 git 钩子目录（不是 git 仓库？）：${err.message}`);
  }
  return path.isAbsolute(dir) ? dir : path.join(root, dir);
}

function resolveCommonDir(root = ROOT) {
  const dir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  return path.isAbsolute(dir) ? dir : path.resolve(root, dir);
}

function hookPath(name = HOOK_NAME, root = ROOT) {
  return path.join(resolveHooksDir(root), name);
}

/** 是否已装（且是我们的钩子）。 */
function isInstalled(name = HOOK_NAME, root = ROOT) {
  const p = hookPath(name, root);
  if (!fs.existsSync(p)) return false;
  return fs.readFileSync(p, 'utf8').includes(MARKER);
}

function syncFallbackScripts(sourceRoot, commonDir) {
  const targetBase = path.join(commonDir, 'cs-hooks');
  for (const rel of SYNC_FILES) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`缺少钩子运行脚本：${rel}`);
    }
    const dst = path.join(targetBase, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  for (const rel of LEGACY_SYNC_FILES) {
    const stale = path.join(targetBase, rel);
    if (fs.existsSync(stale)) fs.rmSync(stale);
  }
  return targetBase;
}

export function cmdStatus({ root = ROOT, quiet = false } = {}) {
  const hooksDir = resolveHooksDir(root);
  const items = [];
  if (!quiet) console.log(`[hooks] 钩子目录：${path.relative(root, hooksDir)}`);
  for (const name of [HOOK_NAME, ...EXTRA_HOOKS.map((h) => h.name)]) {
    const p = hookPath(name, root);
    const exists = fs.existsSync(p);
    const ours = exists && isInstalled(name, root);
    items.push({ name, path: p, exists, ours });
    if (!quiet) {
      console.log(`[hooks] ${name}：${exists ? '已存在' : '不存在'}${exists ? `（${ours ? '本工具安装' : '其它来源'}）` : ''}`);
    }
  }
  for (const legacy of LEGACY_HOOKS) {
    const p = hookPath(legacy.name, root);
    if (!fs.existsSync(p)) continue;
    const ours = isInstalled(legacy.name, root);
    if (!quiet) {
      console.log(`[hooks] ${legacy.name}：已存在（${ours ? '本工具旧版安装，下次 install/remove 会清理' : '其它来源，保持原样'}；${legacy.reason}）；`);
    }
  }
  return { hooksDir, items };
}

/** 清理旧版已下线钩子的残留安装（只动带归属标记的，其它来源一律不动）。 */
function removeLegacyHooks(root, quiet) {
  for (const legacy of LEGACY_HOOKS) {
    const p = hookPath(legacy.name, root);
    if (!fs.existsSync(p)) continue;
    if (!isInstalled(legacy.name, root)) {
      if (!quiet) console.log(`[hooks] ${legacy.name} 不是本工具安装的，保持原样（${legacy.reason}）。`);
      continue;
    }
    fs.rmSync(p);
    if (!quiet) console.log(`[hooks] 已清理旧版 ${legacy.name} 钩子（${legacy.reason}）。`);
  }
}

function installOne(root, dir, name, body, quiet) {
  const p = path.join(dir, name);
  if (fs.existsSync(p)) {
    const cur = fs.readFileSync(p, 'utf8');
    if (cur === body) {
      if (!quiet) console.log(`[hooks] ${name} 已是最新，无需改动。`);
      return;
    }
    const backup = `${p}.backup-${Date.now()}`;
    fs.copyFileSync(p, backup);
    if (!quiet) console.log(`[hooks] 已备份原有 ${name} → ${path.relative(root, backup)}`);
  }
  fs.writeFileSync(p, body, { encoding: 'utf8', mode: 0o755 });
  try {
    fs.chmodSync(p, 0o755);
  } catch {
    /* Windows 无需执行位，忽略 */
  }
  if (!quiet) console.log(`[hooks] 已安装 ${name} → ${path.relative(root, p)}`);
}

export function cmdInstall({ root = ROOT, scriptSourceRoot = root, quiet = false } = {}) {
  const dir = resolveHooksDir(root);
  const commonDir = resolveCommonDir(root);
  fs.mkdirSync(dir, { recursive: true });
  syncFallbackScripts(scriptSourceRoot, commonDir);
  installOne(root, dir, HOOK_NAME, HOOK_BODY, quiet);
  for (const h of EXTRA_HOOKS) {
    installOne(root, dir, h.name, h.body, quiet);
  }
  removeLegacyHooks(root, quiet);
  if (!quiet) {
    console.log('[hooks] 已启用 pre-commit（暂存区隐私/本地黑名单 + staged lint）、commit-msg（隐私禁旁路 + trailers）、pre-push（推送前最终隐私防火墙）；main 合入回执闸已下线。');
  }
}

export function cmdRemove({ root = ROOT, quiet = false } = {}) {
  for (const name of [HOOK_NAME, ...EXTRA_HOOKS.map((h) => h.name), ...LEGACY_HOOKS.map((h) => h.name)]) {
    const p = hookPath(name, root);
    if (!fs.existsSync(p)) {
      if (!quiet) console.log(`[hooks] ${name} 未安装，无需卸载。`);
      continue;
    }
    const legacy = LEGACY_HOOKS.some((h) => h.name === name);
    if (!isInstalled(name, root)) {
      if (legacy) {
        if (!quiet) console.log(`[hooks] ${name} 不是本工具安装的，保持原样。`);
        continue;
      }
      throw new Error(`拒绝卸载 ${name}：该钩子不是本工具安装的（缺少归属标记）。`);
    }
    fs.rmSync(p);
    if (!quiet) console.log(`[hooks] 已卸载 ${name}。`);
  }
  const fallbackDir = path.join(resolveCommonDir(root), 'cs-hooks');
  if (fs.existsSync(fallbackDir)) {
    fs.rmSync(fallbackDir, { recursive: true, force: true });
  }
}

function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-install-hooks-'));
  const fails = [];
  const assert = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  const cleanEnv = { ...process.env };
  delete cleanEnv.CS_PII_DENYLIST;
  delete cleanEnv.CS_PII_REQUIRE_DENYLIST;
  delete cleanEnv.CS_COMMIT_BYPASS_REASON;
  delete cleanEnv.GIT_AUTHOR_NAME;
  delete cleanEnv.GIT_AUTHOR_EMAIL;
  delete cleanEnv.GIT_COMMITTER_NAME;
  delete cleanEnv.GIT_COMMITTER_EMAIL;
  const emptyCfg = path.join(tmp, 'empty.gitconfig');
  fs.writeFileSync(emptyCfg, '');
  cleanEnv.GIT_CONFIG_GLOBAL = emptyCfg;
  cleanEnv.GIT_CONFIG_NOSYSTEM = '1';

  const git = (cwd, args, extraEnv = {}) =>
    execFileSync('git', args, { cwd, env: { ...cleanEnv, ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const gitTry = (cwd, args, extraEnv = {}) => {
    try {
      const out = git(cwd, args, extraEnv);
      return { ok: true, out };
    } catch (err) {
      return { ok: false, out: `${err.stdout ?? ''}\n${err.stderr ?? ''}` };
    }
  };

  try {
    const remoteDir = path.join(tmp, 'remote.git');
    const mainDir = path.join(tmp, 'main-repo');
    const oldWtDir = path.join(tmp, 'old-wt');
    fs.mkdirSync(remoteDir, { recursive: true });
    fs.mkdirSync(path.join(mainDir, 'scripts'), { recursive: true });
    git(remoteDir, ['init', '--bare', '-b', 'main']);
    git(mainDir, ['init', '-b', 'main']);
    git(mainDir, ['config', 'user.email', 'selftest@example.com']);
    git(mainDir, ['config', 'user.name', 'Selftest']);
    git(mainDir, ['config', 'commit.gpgsign', 'false']);
    git(mainDir, ['remote', 'add', 'origin', remoteDir]);
    // 旧基线提交：没有 scripts/git-hooks/，只有秒级 pre-commit 的 lint 目标
    fs.writeFileSync(path.join(mainDir, '.gitignore'), '.dev/\n.dev/pii-denylist*\n');
    fs.writeFileSync(path.join(mainDir, 'scripts', 'lint-guard.mjs'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(mainDir, 'README.md'), 'init\n');
    git(mainDir, ['add', '-A']);
    git(mainDir, ['commit', '-m', 'chore: init']);
    git(mainDir, ['push', '-u', 'origin', 'main']);

    // 在主仓放一份 gitignored 本地黑名单，验证主仓与旧分支 worktree 共享生效
    const secretWord = 'mnp' + 'HookSecret';
    fs.mkdirSync(path.join(mainDir, '.dev'), { recursive: true });
    fs.writeFileSync(path.join(mainDir, '.dev', 'pii-denylist.local.txt'), `# selftest\n${secretWord}\n`);

    // 从未含 git-hooks 的基线分出旧工作树
    git(mainDir, ['worktree', 'add', oldWtDir, '-b', 'feat/old-branch']);

    // 旧版本会装 reference-transaction（main 合入回执闸），现已下线 ——
    // 安装器必须顺手清掉带归属标记的旧安装，否则改代码也拦不住旧机器上的闸。
    const legacyHookPath = path.join(mainDir, '.git', 'hooks', 'reference-transaction');
    fs.mkdirSync(path.dirname(legacyHookPath), { recursive: true });
    fs.writeFileSync(legacyHookPath, `#!/bin/sh\n${MARKER}\nexit 1\n`);

    // 在 mainDir 安装钩子，但脚本源码取自真实 ROOT
    cmdInstall({ root: mainDir, scriptSourceRoot: ROOT, quiet: true });
    const status = cmdStatus({ root: mainDir, quiet: true });
    assert(status.items.length === 3 && status.items.every((i) => i.exists && i.ours), '三个受管钩子（pre-commit / commit-msg / pre-push）必须全部安装且归属正确');
    assert(!fs.existsSync(legacyHookPath), '旧版 reference-transaction 安装必须被 install 清理');

    // 1. 旧分支 worktree 暂存含主仓黑名单词的文件 → 必须被 pre-commit 兜底拦截且零回显
    fs.writeFileSync(path.join(oldWtDir, 'README.md'), `leak ${secretWord}\n`);
    git(oldWtDir, ['add', 'README.md']);
    const blockedPreCommit = gitTry(oldWtDir, ['commit', '-m', 'chore: leak in file']);
    assert(!blockedPreCommit.ok, '旧分支 worktree 中含本地黑名单词的文件必须被 pre-commit 拒绝');
    assert(!blockedPreCommit.out.includes(secretWord) && !blockedPreCommit.out.includes('mnp'), 'pre-commit 拒绝输出不得回显黑名单词');

    // 2. 文件改干净，但提交信息含黑名单词（即便带 CS_COMMIT_BYPASS_REASON）→ 必须被 commit-msg 拒绝
    fs.writeFileSync(path.join(oldWtDir, 'README.md'), 'v2\n');
    git(oldWtDir, ['add', 'README.md']);
    const blockedMsgPii = gitTry(oldWtDir, ['commit', '-m', `chore: msg ${secretWord}`], { CS_COMMIT_BYPASS_REASON: 'try bypass' });
    assert(!blockedMsgPii.ok, '提交信息含黑名单词即使带旁路环境变量也必须被 commit-msg 拒绝');

    // 3. 在不含 scripts/git-hooks/ 的旧分支 worktree 提交裸 fix → 必须被 commit-msg 兜底拦截
    const badCommit = gitTry(oldWtDir, ['commit', '-m', 'fix(engine): missing trailers']);
    assert(!badCommit.ok, '旧分支 worktree 中缺少 trailer 的 fix 提交必须被 commit-msg 拒绝');

    // 4. 补齐 trailers → 必须通过
    const goodCommit = gitTry(oldWtDir, [
      'commit',
      '-m',
      'fix(engine): with trailers\n\nDefect-Class: stateful-turn\nFound-By: replay',
    ]);
    assert(goodCommit.ok, `旧分支 worktree 合法提交应通过，实际：${goodCommit.out}`);

    // 5. 合法分支 push 到裸远端 → pre-push 放行
    const goodPush = gitTry(oldWtDir, ['push', 'origin', 'feat/old-branch']);
    assert(goodPush.ok, `干净提交 push 应通过 pre-push，实际：${goodPush.out}`);

    // 6. 模拟有人用 --no-verify 绕过 pre-commit 提交敏感词 → push 必须被 pre-push 拦住
    fs.writeFileSync(path.join(oldWtDir, 'README.md'), `bypassed ${secretWord}\n`);
    git(oldWtDir, ['add', 'README.md']);
    git(oldWtDir, ['commit', '--no-verify', '-m', 'chore: bypassed local hooks']);
    const blockedPush = gitTry(oldWtDir, ['push', 'origin', 'feat/old-branch']);
    assert(!blockedPush.ok, '用 --no-verify 绕过提交的敏感词必须在 git push 时被 pre-push 拒绝');
    assert(!blockedPush.out.includes(secretWord) && !blockedPush.out.includes('mnp'), 'pre-push 拒绝输出不得回显黑名单词');

    // 7. 回执闸已下线：无回执直接前进 refs/heads/main 必须放行
    const mainHead = git(mainDir, ['rev-parse', 'main']).trim();
    const wtCleanHead = git(oldWtDir, ['rev-parse', 'HEAD~1']).trim();
    const advance = gitTry(mainDir, ['update-ref', 'refs/heads/main', wtCleanHead, mainHead]);
    assert(advance.ok, `无回执推进 refs/heads/main 应放行（回执闸已下线），实际：${advance.out}`);

    // 8. 卸载干净
    cmdRemove({ root: mainDir, quiet: true });
    const statusAfter = cmdStatus({ root: mainDir, quiet: true });
    assert(statusAfter.items.every((i) => !i.exists), 'cmdRemove 必须卸载所有已安装钩子');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[install-hooks selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[install-hooks selftest] OK（三钩子安装 / 旧版 ref-tx 清理 / 旧分支 worktree 兜底与黑名单共享 / pre-commit·commit-msg·pre-push 三层实测拦截 / main 推进放行 / 卸载）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  try {
    if (argv.includes('--selftest')) process.exit(selftest());
    else if (argv.includes('--remove')) cmdRemove();
    else if (argv.includes('--status')) cmdStatus();
    else cmdInstall();
  } catch (err) {
    console.error(`[hooks] ${err.message}`);
    process.exit(1);
  }
}
