## 4.397 桌面会话操作菜单「删除对话」原地二次确认（侧栏右键菜单 + 会话顶栏 ⋯ 菜单 · 与归档同口径安全闸口）

> 用户诉求：「对话操作菜单里，归档下面加一个删除对话，需要原地二次确认的。可以吗？」判据为**功能设计遗漏补齐**：桌面端此前刻意只提供「归档 → 已归档页彻底删除」两步流程，侧栏右键菜单与顶栏 `⋯` 菜单均无直接删除入口；主进程 `SessionLifecycleService.delete` / `sessionLifecycleOpsCoordinator.delete` 与渲染层 `deleteSession` / `requestDeleteSession`（含脏 worktree 预检）本就支持未归档会话，但从未在会话操作菜单上接入。代码提交 `776e43db` / `addb9672`。

### ① 入口位置与原地二次确认

- **侧栏会话行右键菜单（`src/renderer/src/components/sidebar/SessionRow.tsx`）** —— 在「归档对话」正下方新增红色 `Trash2`「删除对话」（`deleteChat`），首击武装为红色 `Check` +「再点一次确认删除」（`confirmDelete`，`bg-err/15 text-err`，与 `ConfirmTrashButton` 删除语义一致；非破坏性的归档确认维持琥珀色 `warn`），次击才执行；鼠标移出菜单项或关闭菜单即自动复位。归档与删除共用互斥的一次性确认态 `ctxConfirmAction: 'archive' | 'delete' | null`（与行内悬浮归档按钮的 3 秒二段确认不共用计时器），菜单关闭统一走 `closeCtx()` 同时复位确认态；归档项恢复中性文字以区分可逆操作与永久删除；菜单宽度改为 `w-max min-w-44 max-w-[min(18rem,calc(100vw-16px))]` 并给图标补 `shrink-0`，避免英文长文案挤压图标。
- **会话顶栏 `⋯` 菜单（`src/renderer/src/components/ChatView.tsx`）** —— 紧跟「归档对话 / 还原归档」下方新增「删除对话」（`danger: true`、`confirmLabel: t('confirmDelete')`、`closeOnConfirm: true`）；`DotMenu` 新增可选 `closeOnConfirm?: boolean`（终结性操作确认后收起菜单，防止弹出脏 worktree 确认框时菜单悬在背景；默认 false 保留既有「确认后不关菜单」的归档体验），并对 `inConfirm` 补 `!item.disabled` 守卫（武装期间若会话转为禁用自动退出确认态）；武装态配色按 `danger` 分流（danger 项 → `bg-err/15 text-err` 红，否则 `bg-warn/15 text-warn` 琥珀）。
- **移动端边界不变** —— 手机端会话操作菜单仍不开放普通会话删除，仅归档页/侧栏归档流程维持既有只读边界。

### ② 与归档同口径的安全闸口

- **共享禁用原因派生（`src/renderer/src/store/chatStoreManageActions.ts`）** —— 抽出 `sessionActionBlockedKey(meta, activity, 'archive' | 'delete')`，按 `locked → raceActive → sidechatActive → awaiting → starting/inFlight → running` 优先级产出对应 i18n key；`ChatView` 与 `SessionRow` 的归档/删除标题统一经它派生，消除两处重复的嵌套三元判断。禁用判据本身沿用 `activity.archiveBlocked`（共享活跃快照单一真源）。
- **删除执行与错误反馈（`runSingleSessionDelete`）** —— 走 `requestDeleteSession`（含 `worktreeDeletePrecheck`，脏 worktree / 有未合流提交时打开 `WorktreeDeleteDialog` 确认框）；主进程竞态返回 `WORKTREE_CONFIRM_REQUIRED` 时由确认弹窗兜底、不弹冗余 Toast；其余异常弹 `warn` Toast 避免静默无反馈。
- **赛马警告懒读** —— 两个菜单打开时经 `summarizeDesktopSessionDeleteWarning` 读取在跑 / 未交付赛马警告文案（`Sidebar` 用 `useMemo` 仅 `ctxOpen` 时计算，避免随无关赛马流式帧重渲染整行），作为删除项的悬停提示。
- **i18n（`src/renderer/src/i18n/domains/transcript.ts` / `shell.ts`）** —— 新增 `deleteChat`（删除对话 / Delete chat）与 7 条 `deleteBlocked*`（busy / starting / awaiting / running / race / sidechat / locked），与 `archiveBlocked*` 一一对应。

### ③ 验证与待实测

- **定向单测（按契约 417 未跑全量）** —— `DotMenu.test.tsx`（二次确认 + `closeOnConfirm` 关菜单 + `!disabled` 守卫 + danger 项武装态 `text-err` / 归档项 `text-warn`）、`Sidebar.rowActions.test.tsx`（五项菜单顺序、原地二次确认、归档/删除确认态互斥与复位、禁用态、失败 Toast）、`ChatView.deleteMenu.test.tsx`（紧邻归档下方、首击武装次击执行并关闭菜单、锁定/执行中/awaiting 禁用、失败 Toast 与 `WORKTREE_CONFIRM_REQUIRED` 静默）全部通过；`Sidebar.archiveGate` / `ChatView.heartbeat` / `ChatView.exportToast` 回归通过。
- **接缝包与类型检查** —— `node scripts/run-seam-tests.mjs --files …` 命中 `performance-budgets` / `session-tree-geometry` 共 31 文件 325 例通过；`typecheck:node` / Web `tsc` / `typecheck:tests` 通过，`typecheck:web` 因并发会话既有的 `IPC.prompts*` 13 项未配对在 `ipc-surface-parity-guard` 中断（非本次改动）。
- **待用户实测** —— ① 侧栏右键空闲未锁定对话：「归档对话」下方出现红色「删除对话」，首击原地变为「再点一次确认删除」且不立即删除，移开鼠标自动复原，连续点击两次后删除并收起菜单；② 锁定 / 执行中 / awaiting 会话在侧栏右键菜单与顶栏 `⋯` 菜单中删除项均置灰并显示对应禁用原因；③ 顶栏 `⋯` 菜单对脏 worktree 会话确认删除后菜单收起并弹出删除确认框；④ 英文界面「Click again to delete」无异常截断。
- **行为口诀** —— **「可逆的归档在上、不可逆的删除紧随其下；破坏性入口一律原地二段确认（首击武装、移出复位），闸口与归档共用同一份活跃快照」**。
