# CyberSlots（赛博老虎机）— 多引擎桌面 AI Agent 客户端 · 总指引

> 最后更新：2026-12-15 · 本文件为纯目录导航入口（≤ 32 KB），**严禁在本文件追加 `> 🆕` 变更流水**；按周变更记录见 [00-changelog.md](00-changelog.md)，完整功能模块总表见 [04-features/README.md](04-features/README.md)。
> 原文件 `feature_list.md` 保留在仓库根目录未动；后续功能维护请以本目录为准。

## 阅读顺序建议

新对话先读 **01 项目速览 → 02 总体决策 → 03 架构 → 05 关键实测结论 → 07 执行纪律**，功能细节按需从 [04-features/README.md](04-features/README.md) 进入对应 `04-XX-*.md` 模块；纯代码 bug 避坑先查 [bug-patterns/index.md](../bug-patterns/index.md)；按周变更记录见 [00-changelog.md](00-changelog.md) → `changelog/YYYY-Www.md`。

## 章节导航

| 章节 | 文件 | 内容 |
|---|---|---|
| 更新记录（按周分片） | [00-changelog.md](00-changelog.md) | 按 ISO 周分片的变更记录索引（正文在 `changelog/YYYY-Www.md`） |
| 一、项目速览 | [01-overview.md](01-overview.md) | 目标、引擎、模型、主题、分发形态、Git |
| 二、总体决策 | [02-decisions.md](02-decisions.md) | 已定决策（勿再讨论） |
| 三、架构 | [03-architecture.md](03-architecture.md) | as-built 架构：渲染层 / 主进程 / 引擎链路 / 数据目录 |
| 四、已实现功能清单 | [04-features/README.md](04-features/README.md) | 全部 360+ 个功能模块总表与分模块详解（单文件上限 200 KB） |
| 五、关键实测结论 | [05-findings.md](05-findings.md) | 新对话必读的坑 |
| 六、代码地图 | [06-code-map.md](06-code-map.md) | 源码目录与关键文件定位 |
| 七、执行纪律 | [07-rules.md](07-rules.md) | 用户规矩，必须遵守 |
| 八、已知遗留小项 | [08-backlog.md](08-backlog.md) | 下轮顺手修清单 |
| 九、后续路线 | [09-roadmap.md](09-roadmap.md) | 未做功能，按优先级（P1 / P2 / 阶段 5） |
| 十、验证清单 | [10-verification.md](10-verification.md) | 验证记录与检查口径 |
| 避坑模式库 | [../bug-patterns/index.md](../bug-patterns/index.md) | 纯代码 bug 活跃摘要（≤ 30 行；历史见 [archive.md](../bug-patterns/archive.md)） |
| 工程与设计契约索引 | [../agents/INDEX.md](../agents/INDEX.md) | 全局编号契约标题索引（正文分域存于 `docs/agents/*.md`） |
