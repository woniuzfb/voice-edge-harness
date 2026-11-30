# 01 — Prompt 起草与定稿门禁规范（Prompt Spec）

1. **不可变版本与手改保护**：所有草稿版本置于 `versions/vNNN.md`（严格不可变），包工头与用户均严禁原地覆写既有 `versions/vNNN.md`（任何完善或修订必须递增生成 `versions/v(NNN+1).md` 并同步更新 `state.json`）；可变态下检测到磁盘哈希漂移（含 `/ve audit`、`/ve resume`、`/ve revise`）时先按 SHA-256 纳入新不可变版本并刷新 `state.json` 再继续，终态草稿严禁改写版本文件或静默沿用漂移哈希。
2. **起草依据冻结与覆盖确认**：多轮讨论期间冻结起草依据；若依据发生变化则标 `basis_status: "BASIS_STALE"`，需重新定基或由用户写入与冻结瞬间实测哈希 100% 一致的 `basis_override_ack`。
3. **草稿防误执行双保险（Draft Execution Guard）**：
   - 所有草稿 `versions/vNNN.md` 严禁在顶层使用“可直接复制使用”标识（含引用块 `> 可直接复制使用的 Prompt` 与 ATX 标题 `## 可直接复制使用的 Prompt`），并必须在正文首行硬编码 `⛔ [DRAFT_ONLY / NOT_FROZEN]` 停机指令；草稿 `## 一、Team Lead 执行任务契约` 下不再嵌套冗余 ```` ```markdown ```` 围栏（直接书写契约正文）；若被误投喂给 Team Lead，Team Lead 必须立即停机报 `DRAFT_NOT_FROZEN`。
   - 仅 `/ve freeze <draft_id>` 导出 `.memory/prompt/{draft_id}.md` 时剥离顶部草稿拦截头、注入无自引用 `FROZEN_PROOF`（`draft_id`、`task_slug`、`final_prompt_path`、`final_prompt_sha256`、`frozen_at`），并自动包裹在顶部引用块 `> 可直接复制使用的 Prompt`（兼容历史旧格式 `## 可直接复制使用的 Prompt`）与顶层单层动态反引号 `markdown` 代码块围栏中（围栏内部原生携带完整 `FROZEN_PROOF` 与不含底部摘要及紧邻 `---` 的可执行规范正文，正文标题层级原样保留；对历史草稿或旧模板在 `## 一、Team Lead 执行任务契约` 下残留的内层 `markdown` 契约围栏在计算 `final_prompt_sha256` 与封装外层围栏前执行兼容解包，保证导出文件恒为单层顶层 `markdown` 围栏且不误删正文示例代码块）；若草稿末尾包含 `## 二、本版 Prompt 设计要点摘要`（及其紧邻前置独立 `---`，如有），则将其拆出至闭合围栏之外并渲染为 `> 本版 Prompt 设计要点摘要` 空一行紧跟原样摘要条目（不额外添加 `>` 前缀；草稿无该段时原样导出不报错）。其中 `final_prompt_sha256` 仅覆盖围栏内规范正文（不含 `FROZEN_PROOF`、不含外层围栏、不含围栏外摘要及紧邻 `---`），导出整文件哈希记录于 `state.json.frozen_export_sha256`；Team Lead 阶段 0.0 必须核验磁盘 `state.json.status === "FROZEN"`、导出整文件 SHA-256 与剥离外层可复制代码块围栏（如有）及 `FROZEN_PROOF` 块后的规范正文 SHA-256 一致，否则拒做报 `PROMPT_NOT_FROZEN`；阶段 0.2 沿用 `FROZEN_PROOF.task_slug` 生成 `run_id = YYYY-MM-DD_HHMM_{task_slug}`。
4. **可选 1 层 Prompt 外部审查（`/ve audit <draft_id> [--loop [--max-rounds N]]`）**：
   - 包工头绝不直接派生子代理，而是生成一次性审查 Prompt（单轮 `audit_prompt_vNNN.md` 或可变态循环 `audit_loop_prompt_vNNN.md`，均置于 `reviews/` 下，绝不写入 `.memory/prompt/`）。
   - 每轮由外部 Audit Team Lead 派发 2 个全新上下文、严格只读且禁止再派生子代理的审员执行**并行独立双审**：当两位审员审查同一对象、双方结论一致（均 `READY`）且均无有效问题（0 个 P0/P1/P2 且无分歧/待证实项）时，免除无意义的交叉质询轮次直接收敛；只要双方结论不一致，或任一方提出任意 P0/P1/P2 有效问题/待证实项，必须照常执行 **1 轮并发交叉质询**去重与核验，严禁跳过；`P0/P1` 与经交叉质询确认的真实、低成本、不扩范围 `P2` 均须修复（仅剩真实 `P2` 时修完出新版轻复核即收口；仅纯主观风格偏好或超范围 `P2` 说明理由标 `REJECTED / DEFERRED`）。
5. **`/ve freeze <draft_id>` 7 项定稿门禁**：
   - 0 处 `<...>` 未替换占位符；
   - 0 条未决阻断项；
   - 全部外部评审 P0/P1 已闭环且无 `NEEDS_RECONFIRM`；
   - 目标/非目标/白名单/Oracle/DoD 核心章节完整；
   - `effective_lessons_sha256` 与 `template_sha256` 完整；
   - Prompt 一致性校验通过；
   - 若为 `BASIS_STALE`，具备与当前依据哈希 100% 一致的 `basis_override_ack`。
6. **包工头职责边界与用户提问 100% 透传**：包工头仅可只读查看仓库代码用于界定范围、写入白名单与验收契约，**严禁越权代替 Team Lead 找根因或预设修复方案**；用户提出的全部问题、疑点与原始诉求必须 100% 完整写入草稿并传递交由下游 Team Lead 独立溯源。
7. **长 `/ve task` 命令同步落盘**：包工头向用户给出 `/ve task <需求>` 长命令时，除在回复中提供完整命令文本外，须同步将完整命令写入 `/tmp/` 下的本地临时文件，并在回复中给出可点击文件路径链接。
