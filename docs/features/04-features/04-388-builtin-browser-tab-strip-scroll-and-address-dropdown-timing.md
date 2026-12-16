# 内置浏览器标签栏滚轮横滑、新建钮固定最右与地址栏聚焦时序

> 2026-12-16 · 归属模块：内置浏览器（`src/renderer/src/components/WebBrowserPanel.tsx` / `src/renderer/src/hooks/useHorizontalWheelScroll.ts`） · 相关契约：828

## 1. 背景与判据

用户提出三项交互诉求：① 内置浏览器标签过多超出范围时，hover 在标签区域滚动鼠标滚轮应横向滑动标签（等效拖动横向滚动条滑块）；② 打开新页签时参考 Chrome 逻辑，聚焦 URL 输入框但不弹出地址联想列表，再次鼠标点击输入框才出现地址列表；③ 标签多时「+」新建按钮不能被顶出视野，应固定到标签行最右。

判据：**功能优化 / Chrome 交互对齐**（非缺陷修复）。旧实现标签栏只挂 `overflow-x-auto`，纵向滚轮不会映射为横向滚动；「+」按钮与标签同处滚动条带内，标签溢出时会被一起顶出视野；地址栏用单一 `addrFocused` 同时驱动焦点与联想下拉，`focus()` 即弹列表，无法区分「新建页签自动聚焦」与「用户主动点击展开」。

## 2. 关键实现

### 2.1 横向滚轮与子项滚入原语（`src/renderer/src/hooks/useHorizontalWheelScroll.ts`）

- `useHorizontalWheelScroll(scrollRef, enabled)`：原生 `{ passive: false }` 监听 `wheel`；仅当 `deltaY !== 0`、纵向主导（`|deltaX| <= |deltaY|`）且条带真实溢出（`scrollWidth > clientWidth + 1`）时 `preventDefault()` 并更新 `scrollLeft`（等效拖动横向滑块），按 `deltaMode` 做行 / 页换算并夹紧到 `[0, scrollWidth - clientWidth]`；未溢出、纯横向 / 横向主导触摸板手势或禁用态放行原生滚动。
- `revealHorizontalChild(strip, child, padPx)`：按 strip 与 child 的 `getBoundingClientRect()` 计算超界方向与位移并夹紧滚动，把新激活 / 新建页签滚入可见区；已在可见区或尺寸不可测时返回 `false`。

### 2.2 标签栏布局与「+」固定最右（`src/renderer/src/components/WebBrowserPanel.tsx`）

- 标签行外层改为 `flex min-w-0 shrink-0 items-start`，可滚动容器 `[data-web-tab-strip]` 只包裹标签（`min-w-0` + `overflow-x-auto`，不挂 `flex-1`）：标签少时按内容宽度收缩，「+」紧随末标签右侧；标签溢出时条带在剩余宽度内横向滚动，「+」位于独立 `shrink-0` 槽位恒定贴最右、不被顶出视野。
- 面板挂载 `useHorizontalWheelScroll(tabStripRef, hasView && !popped)`；活动标签标记 `data-web-tab-active="true"`，监听同会话内 `activeTabId` 变化（跳过首次挂载，不覆盖滚动位置恢复）调用 `revealHorizontalChild(..., 2)` 自动滚入可见区，并以 `tabStripScroll.preempt()` 抢占滚动恢复；点击「+」同样先调用 `tabStripPreempt()`。

### 2.3 地址栏聚焦态与联想下拉态解耦（`src/renderer/src/components/WebBrowserPanel.tsx`）

- 将 `addrFocused`（焦点）与 `addrDropOpen`（联想下拉可见）拆为两个状态：下拉渲染与 `useAirspaceIntersection('web.addressDropdown')` 只看 `addrDropOpen`，不再随 `focus()` 自动弹层。
- `focusAddressWithoutDropdown()`：清 blur 定时器并先关闭下拉，再用 `suppressAddrDropOnFocusRef` 抑制本次 `onFocus` 自动展开；「+」新建页签与 `Ctrl/Cmd+L`（`webShortcut.key === 'addressbar'`）走此入口，仅聚焦而不弹联想列表。
- `openAddrDropdown()`：幂等打开下拉并按需拉取 URL 池 / Chrome 历史；输入框 `onClick`（再次点击已聚焦输入框）与地址胶囊空白区点击都会触发；从外部直接点击未聚焦输入框时 `onFocus` 仍照常展开。
- 收起路径：150ms blur 定时器同时清 `addrFocused` 与 `addrDropOpen`；Enter 导航（`openUrl`）、Escape、切换会话与进入弹出态均关闭下拉并复位相关状态，避免跨会话 / 跨窗口残留。
- 回归：`WebBrowserPanel.tabAndAddress.test.tsx` 7 例覆盖滚轮映射与边界夹紧 / 放行判据、空态→有视图动态挂载、`+` 固定槽位与激活标签自动滚入、新建页签与 `Ctrl+L` 聚焦不弹下拉 / 再点展开 / 旧下拉收起 / Esc 收口。

## 3. 涉及文件

- 新增：`src/renderer/src/hooks/useHorizontalWheelScroll.ts`
- 修改：`src/renderer/src/components/WebBrowserPanel.tsx`
- 新增测试：`src/renderer/src/components/WebBrowserPanel.tabAndAddress.test.tsx`

## 4. 验证与验收

- **代码提交**：`711d32e2`（`feat(browser): 内置浏览器标签栏滚轮横滑、固定新建钮与地址栏聚焦时序`）。
- **定向单测（按契约 417 未跑全量）**：`npx vitest run src/renderer/src/components/WebBrowserPanel.tabAndAddress.test.tsx src/renderer/src/components/WebBrowserPanel.popupFocus.test.tsx src/renderer/src/components/WebBrowserPanel.airspace.test.tsx src/renderer/src/components/WebBrowserPanel.keepAlive.test.tsx` → 4 个文件、38 条用例全部通过。
- **静态检查**：`npm run typecheck`（node / web 全套守卫 / mobile / tests）通过；`npm run lint` 通过（违规 89 / 基线 105，零新增）。
- **待用户实测**（当前会话未启动真机 Electron 界面）：
  1. 在右侧 Dock「网页」面板连续新建多个标签直至标签栏溢出，鼠标悬停标签栏（标签或间隙处）上下滚动滚轮，确认标签条同步横向滑动且与拖动横向滚动条滑块等效；标签未溢出与触摸板横向滑动不触发拦截。
  2. 标签溢出时确认「+」按钮始终固定在标签行最右不被顶出视野；点击「+」新建标签自动滚入右侧可见区，地址栏获得输入焦点但不弹出联想列表；再次鼠标点击该输入框才展开历史 / 建议地址列表。
  3. 在联想列表已展开时点击「+」，确认旧下拉收起并保持地址栏聚焦；按 `Ctrl/Cmd+L` 同样只聚焦不弹列表，按 Esc 收起焦点与列表。

> 行为口诀：**「溢出才把纵向滚轮转横向，未溢出与横向手势放行；『+』脱离滚动条带固定最右，新激活标签自动滚入；聚焦地址栏与弹联想列表分离，新建页签 / Ctrl+L 只聚焦，再点输入框才展开」**。
