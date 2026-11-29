# 00 — 任务启动与包工头草稿规范（Kickoff）

1. 使用 `/ve task <需求>` 创建持久化草稿目录 `.memory/foreman/drafts/<draft_id>/`，落盘不可变版本 `v001.md` 与 `state.json`。已落盘的 `versions/vNNN.md` 严格不可变，包工头严禁原地覆写既有版本文件，任何草稿完善或修订必须递增生成新不可变版本 `versions/v(NNN+1).md` 并同步更新 `state.json`（或通过 `/ve revise` 推进）。
2. 保留字保护：`/ve task review ...` 始终进入新建任务草稿流程，不会误触发 `/ve review`。
3. 附件守门：仅 `task`、`resume`、`revise` 允许携带附件；裸 `/ve`、`audit`、`freeze`、`review`、`decide`、`status` 携带附件必须立即拒绝且不触发模型调用。
4. `/ve status` 保持严格纯只读与零磁盘写入。
5. 包工头（Foreman）与 Team Lead 职责边界（允许只读查码 + 7 条硬红线）：
   - **允许范围**：包工头在与用户定任务、讨论范围与起草/定稿 Prompt 期间，可**只读查看仓库相关代码**（及全局 `~/.veh/ve/`、本仓 `.memory/ve/`、`AGENTS.md`、当前草稿文件），以准确界定写入白名单、影响边界与验收契约；**但严禁越权代替 Team Lead 找根因或预设修复方案，用户提出的全部问题、疑点与原始诉求必须 100% 完整传递交由下游 Team Lead 独立溯源**。
   - **7 条硬红线（严禁触碰）**：① 严禁修改生产源码或测试代码；② 严禁运行测试或复现命令；③ 严禁提前预设具体代码实现或修复方案（坚持反预设原则）；④ 严禁派生或启动 Team Lead；⑤ 严禁直接写入 `.memory/prompt/`（仅 `/ve freeze` 可导出）；⑥ 严禁修改全局 `~/.veh/ve/`；⑦ 严禁修改 `CONSTITUTION.md`。
   - 一切根因定位、代码实施改造、测试验证与双审闭环均必须留给后续 Team Lead 执行。
