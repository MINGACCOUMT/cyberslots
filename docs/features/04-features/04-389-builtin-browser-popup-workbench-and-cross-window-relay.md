# 4.389 内置浏览器弹出窗完整工作台、跨窗动作中继与零白屏布局

> 关联契约：829（弹出窗工作台零白屏与 airspace 隔离）、830（跨窗动作中继与宿主鉴权）、831（多 tab 录制/交付身份与草稿修订）、843（主窗右栏保存密码停靠卡与 airspace 冻帧兜底）。代码提交 `27f96dad`、`3fa5ad2b`。

## 背景与判据

内置浏览器弹出为独立 `BrowserWindow` 后，原本住在主窗右侧 dock 的书签、权限确认、密码保存、外发脱敏确认、录制/报错复核与调试/下载抽屉无法在弹出窗使用：弹窗 chrome 只有地址栏与工具栏，用户必须切回主窗面板才能完成确认与交付；同时历史实现为让 HTML 浮层可见，曾把 `WebContentsView` 以 `0×0` 归零隐藏，造成页面白屏/黑屏与 Agent 可见性判断分叉。

本模块判据为**功能设计遗漏补齐 + 跨窗交互/安全/并发收口**：

- 弹出窗自身即完整工作台：所有浮层停靠在 chrome 安全区或右侧/底部工作槽，原生网页 `WebContentsView` 始终保持非零可视（`>= 1×1 DIP`），不再用隐藏页面换取浮层可见；
- 跨窗动作统一走主进程鉴权与幂等中继，主窗重载/崩溃、弹出窗崩溃/重载、取消与超时都有明确终态，绝不无限挂起或静默双发；
- 多 tab 录制、复核与草稿以 `(sessionId, epoch, tabId, surface)` 为稳定身份，串行收口，迟到回包不串台、不误清新编辑。

## 关键实现

### 1. 共享几何求解与零白屏（契约 829）

- **单一几何真源** `src/shared/popupLayout.ts`：`resolvePopupLayout` 同时服务主进程（DIP `WebContentsView.setBounds`）与弹出窗渲染层（`--right-slot-w` / `--bottom-slot-h` / `--chrome-top-h` / Tip 安全边界），输入 `contentWidthDip` / `contentHeightDip` / `zoom` / `baseChromeCssH` / `insets`，输出 `viewBounds`、`effectiveDip`、`effectiveCss` 与 `clamped`；`viewBounds` 宽高恒 `>= 1` DIP，0.75x / 1x / 1.5x 缩放与 `520×380` 最小窗下不产生 `0×0`。
- **主进程适配层** `src/main/webbrowser/popupLayout.ts` 仅 re-export 共享求解器与 `safePopupZoom`；`src/main/webbrowser/popupOverlay.ts` 的 `popupViewBounds` 在无槽位让位时同样保底 `1×1`，`POPUP_VIEW_HIDDEN` 仅保留导出不再用于 UI 浮层隐藏。
- **窗口安全与生命周期** `src/main/webbrowser/popupWindowSecurity.ts`：`attachPopupNavigationGuards` 仅允许 `popup.html` 对应本地 URL 的主帧导航，阻断子帧导航与 `window.open`（外链交 `shell.openExternal`）；`markPopupPending/Ready` + `isPopupReady` 防止 `popup.html` 首帧提交前提前挂载视图；`buildPopupZoomPayload/sendPopupZoomOnReady/syncPopupChromeVars/syncPopupChromeOnLoad` 同步缩放与 chrome 高度变量；`trackPopupTimer/untrackPopupTimer/addPopupCleanup/cleanupPopupLifecycle` 统一回收 `fitTimer` / 800ms 兜底 / 事件监听，`popIn` 与窗口关闭后迟到回调不再重新挂载旧窗。
- **主进程接线** `src/main/webbrowser/WebBrowserService.ts`：`popOut/popIn` 先摘离再挂接并迁移全部页签视图；`fitPopup/scheduleFit/refitPopups/setPopupLayoutInsets` 统一消费求解器，最小化或未就绪时跳过几何写入，主帧重导航清理陈旧 `popupLayoutInsets` 与书签 overlay；`popupLayoutInsets` 上报驱动 `WebContentsView` 让位而非隐藏。
- **HTML 槽位与安全区** `src/renderer/popup.html`：预分配 `#popup-toast-host`（顶部安全区，y=41..71）、`#workbench-right`（含 `#workbench-right-react` 与 `#bm-overlay`）、`#workbench-bottom`、`#ext-overlay`（权限确认）；浮层一律经 `createPortal` 挂入这些非 WCV 槽位，禁止 `fixed inset-0` 与 `document.body` 全屏层。
- **CSS 隔离与作用域补齐** `src/renderer/src/popup/popupWorkbench.css`：不引入全局 Tailwind Preflight / `styles/index.css`，在 `@tailwind utilities` 前补齐 `--tw-*` 默认变量与 `#workbench-shell` / `#popup-toast-host` / `[role='tooltip']` 作用域的 `border-style: solid` / `box-sizing: border-box` 默认规则，并补齐 `.pop-out`、`.brand-sparkle`、`.tip-in/.tip-out` 动效；不覆盖 `#tabs` 与 `-webkit-app-region`。
- **Tip 避让** `src/renderer/src/components/Tip.tsx`：新增 `setTipAvoidRectProvider` / `collisionBoundary` / `registerTipAirspaceHook`，由弹出窗注入当前 WCV CSS 矩形使任意 `<Tip>` 自动避开原生视图；存在边界约束时按安全区夹紧位置并同步计算 `maxH`（含 `boxSizing: border-box` 与内容尺寸观察），长提示不越界伸入 WCV；主窗经 `App.tsx` 注入 dock airspace hook，保持 `Tip` 对 `chatStore/airspaceStore` 零耦合。

### 2. 弹出窗工作台与停靠交互

- **工作台根节点** `src/renderer/src/popup/PopupWorkbench.tsx`：承载 T1 安全区 Toast（含详情面板、`role="status"`/`aria-live`）、右侧槽（密码中断卡 / 外发脱敏确认卡 / 录制复核 / 报错复核 / Toast 详情 / 权限确认）与底部工作台；`DockedOverlay`（`src/renderer/src/web/DockedOverlay.tsx`）实现模态 `role="dialog"` + `aria-modal`、自动聚焦、Tab 焦点圈定、Esc 关闭与焦点恢复；`remoteSendGate` 打开时对顶栏、页签条、书签栏、右槽背景、密码槽与底栏统一施加/解除 `inert`。
- **状态控制器** `src/renderer/src/popup/popupWorkbenchState.ts`：`PopupWorkbenchController` 以单快照 + 订阅驱动 React；负责几何同步（`initLayoutBridge` 监听 `resize` 与 `onWebZoom`，每次变化重跑 `resolvePopupLayout` 并上报 `webPopupLayoutInsets`）、语言切换脏草稿保护（`dirtyKeys` + `permissionOpen/passwordAsk/remoteSendGate/bookmarkModal` 阻断整页重载，`clearPendingLocale` 处理反向切回，`maybeFlushLocale` 在解除阻断后补刷）、自动复核（按 `(epoch,tabId,stopSeq)` 已消费集合 `seenAutoStopKeys`，多 tab 切换不重复弹已关闭复核）、右侧/底部槽状态与 LIFO Esc 栈（`overlay` / `interrupt` / `panel` 三层）。
- **底部工作台** `src/renderer/src/popup/PopupBottomWorkbench.tsx`：调试与下载为两块独立面板（各自标题栏 / 关闭钮 / 拖柄与高度偏好），但同屏互斥显示：切到任一面板时另一面板关闭；Debug 切离仅以 `hidden` + `hiddenInTray` 隐藏保活（筛选 / 草稿 / `webDebugWatch` 不断流），关闭整个底部工作区才卸载并释放租约；`BottomPanelEscSentinel` 仅对当前可见面板生效并在抽屉前压栈，保证浮层优先消费 Esc（2026-12-17 口径，详见 §7）。
- **书签栏与模态** `src/renderer/src/popup/popupBookmarks.ts` + `src/renderer/src/popup/main.ts`：书签表单/管理器停靠右侧槽（360 / 450 / 540px 夹紧），打开/关闭按来源调用 `webPopupOverlay(sessionId, show)` 登记 `bookmarks` reason 以阻断后台 Agent 操作而保持 WCV 非零可见；下拉/右键/溢出走主进程原生 `Menu.popup`；书签表单输入纳入 dirty 保护，`Esc` 顺序为权限 → overlay → interrupt → 书签 → 右侧/底部面板；工具栏与快捷键（`record-review`、`weberrorreport`、`debugdrawer`、`downloaddrawer` 等）在弹出态全部本机承接，`popup/main.ts` 对 `webShortcut` 与录制徽标做上限/去重保护。
- **主窗弹出态收口** `src/renderer/src/components/WebBrowserPanel.tsx` + `src/renderer/src/store/chatStoreCatalogInit.ts`：`popped` 态下主窗停止自动拉取录制快照/自动弹复核、不挂调试/下载抽屉与报错复核，禁用已迁入弹出窗的工具栏入口与 dock 快捷键，避免双窗同弹与 `web.review` airspace 错锁；内嵌态用户停录或收到挂起密码提示时自动展开对应会话 `web` 面板；`App.tsx` 通过 `shouldShowGlobalPasswordPrompt` 在密码卡无法在活动会话网页面板挂载时提供全局兜底且与面板内卡片互斥。

### 3. 跨窗动作中继、宿主鉴权与确认闸（契约 830）

- **宿主鉴权** `src/main/webbrowser/webHostAuth.ts`：`resolveHostSenderRole` / `assertPopupOf` / `assertHostOf` / `assertMainWindow` / `assertAnyHost` / `requireHost` / `requirePopup` / `assertPasswordAnswerSender` / `assertPermissionAnswerSender` 统一校验 IPC 发送方归属，无归属或未知 sender 一律 fail-closed；`routePasswordAsk` / `routeChannelToHost` / `routeDebugChannel` / `routeRecordingChannel` 在弹出态把权限、密码、调试与录制事件单投到 `g.popup`，回嵌态恢复主窗；`src/main/webbrowser/webBrowserIpc.ts` 对书签、下载、Chrome 历史、URL 探测（仅 `http/https`）、外部抓图等通道统一接入主窗/宿主守卫，并对 `webPasswordCapture` 无归属会话与非法决策做拒绝。
- **动作中继** `src/main/webbrowser/webActionRelay.ts`：`WebActionRelay` 按 `(sessionId, requestId)` 做 `inFlight` 单飞 + `completed` 环形缓存（封顶 64），主窗不可用/桥接未就绪/发送失败立即 `outcome:'failed'`；`ackTimeoutMs` 超时结算并回发 `webMainActionCancel`；`attachMainGoneWatch` 监听主窗销毁/崩溃/整页重载（`did-start-navigation` 主帧非 in-place）快速失败既有条目；`attachPopupGoneWatch` 在弹出窗崩溃/重载时按取消了结在途动作与远程闸；`relaySendGate/remigrateSessionGates/answerSendGate` 管理远程脱敏确认闸，`answerSendGate` 强制校验发送方为所属会话 popup 且拒绝已取消/已结算动作的僵尸闸；`cancelSession/dispose` 清理会话与全局资源，日志仅记 `{ requestId, sessionId, action, outcome }`。
- **主窗桥接** `src/renderer/src/store/webActionMainHandler.ts`：`attachWebMainActionBridge` 挂载即上报 `webMainBridgeReady`，收到动作先回 `webMainActionAck`，订阅 `onWebMainActionCancel` 写入带 60s TTL / 128 条上限的取消台账；执行前先查 `shouldAbort`，按动作类型调用 `deliverWebRecording/sendWebErrorReport/sendWebDebugReport/discardWebRecording/focusMain` 并回传 `sessionId`、`outcome`、`cleared`、`message` 与 `toastKind`（`blocked` / `archived` 等统一翻译出可读提示）。
- **Host 抽象** `src/renderer/src/web/host/WebWorkbenchHost.tsx` + `DockWebHost.ts`：把工作台组件对 `chatStore` 的依赖收口为 `WebWorkbenchHost` 接口（`getWebView`、`deliverRecording`、`discardRecording`、`sendErrorReport`、`sendDebugReport`、`cancelDebugSend`、`showToast`、Esc 注册等），Dock 与 Popup 各自实现，弹出窗侧全部经中继并在失败/取消/阻塞时回传结构化结果；`promptDelivery.ts` 增加 `onToast` 重定向，`webSendGateStore.ts` 增加远程确认卡呈现器注册与 `actionRequestId` 关联，`WebPasswordSaveDialog/WebSendConfirmDialog/WebPermissionDialog` 与 `webPasswordStore.ts` 在弹出/回嵌与会话切换间保持单一路由，密码保存失败按 `WebPasswordSaveResult` 弹错并在加密/落盘失败时恢复挂起卡片。

### 4. 多 tab 录制、交付与草稿身份（契约 831）

- **按 tab 串行与停录固化** `src/main/webbrowser/recordArtifacts.ts` + `webAnnotationRecorder.ts`：`withTabRecordSerial` 泛型串行锁覆盖起录/停录/清零/附证；`drainTabRecordSteps` 排空在途步骤；`resolveTargetRecordTab` 区分「未传 tabId」与「给定但不存在」并后者 fail-closed 返回 `null`；`captureValidRecordViewport` / `isRecordViewportShifted` 记录并比较 `{width,height,zoom,preset}`，防止后台 tab 卸载或缩放后被 `0×0` 覆盖导致永久退回缩略图；`resetRecordState` 清空 `recordDrainUntil` / `recordEvidence` / `recordGeneration` 等全部录制字段；停录在 `pushState` 收窄视口前采集大纲与裁图，`recordStopSeq` / `recordStopReason` 保证用户停录自动复核恰好一次，`recordGeneration` 拦截迟到异步步骤复活。
- **IPC 目标身份** `src/shared/ipc.ts` / `src/preload/index.ts` / `src/main/webbrowser/webBrowserIpc.ts` / `webBrowser.ts`：`webRecordSnapshot/Clear/RemoveStep/MoveStep/Attach` 与 `webErrorReport` 全部支持可选 `tabId` + `epoch`，主进程按当前组 `epoch` 与目标 tab 复核，不匹配 fail-closed 返回空/拒绝；弹出窗 `popupWorkbenchState` 校验 `recordingEpoch`，忽略旧 epoch 事件与快照。
- **渲染层单飞与幂等** `src/renderer/src/store/chatStoreWebActions.ts`：`deliverWebRecording` / `sendWebErrorReport` / `sendWebDebugReport` 以会话级在途集合单飞；`deliveringRecordings` 在首个 `await` 前占位；消息已投递但 `webRecordClear` 失败/超时登记 `failedClearBatches`，禁止重复交付并在丢弃/新一轮录制首步/权威快照后解锁；`shouldAbort` 在 `gateWebSend` 前与投递前双检；`removeWebRecordingStep/moveWebRecordingStep/discardWebRecording` 透传 `tabId` 与 `epoch` 并按返回结果决定是否清理本地镜像。
- **表面级草稿修订与粘贴隔离** `src/renderer/src/store/rightPanelMemoryStore.ts`：每个 `(epoch, tabId, surface)` 维护独立 `draftContentRev` 与 `pasteEpoch`，`bumpWebSurfaceDraftRev` / `bumpWebSurfacePasteEpoch` 仅在目标表面生效，`appendSavedWebPasteImage` 新增路径时递增修订；`WebRecordingReview` / `WebErrorReportReview` / `WebDebugDrawer` 提交时记录目标身份与修订号，回包仅在身份与修订仍匹配时清理草稿，跨 tab 切换复位 `busy/sending`，卸载后仅按权威成功回执清理目标 tab 记忆；`usePasteImages.ts` 在 owner/路径切换丢弃旧预览时立即 `revokeObjectURL` 并防重复回收；`useEscClose.ts` 统一多 legacy 浮层仅最上层消费 Esc；`clipboardImageSave.ts` 与 `shortcutFormat.ts` 抽离共享原语供主窗与弹出窗复用。

### 5. 静态守卫

- `scripts/popup-airspace-guard.mjs` 挂入 `typecheck:web`（含 `--selftest`）：
  - `P1-banned-dep`：沿 popup 入口的运行时（传递）import 闭包禁止解析到 `chatStore*` / `airspaceStore*` / `OverlaySurface*` / `styles/index.css`（忽略 `import type`）；
  - `P2-no-window-overlay`：禁止 `<OverlaySurface>`、`mode="window"`、静态/动态 `fixed ... inset-0`（含 `classList.add`）、`createPortal(..., document.body)`；
  - `P3-no-dangerous-html`：禁止 `dangerouslySetInnerHTML`、`outerHTML`、`insertAdjacentHTML` 与未经 `escapeHtml`/静态常量白名单的 `innerHTML`；
  - `P4-no-native-title`：禁止 JSX `title=`、DOM `.title =`、`setAttribute('title', ...)`（原生 tooltip 不受 `Tip` 避让约束）；
  - `--selftest` 覆盖上述正反例（含传递共享组件与动态 className 反例）。

### 6. 主窗右栏保存密码停靠卡与 airspace 冻帧兜底（2026-12-17，契约 843）

- **保存密码卡停靠让位** `src/renderer/src/components/WebPasswordSaveDialog.tsx` / `WebPasswordSaveCard.tsx` / `WebBrowserPanel.tsx`：内嵌态由 `absolute` 叠盖 + `web.passwordAsk` airspace 归零改为占位区上方独立 `shrink-0` 停靠槽（`anchor="dock"`），压缩 `boxRef` 高度但不隐藏网页；`docked` 态收紧为可折行紧凑条（`w-full max-w-full` 不再被 `max-w-[calc(100%-24px)]` 覆盖），新增 `PASSWORD_SAVE_PROTECT_MS = 500` 防误点窗（挂载 / 切 `requestId` / 切停靠 / `guardKey` 展开 / 坐标位移 ≥4px 重新武装）、`Esc` 仅在焦点位于 `[data-web-password-dock]` 内时生效、用户名拆出静态 `webPwSaveUserLabel` 标签与 `data-web-pw-username` 可截断槽（`<Tip onlyOverflow>`）；上方存在其他 modal overlay 时自动 `inert` 且不抢 `Esc`。
- **全局兜底避让与收敛** `WebPasswordSaveDialog.tsx` / `App.tsx`：`anchor="global"` 用 `dockRect()` + `useLayoutWake()` 定位到右侧网页占位左侧（仅极窄左栏才回落 `useAirspaceIntersection`），外部点击不再 `answer('cancel')`，改为收起为带 `KeyRound` 的 36px 小圆钮（保留 5 分钟待保存请求，点开重武装 500ms 保护）；`shouldShowGlobalPasswordPrompt` 与面板内停靠卡保持互斥。
- **槽位高度 DAG 保底** `src/renderer/src/hooks/useDrawerMaxHeight.ts`：新增 `computeSlotMaxHeight` / `useSlotMaxHeightStyle`，按 `data-panel-slot-tier`（0 顶/底栏 → 1 密码停靠槽 → 2 待验收/批注列表 → 3 抽屉）只扣减更低 tier 或同 tier 前驱兄弟并跳过 `position: absolute | fixed` 节点，矮窗口下 `flex-1` 网页占位恒定至少保留 `DRAWER_MIN_PAGE_H`（120px）；`WebBrowserPanel.tsx` 对占位区父级挂 `MutationObserver`（childList）即时唤醒 bounds 重报。
- **airspace 冻帧兜底** `src/main/webbrowser/webFreezeFrame.ts` / `webBrowserIpc.ts` / `webBrowserTypes.ts` / `webTabLifecycle.ts` / `WebBrowserService.ts` / `src/shared/ipc.ts` / `src/preload/index.ts` / `src/renderer/src/web/useWebFreezeFrame.ts` / `WebFreezeOverlay.tsx`：新增主窗专用 `IPC.webFreezeFrame`（`assertMainWindow` 鉴权）；仅在组可见 / 非弹出 / 主窗未销毁且未最小化 / 活动 tab 非故障冻结 / bounds 非零时调用 `webContents.capturePage()`，`withTimeout` 120ms、JPEG 80 超 220,000 base64 字符降档 JPEG 55、仍超限或异常 / 超时则仍先 `hideView()` 再返回 `null`（纯内存直返渲染层，不落盘不进日志）；`WebGroup.freezeSeq` 在 `setBounds` / `hideAll` / `popOut` / `activateTabImpl` / `destroyGroupImpl` 递增，过期捕获回包不得反手归零已恢复视图；渲染层 `useWebFreezeFrame` 在 `hidden && !blocking` 时先请求冻帧再报 `webSetBounds(null)`，`blocking` 直接归零，`WebFreezeOverlay` 以 `bg-bg-canvas` 底衬 + 图像 `opacity/brightness/saturate` 压暗（零 `bg-black/*`）展示冻帧，捕获失败 / 超时 / 测试桩缺方法时回退既有 `airspaceHiddenHint` 文字提示。
- **回归锚点与验证**：`src/main/webbrowser/webFreezeFrame.test.ts`（5 例：可见捕获与隐藏、超时 / 异常仍隐藏、超限降档 / 拒返、`freezeSeq` 过期丢弃、弹出 / 最小化 / 故障早退）、`src/renderer/src/web/useWebFreezeFrame.test.tsx`、`src/renderer/src/components/WebBrowserPanel.airspace.test.tsx`、`WebBrowserPanel.popupFocus.test.tsx`、`AirspaceMigration.test.tsx`、`src/renderer/src/hooks/useDrawerMaxHeight.test.ts`、`src/main/webbrowser/webBrowserIpc.test.ts`。`npm run typecheck` 四段（node / web 含全套静态守卫 / mobile / tests）exit 0，`oxlint` 21 个改动文件 0/0，定向 Vitest 21 文件 **249 例全绿**（按契约 417 **未跑全量 `npm run test:full`**）。**待用户实测**：右栏登录触发保存密码卡应停靠在工具栏下方且网页保持可见；0.5s 内点按钮无效；点卡片外部仅收为钥匙圆钮；拉矮窗口同时展开抽屉 / 待验收 / 密码卡时网页仍保留可见高度；打开设置 / 书签管理器 / 报错复核等 airspace 浮层时原空白块变为柔和压暗的当前网页帧，关闭立即恢复真网页。

### 7. 调试与下载独立面板互斥切换（2026-12-17，代码提交 `cf6e319c`）

- **判据与交互**：用户先要求调试与下载不要放一起切换、应各自独立，随后明确两者**不要同时打开**——点 Debug 只显示 Debug，点 Downloads 后 Debug 消失并显示 Downloads。判据为 **UI 交互优化（用户裁决）**：旧底栏共用一行「调试 / 下载」互斥页签与单一关闭钮/高度，改为同屏互斥但结构各自独立的两块面板。
- **状态与几何** `src/renderer/src/popup/popupWorkbenchState.ts`：`PopupBottomPanel = 'debug' | 'downloads'`，快照由 `bottomTab` / `bottomHeightCss` 拆为 `bottomPanels.{debug,downloads}`（各自 `open`、`heightCss`，默认 260 / 240）；`toggleBottomPanel` / `closeBottomPanel` 统一经 `setBottomPanelOpen`，打开任一面板时关闭另一面板；`reqBottom` 只计当前打开面板并上报弹窗布局求解器，网页视口随面板高度收缩/恢复；仅关闭 Debug 才清 `debug-compose` 脏草稿并中止在途调试发送，切到 Downloads 不触发清理。
- **渲染与保活** `src/renderer/src/popup/PopupBottomWorkbench.tsx` / `PopupWorkbench.tsx` / `main.ts`：移除共用页签栏与总关闭钮；Downloads 保留既有头部，Debug 新增独立标题栏（错误圆点 + 1:1 圆形关闭钮），两面板各自带拖柄并按 `panels[panel].heightCss` 渲染；Debug 切到 Downloads 时以 `hidden` + `hiddenInTray` 保留挂载与 `webDebugWatch` 租约，`BottomPanelEscSentinel` 仅在当前可见面板激活，Esc 关闭当前面板；关闭整个底栏才卸载组件并释放采集。工具栏按钮与 `debugdrawer` / `downloaddrawer` 快捷键分别调用 `toggleBottomPanel`，`active` 态各自读取 `bottomPanels.*.open`。
- **验证与待实测** `src/renderer/src/popup/PopupWorkbench.test.tsx`：覆盖互斥显示、独立高度、关闭按钮、Esc 与 Debug 隐藏保活，并临时改回“同时展开”实现确认用例可判红；定向 Vitest 4 文件 **77 例全绿**（`PopupWorkbench` / `popupReloadAndTabs` / `WebDebugDrawer` / `WebDownloadDrawer`），`npm run typecheck` 四段（node / web 含静态守卫 / mobile / tests）通过，按契约 417 **未跑全量**。**待用户实测**：打开内置浏览器独立窗口，依次点击 Debug → Downloads → Debug，确认每次只显示对应面板、切回后筛选/草稿/采集仍在，关闭当前面板后网页视口恢复。

## 回归锚点

- 主进程：`src/main/webbrowser/popupLayout.test.ts`、`popupOverlay.test.ts`、`popupWindowSecurity.test.ts`、`webHostAuth.test.ts`、`webActionRelay.test.ts`、`webBrowserIpc.test.ts`、`webDebugWatchRegistry.test.ts`、`passwordStore.test.ts`、`externalCapture.test.ts`、`webAnnotationRecorder.test.ts`、`webAgentBridgeHost.test.ts`、`webTabLifecycle.test.ts`、`webPopupBringToFront.test.ts`。
- 渲染层与弹出窗：`src/renderer/src/popup/PopupWorkbench.test.tsx`、`popupBookmarks.test.ts`、`popupTip.test.tsx`、`src/renderer/src/components/WebRecordingReview.test.tsx`、`WebErrorReportReview.test.tsx`、`WebDebugDrawer.test.tsx`、`WebBrowserPanel.popupFocus.test.tsx`、`WebBrowserPanel.keepAlive.test.tsx`、`Tip.test.tsx`、`AirspaceMigration.test.tsx`、`src/renderer/src/store/chatStore.webRecordingDelivery.test.ts`、`chatStoreWebActions.test.ts`、`src/renderer/src/layers/useEscClose.test.tsx`。
- 右栏密码停靠与冻帧兜底：`src/main/webbrowser/webFreezeFrame.test.ts`、`src/renderer/src/web/useWebFreezeFrame.test.tsx`、`src/renderer/src/components/WebBrowserPanel.airspace.test.tsx`、`src/renderer/src/hooks/useDrawerMaxHeight.test.ts`。
- 门禁：`node scripts/popup-airspace-guard.mjs` 与 `--selftest`、`node scripts/arch-budget-guard.mjs`、`node scripts/ipc-surface-parity-guard.mjs`、`node scripts/hooks-guard.mjs`。

## 验证与待真机实测

- 代码提交前实测：`npm run typecheck:node` / `typecheck:web`（含全套静态守卫）/ `typecheck:tests` 通过；`npm run lint` 通过（89 / 基线 105）；定向 Vitest 90 个测试文件、1130 个用例全绿（按契约 417 **未跑全量 `npm run test:full`**）。
- **待用户真机实测**（当前环境未启动真实 Electron 合成器）：
  1. 弹出独立窗在 0.75x / 1.0x / 1.5x 缩放与 `520×380` 最小尺寸下，依次打开书签栏、书签表单/管理器、权限/密码/外发确认、录制/报错复核、调试/下载底栏与 Toast 详情，确认 WCV 无黑边/缝隙/遮挡、Toast 恒在顶部安全区、`<Tip>` 不伸入 WCV。
  2. 外发确认卡打开时键盘 Tab 仅在卡内循环，背景顶栏/底栏/密码槽均为 `inert`；关闭后焦点恢复。
  3. 弹出窗发送录制/报错/调试期间切换 tab、关闭底栏、主窗 `reload()` 或弹出窗崩溃，确认有明确终态提示、不双发、旧 tab 新草稿不被迟到回包清掉。
  4. 弹出窗持有密码保存/权限/外发确认时点回嵌或关闭窗口，确认主窗自动切到对应会话 `web` 面板续显卡片；制造加密/落盘失败时弹出错误提示并保留挂起卡片。
