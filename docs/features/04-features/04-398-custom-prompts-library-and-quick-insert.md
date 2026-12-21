## 4.398 双端自定义提示词库与输入框快捷插入（全局提示词 · 书签入口检索浮层 / 移动贴底抽屉 · 独立 `prompts.json` 原子落盘与跨端失效同步）

> 用户诉求：「支持用户配置自定义的提示词功能，放到类似 plan 一样的输入框图标，点击后可以搜索、选择用户配置的提示词，交互式触发，先把 P0 核心功能做好，双端都要」。判据为**新增功能**：P0 范围明确为「无变量模板、无工作区作用域、无全局快捷键与前缀触发，仅交互点选把提示词插入当前输入框光标处」。代码提交 `a0eb5d11`。

### ① 共享规则层（`src/shared/prompts.ts` · `src/shared/i18n/prompts.ts`）

- **数据模型与限额** —— `PromptItem`（`id` / `title` / `content` / `description` / `tags` / `pinned` / `sortOrder` / `usageCount` / `lastUsedAt` / `createdAt` / `updatedAt`）、`PromptSaveInput`、`PromptExportBundle`；`MAX_PROMPTS = 500`、标题 120 / 正文 50,000 / 简介 240 / 标签 12×32 字符、`PROMPT_SCHEMA_VERSION = 1`、`PROMPT_EXPORT_FORMAT = 'cyberslots-prompts'`、`MAX_PROMPT_FILE_BYTES = 64 MiB`。
- **校验与清洗** —— `sanitizePromptItem` / `validatePromptInput` 统一 `\r\n?` 换行归一、标签大小写不敏感去重（`normalizePromptTags` / `parseTagInput`）、所有截断复用 `@shared/text.cutText`（代理对安全）；`validatePromptInput` 保留可选字段 `undefined` 语义（区分「未传」与「显式清空」），带未知 `id` 的保存由存储层报 `prompt_not_found` 而非复活已删条目。
- **检索与排序** —— `filterAndSortPrompts`：无查询词按「置顶（`sortOrder` 手序）→ 使用次数 → 最近更新」，有查询词按「标题精确 > 标题前缀 > 标题子串 > 标签命中 > 正文命中」，返回置顶 / 置顶微标等展示信息；`collectPromptTags` 汇总标签；`formatPromptSnippet` 生成列表摘要。
- **插入分隔与选区替换** —— `formatPromptInsertion(before, after, content)` 与 `insertPromptText(text, start, end, content)`：英文词间补空格、CJK 与拉丁字符相邻按需补空格、多行块自动空行分隔、正文自身首尾已带换行时不再叠加；`insertPromptText` 按 `start/end` 选区替换并返回新文本与光标偏移（移动端与单测共用）。
- **导入导出与示例** —— `parsePromptContainer` 严格校验 `format === PROMPT_EXPORT_FORMAT`、`version <= PROMPT_SCHEMA_VERSION` 与 `items` 数组；`mergeImportedPrompts` 的 `replace` 遇空数组 / `{}` / `null` / 畸形 JSON / 全非法条目一律返回 `ok: false, persisted: false` 且保留原库，`merge` 按 `id` 与 `(title, content)` 签名双去重（同 `id` 更新前先查签名他项碰撞）并保留 `sortOrder`；`buildPromptExportBundle` 输出带 `format/version/exportedAt/items`；`buildStarterPrompts(locale)` 提供确定性 id 的中英各 4 条示例模板（幂等去重）。
- **错误码与双语文案** —— `extractPromptErrorCode` 统一解析 `empty_title` / `empty_content` / `max_prompts_reached` / `prompt_not_found` / `invalid_bundle` / `empty_import` / `service_unavailable` 等稳定错误码；`promptsZh` / `promptsEn` 经 `src/shared/i18n/index.ts` 汇入共享词典并由渲染层 `i18n/domains/composer.ts` 消费（中文无英文括号后缀）。

### ② 主进程存储、应用服务与双端传输（`src/main/prompts/promptStore.ts` · `promptApp.ts` · IPC / RPC）

- **独立落盘与原子性（`PromptStore`）** —— 独立文件 `userData/prompts.json`（含 `schemaVersion`，不塞进 `settings.json` / `PublicSettings`，跟随数据目录迁移）；所有写操作先构造不可变候选列表并 `writeJsonAtomicSync` 成功后再提交 `this.items` 与 `onChanged`（写盘失败零幽灵状态）；加载前 `statSync` 限 64 MiB，仅 JSON 解析失败 / 不可识别结构做 `.corrupt-*` 留证并拒写（按 mtime 防重复备份），瞬时 I/O 错误与更高 `schemaVersion` 保持未加载且禁止覆盖原文件。
- **覆盖导入保护** —— 合法 `replace` 覆盖非空库前先写 `prompts.json.bak-<stamp>`；被拒绝或无变化导入返回当前完整 `items` 且 `persisted: false`；`save` 带未知 `id` 抛 `prompt_not_found`；`reorderPinned` 无变化跳过写盘；`duplicate` 副本后缀按宿主语言 `L('（副本）', ' (copy)')`；`recordUse` 走 1.5s 延迟节流落盘（`.unref()`）且不发全量跨端推送；`importStarters` 单次原子批量去重写入。
- **应用服务与传输收口** —— `PromptAppService` 经 `composition/application.ts` 注入唯一 `ApplicationServices`（桌面 IPC 与手机 RPC 共用同一实例），无存储实例时读写统一 fail-closed 抛 `service_unavailable`；`src/main/ipc/prompts.ipc.ts` 注册 `prompts:list/save/delete/toggle-pin/reorder-pinned/duplicate/record-use/import/import-starters/import-file/export-file/info/reveal-file`（含入参校验、父窗口 `BrowserWindow.fromWebContents(e.sender)` 对话框与在途防重入锁、异步读盘与 64 MiB 闸），`src/main/remote/rpcPromptRoutes.ts` 注册 `prompts.list/save/delete/togglePin/recordUse/importStarters`；`prompts.changed` 领域事件经 `DesktopShellSubscriber` 下发轻量 `{ count, updatedAt }`、经 `RemoteProjectionSubscriber` 推 `prompts.changed`（契约 36 条事件，`payloadKind: 'invalidation'`、`maxPayloadTier: 'tiny'`）。
- **性能与架构门禁** —— `prompts:*` / `prompts.*` 全量快照通道在 `channelPerfPolicy.ts` 登记为 `bulk-transfer`；`scripts/check-deps.mjs` 的 D12 名单纳入 `src/main/prompts`（`RPC_HANDLER_DOMAIN_DIRS` / `IPC_CONVERGED_DOMAIN_DIRS`）。

### ③ 桌面端 UI（`PromptPickerPopover.tsx` · `PromptEditorDialog.tsx` · `SettingsPrompts.tsx`）

- **入口与布局注册** —— `composerLayout.ts` 新增动作 `'prompts'`（桌面与移动默认均为 `menu`，收在 `+` 菜单「提示词」，全 8 引擎通用；设置页 `SettingsComposer` 可将其拖回底栏并显示 `Bookmark` 图标）；`Composer.tsx` 经 `AddMenuItems` 折叠项与（手动拖入底栏后的）`PromptTriggerButton`（瞬态选择器：打开态轻底衬，选中插入后恢复常态）触发，`composerBarLayout.ts` 增 `hidePrompts / barPrompts / promptsCollapsedVisible`。
- **检索浮层（`PromptPickerPopover`）** —— `PopoverSurface` 锚定双栏（左搜索 / 标签胶囊 / 置顶与常用列表，右实时预览与编辑 / 复制 / 插入；窄视口退化为单栏）；`↑↓` / `Enter` / `Esc` 键盘导航且 `isComposing` 防中文 IME 误触发；空库提供「新建第一条」与「导入示例」，无结果可直接以搜索词新建，加载失败显示本地化错误与重试；面板级等待用 `BrandHero size={48}`；复制复用 `copyText` 并提示失败；底部「管理」直达设置页。
- **插入闭环（`Composer.tsx` + `ChipInput.tsx`）** —— `ChipInput.insertTextAtCaret` 改为返回 `boolean` 并复用契约 275 保真通道 `insertPlainText`（多行不把行首空格转 NBSP）；桌面用 `selectionTextRange()` 同时取起止偏移计算替换前后分隔符，仅在实际插入成功时弹「已插入」并 `recordUse`；触发钮、浮层 `open` 与插入函数统一加 `!hostRaceLocked`（锁定时自动关闭浮层）。
- **编辑弹窗（`PromptEditorDialog`）** —— `DialogFrame` 编辑类弹窗 `closeOnBackdrop={false}`、静态头底栏用 `DialogHeader/DialogFooter` 零硬线；标题 / 正文 / 简介 / 标签（含已有标签点选联想）/ 置顶与实时字数；保存期间 `<fieldset disabled>` 冻结输入并阻断关闭与返回，`editEpochRef` 防迟到回包误关窗；未保存关闭走确认框。
- **设置管理页（`SettingsPrompts`）** —— 设置「工具 → 提示词」（`SettingsView.tsx` 的 `TOOL_CATEGORIES` 与 `CATEGORY_SEARCH_TERMS`）；单一体化分组卡片 `divide-y` 承载搜索、标签筛选、置顶与上下排序、复制副本、编辑、二段确认删除、JSON 导入（合并 / 覆盖）/ 导出、打开数据目录；行级 busy 与统一错误 Toast、`selectedTag` 失效自动回落「全部」、复制定时器随卸载清理。

### ④ 移动端 UI（`PromptPickerSheet.tsx` · 手机 store 与入口）

- **入口** —— 手机 `+` 菜单在 `useSessionComposerLayout` 新增 `promptsSupported`（由 `SessionPage` 的 `onOpenPrompts` 与宿主支持态门控），`SessionComposerFooter` 在菜单渲染「提示词」项（移动端无内联死分支）；`promptsHostSupported` 为 false（旧宿主 `-32601`）时入口隐藏并展示升级提示。
- **抽屉交互（`PromptPickerSheet`）** —— `Sheet dock` 贴底抽屉（显式 `X` 关闭、无硬线、面板级 `BrandHero size={56}`）；搜索框与编辑输入使用 `bg-bg-panel/75` 柔和底衬，过滤按钮 `rounded-xl`、微标签 `rounded-md`；单击行体立即插入到输入框光标处并关闭，点行尾箭头原地切详情页（全文预览 / 插入 / 复制 / 置顶 / 编辑 / 删除），点「新建」原地切表单；保存期间冻结表单并阻断返回/关闭，`viewEpochRef` 防迟到回包误导航；`togglePin` / `remove` 失败提示与行级 busy；插入成功才提示并计次。
- **移动端状态与同步（`mobile/src/store/promptsStore.ts`）** —— `bindMobilePromptsRpc` 复用 `RpcClient`；`hydrate` 带 `storeSeq` / `pendingRefresh`（在途收到 `prompts.changed` 时结束后立即补拉，不丢最后一次刷新）与 `hostGeneration`（`resetHostState` / 重新绑定递增，旧宿主回包与 `finally` 均作废）；`refreshAll` 与长断线 `stale` 重连补拉；`-32601` / `method_not_found` 置 `hostSupported: false`。

### ⑤ 验证与待实测

- **三路只读审核与修复** —— 经 Kimi（UX/UI）/ Codex（正确性/安全）/ DSH（架构/可维护性）三路只读 XAgent 审核，逐条修复覆盖导入清库、`format/version` 校验、`persist` 先落盘后提交、加载错误分类、`recordUse` 节流、`pendingRefresh` + 宿主代次、旧宿主 `-32601`、赛马锁定态门禁、`insertPlainText` 保真通道与选区偏移、保存期间冻结、`bySig` 碰撞、D12 收口与 `bulk-transfer` 登记等全部严重 / 重要 / 轻微项。
- **定向单测（按契约 417 未跑全量）** —— 8 个相关测试文件 **87/87** 通过：`src/shared/prompts.test.ts`（7）、`src/main/prompts/promptStore.test.ts`（4）、`src/renderer/src/components/composer/PromptPickerPopover.test.tsx`（3）、`mobile/src/components/PromptPickerSheet.test.tsx`（3）、`src/shared/composerLayout.test.ts`（35）、`src/shared/remoteEventContracts.test.ts`（22）、`src/shared/channelPerfPolicy.test.ts`（5）、`mobile/src/pages/SettingsPage.composerLayout.test.tsx`（8）；覆盖畸形/错格式/未来版本覆盖导入拒写、同 `id` 签名碰撞与 `sortOrder` 保留、代理对截断、孤立 `\r`、CJK↔ASCII 与多行换行边界、写盘失败零幽灵状态、高版本拒加载、未知 `id` 报 `prompt_not_found`、覆盖前 `.bak-*`、节流 `recordUse`、幂等 `importStarters`、失败不计次、桌面错误重试态、移动端在途失效补拉、换宿主丢弃旧回包与 `-32601` 升级提示。
- **类型检查与静态门禁** —— 四套 `tsc`（`node` / `web` / `mobile` / `tests`）0 错误；`oxlint`（12 个核心文件）、`ui-guard`（U1–U13'）、`hooks-guard`、`mobile-guard`、`z-layer-guard`、`rpc-wire-parity-guard`（206 桌面方法 / 201 移动调用 / 36 事件 / 0 缺失）、`arch-hub-guard`、`check-deps`（含 `src/main/prompts` D12 校验）全绿。
- **待用户实测** —— ① 桌面端点 `+` 菜单「提示词」（或先在设置页拖回底栏后的书签图标）：空库显示「新建第一条 / 导入示例」，导入后搜索、切标签、`↑↓`/`Enter` 插入到原光标处不自动发送，选中文本后插入无多余空格，多行含行首缩进保真，赛马锁定态入口禁用；② 设置「工具 → 提示词」测试新建/编辑保存期间输入冻结、置顶排序、副本、二段确认删除、导出后再导入、以空 JSON（`[]` 或 `{}`）覆盖导入确认报错且不清空现有列表；③ 移动端 `+` 菜单打开「提示词」抽屉：单点行体立即插入并收起、行尾进详情、新建/编辑保存中返回被冻结、桌面增改后重开抽屉内容同步；连旧版桌面端确认显示升级提示。
- **行为口诀** —— **「提示词是用户自有的快捷剪贴板：独立 `prompts.json` 先落盘后提交、导入先验格式版本并拒空载荷、覆盖前留备份；`prompts.changed` 只发轻量失效信号，双端靠请求代次 + 在途补拉 + 宿主代次收敛；点选只插入当前光标处（选区替换按起止算分隔），不自动发送、不加变量与快捷键」**。

### ⑥ 后续精简与层级修复（代码提交 `5c0d749a`）

- **弃稿确认窗层级倒置修复** —— `PromptEditorDialog` 由 `z="z-50"` 调整为 `z="z-40"`，`ConfirmActionDialog` 默认提升至 `z="z-[60]"`，解决取消新建/编辑时确认窗被原弹窗遮挡的问题。
- **移除冗余 Summary 输入框** —— 列表已自动取正文首行作摘要，桌面 `PromptEditorDialog` 与移动 `PromptPickerSheet` 移除 Summary 表单字段及已无引用的双语词条 `promptsFieldDescription` / `promptsFieldDescriptionPlaceholder`；数据层保留可选 `description?: string` 兼容旧 JSON（编辑不清空历史摘要，移动端详情仅在自带时展示）。
- **空库态收敛为单一主操作** —— `items.length === 0` 时，桌面 `PromptPickerPopover` 隐藏顶部搜索框、右上角「+ 新建」与下沿分隔线，设置页 `SettingsPrompts` 隐藏右上角「导出」「+ 新建」及搜索框（仅留「导入」），移动 `PromptPickerSheet` 隐藏右上角「+ 新建」、搜索框与筛选栏，三端空态均仅留居中唯一新建入口；同步收紧双端空态单测断言。
- **验证** —— `web` / `mobile` / `tests` 三套 `tsc` 0 错误、`oxlint` / `ui-guard` / `hooks-guard` 通过、定向 Vitest 3 文件 **13/13** 通过（按契约 417 未跑全量）。

### ⑦ 默认位置收进加号菜单（代码提交 `8912f2fb`）

- **默认档案** —— `COMPOSER_DEFAULT_PLACEMENTS.desktop.prompts` 由 `inline` 改为 `menu`（移动端原本即 `menu`），底栏默认不再常驻书签；`+` 菜单项、设置页所见即所得拖拽与 `hidePrompts` 锚点回退沿用既有接线，老用户曾显式 `placements.prompts='inline'` 的偏好保留，「恢复默认」后回到 `+` 菜单。
- **验证** —— 定向 Vitest 5 文件 **80/80**（`composerLayout` / `composerBarLayout` / `SettingsComposer` / `useSessionComposerLayout` / `SettingsPage.composerLayout`）、`oxlint` 0 警告（按契约 417 未跑全量）。
