# 4.391 Codex 原生交接会话元数据补全与空 provider 索引自愈

> 代码提交 `8ba7b10e`。

## 背景与判据

用户反馈：切引擎到 Codex（native handover）产生的会话，之后每次恢复都会报错并降级——红框 `Thread resume failed — started a new thread to continue: This chat uses model provider “”, which is no longer configured. Restore this provider’s configuration to continue.`，同时提示 `Codex could not restore its own session; continuing in a fresh one (2/2 turns replayed)`。落盘现场为 `~/.codex/state_5.sqlite` 的 `threads` 表对应行 `model_provider = ''`（空串、`history_mode = legacy`），对应 rollout 首行 `session_meta` 没有 `model_provider`。

核实结论：`codexCodec` 合成 rollout 时此前**刻意不写 `model_provider`**（假设引擎会自行解析当前 provider）；而 codex 0.171.0+ 的 `thread/resume` 不再回落 `config.toml`，而是取持久化元数据里的 provider（`threads.model_provider` 优先，其次 rollout `session_meta.model_provider`）校验 `model_providers`，空串不视为缺省，直接返回 `-32600` + `data.type = "modelProviderNotConfigured"` / `data.modelProvider = ""`。一旦派生索引写入 `''` 行，该会话即永久无法 resume（只补 rollout 无效，DB 行优先）。

判据为**功能设计遗漏补齐**：跨引擎原生交接产物漏写了引擎持久化元数据必需字段，且对存量空 provider 索引行没有恢复自愈路径。

## 关键实现

### 1. 共享配置读取 `src/main/config/codexModelProvider.ts`

- `parseCodexModelProvider(rawToml)` 解析顶层 `model_provider`：剥除 UTF-8 字节序标记并 `trim()`，缺失 / 空串 / TOML 解析失败一律安全回落 `'openai'`。
- `readCodexModelProvider(home)`（同步，供 `NativeCodec.encode`）与 `readCodexModelProviderAsync(home)`（异步，供 `CodexAdapter` 恢复重试）共用同一解析口径；模块不依赖 electron 与子进程探测，避免 `codec` 层把运行时配置快照依赖拖进来。

### 2. 根因修复：合成 `session_meta` 写入 `model_provider`

- `src/main/engine/codec/codexCodec.ts` 的 `encodeCodexRollout` 在首行 `session_meta` 写入 `model_provider: readCodexModelProvider(home)`（缺省 `'openai'`），对齐真实 codex rollout 格式，避免每次切引擎产出畸形文件。
- 仍**刻意不写 `history_mode`**（缺省即 `legacy`，写 `paginated` 会把历史另存 sqlite 导致只写 rollout 读不到）；`codexNativeCodec.capability.note` 同步更新。

### 3. 存量自愈：`thread/resume` 命中空 provider 时按当前配置重试一次

- `src/main/engine/codex/rpc.ts`：`RpcError` 保留 JSON-RPC `error.data`，上层可精确判结构化错误。
- `src/main/engine/codex/CodexAdapter.ts`：`isEmptyModelProviderNotConfigured` 仅匹配 `data.type === 'modelProviderNotConfigured'` 且 `data.modelProvider` 为空串（或错误文案 `uses model provider “”` / `""` / `''`）；非空 provider 报错（如 `"anthropic"`）绝不吞掉、不代为覆盖。
- `openResume` / `openThread`：首次 `thread/resume` 命中空 provider 报错时，读取当前 `config.toml` 的 `model_provider`，以 `config: { ...existing, model_provider }` 重试一次（不超限重试），并把该 override 同步带进 legacy 线程的全量回放补趟请求；若重试仍失败，清除临时 `config` 字段后干净回落 `thread/start`。原线程 id 保留，不触发 `resumeDowngraded` 降级补种。

## 回归锚点

- `src/main/engine/codec/codexCodec.test.ts`：缺省无 `config.toml` 写入 `'openai'`；配置自定义 provider（含 UTF-8 字节序标记）原样写入；缺省 / 空串 / 非法 TOML 均安全回落 `'openai'`。
- `src/main/engine/SessionManager.engineSwitch.test.ts`：切引擎到 Codex 原生交接产物 `session_meta.model_provider` 接线（默认 `'openai'` 与 `config.toml` 指定 `'custom'` 两种）。
- `src/main/engine/codex/CodexAdapter.notifications.test.ts`：`RpcError.data` 保留、空 provider 结构化报错重试恢复（含 legacy 补趟透传 override）、非空 provider 不覆盖、单次重试上限。

## 验证与待实测

- 定向 Vitest：`codexCodec.test.ts`、`CodexAdapter.notifications.test.ts`、`SessionManager.engineSwitch.test.ts` **3 文件 / 136 例全绿**；另跑 `src/main/engine/codex/`、`compactionHistory.test.ts`、`test/snapshot/codex.appServer.replay.test.ts`、`adapterConstruction.guard.test.ts`、`test/engineParity.test.ts` 共 24 文件 / 440 例全绿（按契约 417 **未跑全量**）。
- 静态门禁：`npm run typecheck`（node / web 含全套静态守卫 / mobile / tests）与 `npm run lint` 通过；`scope:check` 7 个改动全部在允许面内。
- 隔离真机 CLI 端到端核验（临时目录 + 隔离 `CODEX_HOME`，`codex-cli 0.177.4`）：真实 `encodeCodexRollout` → `materializeCodexRollout` → `CodexAdapter.start()` 首行 `session_meta.model_provider === 'custom'`，首次恢复保留原 `threadId`；把 `state_5.sqlite` 对应行改为空串后再次真实 `CodexAdapter.start()`，命中空 provider 后自动带 `config.model_provider` 重试恢复同一 `threadId`，无 error 事件、无降级；未触碰真实 `~/.codex`。
- **待用户实测**：① 在报障机器的 codex 0.171.0 环境对原报错的切引擎 Codex 会话重新唤醒 / 发送消息，确认不再出现 `modelProviderNotConfigured` 红框与降级重播提示；② 从其他引擎新切到 Codex 后重启应用再恢复该会话，确认可原生续接且 rollout 首行 `session_meta` 带有当前 `model_provider`。
