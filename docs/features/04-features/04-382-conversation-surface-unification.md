# 4.382 对话列宿主统一视口与跨 Portal 上下文归零（StreamViewport / SURFACE_PROFILES / 统一回合目录）

> 2026-12-15 追加（功能设计遗漏收口 · 架构单一真源 + 防退化门禁）。代码提交 `45afe918`。相关契约：111（修订）/ 790（修订）/ 798（修订）/ 816（新增）。

## 一、背景与判据（功能设计遗漏）

桌面端有四个展示对话流的宿主 —— 主对话 `ChatView`（`main`）、右侧分支 `SideChatPanel`（`sidechat`）、总控台详情弹窗 `MissionControlQuickZoom`（`mission-zoom`）、总控台实况网格卡 `LiveSessionCard`（`mission-card`）。它们早已共享底层零件（`MessageList`、`useStickToBottom`、`QuestionPin`、`TurnRail`、`BackToBottom`、`PermissionSheet`），但**没有共享中间层「会话视口壳」与「宿主场景档位表」**，结果各自手拼滚动容器与浮层：

- 2026-12-08 实况卡缺少就地作答面（后补 `PermissionSheet`）；
- 2026-12-14 SideChat 缺少 `QuestionPin` / `BackToBottom`（后补），且无 `TurnRail`；
- 2026-12-15 总控台 Quick Zoom 正文区左右边界与 rail / 输入框不同轴，缺少 `TurnRail` 与普通对话空态；
- 同一天内「宿主身份」被拆成 4 套枚举（`ChatColumnMode` / `ComposerHostMode` / `PermissionSheetHostMode` / `SessionStreamBody.layoutMode`），组件开关默认关闭（opt-in boolean），新宿主漏传一个开关就静默降级；
- `QuestionPin` / `PermissionSheet` 脱离上下文时静默默认 `'chat'`，跨 Portal 后仍继承外层宿主档位。

判据为**功能设计遗漏（多入口设计不一致收口对齐）**：把四类统一宿主收口到「档位表单一真源 + 列壳上下文 + 统一受控视口」，并把不变量写成可执行 Conformance 门禁。

## 二、单一真源与分层

```text
ConversationColumnShell (surface 必填，零 DOM Provider，跨 Portal 归零)
├─ StreamViewport (components/stream/，受控：宿主传入 stick / messages)
│   ├─ MessageList 插槽 + prependBefore / emptyContent / wrapList / footerOverlay
│   └─ 由 SURFACE_PROFILES 驱动的 TurnRail · QuestionPin · BackToBottom · PermissionSheet
├─ Composer (hostMode 由 resolveComposerHostForSurface(surface) 派生)
└─ 宿主专属：searchHighlight / data-chat-scroll(仅 main) / StreamNavigateContext / ForkSeam / LayerScope
```

### 1. 几何真源 `src/renderer/src/components/chatColumnLayout.ts`

- `ChatColumnMode` 扩展为 `'chat' | 'mission-zoom' | 'mission-card'`，`resolveChatColumnLayout(mode)` 返回 `outerGutter / scrollerGutter / scrollOverlayGutter / cardFrame / contentColumn / cardRadiusClass` 六项。
- 导出像素常量与静态 Tailwind 字面量：`CHAT_*`（24 / 24 / `px-6` / `rounded-modal`）、`MISSION_ZOOM_*`（宿主 24 / 外距 12 / 卡片圆角 12 → `px-3` + `rounded-xl`）、`MISSION_CARD_*`（宿主 12 / 外距 6 / 卡片圆角 6 → `px-1.5` + `rounded-md`、滚动区 `px-3.5 py-2.5`）、`COMPOSER_VISUAL_TANGENT_PX = 16`。
- 同心公式：`R_host − outerGutter = R_card`（`mission-zoom`: 24−12=12；`mission-card`: 12−6=6），且 16px 切点处圆弧落差 ≤1.5px；`mission-card` 不套用 16px 直线切点（`tangentInsetPx: null`，走紧凑边距）。

### 2. 场景档位表 `src/renderer/src/components/stream/conversationSurface.ts`

- `SURFACE_PROFILES: Record<UnifiedConversationSurface, ConversationSurfaceProfile>` 穷举四类统一宿主（`main` / `sidechat` / `mission-zoom` / `mission-card`），字段：`columnMode`、`composerHostMode`（`sidechat` 为 `'sidechat-exempt'`）、`permissionHostMode`、`dataChatScroll`、`scrollerTabIndex`、`scrollerFocusVisibleRing`、`scrollerQuiet`、`overscrollContain`、`contentContainerClass`、`turnRail`（含 `compactHit`）、`questionPin`、`backToBottom`、`permissionSheet`、`concentricGeometry`。
- 每个能力开关为判别联合：`{ enabled: true }` 或 `{ enabled: false, reason: string }` —— 禁用必须写明理由（如 `mission-card` 关闭 `TurnRail` / `QuestionPin` 的 400px 紧凑卡原因）。
- 能力矩阵：`main` / `sidechat` / `mission-zoom` 开启 `TurnRail + QuestionPin + BackToBottom + PermissionSheet`；`mission-card` 仅开启 `BackToBottom + PermissionSheet`，且 `dataChatScroll: false`（全局 `[data-chat-scroll]` 仅 `main` 独享）。
- 豁免清单 `EXEMPT_CONVERSATION_SURFACES` 显式登记 `subagent-inline`（`TranscriptPane`）、`subagent-modal`（`SubagentTranscript`）、`race-lane`（`RaceLane`）及理由：子代理转录消费 `SubagentTranscriptEntry`、无轮次概念；赛马泳道有独立双滚动结构与 `RaceSteerRail` / `RaceInterventionDock`。
- `STICK_TO_BOTTOM_REGISTERED_CALLERS` 登记全仓 `useStickToBottom` 生产调用方（5 处）；`REGISTERED_PORTAL_RESET_OWNERS` 登记全部跨 Portal 归零入口；`resolveComposerHostForSurface(surface)` 驱动各宿主 `Composer.hostMode`。

### 3. 列壳上下文 `src/renderer/src/components/stream/ConversationColumnShell.tsx`

- 零 DOM 包裹的 `ConversationColumnShell({ surface, children })`（仅 Provider，不破坏 flex 链与 `firstElementChild` / `nextElementSibling` 结构）。
- 无静默默认值：`useConversationSurface()` 脱壳抛错；`ConversationSurfaceReset` 以 `PORTAL_RESET` 哨兵显式归零，`useConversationSurfaceState()` 区分「独立单测无壳（`surface=null, isPortalReset=false`）」与「跨 Portal 未建新壳（`isPortalReset=true`）」。
- 跨 Portal 归零入口：`LayerSurface`（仅真正 portal 分支归零，inline 降级保留上下文）、`PopoverSurface`、`Tip`、`Select`、`UndoConfirmDialog`（进度 Portal）、`Composer` 私有 `Dropdown`。`QuestionPin` / `PermissionSheet` / `TurnRail` 在 `isPortalReset && 缺少显式 prop` 时 fail-fast 抛错，杜绝静默回退 `'chat'`；`PermissionSheet` 跨 Portal 必须同时有 `hostMode` 与 `columnLayout` 两参。

### 4. 统一受控视口 `src/renderer/src/components/stream/StreamViewport.tsx`

- 受控契约：宿主保留数据切片（`SideChatPanel` 的 `forkSeedCount`、`LiveSessionCard` 的 `sliceRecentTurns`）与 `useStickToBottom` 实例（含会话滚动缓存 / `interrupt` / 前插确认），视口只接收 `surface / sessionId / messages / stick` 及可选 `onScroll`、`onBeforeJump`、`scrollerStyle`、`showList`、`prependBefore`、`emptyContent`、`wrapList`、`footerOverlay`、`suppressPermissionSheet`、`hidePermissionSheet`、`permissionFallbackMessages`。
- 装配内容：滚动容器（`data-stream-surface`、`data-chat-scroll` 仅 `main`、`tabIndex=0` + `role="region"` + `aria-label` + `focus-visible` 内嵌环仅 `mission-zoom` 等由档位驱动）、同轴内容列（`layout.contentColumn` + `contentContainerClass`）、`TurnRail` / `QuestionPin` / `BackToBottom` / `PermissionSheet` 全由档位驱动；返回 Fragment 保持 `scrollWrap.nextElementSibling === [data-permission-sheet]` 兄弟结构。
- 无壳单测（如直接挂 `SessionStreamBody`）自动补一层 `ConversationColumnShell`；`surface` 与外壳不一致或两者皆缺时 fail-fast 抛错。

### 5. 四宿主迁移

- **`ChatView`（`main`）**：`<ConversationColumnShell surface="main">` + `<StreamViewport surface="main">` + `<Composer hostMode={resolveComposerHostForSurface('main')} />`；`TurnRail` / `QuestionPin` 与 `MessageList` 消费同一份含 `pendingMessages` 的 `messages`；`TurnRail` 静息命中宽恢复 `w-9`；`[data-chat-scroll]` 仅此处输出。
- **`SideChatPanel`（`sidechat`）**：`<LayerScopeProvider scope="window">` + `<ConversationColumnShell surface="sidechat">` + `<StreamViewport surface="sidechat">`（`prependBefore=<ForkSeam>`），新增分支内 `TurnRail`（严格按 `forkSeedCount` 切片，不显示父历史）；mini composer 显式豁免（`composerHostMode: 'sidechat-exempt'`），几何改走 `resolveChatColumnLayout('chat')`；`LayerScopeProvider scope="window"` 使分支内 `ColumnOverlay`（如 `UndoConfirmDialog`）按「父 W 提升」进入 window root，不再落进主对话列的 `LayerRoot scope="column"`。
- **`SessionStreamBody`（`mission-card` / `mission-zoom` 共享）**：`surface` 改为必填 `'mission-card' | 'mission-zoom'`；删除 `layoutMode` / `showPermissionSheet` / `permissionHostMode` / `showTurnRail` / `showQuestionPin` / `containOverscroll` 等零散布尔，仅保留 `suppressPermissionSheet` 与 `hidePermissionSheet`；`PrependAnchorGuard` 经 `wrapList` 保持原包装位置；`min-h-[72px]` 仅在 `mission-card` 且审批卡可见时生效。
- **`MissionControlQuickZoom`（`mission-zoom`）**：`<ConversationColumnShell surface="mission-zoom">` + `SessionStreamBody surface="mission-zoom"` + `Composer hostMode={resolveComposerHostForSurface('mission-zoom')}`；复用 `ChatStreamEmptyState`（`hydrateError={model.hydrateError ?? model.liveLoadError}` 兜底尾段读取失败）；`hidePermissionSheet={!open}` 在离场动画期保持审批卡挂载但立即 `hidden + inert + aria-hidden`，保留草稿且不出现双审批卡。
- **`LiveSessionCard`（`mission-card`）**：`<ConversationColumnShell surface="mission-card">`（零额外 DOM）+ `SessionStreamBody surface="mission-card"` + `suppressPermissionSheet={quickZoomActive}` + `Composer hostMode={resolveComposerHostForSurface('mission-card')}`；`overscrollContain: false` 保持卡内滚到边后滚轮接力外层看板。
- **空态复用**：提取 `ChatStreamEmptyState`（`BrandHero` + 加载 / 报错重试 / 首次引导），由 `ChatView` 与 `MissionControlQuickZoom` 共用。

### 6. 浮层与交互加固

- **`TurnRail`**：`compactHit` 档位区分 —— `main` / `sidechat` 静息 `w-9`、悬停 `w-9`（外层 `pl-1` + `w-9` = 40px 恰好贴正文左缘）；`mission-zoom` 静息 `w-5`、悬停 `w-6`、波形最大宽 22px（4+24=28px 不越入正文左缘）；悬停态用 `hoveredTurnId` 反查下标，>24 轮抽稀重排时浮卡不漂移；`sessionId` 切换或回落 `< MIN_TURNS` 时清理延时器并复位悬停；预览卡按视口高度上下限幅；`[data-msg-id]` 统一走共享 `escapeCssAttrValue`。
- **`PermissionSheet`**：`hidden` 离场态通过 `useLayoutEffect([hidden, hasRenderedSheet])` 同步 `inert` 并 blur 内部焦点；`fallbackMessages` 兼容未水合尾段与 `pendingRequest`。
- **`PopoverSurface` / `Tip` / `Select` / `UndoConfirmDialog`**：portal 内容根部包 `<ConversationSurfaceReset>`，无渲染结构变化。
- **`QuestionPin` / `PermissionSheet` / `TurnRail`**：新增 `data-question-pin` / `data-permission-sheet` / `data-turn-rail` / `data-back-to-bottom` 契约标记，供运行时矩阵测试断言。

## 三、跨端回合目录（`@shared/turnOutline` + 移动端 `TurnOutlineSheet`）

- **共享真源 `src/shared/turnOutline.ts`**：新增 `escapeCssAttrValue`、`normalizePendingEchoId`、`isTurnProgressMessage`；`isTurnProgressMessage` 把 `system` 与 `sessionLevel` `plan` 排除出进度，把 `raceResult` / `<session_link_return>` 等非提问 `user` 消息计为进度。
- **`collectTurnOutline` 两步过滤**：先对 `turnId === -1` 乐观消息做 ID / 剥 `steer-` / `disp-` 前缀 / 同文回显去重得到 `keptEntries`，再用 `keptEntries[k+1].pos` 作为 `turnId === 0` 历史回答扫描上界（不再被被跳过的重复 pending 截断）；同文回显只在「最近一条 `turnId >= 0` 持久化提问且中间无回合进展、不越过其他持久化回合」时判重；`rawText.trim().length > 0` 才参与文本匹配（纯空白正文配不同附件不误吞）。
- **移动端 `TurnOutlineSheet.mergeTurnOutlineItems`**：移除全局 `seenTexts`；仅按 ID / 剥前缀精确去重 + 「远端未回复尾轮与本地无进展 pending 同文」局部去重；跨过任意局部 `turnId >= 0` 回合后收口（`consumedTailTextEcho = true`）；`msgById` 优先取 `local.msgIndex` 且不被 `turnId: -1` 覆盖持久化项；`resolveActiveTurnId` 两处选择器走 `escapeCssAttrValue`；自动采样 / 列表居中 effect 通过 `turnsRef` 与流式增量解耦（`text.delta` 不再每帧重置目录滚动位置）。

## 四、测试与防退化门禁

- **`test/conformance/conversationSurfaces.conformance.test.ts`（6 条，均带反例自检）**：
  1. `SURFACE_PROFILES` / `EXEMPT_CONVERSATION_SURFACES` 完备且所有 `enabled: false` 必带 `reason`；
  2. 同心圆角（`hostRadius − outerGutter === cardRadius`）、切点弧高与 `resolveChatColumnLayout` / 宿主圆角类名 / `index.css` 滚动条宽度（4px）/ `resolveComposerHostForSurface` 跨源一致；
  3. 反向扫描 `src/renderer/src/**` 全部 `useStickToBottom` 调用点（覆盖别名 / 命名空间 / `require`），集合必须与登记表完全一致；
  4. `[data-chat-scroll]`（直接 JSX / spread / `createElement` / `setAttribute` / `toggleAttribute` / `dataset`）仅允许在 `StreamViewport.tsx` 创建且仅 `main` 启用；
  5. 四大宿主与 `SessionStreamBody` 的正向接线（`StreamViewport` / `SessionStreamBody` / `Composer` 必须落在对应 `ConversationColumnShell` 直接子级）+ 反向禁止直挂 `QuestionPin` / `TurnRail` / `BackToBottom` / `PermissionSheet` 及旧布尔 prop（AST 覆盖别名 / 命名空间 / spread / `createElement`）；
  6. 全部 `REGISTERED_PORTAL_RESET_OWNERS` 的 `createPortal` 第一实参必须以 `<ConversationSurfaceReset>` 为最外层根（仅 `const` 绑定可解析，`let` 重赋值 / 内层遮蔽均判红），并反向扫描列内可达组件不得有未登记 Portal。
- **`src/renderer/src/components/stream/StreamViewport.test.tsx`**：4 宿主独立产品期望能力矩阵（`data-chat-scroll` / `tabIndex` / focus ring / `scroll-quiet` / `overscroll-contain` / `TurnRail` 命中宽 / `QuestionPin` / `BackToBottom` / `PermissionSheet`）、空态与 `atBottom` 切换、回底点击、`onBeforeJump` 打断、`wrapList`、`suppressPermissionSheet` / `hidePermissionSheet`、`LayerSurface` / `PopoverSurface` / `Tip` / `Select` / `UndoConfirmDialog` / SideChat 跨 Portal 归零与 inline 不误归零、跨 Portal 缺 prop fail-fast。
- **几何测试真源 `src/renderer/src/test-utils/columnGeometry.ts`**：合并 `ChatColumnAlign.test.tsx` / `SideChatPanel.layout.test.tsx` / `MissionControlQuickZoom.align.test.tsx` 三份重复盒模型求解器；解析 `p/px/pl/pr/pb/m/ml/mr/mx/mx-auto/absolute+right/flex justify-center/border/max-w/w/rounded-*/[scrollbar-gutter:stable]`，`absolute` 以定位祖先 padding-box 为基线，未识别几何 token 立即 fail-fast。
- **其它回归锚点**：`ChatColumnAlign.test.tsx`、`SideChatPanel.layout.test.tsx`（含 360/400px 窄栏 `TurnRail` 命中与 `ForkSeam` 跳转）、`TurnRail.test.tsx`（`compactHit`、特殊字符 id、低视口预览限幅、悬停锁定 / 切会话复位）、`MissionControlQuickZoom.align.test.tsx`（宽/窄窗 × 有无滚动条 0px 对齐、Tab 焦点环、空态/错误重试）、`MissionControl.live.test.tsx`（离场期唯一审批卡 + 草稿保活）、`src/shared/turnOutline.test.ts`、`mobile/src/components/TurnOutlineSheet.test.tsx`。

## 五、关键文件

- 几何与档位：`src/renderer/src/components/chatColumnLayout.ts`、`src/renderer/src/components/stream/conversationSurface.ts`、`src/renderer/src/components/composer/ComposerEmbeddedShell.tsx`
- 视口与列壳：`src/renderer/src/components/stream/ConversationColumnShell.tsx`、`src/renderer/src/components/stream/StreamViewport.tsx`、`src/renderer/src/components/ChatStreamEmptyState.tsx`
- 浮层组件：`src/renderer/src/components/{QuestionPin,PermissionSheet,TurnRail,BackToBottom}.tsx`、`src/renderer/src/components/{PopoverSurface,Tip,Select,UndoConfirmDialog}.tsx`、`src/renderer/src/layers/LayerSurface.tsx`、`src/renderer/src/components/Composer.tsx`
- 宿主：`src/renderer/src/components/{ChatView,SideChatPanel}.tsx`、`src/renderer/src/components/mission/{SessionStreamBody,MissionControlQuickZoom,LiveSessionCard}.tsx`
- 跨端回合目录：`src/shared/turnOutline.ts`、`mobile/src/components/TurnOutlineSheet.tsx`
- 测试与门禁：`test/conformance/conversationSurfaces.conformance.test.ts`、`src/renderer/src/components/stream/StreamViewport.test.tsx`、`src/renderer/src/test-utils/columnGeometry.ts`、`src/renderer/src/components/mission/MissionControlQuickZoom.align.test.tsx`

## 六、验证与待实测

- **定向 Vitest（按契约 417 未跑全量）**：30 文件 / 442 例全绿（`conversationSurfaces.conformance`、`StreamViewport`、`ChatColumnAlign`、`SideChatPanel.{layout,scrollPin,undo,filePreview}`、`MissionControlQuickZoom.align`、`MissionControl.{live,layout}`、`PermissionSheet.{layout,test}`、`QuestionPin`、`TurnRail`、`BackToBottom`、`ChatView.hydrateLoading`、`useStickToBottom`、`PopoverSurface`、`Tip`、`Select`、`UndoConfirmDialog`、`EditCard.align`、`Composer.queueAlign`、`LayerSurface`、`ColumnOverlay`、`OverlaySurface`、`turnOutline`、`questionPin`、`turnFold`、`TurnOutlineSheet`）。
- **类型检查**：`typecheck:node` / `tsc --noEmit -p tsconfig.web.json --composite false` / `typecheck:mobile` / `typecheck:tests` 全通过。
- **静态门禁**：33 文件 `oxlint` 0 warning / 0 error、`npm run lint`（90 ≤ 基线 105）、`verify:artifacts`、`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `interaction-state-guard` / `perf-hygiene-guard` 全通过。
- **待用户实测**：① 总控台 Quick Zoom 宽/窄窗与有无滚动条下正文 / `QuestionPin` / `PermissionSheet` / `TopRails` / 输入框切点 0px 对齐；含 ≥2 轮会话出现左缘 `TurnRail` 且静息/悬停不压正文，预览卡低视口不被裁切；空/加载失败态显示同款占位与重试；关闭 Quick Zoom 离场 100ms 内重开草稿保留且全程仅一张可交互审批卡；② 主对话 `TurnRail` 触发热区恢复 `w-9`，`Esc` 焦点乒乓不变；③ SideChat 分支 ≥2 轮出现 `TurnRail`（不含父历史）、窄至 360–400px 命中不压正文、分支内撤销确认框居中于 window 层而非主列；④ 移动端回合目录在流式输出时手动上翻不被重置、重复发送同文提问不被历史同文误吞。

> [← 返回总览](../index.md)
