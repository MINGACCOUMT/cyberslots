---
name: ui-sweep
description: CyberSlots UI 对齐与去多余分隔线分区扫荡工作流。当用户说「扫一遍工作区 / 扫一遍侧栏 / 扫一遍弹窗 / 扫一遍手机端」或要求批量排查修复某一区域的对齐、叠线、套娃框（Box-in-Box）与贴边硬线时加载本 skill，按「定域声明 → 公理分组扫描 → 批量收口 → 分级验收」执行。
---

# CyberSlots UI 对齐与去多余分隔线分区扫荡（`/ui-sweep <区域>`）

> 目标：用户只需指定一个区域（如工作区 / 侧栏 / 弹窗族 / 总控台 / 赛马 / 手机端抽屉），由 AI 按 12 条 UI 公理一次性扫描、分组列清单并成批收口，告别逐个手点返工。

## 0. 必读真源与硬红线

1. **公理真源**：动手前必须读 [`docs/agents/ui-axioms.md`](../../../docs/agents/ui-axioms.md)（D1–D5 去线与去框、A1–A7 几何对齐、光学补偿标注与三级验收协议）。
2. **两项既定裁决（不可越权改写）**：
   - **DOM 布局盒几何容差严格 `≤ 0.5px`**；`dpr=1` 墨迹微调显式标注 `data-optical-offset="<axis>:<val>:<reason>"`（扫描器扣除偏移后再验残差 `≤ 0.5px`，定向 PNG 墨迹探针按 `≤ 1.0px` 验收）。
   - **线条透明度不强收**：保留现有多档 `border-line/NN` 透明度，不强收成两档。
3. **工程红线**：
   - 严禁顺手改无关区域，严禁触碰并行会话的他人改动（契约 359）；
   - 严禁顺手自动补写 `docs/features/` 或 `docs/bug-patterns/`（遵守 `AGENTS.md` 文档编写时机）；
   - 严禁用 `as any`、`@ts-ignore` 或滥挂 `data-layout-exempt` 躲门禁（陈旧豁免必报红）。

## 1. 定域声明（开工必做）

```bash
node scripts/scope-guard.mjs --init --scope .dev/scope-session-<id>.json
```

- 在声明文件中只填入本次目标区域的最小文件/目录面（每次扫荡只扫 **1 个区域**，一区一提交，便于评审与回滚）。

## 2. 按三层信号扫描目标区域

按可用环境逐级收集目标区域的违规项：

1. **静态与源码扫描（必跑）**：
   - 跑 `node scripts/ui-guard.mjs` 检查 U1–U13' 基线与新增违规；
   - 在目标区域内按公理逐项检索：
     - **D1/D2（分隔梯队 & 禁 Box-in-Box）**：卡片/弹窗/行壳内的按钮、输入框、策略钮、自由文本徽标是否多套了一层实线边框；
     - **D3（贴边线静动分流）**：静态桌面弹窗是否使用 `DialogHeader`/`DialogFooter` 且零硬线，可滚动正文边界是否显式标 `scrollDivider`；
     - **D4（叠线与单向归属）**：列表是否统一走父容器 `divide-y divide-line[/NN]` 或 `RailStack` 单向顶线，是否存在 `border-b` + `border-t`、`last:border-b-0`、`.card-sweep` 紧邻 `border-t`；
     - **D5（禁装饰横线）**：里程碑/通知节点是否残留左右 `flex-1` 横线；
     - **A1–A7（对齐）**：跨区列壳与滚动条槽位、同心圆角与 `mt-auto`、相邻面板**内容轴**（`data-topbar-group`）、列表首槽与命名纵轴（`RowIconSlot` / `ACTIVITY_*` / `SidebarLeadSlot` / `RailHint`）、单行定高行盒与混排基线分流、对称三列 `grid-cols-[1fr_minmax(0,auto)_1fr]`（`data-center-title`）、窄宽 `shrink-0` 截断预算。
2. **离屏几何探针（改动核心原语/顶栏/弹窗/卡片必跑）**：
   ```bash
   npm run layout:lint
   ```
   涉及移动端卡片时追加：
   ```bash
   node node_modules/electron/cli.js scripts/_wfcard-row-probe.cjs --revert
   ```
3. **活体 CDP 实页扫描（开发主窗已开启 `CS_DEV_CDP_PORT=9222 npm run dev` 时必跑）**：
   ```bash
   node scripts/layout-scan-live.mjs --port 9222 --selector "<目标区域选择器>" --screenshot
   ```
   - 审阅 `.dev/layout-scan/` 产出的红框标注截图与按公理分组的违规清单。

## 3. 按公理分组出清单并批量修复

- 按 `D1–D5 / A1–A7` 汇总清单（注明 `文件:行` + 违规公理 + 拟改法）；
- **优先复用真源原语**：
  - 桌面弹窗头底栏 → `DialogHeader` / `DialogFooter`（滚动区加 `scrollDivider`）；
  - 活动流纵轴 → `RowIconSlot`、`ACTIVITY_RAIL_AXIS_CLASS`、`ACTIVITY_TEXT_AXIS_PL`、`ACTIVITY_TEXT_AXIS_ML`；
  - 移动端行条展开区 → `RailHint`；
  - 静态列表分隔 → 父容器 `divide-y divide-line[/NN]`；
  - 对称居中头行 → `grid-cols-[1fr_minmax(0,auto)_1fr]` + `data-symmetric-header` / `data-center-title`；
  - 必要 1px 光学补偿 → 标注 `data-optical-offset="<axis>:<val>:<reason>"`。
- 关键区域可同步补挂极薄语义锚点（`data-topbar-group` / `data-align-group`+`data-align-step` / `data-center-title` / `data-surface-role`），让后续改动自动纳入几何 lint。
- 若清理了存量基线（如 `ui-guard.mjs` 中的 `U10_LAST_BORDER_B_0_FILE_BASELINE`），同批下调收紧基线。

## 4. 分级终验与收尾

1. **Tier 1（必过）**：
   - `npm run typecheck`（含 `ui-guard` U1–U13' + `check-reuse` + `arch-budget-guard`）；
   - 定向 vitest（`npx vitest run <受影响测试>`，报告注明「未跑全量」，契约 417）。
2. **Tier 2（改动高敏结构时必过）**：
   - `npm run layout:lint`（确认 0 几何违规 + 0 陈旧豁免 + `--selftest` 6 反例全红）。
3. **Tier 3（有活体 CDP 窗时必过）**：
   - 重跑 `node scripts/layout-scan-live.mjs --port 9222` 确认目标区域**新增违规 0**；无活体环境按 `AGENTS.md` 完成定义标明「待用户实测」并给出最小复现步骤。
4. **改动边界收尾**：
   - `node scripts/scope-guard.mjs --scope .dev/scope-session-<id>.json` 通过，无越界改动。
