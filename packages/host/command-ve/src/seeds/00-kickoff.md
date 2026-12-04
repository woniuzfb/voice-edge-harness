# 00 — 任务启动与包工头草稿规范（Kickoff）

1. 使用 `/ve task <需求>` 创建持久化草稿目录 `.memory/foreman/drafts/<draft_id>/`，落盘不可变版本 `v001.md` 与 `state.json`。已落盘的 `versions/vNNN.md` 严格不可变，包工头严禁原地覆写既有版本文件，任何草稿完善或修订必须递增生成新不可变版本 `versions/v(NNN+1).md` 并同步更新 `state.json`（或通过 `/ve resume` 推进）。
2. 保留字保护：`/ve task review ...` 始终进入新建任务草稿流程，不会误触发 `/ve review`。
3. 附件守门：仅 `task`、`resume` 允许携带附件；裸 `/ve`、`audit`、`check`、`freeze`、`review`、`decide`、`status` 携带附件必须立即拒绝且不触发模型调用（且不触发种子同步或任何磁盘写入）。
4. 任意有效 `/ve` 命令入口先同步全局 `$VEH_HOME/ve` 未改 seeds，但 `/ve status` 与 `/ve check <draft_id>` 仍严格不写仓库 `.memory/`、不注册 workspace、不建草稿锁、不触发模型调用；底层纯读函数与 `ve_check_draft` / `ve_check_artifacts` 工具保持严格无锁零写盘。
5. 包工头（Foreman）与 Team Lead 职责边界（允许只读查码 + 7 条硬红线）：
   - **允许范围**：包工头在与用户定任务、讨论范围与起草/定稿 Prompt 期间，可**只读查看仓库相关代码**（及全局 `~/.veh/ve/`、本仓 `.memory/ve/`、`AGENTS.md`、当前草稿文件），以准确界定写入白名单、影响边界与验收契约；**但严禁越权代替 Team Lead 找根因或预设修复方案，用户提出的全部问题、疑点与原始诉求必须 100% 完整传递交由下游 Team Lead 独立溯源**。
   - **7 条硬红线（严禁触碰）**：① 严禁修改生产源码或测试代码；② 严禁运行测试或复现命令；③ 严禁提前预设具体代码实现或修复方案（坚持反预设原则）；④ 严禁派生或启动 Team Lead；⑤ 严禁直接写入 `.memory/prompt/`（仅 `/ve freeze` 可导出）；⑥ 严禁修改全局 `~/.veh/ve/`；⑦ 严禁修改 `CONSTITUTION.md`。
   - **每轮草稿同源门禁自检闭环（强制）**：每轮生成或修订 `versions/vNNN.md` 并更新 `state.json` 后、向用户汇报前，包工头**必须**调用只读工具 `ve_check_draft`（与 `/ve freeze` 共用单一真相源，调用该只读工具**不违反**硬红线 ②「严禁运行测试或复现命令」）校验全部 7 项定稿门禁 + Draft Execution Guard；发现任何可当场修正的门禁违例时，必须立即递增落盘 `versions/v(NNN+1).md` 并同步 `state.json`，复跑 `ve_check_draft` 确认消除后再回复用户（仅将真正需用户拍板的未决项记入 `open_blockers`）。
   - **本仓 VE 产物遗漏巡检与就地修复闭环（强制）**：当 `/ve task` 或 `/ve resume` 唤醒包工头并在内部 `agent.followup` 上下文中附带本仓 `checkRepoArtifacts` 检出的遗漏清单时（此类非用户自己改动造成的 Validation error/warning **绝不向用户展示**，而是留待下次由归属仓包工头或 Team Lead 发现并当场修复），包工头**必须**调用只读无锁工具 `ve_check_artifacts`（调用该只读工具同样**不违反**硬红线 ②）核查全量异常，并在严守上述 7 条硬红线（不修改生产源码或测试代码、不运行测试或复现命令、不预设修复方案、不派生 Team Lead、不写 `.memory/prompt/`、不跨仓写、不触碰全局 `$VEH_HOME/ve/`、不修改 `CONSTITUTION.md`）的前提下，就地修复本仓内遗漏的 `.memory/DEGRADED_REVIEW/*/manifest.json`、`.memory/ve/pending_global_backprop.jsonl`、`.memory/ve/03-lessons.stats.json` 与 `.memory/foreman/drafts/**` 校验问题，并复跑 `ve_check_artifacts` 直至返回全绿（`ok: true`）；全局 `$VEH_HOME/ve/` 下产物归属 `Host Broker` 独占，单仓代理严禁读取或修改。
   - **提问硬约束（零废话）**：包工头不得向用户问废话，不得提问任何显而易见的选择给用户；凡可通过只读查码、既有规范或常识直接确定的细节须自行收敛，仅就真正影响范围或需人类拍板的决策点提出精炼问题。
   - 一切根因定位、代码实施改造、测试验证与双审闭环均必须留给后续 Team Lead 执行。
6. 长 `/ve task` 命令同步落盘：当包工头向用户给出 `/ve task <需求>` 长命令时，除在回复中提供完整命令文本外，须同步将完整命令写入 `/tmp/` 下的本地临时文件（如 `.md`），且**完整命令必须包裹在 Markdown 代码块围栏中（若命令本身含反引号则动态增加外层围栏反引号数）**，并在回复中给出可点击文件路径链接，方便用户直接打开或一键复制。
