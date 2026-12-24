import { dshHome } from '../engine/dsh/resolveDsh';
/**
 * slashService — 斜线命令候选扫描：引擎全局目录 + 会话项目目录。
 *
 * 扫描约定（全部只读、目录不存在即跳过）：
 * - Skills（目录内含 SKILL.md，frontmatter 取 name/description；kimi 根顶层
 *   平铺 *.md 也算技能 — kimi scanner.ts 特性）：
 *     全局  ~/.codex/skills（含 .system 内置缓存）、~/.kimi-code/skills、
 *           ~/.config/opencode/{skill,skills}、~/.opencode/{skill,skills}、
 *           ~/.claude/skills、~/.agents/skills
 *     项目  <各级项目目录>/.codex/skills、.kimi-code/skills、
 *           .opencode/{skill,skills}、.claude/skills、.agents/skills
 * - Commands（递归匹配 *.md；子目录名拼入触发名 — claude 冒号命名空间
 *   `ns:cmd`（2.1.220 实测），opencode 路径形式 `sub/cmd`（源码
 *   configEntryNameFromPath）；取 frontmatter description 或首个有效行）：
 *     全局  ~/.codex/prompts（遗留 — 现行 codex 已移除 prompts 命令并迁移为
 *           source-command 技能，此处客户端模板展开为其续命）、
 *           ~/.claude/commands、~/.config/opencode/{command,commands}、
 *           ~/.opencode/{command,commands}
 *     项目  <各级项目目录>/.codex/prompts、.claude/commands、
 *           .opencode/{command,commands}
 *
 * 项目目录基准（逐引擎考证，2026-08-03 复核）：
 * - claude 逐级加载（2.1.220 实测：git 根/中间层/cwd 三级的 .claude/commands
 *   全进 slash_commands；git 根之上的非 git 父目录不加载）；
 * - codex 逐级（load_project_layers 对 git 根→cwd 每个含 .codex 的祖先建
 *   Project 层；.agents/skills 走 dirs_between_project_root_and_cwd）；
 * - opencode 逐级（skill fsys.up start:directory stop:worktree）；
 * - kimi 仅 git 根单级（scanner.ts findProjectRoot 单根，PROJECT_BRAND_DIRS
 *   / PROJECT_GENERIC_DIRS 都锚定该根）→ 中间层对 kimi 是幽灵，特例收窄。
 * 统一实现 = git 根 → cwd 每一级（无 git 根仅 cwd），近 cwd 者优先去重；
 * kimi（含 kimi 会话的 generic 项）在扫描/可见性两层收窄到 git 根。
 *
 * 可见性（以引擎实测/源码为准，勿凭猜测放行 — 幽灵入口点击即报错）：
 * - 本引擎目录：恒可见；
 * - generic（.agents/skills）：codex/kimi/opencode/omp 均加载（各家源码），
 *   claude 2.1.220 实测全局/项目级都不加载 → claude 会话隐藏；
 * - omp（聚合引擎）：展示完全靠引擎推送 — omp 技能只认 /skill:name 形式，
 *   裸名扫描项点击不触发；本地扫描仍全量进行，供推送项来源回贴；
 * - kimi 不读 ~/.codex/skills（0.31.0 ACP 实测；源码中仅迁移技能文档提及）
 *   → 不再有跨引擎可见特例；
 * - opencode 不注册无 frontmatter name 的 SKILL.md（源码 isSkillFrontmatter）
 *   → 无名技能（目录名兜底项）对 opencode 隐藏。
 * 同名同类去重：项目级优先于全局（覆盖语义）；多级项目目录近 cwd 者优先。
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { app } from 'electron';

import type { SlashItem } from '@shared/ipc';
import type { EngineId, SlashCommandInfo } from '@shared/types';
import {
  ENGINE_IDS,
  ENGINE_MANIFESTS,
  engineManifest,
  type EngineManifest,
  type NativeSlashTrailingSeedMode,
  type SlashEnginePolicy,
} from '@shared/engines';
import { capabilityOf } from '@shared/engineCapabilities';
import { claudeConfigDir, codexHomeDir, kimiHomeDir } from '../config/engineConfigs';
import { log } from '../log/logger';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { isSamePath } from '../util/pathFlavor';
import { isPathWithinIdentity } from '../util/pathIdentity';
import { L } from '../i18n';

/** 不再下钻的资源目录名（skill 包内的附属目录，不是子 skill）。 */
const SKIP_DESCEND = new Set(['references', 'scripts', 'assets', 'node_modules']);
/** 下钻深度上限 — 覆盖 <root>/<name>/SKILL.md 与 <root>/.system/<name>/SKILL.md，
 *  及命令的 commands/ns/cmd.md 一层命名空间。 */
const MAX_DEPTH = 2;
/** 项目级目录链级数上限（git 根 → cwd 通常 1-3 级，防御过深嵌套拖慢扫描）。 */
const MAX_PROJECT_LEVELS = 6;

/** Claude Code 内置斜杠能力缓存（来自真实 init.slash_commands / commands.update），
 *  避免把引擎内置项写死在代码里。首次需要 Claude 会话 init 后生成。 */
let claudeBuiltinFallback: SlashItem[] = [];

function claudeBuiltinCachePath(): string {
  return join(app.getPath('userData'), 'claude-slash-cache.json');
}

function loadClaudeBuiltinCache(): SlashItem[] {
  try {
    const raw = readFileSync(claudeBuiltinCachePath(), 'utf8');
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (x): x is SlashItem =>
        !!x &&
        typeof (x as SlashItem).name === 'string' &&
        typeof (x as SlashItem).description === 'string',
    );
  } catch {
    return [];
  }
}

function saveClaudeBuiltinCache(items: SlashItem[]): void {
  try {
    const p = claudeBuiltinCachePath();
    mkdirSync(dirname(p), { recursive: true });
    writeJsonAtomicSync(p, items);
  } catch {
    // 缓存失败不阻断斜杠菜单；下次 init 会再尝试。
  }
}

/** 归一化命令名：先去首尾空白，再剥除可选前导 `/`。 */
function normCommandName(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/^\//, '');
}

/** 从引擎推送的 Claude 命令里提取“本地扫描找不到”的内置项，并落盘缓存。 */
function cacheClaudeBuiltins(visibleLocal: SlashItem[], pushed: SlashCommandInfo[]): void {
  const local = new Set(visibleLocal.map((i) => i.name.toLowerCase()));
  const builtins: SlashItem[] = [];
  for (const c of pushed) {
    const name = normCommandName(c.name);
    if (!name) continue;
    const bare = name.replace(/^skill:/i, '');
    if (local.has(name.toLowerCase()) || local.has(bare.toLowerCase())) continue;
    builtins.push({
      name,
      description: c.description ?? c.hint ?? '',
      kind: 'builtin',
      scope: 'global',
      engine: 'claude',
      path: '',
    });
  }
  if (!builtins.length) return;
  claudeBuiltinFallback = builtins;
  saveClaudeBuiltinCache(builtins);
}

interface Root {
  dir: string;
  engine: SlashItem['engine'];
  scope: SlashItem['scope'];
}

/**
 * 「额外工作区根会真的扩技能发现」的引擎登记表 —— 引擎 → 额外根内的
 * 技能/命令子目录（相对根）。**只有实测/源码确证的引擎才可登记**，否则
 * 菜单出现的是幽灵入口（点了引擎不认，报 Unknown command）。
 *
 * 实测结论（CLI 2.1.274 / codex 0.154.0，2026-09-29）：
 * - claude：`--add-dir <root>` **确实**加载 `<root>/.claude/{skills,commands}`
 *   （三组对照实测：cwd 中立 + `--add-dir` 指向某仓库根 → 该根技能进
 *   init.slash_commands）。且**严格单级、不上溯祖先**（`--add-dir <root>/sub`
 *   只加载 sub 的，不加载 root 的）——故额外根**不得**套 projectDirs 上溯。
 * - omp：`--add-dir` 只放行文件访问。斜线清单来自 `Ym({cwd, extensionRoots})`，
 *   而 extensionRoots 源自 additionalExtensionPaths（与 additionalDirectories
 *   是两套）→ **不扩技能发现**。
 * - codex：`runtimeWorkspaceRoots` / `-c writable_roots` 均为沙箱语义，实测
 *   skills/list 不变；能扩的是 `skills/extraRoots/set`，但它吃的是「技能目录」
 *   而非「工作区根」，且适配器从未调用 → **不扩**。
 * - kimi / dsh：无多根通道。
 *
 * 注：子目录按引擎各自声明（而非共用一个 `.claude/...` 常量）—— 将来登记
 * 别的引擎时不会误扫 claude 的路径。
 */
/**
 * 额外工作区根子目录声明见 `EngineManifest.multiRootSkillSubdirs`（仅 claude 登记）。
 */

/**
 * 项目级扫描目录链：git 根 → cwd 每一级，**按离 cwd 由近到远返回**（scanAll
 * first-seen 去重时近者优先）。无 git 根时仅 cwd（claude 2.1.220 实测：非
 * git 父目录的 .claude 不被加载；kimi findProjectRoot 无 .git 退回 cwd）。
 */
function projectDirs(cwd: string): string[] {
  const chain: string[] = [];
  let cur = cwd;
  for (let i = 0; i < 64; i++) {
    chain.unshift(cur);
    if (existsSync(join(cur, '.git'))) break; // .git 可为文件（worktree/submodule）
    const parent = dirname(cur);
    if (parent === cur) return [cwd];
    cur = parent;
  }
  return chain.reverse().slice(0, MAX_PROJECT_LEVELS);
}

function scanRoots(
  cwd: string,
  extraRoots: string[] = [],
  engine?: EngineId,
): { skills: Root[]; commands: Root[] } {
  const codexHome = codexHomeDir();
  const kimiHome = kimiHomeDir();
  const ocHome = join(homedir(), '.config', 'opencode');
  // opencode home 级配置目录（源码 config/paths.ts 的 ~/.opencode 上溯项）。
  const ocHomeAlt = join(homedir(), '.opencode');
  const claudeHome = claudeConfigDir();
  const skills: Root[] = [
    { dir: join(codexHome, 'skills'), engine: 'codex', scope: 'global' },
    { dir: join(kimiHome, 'skills'), engine: 'kimi', scope: 'global' },
    // opencode 单复数都扫（源码 OPENCODE_SKILL_PATTERN = "{skill,skills}"）。
    { dir: join(ocHome, 'skills'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHome, 'skill'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHomeAlt, 'skills'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHomeAlt, 'skill'), engine: 'opencode', scope: 'global' },
    { dir: join(claudeHome, 'skills'), engine: 'claude', scope: 'global' },
    { dir: join(dshHome(), 'skills'), engine: 'dsh', scope: 'global' },
    { dir: join(homedir(), '.agents', 'skills'), engine: 'generic', scope: 'global' },
  ];
  const commands: Root[] = [
    { dir: join(codexHome, 'prompts'), engine: 'codex', scope: 'global' },
    // opencode 两种拼写都扫（commands 现行 / command 历史）。
    { dir: join(ocHome, 'commands'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHome, 'command'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHomeAlt, 'commands'), engine: 'opencode', scope: 'global' },
    { dir: join(ocHomeAlt, 'command'), engine: 'opencode', scope: 'global' },
    { dir: join(claudeHome, 'commands'), engine: 'claude', scope: 'global' },
  ];
  if (cwd) {
    // 项目级：git 根 → cwd 每一级（近 cwd 者排前，first-seen 去重近者优先）。
    const dirs = projectDirs(cwd);
    const gitRoot = dirs[dirs.length - 1]!; // 链尾 = git 根（无 git 根时 = cwd）
    for (const dir of dirs) {
      skills.push(
        { dir: join(dir, '.codex', 'skills'), engine: 'codex', scope: 'project' },
        // kimi 项目技能只认 git 根单级（scanner.ts findProjectRoot 单根，
        // PROJECT_BRAND_DIRS 锚定该根）——中间层的 .kimi-code/skills 引擎
        // 不加载，扫了就是幽灵入口。
        ...(dir === gitRoot
          ? [{ dir: join(dir, '.kimi-code', 'skills'), engine: 'kimi', scope: 'project' } as Root]
          : []),
        { dir: join(dir, '.opencode', 'skills'), engine: 'opencode', scope: 'project' },
        { dir: join(dir, '.opencode', 'skill'), engine: 'opencode', scope: 'project' },
        { dir: join(dir, '.claude', 'skills'), engine: 'claude', scope: 'project' },
        { dir: join(dir, '.agents', 'skills'), engine: 'generic', scope: 'project' },
      );
      commands.push(
        { dir: join(dir, '.codex', 'prompts'), engine: 'codex', scope: 'project' },
        { dir: join(dir, '.opencode', 'commands'), engine: 'opencode', scope: 'project' },
        { dir: join(dir, '.opencode', 'command'), engine: 'opencode', scope: 'project' },
        { dir: join(dir, '.claude', 'commands'), engine: 'claude', scope: 'project' },
      );
    }
  }
  // 额外工作区根（多根会话的其余根）：仅对「实测会从额外根加载技能」的引擎
  // 扫描（登记表见 MULTI_ROOT_SKILL_SUBDIRS）。**严格单级、不上溯祖先** ——
  // claude `--add-dir` 实测只加载该目录自身的 .claude/*，祖先层不加载（上溯
  // 会把引擎没加载的条目摆进菜单 = 幽灵入口）。**不扫 .agents/skills** ——
  // claude 不认该根（实测 dsh 型目录 14 个技能对 claude 完全不可见），扫了
  // 就是一批点击即报错的幽灵。
  const subdirs = engine ? engineManifest(engine)?.multiRootSkillSubdirs : undefined;
  if (engine && subdirs && extraRoots.length) {
    for (const root of extraRoots) {
      if (!root || isSamePath(root, cwd)) continue;
      skills.push({ dir: join(root, subdirs.skills), engine, scope: 'project' });
      commands.push({ dir: join(root, subdirs.commands), engine, scope: 'project' });
    }
  }
  return { skills, commands };
}

/**
 * 引擎可见性 —— 以引擎实测/源码为准（幽灵入口 = 点击即 Unknown command）：
 * - 本引擎目录恒可见；
 * - generic（.agents/skills）：claude 2.1.220 实测不加载 → claude 隐藏；
 *   kimi 项目级 generic 只加载 git 根单级（scanner.ts PROJECT_GENERIC_DIRS
 *   锚定 findProjectRoot）→ kimi 会话隐藏中间层 generic；
 * - omp 聚合引擎：扫描项全隐藏（技能只认引擎推送的 /skill:name 形式；
 *   命令 omp 也自行聚合推送）——扫描仅用于推送项的来源回贴；
 * - opencode 不注册无 frontmatter name 的技能 → 无名项隐藏。
 */
function slashPolicyFor(engine: SlashItem['engine']): SlashEnginePolicy | undefined {
  return engine === 'generic' ? undefined : ENGINE_MANIFESTS[engine].slashPolicy;
}

function visible(item: SlashItem, engine: EngineId, gitRoot?: string): boolean {
  const policy: SlashEnginePolicy = ENGINE_MANIFESTS[engine].slashPolicy;
  if (policy.hideAllScanned) return false;
  if (item.unnamed && item.kind === 'skill' && policy.hideUnnamedSkills) return false;
  if (item.engine === 'generic') {
    if (policy.hideGenericSkills) return false;
    if (policy.narrowProjectGenericToGitRoot && item.scope === 'project' && gitRoot) {
      const genericRoot = join(gitRoot, '.agents', 'skills');
      return item.path === genericRoot || item.path.startsWith(genericRoot + sep);
    }
    return true;
  }
  return item.engine === engine;
}

export async function listSlashItems(
  cwd: string,
  engine: EngineId,
  pushed?: SlashCommandInfo[],
  managedRoot?: string,
  extraRoots: string[] = [],
): Promise<SlashItem[]> {
  const all = await scanAll(cwd, extraRoots, engine);
  // kimi 的项目级 generic 收窄需要 git 根基准（visible 第三参）。
  const dirs = cwd ? projectDirs(cwd) : [];
  const gitRoot = dirs[dirs.length - 1];
  // 可见展示列表：本会话引擎 + generic；同名同类去重（项目级覆盖全局）。
  const visibleAll = all.filter((item) => visible(item, engine, gitRoot));
  const seen = new Set<string>();
  const out: SlashItem[] = [];
  for (const item of visibleAll) {
    const key = `${item.kind}:${item.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  // 引擎推送的命令：先于内置 fallback 合并（本地扫描项与本轮真实推送优先，陈旧缓存不得压制）。
  if (pushed?.length) appendEnrichedPushed(out, all, pushed, engine, gitRoot);
  // Claude 内置斜杠能力的动态 fallback：真实 init 推送后缓存，仅补齐未出现在本地或本轮推送的条目。
  if ((ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy).usesBuiltinFallbackCache) {
    if (pushed?.length) cacheClaudeBuiltins(visibleAll, pushed);
    if (!claudeBuiltinFallback.length) claudeBuiltinFallback = loadClaudeBuiltinCache();
    const shownNames = new Set(out.map((i) => i.name.toLowerCase()));
    for (const item of claudeBuiltinFallback) {
      if (shownNames.has(item.name.toLowerCase())) continue;
      shownNames.add(item.name.toLowerCase());
      out.push(item);
    }
  }
  // 统一扩展管理：投影进引擎目录的托管 skill（realpath 解析进 managedRoot）
  // 叠加 managed 标记 —— 菜单可据此给「受管」徽标。未投影的托管 skill 不在
  // 引擎目录里，天然不出现（禁用 = 移除投影的真禁用，无菜单黑名单假象）。
  if (managedRoot) await markManaged(out, managedRoot);
  return out;
}

/** 全部全局 skill 根扫描（skill 管理器「发现」列表用；不做会话可见性过滤）。
 *  managedRoot 传入时叠加 managed 标记（投影项 realpath 解析进托管根）。 */
export async function listAllGlobalSkills(managedRoot?: string): Promise<SlashItem[]> {
  const all = await scanAll('');
  const skills = all.filter((i) => i.kind === 'skill');
  if (managedRoot) await markManaged(skills, managedRoot);
  return skills;
}

/** realpath 解析进 managedRoot 的扫描项标 managed=true（失败静默不标）。
 *  比较走物理身份口径：realpath 后剥 extended-length 前缀再按 flavor 判包含。 */
async function markManaged(items: SlashItem[], managedRoot: string): Promise<void> {
  const root = await realpath(managedRoot).catch(() => managedRoot);
  await Promise.all(
    items.map(async (it) => {
      if (it.kind !== 'skill' || !it.path) return;
      const real = await realpath(it.path).catch(() => '');
      if (real && isPathWithinIdentity(real, root)) it.managed = true;
    }),
  );
}

/** stat 跟随 symlink 判目录（readdir Dirent 是 lstat 语义：投影 symlink 的
 *  isDirectory() 为 false，需 stat 跟随才能下钻到 SKILL.md）。 */
function statIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 扫描全部根（不受可见性过滤），项目级排前—供去重与来源回贴共用。 */
async function scanAll(cwd: string, extraRoots: string[] = [], engine?: EngineId): Promise<SlashItem[]> {
  const roots = scanRoots(cwd, extraRoots, engine);
  const groups = await Promise.all([
    ...roots.skills.map((r) => scanSkills(r)),
    ...roots.commands.map((r) => scanCommands(r)),
  ]);
  return groups.flat().sort((a, b) => (a.scope === b.scope ? 0 : a.scope === 'project' ? -1 : 1));
}

/**
 * 引擎运行时推送的命令 → 回贴本地来源（专治 omp 等聚合型引擎把用户
 * 安装的技能/命令混标成「引擎」的问题）：
 *  - `skill:X` 命中扫描出的技能 X → 标该技能来源（全局/项目）+ skill 类别；
 *  - 裸名 X 命中命令 X（优先）或技能 X → 标该文件来源；
 *  - 未命中 → kind='builtin'（无源文件，展示为「引擎」）。
 * 保留推送原名（含 `skill:` 前缀）—引擎按此原生解析。
 * 去重：与已展示扫描项同名、或 `skill:X` 与已展示技能 X 同源（kimi ACP
 * 推送 skill:X 与本地扫描 X 会双入口）则跳过 — 扫描项信息更全。
 */
function appendEnrichedPushed(
  out: SlashItem[],
  all: SlashItem[],
  pushed: SlashCommandInfo[],
  engine: EngineId,
  gitRoot?: string,
): void {
  const shownBare = new Set<string>();
  const shownSkillBare = new Set<string>();
  const shownEmitted = new Set<string>();
  for (const i of out) {
    const k = i.name.toLowerCase();
    shownBare.add(k);
    shownEmitted.add(`${i.kind}:${k}`);
    if (i.kind === 'skill') shownSkillBare.add(k);
  }
  const policy = ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy;
  const hideAllScanned = policy.hideAllScanned === true;
  // 聚合引擎（OMP）与 skill-prefix 引擎（Pi）只执行 `/skill:<name>`，同批同时出现裸名与 `skill:` 时保留后者。
  const preferSkillPrefix = hideAllScanned || policy.nativeSlashTrailingSeed === 'skill-prefix';
  // 技能 / 命令索引：项目级恒优先于全局级，同级内按本引擎 > generic > 其他引擎排序；
  // 非聚合型引擎仅索引 visible() 通过的条目，避免 bundled/跨引擎命令错贴外来描述与路径。
  const skillIdx = new Map<string, SlashItem>();
  const cmdIdx = new Map<string, SlashItem>();
  const scopeRank = (item: SlashItem): number => (item.scope === 'project' ? 0 : 1);
  const sourceRank = (item: SlashItem): number => (item.engine === engine ? 0 : item.engine === 'generic' ? 1 : 2);
  const isBetterSource = (candidate: SlashItem, current: SlashItem): boolean => {
    const sc = scopeRank(candidate) - scopeRank(current);
    if (sc !== 0) return sc < 0;
    return sourceRank(candidate) < sourceRank(current);
  };
  for (const it of all) {
    if (!hideAllScanned && !visible(it, engine, gitRoot)) continue;
    const k = it.name.toLowerCase();
    const idx = it.kind === 'skill' ? skillIdx : cmdIdx;
    const current = idx.get(k);
    if (!current || isBetterSource(it, current)) idx.set(k, it);
  }
  // 预扫显式 source 条目与 `skill:` 前缀条目，确保去重与输入顺序无关（无 source 条目不遮蔽带 source 条目；
  // 仅未受显式非技能条目遮蔽的 `skill:<name>` 才能压制裸名技能）。
  const typedBareNames = new Set<string>();
  const typedSkillNames = new Set<string>();
  const prefixedSkillNames = new Set<string>();
  const untypedPrefixed: Array<[normLower: string, bareLower: string]> = [];
  for (const c of pushed) {
    const name = normCommandName(c.name);
    if (!name) continue;
    const normLower = name.toLowerCase();
    const skillPrefix = /^skill:(.+)$/i.exec(name);
    const bareLower = skillPrefix ? skillPrefix[1]!.toLowerCase() : '';
    const src = c.source?.trim().toLowerCase();
    if (!src) {
      if (skillPrefix) untypedPrefixed.push([normLower, bareLower]);
      continue;
    }
    typedBareNames.add(normLower);
    if (src === 'skill') {
      const key = skillPrefix ? bareLower : normLower;
      typedSkillNames.add(key);
      if (skillPrefix) prefixedSkillNames.add(bareLower);
    }
  }
  for (const [normLower, bareLower] of untypedPrefixed) {
    if (!typedBareNames.has(normLower)) prefixedSkillNames.add(bareLower);
  }
  for (const c of pushed) {
    const name = normCommandName(c.name);
    if (!name) continue;
    const normLower = name.toLowerCase();
    const skillPrefix = /^skill:(.+)$/i.exec(name);
    const lookupKey = (skillPrefix ? skillPrefix[1]! : name).toLowerCase();
    const srcKind = c.source?.trim().toLowerCase();
    const isSkillSrc = srcKind === 'skill';
    const isCommandSrc = srcKind === 'command' || srcKind === 'file' || srcKind === 'prompt' || srcKind === 'non-skill';
    if (!srcKind && (typedBareNames.has(normLower) || (!preferSkillPrefix && skillPrefix && typedSkillNames.has(lookupKey)))) {
      continue;
    }
    // 聚合型 / `skill-prefix` 引擎仅执行 `/skill:<name>`；同批同时出现裸名与有效 `skill:` 技能时保留后者。
    if (preferSkillPrefix && isSkillSrc && !skillPrefix && prefixedSkillNames.has(lookupKey)) {
      continue;
    }

    let src: SlashItem | undefined;
    if (isSkillSrc) {
      src = skillIdx.get(lookupKey);
    } else if (isCommandSrc) {
      // 聚合型引擎（如 OMP）未扫描自身命令目录，不得用其他生态命令目录错贴 `file`/`command`/`prompt`。
      src = hideAllScanned ? undefined : cmdIdx.get(lookupKey);
    } else if (!srcKind) {
      if (skillPrefix) {
        src = skillIdx.get(lookupKey);
      } else if (!hideAllScanned) {
        src = cmdIdx.get(lookupKey) ?? skillIdx.get(lookupKey);
      }
    }

    const resolvedKind: SlashItem['kind'] = src?.kind ?? 'builtin';
    // 按最终归类去重，杜绝不同来源坍缩到 builtin 产生重复 React key；skill:X 与裸名技能同源去重。
    if (resolvedKind === 'skill' && shownSkillBare.has(lookupKey)) continue;
    if (!srcKind && shownBare.has(normLower)) continue;
    const emitKey = `${resolvedKind}:${normLower}`;
    if (shownEmitted.has(emitKey)) continue;
    shownEmitted.add(emitKey);
    shownBare.add(normLower);
    if (resolvedKind === 'skill') shownSkillBare.add(lookupKey);

    out.push(
      src
        ? {
            name, // 保留推送原名（剥离前导 /），引擎按此解析
            description: src.description || c.description || c.hint || '',
            kind: src.kind,
            scope: src.scope,
            engine: src.engine,
            path: src.path,
          }
        : {
            name,
            description: c.description ?? c.hint ?? '',
            kind: 'builtin',
            scope: 'global',
            engine,
            path: '',
          },
    );
  }
}

// ------------------------------------------------------- send-side routing

export type SlashRoute =
  | { type: 'text'; text: string }
  // path/skill 供 opencode 服务端清单缺项时客户端展开兜底（adapter.command）。
  | { type: 'command'; name: string; args: string; path?: string; skill?: boolean }
  | { type: 'skill'; name: string; path: string; args: string };

/** 注册表命令条目（透传协议自报的 `source`，供发送侧按条目区分技能与常规命令）。 */
export type RegistryCommandInfo = SlashCommandInfo;

/** 引擎自带斜杠文本解析的通道（claude / kimi / omp / antigravity / pi）：
 *  默认保持 `/` 行首透传；遇到待投递 `contextSeed`（`expandForFacts`）时，优先走
 *  manifest 声明的 `nativeSlashTrailingSeed` 后置通道，其余来源准入的文件型技能/命令
 *  由路由层展开正文并折入 seed，控制/内建与常规注册表命令保留 seed。 */
const NATIVE_SLASH_ENGINES = new Set<EngineId>(['claude', 'kimi', 'omp', 'antigravity', 'pi']);
// 豁免说明：本集合 = 引擎自解析斜杠文本的**透传短路**，与能力表的
// `nativeSlashCommand` / `nativeSkillPrompt` 面正交；membership 由
// test/engineParity 的 registry.nativeSlash 面看守，刻意不建 32 面表新 face
// （避免第三份名单真源）。

/**
 * 不变量：`EngineManifest.multiRootSkillSubdirs` 登记的引擎必须是 `NATIVE_SLASH_ENGINES` 的
 * **子集**。`routeSlashPrompt` 通过 `SlashRouteOptions.extraRoots` 接收额外工作区根以支持
 * 多根交接展开；若将来把**非原生**引擎登记进来，需同步校验其多根技能/命令加载路径。
 *
 * 导出供 probe-slash 断言（不在此抛错：模块加载期抛异常会连累整个主进程）。
 */
export function multiRootWhitelistViolations(): EngineId[] {
  return ENGINE_IDS.filter(
    (e) => (ENGINE_MANIFESTS[e] as EngineManifest).multiRootSkillSubdirs !== undefined && !NATIVE_SLASH_ENGINES.has(e),
  );
}

// ------------------------------- 发送侧组合决策（纯决策；命令形状仅一次根目录探针）

/** 引擎是否**自解析**斜杠文本（claude / kimi / omp / antigravity / pi）—— 透传态必须
 *  保持 `/` 在行首，不得加任何前缀（seed / 工作区事实前置都会让引擎不再把它当命令）。 */
export function parsesSlashTextNatively(engine: EngineId): boolean {
  return NATIVE_SLASH_ENGINES.has(engine);
}

/** 单段 POSIX 根目录名：`/tmp`、`/home` 这类文本是路径而不是斜杠命令。
 *  刻意只用**静态集合**（不 stat 宿主机）：判据必须与宿主环境无关，且不在每条 prompt 的
 *  决策路径上做同步文件系统 I/O；自定义单段根（`/data`）由 `knownCommands` 或
 *  「命令形状」兜底 —— 误判的代价只是这一条不加事实前缀，下一跳即可恢复。 */
const POSIX_ROOT_DIR_NAMES = new Set([
  'bin', 'boot', 'dev', 'etc', 'home', 'lib', 'lib32', 'lib64', 'media', 'mnt',
  'opt', 'proc', 'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var',
]);

const NATIVE_SLASH_CMD_RE = /^\/([\p{L}\p{N}_][\p{L}\p{N}_:.-]*)(?=\s|$)/u;

/** 不承载上文任务的会话控制/维护斜杠命令：执行后不进入携带历史上下文的任务回合，
 *  严禁附着/消费一次性 `contextSeed`（如 `/compact`、`/clear`、`/model`）。 */
const NATIVE_SLASH_CONTROL_COMMANDS = new Set([
  'compact', 'autocompact', 'clear', 'reset', 'new', 'help', 'status',
  'model', 'cost', 'context', 'doctor', 'config', 'settings', 'permissions',
  'mcp', 'memory', 'login', 'logout', 'exit', 'quit', 'vim', 'theme',
  'export', 'usage', 'reload', 'reload-plugins', 'reload-skills', 'resume',
  'rename', 'fork', 'branch', 'tree', 'undo', 'redo', 'share', 'hotkeys',
  'effort', 'fast', 'focus', 'output-style', 'agents', 'list-agents',
  'auto-mode-setup', 'update-config', 'fewer-permission-prompts',
]);

type NativeSlashSeedDelivery =
  | { kind: 'trailing'; mode: NativeSlashTrailingSeedMode }
  | { kind: 'expand' }
  | { kind: 'defer' };

/** 原生斜杠与一次性 seed 的唯一分派：已声明的后置通道优先；无通道的文件型命令
 *  由路由层展开正文；控制命令与无法判定语义的内建命令保留 seed。 */
function nativeSlashSeedDeliveryFor(engine: EngineId, text: string): NativeSlashSeedDelivery {
  const mode = (ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy).nativeSlashTrailingSeed;
  const m = NATIVE_SLASH_CMD_RE.exec(text.trimStart());
  if (!m) return { kind: 'defer' };
  const cmdName = m[1]!.toLowerCase();
  if (NATIVE_SLASH_CONTROL_COMMANDS.has(cmdName)) return { kind: 'defer' };
  if (!mode) return { kind: 'expand' };
  if (mode === 'non-control') return { kind: 'trailing', mode };
  return cmdName.startsWith('skill:') && cmdName.length > 'skill:'.length
    ? { kind: 'trailing', mode }
    : { kind: 'expand' };
}

/** 原生斜杠透传遇待投递 `contextSeed` 时，按引擎 manifest 声明的后置策略附着 seed
 *  （保持 `/` 在行首，避免切号/转 worktree/跨引擎后首条 `/swarm` 等任务指令失忆）。
 *  返回 `null` 表示本条不附着，由路由层展开或保留下一条。 */
function attachTrailingSeedToNativeSlash(engine: EngineId, text: string, seed: string): string | null {
  const delivery = nativeSlashSeedDeliveryFor(engine, text);
  if (delivery.kind !== 'trailing') return null;
  const trimmedStart = text.trimStart();
  const m = NATIVE_SLASH_CMD_RE.exec(trimmedStart)!;
  const body = trimmedStart.trimEnd();
  switch (delivery.mode) {
    case 'non-control':
      return `${body}\n\n${seed}`;
    case 'skill-prefix': {
      // Pi `_expandSkillCommand` 按 `indexOf(' ')` 切分技能名，紧接 `\n` 会破坏名解析。
      const token = m[0];
      const rest = body.slice(token.length);
      const normalized = rest.startsWith(' ') ? body : rest ? `${token} ${rest}` : `${token} `;
      return `${normalized}\n\n${seed}`;
    }
  }
  const exhaustive: never = delivery.mode;
  return exhaustive;
}

/** 本条文本是否「引擎自解析的斜杠命令」：必须是**命令形状**，不能只看 `startsWith('/')`。
 *  POSIX 绝对路径（`/home/...`、`/tmp/foo.md`、`/etc/hosts`）同样以 `/` 开头 —— 误判成
 *  命令会让这条消息既不带工作区事实也不带 seed，模型又不知道其它根（缺陷在路径消息上
 *  复发）。判据分三层：
 *  1. 命令名按 Unicode 字母/数字/下划线类（`/技能`、`/skill:技能` 是合法原生命令名），
 *     不含 `/`，故多段路径永不命中；
 *  2. 单段根目录（`/tmp`、`/home`、`/usr`、`/etc` …）按路径处理（静态根名集合，判据与
 *     宿主环境无关）；
 *  3. `knownCommands`（本引擎注册表推送的原生命令/技能名）命中时优先判命令 —— 覆盖
 *     「命令名恰好与某个根目录同名」的极端形态。未知名字仍按命令形状放行：本端还没
 *     拿到目录时把 `/compact` 误判成普通文本，会反过来给它加事实前缀。 */
export function isNativeSlashText(
  engine: EngineId,
  text: string,
  knownCommands?: readonly { name?: string }[],
): boolean {
  if (!parsesSlashTextNatively(engine)) return false;
  const m = NATIVE_SLASH_CMD_RE.exec(text.trimStart());
  if (!m) return false;
  const lower = m[1]!.toLowerCase();
  if (knownCommands?.some((c) => normCommandName(c.name).toLowerCase() === lower)) {
    return true;
  }
  return !POSIX_ROOT_DIR_NAMES.has(lower);
}

/** 技能**全文**展开的唯一实现（契约 202）：OpencodeAdapter 的客户端兜底与发送侧折叠共用
 *  同一份文案。只发「请读取技能文件 <path>」指针会让模型多一跳、且依赖读权限 —— 用户现场
 *  正是「模型读不到 / 找不到」，故折叠必须内联全文（含 `dirname` 相对路径基准）。 */
export function buildSkillExpansionText(path: string, raw: string, args: string): string {
  return [
    L(
      `请严格按以下技能文件 ${path} 的说明执行任务（其中的相对路径以 ${dirname(path)} 为基准解析）：`,
      `Follow the instructions in skill file ${path} strictly (resolve relative paths relative to ${dirname(path)}):`,
    ),
    '',
    raw,
    '',
    args
      ? L(`任务输入：${args}`, `Task input: ${args}`)
      : L('（无附加输入，按技能默认流程执行。）', '(No additional input; follow the skill default workflow.)'),
  ].join('\n');
}

/** 「读技能文件并执行」指令：无原生技能注入面的引擎兜底（路由兜底与发送侧同一句）。
 *  文案逐字复刻旧内联实现 —— 单根无 seed 的既有行为不得变化。 */
export function skillReadInstruction(path: string, args: string): string {
  return [
    L(
      `请读取技能文件 ${path}，严格按其中的说明执行任务。`,
      `Read the skill file ${path} and follow its instructions strictly.`,
    ),
    args
      ? L(`任务输入：${args}`, `Task input: ${args}`)
      : L('（无附加输入，按技能默认流程执行。）', '(No additional input; follow the skill default workflow.)'),
  ].join('\n');
}

/** `routeSlashPrompt` 的发送侧选项。
 *  - `expandForFacts`：本条有工作区事实 / 待投递 seed 时为 true —— 原生 args 承载不了上下文，
 *    来源准入的文件型技能与本地模板命令改客户端**全文**展开成普通 prompt；
 *  - `extraRoots`：多根会话的额外工作区根（供声明 `multiRootSkillSubdirs` 的引擎扫描）。 */
export interface SlashRouteOptions {
  expandForFacts?: boolean;
  extraRoots?: readonly string[];
}

/** 发送侧组合决策的结果（供 SessionManager 直接消费，主文件零新增分支）。 */
export interface PromptDispatchPlan {
  seedAttached: boolean;
  engineText: string;
  route: SlashRoute | null;
  expanded: boolean;
}

const SEED_USER_FIRST_ENGINES: ReadonlySet<EngineId> = new Set(['antigravity']);

/**
 * 一次投递的「seed × 斜杠路由 × 原生斜杠」取舍（决策表单一直源）：
 * - 原生斜杠：保持 `/` 在行首；若引擎声明 `nativeSlashTrailingSeed` 且命令满足对应策略
 *   （`non-control`：非控制类；`skill-prefix`：仅 `/skill:<name>`），则后置追加 seed（本条消费），
 *   否则原文透传、seed **保留**到下一条；
 * - text 路由：seed 折进同一载荷（本条消费；`SEED_USER_FIRST_ENGINES` 如 agy 将展开正文置于 seed 之前）；
 * - command/skill 路由：保持 route、seed 保留（原生 args 不能承载上下文）；
 * - 普通文本：seed 前置（agy 当前用户消息前置）。
 */
export function planPromptDispatch(input: {
  engine: EngineId;
  seed: string | undefined;
  route: SlashRoute | null;
  text: string;
  nativeSlash: boolean;
}): PromptDispatchPlan {
  const { seed, route, text, nativeSlash } = input;
  // **路由优先于原生透传**：native 引擎的应用扫描项（如 Pi 的 `.agents/skills`）由
  // 客户端原生通道执行（promptSkill/command）；只有「引擎自己的命令」才透传。
  if (route?.type === 'text') {
    return {
      seedAttached: !!seed,
      engineText: seed
        ? SEED_USER_FIRST_ENGINES.has(input.engine)
          ? `${route.text}\n\n${seed}`
          : `${seed}\n\n${route.text}`
        : route.text,
      route: null,
      expanded: true,
    };
  }
  if (nativeSlash && !route) {
    if (seed) {
      const withTrailingSeed = attachTrailingSeedToNativeSlash(input.engine, text, seed);
      if (withTrailingSeed !== null) {
        return { seedAttached: true, engineText: withTrailingSeed, route: null, expanded: false };
      }
    }
    return { seedAttached: false, engineText: text, route: null, expanded: false };
  }
  if (route) return { seedAttached: false, engineText: text, route, expanded: false };
  const userLabel = L('用户消息：', 'User message: ');
  return {
    seedAttached: !!seed,
    engineText: seed
      ? SEED_USER_FIRST_ENGINES.has(input.engine)
        ? `${userLabel}${text}\n\n${seed}`
        : `${seed}\n\n${userLabel}${text}`
      : text,
    route: null,
    expanded: false,
  };
}

/** 推送条目是否显式表明其为技能（`source === 'skill'`，或无 `source` 且以 `skill:` 前缀推送）。 */
function isExplicitSkillPushed(pushed: RegistryCommandInfo | undefined): boolean {
  if (!pushed) return false;
  if (pushed.source?.trim().toLowerCase() === 'skill') return true;
  return !pushed.source?.trim() && /^skill:.+/i.test(normCommandName(pushed.name));
}

/** 判定本地文件型技能/命令能否由客户端展开正文：
 *  - 显式 `pushed.source` 按类别严格准入：`skill` 仅接受 `source === 'skill'`（或无 `source`）；
 *    `command` 仅接受 `source === 'file'` / `'non-skill'`（或无 `source`），`builtin`/`extension`/`command`/`mcp`/`prompt`/`skill` 一律拒绝；
 *  - `skill-prefix` 引擎（Pi）：已推送但既非 `skill:` 前缀也非 `source === 'skill'` 的裸名项属扩展/模板命令，
 *    不得被同名 `.agents/skills` 顶替；
 *  - 聚合型引擎（`hideAllScanned`，如 OMP）：聚合跨目录技能，仅在推送条目确认是技能（`source === 'skill'` 或 `skill:` 前缀）
 *    时放行其回贴文件；因尚未扫描自身命令目录，不展开外来 `command` 文件（含 `source === 'file'`）；
 *  - 其余引擎：正文必须来自本引擎或 `generic` 且通过 `visible()` 可见性检查。 */
function registrySourceRank(entry: RegistryCommandInfo): number {
  const src = entry.source?.trim().toLowerCase();
  if (!src) return 3;
  if (src === 'skill') return 4;
  if (src === 'file') return 2;
  if (src === 'non-skill') return 1;
  return 0;
}

function pickRegistryEntry(
  entries: readonly RegistryCommandInfo[] | undefined,
  predicate: (entry: RegistryCommandInfo, normLower: string) => boolean,
): RegistryCommandInfo | undefined {
  if (!entries?.length) return undefined;
  let best: RegistryCommandInfo | undefined;
  let bestRank = Infinity;
  for (const entry of entries) {
    const normLower = normCommandName(entry.name).toLowerCase();
    if (!normLower || !predicate(entry, normLower)) continue;
    // 同名冲突按确定性等级择优：显式非 file/non-skill > non-skill > file > 无 source > skill（与输入顺序无关）。
    const rank = registrySourceRank(entry);
    if (rank < bestRank) {
      best = entry;
      bestRank = rank;
      if (bestRank === 0) return best;
    }
  }
  return best;
}

function localFileExpansionAllowed(
  item: SlashItem,
  engine: EngineId,
  cwd: string,
  pushed: RegistryCommandInfo | undefined,
): boolean {
  const policy = ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy;
  const src = pushed?.source?.trim().toLowerCase();
  if (item.kind === 'skill') {
    if (src && src !== 'skill') return false;
    if (pushed && policy.nativeSlashTrailingSeed === 'skill-prefix' && !isExplicitSkillPushed(pushed)) {
      return false;
    }
  } else if (item.kind === 'command') {
    if (src && src !== 'file' && src !== 'non-skill') return false;
  } else {
    return false;
  }
  if (policy.hideAllScanned) {
    return item.kind === 'skill' && isExplicitSkillPushed(pushed);
  }
  if (item.engine !== engine && item.engine !== 'generic') return false;
  const dirs = cwd ? projectDirs(cwd) : [];
  return visible(item, engine, dirs[dirs.length - 1]);
}

async function safeReadCommandBody(path: string): Promise<string | undefined> {
  try {
    return await readCommandBody(path);
  } catch (err) {
    log.warn('slash', 'failed to read command/skill body for expansion', {
      path,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * 发送侧斜杠路由 — 引擎侧不解析斜杠文本、或需要随同轮交付工作区事实 / 待投递 `contextSeed` 时，
 * 由客户端补齐执行语义：
 * - opencode command → 原生 POST /session/{id}/command（调用方走 adapter.command）；
 * - opencode skill → 同样走 command 端点（opencode 把技能聚合为服务端命令，
 *   模板 = 技能全文 + base dir 提示，且有权限门 — 优于客户端文本展开）；
 * - codex skill → {type:'skill'} 原生注入（app-server v2，core 直读 SKILL.md
 *   全文注入，与 TUI $mention 等效 — 免「读文件」指令的一跳工具调用）；
 * - command（codex，遗留 prompts 目录）→ 读 md 模板客户端展开
 *   （$ARGUMENTS / $1..$9）；
 * - **引擎命令注册表**（`commands/list` 推送，`engineCommands`）命中且该引擎声明
 *   `nativeSlashCommand: native` → `{type:'command'}`（走 adapter.command）。dsh 的
 *   命令只存在于注册表（无本地 prompts/commands 扫描根），宿主 prompt 通道自 0.1.2
 *   起也不再拦截斜杠 —— 不查注册表就会把 `/feedback` 之类当普通文本发给模型；
 * - 未知名字 → null 原样透传（用户笔误或引擎私有命令）。
 *
 * **同名的抢占次序（U1 收口）**：引擎注册表命中**优先于同名通用技能**（`visible()`
 * 对 dsh/… 放行 `engine==='generic'`，故 `~/.agents/skills/feedback/SKILL.md` 存在时
 * 旧次序会把 `/feedback` 路由成「读技能文件」文本，永远进不了 `commands/execute`）。
 * **例外（条目级）**：有工作区事实 / 待投递 seed（`expandForFacts`）时：
 *   · **非原生技能分支**：要求注册表条目显式标注 `source === 'skill'` **且** 本地技能通过
 *     `listSlashItems` 可见性准入，才让本地技能全文优先；常规命令（`source` 缺省或非 `'skill'`，
 *     如 dsh 的 `/feedback`、opencode v2.1.3 常规命令）一律继续 U1 抢占；
 *   · **原生分支与非原生本地命令分支**：允许未上报 `source` 的旧 wire，但明示不匹配 `source`
 *     （如 `builtin`/`extension`/`command`/`mcp`/`prompt`）、`hideAllScanned`/`skill-prefix`
 *     引擎的裸名推送项以及未通过可见性准入的跨引擎文件一律拒绝展开，确保常规命令不被顶替。
 * 本地**文件型命令**（`kind==='command'`）：无事实/seed 时保持原有「带 `path` 返回
 * command」语义（服务端清单缺项时由 opencode 客户端展开兜底）；有事实/seed 且来源准入时改客户端
 * 模板展开 —— 原生 args 同样承载不了上下文。两个能力面各管一段，判据全部走能力面单一真源
 * （契约 311：禁止按引擎名硬编码；契约 282：「无此能力」不得靠猜）：
 *   · `commandCatalog`     —— 有没有**可读的命令目录**（探针面：本端确实读到了引擎注册表）；
 *   · `nativeSlashCommand` —— 能不能把命令**派发**进引擎（`adapter.command`）。
 * 目录不可读（unsupported）时注册表项无从产生，故此处按面收敛、不认注册表项
 * （对 codex = 既有本地路由结果不变）。
 *
 * @param engineCommands 该会话最近一次 `commands.update` 的引擎命令清单（主进程
 *   `runtimeSnaps.commands`）。缺省 = 本端尚未拿到注册表 → 回落「原样透传」。
 * @param opts 发送侧选项（`expandForFacts` / `extraRoots`）：有工作区事实 / 待投递 seed 时
 *   把来源准入的文件型技能与本地模板命令改成**客户端全文展开**。缺省 = 既有形态逐字不变。
 */
export async function routeSlashPrompt(
  cwd: string,
  engine: EngineId,
  text: string,
  engineCommands?: readonly RegistryCommandInfo[],
  opts?: SlashRouteOptions,
): Promise<SlashRoute | null> {
  // 原生 args 不能承载工作区上下文：有事实/seed 时改客户端全文展开。
  const expandForFacts = opts?.expandForFacts === true;
  const extraRoots = opts?.extraRoots?.length ? [...opts.extraRoots] : [];
  // 名字字符类支持 Unicode + 下划线（与 NATIVE_SLASH_CMD_RE 同源），并含 '/'（opencode 子路径）与 ':'（claude 命名空间）。
  const m = /^\/([\p{L}\p{N}_][\p{L}\p{N}_:./-]*)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  const args = (m[2] ?? '').trim();
  if (NATIVE_SLASH_ENGINES.has(engine)) {
    const delivery = nativeSlashSeedDeliveryFor(engine, text);
    // 控制/维护命令（如 /compact、/clear）或非原生命令形状（如多段 POSIX 路径）永不走客户端技能/命令展开。
    if (delivery.kind === 'defer') return null;
    const isSkillPrefixEngine =
      (ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy).nativeSlashTrailingSeed === 'skill-prefix';
    // 精确匹配优先于 `skill:` 双向别名（避免裸名 `{ name: 'foo' }` 抢先遮蔽 `{ name: 'skill:foo', source: 'skill' }`）。
    const exactPushed = pickRegistryEntry(engineCommands, (_c, normLower) => normLower === name);
    let aliasPushed: RegistryCommandInfo | undefined;
    if (!exactPushed && engineCommands?.length) {
      if (name.startsWith('skill:')) {
        // 统一走 pickRegistryEntry（禁止被无 source 同名项抢先遮蔽 builtin/command；并禁止内建控制命令误配 /skill:compact）。
        const candidate = pickRegistryEntry(
          engineCommands,
          (_c, pushedName) => `skill:${pushedName}` === name && !NATIVE_SLASH_CONTROL_COMMANDS.has(pushedName),
        );
        const src = candidate?.source?.trim().toLowerCase();
        // `skill-prefix` 引擎（如 Pi）的裸名无 source 条目不是 `/skill:<name>` 技能，不得短路成原生透传。
        if (candidate && (src === 'skill' || (!src && !isSkillPrefixEngine))) aliasPushed = candidate;
      } else {
        const candidate = pickRegistryEntry(engineCommands, (_c, pushedName) => pushedName === `skill:${name}`);
        const src = candidate?.source?.trim().toLowerCase();
        if (candidate && (!src || src === 'skill')) aliasPushed = candidate;
      }
    }
    // 与 isNativeSlashText 对齐：POSIX 根目录名仅在精确命中注册表时按命令处理。
    if (POSIX_ROOT_DIR_NAMES.has(name) && !exactPushed) return null;
    // `skill-prefix` 引擎（如 Pi）只认 `/skill:<name>`，裸名反向命中不得短路成原生透传（否则无 seed 时裸 `/foo` 被当普通文本）。
    const pushed = exactPushed ?? (aliasPushed && (name.startsWith('skill:') || !isSkillPrefixEngine) ? aliasPushed : undefined);
    const pushedForGate = exactPushed ?? aliasPushed;
    // 命中原生后置策略的已推送命令继续透传；其余来源准入且有非空正文的文件型技能/命令统一展开。
    const nativeItems = await listSlashItems(
      cwd,
      engine,
      engineCommands ? [...engineCommands] : undefined,
      undefined,
      extraRoots,
    );
    const pushedSrc = pushedForGate?.source?.trim().toLowerCase();
    const matchExact = (predicate?: (it: SlashItem) => boolean): SlashItem | undefined =>
      nativeItems.find((it) => it.name.toLowerCase() === name && (!predicate || predicate(it)));
    const matchSkillAlias = (): SlashItem | undefined =>
      nativeItems.find((it) => it.kind === 'skill' && `skill:${it.name.toLowerCase()}` === name);
    const nativeItem =
      pushedSrc === 'skill'
        ? (matchExact((it) => it.kind === 'skill') ?? matchSkillAlias() ?? matchExact())
        : pushedSrc === 'file' || pushedSrc === 'command' || pushedSrc === 'prompt' || pushedSrc === 'non-skill'
          ? (matchExact((it) => it.kind === 'command') ?? matchExact())
          : (matchExact() ?? matchSkillAlias());
    if (!nativeItem || nativeItem.kind === 'builtin') return null;
    const expandNativeFile =
      expandForFacts &&
      (delivery.kind === 'expand' || !pushed) &&
      localFileExpansionAllowed(nativeItem, engine, cwd, pushedForGate);
    if (nativeItem.kind === 'skill') {
      if (expandNativeFile) {
        const body = await safeReadCommandBody(nativeItem.path);
        if (body) return { type: 'text', text: buildSkillExpansionText(nativeItem.path, body, args) };
        if (!pushed) return null;
      }
      if (pushed) return null;
      if (capabilityOf(engine, 'nativeSkillPrompt')?.state === 'native') {
        return { type: 'skill', name: nativeItem.name, path: nativeItem.path, args };
      }
      return null;
    }
    if (nativeItem.kind === 'command') {
      if (expandNativeFile && nativeItem.path) {
        const body = await safeReadCommandBody(nativeItem.path);
        if (body) return { type: 'text', text: substituteArgs(body, args) };
        if (!pushed) return null;
      }
      if (pushed) return null;
      if (capabilityOf(engine, 'nativeSlashCommand')?.state === 'native') {
        return { type: 'command', name: nativeItem.name, args, path: nativeItem.path };
      }
      return null;
    }
    return null;
  }
  const items = await listSlashItems(cwd, engine, undefined, undefined, extraRoots);
  const canDispatchRegistryCommand =
    capabilityOf(engine, 'commandCatalog')?.state !== 'unsupported' &&
    capabilityOf(engine, 'nativeSlashCommand')?.state === 'native';
  const registryEntry = canDispatchRegistryCommand
    ? pickRegistryEntry(engineCommands, (_c, normLower) => normLower === name)
    : undefined;
  const registrySrc = registryEntry?.source?.trim().toLowerCase();
  const item =
    registrySrc === 'skill'
      ? (items.find((it) => it.name.toLowerCase() === name && it.kind === 'skill') ??
        items.find((it) => it.name.toLowerCase() === name))
      : registrySrc === 'command' || registrySrc === 'file' || registrySrc === 'prompt' || registrySrc === 'non-skill'
        ? (items.find((it) => it.name.toLowerCase() === name && it.kind === 'command') ??
          items.find((it) => it.name.toLowerCase() === name))
        : items.find((it) => it.name.toLowerCase() === name);
  // 注册表抢占：只在「本地没有同名**文件型命令**」时生效（见函数头抢占次序）。
  // **条目级例外**：`source === 'skill'` 且本地技能已通过 `listSlashItems` 可见性准入才让位；
  // 常规命令（`source` 缺省或非 `'skill'`）继续 U1 抢占，防止真实命令被本地正文劫持。
  const registryHit = !item || item.kind !== 'command' ? registryEntry : undefined;
  const registrySkillHit =
    expandForFacts && item?.kind === 'skill' && registryHit?.source?.trim().toLowerCase() === 'skill';
  if (registryHit && !registrySkillHit) {
    return { type: 'command', name: normCommandName(registryHit.name), args };
  }
  if (item) {
    if (item.kind === 'command') {
      // 有事实/seed 且来源准入：模板客户端全文展开；常规注册表命令不被同名文件顶替。
      if (expandForFacts) {
        if (item.path && localFileExpansionAllowed(item, engine, cwd, registryEntry)) {
          const body = await safeReadCommandBody(item.path);
          if (body) return { type: 'text', text: substituteArgs(body, args) };
        }
        if (registryEntry) {
          return { type: 'command', name: normCommandName(registryEntry.name), args };
        }
        return null;
      }
      // native 集 {opencode,dsh}；dsh 无本地 prompts/commands 扫描根，此分支对其不可达。
      if (capabilityOf(engine, 'nativeSlashCommand')?.state === 'native') {
        return { type: 'command', name: item.name, args, path: item.path };
      }
      const body = await safeReadCommandBody(item.path);
      return body ? { type: 'text', text: substituteArgs(body, args) } : null;
    }
    if (item.kind !== 'skill') return null;
    // 有事实/seed：技能内联**全文**（原生 promptSkill / 服务端 command 的 args 承载不了
    // 上下文；只发「读文件」指针又会让模型多一跳，用户现场正是「模型读不到」）。
    if (expandForFacts) {
      const body = await safeReadCommandBody(item.path);
      if (body) return { type: 'text', text: buildSkillExpansionText(item.path, body, args) };
      if (registryEntry) {
        return { type: 'command', name: normCommandName(registryEntry.name), args };
      }
      return null;
    }
    if ((ENGINE_MANIFESTS[engine].slashPolicy as SlashEnginePolicy).skillCommandDispatch) {
      return { type: 'command', name: item.name, args, path: item.path, skill: true };
    }
    if (capabilityOf(engine, 'nativeSkillPrompt')?.state === 'native') {
      return { type: 'skill', name: item.name, path: item.path, args };
    }
    // 无原生技能注入面（dsh）：通用激活指令 — 与 TUI 侧的斜杠展开等效
    // （模型自行读 SKILL.md）。
    return { type: 'text', text: skillReadInstruction(item.path, args) };
  }
  // 本地扫描无源文件且注册表也没有（dsh 无 prompts/commands 扫描根，菜单项即注册表项）：
  // 未命中即原样透传，不误吞用户文本。
  return null;
}

/** 读命令模板全文并剥 frontmatter（listSlashItems 只读文件头取描述，此处要全文）。
 *  导出给 OpencodeAdapter 的服务端缺项兜底展开共用。 */
export async function readCommandBody(path: string): Promise<string> {
  const raw = (await readFile(path, 'utf8')).replace(/^﻿/, '');
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
  return (fm ? raw.slice(fm[0].length) : raw).trim();
}

/** 参数代入：$ARGUMENTS 整串、$1..$9 空白分词（单遍扫描，防用户输入中的 `$1` 被二次替换）；
 *  模板无占位符且带参时追加到末尾。导出给 OpencodeAdapter 的服务端缺项兜底展开共用。 */
export function substituteArgs(body: string, args: string): string {
  const words = args ? args.split(/\s+/) : [];
  let used = false;
  let out = body.replace(/\$ARGUMENTS|\$([1-9])/g, (match, d?: string) => {
    used = true;
    if (match === '$ARGUMENTS') return args;
    return words[Number(d) - 1] ?? '';
  });
  if (!used && args) out = out ? `${out}\n\n${args}` : args;
  return out;
}

// --------------------------------------------------------------- scanners

/** 递归找含 SKILL.md 的目录（找到即停，不再下钻该 skill 包内部）。 */
async function scanSkills(root: Root): Promise<SlashItem[]> {
  const out: SlashItem[] = [];
  async function walk(dir: string, depth: number, top: boolean): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 无权限 / 竞态删除 — 静默跳过
    }
    // SKILL.md 大小写不敏感：实测存在 skill.md 小写命名（如 ~/.claude/skills/…），
    // claude/omp 引擎自身都认，严格匹配会漏扫导致徽章/去重失效。
    const skillEntry = entries.find((e) => e.isFile() && e.name.toLowerCase() === 'skill.md');
    if (skillEntry) {
      const path = join(dir, skillEntry.name);
      const meta = await parseSkillMd(path);
      out.push({
        name: meta.name ?? basename(dir),
        description: meta.description,
        kind: 'skill',
        scope: root.scope,
        engine: root.engine,
        path,
        // 无 frontmatter name（目录名兜底）— opencode 不注册此类技能（隐藏用）。
        ...(meta.name ? {} : { unnamed: true }),
      });
      return;
    }
    // kimi 根顶层平铺 .md 技能（<root>/foo.md — kimi scanner.ts 特性；深层
    //  .md 是技能负载如 references/foo.md，不是技能）。
    if (top && slashPolicyFor(root.engine)?.topLevelFlatMdSkills) {
      for (const e of entries) {
        if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
        const path = join(dir, e.name);
        const meta = await parseSkillMd(path);
        out.push({
          name: meta.name ?? e.name.replace(/\.md$/i, ''),
          description: meta.description,
          kind: 'skill',
          scope: root.scope,
          engine: root.engine,
          path,
          ...(meta.name ? {} : { unnamed: true }),
        });
      }
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      // symlink 指向目录同样下钻（托管 skill 投影 = 引擎目录里的 symlink/junction）。
      const asDir = e.isDirectory() || (e.isSymbolicLink() && statIsDir(join(dir, e.name)));
      if (!asDir) continue;
      if (SKIP_DESCEND.has(e.name)) continue;
      // 隐藏目录只下钻 codex 根的 .system（codex 内置技能缓存）；kimi 等引擎
      // 自身跳过 . 开头目录（kimi scanner），下钻会误显引擎不认的技能。
      if (e.name.startsWith('.') && e.name !== slashPolicyFor(root.engine)?.allowedHiddenSkillDir) continue;
      await walk(join(dir, e.name), depth + 1, false);
    }
  }
  if (existsSync(root.dir)) await walk(root.dir, 0, true);
  return out;
}

/** 递归扫描 **​/*.md 命令文件（子目录名拼入触发名：claude 冒号命名空间
 *  `ns:cmd`（2.1.220 实测），其余引擎路径形式 `sub/cmd`（opencode 源码
 *  configEntryNameFromPath 剥前缀后保留子路径）。 */
async function scanCommands(root: Root): Promise<SlashItem[]> {
  const out: SlashItem[] = [];
  async function walk(dir: string, rel: string[], depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const asDir = e.isDirectory() || (e.isSymbolicLink() && statIsDir(join(dir, e.name)));
      if (asDir) {
        if (e.name.startsWith('.') || depth >= MAX_DEPTH) continue;
        await walk(join(dir, e.name), [...rel, e.name], depth + 1);
        continue;
      }
      if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
      const path = join(dir, e.name);
      const parts = [...rel, e.name.replace(/\.md$/i, '')];
      out.push({
        name: parts.join(slashPolicyFor(root.engine)?.commandSeparator ?? '/'),
        description: await parseCommandDesc(path),
        kind: 'command',
        scope: root.scope,
        engine: root.engine,
        path,
      });
    }
  }
  if (existsSync(root.dir)) await walk(root.dir, [], 0);
  return out;
}

// --------------------------------------------------------------- parsers

/** SKILL.md：frontmatter 的 name / description（缺省退回目录名）。 */
async function parseSkillMd(path: string): Promise<{ name?: string; description: string }> {
  const head = await readHead(path, 8192);
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  if (!fm) return { description: '' };
  return {
    name: fmField(fm[1]!, 'name'),
    description: fmField(fm[1]!, 'description') ?? fmField(fm[1]!, 'short-description') ?? '',
  };
}

/** command md：frontmatter description 优先，否则首个有效正文行。 */
async function parseCommandDesc(path: string): Promise<string> {
  const head = await readHead(path, 4096);
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  if (fm) {
    const d = fmField(fm[1]!, 'description');
    if (d) return d;
  }
  // 去掉 frontmatter 区块后找首个有效正文行（跳过空行/标题/HTML 注释）。
  const body = fm ? head.slice(fm[0].length) : head;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('<!--')) continue;
    return oneLine(line);
  }
  return '';
}

async function readHead(path: string, cap: number): Promise<string> {
  try {
    // 容忍 UTF-8 BOM（Windows 编辑器常见，否则 frontmatter 锚定失败）。
    return (await readFile(path, 'utf8')).replace(/^﻿/, '').slice(0, cap);
  } catch {
    return '';
  }
}

/** 取 frontmatter 字段首行值（去引号、压成一行）。 */
function fmField(fm: string, key: string): string | undefined {
  const m = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(fm);
  if (!m) return undefined;
  return oneLine(m[1]!.trim().replace(/^["']|["']$/g, ''));
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, 200);
}
