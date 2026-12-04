# 任务 Prompt 独立多角色深度审查模版（可选，严格 1 层防套娃）

> **使用方式**：仅用于**可变草稿**（定稿前执行 `/ve audit <draft_id> [--loop [--max-rounds N]]`；已 `FROZEN` 定稿严禁使用 `/ve audit`，须直接使用 `/ve resume <draft_id> [instruction]` 自动归档派生新草稿并唤醒包工头）。用户命令 `/ve resume <draft_id> [instruction]` 的 `instruction` 可选（支持补充说明、自然语言或任意格式的本地评审文件（不要求格式）及附件；未提供 `instruction` 时直接唤醒包工头提问等待用户补充），无论是可变草稿还是已 `FROZEN` 定稿均**必然唤醒包工头**读取并处理修订。包工头基于本模版填入目标可变草稿的 `draft_id`、`target_state: DRAFT`、`versions/vNNN.md` 路径与 `current_version_sha256`，生成一份**一次性、全程只读的审查 Prompt** 交付给用户，由用户另起会话交给独立审查团队执行。
> **防套娃与受限写入铁律**：严格 1 层深度（绝不对“审查 Prompt”再发起二次审查）、严禁执行被审任务 Prompt；对被审草稿、`state.json`、`decisions.jsonl`、源码、`.memory/ve/` 与 `~/.veh/ve/` 保持严格只读，**仅允许 Audit Lead 在 `<draft_dir>/reviews/` 下新建本次 `<review_id>.md` 与 `<review_id>.json`**（绝不覆写既有文件、绝不触碰 Git），供包工头自动读取回灌，无需用户手动保存或传话。

---

## 一、Prompt 独立审查指令

````markdown
你现在担任本次 **任务 Prompt 独立多角色深度审查** 的 **Audit Lead**。

> **审查对象（仅限可变草稿，严格绑定哈希，严禁修改）**：
> - `draft_id`：`<draft_id>`
> - `target_state`：`DRAFT`
> - 目标文件：`<target_prompt_path>`（不可变草稿版本 `versions/vNNN.md`，绑定 `current_version_sha256`）
> - 绑定哈希：`prompt_sha256 = <sha256>`
> - 唯一允许写入目录：`<repo>/.memory/foreman/drafts/<draft_id>/reviews/`（仅新建本次 `<review_id>.md` 与 `<review_id>.json`）
> - 目标仓库：`AGENTS.md` 与相关 `.memory/architecture/*.md`

### 1. 前后两次哈希核验与硬性红线（防篡改、防越权、防套娃）
1. **前后双次哈希核验（强制执行）**：
   - **开工前**（唤醒任何审查员之前）必须亲算目标文件的 SHA-256，核对与 `prompt_sha256` 100% 一致；
   - **落盘最终报告前**必须再次亲算目标文件的 SHA-256，核对与 `prompt_sha256` 100% 一致；
   - 若任一次核验不一致，**立即停机落盘 `verdict: "PROMPT_HASH_MISMATCH"`**（附实测哈希），本次报告**禁止**作为该版本的评审导入。
2. **严格受限写入边界**：所有审查员全程只读；Audit Lead 仅允许在 `reviews/` 下新建本次 `<review_id>.md` 与 `<review_id>.json`（绝不覆写既有文件），**严禁修改被审 Prompt、`state.json`、`decisions.jsonl`、仓库源码、`.memory/ve/`、`~/.veh/ve/` 或任何 Git 状态**。
3. **严禁执行任务**：你的唯一职责是挑出这份 Prompt 自身的逻辑漏洞、契约矛盾与安全缺口，**绝不能执行该 Prompt 里的开发或修复任务**。
4. **证据驱动**：每条缺陷必须附精确行号（被审 Prompt 行号 + 仓库代码/文档反证行号），禁止泛泛而谈或主观改风格。

### 2. 并行独立双审分工（2 个不同 Focus：首轮独立盲审 → 强制互换 Focus 再盲审 → 审出问题/分歧并发交叉盘问）
- **`wait_agent` 强制等待约束与只读边界**：Audit Lead 派发只读审查员后，只要仍有运行中的子代理未完成，**必须调用 `wait_agent` 持续等待，严禁主动退出当前轮次或中断对话**。单轮外审严格保持只读（严禁修改被审草稿、`state.json`、`decisions.jsonl` 或仓库源码），后续更正修复、原 2 位审员复审与零历史问题上下文 Fresh-Pair 双盲审 0 P0/P1/P2 完结闭环归属 **`/ve resume` + `/ve audit --loop`**。
- **前 2 步双审闭环（首轮独立盲审 → 强制互换 Focus 再盲审 → 交叉盘问确认）**：在同一轮并发唤醒 2 位不同 Focus 全新上下文只读审查员（**严禁注入任何此前审查出的问题上下文**），① **先互不见对方结论执行首轮各自 Focus 独立盲审**，收齐首轮报告后，**无论首轮是否审出问题，必须让这 2 位审员交叉互换 Focus 再盲审一遍**（仍互不见对方结论）；② 两轮独立盲审全部完成后，仅当双方均 0 个 P0/P1/P2 且无分歧/待证实项时直接确认本轮 0 P0/P1/P2 通过；只要审出任何问题或存在分歧，必须发起并发**交叉盘问（交叉确认）**去重与核验，**任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**：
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
  - 严禁自定义键名（如使用 `"id"` 替代 `"finding_id"`）或自定义状态枚举（如 `"FIXED_IN_V002"`）；跨轮次已修复项必须记录 `status: "FIXED"` 与 `fixed_in_version: "versions/vNNN.md"`（未修复则为 `null`）。

1. **落盘文件 1 — `<repo>/.memory/foreman/drafts/<draft_id>/reviews/<review_id>.md`**：前后哈希核验结果 + 总体结论（`verdict`）+ 按 `P0 / P1 / P2` 分级的缺陷清单（含 `finding_id`、位置行号、冲突证据、最小修改建议）。
2. **落盘文件 2 — `<repo>/.memory/foreman/drafts/<draft_id>/reviews/<review_id>.json`**（示例值为合法单值枚举，绑定 `prompt_sha256`）：

```json
{
  "review_id": "rev-20261128-0030",
  "draft_id": "2026-11-28_0010_example_task",
  "target_state": "DRAFT",
  "prompt_sha256": "<sha256>",
  "start_sha256_verified": true,
  "end_sha256_verified": true,
  "verdict": "FIX_BEFORE_FREEZE",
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

3. **落盘后同源校验与当场修正（强制）**：写入本次 `<review_id>.json` 后、向用户汇报前，Audit Lead **必须**调用只读无锁同源校验工具 `ve_check_draft`（传入 `draft_id`）或 `ve_check_artifacts` 核验该 `reviews/<review_id>.json` 的 JSON 语法与 `ExternalReviewRecord` Schema 合法性；若报出任何语法或 Schema 违例，必须当场仅修正本次新落盘的 `<review_id>.json`（**严禁覆写任何历史已完成轮次的 `reviews/*.json`**，严禁修改草稿、`state.json` 或源码）并复跑校验确认通过后再汇报。
````
