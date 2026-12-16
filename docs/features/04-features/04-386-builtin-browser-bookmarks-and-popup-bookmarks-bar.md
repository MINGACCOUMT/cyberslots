# 内置浏览器 Chrome 风格书签管理与弹出窗书签栏

> 2026-12-16 · 归属模块：内置浏览器（`src/shared/bookmarks.ts` / `src/main/webbrowser/**` / `src/renderer/src/components/bookmarks/**` / `src/renderer/src/popup/**`） · 相关契约：89 / 104 / 826

## 1. 背景与判据

用户反馈三点：内置浏览器里已有的书签无法编辑；把内置浏览器弹出为独立窗口后，既不能添加书签也看不到书签栏；希望参考 Chrome 的逻辑与交互补齐完整的书签管理能力。

判据：**功能设计遗漏补齐 + Chrome 交互对齐的新功能收口**。旧实现只有「新增 / 删除一维列表」，没有文件夹层级、编辑对话框、管理器与弹出窗入口，Dock 与弹出窗也没有共享的权威书签态。本次将书签模型升级为 V2 并在主进程建立单一真源，Dock 与独立弹出窗（Popup）双端实时同步。

## 2. 关键实现

### 2.1 共享书签模型与纯逻辑（`src/shared/bookmarks.ts` / `src/shared/webBrowser.ts`）

- 书签模型升级为 V2：`bar`（书签栏）与 `other`（其他书签）双根节点、任意嵌套文件夹、显式 `order` 与跨目录移动（`WebBookmarkMoveInput`），CRUD 结果统一返回 `WebBookmarkMutationResult`（含 `error?: 'invalid-url' | 'invalid-title' | 'not-found' | 'cycle' | 'invalid-parent' | 'cap-reached' | 'locked' | 'persist-failed'`）。
- URL 规范化：支持域名、域名 + 端口、IPv4、IPv6、大小写不敏感的 `localhost:port` 补全协议，拦截 `javascript:` / `data:` / `file:` 等非 HTTP(S) 协议。
- 标题与文件夹名截断使用 `@shared/text` 的 `cutText`，避免在 UTF-16 代理对中间切开；搜索、防成环校验（`wouldCreateBookmarkFolderCycle`）、子树收集（`collectDescendantFolderIds` 返回 `Set<string>`）均为纯函数。
- Netscape HTML 导出 / 解析：区分 `bar` / `other` 根节点（导入 `other` 时剥离冗余根段，导出→清空→导入不套娃）；去重单位为「父文件夹 + 规范化 URL」，允许不同文件夹保存同一 URL。

### 2.2 主进程持久化、迁移与导入（`src/main/webbrowser/bookmarks.ts` / `chromeImport.ts`）

- `userData/web-bookmarks.json` V2 落盘；V1 迁移前必须先把原始 V1 文件以**排他创建**方式完整备份为 `web-bookmarks.v1.bak`：先写独立临时文件并循环 `writeSync` 写满、`fsync`，再经 `linkSync` 原子暴露，最后异步清理临时文件（仅清理本次成功创建的临时文件）。`.v1.bak` 已存在且内容与当前 V1 原档一致才复用，内容不符则另起带时间戳 + 随机 UUID 的防冲突备份；备份失败即中止 V2 覆盖并保留原始文件。
- 高版本文件（`version > 2`）进入只读锁定：快照携带 `locked: true`，所有 CRUD、书签栏显隐、HTML/Chrome 导入导出均不修改内存快照并显式返回 `locked` 错误。
- 普通落盘失败（目录被占用、写盘异常等）事务回滚内存缓存并返回 `persist-failed`，不再静默返回成功。
- 读取设内存硬上限：HTML 导入 16 MiB、Chrome `Bookmarks` JSON 32 MiB，统一走单句柄有界读取 `readFileBoundedUtf8`（最多读 cap+1 字节，消除 stat→read 竞态）。
- Chrome 导入改为结构化传递 `{ rootId, folderSegments }`，文件夹名内的 `/` 不再被误拆层级；导入结果带 `changed` 与错误回执，仅标题更新同样触发广播。

### 2.3 主进程服务、原生菜单与 IPC（`webBookmarkHost.ts` / `webBookmarkMenu.ts` / `WebBrowserService.ts` / `webBrowserIpc.ts` / `webSessionPartition.ts` / `shared/ipc.ts` / `preload/index.ts`）

- `WebBookmarkHost` 收口全部书签动作与广播：`IPC.webBookmarksChanged` 同时下发主窗与弹出窗，保证 Dock / Popup 双端快照同源；HTML 导出在同一份不可变快照上生成文件正文与条目数。
- 弹出窗叠加层按来源计数（`WebGroup.popupOverlayReasons` 管理 `permission` / `bookmarks`），仅用于驱动 Agent 可见阻断标记（`popupOverlayOpen` / `agentViewReady`）；2026-12-16 后续弹出窗工作台改造（代码提交 `27f96dad`，详见 [04-389](04-389-builtin-browser-popup-workbench-and-cross-window-relay.md)）已取消「归零 WCV 换浮层可见」，页面让位统一由 `popupLayout` 求解、`WebContentsView` 恒保持非零可视；新弹出与回嵌时清空计数防继承陈旧阻断态。
- 弹出窗书签栏显隐联动视口高度：`POPUP_CHROME_TOTAL_H`（74 DIP）+ 书签栏高度（28 CSS px，经 `cssPxToDipLength` 换算）决定页面 `fitPopup` 的顶部偏移（显示 102 / 隐藏 74）。
- 弹出窗内书签栏下拉、溢出 `»`、右键与 `···` 更多菜单走主进程原生 `Menu.popup`（`webBookmarkMenu.ts` 纯函数构建模板），绕过 `WebContentsView` airspace 遮挡；菜单动作结果（`mutation-error` / `html-import-result` / `html-export-result`）回传 Popup 提示。
- 快捷键路由：弹出窗内 `Ctrl/Cmd+D`、`Ctrl/Cmd+Shift+B`、`Ctrl/Cmd+Shift+O`、`Ctrl/Cmd+L` 路由至 Popup 而非主窗；主窗 Dock 内 `Ctrl/Cmd+Shift+B` / `O` / `D` 在面板内拦截并阻止冒泡。
- 文件对话框调用与读写 rejection 统一映射为 `read-failed` / `write-failed` / `locked` 错误回执，不产生未处理 Promise rejection。

### 2.4 桌面 Dock 端 UI（`src/renderer/src/components/bookmarks/**` / `WebBrowserPanel.tsx`）

- `useWebBookmarks`：书签状态、跨端同步、首次 `cs.webShowBookmarks` 本地偏好迁移（锁定态跳过并提示一次）、星标操作代次防过期回包覆盖其他模态。
- `BookmarkBar`：Chrome 风格书签栏，展示书签栏下文件夹 + 书签；容器宽度不足时两阶段测量（先全量测量再收敛）折叠尾部到 `»` 溢出菜单，`ResizeObserver` 随「是否渲染条目容器」动态挂载，空栏→新增首条书签后缩窄同样出现 `»`；支持拖拽排序 / 拖入文件夹、中键新标签、右键行级锚定菜单；「其他书签」非空时钉在右侧。
- `BookmarkFolderMenu`：文件夹 / 溢出下钻菜单，支持返回上级、在新标签页打开、全部打开。
- `BookmarkContextMenu`：书签 / 文件夹 / 书签栏右键菜单（打开、新标签页打开、全部打开、复制网址、编辑 / 重命名、删除、添加书签 / 文件夹、显示书签栏、书签管理器），锚定目标行矩形（向下锚行底 / 向上锚行顶）。
- `BookmarkEditDialog`：添加 / 修改书签与新建 / 重命名文件夹，内联新建文件夹、主题化 `<Select>` 文件夹选择器、提交忙碌锁与错误提示。
- `BookmarkManagerDialog`：双栏书签管理器（左树 + 右列表 / 搜索结果），支持即时搜索、拖拽与上下移动重排、非空文件夹确认删除、HTML 导入 / 导出、Chrome 导入设置跳转；导入导出显式区分取消 / 超限 / 锁定 / 写盘失败。
- 星标语义对齐 Chrome：未收藏创建后弹出「已添加书签」编辑框，已收藏为「编辑此书签」并进入编辑流程（删除入口在对话框内）。

### 2.5 独立弹出窗 UI（`src/renderer/popup.html` / `src/renderer/src/popup/**`）

- `popupBookmarks.ts`（原生 TS，零 React，适配 WCV airspace）：弹出窗书签栏（溢出折叠、文件夹 / 右键 / `···` 原生菜单）、星标添加 / 编辑模态、双栏书签管理器与删除文件夹确认框；模态打开 / 关闭成对调用 `webPopupOverlay` 登记 / 释放 `bookmarks` 来源的 Agent 阻断（后续 `27f96dad` 起停靠右侧工作槽并通过 `onModalLayout` 缩窄让位，见 [04-389](04-389-builtin-browser-popup-workbench-and-cross-window-relay.md)），输入类模态禁止点遮罩误关。
- 模态导航代次与被动快照重绘解耦：`onWebBookmarksChanged` 刷新管理器内容时不让在途导入 / 导出 / 星标操作失效，不重建搜索输入框；外层表单与内联新建文件夹共用同一提交锁，防双击重入与并发提交；管理器新操作开始与成功时清除旧错误提示。
- 快捷键提示按平台生成（macOS 显示 `Cmd+D`，其余 `Ctrl+D`），i18n 英文词典无中文残留；禁用原生 `title` 与 `<select>`，统一走 `popupTip` 与自绘下拉。

## 3. 涉及文件

- 共享层：`src/shared/webBrowser.ts`、`src/shared/bookmarks.ts`、`src/shared/bookmarks.test.ts`、`src/shared/ipc.ts`
- 主进程：`src/main/webbrowser/bookmarks.ts`、`src/main/webbrowser/webBookmarkHost.ts`、`src/main/webbrowser/webBookmarkMenu.ts`、`src/main/webbrowser/webBrowserIpc.ts`、`src/main/webbrowser/WebBrowserService.ts`、`src/main/webbrowser/webBrowserTypes.ts`、`src/main/webbrowser/webSessionPartition.ts`、`src/main/webbrowser/chromeImport.ts`、`src/preload/index.ts`
- 桌面 Dock：`src/renderer/src/components/WebBrowserPanel.tsx`、`src/renderer/src/components/bookmarks/useWebBookmarks.ts`、`BookmarkBar.tsx`、`BookmarkFolderMenu.tsx`、`BookmarkContextMenu.tsx`、`BookmarkEditDialog.tsx`、`BookmarkManagerDialog.tsx`、`src/renderer/src/i18n/domains/panels.ts`
- 弹出窗：`src/renderer/popup.html`、`src/renderer/src/popup/main.ts`、`src/renderer/src/popup/popupBookmarks.ts`、`src/renderer/src/popup/popupBookmarksI18n.ts`
- 回归测试：`src/shared/bookmarks.test.ts`、`src/main/webbrowser/chromeImport.test.ts`、`src/main/webbrowser/webBookmarkMenu.test.ts`、`src/main/webbrowser/webPopupBringToFront.test.ts`、`src/main/webbrowser/popupOverlay.test.ts`、`src/renderer/src/components/bookmarks/BookmarkUI.test.tsx`、`src/renderer/src/components/WebBrowserPanel.popupFocus.test.tsx`、`src/renderer/src/popup/popupBookmarks.test.ts`、`src/renderer/src/popup/popupTip.test.tsx`

## 4. 验证与验收

- **定向单测（按契约 417 未跑全量）**：14 个相关测试文件 **130 例全绿**（书签纯逻辑 / V1 迁移与只读锁 / 备份短写与临时文件所有权 / Chrome 导入 / 原生菜单模板 / 弹出窗叠加层来源计数与快捷键路由 / Dock 书签栏与管理器 UI / Popup 书签栏与模态竞态 / i18n parity 与英文纯度 / 主题 token 与排版门禁）。
- **静态检查**：`NODE_OPTIONS="--max-old-space-size=4096" npm run typecheck`（`typecheck:node` / `typecheck:web` 含 `hooks-guard`、`airspace-guard`、`check-reuse`、`ui-guard`、`arch-budget-guard`、`contract-verify`、`ipc-surface-parity-guard`、`perf-hygiene-guard`、`interaction-state-guard` 等全套守卫 / `typecheck:mobile` / `typecheck:tests`）通过；`npm run lint` 通过（违规 90 / 基线 105，零新增）；`node scripts/scope-guard.mjs --scope .dev/scope-bookmarks.json` 本功能改动 0 越界。
- **独立只读复审**：Kimi XAgent（`kimi/k3.1-pro`）经 6 轮审核闭环（19 + 11 + 5 + 3 + 1 项问题全部修复并补回归测试），第 6 轮结论 **`AUDIT_PASS: No issues found.`**。
- **待用户实测**：
  1. 在右侧内置浏览器打开任意网页 → 点击地址栏星标收藏，确认弹出「已添加书签」对话框，可修改名称 / 网址 / 所属文件夹或内联新建文件夹；再次点击星标进入「编辑此书签」并可删除。
  2. 在书签栏与书签管理器（`Ctrl/Cmd+Shift+O`）中测试右键编辑、新建文件夹、删除非空文件夹确认、搜索、拖拽重排、HTML 导入 / 导出与「从 Chrome 导入」跳转。
  3. 将内置浏览器弹出为独立窗口 → 确认地址栏右侧星标与 `···` 菜单可用，`Ctrl/Cmd+Shift+B` 切换书签栏显示时下方网页视口高度同步让出 / 收回，文件夹与右键菜单以原生菜单弹出不遮挡网页。
  4. 在 Dock 与 Popup 任一端增删改书签或切换书签栏显隐，确认另一端即时同步；权限确认框与书签模态交错打开 / 关闭时 Agent 阻断按来源维持与解除，网页始终保持可见且不被遮挡。

> 行为口诀：**「书签只有一个主进程真源，V1 迁移先原子留底再覆盖、高版本只读锁一律显式报错；Dock 与弹窗只吃快照广播，弹窗叠加层按来源计数，全部关闭才让网页回来」**。
