# 4.383 赛马顶部进度条等待人工确认态与定位聚焦交互

> 最后更新：2026-12-15
> 返回 [模块总表](README.md) / [按周索引](../00-changelog.md) / [功能总指引](../index.md)

## 一、背景与判据

用户反馈：赛马停在裁判（Judge）环节等待选择采纳策略时，顶部进度条第 3 步仍挂着金色公转星轨，看起来像 AI 还在全速计算；而下方决策卡与角色卡已经在等用户拍板。

判据为**功能设计遗漏（状态语义与交互补齐）**：

- 双端进度条历史上只按当前 `stage` 判断「进行中」，未消费 `awaitingDecision` / `awaitingFinalize` / 终局 `needsAttention`（未交付）等「轮到人」的权威语义位；
- 与全应用既有约定（赛马等待人工时切待操作态、不亮运行星轨）脱节；
- 进度条的「当前节点」在现场不可点，用户回看历史阶段或向下滚动看产物后，缺少一键回到待操作卡片的入口。

## 二、共享真源（`src/shared/raceViewModel.ts`）

- `resolveRaceCircuitAwaitingKind(vm)`：仅健康（无 `error` / `interrupted`）时识别等待人工关口 `decision`（`judging` 待选策略）/ `finalize`（`judging` 待批注定稿）/ `undelivered`（`done && needsAttention`）；AI 初审/出方案/修订在途与正常运行返回 `undefined`。
- `resolveRaceCircuitNodeStatus(...)`：派生节点七态 `done` / `running` / `awaiting` / `error` / `interrupted` / `looping` / `pending`；`repairing` 期间审计节点为 `looping`、执行节点为当前节点；`done && undelivered` 时末位「统计」节点为 `awaiting` 而非 `done`。
- `resolveRaceCircuitNodeAction(...)`：节点「可点性」与「点击目标」同一真源。等待人工节点在现场与回看态都返回 `{ clickable: true, kind: 'focus-awaiting', awaitingKind, nextView: null }`；回看态点击当前节点/已看节点返回 `back-to-live`；其余沿用已到达且非当前节点才可回看。

## 三、双端实现

### 桌面端

- `src/renderer/src/components/race/RaceCircuit.tsx`：消费共享状态与动作；仅 `running` 节点挂 `animate-pulse`；`awaiting` 停转、`--warn` 描边/浅底并显示呼吸 `<CircleHelp />`；`error` / `interrupted` 同样停转并静态着色；可点节点改用 `<Tip>`（等待态按关口展示具体引导文案，回看/返回当前沿用既有文案）；支持键盘 Enter / Space。
- `src/renderer/src/components/race/RaceView.tsx`：新增 `onFocusAwaiting`，点击等待节点退出只读回看并 `scrollIntoView` 定位到 `[data-race-awaiting-target]` 目标卡，同时施加 950ms 状态窗口；等待关口切换/换场自动清空。
- `src/renderer/src/components/race/JudgePanel.tsx`：`AdoptStep` / `ReviewStep` 接收 `awaitingHighlight`，为决策/定稿卡挂 `data-race-awaiting-target` 与 `.race-awaiting-flash`；`AuditCard` 的 `done` 未交付态（`canReopen || canOverrideAudit`）同样接入定位高亮。
- `src/renderer/src/styles/index.css`：新增 `.race-awaiting-flash`（900ms 琥珀色边框/外环脉冲）。

### 手机端

- `mobile/src/pages/RacePage.tsx`：移除文件内私有 `resolveStepperNodeAction`，改为消费 `@shared/raceViewModel`；进度条保持**不吸顶**；仅 `running` 节点挂载 `PlanetOrbit` 星轨；`awaiting` 节点圈内显示 `--warn` 呼吸问号并解除禁用；`error` / `interrupted` 停转并静态着色。
- `mobile/src/components/RaceDecisionCard.tsx` / `mobile/src/components/RaceAuditCard.tsx`：标记 `data-race-awaiting-target="decision" | "finalize" | "undelivered"` 并接入 `awaitingHighlight` 高亮。
- `mobile/src/styles/index.css`：同款 `.race-awaiting-flash`。

## 四、交互口径与边界

1. **视觉（1A）**：等待用户确认的节点停掉星轨/脉冲，圆圈内切换为 `--warn` 呼吸问号（与侧栏/首页 `StatusBadge` 等待语义一致），节点文字同步 `--warn`。
2. **不吸顶**：进度条保持原有页面流位置与留白，不做 sticky。
3. **覆盖流程关口**：仅覆盖 `awaitingDecision`、`awaitingFinalize`、`done && needsAttention`（未交付）；不纳入执行/审计角色工具审批 —— 执行者默认 `permissionMode: 'auto'`，只读角色走 `readOnlyMode`（`auto` 或只读 `planMode`），常规流程无人值守无需工具审批。
4. **报错/打断**：`error` 静态 `--err`、`interrupted` 静态 `--warn`，均停掉运行动效，避免「已停下还在转」。

## 五、i18n 与文案

- 桌面 `src/renderer/src/i18n/domains/race.ts` 与手机 `mobile/src/i18n/{types,zh,en}.ts` 新增 `raceCircuitAwaitingDecisionTip` / `raceCircuitAwaitingFinalizeTip` / `raceCircuitAwaitingUndeliveredTip`（中英占位符一致，英文零中文）。
- 点击等待节点会退出只读回看（与「回到当前」同语义），并把焦点滚动到对应待操作卡后短暂高亮。

## 六、验证与待实测

- 定向 Vitest 11 文件 194 例全绿：`src/shared/raceViewModel.test.ts`、`src/renderer/src/components/race/RaceCircuit.test.tsx`、`src/renderer/src/components/race/RaceView.interruptedTune.test.tsx`、`src/renderer/src/components/race/RaceView.auditCard.test.tsx`、`src/renderer/src/components/race/JudgePanel.preJudge.test.tsx`、`mobile/src/pages/RacePage.test.tsx`、`mobile/src/components/RaceDecisionCard.test.tsx`、`test/i18nParity.test.ts`、`test/i18nEnglishPurity.test.ts`、`test/parity/raceViewModelCrossEnd.test.ts`、`test/parity/raceSpecParity.test.ts`；按契约 417 **未跑全量**。
- 四端 `tsc`（node / web / mobile / tests）通过；`hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` / `interaction-state-guard` 与涉及文件 `oxlint` 通过。
- **待用户实测**：judging 待选策略/待定稿与 done 未交付时，第 3 / 6 步停转并显示呼吸问号；从历史回看或下滑后点击等待节点可回到现场并定位高亮目标卡；采纳/定稿推进后第 3 步恢复金色运行星轨/脉冲；报错或中断时节点停转。

## 七、行为口诀

**「AI 在跑才转星轨，轮到人拍板就停转亮呼吸问号；等待节点永远可点，点了就退出回看定位到那张待操作卡」**。
