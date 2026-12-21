/**
 * processEnv — 主进程 PATH 条目的唯一解析叶子。
 *
 * PATH 分隔符与 Windows 的 `Path` / `PATH` 双拼写只在当前宿主上决定可执行文件
 * 查找，**不是**跨平台路径文本解析（后者归 `util/pathFlavor`）。三处消费者
 * （npmExecutable / npmGlobal / systemNode）曾各写一份 split+trim+去引号，
 * 顺序/空项/引号处理一旦漂移就会让「PATH 上实际那一份」在不同功能里指向不同
 * 文件。这里只保留一个实现；返回值严格保持 PATH 原始顺序。
 */

/** 展开 Windows PATH 条目里的 `%VAR%` 引用（变量名不区分大小写）。
 *
 *  注册表 `Path` 不一定是 `REG_EXPAND_SZ`：安装器常把 `%LOCALAPPDATA%\agy\bin` 按
 *  字面量（`REG_SZ`）写进用户 PATH，系统构建环境块时不会展开，直接拼 `agy.exe`
 *  永远 stat 不到。这里按传入 env 展开一次；未知/空变量保留原文，绝不把条目吞掉。
 *  POSIX 上 `%` 是合法文件名字符，只在 win32 生效。 */
function expandWindowsEnvRefs(entry: string, env: NodeJS.ProcessEnv): string {
  if (!entry.includes('%')) return entry;
  return entry.replace(/%([^%]+)%/g, (match, name: string) => {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    const value = key === undefined ? undefined : env[key];
    return value ? value : match;
  });
}

/**
 * 按平台切分 PATH：Windows 用 `;` 且兼容 `Path` / `PATH`；POSIX 用 `:`。
 * 每项 trim 并去掉成对首尾引号（Windows 安装器常见 `"C:\Program Files\nodejs"`）；
 * 空项丢弃（POSIX `::` 的空段不代表可执行目录）。Windows 条目额外展开 `%VAR%`
 * 引用（见 {@link expandWindowsEnvRefs}）。
 */
export function pathEntriesFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.Path ?? env.PATH ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  return raw
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
    .map((entry) => (platform === 'win32' ? expandWindowsEnvRefs(entry, env) : entry));
}
