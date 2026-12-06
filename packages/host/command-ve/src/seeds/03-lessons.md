# 03 — 流程进化教训（Lessons — 双作用域治理）

> **双作用域显式隔离（保护 `CONSTITUTION.md` 第 2 条）**：
> - **本仓 `.memory/ve/03-lessons.md`（包工头自治协作反馈桥梁）**：定位为 Audit Team Lead / 实施 Team Lead 与包工头之间的协作反馈桥梁；**彻底取消 `≤ 15 条` 与 `单条 ≤ 400B` 硬限制，绝不套用“宁缺毋滥”压制产出**；要求每条 lesson 完整详细，必须包含背景上下文、问题由来、具体改进动作及审查/实施文档链接（如 `reviews/<review_id>.md`、`versions/vNNN.md`、`.memory/report/<run_id>/...`）；由**包工头完全自治处置**（吸收、修订、合并、清理/删除已过时项、或归档至本仓 `.memory/ve/ARCHIVE.md`），无需挂起等待用户确认；写前备份旧版至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md` 并串行编辑，保持 `03-lessons.stats.json` 合法 Schema v2。单次任务 Prompt 中 `effective_lessons` 的 `≤ 5 条` 上限仅限制单次上下文注入条数，不限制本仓 `03-lessons.md` 存储容量与单条详述长度。
> - **全局 `$VEH_HOME/ve/03-lessons.md`（`~/.veh/ve/03-lessons.md`，`Host Broker` 独占）**：规则正文与运行时统计 `03-lessons.stats.json` 严格解耦；严格归属 **`Host Broker`** 独占（仅由用户在 `/ve review` / `/ve decide` 决策后更新、淘汰与归档），包工头与任何 Team Lead 均严禁直接修改。

- `global:L-001` | ring: `01` | when: `draft-freeze` | action: 定稿前强制核验零占位符、未决阻断与 `basis_override_ack` 哈希一致性。
- `global:L-002` | ring: `02` | when: `path-safety` | action: 全链路执行词法规范化与逐级 `lstat` 非跟随校验，阻断中间目录与目标 symlink 逃逸。
