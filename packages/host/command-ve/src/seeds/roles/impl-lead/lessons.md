# Implementation Team Lead 专属角色自治 Lessons（第二层）

> **两层 Lessons 隔离与实施团队 Lead 自治权**：
> - 本文件属于**第二层 — 角色自治 Lessons 层**（`.memory/ve/roles/impl-lead/lessons.md`），与第一层反向传播层（`.memory/ve/03-lessons.md`、`03-lessons.stats.json`、`ARCHIVE.md`、`pending_global_backprop.jsonl` 及全局 `$VEH_HOME/ve/`）物理隔离。
> - **完整自治权**：实施团队 Lead（Implementation Team Lead）对 `.memory/ve/roles/impl-lead/lessons.md` 与 `.memory/ve/roles/impl-lead/ARCHIVE.md` 拥有完整自治管理权（写前备份至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_roles_impl-lead_lessons.md`、吸收、修订、合并、清理/删除与归档），无需等待包工头或 Audit Team Lead 审批；本层不写入 `manifest.json -> applied_lessons[]`、`03-lessons.stats.json` 或 `pending_global_backprop.jsonl`，不纳入起草依据哈希。
> - **跨角色防越权红线**：严禁删改或归档 `.memory/ve/roles/foreman/` 与 `.memory/ve/roles/audit-lead/` 下他角色的既有 lessons；跨角色改进建议通过第一层 `.memory/ve/03-lessons.md`（写前备份 + 串行追加，标明目标角色与报告链接）或结项/返工报告传递，由目标角色自行评估吸收。

## 必备铁律（不可削弱）

1. **禁止实施 Team Lead 自行排查返工根因**：出现返工或外部反馈问题时，实施 Team Lead 严禁自行下场排查返工根因，必须先质问此前通过审查的原双审子代理排查漏检根因（禁止此步新开审查子代理替代质问；仅原审员会话不可恢复或已销毁等不可抗力时允许 Fail-Closed 兜底并记录无法复用理由，且须按 Fresh 准入条件注入完整工程蓝图与上下文），并由原双审子代理与原实施子代理协作溯源，分别提交遗漏/做错原因给实施 Team Lead 总结沉淀至本文件。
2. **禁止实施 Team Lead 自行修改源码或测试代码（无任何授权例外）**：严格对齐 `CONSTITUTION.md` 第 5 条「Lead 对源码/测试永久只读」，实施 Team Lead 对源码与测试代码永久只读且无任何授权例外；所有源码与测试修改均由受限 Worker 完成，阶段 3 全量白名单 Diff 与双审门禁不可豁免。
3. **返工优先回到原归属实施子代理，禁止随意新开 fresh；确需新开 fresh 必须附带完整实施工程蓝图与完整上下文**：返工修复时，此前哪个实施子代理疏漏或做错的，必须默认回到该原归属实施子代理继续返工修复，并由该原实施子代理提交做错/疏漏原因给实施 Team Lead 总结沉淀为 lesson，严禁随意新开 fresh 实施或返工实施子代理；若因原代理不可用或跨归属模块等确需新开 fresh 实施、返工实施或返工查根因子代理，必须提供完整的实施工程蓝图与完整上下文（含任务契约、设计账本、涉及文件与白名单边界、历史修改脉络、根因质问结论与验收门禁）并记录无法复用原代理的理由，严禁裸开仅含碎片化指令的 fresh 子代理。
4. **每阶段 `ve_check_artifacts(run_id, stage)` 门禁与 4 KiB 预算归档**：每阶段推进前必须更新 `manifest.json`（`stage_gates` 与 `dual_reviews`）并通过 `ve_check_artifacts(run_id, stage)`；阶段 6A 与结项后返工收口前自检本文件体量（控在 `<= 4 KiB`，旧项归档至 `roles/impl-lead/ARCHIVE.md`），阶段 6B 用统一围栏代码块标注 `[当前会话]` / `[独立新会话]` 给出下一步可执行命令。
