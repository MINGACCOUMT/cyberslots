# 赛马 / XAgent / 原生子代理变更统一归并、实时仲裁与双端刷新闭环

> 2026-12-16 · 归属模块：变更归属与归并（`src/shared/sessionPolicy.ts` / `src/main/engine/**` / `src/main/engine/session/**` / `src/main/race/**` / `src/main/xagent/**` / 双端刷新链路） · 相关契约：116 / 787 / 827 · 代码提交 `3176f2c2`

## 1. 背景与判据

用户反馈：赛马修改的代码没有落到主对话的文件变更条里；引擎原生 Subagent（前台与后台）和跨引擎 XAgent 的改动同样没有稳定进入主对话变更清单。现场排查发现这是一组**功能设计遗漏**（不是单点纯代码 bug）：

- 变更挂接只规划了赛马 Builder 的一条手动调用路径（`RaceManager.linkBuilderToHost` / `backfillBuilderLinks`），XAgent 运行中未挂接、重启清理前漏吸纳，普通会话与派生会话的生命周期没有统一归属层；
- 跨会话归属仲裁把「同家族成员」（宿主 ↔ 赛马 Builder ↔ XAgent）当成「他方会话」互相压制，且 `linked` 只展开 1 层，`宿主 → Builder → XAgent` 多层派生丢账；
- 实时回合扫描先判 `windowOfOther` 再认具名路径，无关并发会话的 shell 窗口会直接压制具名写入；陈旧 `ledgeredByOther` 又会永久挡死后续修改；
- Shell / Python / Node / Heredoc 具名写路径提取存在盲区，原生 Subagent 归因未消费结构化 `locations` / `diff` / `patch` 与 PascalCase 参数键，且会与 `xagent:` 宿主镜像卡双写互抢；Codex 子线程丢弃 `fileChange`、Opencode `tool.called` 丢弃入参；后台原生子代理在主回合结束后写盘缺少归因段；
- 双端变更条刷新缺少服务端失效驱动：桌面端 `useChangedFiles` 硬耦合 `useRaceStore` 猜测刷新，移动端 `SessionPage` 完全不监听赛马与 XAgent 变更结算。

本次以「高内聚低耦合」为架构目标：**业务编排器（Race / XAgent）与引擎适配器零 Shadow Git 耦合**，变更归属收口到会话基础设施层与独立纯函数归因叶模块，失效刷新经领域事件总线统一驱动双端。

## 2. 关键实现

### 2.1 策略真源与会话基础设施层协调器（`src/shared/sessionPolicy.ts` / `src/main/engine/session/sessionChangeRollupCoordinator.ts`）

- `SessionPolicy` 新增布尔位 `changesRollupToParent`，取值 `derived && !sidechat`（与 `familyLinked` / `usageRollupExcluded` 同构）：覆盖赛马全部角色与 XAgent 派生会话，排除普通会话、用户 fork / 切引擎会话与只读 `sidechat`。
- 新建 `SessionChangeRollupCoordinator`，不依赖 `RaceManager` / `XAgentService`，只消费策略与父会话有效工作区根：
  - **自动挂接**：新会话创建、启动加载、`changesList` 与历史回填后幂等执行 `changes.link(parentId, childId, child.cwd)`；要求子会话 `cwd` 命中父会话 `effectiveWorkspaceRoots`（多根兼容，独立 worktree 目录天然不命中）。
  - **删除前等稳吸纳**：`SessionLifecycleOpsCoordinator.delete()` 在 `close()` / `sessions.delete` / `changes.clear` **之前**调用 `absorbDerivedBeforeDelete()` —— 循环等待 `scanSettle` 链落定（防止先 `close` 丢弃在途待扫回合），再幂等 `changes.absorb(parentId, childId, cwd)` 物理合并台账并移除旧 `link`。
  - **家族根解析**：`resolveChangeFamilyRoot(sessionId)` 沿满足 `changesRollupToParent` 的 `parentId` 链向上追溯顶层宿主（`visited` 防环），经 `sessionCoordinatorAssembly` 以窄回调注入 `ChangeTracker.changeFamilyRootFor`，避免循环依赖。
  - **失效上卷节流**：`ChangeTracker` 台账可见变化回调进入协调器，上卷到家族根后按 250ms 尾沿节流合并发布 `session.changesInvalidated`。
- `linkChanges` 扩展为匹配 `effectiveWorkspaceRoots`（与 `absorbChanges` 同口径），warn 文案从 `race builder` 泛化为 `derived session`。
- **清退业务层侵入**：移除 `RaceManager.linkBuilderToHost` / `backfillBuilderLinks` 与 `SessionCommandPort.linkChanges`；移除 `ChildRunner.finalizeTerminalRun` 的手动 `absorbChanges` / `linkChanges` 分支并精简 `XAgentSessionPort` / `sessionPortImpl`；`closeAndDeleteDerived` 直接走 `sessions.delete()`（由删除链路统一吸纳）。

### 2.2 纯函数仲裁叶模块（`src/main/engine/changeTrackerClaimArbiter.ts`）

集中承载三类零 I/O 纯逻辑，避免继续膨胀 `changeTracker.ts` / `changeTrackerAttribution.ts`：

- **同家族单一口径**：`isOtherChangeSession(selfId, candidateId, familyRootFor, isSessionArchived)` 比较双方家族根，同家族不算他方、已归档会话不算活跃他方；`countActiveFamilyMembers` 按家族去重计数（`sessions` 角标不再把宿主 + Builder + XAgent 误报成多会话）。`changeTrackerAttribution` / `changeTrackerHistorical` / `changeTrackerList` / `changeTrackerUndo` 全部复用该判据。
- **实时回合末扫描仲裁** `arbitrateTurnScanCandidate`（接入 `changeTrackerTurnScan.ts`）：
  1. **E2 编辑直报**（`pending.files`）最高优先级晋升 E2；
  2. **工具级强 E3**：命中某工具 `shellNamedByTool[toolKey]` 且磁盘 `mtime`/`ctime` 落在「该工具窗口起始 → 本回合结束前最晚写窗口末沿」内，唯一约束是非同家族 `!claimedByOther` —— 不受无关并发会话 `windowOfOther` 压制，且允许突破未归档老会话的陈旧 `ledgeredByOther` 卡死，生成正式 `TurnRecord`；
  3. **整回合聚合具名 E3**（未对上具体工具键）：命中 `shellNamed` 且时间落入本回合工具窗口，继续避让 `claimedByOther` / `ledgeredByOther` / `windowOfOther`；
  4. **未具名 E4**：维持原压制规则，只进 `suspectTurns` / `auditTurns`，绝不进主清单与回退轨。
  - **红线保持**：E2 回执失配降级 `keepAsE3` 继续要求 `!windowOfOther && !claimedByOther && !ledgeredByOther`；离线历史补账 `executeNoteShellEvidence` 继续严格要求 `!ledgeredByOther && !claimedByOther`（仅受益于同家族免互斥，不绕过非同家族老会话台账）；`changeTrackerUndo` 对 `!eventful && ledgeredOther` 默认转 `conflicts` 的 fail-closed 守卫不变。
- **递归 `linked` 子图** `collectLinkedDescendants(hostSessionId, getLinked)`：BFS + `visited` 展开任意深度派生链；`ChangeTracker` 暴露只读 `linkedSessionIds(hostId)`，统一替换 `changeTracker` / `changeTrackerList` / `fileMutationRisk` 中的 1 层遍历，打通 `listMerged` / `diffMerged` / `resolveOwner` / `rootFor` / `runAcceptMerged` / `runRevertMerged` / `touchedPathsFor` / `baselineGitHeadFor` / `baselineGitHeadsFor`。
- **空闲历史补账级联**：`changesList` 在宿主 `idle` 补账后，遍历 `linkedSessionIds(sessionId)`，对状态 `idle`、cwd 命中宿主有效工作区根且本进程未补过的派生会话复用既有 `recoverHistoricalChanges`（单飞、代次校验、耗时日志）。

### 2.3 具名写路径提取补齐（`src/main/engine/fileMutationRiskPaths.ts` / `fileMutationRisk.ts`）

- **按解释器分流 Heredoc**：`stripNonShellHeredocBodies` 在 shell 重定向/分词前剥离 `cat` / `python` / `python3` / `node` 等非 shell 解释器的引号 heredoc 正文，保留首行重定向目标（`cat > target.ts <<'EOF'`），正文仍送 `pythonNamedPaths` / `nodeNamedPaths`；`bash` / `sh` / `zsh` heredoc 保持原 shell 切词。
- **`pythonNamedPaths` 扩展**：识别 `var = Path('...')` / `pathlib.Path('...')` 变量绑定到 `write_text` / `write_bytes` / `unlink` / `open(var, 'w'|'a'|'x')`，补齐 `Path('dir') / 'file'` 拼接、单行分号语句、`with open(..., 'w')` 与循环体内写调用；`pythonWritesVariable` 增补 `write_bytes`。
- **新增 `nodeNamedPaths`**：识别 `node -e` / heredoc 中的 `fs.writeFileSync` / `writeFileSync` / `fs.promises.writeFile` / `writeFile` / `appendFileSync` / `rmSync` / `unlinkSync` / `renameSync`（含简单字符串变量绑定）。
- 只认显式写 / 删 / 改名调用，不误纳 `read_text()` / `cat` 读路径。

### 2.4 原生 Subagent 归因闭环（`fileMutationRisk.ts` / `codex/**` / `opencode/**` / `sessionEventHandlers.ts`）

- **`withSubagentAttribution`**：`toolCallId` 为 `xagent:` 前缀的宿主镜像卡直接返回 `[event]`，由子会话自身台账经挂接/吸纳作为唯一真源，杜绝父子双写互抢；优先消费 `SubagentTranscriptEntry` 自带结构化 `locations` / `diff` / `patch`；扩展跨引擎参数键白名单（路径增 `Path` / `TargetFile` / `target_file` / `AbsolutePath` / `file` / `filename`，编辑内容增 `Target` / `Replacement` / `Content` / `CodeContent`，命令增 `CommandLine` / `cmd`）。
- **Codex 子线程**：`decodeCodexFileChangePayload` 统一提取 `fileChange` 的路径 / diff / patch / changeKind / additions / deletions；`inbound` 解码子线程 `item.started.fileChange` 与 `item.completed.fileChange`，`codexSubagents` 推入子代理流（`toolKind: 'edit'`）并支持 `patchTool` 原位补全。
- **Opencode 子代理**：修复 `session.tool.called` 分支，向 `patchTool(callId, ...)` 真实补写 `toolName` / `text` / `toolKind` 与 `input: te.serializedInput`，替换空对象 `{}`。
- **后台原生子代理跨回合归因段**：`sessionEventHandlers` 在主回合结束（`!turnOpen`）但仍有后台任务（`deferredCompletion` 或 `bgAlive + bgPending > 0`）且收到非 `xagent:` 原生子代理写信号时，惰性调用 `changes.beginBackgroundAttribution`（复用 `PendingTurn` + `scanSettle` 串行链）；`closeBackgroundChangeSegment` 在 `background.status(0,0)`、后台延后收口、下一条用户回合 `turn.started`、`reconcileEngineExited` / `onBackgroundCleared` 与 `closeSession` 全出口强制闭合，严禁悬空吸纳他方改动。无子转录工具的非只读 `task` 卡终态补记自身执行时间窗供审计轨兜底。

### 2.5 基于 DomainEventBus 的双端统一刷新闭环

- 领域事件：`SessionDomainEventPort` / `DomainEventBus` 新增 `session.changesInvalidated { sessionId }`；`ChangeTracker` 在 `scanTurnEnd` 落账、`noteEdit`、`link` / `absorb` / `accept` / `revert` / `undoRevert` 等台账可见变化处回调上卷。
- **桌面端**：`DesktopShellSubscriber` 订阅后经 `IPC.sessionChangesInvalidated`（`session:changes-invalidated`）下发；`preload` 暴露 `onSessionChangesInvalidated`；`chatStoreCatalogInit` 直接调用既有 `refreshSessionChanges(sessionId)`（契约 116 单一入口）；`useChangedFiles` 移除对 `useRaceStore` 的全部订阅与依赖。
- **移动端**：`RemoteProjectionSubscriber` 按远程可见性推送 `session.changesInvalidated`（`REMOTE_EVENT_CONTRACTS` 登记 `broadcast` / `invalidation` / `store` / `entity-latest` 回放策略）；`remoteStoreEvents` 保持事件面注册；`SessionPage` 订阅当前会话事件并递增既有 `changesExternalTick` 触发单拍重拉。

## 3. 涉及文件

- 共享层：`src/shared/sessionPolicy.ts`、`src/shared/sessionPolicy.test.ts`、`src/shared/ipc.ts`、`src/shared/remoteEventContracts.ts`、`src/shared/remoteEventContracts.test.ts`
- 会话基础设施层：`src/main/engine/session/sessionChangeRollupCoordinator.ts`、`sessionCoordinatorAssembly.ts`、`sessionLifecycleOpsCoordinator.ts`、`sessionEventHandlers.ts`、`sessionEventRouter.ts`、`sessionRouterTypes.ts`、`domainEventPort.ts`
- 归因核：`src/main/engine/changeTrackerClaimArbiter.ts`、`changeTracker.ts`、`changeTrackerTurnScan.ts`、`changeTrackerAttribution.ts`、`changeTrackerHistorical.ts`、`changeTrackerList.ts`、`changeTrackerUndo.ts`、`changeTrackerTypes.ts`、`fileMutationRisk.ts`、`fileMutationRiskPaths.ts`
- 业务层去耦合：`src/main/race/RaceManager.ts`、`src/main/app/sessionPort.ts`、`src/main/xagent/ChildRunner.ts`、`src/main/xagent/ports.ts`、`src/main/xagent/sessionPortImpl.ts`
- 引擎子代理转录：`src/main/engine/codex/dialect/inbound.ts`、`src/main/engine/codex/codexSubagents.ts`、`src/main/engine/opencode/opencodeSubagents.ts`
- 领域总线与双端：`src/main/app/domainEventBus.ts`、`src/main/app/DesktopShellSubscriber.ts`、`src/main/remote/RemoteProjectionSubscriber.ts`、`src/preload/index.ts`、`src/renderer/src/store/chatStoreCatalogInit.ts`、`src/renderer/src/components/workspace/useChangedFiles.ts`、`mobile/src/pages/SessionPage.tsx`、`mobile/src/store/remoteStoreEvents.ts`
- 回归测试：`src/main/engine/changeTrackerClaimArbiter.test.ts`、`src/main/engine/session/sessionChangeRollupCoordinator.test.ts`、`src/main/engine/changeTracker.attributionRaces.test.ts`、`src/main/engine/fileMutationRisk.test.ts`、`src/main/engine/session/sessionLifecycleOpsCoordinator.changes.test.ts`、`src/main/engine/codex/codexSubagents.test.ts`、`src/main/engine/opencode/opencodeSubagents.test.ts`、`src/renderer/src/components/workspace/useChangedFiles.test.tsx`、`src/main/xagent/XAgentService.test.ts`、`src/shared/sessionPolicy.test.ts`、`src/shared/remoteEventContracts.test.ts`

## 4. 验证与验收

- **定向单测（按契约 417 未跑全量）**：14 个受影响测试文件 **377 例全绿** —— 新增仲裁/归并/双端刷新/子代理回归共 11 文件 224 例（`changeTrackerClaimArbiter` / `changeTracker.attributionRaces` / `fileMutationRisk` / `sessionChangeRollupCoordinator` / `sessionLifecycleOpsCoordinator.changes` / `codexSubagents` / `opencodeSubagents` / `useChangedFiles` / `sessionPolicy` / `remoteEventContracts` / `XAgentService`），外加 `changeTracker.test.ts` / `changeTracker.historicalRecovery.test.ts` / `SessionManager.changesDigest.test.ts` 3 文件 153 例（含 E2 回执失配 `keepAsE3` 严格避让、离线补账避让与回退 fail-closed 锚点）。
- **静态检查**：`npm run typecheck`（node / web 含全套静态守卫 / mobile / tests）四段通过；`npm run lint` 通过（违规 90 / 基线 105，零新增）；`node scripts/arch-budget-guard.mjs` 0 违规（新逻辑落在独立叶模块 `changeTrackerClaimArbiter.ts` 与 `fileMutationRiskPaths.ts`）。
- **待用户实测**：
  1. **历史赛马自愈**：升级重启后打开原会话「各个agent的sidechat如何限制只读？」，无需重跑赛马，主对话底部文件变更条与右侧变更面板文件数显著大于 1（含 `sessionAccessGuard.ts`、`sessionConstraints.ts`、`kimiReadOnly.ts`、`readOnlyPolicy.test.ts` 等本次新增/独占改动文件），单文件可正常查看 Diff / 接受 / 回退。
  2. **新赛马实时归集**：在已有多个未归档会话的同仓工作区新开一场赛马（并行在另一会话跑命令行任务），Builder 通过 `bash`（含 `python3 Path.write_text` / `cat >`）修改核心老文件与新建文件；桌面与手机主对话变更条在 Builder 回合落盘后自动实时刷新出现全部改动（含高频核心文件），无关会话改动不串入。
  3. **XAgent（`shared` vs `worktree`）全生命周期**：主对话派发 `access: 'shared'` XAgent 修改文件 → 运行中完成首个写回合即在桌面/手机主对话变更条自动可见；正常结束、取消或重启应用清理后改动保留且不重复计数、可 Diff 与回退；`access: 'worktree'` XAgent 的隔离目录改动不混入宿主当前目录变更条。
  4. **原生 Subagent（前台 + 后台）**：分别用 Claude / Codex / Antigravity / Opencode 派发写代码子代理（含后台异步子代理在主回合结束后写盘），子代理改动自动落入主对话变更条并可 Diff 与回退。

> 行为口诀：**「业务层不碰 Shadow Git：派生会话按策略自动挂接、删除前先等扫尾再吸纳；同家族免互斥、具名强 E3 只避让并发认领，离线补账与回退 fail-closed 红线不动；台账可见变化经领域总线上卷宿主，双端只走统一失效入口刷新变更条」**。
