# 4.392 内置浏览器页签降部截断修复、F5/Ctrl+R 刷新快捷键与刷新按钮动效

> 2026-12-17 · 归属模块：内置浏览器（`src/renderer/popup.html` / `src/renderer/src/components/WebBrowserPanel.tsx` / `src/main/webbrowser/webSessionPartition.ts`） · 相关契约：270、842 · 代码提交 `096684a0`

## 1. 背景与判据

用户截图反馈三件事：① 内置浏览器页签标题字母 `g` 下半部分被截断；② 按 `F5` 不刷新页面；③ 点击刷新按钮应该有动画反馈。

判据拆解：

- **页签降部截断**：纯代码缺陷（契约 270 漏网站点）。主窗停靠面板走 Tailwind `.truncate`，已由全局轴向解耦 `overflow-x: clip; overflow-y: visible` 根治；但独立弹出窗 `popup.html` 的 chrome 样式是手写 CSS，`.session-pill .session-title` / `#tabs .tab .label` / `#bookmarks-bar .bm-lbl` 仍用 `overflow: hidden` + 紧行高（`1` / `1.2`），建立贴底裁剪矩形切平 `g / j / p / q / y` 降部。
- **`F5` 不刷新**：功能设计遗漏补齐。WebContents 聚焦态的 `before-input-event` 白名单只覆盖地址栏 / 查找 / 批注等，主窗全局快捷键与弹出窗 chrome 也都没有刷新快捷键映射。
- **刷新按钮无反馈**：交互反馈补齐。停靠面板与弹出窗刷新按钮此前只在 `status === 'loading'` 时切 `BrandSpinner` / 静态图标，点击与快捷键无单次旋转反馈，快刷或空态点击看起来像没反应。

## 2. 关键实现

### 2.1 页签 chrome 降部安全（`src/renderer/popup.html`）

- `.session-pill .session-title`（`line-height: 1.35`）、`#tabs .tab .label`（`line-height: 1.45`）、`#bookmarks-bar .bm-lbl`（`line-height: 1.4`）统一改 `min-width: 0; overflow-x: clip; overflow-y: visible`，横向保留省略号、纵向放行降部。
- 无头 Chromium 探针实测三类文本 `overflowX=clip` / `overflowY=visible`，`scrollH === clientH`，`textRect` 底缘不超出元素盒（页签标签 `-0.39px`、书签 `-0.09px`）；主窗停靠面板标签 `.truncate` 由全局机制保障（`overflowBottomPx = -1.25px`）。

### 2.2 刷新快捷键统一匹配与三端接线

- 共享匹配器 `src/shared/webBrowser.ts` 新增 `matchWebReloadShortcut`：`F5` 为常规刷新（叠加 `Ctrl` / `Cmd` / `Shift` 为清缓存硬刷新），`Ctrl+R` / `Cmd+R` 为常规刷新（叠加 `Shift` 为硬刷新）；忽略 `Alt` 与输入法合成态。
- 主进程页面聚焦态 `src/main/webbrowser/webSessionPartition.ts` 的 `handleBeforeInputEvent` 接入 `reload` 回调：命中即 `preventDefault()`，`isAutoRepeat` 长按只拦截不连发。`WebBrowserService.reload` 抽到 `reloadActiveWebContents`：当 `tab.status === 'error'` 且当前 URL 为空或 `chrome-error://` 时回退 `tab.pendingUrl` 重新加载原目标，否则 `wc.reload()` / 硬刷新清缓存后 `reloadIgnoringCache()`。
- 主窗渲染层 `src/renderer/src/shortcuts.ts`：全局 keydown 识别刷新快捷键（终端 / CodeMirror / 覆盖层 / 赛马全屏让位），仅当右侧面板展开在 `web` 页签且未弹出时 `preventDefault` 并派发 `cs:web-reload` 自定义事件（`detail.handled` 标记由面板消费，未消费兜底直接调 `webReload`），`repeat` 忽略。
- 弹出窗 `src/renderer/src/popup/main.ts`：chrome keydown 在非模态阻断时命中快捷键即 `triggerReload(hard)`。

### 2.3 刷新按钮点击 / 快捷键动效

- 停靠面板 `src/renderer/src/web/useWebReloadControl.ts`（`useWebReloadControl`）：触发刷新先播一次 420ms `web-reload-spin` 360° 顺时针旋转（450ms 定时兜底防 `animationend` 丢失），旋转期间收到 `loading` 不打断，旋转结束仍在 `loading` 再切 `BrandSpinner`；监听 `cs:web-reload` 并回写 `detail.handled = true`。`WebBrowserPanel.tsx` 刷新按钮（工具栏 / 硬刷新菜单 / 错误页重载）统一走该控制器。
- 样式 `src/renderer/src/styles/index.css` 新增 `@keyframes web-reload-spin` 与 `.web-reload-spin`（`420ms var(--ease-spring)`），`prefers-reduced-motion: reduce` 下 `animation-duration: 1ms`。
- 弹出窗 `src/renderer/src/popup/main.ts` + `popup.html`：新增 `RELOAD_SVG` / `RELOAD_LOADING_SVG`（品牌三星芒 `starPath` 脉冲），`#btn-reload` 点击 / 快捷键先加 `is-spinning` 播 `btn-reload-spin` 420ms，加载态切换星芒；按钮按下 `transform: scale(0.94)`，`prefers-reduced-motion` 动画降至 `1ms`。

## 3. 涉及文件

- 修改：`src/shared/webBrowser.ts`、`src/main/webbrowser/webSessionPartition.ts`、`src/main/webbrowser/WebBrowserService.ts`、`src/renderer/popup.html`、`src/renderer/src/popup/main.ts`、`src/renderer/src/styles/index.css`、`src/renderer/src/components/WebBrowserPanel.tsx`、`src/renderer/src/shortcuts.ts`
- 新增：`src/renderer/src/web/useWebReloadControl.ts`
- 新增测试：`src/shared/webReloadShortcut.test.ts`、`src/main/webbrowser/webBeforeInputReload.test.ts`、`src/renderer/src/popup/popupReloadAndTabs.test.ts`、`src/renderer/src/components/WebBrowserPanel.tabAndAddress.test.tsx`（增补）、`src/renderer/src/shortcuts.test.ts`（增补）

## 4. 验证与验收

- **代码提交**：`096684a0`（`fix(browser): 修复页签降部截断并补充刷新快捷键与按钮动效`）。
- **定向单测（按契约 417 未跑全量）**：9 个测试文件 87/87 用例通过（含上述新增 / 增补用例与 `webTabRestore.integration.test.ts`、`WebBrowserPanel.popupFocus.test.tsx`、`popupBookmarks.test.ts`、`PopupWorkbench.test.tsx`）。
- **静态检查**：`npm run typecheck` 四段（node / web 全套守卫含 ui-guard / arch-budget / contract-verify / popup-airspace-guard、mobile、tests）通过；`npm run lint` 通过（违规 89 / 基线 105，零新增）。
- **待用户实测**（真机 Electron 窗口交互）：
  1. 在右侧「网页」面板与独立弹出窗打开含 `g / j / p / y` 的页签标题（如 Google / GitHub），确认降部完整不再被切平。
  2. 焦点分别位于网页内容区、工具栏 / 地址栏、弹出窗内，按 `F5` 与 `Ctrl+R`（以及 `Shift+F5` / `Ctrl+F5` / `Ctrl+Shift+R` 硬刷新）确认触发刷新；错误页按刷新能重新加载原 URL。
  3. 点击刷新按钮或按快捷键确认图标先顺时针旋转 360°，加载未完成时衔接星芒 / 旋转加载动效。

> 行为口诀：**「独立 chrome 页手写截断也要横向 clip + 纵向 visible；刷新快捷键收口单一匹配器，错误页回退 pendingUrl；刷新先播一次 360° 旋转，加载未完再交加载态动效」**。
