# 4.252 桌面端内置浏览器侧栏折叠态图标高亮与感知气泡（2026-09-18 立 · 2026-09-27 改版 · 2026-12-16 非聚焦态口径修订）

## 业务背景与设计意图

用户在使用桌面端内置浏览器（WebBrowserPanel / Globe）时，提出核心状态感知与交互诉求：
> 「内置浏览器如果打开了网页，右侧面板收起状态下，是否应该内置浏览器图标加个小黄点或者什么样式来告诉用户有内置浏览器任务呢？怎么设计」

经产品交互研判与设计规范核对：

1. **坚决不用「小黄点」（红线与语义冲突）**：在 CyberSlots 的设计系统规范（`AGENTS.md` 会话状态图标统一映射 SSOT）中，**金色小圆点（`bg-accent`，即小黄点）是全应用唯一的「未读消息 / unread」专属状态指示**；琥珀色小圆点（`bg-warn`）是「被打断 / interrupted」；黄色脉冲问号是「等待操作 / awaiting」。若在侧栏图标上悬挂黄色圆点，必然引发用户“内置浏览器有未读消息”或“AI 回复了什么”的严重认知混淆；且网页一旦打开长驻后台，黄点就会永久常驻无法消除，造成视觉疲劳。
2. **折叠态只需要一个自解释的主信号**：用户真正关心的是「里面有没有东西」——**有页签载着网页就该一眼看出来**，而不是去分辨「加载中 / 闲置」两个低对比度指示器的细微差异。

### 2026-09-27 改版（本对话）

初版（2026-09-18）落地「加载星轨 + Mac Dock 4px 居中底点 + 录制红点三态互斥」，真机使用反馈两点问题：

- **底点太不明显**：4px（`h-1 w-1`）中性色圆点对比度极低，折叠态主信号形同虚设；
- **互斥让位反噬主信号**：底点被 `orbit`（加载中）与 `badge`（录制中）压制，页面一加载或一录制，主信号就消失。

故本轮按用户要求改版：**不管页面进行状态**，只要有页签加载了网页且右侧面板折叠，Globe 按钮就**图标高亮（无背景色）**；背景色只在面板展开时才出现。**废除底点与 `alive` 属性，新增 `glow`**，并与星轨 / 录制红点改为**并存叠加**。

### 2026-12-16 修订（非聚焦态高亮，契约 179 口径修订）

用户反馈：「内置浏览器打开了网页，折叠右侧栏时内置浏览器栏目可以高亮，但是展开文件编辑器后，浏览器的高亮就没了」。

根因是 `ChatView.tsx` 的高亮条件写成 `glow={webLoaded && !panelOpen}`，把「未在看浏览器」错误等价成「右侧面板折叠」，漏掉了**第三种状态** —— 右侧面板已展开但停在 `files` / `changes` / `search` / 终端等非 `web` 页签。

本轮按方案 A 收口：抽出与同文件 sidechat 同构的前景判据 `webTabFocused = panelOpen && activeTab === 'web'`，`RailButton` 的 `active` 与 `glow` 共用同一判据（`active={webTabFocused}`、`glow={webLoaded && !webTabFocused}`）。不新增任何视觉语言，仅补齐漏掉的「后台非聚焦」状态。判据为**功能设计遗漏补齐（非聚焦态模型漏状态）**。

---

## 核心设计与落地方案

### 1. 视觉权重分级（2026-12-16 现状）

```
[active] 面板已展开且当前 tab = 内置浏览器（panelOpen && activeTab === 'web'）
         ──→ accent 图标 + 浅金底（bg-accent-soft）  ← 背景色专属（同一时刻最多一个）
[glow]   未处于内置浏览器前台页签（!webTabFocused）且组内有页签已载入网页
         —— 含「面板折叠」与「面板展开但停在文件/变更/终端等其他 tab」两态
         ──→ 仅 accent 图标（text-accent），无背景色  ← 后台有货主信号
[默认]   无已载页面（或整组销毁）              ──→ text-ink，仅 hover 给底色
[叠加]   orbit 加载星轨 / badge=record 录制红点 ──→ 与以上同帧叠加，互不压制
```

### 2. 判定源：`hasLoadedWebPage`（`ChatView.tsx` 导出纯函数）

```ts
/** 「页签加载了网页」判定：空白新页（'' / about:blank）不算，其余（含 error/crashed 态）都算。 */
function isLoadedPageUrl(url: string | undefined): boolean {
  const u = (url ?? '').trim();
  return u !== '' && u !== 'about:blank';
}

/** 组内任一 tab（含冻结的后台 / agent tab）已真正载入页面即为真；与页面进行状态无关。 */
export function hasLoadedWebPage(state: WebViewState | undefined): boolean {
  if (!state) return false;
  return (state.tabs ?? []).some((tb) => isLoadedPageUrl(tb.url)) || isLoadedPageUrl(state.url);
}
```

- **不亮的情形**：未建组（`state` 为 `undefined`）、整组销毁（`tabs` 清空）、只有空白新页（`''` / `about:blank`）；
- **亮的情形**：`ready` / `loading` / `error` / `crashed` / `unresponsive` 一视同仁 —— 「不管页面进行状态」，且冻结页面、后台 agent tab 同样计入；
- **同源消费**：结构化 Tip（`webRailTip`）以同一函数为闸门，无已载页面时回退纯名称「内置浏览器（网页预览与批注）」。

### 3. RailButton 的 `glow` 态（`ChatView.tsx`）

- **废除**：Mac Dock 4px 居中底点（`absolute bottom-1 left-1/2 h-1 w-1 rounded-full bg-ink-faint`）与 `alive` 属性；
- **新增 `glow`**：未处于内置浏览器前台页签 + 有已载页面 → `text-accent`，**无背景色**；hover 仍按通用规则给 `bg-bg-hover`；
- **视觉连续性**：切回内置浏览器前台后同一颗金色图标只多一块 `bg-accent-soft` 底，状态切换无跳变；
- **调用点**：`webTabFocused = panelOpen && activeTab === 'web'`，`active={webTabFocused}`、`glow={webLoaded && !webTabFocused}`（其中 `webLoaded = hasLoadedWebPage(webView)`）；2026-12-16 前为 `!panelOpen`，已修订。

### 4. 动态任务态：桌面端通用天体引力公转星轨（`PlanetOrbit.tsx`，初版即落地）

- **虚线星轨几何**：公转半径 12.5px（在 32px × 32px 按钮中居中，留出 4.5px 环隙，外贴 16px Globe 地球图标）：

  ```svg
  <circle cx="16" cy="16" r="12.5" stroke="var(--accent)" strokeWidth="0.75" strokeDasharray="1.5 2.5" opacity="0.35" />
  ```

- **3.2s 匀速公转**：外层容器挂载 `.engine-orbit-ring` 顺时针匀速旋转；
- **三星黄金角错峰脉冲**：三颗四角凹菱星芒（✦）按 120° 角度烘焙在 SVG 路径上，挂载 `.brand-sparkle`（1.2s 错峰呼吸脉冲）：
  - 12 点钟主星（-90°）：半径 2.2px，`animationDelay: '0s'`；
  - 4 点钟次星（30°）：半径 1.8px，`animationDelay: '-0.8s'`；
  - 8 点钟伴星（150°）：半径 1.5px，`animationDelay: '-0.4s'`。
- **任务完成即隐退**：网页加载完毕或任务停止即刻平滑卸载；**2026-09-27 改版后它与折叠态图标高亮同帧并存**（高亮不再让位）。

### 5. 录制高敏报警态：红色脉冲角标（`badge='record'`）

- 页面录制活跃时（`webRecording === true`），右上角红色脉冲圆点（`bg-err animate-pulse`）在 chrome 上权威可见 —— 录制是「正在监听」级别的高敏状态，页内条（closed shadow root 保护）不能作为唯一真相；
- **2026-09-27 改版后与折叠态图标高亮并存叠加**（不再互斥压制底点 / 高亮）。

### 6. 结构化悬浮感知气泡（`webRailTip`）

- 无已载页面时展示默认名称「内置浏览器（网页预览与批注）」；
- 有已载页面时，首行展示标题与动态状态微标：加载中展示高亮金色「· 正在加载…」、独立窗口展示「· 独立窗口运行中」、多标签页展示「({n} 个标签页)」；
- 次行展示活动页面的真实标题（`webView.title`）或 URL，自适应截断（`max-w-[240px] truncate text-ink-soft`）。

### 7. 双语国际化词条（`src/renderer/src/i18n/domains/panels.ts`）

- 中文：`railWebLoading: "正在加载…"`, `railWebTabsCount: "{n} 个标签页"`, `railWebPopped: "独立窗口运行中"`；
- 英文：`railWebLoading: "Loading…"`, `railWebTabsCount: "{n} tab(s)"`, `railWebPopped: "Running in detached window"`。

---

## 涉及改动文件清单

- `src/renderer/src/components/PlanetOrbit.tsx`（桌面端通用天体引力公转动效组件，2026-09-18）
- `src/renderer/src/components/PlanetOrbit.test.tsx`（单元测试）
- `src/renderer/src/components/ChatView.tsx`（`RailButton` 的 `glow` 态 + `hasLoadedWebPage` 判定源 + `webRailTip` 结构化气泡；2026-09-27 废除 `alive` 底点；2026-12-16 新增 `webTabFocused` 前景判据，`active` / `glow` 共用并修订注释）
- `src/renderer/src/components/RailButton.test.tsx`（9 例状态指示契约）
- `src/renderer/src/components/ChatView.webRail.test.ts`（2026-09-27 新增 6 例高亮判定源契约；2026-12-16 补 2 例 `ChatView` 挂载集成用例：已载网页时折叠 / `files` / `changes` 保持 `glow`、点回 `web` 转 `active`、空白页不亮）
- `src/renderer/src/i18n/domains/panels.ts`（中英文国际化词条）
- `docs/agents/browser-computer.md`（契约 179，2026-09-27 重写；2026-12-16 口径改为「未处于内置浏览器前台页签」）
- `scripts/contract-verify.json`（契约 179 强绑定：`ChatView.webRail.test.ts` + `RailButton.test.tsx`，owner `ChatView.tsx`）
- `docs/features/04-features/04-40-builtin-browser-panel.md`（模块文档同步，2026-12-16 未改——存量棘轮零增长）
- `docs/features/04-features/04-252-builtin-browser-rail-state-orbit-and-dock-dot.md`（本文件）

---

## 验证结果

1. **单元测试矩阵（2026-09-27 复跑）**：
   - `RailButton.test.tsx`（7/7 PASS）：默认无高亮、`glow` 仅图标高亮且**断言不含 `bg-accent-soft`**、录制红点不压制高亮、`orbit` 与 `glow` 并存、`active` 压过 `glow` 仍带背景色；
   - `ChatView.webRail.test.ts`（6/6 PASS）：未建组 / 组销毁 / 只有空白新页不亮；ready / loading / error / crashed / unresponsive 一律亮；后台冻结 tab 也亮；
   - `PlanetOrbit.test.tsx`（3/3 PASS，初版即绿）；
   - 改动当次全量 `npx vitest run`：416 文件 / 3507 用例全绿。
2. **静态代码与规范校验（2026-09-27 复跑）**：`npm run typecheck:web`（tsc + hooks-guard + check-reuse）零错误通过。
3. **非聚焦态修订验证（2026-12-16，代码提交 `80212f18`）**：
   - 定向 Vitest 4 文件 **20 例全绿**：`ChatView.webRail.test.ts`（8 例，含新增挂载集成用例：已载网页时折叠 / `files` / `changes` 均保持 `text-accent` 且不含 `bg-accent-soft`，点回 `web` 转 `active`；空白页不亮）、`RailButton.test.tsx`（9 例）、`ChatView.sidechatStatus.test.tsx`（2 例）、`ChatView.railAlign.test.tsx`（1 例）；按契约 417 **未跑全量**；
   - `npm run typecheck`（node / web 全套守卫含 `agents-md check` 与 `contract-verify` / mobile / tests）exit 0，`oxlint`（`ChatView.tsx` / `ChatView.webRail.test.ts`）0 warning / 0 error，`scope-guard` 通过。
   - **待用户实测**：打开内置浏览器访问网页 → 展开文件编辑器或切到变更 / 搜索 / 终端页签 → 文件钮呈浅金底 + 金标，同时右侧 rail Globe 保持金标无底色；点回浏览器转浅金底 + 金标；仅留空白页 / 关闭浏览器组后恢复灰白。
