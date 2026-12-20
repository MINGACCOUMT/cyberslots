# UI 对齐与去多余分隔线公理（完整规范）

> 本文件是根 `AGENTS.md`「UI 对齐与去多余分隔线公理（强制速查）」的完整细则与例外表。
> **注意**：本文件使用 `D1–D5` / `A1–A7` 字母公理号（非契约数字编号），避免与 `docs/agents/ui.md` 契约体系混号。
> **已确立设计约束**：① DOM 布局盒对齐容差严格 **`≤ 0.5px`**（`dpr=1` 行内图文墨迹质心仅由定向 PNG 探针以 **`≤ 1.0px`** 验收）；② **保留现有多档 `border-line/NN` 透明度**，不做两档强制收口。

---

## 一、去多余分隔线与去框（D1–D5）

### D1 · 分隔梯队（留白 → 轻底衬 → 最后才是线）
- 区块划分优先用 `gap` / `space-y` 留白；需要轻量归属感时用柔和底衬（`bg-bg-panel/…`、`bg-bg-hover/…`）；仅当空间与色阶仍无法清晰区分边界时才画线。
- 线条透明度按界面视觉层次自由选取现有 `border-line` / `border-line/NN` 档位，不做两档硬收口。

### D2 · 禁 Box-in-Box（去套娃框）
- 已由卡片、弹窗、行壳或分组容器界定的区域内，内部控件（策略按钮、模式切换、只读条目、自由文本徽标）默认用无边框幽灵态或柔和无框底衬，**严禁**再套一层实线小方盒。
- 状态语义靠图标色、文字色或柔和底衬表达，不给普通或失败卡片外圈加彩色硬边框（高危不可逆专区除外）。

### D3 · 贴边线静动分流（弹窗与固定头底栏）
- **静态弹窗（表单 / 确认 / 设置 / 说明）**：桌面模态弹窗顶栏与操作栏必须使用 `DialogFrame` 导出的 `DialogHeader` / `DialogFooter`，默认**无 `border-b` / `border-t`**，靠留白自然衔接（契约 491 机器化，由 `ui-guard` U13' 硬零容忍守卫）。
- **可滚动正文边界（合法例外）**：当可滚动列表或长文档正文从固定顶栏/底栏下穿过时，允许显式视觉隔离：
  - 桌面端：给 `DialogHeader` / `DialogFooter` 显式传 `scrollDivider`（自动输出 `data-scroll-divider` 语义标记），或保留滚动区独立淡线（如全局搜索栏、大窗转录头、二级导航返回头）；
  - 移动端：优先毛玻璃吸顶（`blur(20px)`）或顶部羽化遮罩；确无毛玻璃的固定吸底条（如 `WorkspaceCreateSheet`）允许 `shrink-0 border-t`。
- 任何容器首区块**上缘**与末区块**下缘**不得再挂与外框重合的贴边线。

### D4 · 禁叠线与单向归属
- 两条平行线间距 `≤ 4px` 视为叠线（包含外框边框、兄弟项 `border-b` + `border-t`、CSS `::before`/`::after` 伪元素线如 `.card-sweep` 1px 金线、`ring-1` / `box-shadow` 1px 描边）。
- 列表/行栈的分隔线显隐决策必须由**父容器或栈单源推导**：
  - 静态列表：容器统一用 `divide-y divide-line[/NN]`，子项**严禁**再挂 `border-t`/`border-b`，**严禁**在子项写 `border-b … last:border-b-0`（移动端注意：不得在 `divide-y` 容器上写内联 `style={{ borderColor }}`，该属性不被子项继承）；
  - 动态显隐/含离场动画的栈：沿用 `RailStack` 模式（由父栈按 `index > 0` 单源下发 `separator`，子壳只画单向顶线），严禁上下双边各画。

### D5 · 禁装饰性左右横线
- 对话流里程碑/通知节点严禁使用「左右 `flex-1` 1px 横线 + 居中裸小字」（窄屏易坍缩且与正文 `<hr>` 混淆），改为通栏轻底衬卡片或安静左对齐小字。
- **唯一例外**：引擎切换断点分割线（`⇄`）。

---

## 二、几何对齐（A1–A7）

### A1 · 跨区同轴列壳与滚动条对称
- 上下堆叠的同列区块（消息流 / TopRails / 审批卡 / 输入框 / SideChat）必须消费同一列壳真源（如 `chatColumnLayout`）对齐外框圆角视觉切点。
- 滚动容器与非滚动容器上下并列时，必须对称扣减滚动条槽位（`scrollbar-gutter: stable` 对应补齐或 `.no-scrollbar` 归零），杜绝 4px/12px 右缘错位。

### A2 · 同心圆角与等高网格贴底
- 嵌套圆角遵循 $R_{\text{inner}} = R_{\text{outer}} - \text{padding}$；大圆角内的 1:1 正圆关闭/动作钮与外角同心。
- 同排等高 CSS Grid 卡片的底部操作区必须使用 `mt-auto` 贴底齐平。

### A3 · 相邻面板内容轴齐平（同高 ≠ 同轴）
- 水平相邻的面板不能只看外框高度是否相等，必须验证**内部可交互控件中心线**或**首行文字墨迹顶线**跨栏齐平（例如工作区文件树顶栏与多标签栏同为 `h-10 items-end` 内嵌 `h-8 items-center`，才能与右侧 Rail 首图标 `py-2 + h-8` 同落 `y = 24px`）。

### A4 · 列表行三槽与命名纵轴
- 重复列表行统一拆为「定宽居中首槽 + 弹性内容 + 定宽尾槽」：
  - 活动流单行：`RowIconSlot`（14px 定宽居中）+ `gap-2` → 导轨复用 `ACTIVITY_RAIL_AXIS_CLASS`（`ml-[6px] border-l-2 pl-3.5`，中心 `x = 7px`），次级正文复用 `ACTIVITY_TEXT_AXIS_PL` / `ACTIVITY_TEXT_AXIS_ML`（`22px` 纵轴）；
  - 桌面侧栏树：`SidebarLeadSlot`（15×18px，与分支导轨 `15.5 + col * 22` 零残差）；
  - 移动端行条：`RailIconSlot`（20px）+ 展开提示 `<RailHint>`（`pl-[38px]`）。
- 上述已收口真源对应的裸魔法 px（`ml-[6px]` / `pl-[22px]` / `ml-[22px]` / `pl-[21px]` / `pl-[38px]`）由 `ui-guard` U12' 静态硬拦。

### A5 · 单行行盒、混排基线分流与 0.5px 光学豁免
- **定高单行头行/胶囊**：共用唯一整数行盒（如 `h-5` / `h-6` + `items-center`），禁对定高胶囊用 `py-0.5` 撑出非整数高度。
- **多行折行与 `line-clamp` 例外**：允许折行的标题/文本行严禁锁死定高，须用 `min-h-*`；`line-clamp-*` 须保证安全行高或 `py-*`/`pb-*` 缓冲防 `g/j/p/q/y` 降部裁切（契约 270 / `ui-guard` U4）。
- **混排基线分流**：
  - 同行混排不同字号或 sans/mono 纯文本 → 用 `items-baseline`（非文本图标/按钮按需 `self-center`）；
  - **以下两类必须走 `items-center`（禁用 `items-baseline`）**：① 首项为含 `<svg>` 的嵌套 flex 容器（Flexbox 会把无基线容器底边当基线，导致后续文字下沉 2px）；② ≥20px 大圆片主锚点行或 20px 定高工具行。
- **`0.5px` 物理分界与光学补偿标注**：
  - **DOM 布局盒几何**：严格 `≤ 0.5px`；
  - **`dpr=1` 墨迹微调**：Chromium 在 `dpr=1` 下不存在稳定的 0.5px 栅格档位，需 1px 光学补偿（如 `relative top-px` / `relative -top-px`，禁常驻 `translateY` 防文字发虚）时，必须在对应元素上标注 **`data-optical-offset="<axis>:<val>:<reason>"`**（如 `data-optical-offset="y:+1px:chevron-glyph"`）。几何 lint 会先扣除声明偏移，再验残差 `≤ 0.5px`（而非整元素盲跳过）；
  - **行内图文墨迹质心**：放弃 `Range.getClientRects()` 0.5px 盲扫，高敏原语用定向离屏 PNG 墨迹质心探针按 `≤ 1.0px` 验收。

### A6 · 对称三列居中 & 多行数据列定宽网格
- 居中标题且两侧按钮不等宽的头行必须用 `grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)]`（`minmax(0,1fr)` + `minmax(0,auto)` 防长左钮或长标题挤垮对称列），严禁 `justify-between`。
- 多行并列数值（百分比 / 倒计时 / 增删统计）用定宽 Grid + `tabular-nums` + 缺失列 `invisible` 占位，按最长文案（含 i18n、两位数小时）预留列宽。

### A7 · 窄宽弹性退避与截断预算
- 单行控件条中图标、状态徽标、思考深度、原子数值恒 `shrink-0 whitespace-nowrap`；可变长标题、路径、模型名独占 `min-w-0 flex-1 truncate`（路径优先截目录前缀）。
- 窄宽需要折行时整块受控换行，禁止把操作图标挤到上方、拆断原子数字或留悬空分隔点 `·`。

---

## 三、几何 Lint 语义锚点与豁免契约

为消灭纯无标注盲扫的误报，需要参与自动几何检查的区域使用 4 个极薄 `data-*` 属性（零样式与运行时开销）：

| 属性 | 用途 | 判据（`0.5px` 口径） |
|---|---|---|
| `data-align-group="<id>"` + `data-align-step="<px>"` | 声明同列列表/树行及其合法缩进步长（平铺列表传 `0`，侧栏树 `22`，文件树 `14`；可选 `data-align-base` / `data-align-anchor`） | 扣除 `data-optical-offset` 后，`(x - baseX) % step` 残差 `≤ 0.5px` |
| `data-topbar-group="<id>"` | 标记应水平共轴的跨面板顶栏槽位（如 `workspace-row`、`main-header`；可选 `data-topbar-base` 指定基准槽） | 同组槽位扣除 `data-optical-offset` 后纵向中线 `y` 极差 `≤ 0.5px` |
| `data-symmetric-header` + `data-center-title` | 在对称三列头行容器上标 `data-symmetric-header`，在居中标题上标 `data-center-title` | 标题水平中线相对宿主容器中轴偏移 `≤ 0.5px`（扣除 `data-optical-offset`） |
| `data-surface-role="dialog\|card\|segmented\|sticky"` | 区分弹窗/卡片边界与合法分段轨道、吸顶头栏 | 叠线扫描含 `border` + `::before/::after` + `box-shadow`/`ring-1`；自动排除 `segmented` 与 `sticky` 误报 |

- **光学偏移标注**：`data-optical-offset="y:+1px:chevron-glyph"`（格式 `(x|y):[+-]<num>px:<short-reason>`）。
- **结构豁免标注**：`data-layout-exempt="<rule>:<reason>"`，其中 `<reason>` 强制取自受控枚举 `optical-ink | glyph-asymmetry | segmented-track | sticky-boundary | scroll-divider`；扫描器对「声明豁免却未触发违规」的节点报 **stale exemption**，杜绝死豁免堆积。

---

## 四、三级视觉验收协议（与 `AGENTS.md` 完成定义同口径）

| 档位 | 何时执行 | 必交证据 |
|---|---|---|
| **Tier 1 · 静态与结构单测（必过）** | 每次 UI 改动 | `npm run typecheck`（含 `ui-guard` U1–U13'）+ 对应布局/组件定向 vitest（注明未跑全量，契约 417） |
| **Tier 2 · 离屏 Electron 几何探针（高敏改动必跑）** | 改动顶栏/列壳/弹窗/卡片/导轨原语 | `node node_modules/electron/cli.js scripts/layout-lint.cjs --selftest`（以及涉及手机卡片时跑 `scripts/_wfcard-row-probe.cjs --revert`）全绿 |
| **Tier 3 · 活体 CDP 实页扫描（有运行中 dev 窗时必跑）** | 开发机已用 `CS_DEV_CDP_PORT=9222 npm run dev` 启动主窗 | `node scripts/layout-scan-live.mjs --port 9222 --screenshot` 报新增违规 0 并输出 `.dev/layout-scan/` 截图（存在违规时自动叠加红框）；**无活体环境时不强行造假，按 `AGENTS.md` 完成定义明确标「待用户实测」并给最小复现步骤** |
