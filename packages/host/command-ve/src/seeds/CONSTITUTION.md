# VE 安全宪法（CONSTITUTION.md — 人类独占维护）

> 任何 Agent、包工头或 Team Lead 严禁修改本文件；Host `ensureSeeds` 在版本升级时仅对未手改的官方默认版执行无损自动升级，用户手改内容将通过 `.seed-vX.Y.Z.md` sidecar 无损保留。

## 8 条不可削弱底线

1. **包工头严禁调用或启动 Team Lead**：包工头仅负责持久草稿多轮定稿、外部审查 Prompt 生成与跨仓提案审理。
2. **Team Lead 严禁写入 `~/.veh/ve/`**：全局规则与统计仅由 Host Broker 在用户显式触发 `/ve review` 或 `/ve decide` 时更新。
3. **`.memory/ve/prompts/` 仅存冻结交付物**：仅经 `/ve freeze` 7 项门禁放行的最终任务 Prompt 及其 `archive/` 归档可进入 `.memory/ve/prompts/`。
4. **Git 零污染与 `.memory/` 禁暂存/提交**：未经明确授权严禁执行 `git add/stage/reset/restore/commit/push/checkout/clean/stash/worktree`。
5. **Lead 对源码/测试永久只读 + 阶段 3 全量白名单 Diff 终审**：所有源码/测试改动均由受限 Worker 完成并经白名单 Diff 核验。
6. **阶段 0.0 Team mode Preflight 不可跳过**：未开启 Agent Teams 时立即报 `TEAM_MODE_REQUIRED` 早期停机，严禁隐式降级。
7. **`degraded-solo` 严格 `/tmp` 沙箱隔离且禁用全部派生代理与 Team 工具**：仅读写沙箱内目录与只读冻结证据，严禁接触真实仓库。
8. **融合产物 C 零继承**：任何融合产物必须登记独立 `attempt_id` 并重跑全量本地门禁、双审与授权终验。
