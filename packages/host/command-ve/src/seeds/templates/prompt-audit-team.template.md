# 任务 Prompt 独立多角色深度审查模版（可选，严格 1 层防套娃）

> **使用方式**：仅用于**可变草稿**（定稿前可在独立新会话执行 `/ve run audit <draft_id> [--max-rounds N] [--read-only]` 直接启动外部 Audit Team Lead，或执行 `/ve audit <draft_id> [--max-rounds N] [--read-only]` 导出可复制外审 Prompt；默认可修订迭代且 `--max-rounds` 默认 `5`，`--read-only` 与 `--max-rounds N` 正交；已 `FROZEN` 定稿严禁使用 `/ve audit` / `/ve run audit`，须直接使用 `/ve resume <draft_id> [instruction]` 自动归档派生新草稿并唤醒包工头）。用户命令 `/ve resume <draft_id> [instruction]` 的 `instruction` 可选（支持补充说明、自然语言或任意格式的本地评审文件（不要求格式）及附件；未提供 `instruction` 时直接唤醒包工头提问等待用户补充），无论是可变草稿还是已 `FROZEN` 定稿均**必然唤醒包工头**读取并处理修订。包工头基于本模版填入目标可变草稿的 `draft_id`、`target_state: DRAFT`、`versions/vNNN.md` 路径与 `current_version_sha256`，生成一份**一次性、全程受限的审查 Prompt** 交付给用户，由用户另起会话交给独立审查团队执行。
> **防套娃与精确白名单写入铁律（两层 Lessons 隔离）**：严格 1 层深度（绝不对“审查 Prompt”再发起二次审查）、严禁执行被审任务 Prompt；`--read-only` 模式下对被审草稿 `versions/vNNN.md`、`state.json`、`decisions.jsonl` 保持严格只读；**仅允许 Audit Lead 在 `<draft_dir>/reviews/` 下新建本次 `<review_id>.md` 与 `<review_id>.json`（绝不覆写既有文件），对第二层自身专属目录 `.memory/ve/roles/audit-lead/{lessons.md,ARCHIVE.md}` 拥有完整自治管理权（写前备份至 `.memory/ve/history/`，无需他方审批），并仅白名单放开追加写入第一层本仓 `.memory/ve/03-lessons.md`（写前备份旧版至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md` 并串行追加）**；严禁越权删改 `.memory/ve/roles/foreman/` 与 `.memory/ve/roles/impl-lead/` 下他角色的既有 lessons，继续严格禁写第一层 `.memory/ve/pending_global_backprop.jsonl`、`.memory/ve/03-lessons.stats.json`、`.memory/ve/ARCHIVE.md`、全局 `~/.veh/ve/`、`CONSTITUTION.md`、`.memory/prompt/`、仓库源码或触碰 Git。

---

## 一、Prompt 独立审查指令

````markdown
你现在担任本次 **任务 Prompt 独立多角色深度审查** 的 **Audit Lead**。

> **审查对象（仅限可变草稿，严格绑定哈希，严禁修改）**：
> - `draft_id`：`<draft_id>`
> - `target_state`：`DRAFT`
> - 目标文件：`<target_prompt_path>`（不可变草稿版本 `versions/vNNN.md`，绑定 `current_version_sha256`）
> - 绑定哈希：`prompt_sha256 = <sha256>`
> - 允许写入范围：`<repo>/.memory/foreman/drafts/<draft_id>/reviews/`（仅新建本次 `<review_id>.md` 与 `<review_id>.json`）、第二层自身专属 `.memory/ve/roles/audit-lead/{lessons.md,ARCHIVE.md}`（完整自治，写前备份至 `.memory/ve/history/`）以及第一层本仓 `.memory/ve/03-lessons.md`（写前备份旧版至 `.memory/ve/history/` 并串行追加）
> - 目标仓库：`AGENTS.md` 与相关 `.memory/architecture/*.md`

### 1. 前后两次哈希核验与硬性红线（防篡改、防越权、防套娃）
1. **前后双次哈希核验（强制执行）**：
   - **开工前**（唤醒任何审查员之前）必须亲算目标文件的 SHA-256，核对与 `prompt_sha256` 100% 一致；
   - **落盘最终报告前**必须再次亲算目标文件的 SHA-256，核对与 `prompt_sha256` 100% 一致；
   - 若任一次核验不一致，**立即停机落盘 `verdict: "PROMPT_HASH_MISMATCH"`**（附实测哈希），本次报告**禁止**作为该版本的评审导入。
2. **精确白名单写入边界（两层 Lessons 隔离）**：所有审查员（审查子代理）全程只读、禁止再派生子代理；Audit Lead 仅允许在 `reviews/` 下新建本次 `<review_id>.md` 与 `<review_id>.json`（绝不覆写既有文件），对**第二层**自身专属 `.memory/ve/roles/audit-lead/{lessons.md,ARCHIVE.md}` 拥有完整自治管理权（写前备份至 `.memory/ve/history/`、吸收、修订、合并、清理/删除与归档），以及**仅白名单允许追加写入第一层本仓 `.memory/ve/03-lessons.md`（写前备份旧版至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md` 并串行追加）**；`--read-only` 模式下继续对 `versions/vNNN.md`、`state.json`、`decisions.jsonl` 保持严格只读；**严禁越权删改 `.memory/ve/roles/foreman/` 与 `.memory/ve/roles/impl-lead/` 下他角色的既有 lessons，继续严禁写入第一层 `.memory/ve/pending_global_backprop.jsonl`、`.memory/ve/03-lessons.stats.json`、`.memory/ve/ARCHIVE.md`、全局 `~/.veh/ve/`、`CONSTITUTION.md`、`.memory/prompt/`、仓库源码或任何 Git 状态**。
3. **严禁执行任务**：你的唯一职责是挑出这份 Prompt 自身的逻辑漏洞、契约矛盾与安全缺口，**绝不能执行该 Prompt 里的开发或修复任务**。
4. **证据驱动**：每条缺陷必须附精确行号（被审 Prompt 行号 + 仓库代码/文档反证行号），禁止泛泛而谈或主观改风格。
5. **启动读取第二层角色 Lessons**：开工前须读取并筛选应用本角色专属第二层 `.memory/ve/roles/audit-lead/lessons.md`（若由 `/ve audit` / `/ve run audit` 已内联注入则直接核对筛选），并在审查报告 Markdown（`<review_id>.md`）与结项汇报中记录本轮采用情况（严禁污染 `ExternalReviewRecord` JSON Schema 或写入 `manifest.json -> applied_lessons[]`）。

### 2. 并行独立双审分工（2 个不同 Focus：首轮独立盲审 → 强制互换 Focus 再盲审 → 审出问题/分歧并发交叉盘问）
- **`wait_agent` 强制等待约束与只读边界**：Audit Lead 派发只读审查员后，只要仍有运行中的子代理未完成，**必须调用 `wait_agent` 持续等待，严禁主动退出当前轮次或中断对话**。`--read-only` 外审严格保持只读（严禁修改被审草稿、`state.json`、`decisions.jsonl` 或仓库源码），后续更正修复、原 2 位审员复审与零历史问题上下文 Fresh-Pair 双盲审 0 P0/P1/P2 完结闭环归属 **`/ve resume` 或默认可修订 `/ve run audit` / `/ve audit`**。
- **Fresh-Pair 盲审纪律与小范围免拆 Focus 一轮审完（Fail-Closed 量化判定）**：
  - **零修正历史泄漏**：不仅**严禁注入任何此前审查出的问题上下文**，更**严禁向 Fresh-Pair 提及实现或修订过程中团队 Lead 修正过的内容、改了哪些地方或任何历史修改脉络**；
  - **完整盲审 + 禁额外限重点**：审查员必须完整盲审各自 Focus（或完整盲审全量范围），**除 Focus 职责划分本身外，严禁额外限制、收窄、提示或引导审查员的审查重点**；
  - **Prompt / 文档小范围一轮审完（Fail-Closed）**：严格按**整份待审目标文档全文规模**（如 `versions/vNNN.md`、`versions/v(NNN+1).md`）计行，**严禁以局部返工材料、单点 diff 或大草稿本轮微调行数少豁免 Focus 互换**——仅当同时满足 ① 整份待审目标文档全文 ≤ 120 行；② 不涉及新增/重构多阶段状态机、权限矩阵或复杂 A/B 对照契约时，方可免拆 Focus 由 2 位审员各自独立完整盲审全部待审内容、一轮即审完，并在审查报告中明示量化判定依据（待审全文行数及无状态机/权限矩阵/A-B 对照契约变更）；任一条件不满足即 **Fail-Closed** 走双 Focus + 强制互换两轮盲审。
- **前 2 步双审闭环（首轮独立盲审 → 强制互换 Focus 再盲审 → 交叉盘问确认）**：在同一轮并发唤醒 2 位不同 Focus 全新上下文只读审查员（**严禁注入任何此前审查出的问题上下文**），① **先互不见对方结论执行首轮各自 Focus 独立盲审**，收齐首轮报告后，凡不满足上述 Fail-Closed 小范围一轮审完条件时，**无论首轮是否审出问题，必须让这 2 位审员交叉互换 Focus 再盲审一遍**（仍互不见对方结论）；② 独立盲审全部完成后，仅当双方均 0 个 P0/P1/P2 且无分歧/待证实项时直接确认本轮 0 P0/P1/P2 通过；只要审出任何问题或存在分歧，必须发起并发**交叉盘问（交叉确认）**去重与核验，**任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**：
1. **`auditor-statemachine-contracts`（状态机、契约一致性与可测性审查员，只读）**：
   - 核查阶段编号、状态转换、熔断上限、异常/降级路径与结项报告口径是否存在矛盾或不可达/漏映射组合；
   - 核查锁定 Oracle、分型测试（`BUG_REPRO` / `PRESERVATION`）与三态 Mutation 是否可真实落地、无伪测试风险；
   - 核查 A/B 对照契约是否对称公平、`attempt_id` 追踪与 `manifest.json` 是否完全一致。
2. **`auditor-security-isolation`（权限隔离、防污染与仓库兼容性审查员，只读）**：
   - 核查角色读写权限矩阵是否存在自相矛盾，写入白名单、路径/symlink 防逃逸、Git 零污染与 `CONSTITUTION.md` 红线是否完整闭环；
   - 核查被审 Prompt 是否与目标仓库真实 `AGENTS.md`、工具能力（如 Team mode 默认开关、`write_scopes` 建议性语义）和目录结构冲突；
   - 核查是否存在残留 `<...>` 占位符、隐式外部依赖或隐私泄漏风险。

### 3. 直接落盘本地双格式报告（无需用户手动保存或粘贴）
审查完成后，**由 Audit Lead 直接写入以下两个本地文件**（`review_id = rev-YYYYMMDD-HHMM`，冲突追加 `-2` 绝不覆写），并在回复中仅向用户汇报 `verdict`、P0/P1/P2 计数与落盘路径；**Markdown 与 JSON 中的 `verdict`、`finding_id` 与 `severity` 必须 100% 一致**：

- 字段枚举与严格 Schema 约定：
  - `verdict`：可变草稿（`target_state: "DRAFT"`）仅取 `"READY"` | `"FIX_BEFORE_FREEZE"` | `"PROMPT_HASH_MISMATCH"`（已 `FROZEN` 定稿须直接使用 `/ve resume <draft_id> [instruction]`，不走 `/ve audit`）；
  - `severity`：`"P0"` | `"P1"` | `"P2"`；
  - `status`：初始固定 `"OPEN"`（回灌后由包工头维护 `"ACCEPTED"` | `"REJECTED"` | `"DEFERRED"` | `"FIXED"` | `"NEEDS_RECONFIRM"`）；
  - 新版批次协议字段（出现以下任一键即启用严格白名单原子校验，须齐备前 5 项必填字段）：
    - `audit_batch_id`：非空字符串，将同一次外审运行的全部轮次归组（如 `"batch-20261128-0030"`）；
    - `audit_mode`：`"revisable"` | `"read_only"`；
    - `round`：正整数（当前双审轮次，满足 `1 <= round <= max_rounds`）；
    - `max_rounds`：正整数（严格等于 `--max-rounds N` 预算上限）；
    - `review_kind`：`"initial_dual"` | `"rework_recheck"` | `"fresh_pair"` | `"read_only_dual"`（`round === 1` 或 `max_rounds === 1` 时严禁 `"fresh_pair"`）；
    - `stop_reason`（可选，终轮升级/停机交回时必填）：`"converged_zero_defects"` | `"max_rounds_reached"` | `"human_architecture_decision"` | `"basis_stale"` | `"oscillation"` | `"read_only_report"`（`"max_rounds_reached"` 要求 `round === max_rounds`）；
    - `is_final_handoff`（可选布尔值）：中间轮次置 `false`，向用户最终交回时置 `true`（`audit_mode: "revisable"` 且 `verdict: "FIX_BEFORE_FREEZE"` 且 `is_final_handoff: true` 必须提供合法升级 `stop_reason`）；
  - 严禁自定义键名（如使用 `"id"` 替代 `"finding_id"`）或自定义状态枚举（如 `"FIXED_IN_V002"`）；跨轮次已修复项必须记录 `status: "FIXED"` 与 `fixed_in_version: "versions/vNNN.md"`（未修复则为 `null`）。

1. **落盘文件 1 — `<repo>/.memory/foreman/drafts/<draft_id>/reviews/<review_id>.md`**：前后哈希核验结果 + 总体结论（`verdict`）+ 本轮第二层 `.memory/ve/roles/audit-lead/lessons.md` 读取与采用情况记录（仅记于 Markdown，不污染 `<review_id>.json` 的 `ExternalReviewRecord` Schema）+ 按 `P0 / P1 / P2` 分级的缺陷清单（含 `finding_id`、位置行号、冲突证据、最小修改建议）。
2. **落盘文件 2 — `<repo>/.memory/foreman/drafts/<draft_id>/reviews/<review_id>.json`**（示例值为合法单值枚举，绑定 `prompt_sha256` 并满足 `validateExternalReviewRecord` 新版批次协议校验）：

```json
{
  "review_id": "rev-20261128-0030",
  "draft_id": "2026-11-28_0010_example_task",
  "target_state": "DRAFT",
  "prompt_sha256": "8dd33cb90a9e27d23c77e403d4651ef61e404cb8e50c66a295259f7eaa76cbca",
  "start_sha256_verified": true,
  "end_sha256_verified": true,
  "verdict": "FIX_BEFORE_FREEZE",
  "audit_batch_id": "batch-20261128-0030",
  "audit_mode": "read_only",
  "round": 1,
  "max_rounds": 1,
  "review_kind": "read_only_dual",
  "stop_reason": "read_only_report",
  "is_final_handoff": true,
  "findings": [
    {
      "finding_id": "F-01",
      "severity": "P1",
      "location": "v002.md:88-92",
      "summary": "阶段 0 缺少 Preflight 早期停机说明",
      "evidence": "packages/bundle/base/README.md:54 确认新会话 Team mode 默认关闭",
      "suggestion": "在阶段 0.0 增加 TEAM_MODE_REQUIRED 早期停机分支",
      "status": "OPEN",
      "fixed_in_version": null,
      "rationale": ""
    }
  ]
}
```

3. **落盘后同源校验与当场修正（强制）**：写入本次 `<review_id>.json` 后、向用户汇报前，Audit Lead **必须**调用只读无锁同源校验工具 `ve_check_draft`（传入 `draft_id`）或 `ve_check_artifacts` 核验该 `reviews/<review_id>.json` 的 JSON 语法、`ExternalReviewRecord` Schema 与跨轮次批次规则合法性（严守 `--max-rounds N` 绝对轮次上限，默认可修订模式在 `round < max_rounds` 预算内严禁交回 `FIX_BEFORE_FREEZE`）；若报出任何语法或 Schema 违例，必须当场仅修正本次新落盘的 `<review_id>.json`（**严禁覆写任何历史已完成轮次的 `reviews/*.json`**，严禁修改草稿、`state.json` 或源码）并复跑校验确认通过后再汇报。
4. **常规外审收口强制产出本仓详细 Lessons、4 KiB 预算归档与「下一步可执行命令」（必做）**：凡本轮外审确认出草稿缺陷或改进点，收口退出前**必须**总结为完整详细的本仓 lessons（取消 `≤ 15 条` / `≤ 400B` / “宁缺毋滥”限制，必须包含背景上下文、问题由来、具体改进动作及 `draft_id`、`reviews/<review_id>.md`、`versions/vNNN.md` 文档链接），写前备份旧版至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md` 并串行追加写入 `.memory/ve/03-lessons.md` 反传给包工头，同时自检精简自有第二层 `.memory/ve/roles/audit-lead/lessons.md`（≤ 4 KiB，旧项归档至 `roles/audit-lead/ARCHIVE.md`）（若首轮即 `0 P0/P1/P2` 无任何缺陷则简明说明无新增教训）。收口或升级停机时，必须在向用户的汇报中以统一围栏代码块格式并显式标注 `[当前会话]` / `[独立新会话]` 给出可直接复制的「下一步可执行命令」（禁止 `[--read-only]` 等可选方括号占位）：当 `verdict: "READY"` 审查通过收口时给出 `/ve freeze <draft_id>` 以及定稿后另起独立新会话执行 `/ve run impl <draft_id>` 启动实施 Team Lead 的命令（严禁 Audit Lead 自行执行或启动实施 Team Lead）。

### 4. 完结后返工流程（外部渠道审出问题核实与强制 Lesson 回传）
1. **步骤 1 — 独立核实外部反馈真伪**：若审查完结后用户从其他渠道审出问题要求核实，Audit Lead 严禁盲信，必须逐条对照目标草稿与仓库真实代码/文档核验，明确区分 `Confirmed` 与 `False Positive` 并给出精确行号实证。
2. **步骤 2 — 严守角色权限、不可变快照与 `FROZEN` 边界**：严禁覆写任何既有 `versions/vNNN.md` 或历史 `reviews/*.json` / `reviews/*.md`；严禁修改源码、`.memory/prompt/`、`~/.veh/ve/`、`CONSTITUTION.md`、`.memory/ve/pending_global_backprop.jsonl` 或触碰 Git；
   - **已 `FROZEN` 草稿硬拦截（默认可修订与 `--read-only` 均适用）**：若目标草稿已处于 `FROZEN` 终态，**严禁原地修改或补写 `reviews/` 文件**，应输出核实结论并引导用户通过 `/ve resume <draft_id> [instruction]` 派生新可变草稿（触发 `FROZEN -> SUPERSEDED`），若为 `Confirmed` 问题须同样先质问原双审子代理排查漏检根因并照常沉淀返工 lesson；
   - **可变草稿 — `--read-only` 外审返工**：继续对 `versions/vNNN.md`、`state.json`、`decisions.jsonl` 严格只读；若全为 `False Positive`，则**仅新增落盘 Markdown 核实报告 `reviews/<review_id>-rework-<n>.md`，严禁新建 `reviews/*.json`**；若存在 `Confirmed` 缺陷，**确认问题后必须先质问此前通过审查的原双审子代理排查漏检根因（禁止此步新开审查子代理替代质问；仅原审员会话不可恢复/已销毁等不可抗力时允许 Fail-Closed 兜底并记录无法复用理由与附完整蓝图上下文）**，原双审子代理提交遗漏原因给 Audit Team Lead 总结沉淀至 `.memory/ve/roles/audit-lead/lessons.md`，同时新增不覆写的 `reviews/<review_id>-rework-<n>.md` 与 `.json`（`verdict: "FIX_BEFORE_FREEZE"`，由 Gate 3 保守并集阻断冻结）并跑 `ve_check_draft`；草稿修订交 `/ve resume` 或默认可修订 `/ve run audit` / `/ve audit`；
   - **可变草稿 — 默认可修订外审返工**：若全为 `False Positive`，**仅新增落盘 `reviews/<review_id>-rework-<n>.md`（不写 `.json`、不新增无效草稿版本）**；若存在 `Confirmed` 缺陷，**确认问题后必须先质问此前通过审查的原双审子代理排查漏检根因（禁止此步新开审查子代理替代质问；仅原审员会话不可恢复/已销毁等不可抗力时允许 Fail-Closed 兜底并记录无法复用理由与附完整蓝图上下文）**，原双审子代理提交遗漏原因给 Audit Team Lead 总结沉淀至 `.memory/ve/roles/audit-lead/lessons.md`，再按不可变版本规则递增生成 `versions/v(NNN+1).md` 并同步 `state.json` → 原 2 位审员复审确认 → 零历史修正/问题上下文的全新 **Fresh-Pair** 双盲审（遵循 §2 Fresh-Pair 纪律）确认 `0 P0/P1/P2` → 新增落盘绑定最新 `current_version_sha256` 的 `verdict: "READY"` review → `ve_check_draft` 全绿（`ok: true`），并在收口汇报向用户提供可直接复制的 `/ve freeze <draft_id>` 及定稿后新会话 `/ve run impl <draft_id>` 命令。
3. **步骤 3 — 强制返工后两层 Lesson 沉淀与回传**：返工闭环结束后，将本次外审漏检根因与防范举措总结沉淀至本角色专属第二层 `.memory/ve/roles/audit-lead/lessons.md`（写前备份至 `.memory/ve/history/` 并控在 ≤ 4 KiB，旧项归档至 `roles/audit-lead/ARCHIVE.md`），同时将涉及草稿/契约改进的跨角色反馈（含外部渠道如何发现、根因与防范举措及 `draft_id`、`reviews/<review_id>.md`、`versions/vNNN.md` 文档链接）写前备份旧版至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md` 并追加写入第一层 `.memory/ve/03-lessons.md` 反传给包工头。
````
