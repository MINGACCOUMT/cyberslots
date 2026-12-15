# 赛马修复回环人工放行门控与先停后放交互

> 2026-12-16 · 归属模块：赛马（`src/shared/raceViewModel.ts` / `src/shared-ui/hooks/useRaceAuditOverrideController.ts` / `src/main/race/**` / 双端赛马视图） · 相关契约：825

## 1. 背景与判据

用户反馈在修复回环（`repairing`）进行中直接点人工放行时，执行者（Builder）可能仍在写盘：放行会立刻以 `supersede` 打断修复回合并把「改到一半」的工作区按 `outcome: 'overridden'` 盖章交付；此前只有异步回退 Builder 的 `revertingBuilder` 窗口暂锁放行，回环执行期间没有任何拦截，双端也缺少就地停止修复与受阻说明。

判据：**功能设计遗漏补齐 + 交互安全收口**。人工放行需要区分「Builder 活跃写盘 / 准备期 / 后台残余 / 工作区写事务」与「已停稳 / 只读复审 / 终局未交付」，受阻时既要硬门控拦住半成品交付，也要在卡片上给出可执行的停止入口与明确反馈。

## 2. 关键实现

### 2.1 共享视图门控与文案

- `@shared/raceMachine` 新增 `RACE_OVERRIDE_BLOCKED_BY_REPAIR` 错误标识；`@shared/raceViewModel.resolveRaceSurfaceActions` 输出 `stageBody.overrideBlockedReason: 'builder_running' | 'builder_preparing'`：仅在 `repairing` 阶段判定，`preparingRoles` 优先于 `starting/running`；只读复审（`auditing`）与终局未交付（`done`）不阻断。
- 共享文案收口到 `@shared/i18n/raceOverride`（受阻提示、停止修复标题、`raceOverrideBlockedRejectToast` 等），经 `@shared/i18n` 与桌面 `race.ts` 词典双端同步消费。
- 共享控制器 `@shared-ui/hooks/useRaceAuditOverrideController.ts`：受阻态首次点击不进入 3 秒红框武装，只置 `guardOpen = true`；Builder 停稳、切换 `raceId`、进入回看或终态自动收起提示并解锁；`useLayoutEffect` 同步 `latestRaceIdRef` / `contextGenRef` / `onConfirmRef`，异步回包按发起时的 `(raceId, contextGen)` 验签，防止切换赛马后迟到的拒绝回包在另一场误展开提示。

### 2.2 双端 UI（平时零噪音，点击后就地展开）

- 桌面 `RaceView.tsx`（`AuditCard`）与手机 `RaceAuditCard.tsx`：平时只保留 `aria-disabled="true"` 的灰置人工放行按钮，**不常驻警告文案**；点击受阻按钮后在卡片底部就地展开无边框提示条与「停止修复」按钮（复用 3 秒二段确认，手机端由 `RaceStageReview.tsx` 抽出的独立叶组件 `RaceStopRoleButton.tsx` 承载）；`builder_preparing` 只显示提示不渲染停止按钮；停稳后提示自动收起，放行恢复高亮并走既有 3 秒二段确认交付。
- 移动端 `remoteStore.ts` / `remoteStoreRaceM3.ts` 在 `4009` / `race_override_blocked_by_repair` / `race_invalid_state` 拒绝时先 `loadRace` 刷新权威投影，并记录 `raceOverrideLastReject` 区分「工作区写锁受阻」与常规失败；桌面 `raceStore.ts` 同样重拉 `raceGet` 并给出 `overrideRejectNotice` 反馈。

### 2.3 主进程硬门控与停止 / 取消收口

- `raceRoleSupport.overrideBlockedByRepairReason` 与共享视图同口径：`preparing` 优先；覆盖 `isRoleTurnSettling`、runner / host 后台挂起（`RaceManager.hasActiveBackgroundWork` 聚合 `bgDrainSessions` / `remoteBackgroundCounts` / `backgroundTasksSnapshot`）以及 `isWorkspaceMutationBusy`（`undoingSessions` / `worktreeOpsBusy`，不含 `compacting`）；`error/closed` 不豁免工作区写事务。`applyRaceOverrideAudit` 阻断时抛出 `RACE_OVERRIDE_BLOCKED_BY_REPAIR`，由 `raceControl.ts` 映射为 `race-invalid-state`（远端 RPC `4009`）。
- `RaceManager` 新增 `sessionStatusOf` / `isWorkspaceMutationBusy` / `hasActiveBackgroundWork` 与 `cancelTurnWait`；`RoleTurnRunner.abortRoleTurn` 纳入后台事实与 `captureCancelPromise`，普通 `user-stop` 与默认 `supersede` / `retire-session` 对 `cancelTurn` reject 即时 `.catch` 记 warn，仅 `resume` 显式等待并复查忙态；`resume` 对 `interrupted + idle + 活跃后台` 先异步取消清零再续发 prompt，未清零或取消失败则停稳不续跑。
- `RaceOrchestrator.stageAborted` 与 `raceJudgingSupport.judgingAborted` 覆盖 `building` / `auditing` / `repairing` / `judging`（含 `runRaceFuse` / `runRacePreJudge` / `runRaceRevise`），防止 `completingKeys` 窗口手动停止后阶段链继续推进或交付。

## 3. 涉及文件

- 共享层与 i18n：`src/shared/raceMachine.ts`、`src/shared/raceViewModel.ts`、`src/shared/i18n/raceOverride.ts`、`src/shared/i18n/index.ts`、`src/shared-ui/hooks/useRaceAuditOverrideController.ts`
- 主进程与 RPC：`src/main/app/sessionPort.ts`、`src/main/app/raceControl.ts`、`src/main/race/raceRoleSupport.ts`、`src/main/race/raceJudgingSupport.ts`、`src/main/race/RaceManager.ts`、`src/main/race/RoleTurnRunner.ts`、`src/main/race/RaceOrchestrator.ts`
- 桌面端：`src/renderer/src/i18n/domains/race.ts`、`src/renderer/src/store/raceStore.ts`、`src/renderer/src/components/race/RaceView.tsx`
- 移动端：`mobile/src/store/remoteStore.ts`、`mobile/src/store/remoteStoreRaceM3.ts`、`mobile/src/components/RaceStageReview.tsx`、`mobile/src/components/RaceStopRoleButton.tsx`、`mobile/src/components/RaceAuditCard.tsx`
- 回归测试：`src/shared/raceViewModel.test.ts`、`src/shared-ui/hooks/useRaceAuditOverrideController.test.tsx`、`src/main/race/RoleTurnRunner.test.ts`、`src/main/race/RaceOrchestrator.roleTune.test.ts`、`src/main/remote/rpcHandler.raceM3.test.ts`、`src/renderer/src/components/race/RaceView.auditCard.test.tsx`、`mobile/src/components/RaceAuditCard.test.tsx`、`mobile/src/store/remoteStore.raceFire.test.ts`、`test/parity/raceViewModelCrossEnd.test.ts`

## 4. 验证与验收

- **定向单测（按契约 417 未跑全量）**：20 个相关测试文件 299 例全绿（含 `RoleTurnRunner.test.ts` 13、`RaceOrchestrator.roleTune.test.ts` 38、`rpcHandler.raceM3.test.ts` 10、`RaceView.auditCard.test.tsx`、`RaceAuditCard.test.tsx`、`remoteStore.raceFire.test.ts`、`useRaceAuditOverrideController.test.tsx`、`test/scenario/race.journey.test.ts` 18、双端 parity 与 i18n 门禁）。
- **静态检查**：`oxlint` 覆盖 30 个声明文件 0 warnings / 0 errors；`tests` / `node` / `mobile` TypeScript 配置通过（`web` 仅并发会话 `bookmarks` 文件报错，本任务改动面 0 报错）；`hooks-guard`、`check-reuse`、`ui-guard`、`arch-budget-guard`、`interaction-state-guard` 与限定范围 `git diff --check` 通过。
- **独立只读复审**：Kimi XAgent（`kimi/k3.1-pro`）经 6 轮复审，最终判定 **PASS**（0 P0 / 0 P1 / 0 P2）。
- **待用户实测**：
  1. 进入修复回环且 Builder 正在执行修复时，审计卡底部只看到灰置的「人工放行 / Override」，无常驻提示行；
  2. 点击一次灰置放行按钮 —— 不出现 3 秒红框确认，而是在卡片下方就地展开提示与「停止修复」按钮；
  3. 连点两次「停止修复」（3 秒内）—— 仅 Builder 当前修复回合停下（整场赛马不中止），提示条自动收起、放行按钮恢复可点；
  4. 在 Builder 停稳后或只读复审（`auditing`）阶段，连点两次放行 —— 正常以人工放行交付收官；
  5. 桌面端与手机端各重复 1–4；另在 Builder 仍有后台任务残余时点打断横幅「继续」，确认先安全清理再续修而不并发报错。

> 行为口诀：**「修复写盘时放行先拦住，平时不常驻提示、点了再展开停修入口；停稳才解锁，取消失败要兜底，停掉就不再续跑」**。
