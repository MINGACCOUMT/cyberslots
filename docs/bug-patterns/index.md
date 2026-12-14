# Bug Pattern Registry（活跃模式）

> 默认只读本文件；详情按需打开同目录 `<ID>.md`。维护规则见 [README.md](README.md)。
> **体量硬红线（由 `scripts/doc-budget-guard.mjs` 门禁守卫）**：活跃表上限 **30 行**、本文件 ≤ 24 KB、全库 ID 唯一；Top 5 高频为下方活跃表按「次数」的严格投影；已稳定覆盖或 90 天未复发条目一律迁入独立归档文件 [archive.md](archive.md)（严禁在本文件末尾内嵌归档大表）。

## Top 5 高频

| ID | 症状 | 次数 | 域 | 修复模式 |
|---|---|---:|---|---|
| BP-BROWSER-010 | Playwright evaluate 收到字符串函数只求值不调用，脚本静默不执行 | 16 | browser | 统一 `invokePageFn` 编译自调用 IIFE + AST 静态守卫钉住字符串函数直传 |
| BP-ENG-004 | 工作流卡聚合用量把累计快照逐拍累加，卡头按结算顺序膨胀 | 15 | engine | 聚合行取成员累计快照只增不减（`Math.max`），时长才增量 |
| BP-BROWSER-008 | 导航期 CDP 上下文销毁被当致命错误：每次跨文档跳转刷 warn 且错误文案误导排查 | 13 | browser | 白名单常量识别 `Execution context was destroyed` / `Cannot find context …`，降 debug 并回固定协议错误 |
| BP-COMPUTER-001 | `xdotool mousemove --sync` 指针已在目标点时死等，同坐标连点/连滚必 4s 超时且动作未发出 | 13 | computer | 坐标注入禁用 `--sync`（XTest 同连接天然 FIFO）；负坐标经 `--` 分隔防被当选项 |
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 |

## 活跃模式

| ID | 症状（≤40字） | 次数 | 域 | 修复模式（≤60字） | 状态 | 最后出现 |
|---|---|---:|---|---|---|---|
| BP-PROC-016 | 启动期只读一次进程归属元数据，Chromium 尚未迁入 app scope 即判「不适用」并静默跳过 | 1 | process | 归属元数据（`/proc/self/cgroup`）读取一律有界退避重试（累计 ~2.8s、unref 定时器）；终态必落结构化日志，禁首探未命中即静默返回 | ✅ 单测锚点（`linuxSystemdOomPolicy.test.ts`）+ 真机探针 | 2026-12-12 |
| BP-UI-024 | 浮层锚点首帧为 null 或已拆离，弹窗落到右上角 / 整卡角落 | 2 | ui | 读锚点前判 `isConnected`；稳定 getter + `MutationObserver` 重绑 | ✅ 单测锚点（`PopoverSurface.test.tsx` / `sessionLinkUi.test.tsx`） | 2026-12-09 |
| BP-UI-023 | 手写 CSS 后置高特异性覆盖 Tailwind 工具类，可点性光标态反了 | 2 | ui | 工具类后显式补 pointer / default / not-allowed 反向规则 + CSS 文本正则断言 | ✅ 单测锚点（`sessionLinkUi.test.tsx` 正则） | 2026-12-09 |
| BP-BROWSER-014 | 弹出态页面首屏失败，主窗面板被故障占位顶掉，「激活窗口」找回入口消失 | 1 | browser | 互斥状态占位按固定优先级排链（弹出态 → 故障 → 空态 → 内嵌），弹出态不镜像页面故障 | ✅ 契约 794 + 单测锚点（`WebBrowserPanel.popupFocus.test.tsx`） | 2026-12-09 |
| BP-COMPUTER-004 | Win32 后台投递按前台语义移植：漏调用、坐标系错、双击多发、修饰键提前抬起 | 4 | computer | 后台动作抽共用语义级真源并逐项对齐 Win32 契约（父客户区坐标 / 消息序列 / 修饰键 down-up 配对） | ✅ 单测锚点（`DesktopSidecar.test.ts` / `ComputerService.test.ts`） | 2026-12-08 |
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 | ✅ 单测锚点（`opencode.replay` 冻住 `Date.now()`） | 2026-12-07 |
| BP-PROC-018 | 门禁自检判据放宽成全文匹配、跳过分支零断言，门禁静默变瞎（原重号 BP-PROC-013） | 2 | process | 只认 run 正文并按命令起始边界匹配 + 合成反例；跳过分支保留端到端断言 | ✅ selftest（`run-gates` / `health-report`，相关 BP-PROC-001） | 2026-12-07 |
| BP-PROC-017 | 门禁失败注解多行未转义 / 写 stderr，匿名日志读不到失败门禁与上下文（原重号 BP-PROC-012） | 2 | process | 注解一律走 stdout + `%25`/`%0D`/`%0A` 转义；四条 lane 统一 tee + 末 60 行上下文 | ✅ ci.yml + `coverage-guard`（契约 782） | 2026-12-07 |
| BP-PROC-015 | 早期注册的 SIGTERM 被 Chromium 覆盖，外部终止卡确认弹窗 90s 后 SIGKILL | 1 | process | `whenReady` 后 `removeListener`+`on` 重绑夺回 sigaction；持久监听吸收重复信号并置 `osSessionEnding` 走 `QuitFlow` | ✅ 单测锚点 + 真机探针 | 2026-12-07 |
| BP-ENG-043 | 加载期整理无幂等标记，每次冷加载再裁一次并永久标脏 | 1 | engine | 一次性整理必须写幂等自证字段并在重载时短路；整理后标脏必须可收敛 | ✅ 契约 783 + 单测锚点（`transcriptSidecar.test.ts` / `SessionManager.messageStore.test.ts`） | 2026-12-07 |
| BP-ENG-041 | 目录/运行时缓存失效只置脏标不推进代次，在途旧响应回写并清掉新脏标 | 3 | engine | 失效 = 按目标递增代次 + 清在途 + 落地校验代次；错误/空快照不写回不清脏标，权威作废需穿透首帧与在途请求 | ✅ 单测锚点（`antigravityCatalogLoader.test.ts` / `engineCatalogFacade.test.ts`） | 2026-12-06 |
| BP-ENG-040 | 内部命令回执单槽被前序空 `result` 抢槽；注入回合统计行只看布尔不看产出，计数跨回合泄漏 | 3 | engine | 回执按 `uuid` + `command_lifecycle` + `local_command` 签名认领，身份不符不兑现；统计行判据同源本回合可见产出，开号与终态双向归零 | ✅ 契约 342 / 575 + 单测锚点（`claudeGoalRuntime` / `claudeResultRouter` / `ClaudeAdapter`） | 2026-12-06 |
| BP-ENG-042 | 无界累积缓冲 `slice` 出尾行长期驻留，V8 父串钉住整份历史致主进程堆 OOM | 1 | engine | 展示文本先 `detachDisplayText` 剥离父串再驻留；全文回退只按需 `join` 一次，进度行只读有界窗口 | ✅ 契约 778 + 单测锚点（`subagentStream` 堆探针） | 2026-12-06 |
| BP-SESSION-001 | 并发切档只做 UI 序号，主进程无写链且回滚取爆发前旧值，界面与引擎撕裂 | 3 | session | 每会话串行写链 + 适配器成功即提交 + 回滚到最后已确认值 + 失败按权威 list 对账 | ✅ 单测锚点（`SessionManager.setModel` / `subagentApplyEvents` / 双端 `sessionSettingController`） | 2026-12-05 |
| BP-REMOTE-008 | 异步回包只在成功路径校验代次，过期错误与无 turnId 事件仍改写进行态 | 3 | remote | 请求序号 + 回合代次在成功/失败两径同守卫；无 turnId 的边沿只许 starting 推进 | ✅ 单测锚点（`SideChatOverlay.turnActive` / `remoteStore.subagentApply`） | 2026-12-05 |
| BP-BROWSER-013 | 探测/验证返回空或异常时按成功放行，点击与填值报成功但未生效或落到别的节点 | 3 | browser | 只有哨兵 `kind` + `applied===true` 才算成功；探测/验证异常与 owner 认不出一律 fail-closed 回「结果未知」 | ✅ 单测锚点（`bvtRound3Regressions` / `hitTestProbe` / `fillTrusted`） | 2026-12-05 |
| BP-PROC-014 | BSD `ps` 多列写成一个 `-o pid=,ppid=`，后续列被吞成首列表头而只输出一列 | 6 | process | 每列单独一个 `-o`（`-o pid= -o ppid= …`，长命令加 `-ww`）；解析前先核列数，少列即当枚举失败 | ✅ 单测锚点（`parentWatchdog` / `processTree` / `orphanSweep` / `hostOrphanSweep`） | 2026-12-04 |
| BP-BROWSER-010 | Playwright evaluate 收到字符串函数只求值不调用，脚本静默不执行 | 16 | browser | 统一 `invokePageFn` 编译自调用 IIFE + AST 静态守卫钉住字符串函数直传 | ✅ 单测锚点（pageEval + AST） | 2026-12-03 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 7 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 | ✅ 单测锚点 | 2026-12-03 |
| BP-BROWSER-009 | 新增证据与错误回执出口未过统一脱敏，页面 URL 凭据原样外泄 | 6 | browser | 证据/回执/日志新增出口一律先过 `redactUrlForTool`，非 URL 形态再走 `maskSensitiveInlineText` | ✅ 单测锚点 | 2026-12-03 |
| BP-PROC-012 | 跨平台守卫只按宿主 OS 单测假绿，新增探测反把全平台打坏 | 10 | process | 守卫带能红反例与宿主无关断言；身份/环境读不到一律 fail-closed，探针只用真实输出 | ⚠️ 观察中 | 2026-12-01 |
| BP-ENG-044 | 同代迟到回执/同回合 `error` 被自己的退役门控吞掉，或反被形态巡检误报（`turnId` 哨兵 / 契约 504 迟到确认）（原重号 BP-ENG-021） | 6 | engine | 同回合 `error` 必须早于 `turn.ended`；非中止迟到达标放行（`turnId: 0` 哨兵回填）；合成/回合外事件禁借已退休 `turnId` | ✅ 单测锚点（`kapTurnErrorOrder` / `kapEventStream`） | 2026-11-28 |
| BP-ENG-024 | 回合收尾/进程退出后微任务补发 `idle`，把 `running`/`error`/`closed` 终态覆写成假空闲（含续跑接手后旧 finally 重复补发） | 8 | engine | 收尾一律 `emitIdle:false` + `shouldEmitIdleOnFinally` / `emitIdleIfTurnOwnsSession` 守卫；仅无开回合、非 error/closed 且本回合仍是最新回合才回 idle | ✅ 单测锚点（8 引擎退出/销毁 + kimi 续跑 finally） | 2026-11-26 |
| BP-ENG-014 | 适配器瘦身拆叶子时搬移代码改了语义（正则/清理序/发帧入口/状态快照） | 7 | engine | 拆分只搬不改：正则/清理序/状态实时 getter 逐字保留，工具卡统一入口，对照基线补回归锚点 | ✅ 单测锚点 | 2026-11-19 |
| BP-COMPUTER-001 | `xdotool mousemove --sync` 指针已在目标点时死等，同坐标连点/连滚必 4s 超时且动作未发出 | 13 | computer | 坐标注入禁用 `--sync`（XTest 同连接天然 FIFO）；负坐标经 `--` 分隔防被当选项 | ✅ 单测锚点（`DesktopSidecar.test.ts`） | 2026-11-18 |
| BP-BROWSER-008 | 导航期 CDP 上下文销毁被当致命错误：每次跨文档跳转刷 warn 且错误文案误导排查 | 13 | browser | 白名单常量识别 `Execution context was destroyed` / `Cannot find context …`，降 debug 并回固定协议错误 | ✅ 单测锚点（`builtinCdpBridge.test.ts`） | 2026-11-18 |
| BP-ENG-017 | 取消终态通知未识别，后台账本永挂、等待队列不自动发出 | 1 | engine | 终态回执枚举 finished / was canceled 全变体并与发送者同源校验；取消态不期待接续回合 | ⚠️ 观察中 | 2026-11-15 |
| BP-ENG-013 | 录制器按内容嗅探决定脱敏，把审批选项令牌化，回放把伪影固化成期望 | 1 | engine | 脱敏只按帧类型/字段名/枚举白名单，禁按 title 文案分支；`snapshot.json` 记脱敏策略版本，重录后逐条人审期望 | ⚠️ 已重录纠偏，嗅探待收敛 | 2026-11-11 |
| BP-UI-005 | 弹窗遮罩手写 bg-black/*，浅色模式呈水泥灰/泥浆黑脏块 | 6 | ui | LayerSurface 作用域默认遮罩 + ui-guard U8 静态零容忍门禁 | ✅ 静态守卫 | 2026-10-29 |
| BP-ENG-004 | 工作流卡聚合用量把累计快照逐拍累加，卡头按结算顺序膨胀 | 15 | engine | 聚合行取成员累计快照只增不减（`Math.max`），时长才增量 | ✅ 单测锚点 | 2026-10-23 |

## 历史归档入口

> 已归档模式（共 94 条）独立存放于 [archive.md](archive.md)，默认不加载；按需 grep 检索。
