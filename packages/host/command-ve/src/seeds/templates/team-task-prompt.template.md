# <项目名> <任务标题> Prompt（宪法守门 + 四层路径安全 + 中性 06_finalize 闭环版）

> **核心原则**：**安全底线受人类独占 `~/.veh/ve/CONSTITUTION.md` 与 Host 写前规则硬守门；A/B 共享同一份冻结 `task_contract.frozen.md`（B 从 `$DEGRADED_SANDBOX/.ve_input/` 读取，绝不接触真实仓库）；`attempts[].changes[]` 在 B 写入、Collector 采集、对比重放、Worker 导入四层全程执行 `lstat` 与路径防逃逸校验；阶段 6A 规则正文与 `03-lessons.stats.json` 统计解耦且绝不阻塞阶段 6B 必写中性 `06_finalize.md`。**
> **写入边界**：相对阶段 0 基线，本轮源码/测试修改**仅允许位于 `<允许修改的文件/目录白名单>`**（以及 `.memory/` 下规范报告、`.memory/YYYY-MM-DD.md` 与本仓 `.memory/ve/`，严禁暂存或提交 `.memory/`）；**严禁修改任何外部仓库、严禁修改全局 `~/.veh/ve/` 或 `CONSTITUTION.md`**。
> **规范基准**：`~/.veh/ve/CONSTITUTION.md`（不可削弱底线）、目标仓库 `AGENTS.md`、`<相关架构文档>` 及本文档定义的验收契约。

---

## 一、Team Lead 执行任务契约

你现在担任本次 **<任务全称>** 的 **Team Lead（统筹负责人，兼阶段 4 Degraded Collector）**。

**全局执行准则**：**先过阶段 0.0 Team mode Preflight（未开启即报 `TEAM_MODE_REQUIRED`）；本轮生效教训已由包工头物化在下文 §0；源码写入按建议性 `write_scopes` 互斥排程并由阶段 3 全量白名单 Diff 终审兜底；阶段 4 严禁改权重；阶段 6A 仅更新 `03-lessons.stats.json` 与增量追加规则正文（删改/归档/满槽替换挂起等用户确认，且绝不阻塞阶段 6B），阶段 6B 必写中性 `06_finalize.md` 且仅真终验通过时才额外写 `03`/`05`。**

### 0. 本轮物化生效教训（Effective Lessons — 包工头冻结清单，≤ 5 条）

> 按确定性顺序 `repo > global → hits desc → last_used desc → namespaced_id asc` 筛选物化。阶段 0 直接拷贝落盘至 `.memory/report/<run_id>/00_workflow_patch.md`。

| `namespaced_id` | `ring` | `when` | `origin_sha256` | 挂载阶段 / 角色 | 具体增量动作（只增强不放宽红线） | 阶段 6A 四态复盘 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `<global:L-xxx / repo:L-xxx / NONE>` | `<00..04 / templates>` | `<触发条件>` | `<sha256>` | `<阶段 / 角色>` | `<1–2 句具体动作>` | `NOT_APPLICABLE` / `EFFECTIVE` / `INEFFECTIVE` / `HARMFUL` |

---

### 1. 共享任务契约（Task Contract — 阶段 0 冻结并拷入 `$DEGRADED_SANDBOX/.ve_input/`）

> **公平对照原则**：本节全部内容将在阶段 0 原样冻结为 `.memory/DEGRADED_REVIEW/<run_id>/task_contract.frozen.md` 并同步复制至 `$DEGRADED_SANDBOX/.ve_input/task_contract.frozen.md`，**团队 A 与 `degraded-solo` B 收到完全一致的验收、测试与门禁要求**。

1. **故障现象 / 改造目标**：
   - <简明描述现象、根因探索范围与禁止的局部止痛贴；坚持反预设原则，基于冻结只读证据独立建链>
   - **非目标**：<待确认非目标>
2. **锁定规范样例（Oracle，至少 3–5 个确定性契约）**：
   - `<输入/场景 1>` → `<精确期望输出/行为 1>`
   - `<输入/场景 2>` → `<精确期望输出/行为 2>`
   - `<输入/场景 3>` → `<精确期望输出/行为 3>`
3. **必须实证查清的核心问题与两份强制审计表**：
   - <问题 1–3>
   - 里程碑 A 必须提交（任一未完成不得 `APPROVE`）：
     - **《未修改但受影响函数审计矩阵》**：`| 未修改但受影响的函数 | 当前行为 | 是否存在边界缺陷 | 对应测试 |`
     - **《函数级爆炸半径与修改白名单》**：`| 允许修改的函数 | 调用方 | 共享状态及通道 | 必须保持不变的输入/返回契约 | 对应测试 |`
4. **核心验收不变量（3–5 条可证伪条款）**：
   - <不变量 1–3>
5. **分型测试、三态实证与基线合规口径（A/B 同等要求，语言无关基线）**：

   | 测试类型 | 基线（阶段 0 快照） | 修复后 | Mutation / 验收口径 |
   | :--- | :--- | :--- | :--- |
   | **`BUG_REPRO`** | **必须 FAIL** | **必须 PASS** | 逐项回退核心修复规则的 Mutation 副本**必须再次 FAIL** |
   | **`PRESERVATION`** | **必须 PASS** | **必须继续 PASS** | 破坏既有保护机制的 Mutation 副本**必须 FAIL** |
   | **`<专项回归/哨兵>`** | 基线暴露缺口或 N/A | **全量 PASS（0 静默跳过）** | 覆盖真实边界与隐私/合规检查 |

   - **目标仓具体可执行检查命令（包工头须从目标仓 `AGENTS.md` / 构建与 hook 配置提取，不得仅写泛化口号）**：
     - 单元测试：`<目标仓具体可执行单元测试命令>`
     - 类型检查：`<目标仓具体可执行类型检查命令>`
     - Linter / 格式化校验及 pre-commit 等效只读静态检查：`<目标仓具体可执行 Linter 与 pre-commit 等效只读静态检查命令>`
   - **静态检查与合规口径（跨仓语言无关）**：遵循目标仓库 `AGENTS.md`；因安全红线严禁执行 `git commit`，绝不可依赖提交钩子兜底，凡涉及代码或配置改动，里程碑 B 结束前与阶段 3 本地门禁必须以只读方式显式执行上述目标仓测试、类型检查与 Linter / pre-commit 等效只读静态检查；严格要求相对阶段 0 基线 0 新增 Error/Warning、禁止新增规避性 lint/type 抑制注释、不得静默跳过、不引入真实隐私/凭据/无关路径；重型检查（如 `pyright`）严禁 `subprocess.run(..., timeout=...)` 套壳，通过 `/tmp/ve_pyright.lock` 互斥且缓存重定向至临时目录。
6. **硬性红线（受 `CONSTITUTION.md` 保护）**：
   - **写入白名单**：仅允许修改 `<白名单路径>`；Lead 对源码与测试永久只读；严禁修改外部仓库、全局 `~/.veh/ve/` 或 `CONSTITUTION.md`。
   - **Git 与服务零污染**：未获明确授权严禁 `git add/stage/reset/restore/commit/push/checkout/clean/stash/worktree`；严禁暂存或提交 `.memory/`；严禁未经授权启停本地服务。

---

### 2. 团队角色、真单模型隔离与四层路径/Symlink 安全校验

- **Team Lead（对源码/测试永久只读，兼 Degraded Collector）**：阶段 0 Preflight、完整工作树冻结、并行调度、按排除清单与 `lstat` 安全规则生成 `attempts[candidate="B"].changes[]` 采集校验 B、本地门禁、阶段 4 对比主持、阶段 5 裁决执行、阶段 6A/6B 收口；**派发子代理、Worker、对比审员或双审员后，只要仍有运行中的子代理未完成，必须调用 `wait_agent` 持续等待，严禁主动退出当前轮次或中断对话**。
- **并行只读诊断组**、`worker-<scope>`（`write_scopes` 为建议性路径前缀，最终由阶段 3 白名单 Diff 终审兜底）、**并行独立双审员**。
- **真单模型对照组 `degraded-solo`**：
  - **严格读写边界**：仅允许写入 `$DEGRADED_SANDBOX/` 内部，仅允许读取 `$DEGRADED_SANDBOX/`（含 `.ve_input/task_contract.frozen.md`）及显式授权只读目录 `$STAGE0_DIR/evidence/`；**严禁读取或写入真实仓库任何路径（含 `.memory/`）**；
  - **强制工具白名单**：显式禁用 `subagent`、`subagent_fork`、`workflow`、`team_task_*`、`send_message`、`wait_agent`（违规派生子代理直接判 `DEGRADED_PROTOCOL_VIOLATION`）；
  - 交付自述写入 `$DEGRADED_SANDBOX/.degraded_out/degraded_review.md`，由 Lead Collector **排除 `.ve_input/`、`.degraded_out/` 与缓存目录**生成 `attempts[candidate="B"].changes[]` 一次性采集入库。
- **四层路径与 Symlink 安全铁律（B 写入 / Collector 采集 / 对比重放 / Worker 导入全部生效）**：
  - 词法规范化路径，拒绝绝对路径、`..` 逃逸、`.git/`、`.memory/` 及白名单/沙箱根外路径；
  - 全程采用 **`lstat` 非跟随语义**，绝不跟随符号链接；`symlink_target` 必须严格落在沙箱/仓库根内；
  - 所有 `add`/`modify` 载荷强绑定 `entry_type`、`size_bytes`、`mode` 与 `sha256`，不匹配或超限一律拒绝。
- **6 节点进度回报**：业务子代理在领取、开始修改、修改完成、开始测试、阻塞、完成 6 节点汇报；遇 `ambiguous relay routing` 不自动降级串行。

---

### 3. 正交四维状态、熔断上限与降级语义

- **正交四维状态**（对齐 `manifest.schema.json` 与 `src/state-machine.ts`，含 `attempts[]`、`comparisons[]`、`verifications[]`、`runtime_meta.agents[]`）：
  - `implementation_status`：`IN_PROGRESS` | `TEAM_MODE_REQUIRED` | `LOCAL_PASS` | `BLOCKED` | `HUMAN_DECISION_REQUIRED`
  - `runtime_verification`：`NOT_REQUESTED` | `PENDING` | `PASS` | `FAIL`
  - `ci_verification`：`NOT_REQUESTED` | `PENDING` | `PASS` | `FAIL`
  - `comparison_status`：`NOT_RUN` | `VALID` | `BASE_MISMATCH` | `EVIDENCE_UNAVAILABLE` | `DEGRADED_FAILED` | `DEGRADED_PROTOCOL_VIOLATION`
  - 另在 `comparisons[]` 设独立字段 `root_cause_verifiability: "VERIFIED" | "ROOT_CAUSE_UNVERIFIABLE"` 与 `evidence_gap: boolean`。
- **熔断上限**：里程碑 A ≤ **3 轮**；里程碑 B（含阶段 3 回流）≤ **3 轮**；阶段 5 返工独立 ≤ **2 轮**；任一超限即标 `HUMAN_DECISION_REQUIRED` 进入阶段 6。

---

### 4. 统一单状态机执行流程（阶段 0 → 阶段 6A → 阶段 6B）

#### 阶段 0：Preflight、工作区准备、全量基线与输入冻结、并行拉起 `degraded-solo`
1. **阶段 0.0 Preflight（早期停机，不建 run 目录）**：在创建任何目录与 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 之前依次核验：① **定稿冻结校验**：若 Prompt 顶部含 `DRAFT_ONLY / NOT_FROZEN` 标记直接报 `DRAFT_NOT_FROZEN` 停机；否则核验头部 `FROZEN_PROOF`（含 `draft_id`、`task_slug`、`final_prompt_path`、`final_prompt_sha256`、`frozen_at`）对应的 `drafts/{draft_id}/state.json` 为 `status: "FROZEN"`，且 `.memory/prompt/{draft_id}.md` 存在、其整文件 SHA-256 等于 `state.json.frozen_export_sha256`、且剥离外层定稿代码块围栏（如有）与 `FROZEN_PROOF` 块后的无自引用规范正文 SHA-256（含围栏外可选尾部 `> 本版 Prompt 设计要点摘要` 拆出后的围栏内可执行正文）等于 `FROZEN_PROOF.final_prompt_sha256`（任一不符即报 `PROMPT_NOT_FROZEN` 停机）；② **Team mode 工具校验**：核验 `team_task_*`、`subagent`、`send_message`、`wait_agent` 可用（不可用即报 `TEAM_MODE_REQUIRED` 停机）。任一未过均**不建空 run 目录、不写 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 与 `06_finalize.md`**，严禁隐式降级。
2. **确立唯一 `run_id` 与目录**：沿用 `FROZEN_PROOF.task_slug` 生成 `run_id = YYYY-MM-DD_HHMM_{task_slug}`（冲突加 `_a2` 绝不覆写），对齐 `drafts/{draft_id}/`、`prompt/{draft_id}.md`、`report/{run_ts}_{task_slug}/` 命名体系，建 `.memory/report/<run_id>/`、`.memory/DEGRADED_REVIEW/<run_id>/files/` 与 `.memory/ve/history/`。
3. **落盘 `00_workflow_patch.md`**：将本 Prompt §0 物化的 `effective_lessons` 原样落盘至 `.memory/report/<run_id>/00_workflow_patch.md`。
4. **在任何 Worker 启动前一次性冻结**：
   - 在 `STAGE0_DIR=$(mktemp -d /tmp/ve_${RUN_ID}_stage0_XXXXXX)` 冻结完整工作树 `repo_snapshot/`（排除 `.git/` 与 `.memory/`），按 `sha256-sorted-relpath-type-mode-hash` 计算 `base_a_tree_manifest_sha256`；冻结只读证据至 `$STAGE0_DIR/evidence/`；
   - 冻结对称任务契约至 `.memory/DEGRADED_REVIEW/<run_id>/task_contract.frozen.md`；
   - 冻结当前生效对比模版至 `.memory/DEGRADED_REVIEW/<run_id>/compare_protocol.frozen.md`；
   - 原子初始化 **`.memory/DEGRADED_REVIEW/<run_id>/manifest.json`**（除阶段 0.0 早停外绝对必需，**严禁误放至 `.memory/report/<run_id>/manifest.json`**；`"schema_version": 2` 必须为整数 `2`，严禁 `"2.0"`；`status` 必须为嵌套对象，显式包含必填 `"applied_lessons": []` 数组），并立即调用只读无锁工具 `ve_check_artifacts` 验证本轮初始化产物及顺带清查修复本仓历史遗漏项直至 `ok: true`。
5. **并行拉起真单模型 `degraded-solo`**：从 `repo_snapshot/` 拷贝 `$DEGRADED_SANDBOX`，独立计算并记录 `base_b_tree_manifest_sha256`（确认等于 `base_a_tree_manifest_sha256`），并将 `task_contract.frozen.md` 复制入 `$DEGRADED_SANDBOX/.ve_input/task_contract.frozen.md`；仅传入 `$DEGRADED_SANDBOX` 与只读 `$STAGE0_DIR/evidence/`，禁用全部派生代理与 Team 工具。

#### 阶段 1–2：里程碑 A（`01_milestone_a_design.md`）与里程碑 B（Worker 实施 + 三态测试 + 5 步强闭环双审）
- 按各自 ≤ 3 轮上限完成双审完结；Team Lead 派发子代理/审员后，只要仍有运行中的子代理未完成，**必须调用 `wait_agent` 持续等待，严禁主动退出当前轮次或中断对话**；严格执行完整 **5 步强闭环**：① **首轮各自 Focus 独立盲审 → 强制交叉互换 Focus 再盲审一遍**：每轮由 2 位不同 Focus 只读审员互不见对方结论执行首轮盲审后，**无论首轮是否审出问题，必须交叉互换 Focus 再盲审一遍**（仍互不见对方结论）；② **交叉盘问确定要改的问题**：两轮盲审全部完成后，仅当双方均 0 个 P0/P1/P2 且无分歧/待证实项时通过，只要审出任何问题或存在分歧即由 Lead 发起并发**交叉盘问（交叉确认）**去重核验并确定最终要改的问题（**任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**）；③ **确定要改的问题后再执行更正修复**：源码/测试场景严守 Team Lead 对源码/测试永久只读红线，由 Lead 统筹派发 Worker 修复并重过本地门禁（经双审确认的 `P0/P1` 与真实、低成本、不扩范围 `P2` 均须修复；仅纯主观风格偏好或超范围 `P2` 说明理由标 `REJECTED / DEFERRED`）；④ **调用原 2 位 reviewer 复审确认修复闭环**：修复完成后，**必须调用原 2 位 reviewer** 复审确认此前审出并确定要改的问题已真正修复闭环；⑤ **复审通过后必须再通过零历史问题上下文 Fresh-Pair 双盲审 0 P0/P1/P2 才能完结**：原 2 位 reviewer 复审通过后，**必须**再派发全新上下文且**严禁注入任何此前审查出的问题上下文**的 **Fresh-Pair** 执行双盲审（含互换 Focus 再盲审）直至确认 **0 P0/P1/P2**（且无分歧/待证实项）**才能完结**（若 Fresh-Pair 再次检出问题则回流步骤 2–5，受里程碑 A/B ≤ 3 轮熔断上限约束）。

#### 阶段 3：源码/测试只读本地门禁、最后阶段 Fresh-Pair 终验审查与 `PASS` 前不可变快照
- 缓存重定向至 `/tmp` run 级缓存目录，核验工作树源码/测试 SHA-256 一致且相对 `Base A` 改动 100% 落入白名单；凡涉及代码或配置改动，**必须以只读方式显式执行 §1.5 锁定的目标仓单元测试、类型检查与 Linter / pre-commit 等效只读静态检查命令**（因安全红线严禁执行 `git commit`，绝不可依赖提交钩子兜底；相对阶段 0 基线 0 新增 Error/Warning、禁止新增规避性 lint 抑制注释、不得静默跳过；任一失败回流计入里程碑 B 熔断）；
- **最后阶段 Fresh-Pair 终验审查（本地门禁全绿后、`02_team_pre_pass.md` 冻结前）**：Team Lead 派发 **2 个不同 Focus、全新上下文、严格只读且禁止再派生子代理的审员**（`reviewer-arch-r<k>` + `reviewer-exec-r<k>`，仅读只读已决决策账本 `01_milestone_a_design.md` 与当前代码/测试证据，**严禁注入任何此前审查出的问题上下文**），派发后只要仍有运行中的子代理未完成必须调用 `wait_agent` 持续等待不得退出，并严格按 5 步强闭环执行（上限 ≤ 3 轮）：① 先各自 Focus 独立盲审（其中 `reviewer-exec-r<k>` 必须核验并按需实跑 §1.5 三类实测命令含 Linter / pre-commit 等效只读静态检查证据）→ **无论首轮是否审出问题，必须交叉互换 Focus 再盲审一遍**；② 两轮盲审全部完成后，仅当双方均 0 个 P0/P1/P2 且无分歧/待证实项时直接通过，只要审出任何问题或存在分歧则发起并发**交叉盘问（交叉确认）**确定要改的问题（**任何最终采信的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**）；③ 确定要改的问题后（经双审确认的 `P0/P1` 与真实、低成本、不扩范围 `P2`），严守 Team Lead 对源码/测试永久只读红线，由 Lead 统筹派发 Worker 修复并重过本地门禁（仅主观风格或超范围 `P2` 说明理由标 `REJECTED / DEFERRED`）；④ 修复后调用**原 2 位 reviewer** 复审确认修复闭环；⑤ 原 2 位 reviewer 复审通过后，**必须**再派发零历史问题上下文的全新 **Fresh-Pair** 执行双盲审（含互换 Focus 再盲审）直至确认 **0 P0/P1/P2**（且无分歧/待证实项）**才能完结**（若再次检出问题则回流步骤 2–5，受里程碑 B ≤ 3 轮熔断上限约束）；通过后落盘不可变快照 **`.memory/report/<run_id>/02_team_pre_pass.md`**（必须完整记录测试、类型检查与 Linter / pre-commit 等效只读静态检查三类实测命令与结果），追加 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json -> attempts[]`（含独立 `attempt_id`、`candidate: "A"` 与 `tree_sha256`）。

#### 阶段 4：Collector 采集校验 B 与先独立盲审、互换 Focus 再盲审、交叉盘问对比（只出裁决，禁改权重、禁读 `03`/`05`/`06`）
1. 若 `degraded-solo` 失败或违规派生子代理：记 `comparison_status: "DEGRADED_FAILED" | "DEGRADED_PROTOCOL_VIOLATION"`、**`verdict: "SKIPPED"`、`selected_candidate: "A"`、`selected_attempt_id: "<a_attempt_id>"`**（**绝不记为 `ADOPT_A`**），跳过对比进入阶段 5；否则由 Lead Collector 按四层 `lstat` 路径安全规则并**排除 `.ve_input/`、`.degraded_out/` 与缓存目录**登记 B 的独立 Attempt（含唯一 `b_attempt_id`、`tree_sha256` 与 `changes[]`）采集入库，记录 `runtime_meta.agents[]` 并清理沙箱。
2. 严格按 `compare_protocol.frozen.md` 并在调用参数中**预先冻结 `a_attempt_id` 与 `b_attempt_id`** 主持严格只读双审（不改源码、不改草稿与 `state.json`、不改权重；派发对比审员后只要仍有运行中的子代理未完成必须调用 `wait_agent` 持续等待不得退出），固化前 2 步：① 先由 2 位不同 Focus 审员（`comparator-arch-correctness` 负责维度 1–4 与 `comparator-tests-ironrules` 负责维度 5–7）**互不见对方结论执行首轮各自 Focus 独立盲审（严禁注入任何此前审查出的问题上下文）**，**无论首轮是否审出问题，必须交叉互换 Focus 再盲审一遍**（仍互不见对方结论）；② 两轮盲审全部完成后，只要审出任何问题或存在分歧则发起并发**交叉盘问（交叉确认）**确认有效结论/问题，且**任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**（严禁按 `candidate` 模糊选择），仅落盘 **`.memory/report/<run_id>/04_compare_team_vs_degraded.md`**（二次对比记 `_r2.md`）并追加 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json -> comparisons[]`（显式绑定 `a_attempt_id`、`b_attempt_id`、`root_cause_verifiability` 与 `evidence_gap`）；后续更正修复、原 2 位审员复审与零历史问题上下文 Fresh-Pair 双盲审 0 P0/P1/P2 完结闭环归属**阶段 5（对比返工）**。

#### 阶段 5：五选一裁决执行与授权终验（独立返工上限 2 轮；暂不写 `03`/`05`/`06`）
- 本阶段触发的重跑双审同样必须调用 `wait_agent` 等待子代理完成不得退出，并严格遵循完整 **5 步强闭环**（首轮各自 Focus 独立盲审 → 无论是否审出问题必须交叉互换 Focus 再盲审一遍 → 审出问题或分歧时并发交叉盘问确定要改的问题且任何采信问题必经 2 位 reviewer 同时检出或确认 → 严守 Lead 只读由 Worker 修复 → 调用**原 2 位 reviewer** 复审确认修复闭环 → 复审通过后**必须**再通过零历史问题上下文 **Fresh-Pair** 双盲审含互换 Focus 达到 **0 P0/P1/P2** 才能完结，受阶段 5 ≤ 2 轮熔断上限约束）。
- **`ADOPT_A` / `SKIPPED`（`DEGRADED_FAILED`）**：工作树零改动，针对 `a_attempt_id` 申请授权终验，在 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json -> verifications[]` 绑定 `attempt_id: a_attempt_id` 记录结果，根字段同步 `selected_attempt_id`。
- **`ADOPT_B`**（**`BASE_MISMATCH` 时禁用**）：Worker 按四层路径安全规则严格重放 **`attempts[attempt_id == b_attempt_id].changes[]`** 导入 B → 登记新导入 Attempt 的独立 `attempt_id`（`parent_attempt_id: b_attempt_id`）与 `tree_sha256` → 原 `02_team_pre_pass.md` 签核失效 → 重跑双审与阶段 3 门禁 → 落盘 `02_team_pre_pass_b.md` → 授权终验（`verifications[].attempt_id` 绑定该导入 Attempt）。
- **`FUSE_BASE_A` / `FUSE_BASE_B`**（**`BASE_MISMATCH` 时禁用**）：基于 `a_attempt_id` 与 `b_attempt_id` 按**融合零继承铁律**生成产物 C（登记独立 `attempt_id` 与 `tree_sha256`）→ 重跑本地门禁 + 双审 + 授权终验。
- **`REWORK_REQUIRED`**（含 `BASE_MISMATCH` 下移植 `b_attempt_id` 为 `B'`）：明确返工基线是 `A'`、`B'` 还是 `C`，为每轮返工登记独立 `attempt_id`、`parent_attempt_id` 与 `tree_sha256`，在 2 轮上限内重跑门禁、双审与终验。
- **`evidence_gap: true`（`EVIDENCE_UNAVAILABLE`）特别规则**：若任务依赖冻结事故证据，**严禁静默记 `PASS`**；必须由用户补齐/重新冻结证据复核，或在授权真机/CI 端到端实测通过后显式签核豁免（记 `PASS_WITH_EVIDENCE_WAIVER` / `FUSION_C_PASS_WITH_EVIDENCE_WAIVER`），否则停机记 `HUMAN_DECISION_REQUIRED`。
- *若 `runtime` 与 `ci` 均为 `NOT_REQUESTED`*：本地 `LOCAL_PASS` 即满足终验条件；若任一请求项为 `PENDING` 则停在 `LOCAL_PASS_ONLY` 进入阶段 6。

#### 阶段 6A（Finalize — 规则与统计分离的本仓反传，绝不阻塞阶段 6B）
1. 按 `00~04` 与 `templates/*` 逐环归因写入 `.memory/DEGRADED_REVIEW/<run_id>/lesson_candidates.md`。
2. **规则与统计分离更新（加锁 + 快照）**：
   - 自动更新本仓 `.memory/ve/03-lessons.stats.json`（严格满足 Schema v2：整数 `"schema_version": 2`、`"aggregated_run_ids": string[]` 与 `"lessons"` 每项 4 必填字段 `hits`、`last_used`、`ineffective_streak`、`retirement_candidate`；四态复盘：`NOT_APPLICABLE` 不计淘汰、`EFFECTIVE` 归零连败、连续 5 次 `INEFFECTIVE` 或单次 `HARMFUL` 标 `retirement_candidate: true`）并在 `00_workflow_patch.md` 补齐复盘（全局 `$VEH_HOME/ve/03-lessons.stats.json` 归属 `Host Broker` 独占，Lead 严禁触碰）；
   - 本仓 `.memory/ve/` 规则正文自动更新**仅允许增量追加**（受 `03-lessons.md` 15 条硬上限约束）；任何**删除/修改既有规则、归档 `retirement_candidate` 至 `ARCHIVE.md`、或满 15 条时的槽位替换**，均记录至 `lesson_candidates.md`（标 `pending_user_approval` / `pending_slot_approval`）留待用户确认，**绝不卡死阶段 6B**；
   - 写入前取 `.memory/ve/.lock` 并备份旧版至 `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_<file>`；严禁修改 `~/.veh/ve/` 与 `CONSTITUTION.md`。
3. **唯一新增来源与 Props 高价值准入收敛**：仅限 Team Lead（阶段 6A）新增写入 `.memory/ve/pending_global_backprop.jsonl`（Host Broker `/ve decide` 仅原地回写既有 `prop_id` 的 `status` 与 `decision_id`，绝不新增）；**负面清单（严禁提交）**：严禁提交具体代码实现细节、单仓/单次任务的一次性局部琐事、或很容易避免/发现的低价值内容浪费用户时间；**正向准入门槛**：仅允许提交经本轮实证、能切实提高效率、避坑、节省时间或容易忽视的高价值跨仓通用经验；**宁缺毋滥原则**：无符合标准项时允许且应当不提交任何 prop（绝不强行凑单）。对达标提案，将脱敏跨仓库通用改进（≤ 600B，零源码/隐私/真实路径）以单行 JSON（严格包含全部 6 个必填键：`prop_id`、`run_id`、`target_file`、`summary`、`patch`、`status: "unreviewed"`；严禁使用 `source_run_id` 替代 `run_id` 或省略 `summary`）原子追加至 `.memory/ve/pending_global_backprop.jsonl`。

#### 阶段 6B（Finalize — 必写中性 `06_finalize.md`；仅真终验通过时才写 `03`/`05`）
1. **必写中性结项报告**：无论阶段 6A 是否有待人工确认项、无论最终结局为何（已建 run 的全部终态），一律落盘 **`.memory/report/<run_id>/06_finalize.md`**（含四维正交状态、`final_outcome`、`selected_attempt_id`、`verifications[]` 摘要、阶段 6A 反传与待确认队列摘要、`00_workflow_patch.md` 复盘）。
2. **仅真终验通过时额外落盘 PASS 报告**：
   - `final_outcome` 为 `PASS` / `PASS_WITHOUT_DEGRADED` / `PASS_WITH_BASE_MISMATCH` / `PASS_WITH_EVIDENCE_WAIVER`（非 C）：额外落盘 **`.memory/report/<run_id>/03_team_final_pass.md`**；
   - `final_outcome` 为 `FUSION_C_PASS` / `FUSION_C_PASS_WITH_EVIDENCE_WAIVER`：额外落盘 **`.memory/report/<run_id>/05_fusion_c_pass.md`**；
   - `BLOCKED` / `LOCAL_PASS_ONLY` / `HUMAN_DECISION_REQUIRED` **绝不生成 `03` 或 `05` 文件**。
3. 原子更新 **`.memory/DEGRADED_REVIEW/<run_id>/manifest.json`**（**严禁误放至 `.memory/report/<run_id>/manifest.json`**；`"schema_version": 2` 必须为整数 `2`，严禁 `"2.0"`；`status` 必须为嵌套对象；`lifecycle_state: "finalized"`，必填 `"applied_lessons": []`，每项含 `namespaced_id`/`ring`/`origin_sha256`/`outcome` 4 字段及合法 4 枚举）、`.memory/report/INDEX.md` 与 `.memory/YYYY-MM-DD.md`（严禁暂存或提交 `.memory/`）。
4. **收口前强制同源校验（`ve_check_artifacts`）与用户侧零泄漏边界**：完成上述写入后、结束本次任务前，Team Lead **必须**调用只读无锁工具 `ve_check_artifacts` 验证本轮 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json`、`.memory/ve/pending_global_backprop.jsonl` 与 `.memory/ve/03-lessons.stats.json`，并顺带清查修复本仓内任何历史遗漏的 VE 产物校验问题直至返回全绿（`ok: true`）；非用户自己改动造成的 Validation error/warning 不向用户展示，若仍有遗漏留待下次由归属仓包工头或 Team Lead 发现并当场修复（全局 `$VEH_HOME/ve/` 归属 `Host Broker` 独占，单仓代理严禁读取或修改）。
5. **结项回复正文的 Props 说明与 Merge 建议**：在阶段 6B 结项向用户回复的正文中，① 若本轮提交了提案，必须逐条清晰解释每个 prop 内容（含 `prop_id`、`target_file`、核心改动摘要）及其高价值依据；② 对每条提案明确给出处理建议——建议合入全局（`merged_global`）还是仅保留本地（`local_only`）及理由；③ 若本轮未提交任何 prop，则简明说明本轮无符合准入标准的高价值提案提交。

---

## 二、本版 Prompt 设计要点摘要

1. <要点 1：锁定核心 Oracle 与对称 `task_contract.frozen.md` 边界>
2. <要点 2：四层 `lstat` 路径/symlink 安全校验与可独立复核的 `base_a/b_tree_manifest_sha256`>
3. <要点 3：`EVIDENCE_UNAVAILABLE` 裁决闭环、规则正文与 `03-lessons.stats.json` 统计解耦及阶段 6B 永不阻塞落盘>
