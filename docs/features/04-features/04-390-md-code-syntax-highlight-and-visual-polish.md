# 4.390 双端 Markdown 代码块语法识别高亮与视觉美化

> 关联契约：833（Markdown 代码块语法高亮共享内核与受控识别）、64（折叠高度与剩余行数对账）。代码提交 `0d020e08`。

## 背景与判据

用户反馈「markdown 预览，vscode 对于代码块是有代码识别后的高亮美化的，本程序没有」，要求同级 VS Code 源码借鉴。核查后确认：桌面/移动端 `MdPre` 此前仅对 `mermaid` / `html` / `diff` 做专门渲染，其余显式语言与裸围栏一律透传原始文本；同时移动端工作区 `.md` 文件预览仍是裸 `<ReactMarkdown>`（R4 站点豁免），连代码卡头栏、复制、折叠与 Mermaid/Diff 都没有。

判据为**功能设计遗漏补齐 + 双端渲染一致性收口**：借鉴 VS Code `markdown-language-features` 的「highlight.js + `ignoreIllegals` + info-string 清洗」轻量同步路线（不引入每块一个 Monaco/CodeMirror 实例），复用双端已有 `highlight.js@11.11.1` 与 `.hljs` 色盘，把识别高亮收口到共享纯内核，并由组件层统一接线。

## 关键实现

### 1. 共享纯内核 `@shared/mdCodeHighlight`（契约 833）

- **零三方依赖**：仅相对导入 `./highlightLangs` 与 `./mdFence`，以最小结构接口 `HighlighterLike` 注入 `highlight.js`（满足 `check-reuse` R2 纯净性），三个入口 `parseFenceLang` / `normalizeMdCodeLang` / `highlightMdCode` 纳入 R1 denylist 防端内重写。
- **info-string 解析**：先按空白定位首个 `language-*` token，再按 `/[\s|:,{?;[\]]/` 截断附加元数据，保留 `c++` / `c#` / `f#` / `objective-c` / `vb.net`（不照搬 VS Code 含 `+` 的分隔符，避免把 `c++` 截成 `c`）。
- **别名归一**：复用 `LANG_BY_EXT` 并补 `py3` / `python3` / `json5` / `typescriptreact` / `javascriptreact` / `c#` / `csharp` / `mdx` / `svelte` / `objective-c` / `vb.net` / `conf` / `cfg` / `env` / `dotenv` 等；`plaintext` / `text` / `txt` / `plain` / `none` / `nohighlight` 显式短路为 `null`；`shell` 按正文是否含真实 `$ ` 提示符行分流 `shell`（Shell Session）与 `bash`；`properties` 在移动端缺省 grammar 时回落 `ini`；未知显式语言只回退纯文本，绝不转入 `highlightAuto`。
- **显式语言与流式/超长熔断**：`highlight.js` 统一 `ignoreIllegals: true`；桌面限 `60_000` 字符 / `3000` 行，移动限 `32_000` / `2000` 行；桌面流式期允许 `16_000` 字符 / `400` 行内短显式块实时高亮（前置已闭合块经 `useMemo` 命中缓存），移动端流式期统一保持纯文本，避免逐拍重高亮卡顿。
- **裸围栏受控识别**：流式期禁用；仅 `!isAlignmentDependent` 且排除框线/盲文字符与 ≥2 行内部列对齐（`\S {2,}\S`）后，使用桌面全量包与移动 `common` 交集的 16 门高信号语言（`AUTO_DETECT_LANGS`）对最多 `2000` 字符样本（截到换行）跑 `highlightAuto`，`relevance >= 6` 再单语言全文高亮；桌面上限 `6000`、移动 `3000` 字符；头栏继续显示「代码」，不把推测语言当事实展示。
- **输出保真校验**：`verifyHighlightedHtml` 只放行平衡的 `<span class="…">` / `</span>`，剥离标签后单趟反转义 `&amp; &lt; &gt; &quot; &#x27; &#39;` 必须与 `sourceText` 逐字符全等，并拒绝任何未转义裸 `<` / `>`，失败或异常一律回退纯文本。

### 2. 双端 `MdPre` 接线与 DOM 不变量

- 桌面 `src/renderer/src/components/MdCodeBlock.tsx` 注入 `highlight.js` 全量包（工作区源码预览本已静态打包，零新增体积）；移动 `mobile/src/components/MdCodeBlock.tsx` 保持 `highlight.js/lib/common`（产物实测仅 36 门语言，不引全量）。
- 高亮 `useMemo` 置于所有 early return 之前并内部短路 `proseFallback` / `mermaid` / 默认进预览的 `html` / `diff` / 空块；成功时经 `cloneElement(codeChild, undefined, <span className="hljs" dangerouslySetInnerHTML={{ __html }} />)` 包裹，保留 `MdCode` / `MdCodeChip` 的 `inPre` 语义与 `<pre>` DOM 身份（流式横滚 `scrollLeft` 不重置）。
- 保留 `sourceText` 末尾换行供高亮与最终 DOM，去尾换行的 `rawText` 仅用于行数、折叠与分流判断，`pre.textContent` 复制与 `MdSelectionArea` 行号反查零偏差；折叠公式继续唯一调用 `codeCollapseMaxHeight(threshold)`（契约 64）。
- **原始 HTML `<pre>` 防吞**：仅当唯一非空子元素是 `code`（兼容 `type === 'code'` 与覆写 `MdCode` 的 `props.node.tagName === 'code'`）且 children 为 `string | undefined` 时走围栏代码卡（空围栏照旧 `return null`）；其余原生 `<pre>`（如 `<pre><code><span>…</span></code></pre>`、`<pre>纯文本</pre>`）剥离 `node` 后原样透传并保留 `MdInPreContext=true`。
- **流式与未闭合围栏解耦**：`highlightMdCode` 的 `streaming` 只读消息级实时流标志，不混入文档级 `sourceUnclosed`（后者仅用于禁用自动折叠与 HTML 预览脚本降级），避免含未闭合围栏的历史消息或磁盘 `.md` 让整篇已闭合代码块失去高亮。

### 3. 磁盘 `.md` 预览收口与门禁

- 新增 `MdDiskFileContext`（双端 `mdFence.tsx`）与 `MdRender` 透传：桌面 `allowRawHtml`（磁盘 `.md` 预览）跳过 `stripThinkTagResidue` 与 `normalizeMarkdownForRender`，逐字节忠实原文并对齐选区行号定位；`MdPre` 在磁盘上下文跳过模型正文 `proseFallback` 误降级。桌面 `MdSelectionArea` 为 `MdRender` 补 `key={`${effectiveLinkSessionId}|${path}`}` 隔离切文件状态。
- 移动端 `mobile/src/components/MdBody.tsx` 新增磁盘专用壳 `MdFileBody`：跳过正文归一、`filePreviewRehypePlugins` + 固定 `pre: StableMdPre`（透传 `preProps`）、`MdDiskFileContext=true`、`key={docKey}`（`${sessionId}|${path}`，不含 `refreshKey`）；`mobile/src/components/workspace/FilePreviewView.tsx` 改调 `MdFileBody`，移走裸 `<ReactMarkdown>`。
- `scripts/check-reuse.mjs`：清空 `R4_EXEMPTIONS`（全仓 0 条站点豁免），`checkSources` 增加 `r4Exemptions` 注入参数，`--selftest` 改用合成豁免夹具并断言缺注释必报「R4 豁免注释缺失或理由不符」。

### 4. 双端 CSS 与主题令牌统一

- 移动端 `mobile/src/styles/index.css` 补齐 `--code-keyword` / `--code-string` / `--code-number` / `--code-title` / `--code-attr` 五套皮肤令牌；双端 `.hljs-*` 全部收口到 `var(--code-*)` / `var(--ink*)` / `var(--ok)` / `var(--err)`，移除重复的 `[data-mode='dark'] .hljs-*` 覆盖块，消除暗色漏覆写 `selector-*` / `bullet` / `link` / `template-variable` 的历史缺口。
- 补齐 highlight.js v11 token：`.hljs-meta` / `.hljs-tag` / `.hljs-punctuation` / `.hljs-operator` / `.hljs-property` / `.hljs-variable.language_` / `.hljs-variable.constant_` / `.hljs-doctag` / `.hljs-formula` / `.hljs-meta-string` / `.hljs-template-tag` / `.hljs-builtin-name` 等；`.hljs-function` / `.hljs-class` / `.hljs-params` / `.hljs-subst` 保持 `var(--ink)`（C++/C# 整段签名不涂蓝）；`.hljs-addition` / `.hljs-deletion` 不加 `display: inline-block` 以守住契约 64 行盒。
- 双端 `.md-body pre` 增加 `tab-size: 4`（不动移动端源码预览 `.pv-code` 的 `tab-size: 2`）；移动端 `.md-body pre` 底色/边框对齐 `--bg-panel` / `--line` 与头部一致；`themeTokens.test.ts` 将 `--code-*` 纳入双端 5 套皮肤完备性校验。

## 回归锚点

- 纯内核：`src/shared/mdCodeHighlight.test.ts`、`src/shared/highlightLangs.test.ts`。
- 双端组件与文件预览：`src/renderer/src/components/MdCodeBlock.test.tsx`、`mobile/src/components/MdCodeBlock.test.tsx`、`src/renderer/src/components/workspace/FilePreviewPanels.mdHtml.test.tsx`、`mobile/src/components/workspace/FilePreviewView.mdHtml.test.tsx`、`mobile/src/components/MessageBubble.codeScroll.test.tsx`、`src/renderer/src/components/MessageItem.incident.test.tsx`、`mobile/src/components/MdBody.incident.test.tsx`、`src/renderer/src/components/MessageItem.echoFence.test.tsx`、`mobile/src/components/MdBody.echoFence.test.tsx`、`src/renderer/src/components/streamingPerf.test.tsx`。
- 样式与门禁：`src/renderer/src/styles/themeTokens.test.ts`、`node scripts/check-reuse.mjs` 与 `--selftest`、`test/packGate.smoke.test.ts`。

## 验证与待真机实测

- 代码提交前实测：定向 Vitest 14 文件 **106 例全绿**（按契约 417 **未跑全量**）；`typecheck:web`（含全套静态门禁与自检）、`typecheck:mobile`、`typecheck:tests`、`npx electron-vite build`、`npm run build:mobile`、`check-reuse --selftest`、`npm run lint`（89 / 基线 105）、`node scripts/run-gates.mjs perf:budget` 均 exit 0；`typecheck:node` 当时仅并行会话新增 `src/main/engine/plugins/dsh.plugin.test.ts` 类型报错（未触碰）。两轮独立审核（Kimi XAgent 设计审核 + 双子代理实现/样式审核）提出的 P1 问题已全部修复并补测。
- **待用户实测**（未在真机桌面/移动端 GUI 截图验收）：
  1. 桌面工作区 `.md` 预览与消息流：`ts` / `python` / `bash` / `json` / `diff` / `c++` / `c#` / `shell` 显式围栏出现语法配色与 4 空格制表缩进；裸围栏高置信代码自动着色且头栏仍显示「代码」，英文散文 / ASCII 框线图 / 多列日志保持单色；含未闭合围栏的片段不连累前面已闭合块高亮；`<pre dir="rtl" title="...">` 等原始属性与磁盘 `<think>` 示例行完整保留；长代码块折叠/展开与划词行号定位正常。
  2. 桌面流式输出：短显式代码块实时高亮，超过 16KB / 400 行暂停并在收尾后补齐；浅色 / 纯白 / 暗色三肤下关键词、字符串、属性与注释可读性（亮色沿用既有 CodeMirror `--code-*` 色板，若观感偏淡再单独调色）。
  3. 移动端工作区 `.md` 预览与对话气泡：代码块显示统一代码卡（复制/折叠/Mermaid/HTML 预览），原始 `<pre>` 内嵌标签与属性保留，浅色 / 深色皮肤对比清晰，超宽代码横向滚动位置在流式更新中不归零。
