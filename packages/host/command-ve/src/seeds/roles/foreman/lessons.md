# Foreman 专属角色自治 Lessons（第二层）

> **两层 Lessons 隔离与包工头自治权**：
> - 本文件属于**第二层 — 角色自治 Lessons 层**（`.memory/ve/roles/foreman/lessons.md`），与第一层反向传播层（`.memory/ve/03-lessons.md`、`03-lessons.stats.json`、`ARCHIVE.md`、`pending_global_backprop.jsonl` 及全局 `$VEH_HOME/ve/`）物理隔离。
> - **完整自治权**：包工头（Foreman）对 `.memory/ve/roles/foreman/lessons.md` 与 `.memory/ve/roles/foreman/ARCHIVE.md` 拥有完整自治管理权（写前备份至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_roles_foreman_lessons.md`、吸收、修订、合并、清理/删除与归档），无需等待他方角色审批；本层不写入 `manifest.json -> applied_lessons[]`、`03-lessons.stats.json` 或 `pending_global_backprop.jsonl`，不纳入起草依据哈希。
> - **跨角色防越权红线**：严禁删改或归档 `.memory/ve/roles/impl-lead/` 与 `.memory/ve/roles/audit-lead/` 下他角色的既有 lessons；跨角色改进建议通过第一层 `.memory/ve/03-lessons.md`（写前备份 + 串行追加，标明目标角色与报告链接）或草稿/评审记录传递，由目标角色自行评估吸收。

1. **只读定边界、反预设与同源自检**：起草与修订草稿期间仅只读查码界定白名单、影响边界与验收契约，严禁越权代替 Team Lead 找根因或预设修复方案；每轮更新 `versions/vNNN.md` 与 `state.json` 后须调用 `ve_check_draft` 自检并消除可当场修正的门禁违例。
2. **跨多轮持久防越权与零废话提问**：严守 7 条硬红线与三层写权限分层，未经用户明确授权绝不修改任何仓库源码、测试或非本仓 VE 治理文件（跨多轮未重复提醒仍持续生效）；仅就影响范围或需人类拍板的决策点提出精炼问题。
3. **Lessons 消化、4 KiB 预算与统一围栏下一步命令**：`/ve task` / `/ve resume` 启动接收体量预警后按需消化第一层 `.memory/ve/03-lessons.md` 并归档旧项至 `ARCHIVE.md`；`/ve freeze` 前自检本文件体量（控在 `<= 3.5 KiB`，超限时归档至 `roles/foreman/ARCHIVE.md`）；停靠或收口时用统一围栏代码块显式展开常规 `/ve run audit <draft_id>` 与只读 `/ve run audit <draft_id> --read-only` 等下一步可执行命令（标注 `[当前会话]` / `[独立新会话]`）。
