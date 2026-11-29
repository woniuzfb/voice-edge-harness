# 04 — 对比评审与反向传播规范（Compare & Backprop）

1. 阶段 4 严禁读取未来证据（`03_team_final_pass.md`、`05_fusion_c_pass.md`、`06_finalize.md`）且严禁修改权重文件。
2. 阶段 6A 规则正文与 `03-lessons.stats.json` 解耦，且任何待确认项绝不阻塞阶段 6B 必写中性 `06_finalize.md`。
3. 全局 `03-lessons.stats.json` 仅由 Host Broker 在 `/ve review` 或 `/ve decide` 时按 `run_id` 幂等汇总各登记仓已 finalized 的 `manifest.json -> applied_lessons[]`（`global:*`），严格维护 `hits`、`last_used`、`ineffective_streak`、`retirement_candidate`。
   - **必填 `manifest.json` Schema 契约**：`finalized` 状态的 `manifest.json` 必须包含数组字段 `"applied_lessons": []`（即使无生效教训也不得省略），每项必须包含 4 个必填字段：`namespaced_id`（非空字符串）、`ring`（非空字符串）、`origin_sha256`（非空字符串）、`outcome`（仅限 `"NOT_APPLICABLE" | "EFFECTIVE" | "INEFFECTIVE" | "HARMFUL"`）。
4. 跨仓提案通过 `/ve decide` 分配单调递增 `DEC-<prop_id>-r<N>` 并按四阶段 `decision_journal.jsonl` 幂等崩溃恢复落盘。
   - **必填 `ProposalRecord` JSONL Schema 契约（`.memory/ve/pending_global_backprop.jsonl`）**：每行必须是单行合法 JSON 对象，严格包含全部 6 个必填键：`prop_id`、`run_id`、`target_file`、`summary`、`patch`（均为非空字符串）与 `status`（`"unreviewed"`）。**严禁使用 `source_run_id` 等自定义别名替代 `run_id`，严禁省略 `summary`。**
   - 合法单行示例：`{"prop_id":"PROP-20261129-001","run_id":"2026-11-29_2032_demo","target_file":"03-lessons.md","summary":"Enforce runtime schema validation","patch":"- Validate all JSON/JSONL records at runtime","status":"unreviewed"}`
