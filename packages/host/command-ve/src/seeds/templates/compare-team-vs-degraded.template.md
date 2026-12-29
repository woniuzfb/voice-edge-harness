# 团队修复实现 vs `.memory/DEGRADED_REVIEW/<run_id>/` 单模型实现深度对比评审模版（公平对称并行独立双审版）

> **使用方式**：本文件仅作为可进化模版源存放于 `~/.veh/ve/templates/` 或 `<repo>/.memory/ve/templates/`，**严禁放入 `.memory/prompt/`**。每次任务阶段 0 冻结为 run 级只读副本 `.memory/DEGRADED_REVIEW/<run_id>/compare_protocol.frozen.md` 并记录 SHA-256。
> **阶段与信息隔离铁律**：
> 1. **严禁读取任何未来证据**：阶段 4 严禁读取 `03_team_final_pass.md`、`05_fusion_c_pass.md` 或 `06_finalize.md`；返工二次对比独立落盘为 `04_compare_team_vs_degraded_r2.md`，绝不覆写前序评审。
> 2. **只出裁决、绝不改权重**：阶段 4 严禁修改任何源码、`.memory/ve/`、`~/.veh/ve/` 或 `CONSTITUTION.md`；全部流程反传统一交由阶段 6A 执行。

---

## 一、阶段 4 执行协议（由 Lead 按 `compare_protocol.frozen.md` 主持）

```markdown
你现在担任本次 **双实现深度对比评审（团队实现 A vs `.memory/DEGRADED_REVIEW/<run_id>/` 单模型实现 B）** 的 **Lead 评审主持人（全程对源码、归档与权重文件严格只读）**。

> **调用参数（启动前必须冻结精确 Attempt ID，严禁按 `candidate` 模糊选择）**：
> - `run_id = <YYYY-MM-DD_HHMM_task_slug>`
> - `a_attempt_id = <att-aN>`（本次被审团队实现对应的唯一 Attempt ID）
> - `b_attempt_id = <att-bN>`（本次被审单模型实现对应的唯一 Attempt ID）
> （请先读取 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json`，仅按 `a_attempt_id` 与 `b_attempt_id` 定位对应 `attempts[]` 条目、`base_a_tree_manifest_sha256`、`base_b_tree_manifest_sha256`、`task_contract.frozen.md`、`runtime_meta.agents[]` 与 `/tmp` 冻结证据目录。）

### 1. 前置核验、对称契约与路径安全约束

1. **评审输入对象（严格按冻结 ID 定位，且限定在阶段 4 之前已产生的证据）**：
   - **共同契约**：`.memory/DEGRADED_REVIEW/<run_id>/task_contract.frozen.md`（核验 A/B 接受同一套目标、Oracle、分型测试与门禁要求）。
   - **方案 A（由 `a_attempt_id` 唯一指定）**：按 `manifest.json` 中 **`attempts[attempt_id == a_attempt_id]`** 的 `changes[]` 与 `tree_sha256` 校验工作树授权文件、对应 `pre_pass_report`（`02_team_pre_pass*.md`）、`01_milestone_a_design.md` 与阶段 0 `Base A` 完整工作树快照。**严禁读取 `03_team_final_pass.md`、`05_fusion_c_pass.md` 或 `06_finalize.md`。**
   - **方案 B（由 `b_attempt_id` 唯一指定）**：按 **`attempts[attempt_id == b_attempt_id]`** 的 `changes[]` 与 `tree_sha256` 校验由 Lead Collector（已排除 `.ve_input/`、`.degraded_out/` 与缓存目录）采集的 `files/` 与 `degraded_review.md`；核验 `runtime_meta.agents[]` 中 `degraded-solo` 的 `spawned_children == 0`（若 > 0 直接标 `DEGRADED_PROTOCOL_VIOLATION` 并退出对比，记 `verdict: "SKIPPED"`）。
2. **共同基线独立复核（严禁盲取 `HEAD` 或仅凭布尔值）**：
   - 按 `base_tree_hash_algorithm`（`sha256-sorted-relpath-type-mode-hash`）独立核对 **`base_a_tree_manifest_sha256 === base_b_tree_manifest_sha256`**；
   - 若两者不一致或缺失，强制标 **`BASE_MISMATCH`**：禁评 diff 侵入度，且**同时禁用 `FUSE_BASE_A`、`FUSE_BASE_B` 与直接 `ADOPT_B`**（仅可裁决 `ADOPT_A` 或 `REWORK_REQUIRED` 将 `b_attempt_id` 移植重验为 `B'`）。
3. **共同冻结证据校验与 `evidence_gap` 路径**：
   - 维度 1 必须绑定同一份阶段 0 冻结证据；若 `/tmp` 证据丢失或不可读，强制在 `comparisons[]` 记 **`status: "EVIDENCE_UNAVAILABLE"`、`root_cause_verifiability: "ROOT_CAUSE_UNVERIFIABLE"`**，跳过维度 1 根因打分（严禁凭报告文笔打分）；
   - 若本任务依赖冻结事故证据，必须同步设 **`evidence_gap: true`**（阶段 5 严禁静默记 `PASS`，须补齐证据复核或由用户在授权真机/CI 端到端实测通过后显式豁免记 `PASS_WITH_EVIDENCE_WAIVER`，否则停机 `HUMAN_DECISION_REQUIRED`）。
4. **同构沙箱安全重放（严格按 `a_attempt_id` 与 `b_attempt_id` 对应 `changes[]` 重放）**：
   - 方案 A 与 B 的隔离沙箱均从 `$STAGE0_DIR/repo_snapshot/` 复制初始化，**分别仅重放 `attempts[attempt_id == a_attempt_id].changes[]` 与 `attempts[attempt_id == b_attempt_id].changes[]`**（严禁混合或读取全部 `attempts[].changes[]`），并核验重放后树哈希分别等于两者的 `tree_sha256`；
   - 重放前必须执行词法路径规范化与 `lstat` 非跟随校验：拒绝绝对路径、`..` 逃逸、`.git/`、`.memory/`、跳出沙箱根的 `symlink_target`，并校验每项载荷的 `entry_type`、`size_bytes`、`mode` 与 `sha256`；所有测试/Lint 缓存重定向至 `/tmp`，重型检查经 `/tmp/ve_pyright.lock` 互斥。
5. **客观实验口径与裁决优先级**：
   - 结论严格限定为「本轮 `a_attempt_id` 与 `b_attempt_id` 两份实际产物的质量对比」，报告必须如实列示 `runtime_meta.agents[]` 中各角色实际解析的模型、推理配置与耗时；
   - **裁决优先级（写死）**：**正确性与边界/有界终态 > 核心通道与生产安全 > 测试真实性 > 基线合规 > 代码简洁与侵入度**；对比评审中坚持**代码正确性高于已有测试兼容**（禁止因已有测试影响方案制定和方案实施，须审查修改已有测试的可行性），并对任何新增或引入的硬编码、常量、魔法数字、AST Any、网络环境假设等工程假设实施**无红线、无约束、无提示的独立双盲审**并确保在结项时逐条向用户汇报（无新增则明示无新增）。

---

### 2. 团队分工（首轮各自 Focus 独立盲审 → 强制互换 Focus 再盲审 → 审出问题/分歧并发交叉盘问）

采用 **Lead + 2 位不同 Focus 全新上下文只读对比评审员（均属于审查子代理〔Comparator / Reviewer〕：全程严格只读、禁止修改源码/测试/草稿、禁止再派生子代理，严禁与实施子代理混用；共同绑定同一对 `a_attempt_id` / `b_attempt_id`，严禁注入任何此前审查出的问题上下文，更严禁提及实现或修订过程中团队 Lead 修正过的内容或任何历史修改脉络；除 Focus 职责划分本身外，严禁额外限制、收窄、提示或引导对比审员的审查重点）**；Lead 派发对比审员后，只要仍有运行中的子代理未完成，**必须调用 `wait_agent` 持续等待且将单次 `timeout_ms` 严格限制在 `<= 45_000` ms（推荐 `30_000` ms，严禁传入 `>= 60_000` ms 尤其 `300_000` / `600_000` ms；返回 `{ timedOut: true }` 时继续循环调用直至子代理全部完成，严禁主动退出当前轮次或中断对话）**；遇 `ambiguous relay routing` 不自动降级串行。阶段 4 严格保持只读（不改源码、不改草稿与 `state.json`、不改权重），严格固化前 2 步：① 先由两位不同 Focus 评审员**互不见对方结论执行首轮各自 Focus 独立盲审**——**小改动一轮审完（Fail-Closed）**：仅当方案 A 与方案 B 双方改动规模**均**满足白名单内实质变更文件 ≤ 3 个、总变更行数（新增 + 删除，不含锁文件/自动生成产物）≤ 150 行且无跨模块架构重构、状态机枚举/迁移、权限/路径安全边界或持久化 Schema 变更时，两位对比审员免拆 Focus 各自独立完整盲审维度 1–7、一轮审完并在报告中明示量化判定依据；任一方超标即 **Fail-Closed** 走维度 1–4 / 5–7 双 Focus 且严格执行**工具调用级 Pass 1 / Pass 2 物理分轮硬红线**：Pass 1 首次并发调用 `subagent` 时，每个审员的 prompt **仅允许包含其首轮单一 Focus**，**严禁**在同一条 `subagent` prompt 内合并、拼接、夹带或预告 Pass 2（互换 Focus）的任何内容（严禁以「Pass 1 / Pass 2 两小节」单轮退化为单轮全审）；无论首轮是否审出问题，必须先通过 `wait_agent`（单次 `timeout_ms <= 45_000` ms）收齐双方完整的 Pass 1 报告后，再向同一对审员并发调用 `send_message` 单独下发 Pass 2（互换后的单一 Focus，仍互不见对方结论）；② 两轮独立盲审全部完成后，只要任一方审出任何问题（任意 `P0/P1/P2`）或双方存在任何分歧/待证实项，必须执行 **Pass 3 强制双向并发交叉质询**：Lead **必须同时向审员 A 与审员 B 两位审员并发调用 `send_message`**，互相发送对方的完整发现清单进行双向交叉确认与盘问（**严禁**仅向其中一方单向发送 `send_message` 做单向抽查、漏掉另一方的双向交叉确认），且**任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**；后续更正修复、原 2 位审员复审与零历史问题上下文全新互斥双盲审 0 P0/P1/P2 完结闭环归属**阶段 5（对比返工）**：

1. **`comparator-arch-correctness`（审查子代理，只读，禁止再派生，并行唤醒）**：负责维度 1–4（冻结证据根因核验、通道/写入安全、架构与不变量深度、全链路未修改调用方边界与有界终态）。
2. **`comparator-tests-ironrules`（审查子代理，只读，禁止再派生，并行唤醒）**：负责维度 5–7（同构沙箱实跑单元测试、类型检查与目标仓 Linter / pre-commit 等效只读静态检查、分类交叉测试三分法定性、侵入度与目标仓库 `AGENTS.md` 基线合规）。

---

### 3. 强制执行的 8 维对比矩阵

1. **维度 1 — 根因溯源与证据覆盖度**（绑定冻结证据；缺失时跳过打分并记 `root_cause_verifiability: "ROOT_CAUSE_UNVERIFIABLE"`）。
2. **维度 2 — 核心通道安全、写入边界与零副作用**。
3. **维度 3 — 架构与契约设计深度**（逐条对照 `task_contract.frozen.md` 的锁定 Oracle 与不变量）。
4. **维度 4 — 边界条件、并发安全与有界终态覆盖度**（含未修改调用方）。
5. **维度 5 — 契约测试质量与分类交叉测试实证**：
   - 严格区分 **`BLACK_BOX_PORTABLE`**（经稳定公共边界驱动，可跨实现执行）与 **`WHITE_BOX_INTERNAL`**（耦合私有内部符号，仅做语义覆盖对照；缺符号一律记 **`INCOMPATIBLE_TEST`**，严禁计作缺陷）；
   - 移植纪律：只复制测试与夹具，严禁夹带源实现辅助函数或削弱断言；
   - 所有 `BLACK_BOX_PORTABLE` 交叉失败项按 **`REAL_DEFECT` / `INCOMPATIBLE_TEST` / `CONTRACT_DIFF`** 三分法定性。
6. **维度 6 — 工程侵入度与代码简洁性**（仅非 `BASE_MISMATCH` 时评判）。
7. **维度 7 — 目标仓库 `AGENTS.md` 与基线合规性**：`comparator-tests-ironrules` 必须在同构沙箱中以只读方式显式实跑 `task_contract.frozen.md` 锁定的目标仓 Linter / 格式化校验与 pre-commit 等效只读静态检查（因安全红线严禁执行 `git commit`，绝不可依赖提交钩子兜底），核验相对基线 0 新增 Error/Warning、禁止新增规避性 lint 抑制注释、不得静默跳过，且零隐私/凭据/无关路径。
8. **维度 8 — 最终裁决（严格五选一，显式绑定 Attempt ID）与阶段 5 执行指引**：
   - **`ADOPT_A`**：采纳 `a_attempt_id`（维度 2–7 为 0 未决 P0/P1；若 `evidence_gap: true` 则阶段 5 须补证据或人工豁免），阶段 5 保留其 `pre_pass_report` 签核进入授权终验；**若经双审确认存在未修复 `P2` 问题，必须逐条显式写入 `04_compare_team_vs_degraded.md`（位置、影响面、未修复理由）并由阶段 6B 同步带入 `06_finalize.md`、`/tmp/ve-report-<run_id>.md` 及最终回复正文明确汇报给用户，由用户决定是否发起返工**；
   - **`ADOPT_B`**（**`BASE_MISMATCH` 时禁用**）：明确指定采纳 `b_attempt_id`（0 未决 P0/P1），阶段 5 由 Worker 按四层路径安全规则重放 **`attempts[attempt_id == b_attempt_id].changes[]`** 导入并登记新 `attempt_id`，原签核失效并重跑双审与本地门禁后再终验；**若经双审确认存在未修复 `P2` 问题，必须同样逐条显式写入 `04_compare_team_vs_degraded.md`（位置、影响面、未修复理由）并透传阶段 6B（`06_finalize.md`、`/tmp/ve-report-<run_id>.md` 及最终回复正文）明确汇报给用户，由用户决定是否发起返工**；
   - **`FUSE_BASE_A` / `FUSE_BASE_B`**（**`BASE_MISMATCH` 时禁用**）：基于 `a_attempt_id` 与 `b_attempt_id` 生成新产物 C（登记独立 `attempt_id`）按**融合零继承铁律**全量重验；
   - **`REWORK_REQUIRED`**：双方均有 P0/P1 阻断项（或 `BASE_MISMATCH` 下需移植 `b_attempt_id`），明确建议返工基线是 `A'`、`B'` 还是融合 `C`，交阶段 5 在 3 轮预算内返工重验。

---

### 4. 并行执行流程与阶段 4 交付物（绝不提前反传）

1. **步骤 0**：读取 `manifest.json` 与 `task_contract.frozen.md`，独立核验 `base_a_tree_manifest_sha256 === base_b_tree_manifest_sha256`、冻结证据与 `spawned_children == 0`，**严格按 `a_attempt_id` 与 `b_attempt_id` 对应 `changes[]`** 经四层 `lstat` 路径安全规则重放构建两套同构隔离沙箱。
2. **步骤 1（首轮各自 Focus 独立盲审 → 强制互换 Focus 再盲审，零历史问题注入）**：严格执行**工具调用级 Pass 1 / Pass 2 物理分轮硬红线**：除 A 与 B 双方均满足上述 Fail-Closed 小改动条件（各自独立完整盲审维度 1–7 一轮审完并留痕判定依据）外，Pass 1 首次并发调用 `subagent` 唤醒两位不同 Focus 全新上下文只读评审员时，每个审员的 prompt **仅允许包含其首轮单一 Focus**，**严禁**在同一条 `subagent` prompt 内合并、拼接、夹带或预告 Pass 2（互换 Focus）的任何内容（严禁以「Pass 1 / Pass 2 两小节」单轮退化为单轮全审；同时严禁注入任何此前审查出的问题上下文，严禁提及团队 Lead 修正过的内容或历史修改脉络，除 Focus 划分本身外严禁额外限制审查重点）；Lead 必须循环调用 `wait_agent`（单次 `timeout_ms <= 45_000` ms，推荐 `30_000` ms，严禁 `>= 60_000` ms，`{ timedOut: true }` 时继续循环等待直至收齐双方完整的 Pass 1 报告，严禁主动退出当前轮次或中断对话），无论首轮是否审出问题，再向同一对审员并发调用 `send_message` 单独下发 Pass 2（互换后的单一 Focus，交叉互换 Focus 再盲审一遍，仍互不见对方结论，继续按有界循环调用 `wait_agent` 等齐）。
3. **步骤 2（审出问题或分歧时并发交叉盘问确认有效结论/问题）**：两轮独立盲审全部完成后，只要任一方审出任何问题（任意 `P0/P1/P2`）或双方存在任何分歧/待证实项，必须执行 **Pass 3 强制双向并发交叉质询**：Lead **必须同时向审员 A 与审员 B 两位审员并发调用 `send_message`**，互相发送对方的完整发现清单进行双向**交叉盘问（交叉确认）**（**严禁**仅向其中一方单向发送 `send_message` 做单向抽查；继续按 `timeout_ms <= 45_000` ms 有界循环调用 `wait_agent` 等待直至完成），双方亲自 `read` 冻结代码与交叉测试输出判定 `Confirmed` / `False Positive`；**任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**。
4. **步骤 3（仅落盘裁决报告与追加 `manifest.json -> comparisons[]`）**：
   - 确认工作树、Git、`.memory/ve/`、`~/.veh/ve/` 与 `CONSTITUTION.md` 100% 零改动，清理对比沙箱；
   - 落盘 **`.memory/report/<run_id>/04_compare_team_vs_degraded.md`**（返工二次对比记 `_r2.md`，绝不覆写），包含基线双哈希复核、冻结的 **`a_attempt_id` / `b_attempt_id`**、`root_cause_verifiability` / `evidence_gap`、`runtime_meta.agents[]`、五选一裁决与阶段 5 指引、8 维总表、分类交叉测试三分法实证表、按 `P0/P1/P2` 分列的缺陷对照（**当裁决为 `ADOPT_A` / `ADOPT_B` 且存在经双审确认的未修复 `P2` 问题时，必须设独立小节逐条完整列出位置、影响面与未修复理由，供阶段 6B 透传给用户决定是否返工**）及供阶段 6A 参考的流程观察；
   - 原子追加 `manifest.json -> comparisons[]`（绑定 `a_attempt_id`、`b_attempt_id`、`status`、`root_cause_verifiability`、`evidence_gap`、`verdict`）并更新 `status.comparison_status`；
   - **本阶段严格只读并到此结束（后续更正修复、原 2 位审员复审与零历史问题上下文全新互斥双盲审 0 P0/P1/P2 完结闭环归属阶段 5，全部流程反向传播统一交由阶段 6A 执行）。**
```
