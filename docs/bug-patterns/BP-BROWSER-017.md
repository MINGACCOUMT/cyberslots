# BP-BROWSER-017：截断文本切片保留 V8 父串，64KB 正文钉住整份 MB 级响应体致主进程堆 OOM

- **症状**：Windows 打包版多会话（7–8 个内置浏览器自动化会话并行）反复导航本地大资源门户页后，主进程无 `app.shutdown` / `before-quit` / `app.error` / `render-process-gone` 记录直接消失；`perf.main` 显示 heap 峰值 3.4–3.5 GB、`large_object_space` 3.1–3.2 GB（`old_space` 仅 200–400 MB、消息库常驻 68–83 MB、`external` 32–36 MB），伴随 2.2–7.0s `event loop stall`。每次加载大资源门户页 heap 阶梯上涨 400–1200 MB，多次 GC 回收不下去。
- **域**：browser（内置浏览器网络采集 / 调试缓冲 / 主进程内存保护）。
- **相关**：`BP-ENG-042`（同根因，engine 子代理过程流 `slice` 尾行驻留）；`BP-BROWSER-006`（截断 JSON 脱敏顺序）。本条是 V8 父串保留在浏览器网络/调试缓冲链路上的同型复发，修复模式同族但落点与预算口径不同，故独立编号。

## 根因

```ts
// 1) 对完整响应体做全文脱敏后再截到 64KB
const masked = maskSensitiveInlineText(redactTextUrls(body, 'full'));
e.body = cutText(masked, 65536);        // cutText 内部 text.slice(...) → V8 SlicedString

// 2) 预算按截断后的 64KB 记账，看不到父串占用
tab.netBodyBytes = Buffer.byteLength(e.body, 'utf8'); // 64KB

// 3) console / postData / 调试流帧同样用 cutText / cutTail / .slice()
consoleLog.push({ text: cutText(maskedMsg, 1024) });
```

- V8 的 `slice()` 常返回引用父串的 `SlicedString`（`cutTail` / `trim` 派生串同）。长期驻留在 `tab.netLog[].body` / `consoleLog[].text` 的 64 KB 正文，实际各自钉住整份几十 MB 的原始响应体或日志父串。
- `NET_BODY_BUDGET` 只按截断后的 8 MB 记账，永远看不到父串；`agent` 页签跨导航保留旧文档 `netLog`，多条 64 KB 切片各自钉住一份 MB 级父串，几十次页面加载即可堆到 2–3 GB。
- 对 41.3 MB / 39.2 MB 的 JS 响应先做全文 URL / 凭据正则脱敏再截断，同时造成 2–7s 主进程事件循环卡顿。
- 本地 `--expose-gc` 实测：60 份 2 MB 字符串经 `applyResponseBody(..., 65536)` 截断后 `large_object_space` 仍占 **114.7 MB**；剥离父串后同数据 `large_object_space` < 2.5 MB。

## 正确写法

```ts
// ① 共享原语：有界预截断 → 脱敏 → 剥离父串重建独立串（src/main/util/urlRedact.ts）
export function redactAndCutDetached(text: string, maxLen: number, urlMode: 'full' | 'error' = 'full') {
  const preCap = Math.max(maxLen * 2, maxLen + 65_536);
  const preTruncated = text.length > preCap;
  const input = preTruncated ? cutText(text, preCap) : text;
  const masked = maskSensitiveInlineText(redactTextUrls(input, urlMode));
  const truncated = preTruncated || masked.length > maxLen || text.length > maxLen;
  return { text: cutDetachedText(masked, maxLen), truncated };
}

// ② 流式尾窗：来向行与裁剪结果都先 detachDisplayText
e.body = detachDisplayText(cutTail(full, maxLen));

// ③ 驻留前一律走 detach（console / postData / 调试流帧 / 指纹 Map key）
consoleLog.push({ text: redactAndCutDetached(rawMsg, 1024, 'full').text });
```

- **先预截断再脱敏**：截断点落在未闭合引号 / URL query 中间时，`maskSensitiveInlineText` 的未闭合形态规则仍会兜底，不泄漏截断边界的凭据；预截断上界 `max(maxLen*2, maxLen+65536)` 保证几十 MB 全文不进正则。
- **不只是截断结果要 detach**：`<= maxLen` 但由 `slice` 派生的字符串同样要重建；`consoleLog` 的 `source`、`recentConsoleFingerprints` 的 Map key 也要限长 + detach。
- 自动取体另加**原始体积闸门**（`Script` / `Stylesheet` > 256 KiB、`XHR` / `Fetch` / `Document` > 1 MiB 不自动抓正文，非 `identity` `Content-Encoding` 按 ×6 估算；显式 `includeBody` 仍按需走 CDP），从源头避免整份大响应体进入主进程。

## 守卫 / 回归锚点

- 契约 846（内置浏览器网络正文与调试缓冲 V8 内存治理）。
- 三组 `--expose-gc` 子进程堆探针（60 × 2 MB 截断后 `large_object_space < 20 MiB`）：
  - `src/main/webbrowser/netBuffer.test.ts`（`applyResponseBody` + `appendBodyLine`）
  - `src/main/webbrowser/navigationEvidence.test.ts`（`handleConsoleMessage` 含 `recentConsoleFingerprints`）
  - `src/main/browser/pwDebugCollector.test.ts`（console + `postData`）
- 体积闸门 / 旧文档判定 / 分级预算与回收：`src/main/webbrowser/netBodyFetch.test.ts`、`src/main/webbrowser/netCapture.test.ts`、`src/main/webbrowser/captureDebugger.test.ts`。
- 主进程压力主动释放与日志映射：`src/main/system/memoryPressureRelief.test.ts`、`src/main/system/perfLogAnalysis.test.ts`。

## 排查口诀

**「只要一条字符串是从更大的串里切出来、又要活很久，就先预截断再脱敏、最后剥离父串再存；预算只算截断后的字节，等于看不见父串 —— 大响应先在入口拦下来，别让整份响应体进主进程。」**
