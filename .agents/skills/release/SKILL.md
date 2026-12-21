---
name: release
command: release
description: CyberSlots GitHub Release 发布与双语更新说明标准流程。当用户要求准备发版、打 tag、起草或更新 Release Notes、走草稿/正式发布流水线时使用；确保主屏纯英文、中文说明折叠、原始中文 commit 自动折叠并保持客户端弹窗解析联动（契约 841）。
---

# CyberSlots Release（发版与双语 Release Notes 规范）

本仓库日常 `git commit` 使用中文并带内部契约编号，而 GitHub Release 页与桌面端更新弹窗面向中英文终端用户。发版时必须通过 `.github/release-notes/<tag>.md` 建立出版边界，避免中英混排或内部术语泄露。

## 1. Release Notes 硬红线（由 `release-notes.mjs --check` 静态守卫）

1. **文件命名**：放在 `.github/release-notes/<tag>.md`（必须带 `v` 前缀，如 `v1.1.4.md`）。
2. **主屏纯英文（用户语言）**：
   - `<details>` 之外的内容**严禁出现中文或全角标点**；
   - 使用 `## ✨ New in this release` 与 `## 🐛 Bug fixes`，每条采用 `- <emoji> **Bold lead-in** — user-facing summary`；
   - 禁写 `契约 N`、`台账`、内部类名/文件名/PR 内部流程黑话。
3. **随附中文折叠说明**：
   - 在英文段落下方紧跟 `<details>` 折叠块（供中文用户展开，也供桌面客户端中文界面自动摘取）：
     ```markdown
     <details>
     <summary>🇨🇳 中文更新说明</summary>

     ### ✨ 本版本新增

     - ⚙️ **功能标题** — 面向用户的简洁说明。

     ### 🐛 问题修复

     - 🧹 **修复标题** — 面向用户的简洁说明。

     </details>
     ```
   - 中文块同样**严禁出现 `契约 N`** 或内部研发术语。
4. **外部 PR 贡献者致谢（有外部贡献时必填）**：
   - 在英文主屏加 `## 🙌 Contributors`（并在中文折叠块对应补 `### 🙌 鸣谢贡献者`），或直接在对应条目末尾标注 `thanks to @username (#PR)`；
   - `CHANGELOG.md` 同步在对应条目注明 `by [@username](https://github.com/username) in [#PR](...)`（或版本末尾补 `### Contributors`）；
   - 若精选摘要未手写 `Contributors` 标题，`scripts/release-notes.mjs` 会自动从非维护者提交与 `Co-authored-by` 尾注汇总 `## 🙌 Contributors`（排除仓库 owner 与 bot，仅从 `users.noreply.github.com` 提取 GitHub 登录名，绝不回显邮箱）；
   - 一律只写 GitHub `@username` 与 `#PR` / 短 SHA，严禁泄露邮箱。
5. **禁止手写自动生成区**：
   - 禁止在 `.github/release-notes/<tag>.md` 中手写 `## 📋 What's Changed`、`📋 Commit Log`、`### Download based on your OS:`、下载徽章或 ChangeLog 链接——这些全部由 [`scripts/release-notes.mjs`](../../../scripts/release-notes.mjs) 自动拼装并折叠。
6. **跨端解析锚点不可单边改名**（契约 841）：
   - `🇨🇳 中文更新说明`（或 `<!-- release-notes:zh -->`）、`Commit Log`、`Maintenance` 与 `### Download based on your OS:` 是桌面端 [`cleanReleaseNotes`](../../../src/shared/appUpdate.ts) 的识别锚点，改名须同步修改客户端代码与单测。

## 2. 标准发版流程

### Step 1：收集变更原料（只读）

```bash
git log --no-merges --oneline <prevTag>..HEAD
```

- 结合当前周变更分片 `docs/features/changelog/YYYY-Www.md` 提炼用户可见的变更与修复；
- 忽略纯内部维护提交（`chore` / `docs` / `test` / `ci` 等会由脚本自动归入 `Commit Log` 内的 `Maintenance`）。

### Step 2：起草 `.github/release-notes/<tag>.md` 并校验

按第 1 节模板写入 `.github/release-notes/<tag>.md` 后，立即运行校验与本地预览：

```bash
node scripts/release-notes.mjs --check
node scripts/release-notes.mjs --selftest
node scripts/release-notes.mjs --repo seeyaSisyphus/cyberslots --tag <tag> --prev <prevTag>
```

确认预览输出结构顺序为：
1. `## ✨ New in this release` / `## 🐛 Bug fixes`（纯英文；有外部 PR 时可附 `## 🙌 Contributors`）
2. `<details><summary>🇨🇳 中文更新说明</summary>...</details>`
3. `<details><summary>📋 Commit Log (N commits)</summary>...</details>`
4. 若精选摘要未手写 `Contributors` 且存在外部提交，脚本自动补 `## 🙌 Contributors`
5. 下载总数徽章 → `### Download based on your OS:` 表格 → `ChangeLog` 对比链接

### Step 3：版本号、提交与流水线触发

- **并发工作树红线**：提交前核对 `git status` 与 `npm run scope:check`，只精确 `git add` 本次发版文件（如 `package.json`、`package-lock.json`、`.github/release-notes/<tag>.md`），严禁 `git add .` 或混入他人未提交改动；推送前确认 `git log origin/main..HEAD` 无非预期待推提交。
- **CI 绿灯硬前置（`release.yml` 服务端强制）**：打 tag 或手动触发 `publish=true` 前，目标提交 SHA 必须已有成功的 `ci.yml`（仅认 `push` / `workflow_dispatch`，不认 `pull_request` 合并树）运行记录；`release.yml` 的 `verify` 会在 `publish=true` 时核验该 SHA 的 `ci.yml` 绿灯状态（`skip_checks=true` 仅跳过重复的 Ubuntu 检查，不可绕过此硬闸）。若目标提交命中 `ci.yml` 的 `paths-ignore`（纯 `README*` / `assets/**` / `docs/images/**`），请对该提交所在 ref 手动触发一次 `ci.yml` `workflow_dispatch` 跑绿后再发版（推送 `ci/**` 同样会被 `paths-ignore` 过滤）。
- **唯一 `targetSha` 绑定**：手动 `workflow_dispatch` 指定已存在的 tag 时，`release.yml` 的 `meta` 会解析该 tag 的提交 SHA 作为 `targetSha`，所有校验、构建与发布说明统一消费该 SHA，不会混传当前分支的新代码产物。
- **单测入口约定**（契约 417）：改了脚本或应用代码时，平时只跑定向单测（如 `npx vitest run src/shared/appUpdate.test.ts`）；只有发版前确实需要跑全量时才显式走 `npm run test:full`（CI `.github/workflows/release.yml` 的 `verify` job 也会在 `ubuntu-latest` 执行第二 OS 全量校验）。
- **推荐草稿先审后转正**：
  - 通过 GitHub Actions `workflow_dispatch`（`.github/workflows/release.yml`）传 `publish=true, draft=true` 先产出草稿 Release 与三平台安装包；
  - 检查草稿页与正文渲染无误后，再在 GitHub 页面或 `gh release edit <tag> --draft=false` 转正；或直接在目标提交打 `vX.Y.Z` tag 推送触发正式发布。
- **已公开 Release 补刷正文**：先更新 `.github/release-notes/<tag>.md` 并合入主干，再以线上实际资产列表运行 `node scripts/release-notes.mjs --repo seeyaSisyphus/cyberslots --tag <tag> --assets <csv> --out notes.md` 生成完整正文后更新对应 Release（`gh release edit <tag> --notes-file notes.md` 或通过 GitHub 编辑页）。

## 3. 安全红线

- `.github/release-notes/*.md` 与 Release 正文中**绝对禁止**出现任何真实 IP、密钥、Token、密码、账号邮箱或本机绝对路径。
