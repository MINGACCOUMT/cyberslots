# 4.369 双端未读金点判定单一真源与折叠尾段未读透出（手机端位置组 / 桌面侧栏）

## 背景与用户诉求

用户附手机端首页截图提问：「CyberSlots 也没有未读，为何折叠后右侧有小黄点」——`cyberslots` 位置组折叠态右侧亮着品牌金未读点，展开后组内卡片却一个未读点都没有；随后要求「处理好」。同轮排查发现桌面侧栏存在同一类口径分叉，且两端都缺一块能力：**被默认展示上限截断（前 7 棵）的第 8 条及之后的未读会话，折叠组头与「展开更多」按钮都没有任何未读提示**。

## 根因与定性

**属功能设计遗漏（同一交互多入口只规划了一条 + 折叠尾段未规划未读可见性），不是纯代码 bug。**

- **同一枚未读金点被四处各写一份判据**：手机端卡片（`SessionCard`）写了「非忙 / 非 `awaiting` / 非后台挂起 / 非赛马等待决策」四道压制；手机端折叠组头（`PositionGroupHeader`）只判 `s.unread && s.updatedAt > locallyRead`；桌面侧栏行（`RowIndicator`）只判裸 `meta.unread`；桌面折叠摘要（`CollapsedSummary`）只判 `sessions.some(m => m.unread)`。四处口径互不一致，主进程在开始新一轮回合时又不会清 `meta.unread`（重启恢复还会按 `meta.unread || wasActive` 置真），于是「运行中残留 `unread`」这条路径在卡片侧被压住、在组头侧照常点亮 —— 用户看到的就是「展开没有、折叠有」。
- **折叠态与分页尾段没规划「未读在哪里」**：组内条目超出 `GROUP_VISIBLE_DEFAULT = 7` 棵后，第 8 条起的未读会话既不参与任何可见信号，也未把未读状态透出到「展开更多（剩余）」按钮上，用户必须逐档点开才能发现。

## 判据单一真源（`src/shared/sessionActivity.ts`）

新增 `isSessionUnreadVisible(session, activity?, locallyReadAt?)`（+ `UnreadDisplayInput` 类型），放行条件四条同时成立：

1. 本体 `unread === true`；
2. 未被本机已读账覆盖（`locallyReadAt >= session.updatedAt` 即视为已读，桌面侧不传该参）；
3. 本体处于可收口空闲态（`status === 'idle' | 'closed'`）且未被打断；
4. 若传入综合活跃快照，则要求 `activity.displayPhase === 'idle'` —— 运行中 / 后台在跑 / 投递在途 / 赛马在跑或待决 / 启动中 / 报错 / 待处理残留的 `unread` 一律不亮。

该符号已登记进 `scripts/check-reuse.mjs` 的 `REPEAT_DENYLIST`（R1），端内再写一份同名判据即被门禁拦红。

## 落地细节

### 移动端（`mobile/src/`）

- **卡片（`components/SessionCard.tsx`）** —— `showUnread` 由四道手写压制改为直接调共享谓词，删除本地 `awaitingInput` 变量；语义与视觉零变化（卡片侧原本就压得最严）。
- **折叠组头（`components/PositionGroupHeader.tsx`）** —— `statusSignal` 的未读分支改调共享谓词；同时给「警示点」补了无活跃快照时的回落（按 `s.status` / `s.interrupted`），保证组头不会因快照缺失把 `awaiting` / `error` / 打断会话漏判成普通未读。
- **分页尾段未读透出（`components/SessionListRows.tsx`）** —— `hiddenCount > 0` 时按「已展示根树 id 集合」标记被隐藏的整棵树，用同一谓词扫描其中是否有可见未读；命中即在「展开剩余 N 条 / 展开 N 条（剩余 M 条）」胶囊左侧补一枚 `bg-accent` 金点，展开到全部可见（`hiddenCount === 0`）后自然消退。未读不冒泡到父会话行，继续遵守契约 183。（**2026-12-20 更新**：自动折叠已豁免活跃态与可见未读树，隐藏尾段不再包含这些树；见下方「后续演进」节与契约 852。）

### 桌面端（`src/renderer/src/components/sidebar/`）

- **行指示器（`SessionRow.tsx`）** —— `RowIndicatorPresenter` 的 `default` 分支改为 `isSessionUnreadVisible(meta, activity)`，与手机端卡片、折叠组头同口径（桌面无本机已读账，`locallyReadAt` 缺省）。
- **折叠摘要（`SidebarGroups.tsx` 的 `CollapsedSummary`）** —— 未读判据同源；警示点补无快照回落。
- **分页尾段未读透出（`SidebarGroups.tsx`）** —— 抽出 `GroupRowsWithMore` 供 `WorkspaceGroup` / `ProjectGroup` 共用（原先两处各抄一份 `arrange + slice + ShowMoreToggle`），内部按 `rows.slice(visibleCount)` 用同一谓词判定 `hiddenHasUnread` 并传给 `ShowMoreToggle`；`ShowMoreToggle` 新增 `hasUnread` 可选入参，命中时在「展开 N 条（剩余 M 条）」文案前渲染金点（`aria-hidden`，仅「展开更多」分支；「收起」分支即全量可见，不点）。（**2026-12-20 更新**：切片改走 `sidebarModel.sliceArrangedRows`，金点改查 `hiddenRows`（已排除可见折叠父行的后代、保留分页外折叠父行的后代）；见下方「后续演进」节与契约 852。）

## 验证与待实测

- **定向单测（按契约 417 未跑全量）** —— `npx vitest run` **20 文件 / 204 例全绿**，含新增/改动的回归锚点：`src/shared/sessionActivity.test.ts`（谓词的已读覆盖 / 非空闲态 / 后台 / 投递 / 赛马 / 打断 / `starting` 全覆盖）、`mobile/src/pages/HomePage.positionGroup.test.tsx`（折叠组头与卡片口径一致 3 例）、`mobile/src/pages/HomePage.groupExpansion.test.tsx`（隐藏尾段真实未读点亮胶囊、`starting` 残留不误报）、`mobile/src/components/SessionCard.bgBadge.test.tsx`（`starting` / `error` / 打断 / `locallyRead` 压制）、`src/renderer/src/components/Sidebar.collapse.test.tsx`（折叠摘要与「展开更多」未读透出）。
- **可失败性自检（契约 203）** —— 临时剥离谓词的状态/相位过滤后，5 个测试文件按预期转红（6 例失败），恢复后全绿。
- **静态门禁** —— `npm run typecheck:web`（含 `hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` 等全链）与 `node scripts/check-reuse.mjs --selftest` 通过；涉改 11 个源文件 `oxlint` 零新增违规（仅 `SessionCard.tsx` 基线内 2 个历史未用形参）。
- **并发会话阻塞项** —— `typecheck:mobile` / `tsconfig.node.json` / `test/tsconfig.json` 仅因同一工作树内另一会话在途的 `src/main/browser/screenshotTool.ts` 报 1 处类型错误（本对话未触碰该文件），本次改动文件零错误。
- **待用户实测** —— ① 手机端折叠含运行中（或后台 / 赛马在跑）会话的位置组：左侧星轨照常、右侧不再亮误报金点；② 第 8 条及之后的会话为真实未读时：「展开剩余 N 条」胶囊左侧出现金点，展开到可见后消退；③ 桌面侧栏折叠工作区 / 项目组重复以上两步，表现一致。

## 行为口诀

**「一枚金点只认一份判据 —— 卡片怎么压，组头就得怎么压；看不见的条目有未读，就在能看到的那颗按钮上说清楚」**。

## 后续演进（2026-12-20）：自动折叠豁免活跃 / 未读对话与展开阶梯分页收口（契约 852）

### 背景与判据

用户提出「双端对话列表 project 下对话数量太多自动折叠时，能否不要把未读对话折叠起来？之前是不把 running 对话折叠」。判据为**功能设计遗漏补齐**：分组超默认 7 条自动折叠时，只有手机端豁免了 `running` / `awaiting` / `interrupted`（桌面侧栏仍是裸 `rows.slice(0, limit)`），未读对话从未纳入豁免，被折进隐藏尾段不可见。

### 共享豁免判据（`src/shared/groupExpand.ts`）

新增 `isSessionPinnedOpenInGroup(session, activity?, locallyReadAt?)`：满足 `activity.isRunning || activity.isAwaiting || activity.isInterrupted`，或 `isSessionUnreadVisible(session, activity, locallyReadAt)`（契约 761，含本体未读与 `sidechatUnread`，本机已读账 `locallyReadAt` 覆盖后立即回落；`starting` / `error` 安静态残留的 `unread` 不豁免）即不自动折叠。手机端 `HomePage` 补订阅 `locallyRead` 并将 `isSessionActive` 切到该谓词，`SessionListRows` 整树保活口径同步；桌面端 `SidebarGroups` / `sidebarModel` 统一接入。手动折叠分支内的后代不得自动拉起父行（仍由「展开更多」按钮上的未读金点提示）。

### 桌面分页切片真源（`sidebarModel.ts` / `SidebarGroups.tsx`）

- `sliceArrangedRows(rows, limit, collapsedBranches, keep)`：保留前 `limit` 行 + 未落入手动折叠分支的豁免行及其祖先链（防树形导轨断链）+ 已保留折叠父行的后代（保住 `ArrangedRows` 的折叠箭头与 `hasActiveDescendant`）。
- 分页计数只认 `hiddenExpandableRows`（不被任何手动折叠分支遮住的行），消除折叠子行白占预算造成的幽灵「展开剩余」与双端计数不一致；`hiddenRows` 供未读金点判定（分页外折叠父行下的未读子会话仍亮金点，已可见折叠父行下的不误亮）。
- `ShowMoreToggle` 展开只看 `hiddenCount > 0`，收起由 `canCollapse`（收回 7 确实会隐藏可展开行）对称驱动；尾段全因豁免可见且用户未点过展开时不出现多余「收起」。
- `reveal` 改用 `shouldBumpRevealLimit` 判断目标是否已渲染可见（含豁免行、豁免祖先与已保留折叠父行），仅不可见或展开父行后会立刻掉回隐藏段时才放大 `groupVisibleLimits`。
- `isArrangedRowPinnedOpen` 纳入 `activeSessionId`：桌面点击第 8 条之后的未读会话标已读后仍留在侧栏与 `orderedSessionIds()`，切走才回落；`shortcuts.ts` 传入 `activities` 与 `activeSessionId` 与渲染严格同源。

### 展开阶梯空档跳过（`groupExpand.ts` 双端共用）

新增 `resolveNextGroupExpandJump(currentLimit, currentHiddenCount, hiddenCountAtLimit)`：豁免行导致中间台阶已可见时自动跳过空档台阶，`plannedInc` 恒等于实际新露出条数（不再出现「展开 10 条（剩余 3 条）」）；手机端 `onExpandStep(jump.nextStep)` 直接跳到真正有增量的台阶。同时删除死导出 `groupShowMoreCopyKind` / `GROUP_STEP_INCREMENTS` / `groupStepIncrement` / `nextGroupVisibleLimit`。

### 验证与待实测

- **三轮 `pi` 跨引擎只读审核** —— 首轮检出 P1（`Sidebar.sidechatStatus.test.tsx` 假绿）+ 4 个 P2（幽灵计数 / 跨阶梯空跳 / reveal 误放大 / 活动行标已读后消失）；次轮检出 P1（`ShowMoreToggle` 早退吞掉靠前折叠子占预算的隐藏行）+ P2（保活折叠父行丢箭头）；第三轮 P0 / P1 / P2 清零通过。
- **定向单测（按契约 417 未跑全量）** —— 9 个文件 **100/100** 全绿：`src/shared/groupExpand.test.ts`、`src/renderer/src/components/sidebar/sidebarModel.test.ts`、`src/renderer/src/components/Sidebar.collapse.test.tsx`、`src/renderer/src/components/Sidebar.sidechatStatus.test.tsx`、`src/renderer/src/components/Sidebar.reveal.test.tsx`、`src/renderer/src/shortcuts.test.ts`、`mobile/src/pages/HomePage.groupExpansion.test.tsx`、`mobile/src/pages/HomePage.throttle.test.tsx`、`mobile/src/pages/HomePage.interrupted.test.tsx`。
- **静态门禁** —— `oxlint` 12 文件零告警；`check-reuse` / `hooks-guard` 通过；`typecheck` mobile + web + tests 通过。
- **待用户实测** —— ① 20 条对话组里第 8–17 条均未读空闲：按钮显示「展开剩余 3 条」，点一次全露，手机端再点「收起至前 7 条」可退回；② 7 root + 第 1 个 root 折叠子：仍显示「展开剩余 1 条」并可对称收起；③ 8 root + 第 8 个 root（未读）折叠子：父行保留折叠箭头可展开；④ 桌面点击第 8 条之后未读会话后仍保持侧栏可见且 `Alt+↑/↓` 连续，切走才回落；从通知定位到已豁免未读行时不强行放大分页上限。

### 行为口诀

**「自动折叠豁免未读与活跃同一份判据，分页计数只认真正会露出的行，阶梯增量按实际新露出算，桌面当前会话标已读也不许从侧栏与导航序列消失」**。
