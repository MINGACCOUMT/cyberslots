---
name: release
command: release
description: CyberSlots GitHub Release 发布与双语更新说明标准流程。当用户要求准备发版、打 tag、起草或更新 Release Notes、走草稿/正式发布流水线时使用；确保主屏中文面向用户、英文说明折叠、原始中文 commit 自动折叠并保持新老客户端弹窗解析联动（契约 841）。
---

# CyberSlots Release（发版与双语 Release Notes 规范）

本仓库日常 `git commit` 使用中文并带内部契约编号，而 GitHub Release 页与桌面端更新弹窗面向中英文终端用户。发版时必须通过 `.github/release-notes/<tag>.md` 建立出版边界，避免中英混排或内部术语泄露。

## 1. Release Notes 硬红线（由 `release-notes.mjs --check` 静态守卫）

1. **文件命名**：放在 `.github/release-notes/<tag>.md`（必须带 `v` 前缀，如 `v1.2.2.md`）。
2. **主屏中文（面向中文社区用户）**：
   - `<details>` 之外直接写中文用户向更新说明（校验要求含中文内容）；
   - 使用 `## ✨ 本版本新增` 与 `## 🐛 问题修复`，每条采用 `- <emoji> **功能标题** — 面向用户的简洁说明。`；
   - 禁写 `契约 N`、`台账`、内部类名/文件名/PR 内部流程黑话。
3. **随附英文折叠说明**：
   - 在中文段落下方紧跟 `<details>` 折叠块（供海外用户展开，也供桌面客户端英文界面自动摘取）：
     ```markdown
     <details>
     <summary>🇬🇧 English Release Notes</summary>

     ### ✨ New in this release

     - ⚙️ **Bold lead-in** — user-facing summary.

     ### 🐛 Bug fixes

     - 🧹 **Fix title** — user-facing summary.

     </details>
     ```
   - 英文折叠块标题与正文**严禁出现中文或全角标点**，同样**严禁出现 `契约 N`** 或内部研发术语。
4. **禁止手写自动生成区**：
   - 禁止在 `.github/release-notes/<tag>.md` 中手写 `## 📋 更新内容`、`## 📋 What's Changed`、`📋 Commit Log`、`完整变更记录`、`维护与内部变更`、`### Download based on your OS:`、`### 按系统下载`、下载徽章或 ChangeLog 链接——这些全部由 [`scripts/release-notes.mjs`](../../../scripts/release-notes.mjs) 自动拼装并折叠。
5. **跨端兼容锚点不可单边改名**（契约 841）：
   - `🇬🇧 English Release Notes`（或 `<!-- release-notes:en -->`）与历史 `🇨🇳 中文更新说明`（或 `<!-- release-notes:zh -->`）是桌面端 [`cleanReleaseNotes`](../../../src/shared/appUpdate.ts) 的语言切换锚点；
   - 生成层保留 `Commit Log`（写作 `📋 Commit Log · 完整变更记录 (N 条)`）、`Maintenance`（无摘要回退时）与 `### Download based on your OS:` 英文关键词，确保**已发布的老版本客户端**在 64KB 截断防泄露与下载表剥离上继续兼容。
6. **历史版本不回改**：
   - `v1.1.3.md`、`v1.2.0.md`、`v1.2.1.md` 属存量历史发布，继续按旧版「英文主面 + 中文折叠」校验，保持原样只读；后续新版本一律走「中文主面 + 英文折叠」。

## 2. 标准发版流程

### Step 1：收集变更原料（只读）

```bash
git log --no-merges --oneline <prevTag>..HEAD
```

- 结合当前周变更分片 `docs/features/changelog/YYYY-Www.md` 提炼用户可见的变更与修复；
- 忽略纯内部维护提交（`chore` / `docs` / `test` / `ci` 等会由脚本自动归入折叠日志内的「维护与内部变更」）。

### Step 2：起草 `.github/release-notes/<tag>.md` 并校验

按第 1 节模板写入 `.github/release-notes/<tag>.md` 后，立即运行校验与本地预览：

```bash
node scripts/release-notes.mjs --check
node scripts/release-notes.mjs --selftest
node scripts/release-notes.mjs --repo seeyaSisyphus/cyberslots --tag <tag> --prev <prevTag>
```

确认预览输出结构顺序为：
1. `## ✨ 本版本新增` / `## 🐛 问题修复`（中文主面，可直接复用到 LINUX DO / 社群发帖）
2. `<details><summary>🇬🇧 English Release Notes</summary>...</details>`（纯英文折叠）
3. `<details><summary>📋 Commit Log · 完整变更记录 (N 条)</summary>...</details>`（中文模块分类）
4. 下载总数徽章 → `### Download based on your OS:` 表格（老客户端剥离锚点）→ `**完整变更对比**: [ChangeLog](...)` 链接

### Step 3：版本号、提交与流水线触发

- **并发工作树红线**：提交前核对 `git status` 与 `npm run scope:check`，只精确 `git add` 本次发版文件（如 `package.json`、`package-lock.json`、`.github/release-notes/<tag>.md`），严禁 `git add .` 或混入他人未提交改动；推送前确认 `git log origin/main..HEAD` 无非预期待推提交。
- **单测入口约定**（契约 417）：改了脚本或应用代码时，平时只跑定向单测（如 `npx vitest run src/shared/appUpdate.test.ts`）；只有发版前确实需要跑全量时才显式走 `npm run test:full`（CI `.github/workflows/release.yml` 的 `verify` job 也会执行 `npm run typecheck` + 全量校验）。
- **推荐草稿先审后转正**：
  - 通过 GitHub Actions `workflow_dispatch`（`.github/workflows/release.yml`）传 `publish=true, draft=true` 先产出草稿 Release 与三平台安装包；
  - 检查草稿页与正文渲染无误后，再在 GitHub 页面或 `gh release edit <tag> --draft=false` 转正；或直接在目标提交打 `vX.Y.Z` tag 推送触发正式发布。
- **已公开 Release 补刷正文**：先更新 `.github/release-notes/<tag>.md` 并合入主干，再以线上实际资产列表运行 `node scripts/release-notes.mjs --repo seeyaSisyphus/cyberslots --tag <tag> --assets <csv> --out notes.md` 生成完整正文后更新对应 Release（`gh release edit <tag> --notes-file notes.md` 或通过 GitHub 编辑页）。

## 3. 安全红线

- `.github/release-notes/*.md` 与 Release 正文中**绝对禁止**出现任何真实 IP、密钥、Token、密码、账号邮箱或本机绝对路径。
