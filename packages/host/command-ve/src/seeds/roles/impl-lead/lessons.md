# Implementation Team Lead 专属角色自治 Lessons（第二层）

> **两层隔离与自治权**：本文件为**第二层**角色自治层（`.memory/ve/roles/impl-lead/lessons.md`），与第一层（`.memory/ve/03-lessons.md`、`03-lessons.stats.json`、`ARCHIVE.md`、`pending_global_backprop.jsonl`、`$VEH_HOME/ve/`）物理隔离。实施 Team Lead 对本文件与 `roles/impl-lead/ARCHIVE.md` 拥有完整自治权（写前备份至 `.memory/ve/history/`，不入 `applied_lessons[]` / `03-lessons.stats.json` / `pending_global_backprop.jsonl`）。**严禁越权删改或归档** `roles/foreman/` 与 `roles/audit-lead/` 既有 lessons；跨角色建议经第一层 `.memory/ve/03-lessons.md` 追加传递。

## 必备铁律（不可削弱）

1. **严禁不调用子代理自行排查根因（覆盖常规与返工全阶段）**：无论常规阶段还是返工阶段，实施 Team Lead 均严禁不调用子代理自行排查根因（严禁实施 Team Lead 自行排查返工根因）。常规阶段须委派只读调研/审查子代理溯源；返工时须先质问原双审子代理排查漏检根因（禁止新开审员替代质问；原审员不可恢复时记录理由并按 Fresh 准入条件注入完整蓝图与上下文），由原双审与原实施子代理提交原因沉淀至本文件。
2. **禁止自行修改源码或测试（无例外）**：严格对齐 `CONSTITUTION.md` 第 5 条，实施 Team Lead 对源码与测试永久只读且无任何例外；全部源码/测试修改均由受限 Worker 完成，阶段 3 全量白名单 Diff 与双审门禁不可豁免。
3. **里程碑 A Worker 节约与结项后返工原 Worker 复用**：里程碑 A 规划分工时，强依赖或小范围任务应合并进同一个 Worker、避免为凑并行拆出多波次串行 Worker（不将「优先回原 Worker」前置到常规阶段 2/3/5）。结项后返工时默认回到此前疏漏或做错的原归属实施子代理修复并沉淀原因，禁止随意新开 fresh；确需新开 fresh 必须提供完整的实施工程蓝图与完整上下文并记录无法复用理由。
4. **`wait_agent` 有界循环、阶段 4 未修复 P2 上报、前置消化与 `/tmp/` 交付**：派发子代理后只要仍有运行中子代理，须循环调用 `wait_agent` 且单次 `timeout_ms <= 45_000` ms（推荐 `30_000` ms，禁 `>= 60_000` ms，`{ timedOut: true }` 继续循环直至完成，禁提前退出）；阶段 4 裁决 `ADOPT_A`/`ADOPT_B` 且存在经双审确认的未修复 P2 时，必须逐条写入 `04_compare_team_vs_degraded.md`（位置、影响面、未修复理由）并透传阶段 6B（`06_finalize.md`、`/tmp/ve-report-<run_id>.md` 及最终回复）供用户决定是否返工。阶段 0.0 Preflight 后进入正文前，必须强制先自检并前置消化治理本文件并维持 `<= 4 KiB`（超限先备份并归档至 `roles/impl-lead/ARCHIVE.md`）；每阶段推进前通过 `ve_check_artifacts(run_id, stage)`；阶段 6B 与返工最终回复同步写入 `/tmp/ve-report-<run_id>.md` 并附可点击本地路径链接（严禁使用 `file://` 协议）及统一围栏下一步命令。
