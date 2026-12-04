# 02 — Team Lead 执行与 Fresh-Pair 审查规范（Team Workflow）

1. **阶段 0.0 Preflight（早停不建 run 目录）**：依次核验定稿冻结守门（含 `DRAFT_ONLY / NOT_FROZEN` 拦截报 `DRAFT_NOT_FROZEN` 与 `FROZEN_PROOF` 磁盘状态/SHA-256 校验报 `PROMPT_NOT_FROZEN`）以及 Agent Teams 工具可用性（不可用报 `TEAM_MODE_REQUIRED`）；任一未过均直接停机，不建空 run 目录、不写 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 与 `06_finalize.md`。
2. **里程碑 A / B 常规双审：复审 vs Fresh-Pair 盲审 + 先交叉盲审、落单再交叉确认**：里程碑 A 与里程碑 B 各自上限 3 轮，阶段 5 返工上限 2 轮；
   - **复审 vs Fresh-Pair 盲审硬区分**：① **复审（Re-review）**针对修复后的问题核验闭环，必须回到**原提出问题的 reviewer**；② **Fresh-Pair 审查**必须派发全新上下文审员且**严禁注入任何此前审查出的问题上下文**（零历史问题上下文），执行真正独立的全新盲审。
   - **先交叉盲审 → 仅落单问题/分歧再交叉确认 → 双审确认方采信**：任何轮次的架构/执行双审均须**先由 2 位审员互不见对方结论执行独立交叉盲审**；当两位审员审查同一对象、双方结论一致（均 `APPROVE`）且均无有效问题（0 个 P0/P1/P2 且无分歧/待证实项）时，免除无意义的交叉质询轮次直接收敛进入下一阶段；仅当盲审后仍有单方检出的**落单问题**或双方结论不一致/存在分歧待证实项时，才进入 **1 轮并发交叉确认（交叉质询）**去重与核验，严禁跳过；**任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉确认达成双审确认**；经双审确认的 `P0/P1` 与真实、低成本、不扩范围 `P2` 均须修复（仅纯主观风格偏好或超范围 `P2` 说明理由标 `REJECTED / DEFERRED`）。
3. **阶段 3A 本地自动门禁与最后阶段 Fresh-Pair 终验审查**：
   - **里程碑 B 结束前与阶段 3A 本地自动门禁（跨仓语言无关）**：凡涉及代码或配置改动，除单元测试与类型检查外，**必须以只读方式显式执行目标仓配置的 Linter / 格式化校验及 pre-commit 等效静态检查**（因安全红线严禁执行 `git commit`，绝不可依赖提交钩子兜底）；严格执行相对基线 0 新增 Error/Warning、禁止新增规避性 lint 抑制注释、不得静默跳过，三类检查全绿后方可进入 Fresh-Pair 终验。
   - **Fresh-Pair 终验审查与留痕**：全部实现完成且阶段 3A 本地自动门禁全绿后、`02_team_pre_pass.md` 冻结前，Team Lead 派发 **2 个全新上下文、严格只读且禁止再派生子代理的审员**（`reviewer-arch-r<k>` + `reviewer-exec-r<k>`，仅读只读已决决策账本 `01_milestone_a_design.md` 与当前代码/测试证据，**严禁注入任何此前审查出的问题上下文**）**先互不见对方结论执行独立交叉盲审**（上限 3 轮），其中 `reviewer-exec-r<k>` 必须核验并按需实跑上述测试、类型检查与 Linter / pre-commit 等效只读静态检查证据；若两位审员对同一对象均 `APPROVE` 且 0 个 P0/P1/P2、无分歧/待证实项则免除交叉质询直接通过，仅当盲审后仍有单方检出的**落单问题**或分歧时强制执行 **1 轮并发交叉确认（交叉质询）**，且**任何最终采信的有效问题必须经过 2 位 reviewer 同时检出或经交叉确认达成双审确认**；查出经双审确认的 `P0/P1` 回流 Worker 修复并重过 3A 后，须先回到**原提出问题的 reviewer** 执行复审验证修复闭环，再按需派发零历史问题上下文的全新 Fresh-Pair 执行独立盲审；查出经确认的真实 `P2` 一并修复后回原审员轻复核收口；通过后冻结落盘 `02_team_pre_pass.md`，必须完整记录测试、类型检查与 Linter / pre-commit 等效只读静态检查三类实测命令与结果。
4. **四层路径与 Symlink 安全校验**：在 B 写入、Collector 采集、阶段 4 对比重放与阶段 5 导入全程执行，全程采用 `lstat` 非跟随语义并强绑定载荷哈希。
5. **正交四维状态机与 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 绝对必需契约**：
   - 除阶段 0.0 Preflight 早停不建 run 目录外，只要建立了 `.memory/DEGRADED_REVIEW/<run_id>/` 目录，**`.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 即为绝对必需产物，严禁误放至 `.memory/report/<run_id>/manifest.json`**；
   - 必须满足静态 Schema v2（`"schema_version": 2` 必须为整数 `2`，**严禁**写为字符串 `"2.0"`；`status` 必须为包含 4 维字段的嵌套对象，严禁平铺顶层；顶层与 `applied_lessons[]` 均不允许额外未知字段）与 `state-machine.ts` 全部 10 组可达终态映射校验。
6. **「谁生成谁验证谁当场修复」同源校验与用户侧零泄漏边界（强制）**：
   - Team Lead 在**阶段 0 初始化 `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` 后**，以及**阶段 6A/6B 收口前**，均**必须**调用只读无锁工具 `ve_check_artifacts` 验证本轮产物（`.memory/DEGRADED_REVIEW/<run_id>/manifest.json`、`.memory/ve/pending_global_backprop.jsonl`、`.memory/ve/03-lessons.stats.json`），并顺带清查修复本仓内任何历史遗漏的 VE 产物校验问题，直至 `ve_check_artifacts` 返回全绿（`ok: true`）；
   - **用户侧展示与责任边界**：非用户自己改动造成的 Validation error/warning **不向用户展示**；若仍有遗漏，留待下次由归属仓自身的包工头或 Team Lead 发现并当场修复（严禁跨仓修改）；全局 `$VEH_HOME/ve/` 下产物归属 `Host Broker` 独占，单仓代理严禁读取或修改。
