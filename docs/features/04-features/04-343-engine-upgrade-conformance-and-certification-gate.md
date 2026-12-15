# 4.343 引擎升级兼容门禁与认证闸口（真实 wire 录制 / 回放 / 候选认证 / 一键只升已验证 / 失败回滚）

> 归属：引擎层（升级适配与发布闸口）· 对应总览 [index.md](../index.md) 与 [00-changelog.md](../00-changelog.md) 同日条目
> 状态：已落地并接入 CI 静态 lane；真机换版本流程待用户实测

## 背景与根因（功能设计遗漏）

每次引擎升级（kimi 2.5、antigravity 接入、omp 18.x）都要重新适配一轮，问题往往只在正式会话里被用户踩到：适配器单测把假帧喂到「事件层」就结束，没有一份**可比对的真实 wire**，也没有「这个版本到底验过没有」的发布闸口。

核对属**功能设计遗漏**：

- 只有零散适配器单测，没有「录制 → 回放 → 结构差异」的升级验证闭环；
- 升级入口直接升级到任意 latest，没有「只升已验证版本」的约束；
- 升级失败/装完版本未变时没有回滚，用户被留在半截状态；
- 门禁自身存在假绿：负锚点被算成覆盖、fixture 来源腐烂无人发现、真实扫描没进 ci-static。

## 落地

### ① 公开测试驱动 `EngineTestDriver`

`test/helpers/engineCompatibility/driver.ts`：假传输 → **真实适配器** → 真实 `foldMessages` → 真实 `ChangeTracker` → 真实 `toRemoteMessages`。只调用适配器公开方法，不碰私有字段；不伪造 `user.echo`；`dispose()` 默认先等适配器清账事件再封口，需要断言「dispose 恰好一条终态」的用例传 `{ waitForSettle: true }`（让出一轮宏任务等 prompt `finally` 落地，避免合法终态被记成 `event.after-seal`）。

### ② 真实 wire 录制器 `scripts/engine-wire-recorder.mjs`

- 6 个场景：`basic-turn / edit / question / cancel / approval / subagent`；dsh / kimi / omp 各录一份，共 **18 份脱敏 cassette + 18 份 expected**。
- Kimi 强制独立 KAP 实例（`adoptExternal:false`），读取真实凭据但**不接管在用服务**，工作区仍为临时目录；另有 `--isolated-home`。
- 脱敏保留协议关联键（`prompt_id` / `stepId` / `frameId` 等），只遮正文与路径；审批选项变体在严格边界内保真（仅 `Allow tool:` select、≤64 字符、不含路径/URL/键值分隔符）。
- 录制器按仓库纪律**不写 expected.json**，期望由人工核对真实 wire 后生成。

### ③ 回放 `test/snapshot/*.replay.test.ts`

真实适配器 + 假传输回放录制帧，断言结构与用户可见语义（不比较模型自然语言正文）。`snapshot.json` 必须带 `source` 与 `protocolGen`，`readMeta` 强制校验；`source: synthetic/derived` 不得进认证。

### ④ 结构差异报告 `scripts/engine-wire-diff.mjs`

只比**字段结构**不比脱敏值：新增/删除/类型变化/疑似搬家；`--fail-on-diff` 可作 CI 闸。升级时先跑 diff 定位字段增删挪位，再改方言层。

### ⑤ 候选版本隔离认证 `scripts/engine-doctor.mjs`

`npm run engine:doctor -- --engine <id> --candidate <bin-dir>`：把候选 bin 目录前置到 PATH，录 6 个场景，逐场景与入库基线比对，产出 `report.md/json`；默认写 `.dev/`，不覆盖 `test/snapshots`。

### ⑥ 版本认证清单与一键只升已验证

- `src/shared/engineCertification.ts`：记录有真实录制证据的版本（dsh `0.1.7-rc.2`/`0.2.2-rc.1`、kimi `2.5.0`、omp `18.14.0`）；`isVersionCertified` 对「有清单但版本未知」返回 `false`。
- `EngineCliVersionInfo/Plan` 增加 `certified`；IPC 用户升级入口传 `enforceCertification: true`，未认证目标直接返回 `uncertified` 并提示先跑 doctor；显式 `allowUncertified` 才放行。低层执行器默认不禁用，避免破坏内部调用。
- `test/engineCertification.snapshots.test.ts` 做双向校验：`recorded` 版本必须在清单内，清单版本必须有 `recorded` 夹具。

### ⑦ 升级失败自动回滚

`src/main/engine/engineCliUpdate.ts`：

- npm 形态：非 0 退出/超时且进程确实启动过、装完版本未变、升级后读不到版本 → 重装 `pkg@<精确旧版本>`（不走 `next`/dist-tag）；成功标 `rolledBack`，失败保留原 code 并带 `rollbackError`。
- self 形态：只在确认 `<target>.<from>.bak` 存在时恢复，否则如实返回 `unsupported`，不盲动。
- 取消、忙闸入队、计划阶段失败、未认证拦截：一律不回滚。

### ⑧ 门禁体系（全部接进 `run-gates` 的 `ci-static`）

| 门禁 | 作用 |
|---|---|
| `engine-compatibility-guard` | AST 扫私有旁路（`as any`/`as unknown as`/`as never`/`@ts-ignore`/私有成员下标）；三面独立基线：core（conformance）/ engine-tests（全部引擎单测）/ replay（全仓回放）；只减不增 + `--selftest` 反例 |
| `conformance-provenance` | fixture 来源保鲜：真实 `it()` 标题（注释/skip/todo 不算）、条目只增不减、label 必须真实存在 |
| `engine-coverage-truth` | 面覆盖真实性：负锚点不算 positive、knownGaps 必须有负例、跨 anchors 取证、7 面地板 |
| `engine-onboard-inventory` | 接新引擎注册面盘点棘轮（`Record<EngineId>` 文件只减不增） |
| `engine-doctor` / `engine-wire-diff` / `engine-wire-recorder` | 各自 `--selftest` 进入同一调度器 |

### ⑨ 后台场景的续跑生命周期硬门禁（2026-11-17）

旧门禁只问「后台账本是否被点亮」，不回答「续跑是否完整到齐」：`background` 夹具的完备性只在 `eval` 模式检查，日常 `replay` 放行只有首回合的残缺录制；录制等待又在「回合已全部 started/ended」时提前收尾，真实引擎的后台任务往往 1～2 秒后才触发续跑，于是正确适配器也会被截成半截证据。

- **判据单一真源（`scripts/engine-recorders/observer.mjs` 的 `backgroundContinuationProblems`）** —— 初始回合唯一且成功收尾；存在后台待接续证据与任务终态；任务明细与 `background.status` 两条账均归零（`alive/pending`）；每个回合恰好一次 `turn.started`/`turn.ended`；每个续跑（排除 compact）落在自身边界内、进入 `session.status=running`、有正文/思考/工具活动，且收尾前不得出现 `idle`；全部收尾后必须回落 `idle`。
- **录制等待随真实活动续期** —— 新增 `waitForBackgroundContinuation`：每个真实适配器事件都续 quiet 窗口，另有独立总预算；超时直接抛 `E_RECORD_FAILED` 并点名缺哪一段，不再静默截断（旧 `min(activityTimeoutMs, 60_000)` 会把长后台任务与长续跑截掉）。
- **replay 与 eval 同一门禁（`test/snapshot/kimi.replay.test.ts`）** —— 去掉 `mode === 'eval'` 特例，日常回放与候选晋级都执行完整生命周期校验，残缺夹具不再能「只进 live 不报警」。
- **自检反例（`scripts/engine-recorders/selftest.mjs`）** —— 多任务未全部结清、中间 `idle`、重复/错误终态、pending 未归零、缺续跑活动均必红，且「旧 prompt 在续跑之后才收尾」的真时序不误判（26/26）。
- **认证证据同批落地** —— `kimi@2.6.2` 14 场景经 `--promote --write` 晋级（`evidenceSha256=6dfe0a82…`），旧 `2.5.2` 全量归档、台账 live 条目覆盖全场景、清单与覆盖总表同步。详见 [04-26-kimi-kap.md](04-26-kimi-kap.md) 同日小节。

## 关键文件

- `test/helpers/engineCompatibility/driver.ts`、各引擎 driver（dsh/kimi/omp/opencode/pi/qoder）、`invariantMonitor.ts`
- `scripts/engine-wire-recorder.mjs`、`engine-wire-diff.mjs`、`engine-doctor.mjs`、`engine-compatibility-guard.mjs`、`conformance-provenance.mjs`、`engine-coverage-truth.mjs`、`engine-onboard-inventory.mjs`
- `src/shared/engineCertification.ts`、`src/main/engine/engineCliUpdate.ts`、`src/main/ipc.ts`
- `test/snapshots/{dsh,kimi,omp}/<scenario>/`、`test/snapshot/*.replay.test.ts`

## 验证（绑定终态）

- 定向联合回归（20 个 conformance 文件）：**259 通过 / 1 skip**；九引擎目录 + SessionManager 全目录：**3080 通过 / 8 skip**（唯一红为既有 `SessionManager.messageStore` 用例，非本批引入）。
- 18 份 cassette 全部录制成功，独立脱敏扫描（`/home/`、用户名、Bearer、`sk-`、Windows 用户路径）**0 命中**；`source: recorded` / `protocolGen` 全量齐备。
- `engine:compat:guard` 三面基线零新增、零旁路；`conformance-provenance` 22/22 存活；`engine-coverage-truth` 7 面；doctor / wire-diff / onboarding / recorder / `run-gates --selftest` 全部通过。
- `npm run test:full` 曾跑出 **16323 通过 / 46 失败**，失败逐类归因（嵌套仓库、其他会话 renderer/UI、既有 messageStore 用例等）；按契约 417 日常只跑定向。

## 待用户实测

- 在有新版本时跑一次 `npm run engine:doctor -- --engine <id> --candidate <dir>`，确认 report 的逐场景结构差异与「未认证」提示；
- 点引擎升级到未认证版本，期望被拒绝并提示先跑 doctor；用 `allowUncertified`（内部入口）才放行；
- 构造一次失败升级（如断电/权限拒绝），期望自动回滚到旧版本且失败卡显示 `rolledBack`。

## 行为口诀

**「先录一份真报文，再比字段不比值；候选隔离跑 doctor，未认证不许升；装坏就滚回旧版，门禁只认真扫描」**。

## 补充：npm 全局升级同 prefix 串行化与离线快照回退（2026-12-15 追加）

**背景（功能设计遗漏）**：2026-12-15 实测中，应用对共用同一 npm 全局 prefix 的 opencode / kimi / dsh / codex 并发发起升级，四个 npm 进程同时写同一全局 `node_modules`；约两分钟后全部超时/停滞。随后 dsh 自动回滚又超时（仅剩 `npm warn Unknown cli config "--allow-scripts"`），留下 Arborist reify 半拆状态 —— `@deepseek-ai/dsh` 包目录只剩 `docs/` 与 `node_modules/`，`package.json` / `lib/` / `src/` 被挪进残留临时目录（`.dsh-*`），全局 `dsh` / `dsh.cmd` / `dsh.ps1` shim 全部消失，后续 dsh 会话启动直接报 `cli.not-found`。原设计只按引擎维度互斥（不同引擎可并发），且 npm 回滚只会整包重装、无法从半拆状态离线恢复。

**落地**：

- **新增 `src/main/engine/cliUpdateNpmBackup.ts`（全异步 `node:fs/promises`，满足 `perf-hygiene` P1 规则）** ——
  - `npmPrefixLockKey` 按 `pathKeyOf` 归一（跨盘符/大小写视为同一 prefix）；`withNpmPrefixLock` 对同一 prefix 按 FIFO 异步串行，不同 prefix 仍可并发；等待锁期间通过 `aborters` 支持立即取消并抛 `NpmPrefixWaitCancelledError`，不阻塞前置任务与后续排队者；
  - `createNpmPackageBackup` 在破坏性安装前把目标包目录与关联 bin shim（含 symlink 目标、脚本内容、可执行权限位）独立复制到同文件系统备份目录，并裁剪 >24h 旧备份；`restoreNpmPackageBackup` 经同级暂存 + 原子 rename 恢复包目录与全套 shim，恢复后校验 `package.json` 版本与 shim 完整；`hasBrokenNpmInstallState` 判定缺 `package.json` / 缺 shim / 半拆残留；`cleanArboristPackageArtifacts` 清理 `.pkg-*` / `.bin-*` 临时目录。
- **升级编排（`src/main/engine/engineCliUpdate.ts`）** —— npm 形态在拿到 `plan.prefix` 后进入 `withNpmPrefixLock`，入锁后复检取消/外部实例/会话忙闸；安装前拍快照并清理陈旧 Arborist 残留；升级成功或未执行安装即取消时清理临时备份。
- **失败回退（`src/main/engine/cliUpdateExecutors.ts` / `rollbackDestructiveFailure`）** —— 优先从本次升级快照离线原子恢复并校验（零网络重装），并清理半拆残留；仅无本地快照或离线恢复失败时，才清理残留后兜底执行 `npm install <pkg>@<精确旧版本>`。
- **用户主动回退（`src/main/engine/cliUpdateRollback.ts`）** —— 同样走 `withNpmPrefixLock` 与回退前快照；回退超时、失败或回退后版本不可读且检测到半拆/缺 shim 时，自动恢复回退前版本并校验。

**回归锚点与验证**：新增 `src/main/engine/cliUpdateNpmBackup.test.ts`（8 例：同 prefix FIFO、不同 prefix 并发、等待期取消、异常释放锁、半拆+残留目录+丢 shim 离线恢复、shim 权限位、版本不符拒绝恢复、`.pkg-*` 清理）；`engineCliUpdate.test.ts` 新增 3 例（dsh+codex 同 prefix 并发严格 FIFO、排队等待锁期间取消、Arborist 半拆目录+残留临时目录+丢 shim 自动回退离线恢复且零二次 npm 调用）；`cliUpdateRollback.test.ts` 补充用户回退同 prefix 与恢复用例。定向 `cliUpdateNpmBackup.test.ts` / `cliUpdateRollback.test.ts` / `engineCliUpdate.test.ts` **3 文件 166 例全绿**；`npm run typecheck` 四段（node / web 含静态守卫 / mobile / tests）与 `perf-hygiene-guard`（含 `--selftest`）通过；按契约 417 **未跑全量**。**待用户实测**：设置页同时升级多个 npm 引擎应串行安装；升级/回退超时后原包目录与 `dsh` / `dsh.cmd` / `dsh.ps1` shim 完整可启动，且无 `.dsh-*` 残留。

**行为口诀**：**「同一个 npm prefix 一次只许一个进程动：先拍快照再安装，装坏先离线原样搬回来，没有快照才去重装」**。

## 补充：npm cache 目录解析与停滞分型诊断 + OMP 直连 0 字节连接超时重试/回退（2026-12-15 追加）

**背景（功能设计遗漏）**：用户反馈 npm 形态引擎（opencode / Kimi Code / Codex / DSH）点升级约 2 分钟必报 `npm install made no progress for 2 minutes (no output, no npm log growth); aborted. The registry mirror is likely unresponsive`。排查结论不是网络/镜像问题：`npmCacheDir()` 只读 `npm_config_cache` 环境变量、否则固定 `~/.npm`，未读取 `npm config get cache`；当用户 `.npmrc` 配置了自定义 `cache` 目录时，npm 实际把 debug 日志写到 `<cache>/_logs/*-debug-0.log`，升级流程却一直扫描 `~/.npm/_logs`，在安装持续有进度时仍被 2 分钟停滞超时误杀并触发回滚（回滚复用同一 npm 执行路径也会被同样误杀，可能留下残缺包目录与缺失 shim）。另一处：OMP 原生可续传直连下载在 0 字节阶段遇到连接超时直接失败，不重试也不回退厂商更新器，日志只有 `resumable direct download failed`（`partialBytes: 0`）缺原始错误文本，界面直接暴露 `net::ERR_CONNECTION_TIMED_OUT`。

**落地**：

- **npm cache 目录解析（`src/main/engine/cliUpdateDiscovery.ts`）** —— `npmCacheDir(prefix?)` 按 npm 自身配置优先级解析：`npm_config_cache` 环境变量（键名不区分大小写）→ `npm config get cache`（经共享 `runNpmSync` 复用同一 prefix 下的 `npm-cli.js`；成功结果按 prefix 缓存，失败 10s 短 TTL 冷却）→ 回退 `~/.npm`；兼容前导 `~` 展开并过滤 `null` / `undefined` 输出；新增 `resetNpmCacheDirCache()` 与 `npmCacheDirForProbe()`，升级入口、force 检查与回退入口同步作废缓存，改 `.npmrc` 后不必重启。
- **停滞判据与分型诊断（`cliUpdateDiscovery.ts` / `cliUpdateExecutors.ts` / `engineCliUpdateParsers.ts` / `cliUpdateState.ts`）** —— `newestNpmDebugLog(sinceMs, cacheDir, diagOut?)` 识别 `*-debug-\d+\.log` 并区分 `logs-dir-missing`（`_logs` 不存在）/ `logs-dir-unreadable`（目录不可读）/ `no-debug-log`（目录存在但无本次运行 debug 日志）；`spawnNpmInstall` 用 `npmCacheDir(plan.prefix)` 观测日志增长（监控 15s 仍无日志即 `log.warn` 留痕，停滞时再按类型留痕）并把 `NpmLogDiag` 回传；`formatNpmTimeoutMessage` / `npmLogDiagForLog` 让超时与回滚日志/文案按真实诊断分岔，不再笼统归因 `registry mirror`。
- **回滚全覆盖（`cliUpdateExecutors.ts` / `cliUpdateRollback.ts`）** —— 自动回退 `rollbackNpmInstall` 与手动一键回退 `runEngineCliRollback` 复用同一 `spawnNpmInstall` 探测与 `formatNpmTimeoutMessage` / `npmLogDiagForLog`，自动回退停滞时也不再返回 `npm exited with code null`。
- **OMP 直连 0 字节连接超时（`cliUpdateExecutors.ts` / `engineCliUpdate.ts` / `engineCliUpdateParsers.ts`）** —— `runDirectDownload` 在 0 字节且命中连接超时（`ERR_CONNECTION_TIMED_OUT` / `ERR_TIMED_OUT` / `ETIMEDOUT` / `UND_ERR_CONNECT_TIMEOUT` / `ConnectTimeoutError`）且未取消时 `log.warn` 记录原始错误、500ms 后重试 1 次；最终失败日志 `resumable direct download failed` 补记 `error: rawErrorDetail(err)`（展开 `cause` / `AggregateError` 子错误与错误码）与第 4 参 `err`；主直连路径重试后仍 0 字节连接超时且未取消时自动回退厂商更新器（`directConnectFailure` 阻止再回跳直连防循环）；`explainDirectDownloadError` 将 `net::ERR_*`、连接超时、代理 / DNS / 连接重置、HTTP 状态码、校验失败等翻译为中英文可读提示（已有分片时保留续传提示），不再把 Chromium 原始错误码直接暴露到界面。

**回归锚点与验证**：`engineCliUpdate.test.ts` 新增 npmCacheDir 优先级 / 自定义 `.npmrc cache` 日志增长续命 / `logs-dir-missing` 与 `no-debug-log` 分型诊断 / 自动回退复用诊断 / OMP 0 字节连接超时重试与回退 / 原始错误日志与用户可读文案等用例；`cliUpdateRollback.test.ts` 补手动回退同口径用例。定向 Vitest 6 文件 **218 例全绿**（`engineCliUpdate` 149 / `cliUpdateRollback` 9 / `engineResumableDownload` 26 / `spawnProbe` 7 / `cliUpdateHistory` 8 / `engineCliUpdatePolicy` 19），`EngineCliVersionSection.test.tsx` 59 例通过；`lint` / `typecheck:tests` / `arch-budget-guard` / `check-deps` / `check-reuse` / `shell-spawn-guard` / `perf-hygiene-guard` / `contract-verify` / `hooks-guard` 通过（`typecheck:node` 本会话文件零报错，整链红项为并行会话在途文件）；按契约 417 **未跑全量**。**待用户实测**：`.npmrc` 设自定义 `cache` 后点 npm 形态引擎升级/回退，日志应写到 `<cache>/_logs` 且行内 `npm 活动` 持续增长不再 2 分钟误杀；OMP 直连遇连接超时应先自动重试一次、仍失败回退 `omp update`，两者均失败时界面为可读说明且主日志保留完整原始错误。

**行为口诀**：**「npm 日志目录跟着 npm 自己的配置走；找不到日志就照实说找不到，别甩锅给镜像；直连 0 字节超时先重试再回退厂商更新器，界面只给人话、原始错误进日志」**。
