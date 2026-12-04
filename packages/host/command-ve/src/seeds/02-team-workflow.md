# 02 — Team Lead 执行与 Fresh-Pair 审查规范（Team Workflow）

1. **阶段 0.0 Preflight（早停不建 run 目录）**：依次核验定稿冻结守门（含 `DRAFT_ONLY / NOT_FROZEN` 拦截报 `DRAFT_NOT_FROZEN` 与 `FROZEN_PROOF` 磁盘状态/SHA-256 校验报 `PROMPT_NOT_FROZEN`）以及 Agent Teams 工具可用性（不可用报 `TEAM_MODE_REQUIRED`）；任一未过均直接停机，不建空 run 目录、不写 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 与 `06_finalize.md`。
2. **Team Lead `wait_agent` 强制等待硬约束与里程碑 A / B 5 步强闭环**：里程碑 A 与里程碑 B 各自上限 3 轮，阶段 5 返工上限 2 轮；
   - **`wait_agent` 强制等待硬约束**：Team Lead 派发子代理、Worker 或审员后，只要仍有运行中的子代理未完成，**必须调用 `wait_agent` 持续等待，严禁主动退出当前轮次或中断对话**。
   - **完整 5 步强闭环（里程碑 A / B 及阶段 5 返工统一强制执行）**：
     1. **首轮各自 Focus 独立盲审 → 强制交叉互换 Focus 再盲审一遍**：每轮由 Team Lead 派发 2 位不同 Focus 的只读审员，先互不见对方结论执行首轮各自 Focus 独立盲审；**无论首轮是否审出问题，都必须让这 2 位审员交叉互换 Focus 再盲审一遍**（仍互不见对方结论），确保两个 Focus 均由两位审员各自独立审过一遍；
     2. **交叉盘问确定要改的问题**：两轮独立盲审全部完成后，仅当双方均 0 个 P0/P1/P2 且无分歧/待证实项时方可视为本轮双盲审 0 P0/P1/P2 通过；只要审出任何问题或存在分歧，Team Lead 必须发起并发**交叉盘问（交叉确认）**去重核验并确定最终要改的问题（**任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**）；
     3. **确定要改的问题后再执行更正修复**：仅在交叉盘问确定修改清单后执行更正修复（源码/测试场景严守 `CONSTITUTION.md` 中 Team Lead 对源码/测试永久只读红线，由 Team Lead 统筹派发 Worker 更正修复并重过本地门禁；经双审确认的 `P0/P1` 与真实、低成本、不扩范围 `P2` 均须修复；仅纯主观风格偏好或超范围 `P2` 说明理由标 `REJECTED / DEFERRED`）；
     4. **调用原 2 位 reviewer 复审确认修复闭环**：修复完成后，**必须调用原 2 位 reviewer** 复审确认此前审出并确定要改的问题已真正修复闭环；
     5. **复审通过后必须再通过零历史问题上下文 Fresh-Pair 双盲审 0 P0/P1/P2 才能完结**：原 2 位 reviewer 复审通过后，Team Lead **必须**再派发一对全新上下文、严格只读且零历史问题上下文（**严禁注入任何此前审查出的问题上下文**）的 **Fresh-Pair** 审员，按步骤 1（各自 Focus 独立盲审 → 强制交叉互换 Focus 再盲审一遍）执行双盲审，直至确认 **0 P0/P1/P2**（且无分歧/待证实项）**才能完结**；若 Fresh-Pair 再次检出问题，则继续进入步骤 2–5（受对应阶段熔断上限约束：里程碑 A ≤ 3 轮、里程碑 B ≤ 3 轮、阶段 5 ≤ 2 轮，超限停机交人工裁决）。
3. **阶段 3A 本地自动门禁与最后阶段 Fresh-Pair 终验审查**：
   - **里程碑 B 结束前与阶段 3A 本地自动门禁（跨仓语言无关）**：凡涉及代码或配置改动，除单元测试与类型检查外，**必须以只读方式显式执行目标仓配置的 Linter / 格式化校验及 pre-commit 等效静态检查**（因安全红线严禁执行 `git commit`，绝不可依赖提交钩子兜底）；严格执行相对基线 0 新增 Error/Warning、禁止新增规避性 lint 抑制注释、不得静默跳过，三类检查全绿后方可进入 Fresh-Pair 终验。
   - **Fresh-Pair 终验审查与留痕**：全部实现完成且阶段 3A 本地自动门禁全绿后、`02_team_pre_pass.md` 冻结前，Team Lead 派发 **2 个不同 Focus、全新上下文、严格只读且禁止再派生子代理的审员**（`reviewer-arch-r<k>` + `reviewer-exec-r<k>`，仅读只读已决决策账本 `01_milestone_a_design.md` 与当前代码/测试证据，**严禁注入任何此前审查出的问题上下文**），派发后只要仍有运行中的子代理未完成必须调用 `wait_agent` 持续等待不得退出，并严格按上述 5 步强闭环执行（上限 3 轮）：① 先各自 Focus 独立盲审（其中 `reviewer-exec-r<k>` 必须核验并按需实跑上述测试、类型检查与 Linter / pre-commit 等效只读静态检查证据）→ **无论首轮是否审出问题，必须交叉互换 Focus 再盲审一遍**；② 仅当两轮盲审均 0 个 P0/P1/P2 且无分歧/待证实项时直接通过，只要审出任何问题或存在分歧则发起并发**交叉盘问（交叉确认）**确定要改的问题（**任何最终采信的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认**）；③ 确定要改的问题后（经双审确认的 `P0/P1` 与真实、低成本、不扩范围 `P2`），严守 Team Lead 对源码/测试永久只读红线，由 Team Lead 统筹派发 Worker 修复并重过 3A 本地门禁；④ 修复后调用**原 2 位 reviewer** 复审确认修复闭环；⑤ 原 2 位 reviewer 复审通过后，**必须**再派发零历史问题上下文的全新 **Fresh-Pair** 执行双盲审（含互换 Focus 再盲审）直至确认 **0 P0/P1/P2**（且无分歧/待证实项）**才能完结**（若再次检出问题则回流步骤 2–5，受里程碑 B ≤ 3 轮熔断上限约束）；通过后冻结落盘 `02_team_pre_pass.md`，必须完整记录测试、类型检查与 Linter / pre-commit 等效只读静态检查三类实测命令与结果。
4. **四层路径与 Symlink 安全校验**：在 B 写入、Collector 采集、阶段 4 对比重放与阶段 5 导入全程执行，全程采用 `lstat` 非跟随语义并强绑定载荷哈希。
5. **正交四维状态机与 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 绝对必需契约**：
   - 除阶段 0.0 Preflight 早停不建 run 目录外，只要建立了 `.memory/DEGRADED_REVIEW/<run_id>/` 目录，**`.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 即为绝对必需产物，严禁误放至 `.memory/report/<run_id>/manifest.json`**；
   - 必须满足静态 Schema v2（`"schema_version": 2` 必须为整数 `2`，**严禁**写为字符串 `"2.0"`；`status` 必须为包含 4 维字段的嵌套对象，严禁平铺顶层；顶层与 `applied_lessons[]` 均不允许额外未知字段）与 `state-machine.ts` 全部 10 组可达终态映射校验。
6. **「谁生成谁验证谁当场修复」同源校验与用户侧零泄漏边界（强制）**：
   - Team Lead 在**阶段 0 初始化 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 后**，以及**阶段 6A/6B 收口前**，均**必须**调用只读无锁工具 `ve_check_artifacts` 验证本轮产物（`.memory/DEGRADED_REVIEW/<run_id>/manifest.json`、`.memory/ve/pending_global_backprop.jsonl`、`.memory/ve/03-lessons.stats.json`），并顺带清查修复本仓内任何历史遗漏的 VE 产物校验问题，直至 `ve_check_artifacts` 返回全绿（`ok: true`）；
   - **用户侧展示与责任边界**：非用户自己改动造成的 Validation error/warning **不向用户展示**；若仍有遗漏，留待下次由归属仓自身的包工头或 Team Lead 发现并当场修复（严禁跨仓修改）；全局 `$VEH_HOME/ve/` 下产物归属 `Host Broker` 独占，单仓代理严禁读取或修改。
7. **阶段 6A 跨仓 Props 唯一新增来源、准入收敛与阶段 6B 结项回复正文说明（强制）**：
   - **唯一新增来源与准入收敛（阶段 6A）**：仅限 Team Lead（阶段 6A）新增写入 `.memory/ve/pending_global_backprop.jsonl`（Host Broker `/ve decide` 仅原地回写既有 `prop_id` 的 `status` 与 `decision_id`，绝不新增）；**负面清单（严禁提交）**：严禁提交具体代码实现细节、单仓/单次任务的一次性局部琐事、或很容易避免/发现的低价值内容浪费用户时间；**正向准入门槛**：仅允许提交经本轮实证、能切实提高效率、避坑、节省时间或容易忽视的高价值跨仓通用经验；**宁缺毋滥原则**：无符合标准项时允许且应当不提交任何 prop（绝不强行凑单）；每条达标提案严格遵守 ≤ 600B 脱敏规范（零源码/隐私/真实路径）与原有 6 键 JSONL Schema（`prop_id`、`run_id`、`target_file`、`summary`、`patch`、`status: "unreviewed"`）。
   - **结项回复正文的 Props 说明与 Merge 建议（阶段 6B）**：Team Lead 在阶段 6B 向用户回复的正文中，① 若本轮提交了提案，必须逐条清晰解释每个 prop 内容（含 `prop_id`、`target_file`、核心改动摘要）及其高价值依据；② 对每条提案明确给出处理建议——建议合入全局（`merged_global`）还是仅保留本地（`local_only`）及理由；③ 若本轮未提交任何 prop，则简明说明本轮无符合准入标准的高价值提案提交。
