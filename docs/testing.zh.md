# 测试策略

[English](testing.md) | 中文

本文说明本仓库的分层测试方式，以及保持绿色测试套件有意义的规则。命令见根目录 [AGENTS.md](../AGENTS.md)；相关 Agent Note 承载设计动机。

## 层级

- **单元测试**（`pnpm run test`）：vitest 运行包与示例的 `tests/**` 测试及 `scripts/**/*.spec.ts`；测试文件留在对应代码旁。每个注册表都有 HMR 安全测试（dispose 贡献 fiber 并断言清理完成）。优先覆盖边界情况、错误路径、事件顺序、并发竞态与永久约定回归测试（`packages/core/agent-loop/tests/contract-regressions.spec.ts`）。
- **覆盖率门禁**（`pnpm run test:coverage`）：对 `packages/*/*/src` 按文件 100% 覆盖。未覆盖行往往是应删除的死代码，而非待补测试。行覆盖率必要但不充分：它证明行被执行过，不证明交付行为正确。`packages/shell/pwsh-local/src` 需真实 `pwsh`：缺少时执行器套件自动跳过且 `vitest.config.ts` 本地豁免，而 CI 自带 `pwsh` 按完整标准执行。
- **真实 API e2e**（`pnpm run test:e2e`）：带密钥测试调用真实提供方 API，包括 DeepSeek 与各自密钥控制的提供方冒烟测试；缺少密钥时套件自动跳过，使 keyless CI 保持绿色（[真实 API e2e Agent Note](../.agents/notes/implemented/testing/2026-06-19-real-api-e2e-ci.zh.md)）。
- **所属位置的预期输出**（`pnpm run test:expected`）：无录制会话往返的无密钥组装 CLI/进程预期。驱动使用 `*.expected.e2e.ts`，并与 `tests/expected/` 同属一处；CI 针对构建产物运行。包/脚本预期用 `test`，浏览器预期用 `test:web`。
- **性能基准**（`pnpm run test:bench`；必需的 Linux PR gate `node 24 / benchmarks`）：`benchmarks/` 按用户路径组织门禁。先构建 library 和 worker；被计时代码在纯 Node 下运行，不用 TSX。合成输入执行耗时、堆和缩放预算；包内 `.perf.ts` 保留为诊断（[规则](../.agents/notes/implemented/testing/2026-09-04-session-open-performance-gate.zh.md)）。
- **快照**（`pnpm run test:snapshot`）：顶层场景最高已录制 parent generation 同时提供输入和模型回放，并作为预期持久化结果。parent 为 `session[.vN].jsonl`，child 为 `session.<ordinal>[.vN].jsonl`（v0 省略 `.v0`，正版本用小写 `.vN`），且与 header 一致。进程场景通过 `dsh` 启动：headless 负责一次性行为，SDK 负责持久控制，ACP 负责自动化协议，Web 在同一 Session 旁保留浏览器/ARIA 证据。`snapshot.yml` 声明 profile、组合/请求头类别、录制策略、例外元数据与 workspace 事实。带类型 token 保留父子关系；仅请求头 pin 拥有 prompt/schema sidecar。变更 workspace 的场景独立比较 `workspace.expected/`，record/refresh 绝不改写。transcript 变化用 `test:snapshot:record`，回放输入仍有效用 `test:snapshot:refresh`；须审查每处 diff。
- **Web 浏览器快照**（`pnpm run test:web`；必需的 Linux PR 门禁）：先构建插件 CSS，再用 Chromium 比较会话驱动的 `snapshots/web/` 与纯 UI 的 `apps/web/tests/expected/` 输出（模型/推理强度选择器也在 WebKit 运行）。CI 强制只读 `DSH_SNAPSHOT=replay`；record/refresh 留在本地，每处 diff 均须评审（[web 车道](../.agents/notes/implemented/testing/2026-07-24-web-gui-browser-e2e-lane.zh.md)、[CI 说明](../scripts/run-web-snapshots.ts)）。

Session fixture 保留 header 与 payload，省略正文 seq/time envelope，由 replay 合成。Replay、record 与 refresh 选择每个角色的最高 generation。当前 fixture 使用[写入格式](session-format-status.zh.md)，每事件一行并嵌入紧凑 Assistant stream。历史 fixture 保留已发布表示；显式 `sessionFormat` 所有者保留迁移覆盖。按[格式版本实操手册](cookbook/adding-a-session-format-version.zh.md#snapshot-successors)添加后继代际，不改动前代。

## spec 如何被执行

fork 出的 worker 并发运行 spec，coverage gate 拆成[并发 partition](../scripts/coverage-partitions.ts)与同 job 其它门禁并行，自托管 runner 共用同一宿主机和卷。仅进程隔离——端口、可预测路径、外部命名空间和继承子进程不隔离。为每个资源负责到 teardown。仅单独运行通过的 spec 是测试缺陷，而非 runner 不稳定。[dsh-ci-test-reliability](../.agents/skills/dsh-ci-test-reliability/SKILL.md) 负责分配、恢复、同步、超时预算、平台与 teardown 规则；其 [flake 诊断流程](../.agents/skills/dsh-ci-test-reliability/references/ci-flake-diagnosis.md)归类概率性失败。[fork 意外退出](../scripts/coverage-fork-diagnostics.ts)报告 PID、文件、退出码和信号。

## 带密钥策略：推理（inference）在这里很便宜

我们是 DeepSeek，不要吝惜真实 API 测试。无密钥测试仅证明底层通路；带密钥运行才能证明 agent 对接真实模型正常工作。覆盖文件写入提示词、多轮对话、工具使用与流中取消。价值最高的是**冒烟测试**：启动已交付 `dsh` profile、发送一条提示词并检查外部世界，捕获 mock 无法发现的「单测全绿、产品坏了」问题（[事故复盘 0001](postmortem/0001-acp-default-export-drops-inject.zh.md)）。自动跳过让无密钥 CI 和贡献者不受阻塞，并非成本信号。Profile 集成测试位于 `apps/cli/tests/profiles/`；包组合留在包测试中。

## 优先使用真实实现而非 mock

只 mock 开销高或不确定的边界（LLM 适配器、网络、时钟）；下游一切保持真实。手写替身只证明桥接层搬运字节，不证明交付工具符合断言。桥接工具调用测试把真实工具注册表与管线留在脚本化 mock 模型下游：`makeBridgeHarness()` 挂载 loop、会话存储、工具注册表与 JSONL 持久化，仅 mock `MockAdapter`（`packages/acp/acp/tests/harness.ts`）。

恢复测试按步骤区分分片前与分片后的失败，并证明失败分片不会派生出消息或工具副作用。覆盖耗尽、取消、策略组合、持久化、状态、协议计数、会关闭传输的空闲超时，以及交付的 Loader 组合。

## 验证外部世界，而非自我报告

e2e 断言应重新运行命令或从外部重新读取文件；对 agent 自身输出做关键词探测会让作弊 agent 通过。断言未修改文件逐字节一致。e2e 测试自行管理资源：测试内创建，`afterEach` 释放（即使失败/重试/超时）；共享 fixture 放在 `tests/harness.ts`，绝不放在另一 `*.e2e.ts`（导入 spec 会重注册 `describe` 并重复真实 API 调用）。

## 测试真实入口路径

- 产品可见的插件必须有一个非单元的真实组合测试。手动构建的 `ctx.plugin(...)` 套件不够：通过 Loader 和 app/process 启动仅用于测试的 `cordis.yml`，只 mock 外部服务或非确定性输入，断言模型可见的请求/日志、持久状态或用户可见输出。不要把 opt-in 选项混入交付默认值。
- 守卫只有在回归能让它失败时才有效。对于无 `inject` 的插件（bundle/组合插件），默认导出替换具名导出时 Loader 冒烟仍绿——须添加 `expect('default' in mod).toBe(false)` 加 `unwrapExports` 往返断言，并验证：引入回归、观察变红、回退。
- 「真实入口路径」指已发布产物：包 `bin` 在普通 `node` 下运行构建后的 `lib/bin.js`，暴露 tsx 掩盖的失败（结算竞态、模块解析、被吞掉的加载失败）。非 index 运行时入口（`lib/process.js`）与多 bundle 共享单例（`packages/sdk/server/tests/built-scope-carrier.e2e.ts`）同理。保持构建产物冒烟绿色（`packages/examples/*/tests/built-bin.e2e.ts`、`packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts`），并断言真正缺失的配置非零退出。

## 测试解析：仅限源码

- 每个 vitest 配置启用 Vite `resolve.tsconfigPaths: true`，向上查找最近 `tsconfig.json` 并继承 `tsconfig.base.json` 源码 `paths`；`vitest.snapshot.config.ts` 与 `vitest.web.config.ts` 同时将该 `paths` 镜像至 `resolve.alias`，覆盖根 `tsconfig.json`（`files: []`）下的快照套件与被排除的 Web E2E 套件。工作区裸导入因此解析到 `src`（[布局](development.zh.md#typescript-project-layout)），绝不走构建后的 `lib/`，避免陈旧产物加载重复单例。构建产物仅在显式指定时使用：`lib` 模式子进程与构建冒烟测试。

## 测试子进程启动模式

- CI 与已有构建产物的测试通道通过共享双模式启动器，从构建后的 `lib/` 运行每个 profile 或 Cordis 配置子进程。不要为这些子进程手写 `--import tsx`。
- 不加载 Cordis 的协议与操作系统 fixture 直接通过 Node 运行使用可擦除语法的 `.ts` 文件，不经过 tsx 或根路径映射。
- 只有测试对象本身是源码路径解析时，才可以选择 `src`；在测试中写明这一约定。

## 何时需要快照测试

每项非平凡的模型、协议或人类可见变更，都在同一 PR 中添加或更新无密钥录制会话场景；包级、e2e、仅 mock 和理由证据不能取代组装后的 transcript。Headless、SDK、ACP 和 Web 录制分别位于 `snapshots/session/`、`snapshots/sdk/`、`snapshots/acp/` 和 `snapshots/web/`；Web 渲染可借用另一场景的规范会话。非会话预期输出留在所属应用、包或脚本的 `tests/expected/` 下且不用 `*.snapshot.ts`。[`dsh-session-snapshot`](../packages/test-support/session-snapshot/README.zh.md) 拥有存储规则和 profile 适配器。Agent loop、会话生命周期和 `SessionEventMap` 变更应更新两个 SDK 投影：`snapshots/sdk/` 拥有 TypeScript，[Python 运行时 CI](../.github/workflows/ci-master.yml) 拥有 `scripts/snapshots/python-sdk-single-exe/`。新增 capability seam、生命周期或 transcript 变体应在计划阶段列出每个必需层级。
