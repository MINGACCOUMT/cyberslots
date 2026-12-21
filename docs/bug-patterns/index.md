# Bug Pattern Registry（活跃模式）

> 默认只读本文件；详情按需打开同目录 `<ID>.md`。维护规则见 [README.md](README.md)。
> **体量硬红线（由 `scripts/doc-budget-guard.mjs` 门禁守卫）**：活跃表上限 **30 行**、本文件 ≤ 24 KB、全库 ID 唯一；Top 5 高频为下方活跃表按「次数」的严格投影；已稳定覆盖或 90 天未复发条目一律迁入独立归档文件 [archive.md](archive.md)（严禁在本文件末尾内嵌归档大表）。

## Top 5 高频

| ID | 症状 | 次数 | 域 | 修复模式 |
|---|---|---:|---|---|
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 |
| BP-PROC-012 | 跨平台守卫只按宿主 OS 单测假绿，新增探测反把全平台打坏 | 10 | process | 守卫带能红反例与宿主无关断言；身份/环境读不到一律 fail-closed，探针只用真实输出 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 8 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 |
| BP-PROC-014 | BSD `ps` 多列写成一个 `-o pid=,ppid=`，后续列被吞成首列表头而只输出一列 | 6 | process | 每列单独一个 `-o`（`-o pid= -o ppid= …`，长命令加 `-ww`）；解析前先核列数，少列即当枚举失败 |
| BP-ENG-019 | 测试断言钉死随权威数据演进的字面版本/录制值，认证清单或录制换代即假红 | 4 | engine | 断言只钉语义不变量：版本/用量从权威清单或录制取，或用例内临时覆盖清单并 finally 还原；禁字面录制值 |

## 活跃模式

| ID | 症状（≤40字） | 次数 | 域 | 修复模式（≤60字） | 状态 | 最后出现 |
|---|---|---:|---|---|---|---|
| BP-SESSION-002 | evict 写失败仍在 finally 清空消息数组，退出即丢未落盘消息 | 1 | session | 仅持久化全成功后清内存，失败保留并归还 states；flushAll 按 rev 排空所有写链换代再抛错 | ✅ 契约 862 + 单测锚点（`messageStore.test.ts`） | 2026-12-21 |
| BP-WORKTREE-008 | 磁盘空闲用 bfree 含 root 保留块，ENOSPC 仍判空间充足 | 1 | worktree | 空闲探测统一 `(bavail ?? bfree) * bsize`（守卫 bsize>0）且 GC 前新鲜探测，禁复用缓存 | ✅ 单测锚点（`shadowGit.test.ts` 低磁盘预检） | 2026-12-21 |
| BP-WORKTREE-009 | 单仓 GC 失败阻断全局节流，每次启动重写数 GB pack | 1 | worktree | 逐仓 try/catch 隔离 + 纯 `--git-dir` 批投影；部分成功推进 marker，全阻塞 24h 退避 | ✅ 单测锚点（`shadowGit.test.ts` / `session/shadowGitGuard.test.ts`） | 2026-12-21 |
| BP-ENG-047 | 取消回合混合逐步/累计账跳过残差补齐致漏记用量 | 1 | engine | 逐步账与累计读数并存时按「累计−已入账步和」非负残差补齐且绝不双计；`session.step.failed` 带用量照步入账 | ✅ 契约 854 + 单测锚点（`opencodeCompactionUsage.test.ts` / `OpencodeAdapter.test.ts`） | 2026-12-20 |
| BP-ENG-048 | 响应未结算即清撤单登记，取消窗口内仍误判投递成功吞 Auto-Return | 1 | engine | 在途/撤单登记保留至 DeliveryLatch 真结算；取消先锁 false 再 abort，背压期销毁未 flush 响应 | ✅ 契约 641 / 854 + 单测锚点（`builtinMcpHttpGateway.test.ts` / `mcpCallKernel.test.ts`） | 2026-12-20 |
| BP-BROWSER-017 | 截断文本切片保留 V8 父串，64KB 正文钉住整份 MB 响应体致堆 OOM | 1 | browser | 先有界预截断脱敏，再 `cutDetachedText`/`detachDisplayText` 剥离父串；自动取体按原始体积闸门 | ✅ 契约 846 + 单测锚点（`netBuffer` / `navigationEvidence` / `pwDebugCollector` `--expose-gc` 堆探针） | 2026-12-19 |
| BP-UI-028 | 1px 流光/扫描线伪元素与紧邻行 border-t 同位叠线 | 2 | ui | `.card-sweep` 进行态紧邻下方首块条件省略 `border-t`（`showSweep && ...` 守卫），终态保留；`ui-guard` U10d 静态硬拦 | ✅ 单测锚点（`MessageItem.workflowCard` / `TurnParts.workflowCard`）+ `ui-guard` U10d | 2026-12-17 |
| BP-UI-029 | 自写 CSS 类接手 Tailwind 网格时丢掉 `items-stretch`，同排卡片高度参差、卡内贴底动作区错位 | 1 | ui | 自定义网格类必须显式声明 `align-items: stretch` 并在单测里读 CSS 断言禁退回 start/center；禁假定 Grid 默认语义 | ✅ 契约 562 + 单测锚点（`MissionControl.layout.test.tsx` CSS 静态断言 + 离屏 Electron 几何探针） | 2026-12-20 |
| BP-UI-027 | 独立窗手写 CSS 截断用 overflow:hidden 切平 g/j/p/y 降部 | 1 | ui | 手写单行截断与 .truncate 同口径：overflow-x: clip + overflow-y: visible + 安全行高 | ✅ 单测锚点（`popupReloadAndTabs.test.ts`） | 2026-12-17 |
| BP-ENG-019 | 测试断言钉死随权威数据演进的字面版本/录制值，认证清单或录制换代即假红 | 4 | engine | 断言只钉语义不变量：版本/用量从权威清单或录制取，或用例内临时覆盖清单并 finally 还原；禁字面录制值 | ✅ 单测锚点（codex replay / `engineCliUpdate.test.ts`） | 2026-12-16 |
| BP-PROC-020 | 测试夹具用公网风格 IP/示例密钥/真实路径，命中 repo-pii-guard 即 CI 红 | 3 | process | 夹具一律用保留占位：TEST-NET 203.0.113.x / example.com / [redacted-placeholder] / <user> | ✅ repo-pii-guard 零新增基线 | 2026-12-16 |
| BP-ENG-046 | 共享宿主换代输入各调用点手拼，漏字段致启动窗口抖动重启 | 1 | engine | 换代输入收口唯一构造函数（全字段同源），调用点禁手拼；同输入不换代回归 | ✅ 单测锚点（`DshServerHost.error.test.ts` / `dsh.plugin.test.ts`） | 2026-12-16 |
| BP-BROWSER-015 | 跨窗动作中继无就绪/回执/取消/生命周期绑定，发送挂死、取消后仍执行双发 | 1 | browser | `(sessionId,requestId)` 幂等台账 + 桥接就绪/ack/超时取消 + 双端崩溃重载 fail-fast | ✅ 单测锚点（`webActionRelay.test.ts` / `chatStore.webRecordingDelivery.test.ts`） | 2026-12-16 |
| BP-BROWSER-016 | 跨窗待决状态先清后推且无归属回退 fail-open，密码卡丢失/越权代答/非法决策落保存 | 1 | browser | 迁移先建后清再推状态；无归属请求 fail-closed；枚举非法一律拒绝 | ✅ 单测锚点（`passwordStore.test.ts` / `webHostAuth.test.ts` / `webBrowserIpc.test.ts`） | 2026-12-16 |
| BP-UI-025 | 独立窗自建 Tailwind 入口漏 base 默认值与动画，`.border` 全失效、backdrop/transform 静默失效 | 1 | ui | 仅 utilities 时作用域内补 `--tw-*` 默认值 + `border-style: solid` + 缺失 keyframes，禁引全局 Preflight | ⚠️ 观察中 | 2026-12-16 |
| BP-UI-026 | 多层浮层 z-index 与 Esc/焦点各自为政：视觉顶层与键盘顶层相反、发送中 Esc 穿透、挂载顺序定优先级 | 3 | ui | 语义档位 dialog/confirm/critical 封顶 + 三端层带真源与 `<main isolate>` + Esc 归属仲裁与 Z5 门禁 | ✅ 单测锚点（`crossTreeConfirm` / `useEscClose` / `zIndex` / `layerContract`）+ `z-layer-guard` Z5 | 2026-12-22 |
| BP-PROC-019 | 静态守卫只扫入口目录/静态字面量，传递共享组件与 DOM API/动态 className 绕过 | 1 | process | 沿 import 闭包扫传递依赖 + 覆盖 DOM API/动态 className + 反例 selftest | ✅ selftest（`popup-airspace-guard.mjs --selftest`） | 2026-12-16 |
| BP-PROC-016 | 启动期只读一次进程归属元数据，Chromium 尚未迁入 app scope 即判「不适用」并静默跳过 | 1 | process | 归属元数据（`/proc/self/cgroup`）读取一律有界退避重试（累计 ~2.8s、unref 定时器）；终态必落结构化日志，禁首探未命中即静默返回 | ✅ 单测锚点（`linuxSystemdOomPolicy.test.ts`）+ 真机探针 | 2026-12-12 |
| BP-UI-024 | 浮层锚点首帧为 null 或已拆离，弹窗落到右上角 / 整卡角落 | 2 | ui | 读锚点前判 `isConnected`；稳定 getter + `MutationObserver` 重绑 | ✅ 单测锚点（`PopoverSurface.test.tsx` / `sessionLinkUi.test.tsx`） | 2026-12-09 |
| BP-BROWSER-014 | 弹出态页面首屏失败，主窗面板被故障占位顶掉，「激活窗口」找回入口消失 | 1 | browser | 互斥状态占位按固定优先级排链（弹出态 → 故障 → 空态 → 内嵌），弹出态不镜像页面故障 | ✅ 契约 794 + 单测锚点（`WebBrowserPanel.popupFocus.test.tsx`） | 2026-12-09 |
| BP-RACE-002 | 墙钟/负载敏感断言在满载或插桩下随机假红，CI 红得没有信息量 | 12 | race | 假时钟/固定时间戳 + 墙钟断言取区间 + 有界条件轮询（禁固定 sleep、禁取末条事件）+ ≥60s 预算 | ✅ 单测锚点（`opencode.replay` 冻住 `Date.now()`） | 2026-12-07 |
| BP-PROC-018 | 门禁自检判据放宽成全文匹配、跳过分支零断言，门禁静默变瞎（原重号 BP-PROC-013） | 2 | process | 只认 run 正文并按命令起始边界匹配 + 合成反例；跳过分支保留端到端断言 | ✅ selftest（`run-gates` / `health-report`，相关 BP-PROC-001） | 2026-12-07 |
| BP-PROC-017 | 门禁失败注解多行未转义 / 写 stderr，匿名日志读不到失败门禁与上下文（原重号 BP-PROC-012） | 2 | process | 注解一律走 stdout + `%25`/`%0D`/`%0A` 转义；四条 lane 统一 tee + 末 60 行上下文 | ✅ ci.yml + `coverage-guard`（契约 782） | 2026-12-07 |
| BP-PROC-015 | 早期注册的 SIGTERM 被 Chromium 覆盖，外部终止卡确认弹窗 90s 后 SIGKILL | 1 | process | `whenReady` 后 `removeListener`+`on` 重绑夺回 sigaction；持久监听吸收重复信号并置 `osSessionEnding` 走 `QuitFlow` | ✅ 单测锚点 + 真机探针 | 2026-12-07 |
| BP-ENG-049 | 流式重连迟到快照按内容指纹去重：误吞新 step 回答又放行旧基线二次重放 | 1 | engine | 迟到帧只按身份水位判新旧（revision 单调不减 → seq 全序 → turn/step → 同 attempt 文本兜底）；正文后思考暂存待正文后置冲刷 | ✅ 单测锚点（`DshAdapter.liveText.test.ts` / `dshSubagentRuntime.test.ts` / `protocol.wire.test.ts`） | 2026-12-21 |
| BP-PROC-014 | BSD `ps` 多列写成一个 `-o pid=,ppid=`，后续列被吞成首列表头而只输出一列 | 6 | process | 每列单独一个 `-o`（`-o pid= -o ppid= …`，长命令加 `-ww`）；解析前先核列数，少列即当枚举失败 | ✅ 单测锚点（`parentWatchdog` / `processTree` / `orphanSweep` / `hostOrphanSweep`） | 2026-12-04 |
| BP-BROWSER-011 | 在途安装/清理交错无代次校验：幽灵拦截器、复活已清策略、跨代误删 | 8 | browser | 在途表带代次且返回后复核 epoch/身份，清理等在途收口，回收按组身份 | ✅ 单测锚点 | 2026-12-16 |
| BP-PROC-012 | 跨平台守卫只按宿主 OS 单测假绿，新增探测反把全平台打坏 | 10 | process | 守卫带能红反例与宿主无关断言；身份/环境读不到一律 fail-closed，探针只用真实输出 | ⚠️ 观察中 | 2026-12-01 |
| BP-ENG-017 | 取消终态通知未识别，后台账本永挂、等待队列不自动发出 | 1 | engine | 终态回执枚举 finished / was canceled 全变体并与发送者同源校验；取消态不期待接续回合 | ⚠️ 观察中 | 2026-11-15 |
| BP-ENG-013 | 录制器按内容嗅探决定脱敏，把审批选项令牌化，回放把伪影固化成期望 | 1 | engine | 脱敏只按帧类型/字段名/枚举白名单，禁按 title 文案分支；`snapshot.json` 记脱敏策略版本，重录后逐条人审期望 | ⚠️ 已重录纠偏，嗅探待收敛 | 2026-11-11 |

## 历史归档入口

> 已归档模式（共 111 条）独立存放于 [archive.md](archive.md)，默认不加载；按需 grep 检索。
