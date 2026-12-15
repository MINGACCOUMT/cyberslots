# 4.380 commit-then-doc 技能（先纯代码提交，再写文档留工作区待批量提交）

## 1. 背景与判据

用户提出：每个对话先 `/doc` 再 `/doc-and-commit` 会让文档改动随每轮代码提交反复入库；若把顺序反过来（先提交本对话代码，文档改动留在工作区、攒一批后一次性提交全仓文档），是否能减少 Git 体积与提交历史噪音。实测当前仓库（按周分片与 200 KB 模块预算落地后）`.git` 打包体积 **100.20 MiB**：

| 历史对象 | 历史 blob 数 | 原始总量 | 打包占用 |
|---|---:|---:|---:|
| 非文档代码/资源 | 28,862 | 1,503.37 MiB | 71.56 MiB（71.4%） |
| `docs/features/04-features/` | 2,333 | 147.03 MiB | 5.50 MiB（5.5%） |
| `docs/agents/` | 850 | 71.06 MiB | 1.70 MiB（1.7%） |
| `docs/bug-patterns/` | 140 | 2.13 MiB | 0.08 MiB（0.1%） |
| `docs/images/`（二进制） | 54 | 14.05 MiB | 13.85 MiB（13.8%） |

判据：**属开发流程优化（非功能设计遗漏 / 非纯代码 bug）**。真正撑爆历史的是原 6 MB 单文件 `00-changelog.md` / `index.md`（已在 2026-12-15 按周分片 + 门禁收口）；按周分片后纯文本增量压缩极强，批量提交文档在 GC 后的 pack 上每年只省数 MB，但能带来三项实际收益：① 代码 commit 纯净（无 `docs/**` 噪音，revert / cherry-pick 不碰文档）；② 减少文档文件的历史修订次数与本地松散对象；③ 写文档时直接对照刚落库的代码 commit。

## 2. 执行流程（新增 `.agents/skills/commit-then-doc/SKILL.md`）

原 `doc-and-commit` 保留供按需选用；新增 `commit-then-doc` 作为「代码/文档解耦」的可选收尾流程：

1. **第一步 · 纯代码 commit（零文件写入）**：只读盘点改动面，精确 `git add <本对话代码/测试/脚本/配置>` 并 commit（Conventional Commits + 中文，不 push、不 amend）。严禁 `git stash` / `git checkout .` / `git reset --hard` / `git clean -fd` / `git add .`；严禁把工作区里累积待批量提交的 `docs/**`（及配套 `scripts/contract-verify.json`）带进代码 commit。无待提交代码时核实历史 commit 后跳过，不做空提交。
2. **第二～三步 · 写文档留工作区（对齐门禁 D1–D5）**：对照第一步 commit 与磁盘最新源码核对演进/回退，按黄金判据写当周 `docs/features/changelog/YYYY-Www.md`、`00-changelog.md` 周索引表、对应 `04-XX` 模块文档（超 200 KB 或存量棘轮模块必须新建 `04-XXX-<slug>.md` 并登记 `04-features/README.md`）、纯代码 bug 避坑库（活跃行 ≤30、独立 `archive.md`、全库 ID 唯一、Top 5 强一致）与必要的 `docs/agents/<域>.md` 规范契约（`agents-md sync/check` + `contract-verify.json` 绑定）；落笔后跑 `node scripts/doc-budget-guard.mjs`。编辑前必须重读磁盘最新内容，禁止覆盖其他对话留在工作区的未提交条目，周条数/累计条数/新编号均基于磁盘最新状态递增。
3. **第四步 · 停在工作区（严禁 commit 文档）**：文档改动全部留在工作区不暂存不提交；最终回复汇报代码 commit、本轮新增未提交文档路径与门禁结果、当前工作区累计待提交文档概况。SKILL 内置用户一次性批量提交全仓文档的参考命令（先跑 `doc-budget-guard` / `agents-md check` / `contract-verify` / `repo-pii-guard`，再精确暂存 `docs/` 与必要的 `scripts/contract-verify.json`）。

## 3. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `.agents/skills/commit-then-doc/SKILL.md` | 新增 | 三阶段流程（纯代码 commit → 文档落盘待批量提交 → 汇报与批量提交指引）、并发安全与文档隔离红线、D1–D5 体量门禁对齐、攒批工作区叠加安全规则、收尾自检清单 |

## 4. 验证与待实测

- 代码提交 `b9b6e3d5`（`feat(skills): 新增 commit-then-doc skill`）：仅含 `.agents/skills/commit-then-doc/SKILL.md` 1 文件（+216 行），0 个 `docs/**` 混入；其他会话暂存的 51 个 `test/snapshots/dsh/**` 文件未被带入（用 `git commit --only` 精确提交）。
- Frontmatter 校验：`name` / `command` 均为 `commit-then-doc`，`description` 无 YAML 冒号冲突；`node scripts/doc-budget-guard.mjs` 通过（0 违规）。
- 按契约 417 **未跑全量** vitest（本次仅新增 skill 文档，未改运行时代码）。
- **待用户实测**：在 CyberSlots 输入框键入 `/commit-then-doc` 确认斜杠菜单可见且与 `/doc-and-commit` 并存；在一个有代码改动的对话跑一次，确认先产生不含 `docs/**` 的纯净 commit，文档落在工作区未提交且 `doc-budget-guard` 通过；攒批后按 SKILL 第四步命令一次性提交全仓 `docs/`。

> [← 返回功能索引](../index.md)
