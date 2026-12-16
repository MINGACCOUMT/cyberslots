# 4.393 UI 对齐与去多余分隔线治理体系（公理 · 最小原语 · 静态守卫 · 几何 Lint）

> 代码提交：`094de65e`（2026-12-17）。根 `AGENTS.md` 与 `docs/agents/ui-axioms.md` 随文档批次留在工作区待提交。
> 关联契约与文档：[`docs/agents/ui-axioms.md`](../../agents/ui-axioms.md)、`docs/agents/ui.md`（未增重，避开 256 KB 预算红线）、`.agents/skills/ui-sweep/SKILL.md`。

## 1. 背景与判据

用户反馈：水平/垂直对齐与「不要多余分隔线」每次都要逐个点名，疲于奔命。对仓库 167 次相关修复提交与 185 条 UI 契约盘点后确认四个根因：

1. **规范是判例而非原则**：`docs/agents/ui.md` 中约 75 条讲对齐/分隔线，大量是「某面板与某面板同轴」的逐案判例，AI 推不出新面板该怎么做。
2. **线由每个组件自绘**：子元素看不到父容器已有边框或 `.card-sweep` 金线，导致叠线、贴边线反复出现；全仓裸写 `border-t` / `border-b` 近 300 处。
3. **轴线手算写死**：`ml-[6px]`、`pl-[22px]`、`pl-[38px]` 等魔法像素散落，`RowIconSlot` 等原语虽有但未强制使用。
4. **检查量不到像素**：jsdom 无排版引擎，既有单测只能锁类名；`ui-guard` U1–U9 不管对齐与分隔线。

经三路只读审核（几何载体 / 原语与门禁 / 治理与公理回测）后，按修订版 v2 实施：**先立公理与最小原语止血增量，再落零误报静态守卫与离屏/活体几何 Lint，最后以 `/ui-sweep` 分区渐进清债**。本项属**研发治理体系新增**（非功能设计遗漏）。

已确立的两项设计约束：

- **对齐容差**：DOM 布局盒几何严格 **`≤ 0.5px`**；`dpr=1` 行内图文墨迹质心仅由定向 PNG 探针按 **`≤ 1.0px`** 验收。
- **线条透明度**：**保留现有多档 `border-line/NN` 透明度**，不做强/弱两档强制收口。

## 2. L1 · 公理与分级验收（P0）

- 根 `AGENTS.md` 新增「UI 对齐与去多余分隔线公理（强制速查）」：12 条公理 **D1–D5 / A1–A7**（约 1.5 KB，随每轮对话自动注入），`agents-md check` 校验总字节 ≤ 32,000（当前约 17.9 KB）。
- 新建独立轻文件 `docs/agents/ui-axioms.md`（约 10.6 KB）：完整例外表、`data-optical-offset` / `data-layout-exempt` 受控枚举、4 个 `data-*` 几何语义锚点、三级视觉验收协议。**未向濒临 256 KB 红线的 `docs/agents/ui.md` 追加任何内容**，公理使用字母编号（`D1`/`A1`）避免与数字契约编号混淆。
- **公理摘要**：
  - D1 分隔梯队（留白 → 轻底衬 → 最后才是线）；D2 禁 Box-in-Box；D3 贴边线静动分流（静态桌面弹窗顶底栏禁硬线，可滚动正文显式 `scrollDivider` 或移动毛玻璃/羽化）；D4 禁叠线（平行线间距 ≤4px，含伪元素线与 `ring-1`/`box-shadow`）与单向归属（父容器 `divide-y` 或 `RailStack` 单源推导）；D5 禁装饰性左右横线。
  - A1 跨区同轴列壳与滚动条对称；A2 同心圆角与等高网格贴底；A3 相邻面板内容轴齐平（同高 ≠ 同轴）；A4 列表行三槽与命名纵轴；A5 单行行盒、混排基线分流与 0.5px 光学豁免；A6 对称三列居中（`grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)]`）与多行定宽网格；A7 窄宽弹性退避与截断预算。
- **三级视觉验收**：Tier 1 静态守卫 + 定向单测必过；Tier 2 高敏几何改动跑离屏 Electron 探针；Tier 3 有活体 dev 窗时跑 CDP 实页扫描，无活体环境按完成定义标「待用户实测」。

## 3. L2 · 最小原语与实缺陷修复（P1）

放弃与 `src/shared-ui` 双端强制注册 / 100% 覆盖率地板 / 既有契约冲突的 4 个大原语（`RowShell` / `Stack` / `PanelHeader` / `SymmetricHeader`），只补齐 3 个真实缺口并收口存量：

- **活动流纵轴单一真源**：`src/shared-ui/components/RowIconSlot.tsx` 导出 `ACTIVITY_RAIL_AXIS_CLASS`（`ml-[6px] border-l-2 pl-3.5`）、`ACTIVITY_TEXT_AXIS_PL`（`pl-[22px]`）、`ACTIVITY_TEXT_AXIS_ML`（`ml-[22px]`）；桌面/移动 `RowIconSlot.tsx` 薄 re-export 并登记 `scripts/shared-ui-registry.json`。桌面、移动与 shared-ui 共 21 个消费文件迁到常量，裸写魔法 px 清零。
- **修正 1px 轴线漂移**：`CompactionCardView.tsx` 三处与 `WorktreeManager.tsx` 两处裸 13px 图标 + `pl-[21px]` 改 `<RowIconSlot>` + 22px 纵轴；`WorktreeManager.tsx` 分支行补 `<RowIconSlot>`，与检出卡图标槽/正文左缘严格同轴。
- **移动端行条展开提示原语**：`mobile/src/components/RailRow.tsx` 新增 `<RailHint>`（`pl-[38px] pr-3 pb-1.5`），收口 `ShadowGitPill.tsx` / `SwarmPill.tsx` / `TowerPill.tsx` 三处手写 `pl-[38px]`。
- **弹窗顶底栏静动分流**：`DialogFrame.tsx` 新增默认零硬线的 `DialogHeader` / `DialogFooter`（紧邻滚动区显式传 `scrollDivider` 并输出 `data-scroll-divider`，`DialogFrame` 挂 `data-surface-role="dialog"`）；`className` 显式含 `items-*` 时不再硬插 `items-center`。收口 13 个桌面弹窗（`GlobalSearchDialog`、`BookmarkManagerDialog`、`MissionControlQuickZoom`、`FolderBrowserModal`、`SelectionViewerModal`、`RunDetailModal`、`SessionPickerModal`、`WebExternalAnnotateDialog`、`WebPermissionDialog`、`HtmlPreviewZoom`、`SessionWorkspaceDialog`、`UndoConfirmDialog`、`SkillProposalCard`），并为 9 个 `OverlaySurface` / `ColumnOverlay` 托管弹窗补 `data-surface-role="dialog"`。
- **失效 `divide-y` 线色修复**：`mobile/src/components/PushDeviceManager.tsx` 与 `mobile/src/pages/HomePage.tsx` 的 `divide-y` 容器移除不被子项继承的内联 `style.borderColor`，改 `divide-line` / `divide-line/35`；清零 4 个非并行文件中的 `last:border-b-0`。
- **`card-sweep` 叠线清零**：`WorkflowCard.tsx`（桌面 3 处）与 `mobile/src/components/TurnParts.tsx`（WorkflowCard 3 处 + TaskCard `bodyError` 1 处）在 `showSweep` 为真且块紧邻 `.card-sweep` 底缘时动态省略 `border-t border-line/60`，终态/有前置块时保留。
- **对称三列轨道加固**：`AntigravityAccountMenu.tsx` / `ComposerBars.tsx` / PoC fixture 统一升级为 `grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)]`，防长 i18n 标签挤偏居中标题。

## 4. L3a · 静态守卫（`scripts/ui-guard.mjs`）

在既有 U1–U9 之上新增三条零误报静态规则（全部带 `--selftest` 正反例）：

- **U10' 反模式分隔线**：`divide-y` 容器写内联 `borderColor`（线色失效）、`divide-y` 直属子项再挂 `border-t`/`border-b`（叠线）、`last:border-b-0`（按文件基线棘轮，全仓仅剩并行会话文件 2 处）、`.card-sweep` 紧邻下方未受 `!active` / `!showSweep` 保护的 `border-t`（支持穿透 Fragment、条件/三元分支与 `className` 内条件守卫；全仓 0 容忍，无 `card-sweep` 基线残留）。
- **U12' 已收口纵轴魔法 px**：硬拦 `ml-[6px]` / `pl-[22px]` / `ml-[22px]` / `pl-[21px]` / `pl-[38px]` 裸写（真源文件白名单），并校验 `data-optical-offset` 必须符合 `(x|y):[+-]<num>px:<reason>`（支持 JSX 字符串字面量与三元表达式）。
- **U13' 桌面弹窗顶底栏硬线**：`DialogHeader` / `DialogFooter` 裸传 `border-b` / `border-t` 或 `DialogFrame` 首/末子块挂边线（`scrollDivider` 显式放行；`data-scroll-divider={false|undefined|null}` 不算豁免）；`U13b` 穿透 Fragment 与条件分支，仅扫桌面端不误伤移动端 `Sheet`。

## 5. L3b · 几何 Lint（0.5px 口径）与双载体

- **纯 DOM 扫描内核** `scripts/lib/layoutLintCore.mjs`（配套 `scripts/lib/layoutLintCore.test.ts`，已纳入 `test/tsconfig.json`）：
  - `stacked-divider`（D4）：收集 `border`、`::before`/`::after` 伪元素（含 `.card-sweep` 渐变线）与 `box-shadow` / `ring-1` 描边，平行间距 ≤4px 判叠线；
  - `edge-divider`（D3）：静态弹窗首/末区块贴外框硬线；`scrollDivider` / `data-layout-exempt` 受控豁免；
  - `align-group-drift`（A4）：按 `data-align-group` + `data-align-step`（平铺 0 / 侧栏树 24 / 文件树 14）校验横轴残差 ≤0.5px；
  - `topbar-axis-drift`（A3）：`data-topbar-group` 内槽位纵向中线极差 ≤0.5px；
  - `center-title-drift`（A6）：`data-symmetric-header` + `data-center-title` 标题中线偏移 ≤0.5px；
  - `stale-exemption`：声明 `data-layout-exempt` 却未触发对应违规时报陈旧豁免；`data-optical-offset` 先扣除声明偏移再验残差。
  - 可见性判定跳过祖先 `display:none` / `opacity:0` 与零尺寸 `overflow:hidden|clip` 折叠子树；`parseAlpha` 支持 CSS Color 4（`color(srgb …)`、`oklab/oklch`、`rgb(r g b / a)`、`#rgba`/`#rrggbbaa`、未解算 `color-mix`）。
- **Tier 2 离屏 Electron 探针** `scripts/layout-lint.cjs` + `scripts/layout-lint-entry.tsx`：PoC-A（工作区顶栏 + 活动流纵轴）与 PoC-B（静态/滚动弹窗 + 对称头行 + `card-sweep`）真实 Chromium `dpr=1` 渲染；交付态 0 违规 / 0 陈旧豁免，`--selftest` 注入 6 类活 DOM 变异反例（`card-sweep::after` 叠 `border-t`、`DialogHeader` 挂 `border-b`、0.59px 纵轴漂移、顶栏 4px 错位、对称头行偏 18.73px、陈旧豁免）全部转红。
- **Tier 3 活体 CDP 扫描**：`scripts/dev.mjs` 支持 opt-in 环境变量 `CS_DEV_CDP_PORT`（仅 dev 生效、非法值报错、经 electron-vite `--remoteDebuggingPort` 透传）；`scripts/layout-scan-live.mjs` 用 `playwright-core` `connectOverCDP` 直连真实开发主窗（过滤 `devtools://` / `chrome-extension://` / `about:blank`，支持 `--port` / `--selector` / `--url` / `--screenshot`），注入 `layoutLintCore` 并把违规元素叠加红框输出到 `.dev/layout-scan/`；叠加层与浏览器连接清理均置于 `finally`，不残留、不杀开发主窗。
- **旧探针与 CI 修复**：`scripts/_wfcard-row-probe.cjs` 内联 HTML 宿主模板消除缺失 `_wfcard-row-probe.html` 的 ENOENT，补 `@shared-ui` 别名与超时/崩溃监听；`.github/workflows/ci.yml` 的 `static` job 补 `Ensure electron binary`；`scripts/run-gates.mjs` 接入 `layout:lint`（灰度 `allowFailure: true`）、`layout:scan:selftest` 与聚合 `layout-lint`；`package.json` 新增 `npm run layout:lint` / `npm run layout:scan`。

## 6. L3c · `/ui-sweep` 分区清债与门禁接线（P3）

- 新增 `.agents/skills/ui-sweep/SKILL.md`：按区域（工作区 / 弹窗族 / 总控台 / 手机设置与抽屉 / 赛马）执行 `scope-guard` 声明 → 扫描定位 → 修复 → 收紧基线 → 一区一提交的渐进清债流程。
- 视觉反馈分流：能收进原语的优先收原语 → 静态可判的进 `ui-guard`（必须带 `--selftest`）→ 仅需真实排版引擎量像素且反复复发的进离屏几何探针。

## 7. 关键文件

- 规范与 Skill：`AGENTS.md`、`docs/agents/ui-axioms.md`、`.agents/skills/ui-sweep/SKILL.md`
- 静态守卫与几何内核：`scripts/ui-guard.mjs`、`scripts/lib/layoutLintCore.mjs`、`scripts/lib/layoutLintCore.test.ts`
- 离屏 / 活体扫描：`scripts/layout-lint.cjs`、`scripts/layout-lint-entry.tsx`、`scripts/layout-scan-live.mjs`、`scripts/dev.mjs`、`scripts/_wfcard-row-probe.cjs`
- 门禁与 CI：`scripts/run-gates.mjs`、`package.json`、`.github/workflows/ci.yml`
- 原语与组件：`src/shared-ui/components/RowIconSlot.tsx`、`src/renderer/src/components/DialogFrame.tsx`、`mobile/src/components/RailRow.tsx`、`src/renderer/src/components/WorkflowCard.tsx`、`mobile/src/components/TurnParts.tsx`

## 8. 验证（绑定终态）

- 四段 TypeScript 检查 `typecheck:node` / `tsconfig.web.json` / `typecheck:mobile` / `typecheck:tests` 全部 exit 0（`layoutLintCore.test.ts` 已纳入 tests 工程）。
- `ui-guard` 全规则 OK（`card-sweep` 叠线 0 处、U12'/U13' 0 违例）；`ui-guard --selftest` 全绿（11 条规则违例命中 + 36 条正例无误报）。
- `lint-guard`（89 ≤ 基线 105）、`oxlint`（改动核心文件 0 warning / 0 error）、`agents-md check`、`check-reuse`（含 `--selftest`）、`hooks-guard`、`verify-tracked-artifacts`、`airspace-guard`、`arch-budget-guard`、`notes-guard`、`doc-budget-guard`（含 `--selftest`）、`check-deps`、`contract-verify`、`test-policy-guard`、`arch-hub-guard`、`baseline-ratchet-guard`、`perf-hygiene-guard`、`interaction-state-guard` 全部 PASS。
- 定向 Vitest：关联组件与内核多组测试全绿（含 `MessageItem.workflowCard` / `TurnParts.workflowCard` / `layoutLintCore` 3 文件 70 例，完整关联套件 8 文件 220 例，前序 26 文件 247 例）；按契约 417 **未跑全量** `npm run test:full`。
- Tier 2 离屏 Electron：`node scripts/run-gates.mjs layout-lint` 2/2 PASS；`node scripts/run-gates.mjs wfcard-probe` 1/1 PASS（交付态 + 12 项 `--revert` 反例全绿）。
- `scope-guard`：本会话代码改动全部在专属声明 `allowed` 内，0 越界；共享工作树中其他会话文档/并行改动未触碰。

## 9. 待用户实测

- 活体 CDP 扫描：`CS_DEV_CDP_PORT=9222 npm run dev` 启动主窗后另开终端执行 `npm run layout:scan -- --port 9222 --screenshot`，期望正常连接桌面主窗、输出扫描汇总并在 `.dev/layout-scan/` 生成截图，不残留高亮叠加层、不中断开发主窗。
- 界面目视核对：静态桌面弹窗（管理/确认/技能提案详情）顶底栏无生硬横线；Worktree 管理页分支行与检出卡图标/文字左缘同轴；运行中 `WorkflowCard` 流光扫描线下首块无重叠灰线，终态恢复分隔线；移动端推送设备与首页工作区文件夹卡 `divide-y` 淡线显示正常。

## 10. 行为口诀

**「先看公理再动手：能靠留白/底衬分区就不画线，盒内不套盒，静态弹窗头底不挂线，叠线由父栈单源定；轴线走命名原语，0.5px 盒几何严验、光学偏移显式标注；新增反模式由 `ui-guard` 硬拦，像素级问题交给离屏/活体几何 Lint 与 `/ui-sweep` 分区清债」**。
