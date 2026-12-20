---
description: "面向人工交互的 /ve 斜杠命令插件，用于管理持久化 Foreman 草稿、外部提示词审计与跨仓库回传工作流。"
kind: "package-reference"
---

# @deepseek-ai/dsh-command-ve

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-command-ve` 在 Host 命令平面上注册 `/ve` 斜杠命令，用于管理持久化 Foreman 草稿、生成外部审计提示词、检查、关闭并冻结草稿到 `.memory/prompt/`，以及审阅和裁决跨仓库回传提案。当可选的 `tools` 服务挂载时，本包还会注册只读的 `ve_check_draft` 与 `ve_check_artifacts` 工具，使当前 Agent 在向用户汇报前能校验全部冻结检查项与本仓 VE 产物。请将其用于挂载了 `@deepseek-ai/dsh-commands` 的交互式部署。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

将 `@deepseek-ai/dsh-command-ve` 与 `@deepseek-ai/dsh-commands` 一同组合。插件导出 `name = 'command-ve'`，声明 `inject = ['commands']`，并定义空的 `Config` schema（`Schema.object({})`）。当 `workingDirectory`、`tools`、`systemPrompt` 与 `sessionProjections` 服务存在时按需使用（未挂载 `sessionProjections` 时自动回退至私有 `SessionProjectionRegistry`）。

```yaml
- id: commands
  name: '@deepseek-ai/dsh-commands'
- id: command-ve
  name: '@deepseek-ai/dsh-command-ve'
```

### 命令参考

全部 12 个入口均按会话工作目录（依次为 `workingDirectory` 服务、`session.header.cwd`、`process.cwd()`）解析目标仓库根目录，在 `getVehHome()` 下定位全局 VE 权重（`$VEH_HOME/ve` 或 `~/.veh/ve`），并在分发任意有效命令前先通过 `ensureSeeds` 同步未修改的全局种子文件（非法命令、角色冲突拦截与被附件门控拦截的调用会立即返回且零写盘）。

| 输入 | 结果 |
|---|---|
| `/ve` | 入口先同步未修改的全局种子，再返回状态快照以及用法说明（不写 `.memory/`、不注册工作区、不建草稿锁、不触发模型调用） |
| `/ve status` | 入口先同步未修改的全局种子，再返回状态快照（VEH 主目录、仓库根目录、种子版本、待处理日志项、待审阅/已暂缓提案与活动草稿），不写 `.memory/`、不注册工作区、不建草稿锁、不触发模型调用 |
| `/ve task [requirement]` | 拒绝从 `impl-lead` 或 `audit-lead` 会话原地切换，对账决策日志、注册工作区、幂等初始化第二层角色教训、可选在 `.memory/foreman/drafts/<draft_id>/` 下创建新草稿、只读巡检本仓 VE 产物与 lessons 体量健康度、写入持久化 `ve/role-assigned`（`foreman`）事件，并向 Agent 提交附带第二层 `foreman/lessons.md`、启动期强制前置消化与治理 lessons 门禁、体量预警以及显式展开 `/ve run audit <draft_id> --max-rounds 3` 与 `/ve run audit <draft_id> --read-only` 的围栏代码块格式下一步可执行命令的 Foreman 唤醒追问消息 |
| `/ve resume <draft_id> [instruction]` | 拒绝从 `impl-lead` 或 `audit-lead` 会话原地切换，恢复可变草稿（将人工编辑捕获为新的不可变版本，并基于可选补充说明、任意格式本地评审文件或附件推进草稿；对已 `FROZEN` 定稿则直接归档旧导出文件并派生新可变草稿，无需先运行 `/ve audit`；当检测到 `BASIS_STALE`（`frozen_basis_hashes` 漂移或 `basis_status === 'BASIS_STALE'` 且无有效人类 `basis_override_ack`）时，自动注入 §2–§4 重定基指令使包工头无需反问用户立即完成重定基；否则未提供 `instruction` 时唤醒包工头提问等待用户补充），幂等初始化第二层角色教训、只读巡检本仓 VE 产物与 lessons 体量健康度、写入持久化 `ve/role-assigned`（`foreman`）事件，并必然提交附带第二层 `foreman/lessons.md`、启动期强制前置消化与治理 lessons 门禁以及显式展开 `/ve run audit <draft_id> --max-rounds 3` 与 `/ve run audit <draft_id> --read-only` 的围栏代码块格式下一步可执行命令的 Foreman 唤醒追问消息 |
| `/ve audit <draft_id> [--max-rounds N] [--read-only]` | 仅用于可变草稿（拒绝已 `FROZEN` 定稿并指引改用 `/ve resume <draft_id> [instruction]`）：幂等初始化第二层角色教训，并将附带第二层 `audit-lead/lessons.md`（含启动期强制前置消化、适用时的启动期 10 KiB 预算预警与 `/tmp/` 最终回复作业报告可点击本地路径链接要求，禁 `file://`）的外部审计提示词导出至 `reviews/audit_prompt_vNNN.md` 供手动复制，不绑定会话角色也不触发模型调用（默认可修订迭代外审且 `--max-rounds` 精确限定双审总轮次上限默认 `3`；`--read-only` 保持草稿版本、`state.json` 与 `decisions.jsonl` 严格只读且与 `--max-rounds N` 正交组合） |
| `/ve check <draft_id>` | 入口先同步未修改的全局种子，再对全部 7 项冻结检查（其中 Gate 3 仅阻断当前版本问题并校验跨轮次 `--max-rounds` 批次协议）与草稿执行守卫运行无锁预检，不写 `.memory/`、不注册工作区、不触发模型调用（底层 `checkDraftGates` 函数与 `ve_check_draft` 工具仍保持严格无锁零写盘） |
| `/ve close <draft_id>` | 将处于可变状态（`DRAFTING`、`WAITING_USER`、`EXTERNAL_REVIEW` 或 `READY_TO_FREEZE`）的草稿原子置为终态 `CLOSED` 并保留磁盘历史文件，不绑定会话角色也不触发模型调用；对终态（`FROZEN`、`SUPERSEDED`、`CLOSED`）、不存在、损坏、ID 错配或符号链接草稿以 Fail-Closed 方式拒绝，零写盘且不创建 `.draft.lock` |
| `/ve freeze <draft_id>` | 校验全部 7 项冻结检查（旧版本历史 `OPEN` / `NEEDS_RECONFIRM` 绝不阻断新草稿版本）并将可复制的冻结提示词导出至 `.memory/prompt/`，同时返回围栏代码块格式下一步可执行命令，不绑定会话角色也不触发模型调用 |
| `/ve run impl <draft_id>` | 拒绝从 `foreman` 或 `audit-lead` 会话原地切换，校验 `<draft_id>` 已 `FROZEN` 且冻结导出与 `FROZEN_PROOF` 哈希完整，幂等初始化第二层角色教训，写入持久化 `ve/role-assigned`（`impl-lead`）事件，并通过 `agent.followup` 投递完整冻结提示词并在其后追加启动期强制前置消化第二层教训、`wait_agent` 有界循环（单次 `timeout_ms <= 45_000` ms）、写入白名单与门禁/测试冲突禁反问当场闭环、无状态运行期子代理报错 `<system-reminder>` 红线提醒（仅 `subagent`/`subagent_fork`/`send_message`，零工具拦截）、阶段 4 `ADOPT_A` / `ADOPT_B` 经双审确认未修复 P2 必记录并向用户汇报、`/tmp/` 最终回复作业报告可点击本地路径链接要求（禁 `file://`）、第二层 `impl-lead/lessons.md` 及逼近或超 10 KiB 时的启动期精简归档提示（System Prompt 自动注入 `impl-lead` 红线） |
| `/ve run audit <draft_id> [--max-rounds N] [--read-only]` | 仅用于可变草稿；拒绝从 `foreman` 或 `impl-lead` 会话原地切换，幂等初始化第二层角色教训，生成外部审计提示词（默认可修订迭代且 `--max-rounds` 精确限定双审总轮次上限默认 `3`——终轮 `round === max_rounds` 修完当轮全部有效缺陷并经原 2 位审员复审全部关闭且无阻断时直接以 `verdict: "READY"` + `stop_reason: "terminal_round_recheck_closed"` 收口，`--read-only` 与之正交，内嵌启动期强制前置消化第二层教训、`wait_agent` 有界循环 `timeout_ms <= 45_000` ms、无状态运行期子代理报错 `<system-reminder>` 红线提醒〔仅 `subagent`/`subagent_fork`/`send_message`，零工具拦截〕、`/tmp/` 最终回复作业报告可点击本地路径链接要求〔禁 `file://`〕、`READY` 独立围栏 `/ve freeze` + `/ve run impl` 下一步命令以及逼近或超 10 KiB 时的启动期精简归档提示），写入持久化 `ve/role-assigned`（`audit-lead`）事件，并通过 `agent.followup` 完整投递外审提示词（System Prompt 自动注入 `audit-lead` 红线） |
| `/ve review [--include-deferred]` | 扫描已注册仓库并汇总待审阅（及可选的已暂缓）回传提案；向用户输出时屏蔽非用户改动造成的校验告警，同时在磁盘无损保留文件并在 `reviewProposals().warnings` 中保留 Host Broker 诊断信息 |
| `/ve decide <prop_id> <merged_global\|local_only\|rejected\|deferred> [--next-review-at <ISO>] [note]` | 记录持久化提案裁决；`deferred` 必须提供 `--next-review-at <ISO>` |

**无冲突前缀短表达规则：**
- 一级子命令、`/ve run` 二级目标（`i` 解析为 `impl`，`a` 解析为 `audit`）与 `/ve decide` 决策枚举值均支持大小写不敏感的唯一无冲突前缀短表达（例如 `/ve d`、`/ve de` 解析为 `/ve decide`，`/ve ch` 解析为 `/ve check`，`/ve cl` 解析为 `/ve close`，`/ve rev` 唯一解析为 `/ve review`，`/ve res` 唯一解析为 `/ve resume`，`/ve ru i <draft_id>` 解析为 `/ve run impl <draft_id>`，`m`、`me`、`merge` 解析为 `merged_global`）。
- 当输入前缀匹配多个候选时（例如匹配 `check` 与 `close` 的 `c`，匹配 `resume`、`review` 与 `run` 的 `r`，或匹配 `resume` 与 `review` 的 `re`），命令会立即拒绝执行并列出冲突候选项。
- 所有 `--` 长选项标志（`--max-rounds`、`--read-only`、`--include-deferred`、`--next-review-at`）以及动态参数（`draft_id`、`prop_id` 等）保持精确匹配；旧参数 `--loop` 将按未知选项直接拒绝。
- 附件门禁基于解析后的规范子命令生效，歧义短表达或受限子命令的短表达携带附件时一律拒绝。

### 附件校验

`/ve` 声明了 `input.attachments = true`，`parseVeCommand` 仅允许 `/ve task` 与 `/ve resume` 携带附件。单独的 `/ve` 以及 `audit`、`check`、`close`、`freeze`、`run`、`review`、`decide`、`status` 会在同步种子或任何状态变更前立即拒绝附件。

### 可选的 `ve_check_draft` 与 `ve_check_artifacts` 工具

当 `ctx.inject(['tools'])` 满足时，插件会注册两个校验工具（`ve_check_draft` 始终只读、无锁且并发安全；`ve_check_artifacts` 在所有非 `stage_6_finalize` 或校验失败路径上严格只读、无锁且并发安全，仅 `stage === 'stage_6_finalize'` 时通过 `isConcurrencySafe: false` 串行化）：
- **`ve_check_draft`**（`{ draft_id: string, cwd?: string }`）：与 `/ve check` 和 `/ve freeze` 共享 `checkDraftGates`，返回 `{ ok, draft_id, status?, revision?, current_version_file?, current_version_sha256?, failures }`，并渲染简洁的通过或失败摘要。Gate 1（`findUnresolvedPlaceholders`）以 Fail-Closed 方式扫描正文与行内代码中未替换的 `<...>` 占位符——包括泛型类型语法内部嵌套占位词如 `Array<Foo | TBD>` 与 `Record<string, TODO>`——同时放行闭合代码围栏、反斜杠转义 `\<...>`、行内 `` `<...>` `` 字面省略号、双侧数值比较式、合法技术泛型如 `Promise<T>`、安全 HTML5 标签、Markdown 自动链接与 VE 运行时尖括号记号。
- **`ve_check_artifacts`**（`{ run_id?: string, stage?: WorkflowStageId, cwd?: string }`）：仅在当前仓库根目录内运行 `checkRepoArtifacts`（无范围扫描仅校验活跃 run 与可变草稿，并在路径安全与 JSON 校验后跳过 `lifecycle_state === 'finalized'` run 及 `FROZEN`/`CLOSED`/`SUPERSEDED` 终态草稿；显式传入 `run_id` 时仍严格校验已结项 run；`checkRepoArtifacts` 本体及所有非 `stage_6_finalize` 或校验失败调用绝不加锁、绝不写盘、绝不跨仓、绝不访问 `$VEH_HOME/ve/`；仅当 `stage === 'stage_6_finalize'` 且校验通过 `ok === true` 时，工具才在 `.memory/ve/.ve-role-lessons` 锁与写前备份保护下自动将三角色 Layer 2 `[同行同意: ...]` / `[Peer-Agreed: ...]` 晋升为 `[同行判定通过: ...]` / `[Peer-Reviewed: ...]`）。它对 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 实施三层结构化防绕过门禁（第一层：Schema v2 与历史可选字段 `subagent_failure_guard` 的向后兼容内部不变量校验；第二层：状态机拦截历史 `subagent_failure_guard.tripped === true` 下的 `finalized` 或阶段越过、强制 `stage_gates[]` 连续前缀与失败后禁推进，并交叉校验 `selected_attempt_id` 与 `FUSION_C_PASS*`；第三层：向后兼容的无条件反删字段扫描 `00_subagent_halt_progress.md` 与代码块/反引号外独立行 `<!-- VE_SUBAGENT_HALT:TRIPPED -->`、按已通过 `stage_gates[]` 与下游磁盘报告推导 `active` 目标阶段、对规范报告与 `dual_reviews[].report_ref` 校验实质 Markdown 结构与最小字节数，并按终态校验 `03_team_final_pass.md` / `05_fusion_c_pass.md` 的必含与互斥），并校验 `.memory/ve/pending_global_backprop.jsonl`（含相对路径安全与大小写不敏感 `CONSTITUTION.md` 守门）、`.memory/ve/03-lessons.stats.json`、`.memory/ve/` 根目录游离 `.bak` 文件（`repo_lessons`，归属 `foreman`）、`.memory/ve/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md}` 下第二层角色自治教训目录（只读路径安全、文件白名单以及对 `.memory/ve/roles/<role>/lessons.md` 的内容级同行评审准入状态检查 `role_lessons_unreviewed` / `role_lessons_invalid_status` 与超限 Fail-Closed 校验，同时兼容无 `roles/` 目录的旧仓；`.memory/ve/roles/` 顶层结构与未知角色目录归 Foreman，已知角色子目录内部文件与 symlink 归对应 `owner` 角色），以及 `.memory/foreman/drafts/**`（`state.json` 与 `reviews/*.json` 含跨轮次 `--max-rounds` 批次校验），输出带对齐归属角色（`impl-lead`、`foreman`、`audit-lead`）与就地修复指引的结构化报告，使各角色仅清零归属自身职责的 `actionable` 问题并按 `owner` 转交他角色问题，不越权修改且不阻塞收口。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Cordis 插件入口，在 `ctx.commands` 上注册 `/ve`、挂载无状态 `subagent-failure-reminder`（`agent/pre-step` / `tools/result`）与 `impl-rework-reminder`（`agent/pre-step`）、在 `ctx.tools` 上按需注册 `ve_check_draft` / `ve_check_artifacts`（含可选 `stage` 阶段门禁）、按需注册 `sessionProjections`（并内置私有回退投影注册表），以及按需挂载 `systemPrompt` 三角色红线段 |
| [`src/subagent-failure-reminder.ts`](src/subagent-failure-reminder.ts) | 面向顶层 `impl-lead` 与 `audit-lead` 会话的无状态运行期子代理报错红线提醒模块（仅监控 `subagent` / `subagent_fork` / `send_message`，零工具拦截，在 `agent/pre-step` 注入一次性 `<system-reminder>`） |
| [`src/review-protocol-ssot.ts`](src/review-protocol-ssot.ts) | 包内唯一写法真表（SSOT）：统一 3-Pass 双盲审协议、单批 `<= 3` 轮收敛规则、结项后返工 5 步硬闭环与分层文档漂移守卫（不在 `src/index.ts` 做值重导出） |
| [`src/impl-rework-reminder.ts`](src/impl-rework-reminder.ts) | 面向已结项顶层 `impl-lead` 会话后续用户轮次与运行中 `steer` 消息的无状态运行期返工协议提醒模块（经 `agent/pre-step` 注入静态 4 区块 durable `<system-reminder>` 通知，并在 `ve-subagent-failure-reminder` 存在时让出优先级） |
| [`src/session-role.ts`](src/session-role.ts) | 持久化 `ve/role-assigned` 会话事件声明（`foreman` / `audit-lead` / `impl-lead`）、角色投影归约器与扩充后的三角色 System Prompt 红线构造器 |
| [`src/cli.ts`](src/cli.ts) | 确定性子命令解析器（含 `/ve run impl\|audit` 与正交 `--max-rounds` / `--read-only`）、`draft_id` 校验与附件检查 |
| [`src/handler.ts`](src/handler.ts) | 覆盖全部 12 个 `/ve` 入口的命令分发器、三向零写盘角色冲突守门、零泄漏 `/ve review` 格式化器、附带 lessons 健康度预警、下一步命令块与内部产物巡检的 Foreman 及 `/ve run impl\|audit` 唤醒提示词构造器 |
| [`src/next-commands.ts`](src/next-commands.ts) | 三角色「下一步可执行命令」单一事实源格式化器，统一生成显式展开、标注会话归属的围栏代码块命令 |
| [`src/artifacts.ts`](src/artifacts.ts) | 只读无锁的仓内 VE 产物校验器（`checkRepoArtifacts` 含阶段级门禁、`dual_reviews` 校验与 `.memory/ve/*.bak` 巡检）、按角色划分问题归属的 `partitionArtifactIssuesForRole` 与报告格式化器 |
| [`src/drafts.ts`](src/drafts.ts) | 不可变草稿生命周期、附带 `--max-rounds` 规则的可修订/只读审计提示词生成、仅限当前版本阻断的 Gate 3 冻结检查以及 `/ve run impl` 的 Fail-Closed 冻结草稿加载器 |
| [`src/broker.ts`](src/broker.ts) | 仓库注册、状态快照、提案汇总与决策日志对账 |
| [`src/seeds.ts`](src/seeds.ts) | 在 `getVehHome()` 下安装全局 VE 种子文件、通过 `ensureRepoRoleLessons` 初始化本仓第二层角色自治教训种子、安全只读加载 `readRoleLessons` 与有界只读健康度检查 `inspectRepoLessonsHealth` |
| [`src/state-machine.ts`](src/state-machine.ts) | 运行清单状态评估与确定性终态判定 |
| [`src/schemas.ts`](src/schemas.ts) | 草稿状态、完整运行清单（含 `stage_gates` / `dual_reviews`）、跨轮次外审批次、教训统计与提案队列的 schema 校验 |
| [`src/path-safety.ts`](src/path-safety.ts) | 路径约束、符号链接拒绝与 SHA-256 辅助函数 |
| [`src/types.ts`](src/types.ts) | 命令、草稿、运行清单、阶段门禁与产物校验的共享 TypeScript 接口 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [VEH 主目录解析器](../../util/veh-home/README.zh.md)——解析 `$VEH_HOME` 并与 `$DSH_HOME` 严格隔离。
- [命令服务](../../interaction/commands/README.zh.md)——Host 命令注册表与分发契约。

-----

<a id="model-experience"></a>
## 模型体验

### 来自 `/ve task` 与 `/ve resume` 的 Foreman 唤醒追问

#### 模型可见内容

当用户运行 `/ve task` 或 `/ve resume` 时，处理器会先幂等初始化第二层角色教训、只读运行 `checkRepoArtifacts(repoRoot)` 并写入持久化 `ve/role-assigned`（`foreman`）事件，再调用 `invocation.agent.followup` 提交一条用户消息，其中包含已接纳的附件以及由 `buildForemanFollowupPrompt` 构造的文本。该文本说明仓库根目录、全局与仓库级 VE 权重路径、第二层 `.memory/ve/roles/foreman/lessons.md`、启动期强制前置消化与治理 lessons 门禁（要求包工头在推进草稿工作前先检查并消化治理第一层 `.memory/ve/03-lessons.md` / `03-lessons.stats.json` 与自有第二层 `foreman/lessons.md`）、7 条 Foreman 红线与三层写权限分层（永久绝对红线、跨多轮持久生效的无用户明确授权禁改任何仓库文件约束——即使用户未重复提醒亦持续生效、以及 VE 协议已授权的本仓治理范围含 `.memory/ve/03-lessons.md` / `ARCHIVE.md` 自治与由包工头专属提交 `.memory/ve/pending_global_backprop.jsonl` 提案并逐条给出 `merged_global` / `local_only` 建议）、包工头提问约束（不得向用户问废话、不得提问任何显而易见的选择给用户）、在 `/ve resume` 检测到 `frozen_basis_hashes` 漂移或 `basis_status === 'BASIS_STALE'` 且无有效人类 `basis_override_ack` 时自动注入的 `[BASIS_STALE Auto-Rebase Directive (MANDATORY — Do NOT Ask User)]`（授权包工头无需反问用户立即仅对 §2–§4 流程模板重定基并 100% 保留 §0/§1 已审定条款）、存在草稿时的活动草稿目录与版本文件、待审阅提案计数，以及显式展开 `/ve run audit <draft_id> --max-rounds 3` 与 `/ve run audit <draft_id> --read-only` 两条外审命令的围栏代码块格式下一步可执行命令。内置种子同时强制工具调用级 Pass 1 / Pass 2 物理分轮（Pass 1 首次并发 `subagent` 仅含单一 Focus 且严禁合并/夹带/预告 Pass 2，经 `wait_agent` 收齐后再并发 `send_message` 下发 Pass 2 互换单一 Focus）与 Pass 3 强制双向并发 `send_message` 交叉质询（任一方有发现或分歧时必须同时向 A 与 B 两位审员并发 `send_message` 互发完整发现清单、严禁单向抽查），将第二层角色自治 lessons 预算上限提升至 10 KiB（`10240` B，预警线 `9216` B / 9 KiB），并确立三角色均须在启动期强制前置消化的两层 lessons 架构——保持第一层反向传播 lessons（本仓 `.memory/ve/03-lessons.md` 取消上限、要求完整上下文与文档链接并由包工头完全自治，全局 `$VEH_HOME/ve/` 由 Host Broker 独占）完整不变，并新增第二层角色自治 lessons（`.memory/ve/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md}`，三角色各自完整自治且严禁越权删改他角色既有 lessons）——仅白名单放开 Audit / 实施 Team Lead 追加跨角色反馈至第一层 `.memory/ve/03-lessons.md` 并禁止直写 `pending_global_backprop.jsonl`、强制要求实施与外审 Team Lead 在每次最终回复时除聊天正文与 `.memory/` 产物外均同步将完整最终回复作业报告写入本地 `/tmp/` `.md` 文件并提供可点击本地路径链接（严禁使用 `file://`）、明确区分审查子代理与实施子代理边界、强化实施 Team Lead 两条硬红线（禁止自行排查返工根因；严格对齐 `CONSTITUTION.md` 第 5 条对源码与测试永久只读且无任何授权例外，所有源码与测试修改均由受限 Worker 完成且阶段 3 全量白名单 Diff 与双审门禁不可豁免）、确立「Worker 数量最小化、时间利用最大化」双目标分工原则（强依赖、小范围或简单任务仍须用同一 Worker 不能强拆，超长任务及互斥写域并行任务必用多 Worker 并行）、对比返工前与返工后差异并固化多轮一致的返工后 5 步硬闭环（严禁随意提前新开双盲审审员，确认问题后强制先由返工前阶段 3 原双审子代理查根因并记遗漏/错误教训且禁止此步新开替代；若根因涉任务契约、设计账本/定稿设计、施工蓝图或用户最初方案缺陷须先召回里程碑 A 子代理们重讨论生成新返工文档并通过里程碑 A 双盲审后方可派发 Worker；再交返工前原归属实施子代理修复（并在需要时由 `scoped Worker` 修复用户最初方案另存一版严禁覆盖原文件）并重过本地门禁、由返工前阶段 3 原双审子代理复审确认修复闭环后，方可开 100% 无引导全新互斥双盲审（全新互斥盲审员 + 零历史问题/修改脉络上下文）跑完与返工前一致的 Pass 1 + Swapped-Focus Pass 2 + 分歧时 Pass 3 交叉质询且严禁透露修复清单与改动重点；多轮返工严格重复全流程；确需新开 fresh 须附完整实施工程蓝图与完整上下文），以及强化全新互斥盲审员零历史问题/修改脉络泄漏盲审与小改动一轮审完 Fail-Closed 判定准则。若本仓存在遗漏的 VE 产物校验异常，仅会在内部 `agent.followup` 中追加经 `partitionArtifactIssuesForRole` 分流的摘要（最多 5 条并附截断提示要求调用 `ve_check_artifacts`）——绝不暴露在用户可见的 `CommandResult.text` 中——授权 Foreman 在严守 7 条红线的前提下就地修复归属 Foreman 职责的 `actionable` 问题（`.memory/ve/roles/` 顶层结构、未知角色目录与 `foreman/` 自有目录）直至己方 `actionable` 问题清零，而归属他角色 `owner` 的问题（`impl-lead/` 与 `audit-lead/` 内部文件及 symlink）按 `owner` 转交，不越权修改且不阻塞收口。仓库只读与管理子命令（`/ve`、`status`、`audit`、`check`、`freeze`、`review`、`decide`）直接向 UI 返回命令输出，不提交模型消息，且 `/ve review` 对用户隐藏非用户改动造成的校验告警。

#### Token 影响

每次 `/ve task` 或 `/ve resume` 调用都会向会话历史追加一条用户消息，包含唤醒提示词文本（附带上限 10 KiB 的第二层 `foreman/lessons.md` 以及存在本仓遗漏产物异常时上限 5 条的内部摘要）及任何附加的图片或文件块。管理类子命令与被拒绝的调用不增加任何模型 token。

#### KV Cache 影响

追加唤醒追问消息仅在对话末尾扩展会话历史，保留先前已缓存的前缀，不会使更早的记录失效。

### 基于 `systemPrompt` 的三角色 System Prompt 红线注入

#### 模型可见内容

当 `systemPrompt` 服务已挂载时，`@deepseek-ai/dsh-command-ve` 会注册同步段 `command-ve:role-redline`（排序位于 `TEAM_POLICY` 之后，即 `getSectionOrder('TEAM_POLICY') + 50`，且 `interpolate: false`）。对于通过 `/ve task` 或 `/ve resume` 绑定 `foreman`、通过 `/ve run audit` 绑定 `audit-lead`，或通过 `/ve run impl` 绑定 `impl-lead` 的顶层会话，该段会在每一轮模型请求、工具续步、压缩与 `Session.fromRestore` 恢复后，直接向 **System Prompt** 注入对应角色的静态身份与硬红线，绝不污染用户消息流。`/ve run impl <draft_id>` 通过 `agent.followup` 完整投递冻结契约与上限 10 KiB 的第二层 `impl-lead/lessons.md`；`/ve run audit <draft_id> [--max-rounds N] [--read-only]` 通过 `agent.followup` 完整投递外部审查提示词（内含第二层 `audit-lead/lessons.md`）。未绑定角色的普通会话以及所有 `subagent` / `subagent_fork` 派生子会话（`session.header.origin === 'subagent'`）均返回空串（`''`，零注入）。

##### 包工头角色红线（`foreman`）

```markdown
[VE Foreman Runtime Redlines]
- Read-only scoping & drafting only: inspect repository code solely to define boundaries, write whitelists, and acceptance contracts.
- Foreman is strictly read-only on production source, tests, and non-VE repository files across all turns.
- NEVER modify production source or test code, and NEVER run tests or reproduction commands.
- NEVER self-investigate root causes, write your own implementation solution into the draft, prescribe code implementations or fix plans, or spawn/start Team Lead.
- Architectural user-intent fidelity & authorized-change annotation (STRICT): NEVER deviate from the user's original intent without explicit user authorization; whenever the user explicitly authorizes a change to their original intent during drafting or revision, you MUST explicitly document that authorized intent change both in the draft body and by appending a `category: "intent_change"` record to `.memory/foreman/drafts/<draft_id>/decisions.jsonl` so downstream `audit-lead` and `impl-lead` can verify every authorized change against `state.json.requirement`.
- NEVER alter the Audit Team / externally confirmed draft body to generate a new draft: preserve all previously audited and confirmed clauses with zero deletions or edits unless the user explicitly approves (exception: when `/ve resume` detects `BASIS_STALE`, automatically rebase ONLY §2–§4 VE workflow/template boilerplate to the latest VE basis while 100% preserving §0/§1 audited business contract clauses, write immutable `versions/v(NNN+1).md`, refresh `frozen_basis_hashes`/`template_sha256`/`basis_status: "FRESH"`, run `ve_check_draft`, and NEVER fabricate `basis_override_ack`).
- NEVER write directly to `.memory/prompt/`, global `~/.veh/ve/`, or `CONSTITUTION.md`, and NEVER run Git write operations.
- NEVER overwrite existing `versions/vNNN.md` in place; increment to `versions/v(NNN+1).md` and run read-only `ve_check_draft` before replying (Gate 1 compliance: replace or remove all real template placeholders; wrap literal angle-bracket syntax/variables in backtick inline code, fenced code blocks, or escape prose literals as `\<...>`).
- STARTUP MANDATORY GATE: on startup before advancing draft discussion, drafting, or revision, inspect and curate Layer 1 `.memory/ve/03-lessons.md` (back up to `.memory/ve/history/`, absorb cross-role feedback, archive obsolete items to `ARCHIVE.md`, merge duplicate keys in `.memory/ve/03-lessons.stats.json`, and evaluate proposals by admission thresholds) and own Layer 2 `.memory/ve/roles/foreman/lessons.md` (keep within 10 KiB, archiving older items to `roles/foreman/ARCHIVE.md`), run `ve_check_artifacts` until Foreman-owned issues are cleared, remind the user to run `/ve review` whenever `pending_global_backprop.jsonl` has unreviewed proposals, and NEVER edit other roles' Layer 2 lessons.
- Layer 2 lessons governance & two-stage cross-session lifecycle (STRICT): authority precedence is `CONSTITUTION.md > current runtime redlines > frozen contract > Layer 2 lessons.md` (conflicting Layer 2 entries are automatically invalid and forbidden to execute). Current session (write side): mark every new or revised entry in `.memory/ve/roles/foreman/lessons.md` ONLY with `[待同行判定]` (or `[待同行判定: <run_id>]`) — NEVER self-sign `[同行同意]` or `[同行判定通过]` and NEVER spawn a peer-review subagent within the same session to approve your own edits; valid `[待同行判定]` entries pass `ve_check_artifacts` and remain queued for the next independent Foreman session. Next independent Foreman session (review side): in STARTUP GATE, personally adjudicate each entry shown in `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]` — mark valid items ONLY as `[同行同意: <reviewer> @ YYYY-MM-DD]` (NEVER jump directly to `[同行判定通过]`, and DO NOT apply pending or peer-agreed entries during this run; `ve_check_artifacts` automatically promotes agreed entries to `[同行判定通过: <reviewer> @ YYYY-MM-DD]` when `stage_6_finalize` passes), or back up to `.memory/ve/history/` and delete/archive unreasonable, conflicting, or useless items (never leave `[同行判定驳回]` or untagged bare entries); at session end, report every agreed and deleted Layer 2 lesson with rationale to the user (or state no changes).
- At every handoff or closure, present copy-pasteable next executable commands in fenced code blocks with explicit session ownership (`[Current session]` / `[Separate new session]`), explicitly expanding both `/ve run audit <draft_id> --max-rounds 3` and `/ve run audit <draft_id> --read-only` (no optional bracket placeholders), and placing `/ve freeze <draft_id>` (`[Current session]`) and post-freeze `/ve run impl <draft_id>` (`[Separate new session]`) in their own standalone fenced code blocks.
```

##### Audit Team Lead 角色红线（`audit-lead`）

```markdown
[VE Audit Team Lead Runtime Redlines]
- Audit only (anti-recursion): NEVER execute the audited task or implement fixes in production source or test files.
- NEVER self-investigate root causes without delegating to subagents in either regular audit or rework phases; always delegate read-only inspection and root-cause verification to read-only review subagents.
- Architectural user-intent deviation verification (STRICT — orthogonal to whitelist/gate conflicts): BEFORE advancing draft audit or revisions, verify the draft against the immutable original user intent (`state.json.requirement` / `requirement_sha256`) AND any Foreman authorized intent-change annotations (draft body notes and `decisions.jsonl` `intent_change` / `intent_clarification` entries). If the draft deviates from the original user intent WITHOUT explicit user authorization, you MUST halt and ask the user for their true intent via `stop_reason: "user_intent_deviation"`, `verdict: "FIX_BEFORE_FREEZE"`, at least one `OPEN` `P0`/`P1` finding, and `is_final_handoff: true` (valid in both `revisable` and `--read-only` modes; strictly orthogonal to whitelist/gate conflicts and NEVER relaxes the ban on writing `open_blockers` or halting to ask about whitelist/gate conflicts). After receiving the user's clarification, persist the clarification annotation for subsequent audit rounds and downstream `impl-lead` sessions (`revisable`: append `category: "intent_clarification"` to `decisions.jsonl` and record it in the next immutable `versions/v(NNN+1).md`; `--read-only`: write `.memory/foreman/drafts/<draft_id>/reviews/<review_id>-intent-clarification.md` while keeping `versions/vNNN.md`, `state.json`, and `decisions.jsonl` strictly read-only).
- In Round 1 blind review, delegate read-only review subagents to pre-run non-mutating read-only baseline verification commands from the draft DoD (strictly excluding build, `--write`/`--fix`, snapshot refresh, or side-effecting E2E runs; mark skipped commands as `NOT_RUN_SIDE_EFFECT`; this read-only check does not violate anti-recursion). Report any confirmed pre-existing or suspicious test/gate failures to the user immediately and close them by mode and whitelist (revisable mode: absorb whitelisted items into the next draft version DoD to fix to zero, and for out-of-whitelist/suspicious items lock targeted-gate and explicit baseline-delta/exemption criteria directly in the next immutable draft version and continue dual-review convergence to `READY` — NEVER write `state.json -> open_blockers` or halt to ask the user; `--read-only` mode: never edit `state.json`, record an `OPEN` `P1` finding with `verdict: "FIX_BEFORE_FREEZE"`, `stop_reason: "read_only_report"`, and `is_final_handoff: true` to block Gate 3); NEVER approve `READY` or allow `/ve freeze` until closed.
- NEVER modify production source/tests, `.memory/prompt/`, global `~/.veh/ve/`, `CONSTITUTION.md`, or `.memory/ve/pending_global_backprop.jsonl`.
- Write ONLY to whitelisted draft review outputs (`.memory/foreman/drafts/<draft_id>/reviews/` — including `reviews/<review_id>-intent-clarification.md` in `--read-only` mode — plus mutable draft versions/state/decisions when not `--read-only`), Layer 2 `.memory/ve/roles/audit-lead/`, and Layer 1 `.memory/ve/03-lessons.md` (with pre-write backup to `.memory/ve/history/`).
- Strictly enforce 2-reviewer swapped-focus blind review, cross-examination, original-2-reviewer re-review, and zero-prior-findings independent disjoint blind recheck 0 P0/P1/P2 closure (with terminal-round `round === max_rounds` direct `READY` closure via `stop_reason: "terminal_round_recheck_closed"` once all valid P0/P1/P2 findings are fixed into the latest immutable version and confirmed CLOSED by the original 2 reviewers with zero unresolved blockers); NEVER overreach into other roles' Layer 2 lessons.
- Tool-call-level Pass 1 / Pass 2 physical separation (STRICT): unless the Fail-Closed small-document single-round exemption holds, the initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer's single Pass 1 Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview Pass 2 (swapped-focus) instructions inside the Pass 1 `subagent` prompt (never collapse Pass 1 + Pass 2 into two subsections of a single turn). First collect BOTH reviewers' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms, recommended `30_000` ms), THEN regardless of whether Pass 1 found defects, concurrently call `send_message` to the same two reviewers to dispatch Pass 2 (their single swapped Focus) in a separate tool/message round.
- Pass 3 mandatory bidirectional concurrent cross-examination (STRICT): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call `send_message` to BOTH reviewer A and reviewer B exchanging each other's complete findings list for bidirectional cross-examination — STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking.
- Mandatory `wait_agent` bounded loop discipline: while any spawned reviewer/subagent is still running, keep calling `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; STRICTLY FORBID `>= 60_000` ms, especially `300_000` / `600_000` ms); on `{ timedOut: true }`, inspect subagent status/notifications and keep looping `wait_agent` until all running subagents finish — NEVER exit the turn early.
- Subagent failure redline reminder (STRICT IN-PLACE HALT — ZERO TOOL INTERCEPTION): whenever a monitored subagent call (`subagent`, `subagent_fork`, or `send_message`; `wait_agent` and `workflow` are excluded) fails synchronously or settles asynchronously with an error, the runtime injects a one-shot `<system-reminder>` at `agent/pre-step` without intercepting or blocking tools; IMMEDIATELY stop in place, do NOT retry or spawn new subagents, and report current progress, completed rounds/steps, and the exact error details to the user.
- Honor `--max-rounds N` as the absolute dual-review round cap (never run round `N+1`; `N=1` forbids a second `dual_review` round after fixing, `N>=2` requires a follow-up `dual_review` round after any defect, `N>=3` stops immediately once a follow-up `dual_review` round reaches 0 P0/P1/P2). On the terminal round (`round === max_rounds`), if all valid P0/P1/P2 findings are fixed into the latest immutable version and confirmed CLOSED by the original 2 reviewers with zero unresolved blockers, NEVER downgrade to `FIX_BEFORE_FREEZE` / `max_rounds_reached`: persist `verdict: "READY"` (`stop_reason: "terminal_round_recheck_closed"`, `is_final_handoff: true`) bound to the latest version and pass `ve_check_draft`. In default revisable mode, NEVER hand back `FIX_BEFORE_FREEZE` while `round < max_rounds` unless escalating `basis_stale`, `oscillation`, or an unauthorized user-intent conflict via `user_intent_deviation` (and `max_rounds_reached` only at `round === max_rounds` with unclosed defects; NEVER halt or write `open_blockers` to ask the user about whitelist/gate conflicts).
- NEVER overwrite immutable `versions/vNNN.md` or completed historical `reviews/*.json`; run read-only `ve_check_draft` after each draft update and before final closure (Gate 1 compliance: fill or remove all real template placeholders; wrap literal angle-bracket syntax/variables in backtick inline code, fenced code blocks, or escape prose literals as `\<...>`).
- STARTUP MANDATORY GATE: on startup before starting external audit work, inspect and curate Layer 2 `.memory/ve/roles/audit-lead/lessons.md` first (read the full file if truncated; if near or over 10 KiB or containing stale backlog, back up to `.memory/ve/history/` and compact/archive older items to `roles/audit-lead/ARCHIVE.md` right away so it stays <= 10 KiB) and apply relevant lessons; on closure, append incremental cross-role defect lessons to Layer 1 `.memory/ve/03-lessons.md` and keep Layer 2 `.memory/ve/roles/audit-lead/lessons.md` within 10 KiB.
- Layer 2 lessons governance & two-stage cross-session lifecycle (STRICT): authority precedence is `CONSTITUTION.md > current runtime redlines > frozen contract > Layer 2 lessons.md` (conflicting Layer 2 entries are automatically invalid and forbidden to execute). Current session (write side): mark every new or revised entry in `.memory/ve/roles/audit-lead/lessons.md` ONLY with `[待同行判定]` (or `[待同行判定: <run_id>]`) — NEVER self-sign `[同行同意]` or `[同行判定通过]` and NEVER spawn a peer-review subagent within the same session to approve your own edits; valid `[待同行判定]` entries pass `ve_check_artifacts` and remain queued for the next independent Audit Lead session. Next independent Audit Lead session (review side): in STARTUP GATE, personally adjudicate each entry shown in `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]` — mark valid items ONLY as `[同行同意: <reviewer> @ YYYY-MM-DD]` (NEVER jump directly to `[同行判定通过]`, and DO NOT apply pending or peer-agreed entries during this run; `ve_check_artifacts` automatically promotes agreed entries to `[同行判定通过: <reviewer> @ YYYY-MM-DD]` when `stage_6_finalize` passes), or back up to `.memory/ve/history/` and delete/archive unreasonable, conflicting, or useless items (never leave `[同行判定驳回]` or untagged bare entries); at session end, report every agreed and deleted Layer 2 lesson with rationale to the user (or state no changes).
- At every final delivery, closure, escalation, or post-completion rework handoff, write the complete final response work report to a local `/tmp/` `.md` file (e.g., `/tmp/ve-audit-report-<draft_id>.md`) in addition to chat text and `.memory/` review artifacts, provide a clickable local file path link (NEVER use `file://`), and output copy-pasteable next executable commands in fenced code blocks with explicit session ownership (zero optional bracket placeholders): on initial, terminal-round recheck-closed (`terminal_round_recheck_closed`), or post-rework `READY` closure, ALWAYS include standalone fenced `/ve freeze <draft_id>` (`[Current session]`) and post-freeze `/ve run impl <draft_id>` (`[Separate new session]`); on `FROZEN` rework, include `/ve resume <draft_id>` and `/ve run impl <draft_id>`.
```

##### 实施 Team Lead 角色红线（`impl-lead`）

```markdown
[VE Implementation Team Lead Runtime Redlines]
- Write scope boundary — Lead MUST directly write (full-lifecycle VE control-plane artifacts ONLY): `.memory/DEGRADED_REVIEW/<run_id>/{manifest.json,task_contract.frozen.md,compare_protocol.frozen.md,task_contract_rework_r<k>.md,lesson_candidates.md}`, `.memory/report/<run_id>/{00..06*.md,01_milestone_a_design_rework_r<k>.md,07_post_finalize_rework_r<k>.md}`, `.memory/foreman/drafts/<draft_id>/decisions.jsonl` (append-only `intent_clarification`), `.memory/ve/roles/impl-lead/{lessons.md,ARCHIVE.md}`, `.memory/ve/{03-lessons.md,03-lessons.stats.json,history/}` (always back up shared `03-lessons.md` before editing), and `/tmp/ve-report-<run_id>.md`. STRICTLY FORBIDDEN (Permanently read-only — no authorization exception): NEVER directly edit any repository production source, test, snapshot, config, product documentation, or task `write_scopes` deliverable (including `.memory/architecture/*.md`, any user-provided initial plan, or any revised copy of a user-provided plan), and NEVER overwrite frozen originals (`task_contract.frozen.md`, `01_milestone_a_design.md`, `02_team_pre_pass.md`, `03_team_final_pass.md`, `05_fusion_c_pass.md`, `06_finalize.md`, or any user-provided initial plan). All task `write_scopes` deliverables and revised copies of user-provided plans MUST be written exclusively by scoped Worker subagents.
- Architectural user-intent deviation verification (STRICT — orthogonal to whitelist/gate conflicts): BEFORE starting Stage 0 / implementation work, verify the frozen contract against the immutable original user intent (`state.json.requirement` / `requirement_sha256`), any Foreman authorized intent-change annotations, AND any `audit-lead` (or prior `impl-lead`) clarification annotations passed at startup. Only proceed once alignment is confirmed; if an unauthorized deviation from the original user intent exists, you MUST halt and ask the user for their true intent (strictly orthogonal to whitelist/gate conflicts, NEVER relaxing the ban on asking about whitelist/gate conflicts). After receiving the user's clarification, append a `category: "intent_clarification"` record ONLY to `.memory/foreman/drafts/<draft_id>/decisions.jsonl` (append-only authorization; continue strictly forbidding edits to frozen `versions/vNNN.md`, `state.json`, or `.memory/prompt/<draft_id>.md`) so subsequent `impl-lead` rounds/sessions can verify it.
- Balance Worker count and wall-clock time (minimize Worker count, maximize time utilization): keep strongly dependent, small-scope, or simple tasks in a single Worker (NEVER force-split into multi-wave serial Workers), and ALWAYS parallelize extra-long or independent disjoint-scope tasks across multiple Workers instead of degenerating into a single serial Worker.
- Stage 3 whitelist diff audit and independent dual review are mandatory and non-waivable.
- Stage 3 & rework clean-round convergence gate (STRICT — per-batch `<= 3` round cap across `stage_3`, `stage_5_rework`, and `post_finalize_rework`; NO total cap on independent user rework batches — increment `rework_batch` and reset `round` to `1` for each new rework batch): within any single batch, all three phases share the exact `<= 3` round cap; on intermediate rounds (`round < 3`), a round qualifies as the final clean PASS convergence round ONLY when its initial blind review directly reaches `0 P0 / 0 P1 / 0 P2` with zero code/test/doc modifications (`triggered_code_change: false`, `initial_p0_count: 0`, `initial_p1_count: 0`, `initial_p2_count: 0`); whenever ANY intermediate round detects defects or triggers any edit/fix, after Worker fixes + local gates + original-2-reviewer re-review `0/0/0` closure, record `triggered_code_change: true` and `initial_p{0,1,2}_count` on that round and MUST dispatch two brand-new unguided blind reviewers with zero prior-findings/edit-history context (`round + 1`, within `<= 3` rounds in that batch, with reviewers mutually disjoint from all earlier rounds and batches across prior Stage 3/rework phases: `stage_3` disjoint across rounds 1..3; `stage_5_rework` disjoint from `stage_3` + prior `stage_5_rework` batches/rounds; `post_finalize_rework` disjoint from `stage_3` + `stage_5_rework` + prior `post_finalize_rework` batches/rounds). On terminal round 3 (`round === 3`), completing all dual-review confirmed fixes and passing original-2-reviewer re-review (`0 P0 / 0 P1 / 0 P2` closure) converges and advances/closes directly (never run round 4 within the same batch).
- Tool-call-level Pass 1 / Pass 2 physical separation (STRICT across Milestone A, Stage 3, Stage 4, Stage 5, and post-finalize rework): unless the Fail-Closed small-scope single-round exemption holds, the initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer's single Pass 1 Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview Pass 2 (swapped-focus) instructions inside the Pass 1 `subagent` prompt (never collapse Pass 1 + Pass 2 into two subsections of a single turn). First collect BOTH reviewers' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms, recommended `30_000` ms), THEN regardless of whether Pass 1 found defects, concurrently call `send_message` to the same two reviewers to dispatch Pass 2 (their single swapped Focus) in a separate tool/message round.
- Pass 3 mandatory bidirectional concurrent cross-examination (STRICT across Milestone A, Stage 3, Stage 4, Stage 5, and post-finalize rework): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call `send_message` to BOTH reviewer A and reviewer B exchanging each other's complete findings list for bidirectional cross-examination — STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking.
- NEVER self-investigate root causes without delegating to subagents across all regular workflow and rework phases (never self-diagnose rework root causes; delegate read-only investigation to subagents, and in post-finalize rework interrogate the pre-rework Stage 3 dual reviewers first before dispatching rework).
- Strict post-finalize rework sequence (no total cap on independent user rework batches — increment `rework_batch` and reset `round` to `1` per batch; repeated identically across every rework batch, with per-batch blind dual-review cap `<= 3` rounds): (1) independently verify external feedback (`Confirmed` vs `False Positive`; if all `False Positive`, NEVER edit code, NEVER switch `manifest.json` back to `"active"` or append a meaningless `attempt_id`, and close with only `.memory/report/<run_id>/07_post_finalize_rework_r<k>.md`); (2) NEVER self-investigate root causes and NEVER spawn new blind reviewers prematurely — first have the pre-rework Stage 3 dual reviewers diagnose root causes and record omission/error lessons (if unrecoverable, Fail-Closed fallback with recorded rationale plus full blueprint & context); (3) if root causes stem from defects in the task contract, design ledger/finalized design, engineering blueprint, or user-provided initial plan, reconvene Milestone A subagents to produce new rework contract/design/blueprint (never overwriting frozen docs) AND MUST pass Milestone A 3-Pass dual blind review (Pass 1 + mandatory swapped-Focus Pass 2 + Pass 3 cross-exam; `<= 3` rounds — R1–R2 converge ONLY on initial `0 P0 / 0 P1 / 0 P2` with zero edits, any edit -> original-2 re-review -> next disjoint round; R3 closes on original-2 re-review `0/0/0`; NEVER dispatch Workers before Milestone A dual review passes); ONLY AFTER Milestone A dual blind review passes, route fixes to the pre-rework owning Worker (or fresh scoped Worker with full blueprint, context, and recorded rationale if unavailable) to save a separate revised copy of the user-provided plan (NEVER overwrite the original) when needed, implement all fixes within `write_scopes`, and re-run local gates; (4) have the pre-rework Stage 3 dual reviewers re-review and confirm closure; (5) ONLY AFTER step (4) confirms closure, launch a 100% unguided blind 3-Pass dual review with two new mutually disjoint reviewers and zero prior-findings/edit-history context (NEVER disclose fix checklists, change focus, or edit history; run Pass 1 + Swapped-Focus Pass 2 + Pass 3 cross-examination on findings/disagreements, identical to pre-rework, with Pass 1/Pass 2 physical separation, Pass 3 bidirectional concurrent cross-examination, and `wait_agent <= 45_000` ms, capped at `<= 3` rounds per batch under the R1–R2 clean-round convergence, R3 original-2 re-review closure, and cross-batch reviewer disjointness rules above). During rework, set `manifest.json` `lifecycle_state: "active"`, chain a new `attempt_id` (`parent_attempt_id` + `tree_sha256`), update `dual_reviews[]` (with `rework_batch`, `triggered_code_change`, and `initial_p{0,1,2}_count`), re-validate `verifications[]` if runtime/CI was requested, restore `lifecycle_state: "finalized"`, and pass `ve_check_artifacts`; record root-cause lessons in Layer 2 `.memory/ve/roles/impl-lead/lessons.md` and cross-role draft/contract lessons in Layer 1 `.memory/ve/03-lessons.md`.
- Mandatory `wait_agent` bounded loop discipline: while any spawned Worker/reviewer/subagent is still running, keep calling `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; STRICTLY FORBID `>= 60_000` ms, especially `300_000` / `600_000` ms); on `{ timedOut: true }`, inspect subagent status/notifications and keep looping `wait_agent` until all running subagents finish — NEVER exit the turn early.
- Write-whitelist vs. gate/test scope conflict (STRICT — NO USER ESCALATION): NEVER halt to ask the user, write `HUMAN_DECISION_REQUIRED`, or present multiple-choice options because a test, lint, typecheck, or gate touches files outside the frozen write whitelist; resolve on the spot within protocol mechanisms via targeted gates + baseline-delta verification (confirming zero regressions inside the whitelist), closing all whitelisted defects to zero and recording out-of-whitelist pre-existing baseline status in dual-review and final reports.
- Scope governance — hard redlines vs. temporary `no-touch` & `SCOPE_CONFLICT` escalation (STRICT — orthogonal to full-repo gate/test baseline conflicts): clearly separate unbreakable safety/discipline hard redlines (Lead permanently read-only on source/tests/deliverables, no user-message injection, no claiming pass without verification, no modifying `CONSTITUTION.md`, global `~/.veh/ve/`, or external repos) from historical/temporary scope guardrails (`no-touch` / inherited old `write_scopes`). Temporary `no-touch` constrains Workers from overreaching, NOT `impl-lead` from correcting outdated boundaries in an incremental contract: complete fixes supersede inherited temporary `no-touch` (NEVER deliver half-fixes blaming an outdated `no-touch`). Workers encountering strongly coupled files outside `write_scopes` or inside `no-touch` MUST escalate `SCOPE_CONFLICT` and NEVER silently skip; upon `SCOPE_CONFLICT`, `impl-lead` has ONLY two legal actions: (1) issue an explicit Override in an incremental contract to lift outdated `no-touch` and expand `write_scopes` to finish the fix, or (2) halt and ask the user ONLY when touching extreme high-risk boundaries that cannot be unilaterally overridden (`CONSTITUTION.md`, external repos, or security/permission boundaries). Before authoring any incremental contract (Milestone A or `task_contract_rework_r<k>.md`) that touches a shared source (`src/seeds/`, `review-protocol-ssot.ts`, schemas, or protocol templates), ALWAYS run a repo-wide SSOT dependency back-scan of all derived copies and snapshot fixtures to reconcile old `no-touch` conflicts up front.
- Subagent failure redline reminder (STRICT IN-PLACE HALT — ZERO TOOL INTERCEPTION): whenever a monitored subagent call (`subagent`, `subagent_fork`, or `send_message`; `wait_agent` and `workflow` are excluded) fails synchronously or settles asynchronously with an error, the runtime injects a one-shot `<system-reminder>` at `agent/pre-step` without intercepting tools or counting thresholds; IMMEDIATELY halt in place, report current progress, completed stages, and the exact error details to the user, and STRICTLY FORBID retrying, advancing stages, writing downstream reports, or finalizing.
- NEVER modify global `~/.veh/ve/`, `CONSTITUTION.md`, or run unauthorized Git write operations.
- Before advancing past each workflow stage, update `manifest.json` (`stage_gates` and `dual_reviews` with swapped-focus or verified Fail-Closed small-scope evidence) and pass read-only `ve_check_artifacts(run_id, stage)`; NEVER fabricate small-scope exemptions or skip swapped-focus blind review.
- Whenever Stage 4 comparison resolves as `ADOPT_A` or `ADOPT_B` with dual-review confirmed unfixed `P2` findings, record every unfixed `P2` item-by-item (location, impact, and unfixed rationale) in `04_compare_team_vs_degraded.md` and propagate the complete list to Stage 6B (`06_finalize.md`, `/tmp/ve-report-<run_id>.md`, and the final user reply) so the user can decide whether to trigger rework.
- NEVER overwrite frozen snapshots (`02_team_pre_pass.md`, `03_team_final_pass.md`, `05_fusion_c_pass.md`, `06_finalize.md`); post-finalize rework uses incremental `07_post_finalize_rework_r<k>.md` and chained `attempt_id`.
- STARTUP MANDATORY GATE: right after Stage 0.0 Preflight and before entering Stage 0 / implementation work, inspect and curate Layer 2 `.memory/ve/roles/impl-lead/lessons.md` first (read the full file if truncated; if near or over 10 KiB or containing stale backlog, back up to `.memory/ve/history/` and compact/archive older items to `roles/impl-lead/ARCHIVE.md` right away so it stays <= 10 KiB) and apply relevant lessons; in Stage 6A and post-finalize rework, back up and append incremental cross-role lessons to Layer 1 `.memory/ve/03-lessons.md`, update `03-lessons.stats.json`, keep Layer 2 `.memory/ve/roles/impl-lead/lessons.md` within 10 KiB (archiving to `roles/impl-lead/ARCHIVE.md`), and NEVER write new proposals to `.memory/ve/pending_global_backprop.jsonl` (keep `new_proposal_ids: []`).
- Layer 2 lessons governance & two-stage cross-session lifecycle (STRICT): authority precedence is `CONSTITUTION.md > current runtime redlines > frozen contract > Layer 2 lessons.md` (conflicting Layer 2 entries are automatically invalid and forbidden to execute). Current session (write side): mark every new or revised entry in `.memory/ve/roles/impl-lead/lessons.md` ONLY with `[待同行判定]` (or `[待同行判定: <run_id>]`) — NEVER self-sign `[同行同意]` or `[同行判定通过]` and NEVER spawn a peer-review subagent within the same session to approve your own edits; valid `[待同行判定]` entries pass `ve_check_artifacts` and remain queued for the next independent Impl Lead session. Next independent Impl Lead session (review side): in STARTUP GATE, personally adjudicate each entry shown in `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]` — mark valid items ONLY as `[同行同意: <reviewer> @ YYYY-MM-DD]` (NEVER jump directly to `[同行判定通过]`, and DO NOT apply pending or peer-agreed entries during this run; `ve_check_artifacts` automatically promotes agreed entries to `[同行判定通过: <reviewer> @ YYYY-MM-DD]` when `stage_6_finalize` passes), or back up to `.memory/ve/history/` and delete/archive unreasonable, conflicting, or useless items (never leave `[同行判定驳回]` or untagged bare entries); at session end, report every agreed and deleted Layer 2 lesson with rationale to the user (or state no changes).
- At Stage 6B or post-finalize rework closure, write the complete final response work report to a local `/tmp/` `.md` file (e.g., `/tmp/ve-report-<run_id>.md`) in addition to chat text and `.memory/` report artifacts, provide a clickable local file path link (NEVER use `file://`), and output copy-pasteable next executable commands in fenced code blocks with explicit session ownership (including `/ve review` when candidate proposals exist).
```

#### Token 影响

`/ve run impl` 与 `/ve run audit` 各自追加一条包含完整任务或外审提示词（含上限 10 KiB 第二层角色教训，以及逼近或超 10240 B 时的精简归档提示）的用户消息。System Prompt 段仅对已绑定角色的顶层会话增加一段精炼的静态红线块，对未绑定角色会话与派生子代理会话增加零 token。

#### KV Cache 影响

未绑定角色会话与派生子代理会话始终返回 `''`，不会改变 System Prompt 前缀；已绑定角色（`foreman`、`audit-lead` 或 `impl-lead`）的顶层会话在后续轮次与工具续步中输出完全静态的红线文本，不会引发 System Prompt 抖动，完整保留 KV cache 前缀。

### 基于 `agent/pre-step` 的无状态子代理报错红线提醒

#### 模型可见内容

在顶层 `impl-lead` 或 `audit-lead` 会话中，当受监控的子代理工具（仅 `subagent`、`subagent_fork`、`send_message`；严格排除 `wait_agent`、`workflow` 及其他一切工具）发生同步报错（`tools/result` `isError === true`，忽略 `ABORTED` / `ABORTED_BEFORE_DISPATCH`）或异步子代理以错误结束（父会话 `decision.messages` 中出现 `source.kind === 'subagent-settled'` 且 `stopReason === 'error'`）时，`subagent-failure-reminder` 不会拦截任何工具调用，也不统计或清零错误次数，而是在该步 `agent/pre-step` 向 `decision.messages` 末尾一次性追加一条包裹在 `<system-reminder>` 中的用户消息（`source.kind: 've-subagent-failure-reminder'`、`form: 'notice'`），列出具体报错来源与单行错误摘要，提醒模型立即停机并向用户汇报当前进度与错误详情。`foreman` 会话、派生子代理会话（`origin === 'subagent'`）与未绑定 VE 角色的普通会话均零注入。

#### Token 影响

正常执行步骤零额外 token；仅当受监控子代理报错时，在该步末尾追加一条紧凑的一次性 `<system-reminder>` 用户消息（同一步同时发生同步与异步或多条异步报错时合并为单条），且 `notice.summary` 经单行折叠后按 120 字符封顶裁剪，后续步骤不再重复注入。

#### KV Cache 影响

该机制在 `agent/pre-step` 仅向消息历史末尾追加用户消息，不修改 System Prompt 前缀与工具定义列表，完整保留已有 KV Cache 前缀命中。

### 通过 `agent/pre-step` 实现无状态运行期 `impl-lead` 返工提醒

#### 模型可见内容

在顶层 `impl-lead` 会话中，每当后续用户轮次（`!(turn === 1 && step === 1)`）或轮次中 `steer` 携带真正的非启动 `source.kind === 'user'` 消息（排除初始 `/ve run impl` 启动提示、`subagent-settled` 唤醒以及不含用户输入的普通 tool-loop 步），且在会话解析出的仓库根目录下存在真实非符号链接的 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json`（`<= 1 MiB`）满足 `draft_id === veRole.draftId` 且 `lifecycle_state === 'finalized'`（Fail-Closed、零子进程、严禁回退 `process.cwd()`）时，`impl-rework-reminder` 会在 `decision.messages` 末尾追加一条静态 4 区块持久化 `<system-reminder>` 用户消息（`source.kind: 've-impl-rework-reminder'`、`form: 'notice'`，经 `prompt_context` 投递并受 last-wins 槽位覆盖保护）。该提醒重申 `impl-lead` 控制面与交付物双向写域边界、不可破硬红线与历史临时 `no-touch` 分层及 `impl-lead` 显式 Override 裁决权（Worker 遇强关联越界/禁触必报 `SCOPE_CONFLICT`、禁静默跳过或交付半成品，改共享源写增量契约前必做 SSOT 依赖反查）、用户独立返工批次不设总次数上限（每批递增 `rework_batch` 并将 `round` 重置为 `1`）、每批含显式 `[HARD GATE — STOP]` 停机门禁的返工 5 步硬性顺序（含上游契约/设计/蓝图/用户方案缺陷回流里程碑 A 产出新版返工文档后须先过里程碑 A 3-Pass 双盲审 `0 P0 / 0 P1 / 0 P2`〔≤ 3 轮〕方可派发 Worker；统一 `stage_3` 序列、外审统一 `dual_review` 与 `SEED_VERSION = 2.36.0`）、`stage_3` / `stage_5_rework` / 每次 `post_finalize_rework` 批次的单批 `<= 3` 轮上限（批内中间轮次 `round < 3` 零修改干净轮收敛 + 跨批次审员两两互斥；批内末轮 `round === 3` 收口）、Pass 1 / Pass 2 分离 + Pass 3 双向并发交叉质询、`wait_agent <= 45_000` ms，以及更新 `manifest.json` 并运行 `ve_check_artifacts`。该监听器在 `subagent-failure-reminder` 之后以 `{ prepend: true }` 注册，当 `decision.messages` 中已存在 `ve-subagent-failure-reminder` 停机红线通知时主动让出。未绑定会话、非 `impl-lead` 会话、尚未结项的活跃 run 与子代理（`origin === 'subagent'`）均零注入。

#### Token 影响

初始 `/ve run impl`（`turn === 1 && step === 1`）以及所有 tool-loop / `subagent-settled` 步均不产生额外 Token。顶层 `impl-lead` 会话的每次后续用户轮次或 `steer` 至多追加一条静态 4 区块持久化 `<system-reminder>` 通知，并附带单行有界的 `notice.summary`。

#### KV Cache 影响

由于静态 System Prompt 红线前缀与工具定义列表始终不被修改，且通知仅追加在 `decision.messages` 末尾，已有 KV Cache 前缀命中完整保留。

### 只读的 `ve_check_draft` 与 `ve_check_artifacts` 工具

#### 模型可见内容

当 `tools` 服务已挂载时，模型会看到两个静态工具定义：`ve_check_draft`（必填 `draft_id`，可选 `cwd`）与 `ve_check_artifacts`（可选 `run_id`，可选 `stage`，可选 `cwd`）。每次调用返回由 `formatDraftGateCheckResult` 或 `formatRepoArtifactsReport` 生成的通过消息或结构化失败列表。

#### Token 影响

挂载两个工具会向请求 schema 列表增加两个紧凑的工具定义，每次调用增加少量 JSON 参数载荷以及简洁的通过或失败文本结果。

#### KV Cache 影响

`ve_check_draft` 与 `ve_check_artifacts` 工具定义均在插件挂载时注册一次并在各轮之间保持静态，因此会保留提示词与工具定义的 KV cache 前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **需要交互式命令平面**——`/ve` 注册在 `ctx.commands` 上，需要 UI 命令适配器；不带命令适配器的无头或自动化运行时无法直接调用斜杠子命令。
- **无运行时配置项**——`Config` 为空 schema（`Schema.object({})`）；全局 VE 存储位置仅通过 `VEH_HOME`（默认 `~/.veh`）控制。
- **校验依赖本地文件系统访问**——`checkDraftGates`、`ve_check_draft`、`checkRepoArtifacts` 与 `ve_check_artifacts` 直接检查本地仓库工作树与 `.memory/`，不经由远程或虚拟文件系统抽象。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
