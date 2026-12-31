# VoiceEdge Harness

[English](README.md) | 中文

VoiceEdge Harness（`veh`）是基于上游 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`，原由 [DeepSeek AI](https://deepseek.com) 开发）的开源 fork。

它继承了**一切皆插件**的架构，由 [Cordis](https://github.com/cordiverse/cordis) 驱动，其设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)。

上游文档：[https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## 开发者预览

VoiceEdge Harness 与上游 DeepSeek Harness 均处于 _开发者预览_ 阶段，正在快速迭代。**未来将出现破坏兼容性的变更。**

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

## 与上游 DeepSeek Harness 的区别

相对上游 DeepSeek Harness，VoiceEdge Harness 新增了 4 个工作区包以及运行时、Desktop、团队协作与 UI 增强：

| 包名 | 路径 | 职责 |
| --- | --- | --- |
| `@deepseek-ai/dsh-veh-home` | `packages/util/veh-home/` | 解析独立的 `VEH_HOME` 路径，默认指向 `~/.veh` 且绝不回退至 `DSH_HOME`。 |
| `@deepseek-ai/dsh-voice-edge` | [`packages/host/voice-edge/`](packages/host/voice-edge/README.zh.md) | 提供 `/api/voice-edge` HTTP 桥接（`/session/bind`、`/event`、`/tool/execute`）、出站品牌重写（`brand.ts`）与 `--import ./packages/host/voice-edge/src/register.ts` 运行时拦截器。 |
| `@deepseek-ai/dsh-client-ui-voice-edge` | [`packages/client/ui-voice-edge/`](packages/client/ui-voice-edge/README.zh.md) | 在 Web 聊天视图中只读渲染 `voice-edge/*` 镜像会话事件。 |
| `@deepseek-ai/dsh-command-ve` | `packages/host/command-ve/` | 提供挂载于 `packages/bundle/web-app/cordis.patch.yml` 的 `/ve` 斜杠命令与双层反向传播工程工作流插件。 |

- **VEH 运行时拦截器与环境隔离**：通过 `--import ./packages/host/voice-edge/src/register.ts` 预加载，将运行时状态隔离到 `~/.veh`（`VEH_HOME`），完成首次从 `~/.dsh` 到 `~/.veh` 的迁移并执行出站品牌重写。
- **Desktop VEH 构建插件与打包发布工具**：新增 `apps/desktop/scripts/plugins/veh-build-plugin.mjs`、Desktop 运行时拦截器（`apps/desktop/src/veh-interceptor.ts` 与 `apps/desktop-host/src/veh-interceptor.ts`）、源码打包脚本（`pnpm run pack:source`）、发布脚本（`pnpm run release` 与 `pnpm run release:delete`）及 `.github/workflows/desktop-release.yml`。
- **Web/Desktop 智能体团队协作默认开启**：`packages/bundle/web-app/cordis.patch.yml` 覆写 `agent-team` 为 `defaultEnabled: true`（同时保留 `maxTasks: 256`），使交互式 GUI 新根会话开箱即用，而 Headless、SDK 与 ACP 仍保持显式开启（`defaultEnabled: false`）。
- **默认开启的 SQLite FTS 全文会话搜索与会话内匹配导航**：默认启用 SQLite FTS 全文检索（`openAt: first-search`、`journalMode: wal`），按 profile 将索引持久化至 `<profileHome>/cache/session-search-<profile>.sqlite`，提供 `session/searchEvents`、按来源（普通会话/Mirror）与工作区筛选、冷索引进度显示、搜索命中跳转高亮与会话内上一处/下一处匹配导航，并注册了 `voice-edge` Mirror 事件提取器。
- **统一只读会话预览与已归档会话预览**：新增 `session/preview` 与 `SessionPreviewOverlay` 只读弹窗（不恢复 Agent、不改动归档状态、支持分页与预览内搜索导航）；侧边栏点击已归档会话直接打开只读预览，并提供「取消归档并打开（Unarchive & open）」操作。
- **会话归档/删除并发状态机、级联删除与 UI 增强**：在 `AgentRegistry.dispose`、`WorkspaceRegistry.deleteSession` 与侧边栏删除菜单基础上，加固 `getSessionArchiveState` / `getSessionDeleteState` 删除墓碑保护、`ArchivedSessionGate` 祖先链拦截、`WorkspaceRegistry.deleteSession` 对 `subagent` 后代树的后序级联删除、排空屏障与崩溃恢复 `pendingSessionDeletes`，接入 Voice Edge Mirror 归档/删除生命周期，并包含空白会话斜杠命令卡片可见性修复、仅允许光栅图的内联 base64 图片渲染门控（拒绝 SVG）、`/ve` 命令卡片展示与产物路径直开。

## /ve 命令与工作流程

`@deepseek-ai/dsh-command-ve` 注册了 `/ve` 斜杠命令，用于将**包工头（Foreman）**多轮起草定稿与 **Team Lead** 工程执行及跨仓教训反传治理严格分离。

### 命令一览

| 命令 | 模式 | 用途 |
| --- | --- | --- |
| `/ve` | 只读（仓库） | 入口先同步全局 `$VEH_HOME/ve` 未修改种子，再输出当前 VE 状态快照（VEH Home、仓库根目录、种子版本、待处理日志、待审/延期提案、活跃草稿）并附完整用法说明，不写 `.memory/`、不注册工作区、不触发模型调用。 |
| `/ve task [requirement]` | 包工头 | 不带 `requirement` 时进入待命接单模式先澄清需求、不提前建草稿；带 `requirement` 时在 `.memory/ve/drafts/<draft_id>/` 下创建持久化包工头草稿，落盘不可变 `versions/v001.md` 与 `state.json`。无条件注入启动期强制 Lessons 自检与前置消化门禁，完成治理后再推进草稿工作。 |
| `/ve resume <draft_id> [instruction]` | 包工头 | 恢复可变包工头草稿（手工编辑当前版本时自动捕获为 `versions/v(NNN+1).md`），并按可选的补充说明、任意格式本地评审文件（不要求格式）或附件推进草稿，必然唤醒包工头并强制注入启动期 Lessons 前置消化门禁（当检测到 `BASIS_STALE` 且无有效人类 `basis_override_ack` 时，自动触发 §2–§4 基线重定基、无需反问用户且 100% 保留 §0/§1；否则未提供 `instruction` 时由包工头提问等待用户补充；对已 `FROZEN` 定稿直接归档旧导出文件并派生新可变草稿，无需先运行 `/ve audit`）。 |
| `/ve audit <draft_id> [--max-rounds N] [--read-only]` | 审查（导出） | 仅用于可变草稿（拒绝已 `FROZEN` 定稿并指引改用 `/ve resume <draft_id> [instruction]`）：将绑定 `current_version_sha256` 的外部双盲审 Prompt（外审统一 `review_kind: "dual_review"`）导出至 `reviews/audit_prompt_vNNN.md` 供复制使用，不绑定会话角色也不触发模型调用。默认生成可修订迭代外审（`--max-rounds` 默认 `3`），强制约束启动期专属 Layer 2 `audit-lead` Lessons 前置消化及最终报告同步落盘 `/tmp/`，并支持正交的 `--read-only`（保持草稿版本、`state.json` 与 `decisions.jsonl` 严格只读）。 |
| `/ve check <draft_id>` | 只读（仓库） | 入口先同步全局 `$VEH_HOME/ve` 未修改种子，再无锁预检全部 7 项定稿门禁与 Draft Execution Guard，不写 `.memory/`、不注册工作区、不触发模型调用（底层 `checkDraftGates` 与 `ve_check_draft` 保持严格无锁零写盘）。 |
| `/ve close <draft_id>` | 关闭（草稿） | 将处于可变状态（`DRAFTING`、`WAITING_USER`、`EXTERNAL_REVIEW` 或 `READY_TO_FREEZE`）的草稿原子置为 `CLOSED` 终态并保留磁盘历史文件，不绑定会话角色也不触发模型调用；对终态（`FROZEN`、`SUPERSEDED`、`CLOSED`）、不存在、损坏、ID 错配或符号链接草稿以 Fail-Closed 方式拒绝且零写盘。 |
| `/ve freeze <draft_id>` | 定稿（导出） | 校验全部 7 项定稿门禁，剥离 `DRAFT_ONLY` 横幅、写入 `VE_FROZEN_PROOF` 元数据块，并将可复制的冻结 Team Lead 任务契约导出至 `.memory/ve/prompts/<draft_id>.md`，不绑定会话角色也不触发模型调用。 |
| `/ve run impl <draft_id>` | 实施 Team Lead | 校验 `<draft_id>` 已 `FROZEN` 且导出文件与 `FROZEN_PROOF` 哈希完整（拒绝在 `foreman` 或 `audit-lead` 会话原地执行且零写盘），写入持久化 `ve/role-assigned`（`impl-lead`），通过 `agent.followup` 完整投递冻结契约与第二层 `impl-lead/lessons.md`，并在 System Prompt 注入 `impl-lead` 硬红线（含启动期强制前置消化自身 Layer 2 Lessons、`wait_agent` 有界循环 `timeout_ms <= 45_000` ms、阶段 4 `ADOPT_A` / `ADOPT_B` 经双审确认未修复 `P2` 必记录并向用户汇报，以及最终回复作业报告同步写入 `/tmp/` 并给出可点击本地路径链接）。 |
| `/ve run audit <draft_id> [--max-rounds N] [--read-only]` | 外部 Audit Lead | 仅用于可变草稿（拒绝在 `foreman` 或 `impl-lead` 会话原地执行且零写盘）：生成外部审查 Prompt（默认可修订迭代且 `--max-rounds` 默认 `3`——终轮 `round === max_rounds` 修完当轮全部有效缺陷并经原 2 位审员复审全部关闭且无阻断时直接以 `verdict: "READY"` + `stop_reason: "terminal_round_recheck_closed"` 收口，`--read-only` 与之正交），写入持久化 `ve/role-assigned`（`audit-lead`），通过 `agent.followup` 完整投递外审提示词，并在 System Prompt 注入 `audit-lead` 硬红线（含启动期强制前置消化自身 Layer 2 Lessons、`wait_agent` 有界循环 `timeout_ms <= 45_000` ms、`READY` 独立围栏 `/ve freeze` + `/ve run impl` 及最终交付报告同步写入 `/tmp/` 并给出可点击本地路径链接）。 |
| `/ve review [--include-deferred]` | 治理 | 通过 Host Broker 汇总并审阅各已登记仓库中脱敏后的待审全局反传提案（可选包含已延后项）；非用户改动造成的产物校验告警不对用户展示，留待归属仓库下次包工头/Team Lead 自检修复。 |
| `/ve decide <prop_id> <merged_global\|local_only\|rejected\|deferred> [--next-review-at <ISO>] [note]` | 治理 | 通过四阶段事务日志对跨仓全局提案落盘裁决结果，并更新全局规则与统计（`deferred` 必须提供 `--next-review-at <ISO>`，其他裁决禁止携带该参数）。 |
| `/ve status` | 只读（仓库） | 入口先同步全局 `$VEH_HOME/ve` 未修改种子，再展示 VEH Home、仓库根目录、种子版本、待处理日志、待审/延期提案与活跃草稿快照，不写 `.memory/`、不注册工作区、不建草稿锁、不触发模型调用。 |

**前置种子同步与附件门控**：任意有效 `/ve` 命令入口在分发前均先通过 `ensureSeeds` 同步全局 `$VEH_HOME/ve` 下未修改的种子文件（含未手改的官方默认 `CONSTITUTION.md`；非法命令、角色冲突拦截与被附件门控拦截的调用会立即返回且零写盘，用户手改种子含自定义 `CONSTITUTION.md` 仍受 sidecar 保护）。仅 `task` 与 `resume` 允许携带附件；其余入口携带附件时将立即拒绝，不触发种子同步或模型调用。一级子命令、`/ve run` 二级目标（`i` → `impl`、`a` → `audit`）与 `/ve decide` 裁决值均支持唯一无歧义前缀缩写。

**只读自检工具（`ve_check_draft`、`ve_check_artifacts`）**：当 `tools` 服务已挂载时，`@deepseek-ai/dsh-command-ve` 会注册两项无锁、零写盘、并发安全的只读工具。`ve_check_draft` 与 `/ve check`、`/ve freeze` 共用单一真相源 `checkDraftGates`，供包工头在每轮回复前自检草稿门禁；`ve_check_artifacts` 对当前仓库内的 VE 产物（`.memory/ve/runs/<run_id>/manifest.json` 含存在性与终态状态机校验、`.memory/ve/lessons/pending_global_backprop.jsonl`、`.memory/ve/lessons/03-lessons.stats.json`、第二层 `.memory/ve/lessons/roles/**` 及 `.memory/ve/drafts/*/{state.json,reviews/*.json}`）执行逐级 `lstat` 防符号链接逃逸校验，严禁跨仓访问或触碰 `~/.veh/ve/`。

### 端到端工作流程

1. **包工头起草与不可变版本迭代**：使用 `/ve task [requirement]` 创建草稿（或不带参数运行 `/ve task` 先进入待命接单模式澄清范围），并通过 `/ve resume <draft_id> [instruction]` 多轮细化或取代定稿（当 `/ve resume` 检测到 `BASIS_STALE` 且无有效人类 `basis_override_ack` 时，包工头无需反问用户立即仅对 §2–§4 流程模板重定基并 100% 保留 §0/§1，写入 `versions/v(NNN+1).md`、刷新基线哈希与 `basis_status: "FRESH"` 并运行 `ve_check_draft`）。启动时包工头必须先自检并前置消化治理第一层 `.memory/ve/lessons/03-lessons.md`（含跨角色反馈与 `03-lessons.stats.json` 重复键）及自身第二层 `.memory/ve/lessons/roles/foreman/lessons.md`（写前备份至 `.memory/ve/lessons/history/`、归档旧项至 `ARCHIVE.md` 并运行 `ve_check_artifacts` 清零问题），再推进草稿工作。每次修订均递增落盘不可变 `versions/vNNN.md` 并更新 `state.json`；包工头可只读查码并在回复前调用 `ve_check_draft` 自检，严禁向用户问废话或显而易见的选择，严禁修改源码或运行测试，不得自查根因或将自己的方案写进草稿，也不得改变 Audit Team / 外审已确认的全部草稿正文来生成新草稿（未经用户明确批准/指示，零删改既有已审定条款，仅 §2–§4 `BASIS_STALE` 自动重定基为例外），并在草稿就绪后向用户展示 2 条显式外审命令（`/ve run audit <draft_id> --max-rounds 3` 与 `/ve run audit <draft_id> --read-only`）。
2. **可选外部双盲审查（仅限可变草稿，外审统一 `review_kind: "dual_review"`）**：既可在独立新会话中直接执行 `/ve run audit <draft_id> --max-rounds 3`（或 `/ve run audit <draft_id> --read-only`）启动外部 Audit Team Lead，也可执行 `/ve audit <draft_id> [--max-rounds N] [--read-only]` 仅将外审 Prompt 导出至 `reviews/audit_prompt_vNNN.md` 供手动复制。两命令默认均为可修订迭代外审（`--max-rounds` 默认 `3`），已移除 `--loop`，并支持正交的 `--read-only`（对草稿版本、`state.json` 与 `decisions.jsonl` 保持严格只读）。Audit Lead 启动时必须先自检并前置消化治理自身第二层 `.memory/ve/lessons/roles/audit-lead/lessons.md` 再开始审查，常规审查与返工全阶段严禁不调用子代理自行排查根因，派发审员后只要仍有运行中的子代理未完成必须以单次 `timeout_ms <= 45_000` ms（推荐 `30_000` ms，严禁 `>= 60_000` ms）持续循环调用 `wait_agent` 不得提前退出；首轮盲审须委派只读审查子代理预跑草稿 DoD 中无写副作用的只读基线门禁（严禁运行 `build`/`--write`/`--fix`/快照刷新或写副产物 E2E，跳过项标 `NOT_RUN_SIDE_EFFECT`），检出既有/可疑失败第一时间上报用户并按模式与白名单分流闭环处置（未闭环严禁 `READY` / 冻结）；每轮双审先由 2 位不同 Focus 审员独立盲审、无论是否审出问题均强制交叉互换 Focus 再盲审一遍，审出问题或分歧时并发交叉盘问确认（任何采信问题必经 2 位审员同时检出或确认；可修订循环模式下确定后修复、调用原 2 位审员复审闭环，在 `round < max_rounds` 时再强制进下一轮全新互斥盲审员 + 零历史问题上下文盲审（含互换 Focus）直至初审无缺陷未触发修改收敛，而在终轮 `round === max_rounds` 修完当轮全部有效缺陷并经原 2 位审员复审全部关闭且无阻断时直接以 `verdict: "READY"` + `stop_reason: "terminal_round_recheck_closed"` 收口、严禁回退 `FIX_BEFORE_FREEZE` / `max_rounds_reached`，并在 `READY` 收口时以独立围栏代码块显式给出可直接复制的 `/ve freeze <draft_id>`（`[当前会话]`）及定稿后新会话 `/ve run impl <draft_id>`（`[独立新会话]`）命令）。最终审查交付时，Audit Lead 还须同步将完整报告写入本地 `/tmp/` `.md` 文件（如 `/tmp/ve-audit-report-<draft_id>.md`）并提供可点击本地路径链接（严禁使用 `file://`）。随后用户以可选补充说明、任意格式本地评审文件或附件执行 `/ve resume <draft_id> [instruction]` 必然唤醒包工头读取并处理修订。
3. **7 项定稿门禁、关闭草稿与冻结导出**：若需放弃未定稿的可变草稿，可执行 `/ve close <draft_id>` 将其原子置为 `CLOSED` 终态并保留磁盘历史文件。否则先用 `/ve check <draft_id>` 核验全部 7 项定稿门禁与 Draft Execution Guard，再执行 `/ve freeze <draft_id>` 将可复制的冻结契约导出至 `.memory/ve/prompts/<draft_id>.md`（旧版冻结契约归档至 `.memory/ve/prompts/archive/`）。全部 7 项门禁依次校验：（1）零未解析 `<...>` 占位符；（2）零 `open_blockers`；（3）审查记录 Schema 合法、零 `NEEDS_RECONFIRM` 且全部 P0/P1 已关闭；（4）核心章节完备（目标、非目标、白名单、Oracle、DoD）；（5）`effective_lessons_sha256` 与 `template_sha256` 有效；（6）草稿正文哈希与 `state.current_version_sha256` 一致；（7）基线新鲜度校验（`BASIS_STALE` 须由人类显式确认 `basis_override_ack`）。
4. **Team Lead 阶段 0–6B 编排与 A/B 对比**：开启独立新会话并执行 `/ve run impl <draft_id>`（或将 `.memory/ve/prompts/<draft_id>.md` 复制至新会话）启动实施 Team Lead。启动时 Team Lead 必须先自检并前置消化治理自身第二层 `.memory/ve/lessons/roles/impl-lead/lessons.md` 再进入阶段 0 执行，派发子代理后只要仍有运行中的子代理未完成必须以单次 `timeout_ms <= 45_000` ms（推荐 `30_000` ms，严禁 `>= 60_000` ms）持续循环调用 `wait_agent` 不得提前退出，依次执行阶段 0.0 Preflight（校验 `DRAFT_NOT_FROZEN`、`PROMPT_NOT_FROZEN` 与 `TEAM_MODE_REQUIRED`）、里程碑 A 设计（总上限固定 ≤ 3 轮对齐 `audit --max-rounds 3` 且无里程碑 A `HUMAN_DECISION_REQUIRED` 熔断；遵循「Worker 数量最小化、时间利用最大化」双目标原则：强依赖、小范围或简单任务仍须用同一个 Worker、不能强拆，超长任务及互斥写域并行任务必须用多个 Worker 并行）与里程碑 B 并行 Worker 实施（完整 5 步强闭环：首轮各自 Focus 独立盲审 → 强制互换 Focus 再盲审 → 交叉盘问确认 → Worker 修复 → 原 2 位审员复审 → 触发修改后强制进下一轮全新互斥盲审员 + 零历史问题上下文盲审直至初审无缺陷未触发修改或第 3 轮复审完结）、阶段 3 本地静态与测试门禁（统一单一 `stage_3` 序列，≤ 3 轮，初审无缺陷零改码直接收敛）、阶段 4 在 `/tmp` 隔离沙箱内执行只读 `degraded-solo` A/B 对比（首轮独立盲审 → 强制互换 Focus 再盲审 → 审出问题/分歧交叉盘问；当裁决为 `ADOPT_A` 或 `ADOPT_B` 且存在经双审确认的未修复 `P2` 问题时，必须逐条写入 `04_compare_team_vs_degraded.md` 并透传至阶段 6B 的 `06_finalize.md`、`/tmp/ve-report-<run_id>.md` 及最终用户回复供用户决定是否返工）、可选阶段 5 零继承融合/返工复验，以及阶段 6A/6B 收口（`06_finalize.md` 与 `.memory/ve/runs/<run_id>/manifest.json`），并在初始化后与收口前调用 `ve_check_artifacts` 当场修复全部校验问题。阶段 6B 结项回复（及结项后返工收口）时，Team Lead 须同步将完整最终回复作业报告写入本地 `/tmp/` `.md` 文件（如 `/tmp/ve-report-<run_id>.md`）并提供可点击本地路径链接（严禁使用 `file://`）。
5. **跨仓全局反传治理**：运行 `/ve review [--include-deferred]` 审阅各登记仓库提交的脱敏全局教训提案，随后使用 `/ve decide` 裁决。Host Broker 通过四阶段 `decision_journal.jsonl` 事务日志幂等落盘，并按 `run_id` 幂等汇总全局 `03-lessons.stats.json`。非用户改动造成的校验告警不会在 `/ve review` 向用户展示，而是留待归属仓库下次 `/ve task`、`/ve resume` 或 Team Lead 运行时在内部上下文中发现并当场修复。

### 核心安全约束

- **人类独占宪法（`~/.veh/ve/CONSTITUTION.md`）**：任何 Agent、包工头或 Team Lead 严禁修改（`pending_global_backprop.jsonl` 亦硬拒指向本文件的提案）；Host `ensureSeeds` 经 `meta.json` 跟踪并仅对未手改的官方默认版执行无损自动升级，用户手改内容通过 `.seed-vX.Y.Z.md` sidecar 无损保留。本文件固化 8 条不可削弱底线（包工头严禁启动 Team Lead；Team Lead 严禁写入 `~/.veh/ve/`；`.memory/ve/prompts/` 仅存冻结交付物；Git 零污染；Lead 对源码与测试永久只读并执行全量白名单 Diff 终审；阶段 0.0 Team mode Preflight 不可跳过；`degraded-solo` 严格限定于 `/tmp` 沙箱且禁用派生代理与 Team 工具；融合产物 C 零继承）。
- **两层 VE 教训隔离与团队 Lead 铁律**：第一层反向传播教训（`.memory/ve/lessons/03-lessons.md`、`03-lessons.stats.json`、`ARCHIVE.md`、`pending_global_backprop.jsonl` 与全局 `$VEH_HOME/ve/`）保持完整不变；第二层角色自治教训位于 `.memory/ve/lessons/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md}`，三角色各自完整自治（修订前备份至 `.memory/ve/lessons/history/`），严禁修改他角色的教训（跨角色反馈统一经 `.memory/ve/lessons/03-lessons.md` 传递），且三角色均须在启动期强制前置消化治理各自归属的教训后再进入主流程。所有团队 Lead 铁律（覆盖常规与返工全阶段）：严禁不调用子代理自行排查根因（严禁自行排查返工根因，返工须先质问原放行双审员）、严禁修改源码或测试（`CONSTITUTION.md` 第 5 条对源码与测试永久只读且无例外，仅受限 Worker 改码，阶段 3 全量白名单 Diff 与双审不可豁免）、区分不可破硬红线与历史临时 `no-touch` 护栏（修复完整性高于过时 `no-touch`，Worker 遇强关联越界/禁触必报 `SCOPE_CONFLICT` 禁静默跳过，`impl-lead` 在改共享源写增量契约前先做 SSOT 依赖反查并显式 Override 扩写域，或仅对极端高风险禁区停机问用户）、里程碑 A 遵循「Worker 数量最小化、时间利用最大化」双目标原则（强依赖、小范围或简单任务仍须用同一 Worker 不能强拆，超长任务及互斥写域并行任务必用多 Worker 并行），且结项后多轮返工均须严格重复同一硬闭环：严禁随意提前新开双盲审审员，先由返工前阶段 3 原双审子代理查根因并记遗漏/错误教训；若根因涉任务契约、设计账本/定稿设计、施工蓝图或用户最初方案缺陷须先召回里程碑 A 子代理们重讨论生成新返工文档且修复用户最初方案另存一版严禁覆盖原文件，且必须先走完里程碑 A 双盲审（`<= 3` 轮，第 1/2 轮触发修改经原审员复审后仍须进下一轮换新审员双审）才允许派发 Worker 施工；再优先回到原实施 Worker 修复并重过本地门禁，经返工前阶段 3 原双审子代理复审确认修复闭环后，方可开 100% 无引导全新互斥盲审员 + 零历史问题上下文盲审（用户独立返工批次数经 `rework_batch` 解耦不设上限、单批内 `<= 3` 轮；`ve-impl-rework-reminder` 仅在匹配 `draft_id` 且 `lifecycle_state === 'finalized'` 时注入）完整执行与返工前一致的 Pass 1 + Swapped-Focus Pass 2 + Pass 3 交叉质询（严禁透露修复清单与改动重点），确需新开子代理须提供完整设计蓝图与完整上下文（详见 [command-ve README](packages/host/command-ve/README.zh.md)）。
- **三角色 System Prompt 运行时红线注入**：通过 `/ve task` 或 `/ve resume`（`foreman`）、`/ve run audit`（`audit-lead`）以及 `/ve run impl`（`impl-lead`）绑定顶层会话后，系统持久化记录 `ve/role-assigned` 并在每轮模型请求、压缩与恢复时通过 `systemPrompt` 段直接向 **System Prompt** 注入对应角色的身份与硬红线，零用户消息污染、具备三向零写盘角色冲突守卫，且对 `subagent` / `subagent_fork` 派生子代理严格隔离。
- **Draft Execution Guard**：每份草稿顶部强制注入 `DRAFT_ONLY / NOT_FROZEN` 警示头，Team Lead 阶段 0.0 在创建任何 run 目录前均校验草稿警示头已移除且 `VE_FROZEN_PROOF` 的 SHA-256 与磁盘冻结状态一致。
- **`.memory/` 严禁 Git 暂存与提交**：所有 `.memory/` 目录均为本地工作流产物，严禁执行 `git add` 或 `git commit`。
- **全局提案脱敏与幂等崩溃恢复**：`pending_global_backprop.jsonl` 中的跨仓全局提案均经脱敏且单条不超过 600 字节；`/ve decide` 通过四阶段 `decision_journal.jsonl` 事务日志保障幂等崩溃恢复。

### 关键产物路径

| 路径 | 职责 |
| --- | --- |
| `~/.veh/ve/` | 全局 VE 根目录，存放人类独占的 `CONSTITUTION.md`、内置种子规则（`00-kickoff.md`–`04-compare-backprop.md`、`ARCHIVE.md`、`templates/`）、`workspaces.json`、`03-lessons.stats.json`、`reviewed_proposals.jsonl`、`deferred_proposals.jsonl` 与 `decision_journal.jsonl`。 |
| `.memory/ve/drafts/<draft_id>/` | 持久化包工头草稿目录，存放 `state.json`、不可变 `versions/vNNN.md` 以及外部审查 Prompt 与记录。 |
| `.memory/ve/prompts/` | 仅由 `/ve freeze <draft_id>` 导出的冻结 Team Lead 任务契约（`<draft_id>.md`），被替代的历史契约归档于 `.memory/ve/prompts/archive/`。 |
| `.memory/ve/runs/<run_id>/` | 单次 Team Lead 运行的统一证据账本（`00_workflow_patch.md`–`06_finalize.md`）、必需 Schema v2 `manifest.json`（整数 `schema_version: 2`、四维状态、attempts/comparisons/verifications、`applied_lessons`）、冻结的 `task_contract.frozen.md` / `compare_protocol.frozen.md`、`degraded_review.md` 与 `lesson_candidates.md`。 |
| `.memory/ve/lessons/` | 仓库本地 VE 教训（`03-lessons.md`、`03-lessons.stats.json`、`ARCHIVE.md`、`history/`、第二层 `roles/`）与等待 `/ve review`、`/ve decide` 审理的 `pending_global_backprop.jsonl` 队列。 |
| `/tmp/` | 阶段 4 `degraded-solo` A/B 对比运行的隔离沙箱、同步落盘的 Team Lead 最终回复作业报告（`/tmp/ve-report-<run_id>.md`、`/tmp/ve-audit-report-<draft_id>.md`），以及可选落盘的长 `/ve task` 命令临时文件，确保真实仓库零污染。 |

<a id="run"></a>

## 运行

<a id="run-from-source"></a>

### 从源码运行

从仓库源码构建并运行 VoiceEdge Harness：

```sh
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` 会准备仓库产物。`pnpm dsh web` 会直接使用这些已构建产物在 `http://127.0.0.1:3080` 启动 Web UI（不会重新构建），本机启动时自动用默认浏览器打开页面（通过 SSH 启动时只打印宿主机 URL；传入 `--no-open` 可仅运行服务器而不打开浏览器）。可使用 `pnpm run pack:source` 打包可分发的源码压缩包。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

### 通过 `npm` 运行上游版本

如需运行上游 DeepSeek Harness 的 `npm` 包（不含 VoiceEdge Harness fork 新增功能），请安装 `Node.js` 后运行：

```sh
npx @deepseek-ai/dsh web
```

## 社区与支持

- 通过 [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 提交上游反馈或 bug 报告。
- 为你的插件仓库添加 [`dsh-plugin`](https://github.com/topics/dsh-plugin) 话题，便于被发现。
- 欢迎加入 DeepSeek Harness 企微群！扫描下方二维码填写入群问卷，小助手会定期发送入群邀请。

<table>
  <thead>
    <tr>
      <th align="center">入群问卷</th>
      <th align="center">微信公众号</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><a href="https://trtgsjkv6r.feishu.cn/share/base/form/shrcnIt5twSVdLGD52KJBckGCgg"><img src="https://cdn.deepseek.com/harness/readme/community-wecom-survey.png" alt="DeepSeek Harness 入群问卷二维码" width="180" height="180"></a></td>
      <td align="center"><img src="https://cdn.deepseek.com/harness/readme/community-wechat-official-account.png" alt="DeepSeek Harness 团队微信公众号二维码" width="180" height="180"></td>
    </tr>
  </tbody>
</table>

## 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。

## 开发

请先阅读[开发指南](docs/development.zh.md)与[架构文档](docs/architecture.zh.md)。

`pnpm run dev:web` 会在一个终端里完成构建、启动，并在源码修改时重建 client bundle；`pnpm run dev:desktop` 以开发模式启动 Desktop 客户端；`make help` 列出 Web 与 Desktop 对应的 Make target。完整表格见开发指南的「应用命令」一节。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
