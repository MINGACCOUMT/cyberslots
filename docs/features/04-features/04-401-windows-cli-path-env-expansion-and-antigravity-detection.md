# Windows CLI 路径环境变量展开与 Antigravity 官方安装目录探测

> 归属：平台叶子（`src/main/platform/processEnv.ts` / `cliExecutable.ts`）与 Antigravity 引擎定位（`src/main/engine/antigravity/resolveAntigravity.ts`）
> 相关契约：652（外部 CLI 启动解析与 shell 参数边界）
> 代码提交：`e3adb5ab`（社区 PR #38，Closes #37）+ `99316ad0`（边界收口与显式路径展开）

## 背景

Windows 11 用户报告：Antigravity CLI 已装好且 `agy --version` 输出 `1.6.1`，但 CyberSlots **设置 → 引擎 → Antigravity** 一直显示「未安装」，引擎不可用（Issue #37）。排查证据链：

1. 官方 `install.ps1` 把 `agy.exe` 装在 `%LOCALAPPDATA%\agy\bin`，并把 `%LOCALAPPDATA%\agy\bin` 以**字面量**（注册表 `REG_SZ`）写入用户 `Path`；系统构建环境块时不会自动展开，从资源管理器启动的 Electron 进程继承到的就是未展开条目。
2. 仅装 Antigravity 桌面版时，其自带 `agy` 落在 `%USERPROFILE%\.gemini\bin`，安装器不会把它加进 PATH。
3. 此前 `findAntigravityBinary()` 在 Windows 上只查 `~/.local/bin/agy.*`、`%APPDATA%\npm\agy.cmd` 与 PATH 回退：
   - `homeCandidates()` 漏掉官方安装器落点与桌面版落点（macOS 侧早已覆盖 `/Applications/Antigravity.app/...`、Homebrew 等候选，Windows 侧候选面不完整）；
   - PATH 回退 `resolveCommandOnPath('agy')` → `pathEntriesFor()` 只按 `;` 切分并 trim/去引号，不展开 `%VAR%`，字面量条目被拼成 `%LOCALAPPDATA%\agy\bin\agy.exe` 后 `statSync` 必然失败。
4. 用户显式在设置页填写的 CLI 路径同样存在平台不对称：`resolveExplicitCliTarget()` 在 POSIX 支持 `~/` 展开，Windows 却不展开 `%VAR%`。

判据：属**功能设计遗漏补齐（平台安装探测面 + Windows 环境变量展开）**——引擎定位链路本意是「找到本机已安装的 CLI」，但候选面与 PATH/显式路径解析口径未覆盖 Windows 官方安装形态；不是实现与既定设计相悖的纯代码 bug。

## 落地

### ① 公共叶子：Windows `%VAR%` 展开单一真源（`src/main/platform/processEnv.ts`）

- 新增导出 `expandWindowsEnvRefs(entry, env)`：变量名大小写不敏感；每次展开前预建一次「非空小写键 → 值」`Map`，**跳过 `undefined` / 空串 / 纯空白键**（防大小写不同的同名键里前一个空值遮蔽后一个有效值），同时消除每条 PATH 反复扫描 `Object.keys(env)` 的 O(M×N) 开销；未知/空/纯空白变量保留原文 `%VAR%`，绝不吞掉整条条目。
- `pathEntriesFor(env, platform)`：先按分隔符（win32 `;` / POSIX `:`）切分、去外层成对引号并丢弃空项，再仅在 `platform === 'win32' && raw.includes('%')` 时逐项展开；展开后再次 `cleanPathEntry` 剥离变量值可能带出的外层成对引号与空白。POSIX 上 `%` 是合法文件名字符，行为与旧版逐字节一致。
- 该叶子同时服务 `resolveCommandOnPath`（`cliExecutable.ts`）、`npmNodeModulesRoots`（`npmGlobal.ts`）、`resolveSystemNode`（`systemNode.ts`）、`resolveNpmCliJs`（`npmExecutable.ts`），因此修复对全部 8 引擎 CLI 解析、npm 全局根扫描与系统 Node 探测同时生效。

### ② 显式 CLI 路径 Windows 展开（`src/main/platform/cliExecutable.ts`）

- `resolveExplicitCliTarget()` 在 `platform === 'win32'` 且显式路径含 `%` 时复用 `expandWindowsEnvRefs()`（与 POSIX `~/` 展开对称），展开后再 `stripSurroundingQuotes()`，展开为空则返回 `undefined`；后续既有的无后缀 `.exe`/`.cmd` 补全与裸命令 PATH 解析照常生效。POSIX 分支不展开 `%`。

### ③ Antigravity Windows 候选补齐（`src/main/engine/antigravity/resolveAntigravity.ts`）

- `homeCandidates()` 在 win32 新增：
  - `%LOCALAPPDATA%\agy\bin\agy.{exe,cmd,bat}`（`LOCALAPPDATA` 缺失或空串时回退 `%USERPROFILE%\AppData\Local`）；
  - `%USERPROFILE%\.gemini\bin\agy.{exe,cmd,bat}`；
  - 保留 `%APPDATA%\npm\agy.cmd` 与 `~/.local/bin/agy.*`。
- 优先级沿用既有策略：`homeCandidates()` 命中优先于 PATH 回退；多账号隔离环境不受影响（定位走宿主 env 解析绝对路径后再以隔离 env spawn）。

### ④ 文案与测试

- `src/renderer/src/i18n/domains/settings.ts` 同步更新 `antigravityCliPathPlaceholder`（zh/en，英文无 CJK）：留空自动探测 `~/.local/bin/agy`、官方安装目录或 PATH 上的 agy。
- 测试补齐：
  - `src/main/platform/processEnv.test.ts`：`%VAR%` 大小写不敏感展开、未知变量保留原文、POSIX 不展开、`undefined`/空/空白同名键不遮蔽、变量值带外层引号、单个 `%` 不跨分号错配；
  - `src/main/platform/cliExecutable.test.ts`：Windows 显式路径 `%VAR%` 展开（含展开后引号剥离与无后缀 `.exe` 补全）、空展开回落、POSIX 显式路径不展开；
  - `src/main/engine/antigravity/resolveAntigravity.test.ts`：官方 `%LOCALAPPDATA%\agy\bin\agy.exe` 探测、PATH `%VAR%` 命中、`%USERPROFILE%\.gemini\bin\agy.exe`、`LOCALAPPDATA` 缺失/空串回退、显式路径 `%LOCALAPPDATA%` 展开；「未安装」套件环境隔离补 `LOCALAPPDATA`。

## 验证

- **定向 Vitest（按契约 417 未跑全量）**：`processEnv.test.ts` / `cliExecutable.test.ts` / `resolveAntigravity.test.ts` / `cliSpawnBoundary.test.ts` / `npmGlobal.test.ts` / `npmExecutable.test.ts` / `systemNode.test.ts` / `test/i18nParity.test.ts` / `test/i18nEnglishPurity.test.ts` 共 9 文件 **135/135** 通过。
- **静态与接缝**：`NODE_OPTIONS=--max-old-space-size=4096 npm run typecheck` 四段全通过（node / web 含全部静态守卫与 selftest / mobile / tests）；`npm run lint`、`npm run verify:artifacts`、`scripts/engine-fixture-guard.mjs`（逐提交核验 3 笔）通过；接缝包 `engine-pipeline-conformance` 13 文件 **289/289** + 4 项脚本门禁通过。
- **云端 CI（`99316ad0`，对比 `fa11d602` 基线）**：`Desktop Build` success；`platform (windows-latest / ubuntu-latest / macos-latest)` 三 OS 全部 success；`test (vitest 1/4, 3/4, 4/4)` success；`static` 仅既有基线 `engine-onboarding:guard` 失败（前 43 条检查通过）；`test (vitest 2/4)` 失败均为既有/无关用例（`DshServerHost.error` 3 条、`omp.replay` 1 条、`kimi.replay` 1 条、`race.journey` J19 超时 1 条），与本改动无关。
- **待用户实测（Windows 真机）**：在装有 `%LOCALAPPDATA%\agy\bin\agy.exe` 且用户 `Path` 含字面量 `%LOCALAPPDATA%\agy\bin` 的 Windows 机器上打开 **设置 → 引擎 → Antigravity**：CLI 路径留空应自动显示「已安装 `<版本>`」；手填 `%LOCALAPPDATA%\agy\bin\agy.exe` 或 `%LOCALAPPDATA%\agy\bin\agy` 失焦保存同样应识别为已安装。

## 关键文件

- `src/main/platform/processEnv.ts` / `processEnv.test.ts`
- `src/main/platform/cliExecutable.ts` / `cliExecutable.test.ts`
- `src/main/engine/antigravity/resolveAntigravity.ts` / `resolveAntigravity.test.ts`
- `src/renderer/src/i18n/domains/settings.ts`
