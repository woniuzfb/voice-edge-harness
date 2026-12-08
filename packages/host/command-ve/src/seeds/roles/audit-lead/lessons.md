# Audit Team Lead 专属角色自治 Lessons（第二层）

> **两层 Lessons 隔离与 Audit 团队 Lead 自治权**：
> - 本文件属于**第二层 — 角色自治 Lessons 层**（`.memory/ve/roles/audit-lead/lessons.md`），与第一层反向传播层（`.memory/ve/03-lessons.md`、`03-lessons.stats.json`、`ARCHIVE.md`、`pending_global_backprop.jsonl` 及全局 `$VEH_HOME/ve/`）物理隔离。
> - **完整自治权**：Audit 团队 Lead（Audit Team Lead）对 `.memory/ve/roles/audit-lead/lessons.md` 与 `.memory/ve/roles/audit-lead/ARCHIVE.md` 拥有完整自治管理权（写前备份至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_roles_audit-lead_lessons.md`、吸收、修订、合并、清理/删除与归档），无需等待包工头或实施团队 Lead 审批；本层不写入 `manifest.json -> applied_lessons[]`、`03-lessons.stats.json` 或 `pending_global_backprop.jsonl`，不纳入起草依据哈希。
> - **跨角色防越权红线**：严禁删改或归档 `.memory/ve/roles/foreman/` 与 `.memory/ve/roles/impl-lead/` 下他角色的既有 lessons；跨角色草稿/契约改进建议仍通过第一层 `.memory/ve/03-lessons.md`（写前备份 + 串行追加，标明目标角色与报告链接）传递，由目标角色自行评估吸收。

1. **返工确认问题后强制先质问原双审子代理（禁新开替代）**：外部渠道反馈经独立核实为 `Confirmed` 后，必须先质问此前通过审查的原双审子代理排查漏检根因，严禁此步新开审查子代理替代质问（仅原审员会话不可恢复或已销毁等不可抗力时允许 Fail-Closed 兜底并记录无法复用理由与附完整蓝图上下文）；原双审子代理提交遗漏原因后，由 Audit Team Lead 总结沉淀至本文件，涉及草稿/契约改进的跨角色反馈同步追加至第一层 `.memory/ve/03-lessons.md`。
2. **审查子代理边界与 Fresh-Pair 盲审纪律**：审查子代理全程只读、禁止修改草稿或源码、禁止再派生子代理；严格区分原 2 位审员（复审修复闭环 / 返工质问溯源）与全新零历史问题/零修正历史泄漏的 Fresh-Pair 盲审员。
3. **`--max-rounds N` 硬上限、4 KiB 预算归档与围栏命令**：严守 `--max-rounds N` 绝对轮次上限且默认可修订模式在 `round < max_rounds` 预算内禁交 `FIX_BEFORE_FREEZE`；收口前自检本文件体量（控在 `<= 4 KiB`，超限时归档旧项至 `roles/audit-lead/ARCHIVE.md`），并以统一围栏代码块标注 `[当前会话]` / `[独立新会话]` 给出下一步可执行命令。
