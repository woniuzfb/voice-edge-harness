---
description: "面向人工交互的 /ve 斜杠命令插件，用于管理持久化 Foreman 草稿、外部提示词审计与跨仓库回传工作流。"
kind: "package-reference"
---

# @deepseek-ai/dsh-command-ve

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-command-ve` 在 Host 命令平面上注册 `/ve` 斜杠命令，用于管理持久化 Foreman 草稿、生成外部审计提示词、检查并冻结草稿到 `.memory/prompt/`，以及审阅和裁决跨仓库回传提案。当可选的 `tools` 服务挂载时，本包还会注册只读的 `ve_check_draft` 工具，使当前 Agent 在向用户汇报前能校验全部冻结检查项。请将其用于挂载了 `@deepseek-ai/dsh-commands` 的交互式部署。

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

将 `@deepseek-ai/dsh-command-ve` 与 `@deepseek-ai/dsh-commands` 一同组合。插件导出 `name = 'command-ve'`，声明 `inject = ['commands']`，并定义空的 `Config` schema（`Schema.object({})`）。当 `workingDirectory` 与 `tools` 服务存在时按需使用。

```yaml
- id: commands
  name: '@deepseek-ai/dsh-commands'
- id: command-ve
  name: '@deepseek-ai/dsh-command-ve'
```

### 命令参考

全部 10 个入口均按会话工作目录（依次为 `workingDirectory` 服务、`session.header.cwd`、`process.cwd()`）解析目标仓库根目录，并在 `getVehHome()` 下定位全局 VE 权重（`$VEH_HOME/ve` 或 `~/.veh/ve`）。

| 输入 | 结果 |
|---|---|
| `/ve` | 返回只读状态快照以及用法说明 |
| `/ve status` | 返回只读状态快照（VEH 主目录、仓库根目录、种子版本、活动草稿、待处理日志项与提案计数） |
| `/ve task [requirement]` | 确保全局种子就绪、对账决策日志、注册工作区、可选在 `.memory/foreman/drafts/<draft_id>/` 下创建新草稿，并向 Agent 提交 Foreman 唤醒追问消息 |
| `/ve resume <draft_id> [note]` | 恢复已有草稿，将人工编辑捕获为新的不可变版本，并提交 Foreman 唤醒追问消息 |
| `/ve revise <draft_id> <instruction_or_review_path>` | 将草稿推进到新的不可变版本（或取代已冻结草稿以创建新草稿），并提交 Foreman 唤醒追问消息 |
| `/ve audit <draft_id> [--loop [--max-rounds N]]` | 生成单轮或多轮外部审计提示词（`--max-rounds` 默认为 `5`） |
| `/ve check <draft_id>` | 对全部 7 项冻结检查与草稿执行守卫运行只读、无锁预检 |
| `/ve freeze <draft_id>` | 校验全部冻结检查并将冻结后的提示词导出至 `.memory/prompt/` |
| `/ve review [--include-deferred]` | 扫描已注册仓库并汇总待审阅（及可选的已暂缓）回传提案 |
| `/ve decide <prop_id> <merged_global\|local_only\|rejected\|deferred> [--next-review-at <ISO>] [note]` | 记录持久化提案裁决；`deferred` 必须提供 `--next-review-at <ISO>` |

**无冲突前缀短表达规则：**
- 一级子命令与 `/ve decide` 决策枚举值均支持大小写不敏感的唯一无冲突前缀短表达（例如 `/ve d`、`/ve de` 解析为 `/ve decide`，`m`、`me`、`merge` 解析为 `merged_global`）。
- 当输入前缀匹配多个候选时（例如 `r`、`re`、`rev`、`revi`），命令会立即拒绝执行并列出冲突候选项。
- 所有 `--` 长选项标志（`--loop`、`--max-rounds`、`--include-deferred`、`--next-review-at`）以及动态参数（`draft_id`、`prop_id` 等）保持精确匹配。
- 附件门禁基于解析后的规范子命令生效，歧义短表达或受限子命令的短表达携带附件时一律拒绝。

### 附件校验

`/ve` 声明了 `input.attachments = true`，`parseVeCommand` 仅允许 `/ve task`、`/ve resume` 和 `/ve revise` 携带附件。单独的 `/ve` 以及 `audit`、`check`、`freeze`、`review`、`decide`、`status` 会在任何状态变更前立即拒绝附件。

### 可选的 `ve_check_draft` 工具

当 `ctx.inject(['tools'])` 满足时，插件会注册只读、并发安全的 `ve_check_draft` 工具，输入为 `{ draft_id: string, cwd?: string }`。它与 `/ve check` 和 `/ve freeze` 共享 `checkDraftGates`，返回 `{ ok, draft_id, status?, revision?, current_version_file?, current_version_sha256?, failures }`，并渲染简洁的通过或失败摘要。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Cordis 插件入口，在 `ctx.commands` 上注册 `/ve` 并在 `ctx.tools` 上按需注册 `ve_check_draft` |
| [`src/cli.ts`](src/cli.ts) | 确定性子命令解析器、`draft_id` 校验与附件检查 |
| [`src/handler.ts`](src/handler.ts) | 命令分发器、Foreman 唤醒提示词构造器以及状态/检查格式化器 |
| [`src/drafts.ts`](src/drafts.ts) | 不可变草稿生命周期、审计提示词生成与冻结检查 |
| [`src/broker.ts`](src/broker.ts) | 仓库注册、状态快照、提案汇总与决策日志对账 |
| [`src/seeds.ts`](src/seeds.ts) | 在 `getVehHome()` 下安装全局 VE 种子文件 |
| [`src/state-machine.ts`](src/state-machine.ts) | 运行清单状态评估与确定性终态判定 |
| [`src/schemas.ts`](src/schemas.ts) | 草稿状态与运行清单的 schema 校验 |
| [`src/path-safety.ts`](src/path-safety.ts) | 路径约束、符号链接拒绝与 SHA-256 辅助函数 |
| [`src/types.ts`](src/types.ts) | 命令、草稿与运行清单的共享 TypeScript 接口 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [VEH 主目录解析器](../../util/veh-home/README.zh.md)——解析 `$VEH_HOME` 并与 `$DSH_HOME` 严格隔离。
- [命令服务](../../interaction/commands/README.zh.md)——Host 命令注册表与分发契约。

-----

<a id="model-experience"></a>
## 模型体验

### 来自 `/ve task`、`/ve resume` 与 `/ve revise` 的 Foreman 唤醒追问

#### 模型可见内容

当用户运行 `/ve task`、`/ve resume` 或 `/ve revise` 时，处理器会调用 `invocation.agent.followup` 提交一条用户消息，其中包含已接纳的附件以及由 `buildForemanFollowupPrompt` 构造的文本。该文本说明仓库根目录、全局与仓库级 VE 权重路径、7 条 Foreman 红线、存在草稿时的活动草稿目录与版本文件，以及待审阅提案计数。只读与管理子命令（`/ve`、`status`、`audit`、`check`、`freeze`、`review`、`decide`）直接向 UI 返回命令输出，不提交模型消息。

#### Token 影响

每次 `/ve task`、`/ve resume` 或 `/ve revise` 调用都会向会话历史追加一条用户消息，包含唤醒提示词文本及任何附加的图片或文件块。其余 `/ve` 子命令与被拒绝的调用不增加任何模型 token。

#### KV Cache 影响

追加唤醒追问消息仅在对话末尾扩展会话历史，保留先前已缓存的前缀，不会使更早的记录失效。

### 只读的 `ve_check_draft` 工具

#### 模型可见内容

当 `tools` 服务已挂载时，模型会看到 `ve_check_draft` 工具定义（必填 `draft_id`，可选 `cwd`）。每次调用返回由 `formatDraftGateCheckResult` 生成的单行通过消息或项目符号失败列表。

#### Token 影响

挂载该工具会向请求 schema 列表增加一个紧凑的工具定义，每次调用增加少量 JSON 参数载荷以及简洁的通过或失败文本结果。

#### KV Cache 影响

`ve_check_draft` 工具定义在插件挂载时注册一次并在各轮之间保持静态，因此会保留提示词与工具定义的 KV cache 前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **需要交互式命令平面**——`/ve` 注册在 `ctx.commands` 上，需要 UI 命令适配器；不带命令适配器的无头或自动化运行时无法直接调用斜杠子命令。
- **无运行时配置项**——`Config` 为空 schema（`Schema.object({})`）；全局 VE 存储位置仅通过 `VEH_HOME`（默认 `~/.veh`）控制。
- **草稿冻结检查依赖本地文件系统**——`checkDraftGates` 与 `ve_check_draft` 直接检查本地仓库工作树与 `.memory/foreman/drafts/`，不经由远程或虚拟文件系统抽象。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
