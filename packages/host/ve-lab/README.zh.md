---
description: "内置 VE Lab 工作流模拟服务端：脚本化与手动 LLM 提供方、作用域 VE 工具、步骤前提醒钩子、不变量审计器、侧车日志与鉴权控制路由。"
kind: "package-reference"
---

# @deepseek-ai/dsh-host-ve-lab

[English](README.md) | 中文

## 概述

将 `dsh-host-ve-lab` 与浏览器配套插件 `dsh-client-ui-ve-lab` 结合使用，可在真实的 VoiceEdge Harness 代理循环内运行确定性的 VoiceEdge 工作流模拟。它注册了 `ve-lab` LLM 提供方（`ve-lab-scripted`）、五个作用域 VE 工具、`agent/pre-step` 提醒与不变量审计钩子、位于 `.memory/ve-lab/` 下的 JSONL 侧车存储、鉴权控制路由以及零 DOM 的 Node 无头运行器（`./headless`）。实验状态严格隔离在侧车文件中，绝不写入 `ve/*` 会话事件。

## 目录

- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="model-experience"></a>
## 模型体验

### 脚本化提供方、工具与步骤前提醒

#### 模型看到什么

当会话选择 `ve-lab` 提供方时，模型会看到五个作用域 VE 工具（`ve_submit_review`、`ve_run_verification`、`ve_record_attempt`、`ve_advance_stage` 与 `ve_get_workflow_guide`，其中子代理会话排除四个写入工具），以及每步执行前经由 `agent/pre-step` 追加的一条 `ve-lab` 提醒消息。

#### Token 影响

非 `ve-lab` 会话零新增工具、零注入消息。在 `ve-lab` 会话中，五个工具 schema 与紧凑的逐步骤阶段提醒仅增加与活跃步骤成比例的有界提示词开销，而辅助请求（`purpose !== undefined`）会直接短路，不写入侧车也不推进脚本。

#### KV Cache 影响

同一会话内各步骤的工具声明保持稳定，且逐步骤提醒经由 `agent/pre-step` 追加到消息列表尾部而非改写系统提示词前缀，从而在多轮之间保持前缀缓存完整。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **垂直切片 1 范围。** 内置脚本场景当前在完整的 34 节点、43 边、20 阶段 `WORKFLOW_STATE_GRAPH` 上实现了 `L08`（`audit-lead: reviewing`）；其余 19 个关卡脚本推迟至后续切片。
- **进程内单步暂停闸门。** 待处理的单步暂停等待者驻留在宿主进程内存中，并在中止或插件卸载时干净释放；跨重启暂停持久化推迟实现。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护上下文 — 点击展开</summary>

无。

</details>
