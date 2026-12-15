# 赛马审计问题分层解析、截断元数据贯通与在途修复续跑补发

> 2026-12-15 · 归属模块：赛马（`src/shared/raceAuditParser.ts` / `src/main/race/**` / 双端赛马视图） · 相关契约：823

## 1. 背景与判据

用户反馈赛马独立审计卡头部显示「✗ 未通过 · 20 处问题」，但审计正文的「必须修复的问题」实际只有 10 个顶层问题。核查本机存量 `races.json` 后确认：

- 旧 `extractAuditIssues` 对「必须修复的问题」小节逐行扫描时先用 `trim()` 抹掉缩进，再把每个缩进子条目（`   - ...`）拆成独立问题；10 个大点 + 34 行子项被拆成 44 条，随后被 `parseAuditVerdict` 的硬编码 `slice(0, 20)` 截断为 20 条。
- 前 4 个大点刚好占满 20 条，原报告第 5–10 点（DSH fork 继承 Plan、手机 RPC 4030、移动端 Pi 状态、测试/探针证据、契约登记、scope 拆分）被完全挤出 `audit.issues`。
- 修复提示词用 `audit.issues` 重新编号为「待修复的审计问题」，执行者若严格按清单修复就会漏掉第 5–10 点；同时 `issuesTruncated` 在生产链是死参数，UI 无法区分「恰好 100 条」与「超过 100 条被截断」；旧版已向执行者发出残缺清单的在途 `repairing` 轮次，升级重启后 `resume` 只发「继续」而不会补发遗漏项；历史 `races.json` 若被直接回写纠偏又缺少 `.bak` 备份。

判据：**功能设计遗漏补齐 + 纯实现缺陷修复**。缺失的设计面包括：审计问题截断元数据与双端展示/修复提示贯通、历史审计数据结构纠偏的正式迁移与备份、在途修复轮次触发清单变化后的增量补发与崩溃窗口耐久性；纯实现缺陷面为旧解析器把缩进子条目拆散并按行硬截断 20 条。

## 2. 关键实现

### 2.1 共享解析器单一真源（`src/shared/raceAuditParser.ts`）

- 解析器下沉 `@shared/raceAuditParser`，`src/main/race/racePrompts.ts` 仅 re-export，启动迁移（`schemaVersion.ts`）、仓储（`RaceRepository.ts`）与编排器共享同一真源，满足 `check-deps` D6 边界。
- 层级折叠：按缩进层级把缩进子列表归并到父问题（`1. **标题**\n   - 子项` 只计 1 条），缩进续行拼回父条目；支持宽松空行、水平分隔线、多层引用块（`> 1. ...` / `>    - ...` 及嵌套引用）、CommonMark 4 列 Tab stop、零缩进代码围栏、缩进 ATX 子标题（如 `#### 建议`）与加粗子标签（`   - **受影响文件**：` / `   - **建议**：`）不打断父条目。
- 兼容多种小节写法：ATX / 独立加粗 / 列表加粗（含平铺混排有序与无序）/ 纯文本必改标题；无编号短加粗问题与分组标签通过前窥区分；冒号前导引语（含空行分隔）不作为问题计数；短父标题（≤4 字）带结构化子项时保留父条目；无标准小节头时兜底按顶层列表行提取。
- 去重与消歧：按「父标题 + 全部子项块」指纹去重（禁止只按父标题文本合并相同标题的不同问题）；重复父标题用子项内容消歧摘要展示。
- 截断语义：`MAX_AUDIT_ISSUES = 100`；`parseAuditVerdict` 返回 `issuesTruncated: extracted.length > MAX_AUDIT_ISSUES`（恰好 100 条不误报，101 条置位）。
- 存量纠偏：独立保留 `extractAuditIssuesLegacy` 严格复现旧扁平实现（含 `\t=1` 与 20 条硬截断）；`reconcileAuditResult` 仅在 `!passed`、存在 `body` 且现有 `issues` **精确匹配**旧扁平解析结果时替换为新层级结果；支持 `VERDICT` 行后尾注的候选截断点重放；`issuesTruncated` 与重新提取结果双向对账（陈旧 `true` 可清除）；非字符串 `body`（数字/对象/数组）受控剥离，避免单条畸形审计拖垮整份存档。`reconcileRaceGroupAudits` 统一对账 `audit`、`repairHistory[].trigger/outcome`，无变化时原引用返回。

### 2.2 `issuesTruncated` 全链路贯通

- 类型与投影：`RaceAuditResult.issuesTruncated` → reducer `audit.record` / `race.audit` 事件 → `RaceViewModel.audit` / `repairHistory` → `RemoteRaceGroup.audit` → `fallbackRemoteGroupToViewModel` → `test/raceViewModelFixture.ts`。
- 双端展示：`@shared/race.formatAuditIssueCount` 为计数单一真源（未截断显示精确数字，截断显示 `100+`），桌面 `RaceView.tsx` 与手机 `RaceAuditCard.tsx` 共用；移动端历史回看 `RaceStageReview.tsx` 同步透传 `issuesTruncated`。
- 修复提示词：`repairPrompt` / `continueRepairAfterReconcilePrompt` 在 `issuesTruncated` 时追加提醒，要求结合完整审计报告「必须修复的问题」小节处理后续条目；正文判空统一走 `hasAuditBody`（`typeof === 'string' && trim().length > 0`），桌面/手机/投影/夹具全部收口。

### 2.3 持久化迁移与备份纪律

- `SCHEMA_VERSION` 由 3 升至 4，追加 append-only `v3 → v4` 迁移 `migrateRacesAuditIssues`（`src/main/config/schemaVersion.ts`），启动迁移自动把原文件备份为 `races.json.v3.bak` 后再写新结构。
- `RaceRepository.load` 作为兜底：绕过启动迁移直载时若触发审计条目纠偏，首次 `save` 前先保留 `races.json.v<N>.bak`（已存在则不覆盖），二次载入幂等且保留待消费的续跑标志。

### 2.4 在途 `repairing` 轮次增量补发与崩溃耐久性

- `RaceRepairRound.triggerReconciledPending`：迁移或载入纠偏时，对「未结束、未表态（`decision === undefined` 且无 `endedAt`）、`builderStartedFor` 已落位」的在途修复轮次置 `true`；已结束轮次不标。
- 编排器接管持久化记录时原地对账（`reconcilePersistedGroupAuditsInPlace`），保证内存 `audit` / `repairHistory`、广播事件与后续提示词同源，避免提示词与台账账实分裂。
- `prepareRepairTurnPrompt` 在 `resuming && entry.triggerReconciledPending` 时改发 `continueRepairAfterReconcilePrompt`：要求保留已完成正确改动、不推倒重做，并一次性补交纠偏后的完整待修复清单（含完整审计报告与截断提示）。
- `repair.startTurn` 不再预清 pending；`repair.ackReconciledPrompt` 独立确认并持久化清除。`RoleTurnRunner` 仅在引擎明确受理首次原始提示词（`turn.started`、`host.prompt` 非终态 resolve 或 `succeeded` 收笔）时经 `onDispatched` / `markDispatched` 触发一次 ack；未送达拦截、旧 generation 迟到回调与普通「继续」重试不会误确认或丢标志，`repair.finishTurn` / `repair.reopen` 等清理路径兜底清除。

## 3. 涉及文件

- 共享与迁移：`src/shared/raceAuditParser.ts`、`src/shared/race.ts`、`src/shared/raceReducer.ts`、`src/shared/raceReducerSupport.ts`、`src/shared/raceViewModel.ts`、`src/shared/raceSnapshotSync.ts`、`src/shared/remote.ts`、`src/main/config/schemaVersion.ts`
- 主进程赛马：`src/main/race/racePrompts.ts`、`src/main/race/raceReopenSupport.ts`、`src/main/race/RaceRepository.ts`、`src/main/race/RaceOrchestrator.ts`、`src/main/race/RoleTurnRunner.ts`、`src/main/race/raceViewModel.ts`
- 双端 UI：`src/renderer/src/components/race/RaceView.tsx`、`mobile/src/components/RaceAuditCard.tsx`、`mobile/src/components/RaceStageReview.tsx`
- 回归测试：`src/main/race/racePrompts.test.ts`、`src/main/race/RaceRepository.test.ts`、`src/main/race/RaceOrchestrator.repairLedger.test.ts`、`src/main/config/schemaVersion.test.ts`、`src/renderer/src/components/race/RaceView.auditCard.test.tsx`、`mobile/src/components/RaceAuditCard.test.tsx`、`test/raceViewModelFixture.ts`

## 4. 验证与验收

- **离线实数还原**：用改后解析器解析本机存量 `races.json` 场次记录，原 `audit.issues.length === 20` 纠偏为真实顶层问题数（10 / 5），第 1–10 点完整保留；在途第 2 轮 `trigger` 纠偏后置 `triggerReconciledPending: true`。
- **定向单测（按契约 417 未跑全量）**：核心 7 文件 137 例全绿（`racePrompts.test.ts` 43、`schemaVersion.test.ts` 26、`RaceRepository.test.ts` 16、`RaceOrchestrator.repairLedger.test.ts` 9、`RoleTurnRunner.test.ts` 9、`RaceView.auditCard.test.tsx` 23、`RaceAuditCard.test.tsx` 11）；同批跨端/旅程回归（`raceViewModel.test.ts`、`raceReducer.test.ts`、`raceViewModelCrossEnd.test.ts`、`race.journey.test.ts`）通过。
- **静态检查**：四套 TypeScript 配置（`node` / `web` / `mobile` / `tests`）通过；`oxlint` 0 error；`hooks-guard`、`check-deps`、`check-reuse`、`rpc-wire-parity-guard`、`arch-budget-guard` 通过。
- **独立双路只读复审**：原生子代理 + Kimi XAgent（`kimi/k3.1-pro`）经三轮只读审核，最终两路均判定 **PASS**（0 P0 / 0 P1）。
- **待用户实测**：
  1. 重启新版应用后确认数据目录生成 `races.json.v3.bak` 且可对照原文件；
  2. 打开存量赛马场次，审计卡头部计数从虚高值更新为真实问题数（如 20 → 10 / 5）；
  3. 对已发出残缺清单的在途修复轮次点击继续，确认执行者收到「保留已完成改动 + 纠偏后的完整待修复清单」的增量补遗指令；修复完成后重审不再遗漏第 5–10 点。

## 5. 行为口诀

**「审计问题按层级归并、按整块指纹去重；截断必须显式标出并贯通双端与修复指令；历史数据走正式迁移留备份，在途补遗只有引擎确认受理才销账」**。
