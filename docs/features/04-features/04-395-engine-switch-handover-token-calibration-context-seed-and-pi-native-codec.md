# 4.395 切引擎交接 token 估算校准、contextSeed 外置落盘与 Pi 原生交接

> 代码提交 `625fdb57` / `a3b2e80b`。

## 背景与判据

用户反馈：Antigravity（1M 窗口）会话切到 Pi（1M 窗口）时「几乎每次都报『无法整体交接历史』」，截图里两端都是 1M 上下文却判超窗。

核实结论：不是真的超窗，而是**四层原因叠加**：

1. **文本种子通道把「字符数」直接当 token 用**（1:1 估算，对英文代码/输出虚高约 2.5–3 倍），且**窗口 token 闸与物理字符闸单位混用** —— 真正拦截的是 `textSeedFits` 直接拿字符数和 `window × 0.75` 比大小；`handoverSeedBudget` / `replaySeedBudget` 同样把 token 窗口当字符预算。只改 `estimateSeedTokens` 并不够：弹窗会显示 ok，但照样被拦。
2. **Pi 没有原生交接 codec**（8 引擎中仅 5 家实现 `NativeCodec`），只能退回文本种子；而 Antigravity 单轮 `read_file` / `execute` 输出体量大，正常 3–4 轮就撞 75 万字符线。
3. **`sessions.json` 被未消费的 `contextSeed` 撑到 6.1 MB**（59 条种子占约 72%），每次 200ms 防抖全量写盘都在重复序列化数 MB 种子。
4. 长对话还有 `estTokens` 字段语义混杂（文本档存字符、原生档存 token，弹窗一律按「字符」展示）与文档提取后未复闸等隐患。

判据为**功能设计遗漏补齐 + 纯代码缺陷（估算单位混用）**：交接估算口径缺统一真源与双闸分离，`pi` 缺原生交接格式，种子持久化没有外置通道。

> 按审核结论**明确排除**：不做重复 `read_file` 去重（同文件多次读取无一组逐字节相同，去重会丢信息）；不删工具输出 4 空格缩进（它是「对话结构行」与「工具输出正文」的唯一边界）；不基于本地文件实现 Antigravity `compactionReader`（`transcript_full.jsonl` 是滚动窗口且 brain 目录会被清理，无可靠数据源）。

## 1. 文本种子通道：内容密度 token 估算 + 双闸分离

- **单一估算真源**（`src/shared/seedTokens.ts`，新增 `seedTokens.test.ts`）：`countTextTokens` 按字符类别与高熵片段累加浮点值，统一取整 —
  - 常规 ASCII：`1/3.2` token/字符；
  - 非 ASCII（中文等）：`0.9` token/字符（保守）；
  - 长高熵无空白 ASCII（≥64 字符且跳变/字符类密度高：base64、压缩 JSON、长哈希）：`0.5` token/字符；
  - 短十六进制 / UUID（≥32 字符：MD5 32、UUID 36、git SHA-1 40）：同样 `0.5` token/字符；
  - 仅传字符数（无正文可检视）时退回 `1:1` 保守上界，不猜语种。
- **双闸分离**（`src/main/engine/historySeed.ts`）：
  - 窗口闸（单位恒为 token）：`估算 token ≤ window × (1 − 0.25)`；
  - 物理/协议闸（单位恒为字符）：`chars ≤ handoverSinglePromptLimit ?? SEED_ABSOLUTE_MAX_CHARS(1.2M)`，Antigravity 的 `57,600` 协议硬限绝不换算成 token；
  - `textSeedFits` 双闸并发判定；`handoverSeedTokenBudget` / `handoverSeedCharLimit` / `handoverSinglePromptCharLimit` 职责分离。
- **「正文全留」按自身密度拟合**（`compactionHistory.fitHandoverHistoryForWindow`）：保留按字符裁剪的 `serializeHandoverHistory` / `serializeHistoryFitted`，但字符预算由本份种子实测密度推导（`tokenBudget × 字符数 / 估算 token`），渲染后再按 token 复核并最多收缩 4 轮；收缩按 `Math.min(charBudget, 实测长度)` 缩放避免早退；仍超则按最坏非 ASCII 权重 `0.9` 兜底钳制；`serializeHandoverHistory` 严守 `budgetChars`（含钉住压缩摘要硬截断保留 `HISTORY_SEED_CLOSER`、UTF-16 代理对安全、非钉住小余量返回空种子）。
- **历史种子瘦身**：`toolName === title` 时合并为 `· [toolKind] title`（保留 4 空格缩进）。

## 2. 后置拼接预留、复闸与赛马/Worktree/Rehome 统一

- `fitHandoverHistoryForWindow` 支持 `extraText` 预留（字符 + token 双预留），Worktree 隔离注记、赛马初始种子、Rehome 目录变更注记都在拟合前作为预留量计入，`branchSeedTokens` 由**拼接后的最终 `contextSeed`** 计算。
- 文档提取 / 未完成子代理进度回填后的**原生交接复闸**：文件级（`sessionSwitchCoordinator.forkToEngineInner`）与协议级（`sessionRehome.runPendingNativeHandover`）都按实际 `handoverForEncoding` 重算 token 并复用 `@shared/engineSwitch.fullHandoverBlocked`（含 `(0.75W, W]` 预留带与 `maxModelWindow` 自救出路判定），延迟注入成功后回写 `branchSeedTokens` 并失效 `usageSeedCache`。
- 赛马文本交接（`raceHistoryInjector`）改为复用 `fitHandoverHistoryForWindow`；`raceHandover` 的 `branchSeedTokens` 按正文估算（不再传 `.length`）。
- `sessionSwitchCoordinator.seedHistoryFor` 用 `stripPriorHistorySeed` 扣除真实尾部注记并预留；空正文（`hasHistorySeedBody` 为假）或空串种子不写盘，避免 `contextSeed: ''` 被当作墓碑语义混用。

## 3. 原生转录估算对齐六家 codec 实际编码字段

- `NativeCodec` 新增声明式 `tokenAccounting`（`src/main/engine/codec/types.ts`），零引擎字面量（过 `check-engine-literals`）：
  - `duplicateSubagentGoal`（子代理任务书同时写入注记与工具入参）；
  - `includeEditDiffArgs`（edit 入参完整写入 `diff.oldText/newText`，仅 `toolKind === 'edit'` 计入）；
  - `duplicateEditBody`（edit 命令/入参重复写入 patch/text，与配对 toolResult 形成双份）；
  - `includeThinking`（`thinking` 作为 reasoning 内容块写入）；
  - `includeDualTextAndPatch`（`toolResultBody` 在 text 与 patch 不同时同时保留两段，**缺省 true**）。
- `estimateNativeTranscriptTokens` 同步：用户消息改走 `userMessageTextWithSelections` 计入完整选区信封；`outTokens` 用 `patch.trim() ? patch : text` 修复 `"" ?? text` 吞掉正文；子代理卡结果同样计入 `text + patch` 双留量。
- `piCodec` 声明三项（`duplicateSubagentGoal` / `includeEditDiffArgs` / `includeDualTextAndPatch`）；`ompCodec` 修复空串/纯空白 `patch` 回落并声明 `duplicateEditBody`；允许面外的 `dsh` / `opencode` 经 `FALLBACK_TOKEN_ACCOUNTING` 兜底表对齐（`dsh` 双写任务书与 edit body、`opencode` 计入非空 `thinking`）。

## 4. `estTokens` / `overReason` 语义统一与双端文案

- `EngineSwitchPlan.estTokens` 统一为 token；新增 `overReason: 'window' | 'single-prompt-limit'` 区分「超可用窗口」与「超单次投递字符上限」。
- 桌面与手机端弹窗 / 定时代账 / i18n 全部去掉「1 字符≈1 token 保守估算」，改按 `{tokens}` 与 `{chars}` 分列（`engineSwitchOverBody` / 新增 `engineSwitchOverBodyLimit` / `engineSwitchOverKeepProseTokens` / `cronHandoverLedgerFull` / `cronHandoverLedgerKeepProse`），`cronRunSupport` 的 `full-or-fail` 报错按 `overReason` 分流。
- 旧版 1:1 落盘的 `branchSeedTokens` 在 `sessionPromptCoordinator` 做兼容（保留 `imported-unverified` 的原生上界分量 `E`）。

## 5. `contextSeed` 外置落盘（`ContextSeedStore`）

- 新增 `src/main/engine/session/contextSeedStore.ts`（及 17 例单测），把未消费的一次性 `contextSeed` 外置到 `<userDataDir>/context-seeds/<stem>.txt`：
  - 全链路 `fs/promises`（零新增同步 I/O）；非 `[A-Za-z0-9_-]` 的会话 ID 追加 8 位 SHA-256 摘要防文件名碰撞，UUID 原样保留；
  - **写序保证崩溃安全**：先原子落盘新增/变更种子 → 按最新内存重算活跃集 → 删已消费种子文件 → 原子写剥离后的 `sessions.json`；写种失败保留内联兜底，绝不静默丢种；
  - **跨重启空串墓碑**：消费删盘失败、或写 `sessions.json` 异步等待期间新消费仍留盘的条目，一律写 `contextSeed: ''` 墓碑，冷启水合禁止复活并补删遗留 `.txt`；写后同轮补删并仅在新失败时补写 JSON；
  - **水合失败重试与冷启闸**：单文件读失败登记 `failedHydrates`，目录读失败登记 `hydrateDirError`；`withReady(fn, { sessionId, strict })` 常态同步直调（零额外 microtask），失败时重试一次、`strict` 仍失败即阻断；延迟重试走 `serializeIo` 串行化且禁删孤儿与在途 `.tmp-*`；
  - `SessionManager` 的 `prompt` / `fork` / `forkToEngine` / `seedHistoryFor` / `undoToMessage` / `prepareCwdRehome` / `worktreeBranch*` / `ensureRuntime` / `warmUp` / `delete` 全部经 `withReady` 收口；首轮成功消费种子后立即 `persistMetasNow()` 并清防抖计时器，消除 200ms 崩溃复活窗口。
- 实测：本机真实 `sessions.json` 隔离副本外置后 `6,110,077 B → 483,703 B`（**-92.1%**），`59/59` 条内联种子 100% 无损回读。

## 6. `piNativeCodec` 与 `piJsonlShared` 共享核心

- 抽出零 IO 共享核心 `src/main/engine/codec/piJsonlShared.ts`，`ompCodec.ts` 重构复用（15 个导出符号与行形状与 `HEAD` 逐项等价，新增 8-hex 行 `id` 局部去重防撞链），新增 `piCodec.ts`：
  - Pi v3 JSONL（`session` 头 + `parentId` 链），落盘 `<userDataDir>/pi-sessions/<stamp>_<uuidv7>.jsonl`，`resumeTargetFromPath: true` 由 Pi `--session <绝对路径>` 直接恢复；
  - 图片内联 base64（上限 `PI_MAX_IMAGES`，超出退化路径文本并计数）；不写 `system` / `model_change` / `thinking_level_change`；
  - 工具严格收敛到 Pi 默认四件套：`read` / `write` / `edit` / `bash` —— 编辑类一律走只读 `bash`（`git diff -- <path>`），变更正文由配对 `toolResult` 唯一承载（第 8 节）；仅 `oldText` / `newText` 皆空且无原始 `patch` 的空内容新建保留 `write`（`content: ''`，零载荷膨胀）；无 `locations` 搜索映射 `rg "<pattern>"`；
  - 子代理卡降级为 `custom_message` 注记 + `bash` 打印任务书命令（不伪造不存在的 `task` 工具名），结果走配对 `toolResult` 全文。
- 插件装配：`pi.plugin.ts` 注册 `nativeCodec: piNativeCodec` 与 `compactionReader: readPiCompaction`。

## 7. Pi 压缩读取与数据目录迁移

- `compactionReaders.ts` 抽出 `readPiFamilyCompactionFile`（Pi / OMP 共用），新增 `activePiFamilyBranch` 沿活跃叶节点 `parentId` 链回溯：跳过 `session` / `title` 槽行与无 `parentId` 的非树辅助行、尊重 `activeLeafId`、兼容 `parentId: null` 根分叉与无 `parentId` 简化样本；`readOmpCompaction` 保持异常安全回落 `undefined`。
- `pathRebase.ts` / `dataDir.ts` 数据目录迁移：
  - 递归扫描 `pi-sessions/**/*.jsonl`（`withFileTypes`，跳过 symlink），原子改写首行 `session.cwd`，仅把「首行合法且已完成对齐」的文件记入 `verifiedPiSessionFiles` 白名单；
  - `rebaseSessionMetas` 仅对白名单内的 Pi 文件会话联动改写 `engineSessionCwd`，并同步改写 `engineSessionId` / `forkPendingFromId`；未验证的 Pi 会话与非 Pi 外部存储引擎（`omp` / `dsh` / `opencode` / `antigravity`）保持旧 `engineSessionCwd`，由 `cwdBoundResumeBlocked` 阻断误在旧目录运行。

## 8. 编辑改动紧凑 unified diff 合成与如实披露

前 7 节的 token 口径修好后仍有一类体积虚膨：编辑类工具卡在 IR 里常**只有 `content.diff`（`oldText` / `newText` 前后快照）没有 `content.patch`**（Claude / Kimi / OMP / Pi / DSH 常见形态，真实语料 768 条非 diff-only）。文本种子与原生转录都只读 `text` / `patch`，于是这批改动在交接里只剩「Edited xxx」短标签（信息丢失）；唯一「补全」办法是把整文件前后快照塞进入参，单行改动虚膨数十至上百倍 —— 1M 窗口照样被撑爆，Pi 还会因统一 hunk 不满足 `editSchema`（唯一匹配 / 非重叠 / 非空 `oldText`）而报错。

- **派生单一真源**：新增 `src/main/engine/codec/handoverDiff.ts` —— `synthesizeHandoverDiff` 由前后快照合成标准 unified diff（3 行上下文，`--- a/<path>` / `+++ b/<path>` 与 `diff.path` 一致），无差异返回 `undefined`；`countSynthesizedHandoverDiffs` 供原生通道统计「有紧凑 diff 的编辑卡数」。原始 `content.patch` 永远优先，不做二次合成。
- **熔断（P1 审核结论）**：编辑距离上限 1,000 行、单次墙钟 60ms、格式化输出上限 16,000 字符；行数与字符前置预检挡住超大输入（含 300KB 单行 minified 绕过行数闸的情形），超限回落「前后各 3,000 字符摘录」而非整文件快照。2,200 行整篇重写用例实测 1,422ms → **31ms**。
- **正文取用单一真源**：`src/main/engine/codec/nativeShared.ts` 新增 `toolResultParts`（原始 `patch` 优先 → 缺 patch 且有 `diff` 时派生紧凑 diff → 并列保留 `text`），`toolResultBody` / `estimateNativeTranscriptTokens` / `historySeed` / `compactionHistory` 全部经它取正文，严禁各自读 `content.text` / `content.patch` 另立口径。
- **文本种子**：`historySeed.resolveSeedToolOutput`（同一局部缓存供 `seedLine` / `renderTurn` / `cutoffByGreedy` / 量尺共用），`SeedStats.compactedDiffOutputs` 统计实际渲染出来的合成卡数；`serializeHistoryFitted` 的量尺与产出共享同一 `Map` 缓存，避免重复合成与「量尺与产出两套算法」漂移。
- **原生交接与回执**：原生成功路径用 `countSynthesizedHandoverDiffs(handoverForEncoding)` 同步披露；`compactedDiffOutputs` 贯通 `EngineHandoverReceipt` / `RaceHandoverReceipt` / `CronRunItem` 与 `raceHandoverReceipt`（0 时显式置 `undefined`，防陈旧值残留）。
- **Pi 工具入参**：编辑类（有原始 patch / 可派生 diff / 残缺 diff）统一映射只读 `bash` `git diff -- <path>`，变更正文只落配对 `toolResult`；`piNativeCodec.tokenAccounting.includeEditDiffArgs` 随之删除（不再有整文件入参载荷）。
- **披露文案（双端）**：`formatEngineSwitchDetail` 与 [`EngineSwitchOverDialog`](../../../src/renderer/src/components/EngineSwitchOverDialog.tsx)、移动端「正文全留」按 `rawKept = keptToolOutputs - compactedDiffOutputs` 区分「原始输出完整保留」与「N 条编辑改动压成紧凑 diff」；`rawKept === 0` / `keptToolOutputs` 缺省时不得误报「0 条原始输出」或「一条不裁」。`sessionRehome` 的两条注记（全量带入 / 意外降级回放）同步披露紧凑 diff 条数。
- **口径**：`compactedDiffOutputs` 是 `keptToolOutputs` 的**子集而非新增计数**，两者不得相加；被裁掉的卡同步从两个计数里消失。

## 回归锚点

- `src/shared/seedTokens.test.ts`：ASCII / 中文 / 高熵（base64、SHA、UUID）/ 低熵 kebab-case 与路径 / 63→64 十六进制单调性 / 仅传字符数 1:1 兜底。
- `src/main/engine/historySeed.test.ts`：双闸分离（1M 窗口 100 万 ASCII 放行、125 万字符物理闸拦、90 万纯中文窗口闸拦）、`toolName === title` 合并。
- `src/main/engine/compactionHistory.test.ts`：密度拟合与渲染后复核、钉住摘要硬截断保留 closer、非钉住小余量返回空种子、`extraText` 预留、六家原生方言 `tokenAccounting`（text+patch、大选区信封、omp/dsh 双写、opencode reasoning）。
- `src/main/engine/session/contextSeedStore.test.ts`（17 例）：外置 / 旧内联透明迁移 / 冷启孤儿与 `.tmp-*` 清理 / 写序崩溃安全 / 跨重启墓碑 / 水合失败重试与 `strict` 阻断 / 延迟重试不误删新种 / 三会话并发消费 / 写 JSON 窗口内消费。
- `src/main/engine/codec/piCodec.test.ts`：Pi v3 JSONL 链、内联 base64 图片、工具映射（write / edit / bash / rg）、分支式 JSONL 忽略废弃分支 `compaction`、行 id 唯一性、`materialize` 校验。
- `src/main/config/pathRebase.test.ts` / `src/main/config/dataDir.pathIdentity.test.ts`：Pi 会话迁移白名单、`engineSessionCwd` / `forkPendingFromId` 联动、损坏首行与非 Pi 引擎阻断。
- `src/main/engine/session/raceHistoryInjector.test.ts` / `src/main/engine/sessionRehome.test.ts` / `src/main/engine/SessionManager.engineSwitch.test.ts` 等：赛马初始种子校准、延迟注入复闸与 token 回写、双端文案与 `overReason`。
- `src/main/engine/codec/handoverDiff.test.ts`：仅 diff 派生、原始 patch 优先、前后相同不合成、纯增/删 hunk 头（`@@ -0,0 +1,1 @@` / `@@ -1,1 +0,0 @@`）、2,200 行整篇重写与 300KB 单行的熔断回落。
- `src/main/engine/codec/nativeShared.test.ts`：`toolResultParts` 四态（仅 diff / diff+text / diff+原始 patch / 前后相同）与 `toolResultBody` 同源。
- `src/main/engine/historySeed.test.ts`：`compactedDiffOutputs` 计数、diff+text 并列、原始 patch 优先、fit 贪心与量尺一致、裁剪后计数同步递减。
- `src/main/engine/sessionRehome.test.ts` / `src/shared/engineSwitch.test.ts` / `src/renderer/src/components/EngineSwitchOverDialog.test.tsx`：全量/降级注记与双端文案的混合与纯 diff 两种口径，`rawKept === 0` 不误报。

## 验证与待实测

- **定向单测**：34 个关联测试文件 **697/697 例全绿**（另补跑 `contextSeedStore.test.ts` 17/17、`dataDir.pathIdentity.test.ts` 15/15、`compactionHistory.test.ts` 23/23、`sessionRehome.test.ts` 12/12），按契约 417 **未跑全量** `npm run test:full`。
- **静态门禁**：`NODE_OPTIONS=--max-old-space-size=4096 npm run typecheck` 四段（含 `hooks-guard` / `check-reuse` / `check-engine-literals` / `ui-guard` / `arch-budget-guard` / `perf-hygiene-guard` / `contract-verify` 等全部静态与治理守卫）exit 0；`npm run lint` 通过（违规 89 / 基线 105，0 新增）。
- **真机数据 / 协议探针**：本机真实会话 `8cbf455f` 文本种子通道 `estTokens 353,939`（1M 窗口 **35.4%**，改造前误判 102% `over`）；原生通道 `estTokens 339,130`（**33.9%**），真实 Pi CLI 1.10.0 RPC 零 `stderr` 恢复 465 条历史、发出 467 条线缆消息，工具名全部落在 `['read', 'bash', 'edit']`；`sessions.json` 外置实测体积 -92.1%。
- **紧凑 diff 轮次**：12 个受影响测试文件 **273/273** 全绿（含 `handoverDiff.test.ts` 2,200 行整篇重写与 300KB 单行场景，整文件耗时 **31ms**）；`typecheck:node` / web `tsc` / `typecheck:mobile` 全通过；按契约 417 **未跑全量**。
- **待用户实测**：
  1. 打开任意 3–4 轮 Antigravity 会话切到 Pi（1M）→ 期望不弹超窗框直接原生无损切换，首条消息正常续聊、无 tool schema 报错；
  2. 同一会话切到 `kimi`（1M）或更小窗口模型 → 期望 1M 下不误报超窗，窄窗触发弹窗时按 token 与物理上限清晰区分；
  3. 触发一次会话保存后确认 `sessions.json` 瘦身至百 KB 级、`context-seeds/` 出现对应 `.txt`，重启发首条消息正常携带交接历史且发完自动清理该 `.txt`。
  4. 含大量编辑类工具调用的长会话切换引擎 → 期望分割线/回执/「正文全留」弹窗出现「N 条编辑改动由前后快照合成紧凑 unified diff」，切换后目标引擎能读到具体改动行（不再只有「Edited xxx」）；切到 Pi 时期望无 `editSchema` 报错。
