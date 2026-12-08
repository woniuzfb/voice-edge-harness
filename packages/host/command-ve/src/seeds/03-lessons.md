# 03 — 流程进化教训（Lessons — 两层架构与双作用域治理）

> **两层 Lessons 架构显式隔离（严禁破坏第一层反向传播，保护 `CONSTITUTION.md` 第 2 条）**：
> - **第一层 — 反向传播 Lessons 层（既有双作用域链路 100% 保持原样）**：
>   - **本仓 `.memory/ve/03-lessons.md`（包工头自治协作反馈桥梁）**：定位为 Audit Team Lead / 实施 Team Lead 与包工头之间的跨角色协作反馈桥梁；**彻底取消 `≤ 15 条` 与 `单条 ≤ 400B` 硬限制，绝不套用“宁缺毋滥”压制产出**；要求每条 lesson 完整详细，必须包含背景上下文、问题由来、具体改进动作及审查/实施文档链接（如 `reviews/<review_id>.md`、`versions/vNNN.md`、`.memory/report/<run_id>/...`）；由**包工头完全自治处置**（吸收、修订、合并、清理/删除已过时项、或归档至本仓 `.memory/ve/ARCHIVE.md`），无需挂起等待用户确认；写前备份旧版至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md` 并串行编辑，保持 `03-lessons.stats.json` 合法 Schema v2。单次任务 Prompt 中 `effective_lessons` 的 `≤ 5 条` 上限仅限制单次上下文注入条数，不限制本仓 `03-lessons.md` 存储容量与单条详述长度。
>   - **全局 `$VEH_HOME/ve/03-lessons.md`（`~/.veh/ve/03-lessons.md`，`Host Broker` 独占）**：规则正文与运行时统计 `03-lessons.stats.json` 严格解耦；严格归属 **`Host Broker`** 独占（仅由用户在 `/ve review` / `/ve decide` 决策后更新、淘汰与归档），包工头与任何 Team Lead 均严禁直接修改。
> - **第二层 — 角色自治 Lessons 层（三角色分治、各自完整自治）**：
>   - 统一本仓路径规范（与第一层物理隔离、零侵入）：包工头专属 `.memory/ve/roles/foreman/{lessons.md,ARCHIVE.md}`、实施团队 Lead 专属 `.memory/ve/roles/impl-lead/{lessons.md,ARCHIVE.md}`（内置 3 条实施 Team Lead 必备铁律）、Audit 团队 Lead 专属 `.memory/ve/roles/audit-lead/{lessons.md,ARCHIVE.md}`。
>   - **完整自治权、生命周期时机与 4 KiB 预算归档红线**：三个角色各自对其专属第二层目录拥有完整自治管理权（写前备份至 `.memory/ve/history/`、吸收、修订、合并、清理/删除与归档，无需等待他方角色审批），不写入 `manifest.json -> applied_lessons[]`、`03-lessons.stats.json` 或 `pending_global_backprop.jsonl`；内联注入硬上限为 **4 KiB（4096 B）**，各角色启动时若被截断须主动读全文，并在收口或 `/ve freeze` 前自检精简自有 `lessons.md`（逼近 `>= 3584 B` 或超 `4096 B` 时将旧项归档至本角色 `ARCHIVE.md`）；**严禁任何角色越权删改或归档他角色专属第二层目录下的既有 lessons**，跨角色改进建议通过第一层 `.memory/ve/03-lessons.md`（写前备份 + 串行追加，标明目标角色与报告链接）传递，由包工头在 `/ve task` / `/ve resume` 启动接收体量预警后、起草前按需消化并归档至 `.memory/ve/ARCHIVE.md`。

- `global:L-001` | ring: `01` | when: `draft-freeze` | action: 定稿前强制核验零占位符、未决阻断与 `basis_override_ack` 哈希一致性。
- `global:L-002` | ring: `02` | when: `path-safety` | action: 全链路执行词法规范化与逐级 `lstat` 非跟随校验，阻断中间目录与目标 symlink 逃逸。
