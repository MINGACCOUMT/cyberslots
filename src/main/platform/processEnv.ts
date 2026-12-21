/**
 * processEnv — 主进程 PATH 条目的唯一解析叶子。
 *
 * PATH 分隔符与 Windows 的 `Path` / `PATH` 双拼写只在当前宿主上决定可执行文件
 * 查找，**不是**跨平台路径文本解析（后者归 `util/pathFlavor`）。三处消费者
 * （npmExecutable / npmGlobal / systemNode）曾各写一份 split+trim+去引号，
 * 顺序/空项/引号处理一旦漂移就会让「PATH 上实际那一份」在不同功能里指向不同
 * 文件。这里只保留一个实现；返回值严格保持 PATH 原始顺序。
 */

function buildLowercaseEnvLookup(env: NodeJS.ProcessEnv): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (!value?.trim()) continue;
    const lower = key.toLowerCase();
    if (!lookup.has(lower)) lookup.set(lower, value);
  }
  return lookup;
}

function expandWithLookup(entry: string, lookup: ReadonlyMap<string, string>): string {
  if (!entry.includes('%')) return entry;
  return entry.replace(/%([^%]+)%/g, (match, name: string) => lookup.get(name.toLowerCase()) ?? match);
}

function cleanPathEntry(entry: string): string {
  const trimmed = entry.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') && !trimmed.slice(1, -1).includes('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** 展开 Windows 路径/PATH 条目里的 `%VAR%` 引用（变量名不区分大小写）。
 *
 *  注册表 `Path` 不一定是 `REG_EXPAND_SZ`：安装器常把 `%LOCALAPPDATA%\agy\bin` 按
 *  字面量（`REG_SZ`）写进用户 PATH，系统构建环境块时不会展开，直接拼 `agy.exe`
 *  永远 stat 不到；用户在设置框粘贴 `%LOCALAPPDATA%\agy\bin\agy.exe` 同理。
 *  这里按传入 env 展开一次；未知/空/纯空白变量保留原文，绝不把条目吞掉。
 *  POSIX 上 `%` 是合法文件名字符，调用方应只在 win32 生效。 */
export function expandWindowsEnvRefs(entry: string, env: NodeJS.ProcessEnv): string {
  if (!entry.includes('%')) return entry;
  return expandWithLookup(entry, buildLowercaseEnvLookup(env));
}

/**
 * 按平台切分 PATH：Windows 用 `;` 且兼容 `Path` / `PATH`；POSIX 用 `:`。
 * 每项 trim 并去掉成对首尾引号（Windows 安装器常见 `"C:\Program Files\nodejs"`）；
 * 空项丢弃（POSIX `::` 的空段不代表可执行目录）。Windows 条目额外展开 `%VAR%`
 * 引用（见 {@link expandWindowsEnvRefs}）并在展开后再次剥离外层成对引号与空白。
 */
export function pathEntriesFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.Path ?? env.PATH ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const entries = raw
    .split(delimiter)
    .map(cleanPathEntry)
    .filter(Boolean);
  if (platform !== 'win32' || !raw.includes('%')) return entries;
  const lookup = buildLowercaseEnvLookup(env);
  return entries
    .map((entry) => cleanPathEntry(expandWithLookup(entry, lookup)))
    .filter(Boolean);
}
