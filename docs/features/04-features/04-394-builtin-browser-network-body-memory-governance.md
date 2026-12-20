# 4.394 内置浏览器网络正文与调试缓冲 V8 内存治理（父串剥离 · 自动取体原始体积闸门 · 跨文档正文回收 · 主进程内存压力主动释放）

> 2026-12-19 · 归属模块：内置浏览器网络采集 / 调试缓冲 / 主进程内存压力保护（`src/main/util/urlRedact.ts` / `src/main/webbrowser/netBuffer.ts` / `netBodyFetch.ts` / `netCapture.ts` / `captureDebugger.ts` / `src/main/browser/pwDebugCollector.ts` / `src/main/system/memoryPressureRelief.ts`） · 相关契约：595、778、846 · 代码提交 `4c515039`

## 1. 背景与判据

用户反馈：Windows 打包版（v1.2.1 / Electron 44.5.1 / Node 24）在 7–8 个内置浏览器自动化会话并行、多标签页反复导航本地门户页时，上午两次「整进程直接消失」且无 `app.shutdown` / `before-quit` / `app.error` / `render-process-gone` 记录；`perf.main` 日志显示主进程 heap 峰值 3.4–3.5 GB、`large_object_space` 3.1–3.2 GB（`old_space` 仅 200–400 MB、消息库常驻 68–83 MB、`external` 32–36 MB），伴随 2.2–7.0s `event loop stall`；本地门户单页文本资源实测单个 JS 41.3 MB / 39.2 MB，一页导航可产生 80 MB+ 文本响应。

判据拆解：

- **V8 父串驻留致主进程堆 OOM**：纯代码 bug（登记 [BP-BROWSER-017](../../bug-patterns/BP-BROWSER-017.md)，与 engine 侧 `BP-ENG-042` 同根因）。`redactAndCapText` / `appendBodyLine` / `handleConsoleMessage` / `pwDebugCollector` 对几十 MB 响应体或日志先全文脱敏、再用 `cutText` / `cutTail` / `.slice()` 截断，V8 返回引用整份父串的 `SlicedString`；长期驻留的 64 KB 正文实际钉住整份原始响应体，而 `NET_BODY_BUDGET` 只按截断后的字节记账完全看不见父串占用。
- **原始响应体积无闸门 / 跨文档与全局无回收 / 主进程只告警不释放**：功能设计遗漏补齐。原内存治理只规划了「截断后正文的 8 MB 单页预算」，没有规划：自动取体按原始响应体体积限流、跨文档导航丢弃旧文档正文、`agent` 页签与跨 tab 全局水位、Chromium 侧 CDP 缓冲上限、`perf.main` 内存压力触发主动回收。

## 2. 关键实现

### 2.1 有界预截断脱敏 + 剥离 V8 父串引用

- 共享原语（`src/main/util/urlRedact.ts`）：新增 `redactAndCutDetached(text, maxLen, urlMode)` —— 先按 `Math.max(maxLen * 2, maxLen + 65_536)` 有界预截断（几十 MB 全文不再进正则），再做 `redactTextUrls` + `maskSensitiveInlineText`（保持原脱敏顺序，未闭合引号在预截断点前已由行内掩码兜底），最后经 `cutDetachedText` 重建独立字符串并返回 `{ text, truncated }`。`dataTools.ts` 的 `get_network(includeBody=true)` 同样先预截断再脱敏再截断（`bodyTruncated` 仍按原文真实长度；`includeShape` 对 >512 KiB 正文跳过 `JSON.parse` 回 `(unparsed)`）。
- 网络缓冲（`src/main/webbrowser/netBuffer.ts`）：`redactAndCapText` 委托 `redactAndCutDetached`；`appendBodyLine` 对来向行与裁剪尾窗调用 `detachDisplayText`（杜绝 `ConsString` / `SlicedString` 累积）。
- 页面日志（`src/main/webbrowser/webSessionPartition.ts`）：`handleConsoleMessage` 的 console 文本与错误摘要改用 `redactAndCutDetached`；`isCrossChannelDuplicateConsole` 不再对超大串做 `split(/\r?\n/, 1)`，改为有界首行截取 + `cutDetachedText` 指纹；`source` 经 `cutDetachedText` 限 512 字符（错误摘要内 256），避免超大 `data:` URL 被多条日志重复钉住。
- 批注 / 调试缓冲：`webAnnotationRecorder.ts` 的 `sanitizeSubmittedHtml` 改 `cutDetachedText`；`pwDebugCollector.ts` 的 `safePostData` / `onConsole` / `onPageError` / `onResponse` / `onRequestFailed` / `trimMaskedTailUtf8` / `networkBodies` 全部接入有界脱敏 + `detachDisplayText` / `cutDetachedText`；超长 `postData` 快速路径先预截断，再补 `maskExtraSensitivePostKeys`（`src/main/browser/policyRedaction.ts`：补齐 `card / cc[-_] / cvv / cvc / iban / account / pay(ment)?` 扩展键名的 JSON 字符串 / 标量 / `key=value` 形态，有界前缀避免 ReDoS）。

### 2.2 自动取体原始体积闸门与旧文档判定

- `src/main/webbrowser/netBodyFetch.ts`：新增 `AUTO_BODY_MAX_BYTES_DATA = 1 MiB`、`AUTO_BODY_MAX_BYTES_ASSET = 256 KiB` 与 `autoBodyMaxBytesForType`；`shouldAutoFetchBody(type, mime, knownSizeBytes?)` 超过对应类型上限即跳过自动抓取，且不置 `body` / `bodyTruncated`，显式 `get_network(includeBody=true)` / `responseFilePath` 仍按需经 CDP 现取（`planNetBodyFetch` 路由 `'cdp'`）。
- `src/main/webbrowser/netCapture.ts`：`knownResponseSizeBytes` 取 `Content-Length` 与 `encodedDataLength` 的较大正值，`Content-Encoding` 非 `identity` 时按 ×6 估算解压后体积（`COMPRESSED_SIZE_FACTOR`）。`onNetFinished` 仅对**严格早于**当前已提交代次的请求跳过自动取体（`reqNavId > 0 && reqNavId < tab.debugDocumentSeq`）—— 待提交导航的请求与响应先到的 `partial` stub（`navigationId === 0`）不误伤，`debugPreserve` / `recording` 不跳过。
- `src/main/webbrowser/WebBrowserService.ts`：补挂 `did-fail-provisional-load` → `handleDidFailNavigation(tab, isMainFrame)`（下载链接 / 204 / 取消导航不触发 `did-fail-load`，避免 `debugPendingDocumentSeq` 卡住）。
- `src/main/webbrowser/captureDebugger.ts`：新增 `CDP_NET_ENABLE_PARAMS`（`maxResourceBufferSize: 4 MiB` / `maxTotalBufferSize: 16 MiB` / `maxPostDataSize: 256 KiB`），在 `Network.enable`（主 target、子 target 与调试抽屉 watch）传入，Chromium 侧兜底拦截无 `Content-Length` / 缓存 / 304 的大资源跨 IPC 涌入主进程。

### 2.3 预算分级、跨文档与全局水位回收

- `src/main/webbrowser/netBuffer.ts`：新增 `AGENT_NET_BODY_BUDGET = 2 MiB`、`GLOBAL_NET_BODY_BUDGET = 24 MiB`、`GLOBAL_NET_BODY_TARGET = 16 MiB` 与 `dropNetBodiesWhere`（按条件清正文、标记 `bodyTruncated` 并同步按 UTF-8 字节扣账，保留条目元数据）。
- `src/main/webbrowser/netCapture.ts`：`STREAM_BODY_MAX` 由 2 MiB 降为 512 KiB；`trimNetLog` 对 `owner === 'agent'` 页签用 2 MiB 单页预算（用户页签 8 MiB）；新增 `dropPreviousDocumentNetBodies` / `reclaimTabNetBodies` / `trimGlobalGroupsNetBodies`（24→16 MiB 高低水位，先清旧文档再按最久未用淘汰，保护 `recording` 页与当前页）/ `reclaimWebGroupsMemory`（`warn` 仅清旧文档并在总缓冲 > 8 MiB 时压至 4 MiB，保留当前调试抽屉；`critical`/`severe` 全量清正文与流帧、`consoleLog` 裁剪至最近 50 条、录制页只清旧文档）。`trimGlobalGroupsNetBodies` 由 `webAgentBridgeHost` 在响应体回填与 WS / SSE 流帧后调用。
- `src/main/webbrowser/webSessionPartition.ts`：`handleDidNavigate` 在跨文档提交时对非 `debugPreserve` 且非 `recording` 的页签（含 `agent` 与 `user`）调用 `dropPreviousDocumentNetBodies`，丢弃旧文档正文与流帧但保留 `netLog` 条目与 `navigationId`（契约 595）。
- `WebBrowserService.reclaimMemory(severe)` 与 `BrowserService.reclaimMemory(severe)` 暴露给主进程压力保护；`pwDebugCollector.reclaimMemory(severe)` 清理 WS 流帧与 `Response` 句柄（`warn` 保留当前文档，`severe` 清全部并把 `consoleLog` 裁至 50 条；WS 条目记 `navigationId` 用于判旧文档）。

### 2.4 主进程内存压力主动释放

- 新增 `src/main/system/memoryPressureRelief.ts`：`classifyMemoryPressureLevel` 按 `largeObjectMb` / `heapUsedMb` 与 `heapUsedMb / heap_size_limit` 分级（`warn`：`largeObject >= 128 MiB` 或 `heapUsed >= 512 MiB`；`critical`：2× 阈值或堆上限 70%），仅增长预警（`memory pressure` 但未达档）不触发清理。
- `createMemoryPressureRelief`：30s 冷却（`PERF_MAIN_SAMPLE_MS`），`warn → critical` 升级立即穿透；每个 reclaimer 独立 `try/catch` 隔离异常并记录 `memory pressure reclaimer failed`；有实际回收或档位变化即记录 `perf.main` `'memory pressure relief'`，零回收重复告警按 5 分钟（`PERF_WINDOW_MS`）节流。
- `src/main/index.ts`：`MainPerfMonitor.onPressure` 首行无条件调 `memoryPressureRelief.handlePressure(pressure)`（不再受 `deviceMonitor.getLatestMetrics()` 是否就绪影响），reclaimer 为 `webBrowser.reclaimMemory(level === 'critical')` 与 `browser.reclaimMemory(level === 'critical')`；`CS_PERF_LOG=off` 时以 `startFallbackIfPerfLogOff()` 经托管定时器静默维持同样的堆保护（不发 `perf.main` 日志）。
- `src/main/system/perfLogAnalysis.ts`：`scenarioOf` 把 `'memory pressure relief'` 与 `'memory pressure reclaimer failed'` 映射到 `'main-memory-budget'`（不进 unmapped）。

## 3. 涉及文件

- 修改：`src/main/util/urlRedact.ts`、`src/main/webbrowser/captureDebugger.ts`、`src/main/webbrowser/netBuffer.ts`、`src/main/webbrowser/netBodyFetch.ts`、`src/main/webbrowser/netCapture.ts`、`src/main/webbrowser/webSessionPartition.ts`、`src/main/webbrowser/webAgentBridgeHost.ts`、`src/main/webbrowser/webAnnotationRecorder.ts`、`src/main/webbrowser/WebBrowserService.ts`、`src/main/browser/dataTools.ts`、`src/main/browser/policyRedaction.ts`、`src/main/browser/pwDebugCollector.ts`、`src/main/browser/BrowserService.ts`、`src/main/system/perfLogAnalysis.ts`、`src/main/index.ts`
- 新增：`src/main/system/memoryPressureRelief.ts`
- 新增 / 增补测试：`src/main/system/memoryPressureRelief.test.ts`（新增）、`src/main/webbrowser/netBuffer.test.ts`、`src/main/webbrowser/netBodyFetch.test.ts`、`src/main/webbrowser/netCapture.test.ts`、`src/main/webbrowser/navigationEvidence.test.ts`、`src/main/webbrowser/captureDebugger.test.ts`、`src/main/browser/pwDebugCollector.test.ts`、`src/main/browser/dataTools.test.ts`、`src/main/system/perfLogAnalysis.test.ts`

## 4. 验证与验收

- **代码提交**：`4c515039`（`fix(browser): 修复内置浏览器大响应导致主进程 V8 堆耗尽`）。
- **`--expose-gc` V8 堆探针（修复前 vs 修复后）**：60 份 2 MB 字符串经 `applyResponseBody(..., 65536)` 截断，修复前 `large_object_space` 114.7 MB；修复后 `netBuffer` / `webSessionPartition` / `pwDebugCollector` 三组探针均 `large_object_space < 20 MiB`、`heapUsed < 45 MiB`。
- **定向单测（按契约 417 未跑全量）**：14 个测试文件 329/329 用例通过（含上述新增 / 增补用例）。
- **静态检查**：`NODE_OPTIONS=--max-old-space-size=4096 npm run typecheck` 四段（node / web 全套静态与架构守卫 / mobile / tests）通过（注：冷态 `tsconfig.node.json` 约需 2.45 GB 内存，默认 2048 MB 堆上限会先让 tsc 自身 OOM）；`npm run lint` 通过（违规 89 / 基线 105，零新增）。
- **待用户实测**（Windows 打包版 + 本地大资源门户）：
  1. 并行 7–8 个内置浏览器会话反复导航含 40 MB+ JS 的门户页 50 次以上，`perf.main` 的 `largeObjectMb` / `heapUsedMb` 应保持稳定或经 `memory pressure relief` 回落后不再阶梯暴涨，不再出现无日志进程消失。
  2. 点击下载链接后再触发页面 XHR，调试抽屉仍能显示该 XHR 响应正文（验证待提交导航不被误判为旧文档）。
  3. 对当前页大响应调用 `get_network(includeBody=true)`，主进程无 2–7s 卡顿；`get_network(includePreviousDocument=true)` 仍可见上一文档请求元数据。

> 行为口诀：**「截断的文本要活很久就先预截断脱敏再剥离 V8 父串；大资源不进自动取体（体积闸门 + CDP 缓冲上限），旧文档只留元数据不留正文，主进程压力到位就主动回收而不是只告警」**。
