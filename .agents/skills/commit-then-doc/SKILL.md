---
name: commit-then-doc
command: commit-then-doc
description: 仅斜线命令触发（技能含 commit 动作，禁止 AI 自动触发）。【核心禁令：限制死不要改代码，只提交代码 + 写文档！严禁在执行本 skill 时修改任何业务代码/测试/脚本/配置/注释】。顺序与 doc-and-commit 相反：第一步先把本对话已完成的代码/测试/配置精确 commit（严禁把工作区待攒批的 `docs/**` 或其他对话改动混入代码提交，保持代码 commit 纯净）；第二步再按最新代码把本对话新增/优化的功能写入当周变更分片 `docs/features/changelog/YYYY-Www.md`（与 `00-changelog.md` 周索引）及对应 `docs/features/04-features/04-XX-*.md` 模块文档（严禁再往 `index.md` 双写流水条目），纯代码 bug 记入 `docs/bug-patterns/index.md`（活跃行 ≤30，超限时先迁稳定旧条目到 `archive.md`，全库 ID 唯一），共性规范沉淀进 `docs/agents/<域>.md`（含 `agents-md sync` 与 `scripts/contract-verify.json` 绑定），并跑通 `doc-budget-guard.mjs`；第二步产出的文档改动**故意留在工作区不 commit**，留待用户攒一批后一次性批量提交全仓文档。【安全红线：文档及 commit 信息中绝对严禁包含任何 key、password、token、IP 地址、密钥、密码等敏感凭据与网络环境信息，示例一律占位符脱敏】。
---

# Commit Then Doc（先纯代码提交，再写文档留工作区待批量提交）

开发回合收尾的「代码/文档解耦」动作：**限制死不要改代码！第一步先把本对话已就绪的代码单独 commit（不混入文档），第二步再把本对话的功能文档/避坑台账/规范契约写到工作区磁盘上并停在未提交状态**，由用户攒完一批对话后统一把全仓 `docs/` 一次性提交。

- 希望「代码与文档同笔 commit」时，继续使用 `doc-and-commit`；
- 希望「代码 commit 纯净 + 减少文档修订历史与本地松散对象 + 后期一次性批量提交全仓文档」时，使用本 skill。

> **范围红线（强制）**：第一步只提交**本对话**改动的代码文件；第二步只写**本对话**的内容与**本对话做出的修改**（其他对话的功能/改动、与本对话无关的文档漂移一律不碰；若本对话改动已被后续对话回退/删除，一律以最新代码为准，不写已不存在的功能并清掉失效描述）。

## 核心红线：限制死不要改代码（绝对禁令）

- **全程严禁修改任何代码文件**：执行本 skill 期间，严禁修改任何业务代码、测试代码、构建脚本、配置文件或代码注释（如 `src/**`、`mobile/src/**`、`scripts/**`、`package.json` 等）。所有代码改动与验证必须在进入本 skill 前已全部就绪；**严禁借口“测试挂了顺手修一下”“补注释防复发”“跑 `lint --fix`”碰代码**！
- **分阶段写入权限**：
  - **第一步（纯代码 commit 阶段）**：**零文件写入**（白名单为空），只允许只读盘点与 `git add <精确代码路径>` / `git commit`。
  - **第二～三步（写文档与门禁校验阶段）**：允许新建/编辑的文件白名单**仅限** `docs/features/**`（当周 `changelog/YYYY-Www.md`、`00-changelog.md`、`04-features/04-XX-*.md`、`04-features/README.md` 等；`index.md` 仅顶层章节导航变动时才改）、`docs/bug-patterns/**`（`index.md`、`archive*.md`、`BP-*.md`）以及确需沉淀规范时的 `docs/agents/*.md`（含 `agents-md sync` 生成的 `docs/agents/INDEX.md`）。根目录 `AGENTS.md` 与 `scripts/doc-budget-baseline.json` **绝对禁止修改**。唯一例外 `scripts/contract-verify.json`：只许为本次新沉淀的契约编号登记绑定条目（见下文「新契约必须带可执行绑定」），不得改动其他条目。除此以外的文件绝对禁止修改！
- **严禁包含任何敏感凭据与 IP 地址（绝对安全红线）**：commit 提交信息、文档正文、示例代码、配置说明、命令、测试记录与沉淀规范中**绝对严禁出现任何真实的或形式上的 API Key、password、token、Secret、真实 IP 地址（公网/内网/局域网真实 IP）、密钥、密码等敏感信息**！示例一律使用标准占位符（如 `<API_KEY>`、`<PASSWORD>`、`<SERVER_IP>`、`your-token`，或 `127.0.0.1`、`localhost`）严格脱敏。

---

## 第一步：纯代码 commit（并发安全，零文档混入）

先把本对话已完成的代码改动落库，确保后续写文档有清晰的代码基线，且代码 commit 历史绝对纯净。

### 并发安全与文档隔离红线

- **禁止 `git stash` / `git checkout .` / `git reset --hard` / `git clean -fd`**：工作区里可能同时存在其他 agent 正在编辑的代码，**以及之前多轮对话故意留在工作区待批量提交的 `docs/**` 改动**——执行上述破坏性命令会直接冲掉其他会话代码或丢掉累积的未提交文档！
- **禁止 `git add .` / `git add -A`**：必须逐个列出**本对话改过的精确代码路径**。
- **严禁把未提交的 `docs/**` 带进代码 commit**：
  - 本 skill 模式下，工作区常态存在之前多轮对话累积的 `docs/features/**`、`docs/bug-patterns/**`、`docs/agents/**`（以及配套契约绑定的 `scripts/contract-verify.json`）未提交改动。
  - 这些文件是**刻意留待用户批量提交的文档**，第一步**绝不暂存、绝不回退、绝不动**！
  - 只有当本对话本身是代码任务且在进入本 skill 前已经作为代码改动修改了非文档类文件（含代码源码、单测、脚本、配置），才在本步精确暂存。

### 提交粒度与规范

- **Conventional Commits 1.0.0 + 中文**：标题动词开头 ≤72 字符，正文 2–4 条要点说明 Why（动机/根因）+ What（关键实现/行为变化）。
  - 常用 type：`feat` / `fix` / `refactor` / `perf` / `style` / `test` / `chore`；scope 取改动主模块（如 `engine`、`chat`、`mobile`、`browser`、`remote`、`workspace`、`race`、`ui`）。
- **细分独立功能点**：若本对话只做了一个独立功能/修复 → 1 笔纯净 commit；若本对话完成了多个彼此独立的细分功能点 → 按功能点拆为独立 commit（共编文件按先后顺序整体归入最先出现的 commit，避免中间态编译损坏）。
- **无待提交代码时跳过提交**：若本对话代码在更早步骤已 commit（或本次无需代码 commit），先用 `git log --oneline -5` 核实对应提交，明确记录 commit hash 后直接进入第二步，不做空提交。
- **同文件竞态**：若已知另一 agent 正在写同一个代码文件，等对方写完再 commit，避免把半成品暂存进去。
- **不 push**（push 需用户确认）；**不 amend**。

### 标准执行命令

```bash
# 1. 只读盘点本对话代码改动面（严禁修改任何文件）
git status
git diff --stat
npm run scope:check   # 若本会话已建 .dev/scope-session-<id>.json，用 --scope 核对；他人改动只点名不回退

# 2. 仅精确暂存本对话改过的代码/测试文件（绝不包含 docs/**，绝不 git add .）
git add src/renderer/src/components/ChatView.tsx \
        src/renderer/src/components/ChatView.test.tsx

# 3. 强校验暂存区：必须只有本对话的代码文件，0 个 docs/**，0 个他人文件
git diff --cached --name-only
# 若误暂存了 docs/** 或非本对话文件 → 立刻撤出暂存区：
# git reset HEAD -- <误暂存路径>

# 4. 提交纯净代码 commit（标题与正文严禁敏感凭据/真实 IP）
git commit -m "feat(chat): ..."

# 5. 记录刚提交的 hash，供第二步核对代码使用
git log -1 --stat
```

---

## 第二步：梳理本对话干了什么 & 核对最新代码

### 工作区目标文档（先读这些）

- 功能总指引（纯导航入口，≤32 KB，**禁写 `> 🆕` 流水**；平时不改）：`docs/features/index.md`
- 变更记录周索引（纯目录表，≤32 KB，**禁写 `> 🆕` 正文**，与周分片双向链接闭环）：`docs/features/00-changelog.md`
- 按周变更正文分片（只写当周 ISO 周文件，历史周封存只读，单周 ≤512 KB，顶部最多 1 行 `> 最后更新：`）：`docs/features/changelog/YYYY-Www.md`
- 分模块功能详解：`docs/features/04-features/04-XX-*.md`（单模块 ≤200 KB；存量棘轮大模块 0 增长余量；总表见 `04-features/README.md`）
- 项目总览与其余 `docs/**/*.md`（单文件 ≤256 KB）：`docs/features/01-overview.md` 等
- 纯代码 bug 避坑模式库（活跃表 ≤30 行、≤24 KB；Top 5 与活跃表严格同步；独立归档 `docs/bug-patterns/archive.md` ≤256 KB；单详情 `BP-*.md` ≤32 KB）：`docs/bug-patterns/index.md`
- 避坑模式规则：`docs/bug-patterns/README.md`

全仓文档体量、周分片闭环与避坑库结构红线由 `node scripts/doc-budget-guard.mjs` 强制守卫（契约 815，挂入 `typecheck:web` 与 `ci-static`）。

### 改动归类与黄金判据

逐条列出本对话的改动（可直接对照第一步刚提交的 `git show --stat <commit>`），归类为三种：

- **新增功能 / 功能优化** → 必须写进功能列表文档。
- **修 bug** → 按黄金判据判定：
  - **属于功能设计遗漏（要写进功能文档）**：系统设计时漏掉了某个功能设计（漏入口、漏跨引擎/大小写/历史数据、漏在途状态与防重、多入口设计不一致收口对齐等），补齐后算功能点补充，正文写明「属功能设计遗漏/补齐/收口」。
  - **纯代码 bug（不写功能文档）**：实现与既定设计不符、纯逻辑/时序/边界错。代码已在第一步用 `fix(...)` commit 记录，此处按下方 Bug Pattern Registry 决定是否登记避坑模式，**严禁硬塞进功能列表与周变更流水**。
- **纯重构 / lint / 样式 / 注释 / 依赖** → 不写功能文档。

### 研发与设计规范沉淀（写进 `docs/agents/<域>.md`）

- 根 `AGENTS.md` 已瘦身为「核心 + 领域路由」（`agents-md check` 守 ≤ 32000 字节），契约正文按领域拆分在 `docs/agents/*.md`（mobile / race / engine / session / remote / worktree / browser-computer / ui / process），全量契约标题索引在 `docs/agents/INDEX.md`（sync 生成物）。
- 若所修 bug 或设计收口涉及**研发规范、设计规范、全局共性或多模块通用约束**，用**精简准确的 2–3 句话**作为一条编号契约追加到**对应领域文件**的 `## 契约` 节末尾（编号取当前最大 +1，全局唯一；**注意先读磁盘最新内容，避免与工作区里尚未提交的上一轮新契约撞号**）；随后运行 `node scripts/agents-md.mjs sync && node scripts/agents-md.mjs check`。**严禁把契约正文或标题写进根 `AGENTS.md`**，勿手改 `INDEX.md`。
- **新契约必须带可执行绑定**：沉淀契约后必须跑 `node scripts/contract-verify.mjs` 并通过。未绑定时在 `scripts/contract-verify.json` 的 `contracts` 下为该编号登记 `kind`（invariant / visual / process）、`verify`（**已存在且真正断言该行为**的测试文件或门禁脚本）、`owner`（源码路径）；找不到真正守它的测试 → 不写成编号契约，在回复里注明「需代码会话补测试后再沉淀」。严禁为过门禁登记不相关的测试。
- 沉淀契约产生的 `docs/agents/<域>.md`、`docs/agents/INDEX.md` 与 `scripts/contract-verify.json` 改动均随文档一起留在工作区，等批量提交文档时**一并暂存提交**（切勿拆开导致 `contract-verify` 红灯）。

### 纯代码 bug 的避坑记录（Bug Pattern Registry，门禁 D4 强制）

- **只记代表性模式**（四条同时满足）：①至少 2 次同类现象，或单次但造成数据丢失/安全越权/整树黑屏/进程崩溃等高危后果；②有代码级根因；③有可复用修复模式；④不是功能设计遗漏。一次性 typo、环境问题、纯文案不记。
- **同类合并计次**：同症状 + 同根因 = 同一 `BP-<域缩写>-<3位>`（域缩写大写，如 `BP-ENG-001`），不新增行，只把「次数」+1 并更新「最后出现」；根因不同才新建 ID，并在「相关」列引用旧 ID。
- **默认只读摘要**：动手修 bug 前只读命中行（≤5 行），禁止把 `<ID>.md` 全文塞回上下文。
- **修完即更新（D4 强制）**：
  - **已有模式复发**：在 `docs/bug-patterns/index.md` 活跃表将「次数」+1、更新「最后出现」；若原条目已归档在 `archive*.md` 但再次复发，迁回 `index.md` 并从 `archive*.md` 移除（保全局唯一）。
  - **新模式登记**：先搜磁盘最新 `index.md` 与全部 `archive*.md` 确认 `BP-<域>-<3位>` **全局唯一不撞号**（含工作区尚未提交的新登记 ID），按模板新增一行（症状 ≤40 字、修复模式 ≤60 字、状态 `✅`/`⚠️`/`🧊`）。可选详情 `docs/bug-patterns/<ID>.md` 须 **≤32 KB**。
  - **活跃行上限 ≤30 与独立归档**：新增后若超过 30 行（或 `index.md` 逼近 24 KB），先把最老的已稳定 `✅` 条目迁入 `docs/bug-patterns/archive.md`（逼近 256 KB 按年拆 `archive-YYYY.md`），同步更新 `index.md` 底部 `## 历史归档入口` 条数；**严禁在 `index.md` 末尾内嵌 `## 归档` 表格行**。
  - **`## Top 5 高频` 严格投影同步**：Top 5 必须是 `## 活跃模式` 按次数降序的前 5 条，且所有 ID 存在且次数完全相等——每当次数变更或 Top 5 条目迁出时必须重算 Top 5（否则 `doc-budget-guard` 直接报错）。

### 核对最新代码（防本对话代码已过期）

- 以第一步刚落库的 commit + `git log --oneline -- <相关文件>` + 当前磁盘最新源码为准核对本对话所改功能是否被其他对话更新或回退：
  - 已被后续对话更新 → 文档描述**最新代码的功能**，记录演进并以现状为准；
  - 已被后续对话回退/删除 → **不为其写文档**，并清理文档中已失效的描述；
  - 本对话改动所涉范围内的文档表述与最新代码不符 → 一并改对；范围外文档漂移不顺手修。

---

## 第三步：维护功能列表文档（落盘在工作区，不提交）

> **⚠️ 攒批工作区叠加安全规则（本 skill 专有，强制）**：
> 由于之前多轮对话的文档改动仍未提交、直接留在工作区磁盘上，**每次编辑 `docs/features/changelog/YYYY-Www.md`、`docs/features/00-changelog.md`、`docs/features/04-features/README.md`、`docs/bug-patterns/index.md`、`docs/agents/*.md` 之前，必须先重新读取磁盘当前最新文件**！
> - **严禁覆盖/丢弃磁盘上已有但尚未提交的其他对话条目**；
> - 顶部 `> 最后更新：` 的本周条数、累计条数、`00-changelog.md` 当周行条数/体积、以及新增模块/契约/BP 编号，一律基于**磁盘当前最新内容**递增计算；
> - 若已知另一活跃对话正在同一时刻写同一份文档 → 先串行等待，避免并发覆写。

按以下顺序落地，缺一不可：

1. **当周变更分片 `docs/features/changelog/YYYY-Www.md`**（先跑 `date +%G-W%V` 确认 ISO 周次；**历史周封存只读严禁回改**）：
   - 若当周文件尚不存在 → 新建并写入骨架，同时在 `docs/features/00-changelog.md` 目录表顶部新增该周一行链接：
     ```markdown
     # 更新记录 · YYYY-Www（YYYY-MM-DD ~ YYYY-MM-DD）

     > 最后更新：YYYY-MM-DD（本周 1 条 · <短标题>）· 返回 [按周索引](../00-changelog.md) / [功能总指引](../index.md)
     ```
   - 在顶部 `> 最后更新：` 行之后、磁盘现有最新条目之上追加一条：
     `> 🆕 **<YYYY-MM-DD> 追加（<短标题>）**：<正文>`
     正文保持精炼（建议 ≤2–3 KB，避免单周触碰 512 KB 上限）：背景 → 判据结论 → 关键落地与行为口诀（可附第一步代码 commit 短 hash）→ 验证结果；链接相对路径用 `../04-features/04-XX-*.md`。
   - 更新顶部唯一一行 `> 最后更新：`（日期与磁盘最新条目数）；**严禁在每条 `> 🆕` 下方再附重复 `> 最后更新：` 段落**（门禁 D3 硬检 `≤1` 行），也**严禁向 `docs/features/index.md` 或 `docs/features/00-changelog.md` 写入 `> 🆕` 正文**。
2. **`docs/features/00-changelog.md`（周索引表，双向链接闭环）**：
   - 基于磁盘最新内容更新顶部 `> 最后更新：` 日期/累计条数，以及表格当周行的「条目数 / 体积」（开新周时顶部插入 `| \`YYYY-Www\` | YYYY-MM-DD ~ YYYY-MM-DD | 1 | XX KB | [YYYY-Www.md](changelog/YYYY-Www.md) |`）；严禁漏登记或留死链，严禁写正文。
3. **`docs/features/04-features/04-XX-*.md` 模块文档（单文件 ≤200 KB）**：
   - 若归属已有模块且仍在 200 KB 预算内 → 补小节或更新相关小节（含实现、关键文件、测试）；
   - **⚠️ 存量棘轮大模块零增长红线**：若原模块已在 `scripts/doc-budget-baseline.json` 存量棘轮中（如 `04-12-engine-layer.md`、`04-16-usage-stats.md`、`04-20-model-racing.md`、`04-40-builtin-browser-panel.md`、`04-53-mobile-pwa-remote-control.md`，增量余量 **0 字节**）或写完将超 200 KB → **严禁向旧文件追加哪怕 1 行内容或链接**！必须新建独立子模块 `docs/features/04-features/04-XXX-<slug>.md`（编号接磁盘最新 `04-features/README.md` 最大号 +1），在 `04-features/README.md` 登记一行，并在当周 `changelog/YYYY-Www.md` 条目中直接链接该新子模块。
   - 其余 `docs/**/*.md`（含 `04-features/README.md`、`01-overview.md` 等）单文件上限均为 **256 KB**；`docs/features/index.md` 平时不改。
4. **文档与现状不符同步（仅限本对话改动所涉范围）**：按最新代码同步受本对话影响的既有表述，范围外不动。
5. **落笔后必跑门禁校验**：
   ```bash
   node scripts/doc-budget-guard.mjs
   # 若本次沉淀了新契约，一并跑齐：
   # node scripts/agents-md.mjs sync && node scripts/agents-md.mjs check && node scripts/contract-verify.mjs
   ```
   严禁为过门禁编辑 `scripts/doc-budget-baseline.json`。

### 写作规范

- 中文正文；`> 🆕 **…**：` 条目与当周 `changelog/YYYY-Www.md` 既有体例一致（含 `../04-features/04-XX-*.md` 相对链接、`**加粗**` 关键项）。
- 只写事实与设计决策，不写推测；改动文件用反引号路径引用；验证写实测命令与结果。
- 现行 **8 引擎**（`claude` / `codex` / `kimi` / `opencode` / `omp` / `pi` / `dsh` / `antigravity`）一律按最新代码写功能文档；Antigravity（agy）属现行 T1 引擎，不得按「已退役」跳过。只有已下线删除的引擎（如 `qoder`）才只维护下线/兼容说明。
- **严禁敏感信息与真实 IP（强制）**：100% 占位符脱敏。

---

## 第四步：停在工作区（严禁 commit 文档）& 批量提交指引

- **到此结束，严禁再执行任何 git 写操作**：第三步写完文档并跑绿 `doc-budget-guard.mjs`（以及新契约相关校验）后，**严禁对文档执行 `git add` / `git commit` / `git push`**！所有文档改动刻意留在工作区，等待用户攒一批对话后一次性统一提交。
- **最终回复必须向用户汇报三项信息**：
  1. 第一步落库的纯净代码 commit（短 hash + 标题 + 含哪些代码文件）；
  2. 第三步本对话新增/更新、留在工作区的文档路径清单（含是否同步更新了 `scripts/contract-verify.json`）及门禁验证结果；
  3. 当前工作区累计待批量提交的文档概况（执行只读 `git status --short -- docs/ scripts/contract-verify.json` 汇总条数，若攒得较多提醒用户择机批量提交）。

### 用户一次性批量提交全仓文档参考命令

建议**每天结束 / 完成一批对话 / 执行 `git pull` 或切换分支前**跑一次批量文档提交，避免未提交文档在工作区悬空过久遇到意外覆盖无 git 快照可回退：

```bash
# 1. 批量提交前全量文档与安全门禁复核
node scripts/doc-budget-guard.mjs
node scripts/agents-md.mjs check
node scripts/contract-verify.mjs
node scripts/repo-pii-guard.mjs

# 2. 查看全仓待提交文档清单（确认无误混入非文档代码）
git status --short -- docs/ scripts/contract-verify.json

# 3. 精确暂存全仓 docs/（仅当沉淀过新契约并改过绑定表时，同时暂存 scripts/contract-verify.json）
git add docs/
# git add scripts/contract-verify.json

# 4. 确认暂存区只有文档（及必要的 contract-verify.json），0 个业务代码文件
git diff --cached --name-only

# 5. 一次性提交全仓文档（不 push，确认后自行推送）
git commit -m "docs: 批量同步近期功能文档与避坑台账"
```

---

## 收尾自检清单

- [ ] **第一步纯净代码提交**：仅精确 `git add <本对话代码文件>` 并 commit；`git diff --cached --name-only` 确认 **0 个 `docs/**` 混入**、**0 个其他会话文件混入**；未使用 `git stash` / `git checkout .` / `git reset --hard` / `git add .`；未 push、未 amend（或确认代码已于此前提交并记录 hash）
- [ ] **【核心禁令】** 全程未修改任何代码文件（含源码、测试、脚本、配置、代码注释）；第一步零写入，第二～三步仅编辑 `docs/**`（及新契约在 `scripts/contract-verify.json` 的绑定条目），根 `AGENTS.md` 与 `scripts/doc-budget-baseline.json` 未改动
- [ ] **工作区未提交文档零覆盖**：编辑前已读取磁盘最新内容，未覆盖先前对话留在工作区的未提交条目；周条数/累计条数/模块编号/契约编号/BP ID 均基于磁盘最新状态递增
- [ ] **功能文档与预算门禁（D1–D5）**：本对话新增/优化功能及设计遗漏已写入当周 `docs/features/changelog/YYYY-Www.md`（ISO 周，未回改历史周，顶部唯一 `> 最后更新：`）、`00-changelog.md`（双向闭环）及对应 `04-XX` 模块文档（超限/存量棘轮模块已拆新 `04-XXX-<slug>.md` 并登记 `04-features/README.md`，未往 `index.md` 双写流水）
- [ ] **纯代码 bug 与避坑库（D4）**：纯 bug 未硬塞功能文档与周流水；代表性模式已更新 `docs/bug-patterns/index.md`（活跃行 ≤30、≤24 KB、无内嵌归档、跨 `archive*.md` ID 全局唯一、Top 5 与活跃表次数严格同步、`BP-*.md` ≤32 KB）
- [ ] **规范沉淀与契约绑定**：若沉淀了新契约至 `docs/agents/<域>.md`，已跑通 `agents-md.mjs sync` + `agents-md.mjs check` + `contract-verify.mjs`，并与 `scripts/contract-verify.json` 一同留待批量文档提交
- [ ] **范围与最新代码**：只写了本对话范围的内容与改动，且已对照最新代码（演化按现状写、回退/删除不写并清旧描述）
- [ ] **门禁已跑绿**：已运行 `node scripts/doc-budget-guard.mjs` 确认 D1–D5 全绿
- [ ] **第四步故意不 commit 文档**：第三步产出的所有文档改动均留在工作区未提交、未暂存（`git diff --cached` 为空）
- [ ] **【安全红线】** 第一步 commit 信息与第三步新写文档均**绝对没有任何 key、password、token、真实 IP 地址、密钥、密码等敏感信息**（已全量占位符脱敏）
