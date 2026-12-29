---
description: "独立 VE Lab 工作流模拟器页面，内置原生会话视图、多角色视角切换、故障注入与实时不变量诊断。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-ve-lab

[English](README.md) | 中文

## 概述

VE Lab 客户端插件在 `sidebar.panellist` 注册独立的 `ve-lab` 入口，并注册与 `ui-schedule` 对齐的独立 `main` 面板（`key: 've-lab'`）。独立页面内原生嵌入 VEH 的 `conversation.content` 工厂（`Chat` 与 `Trajectory` 视图），并配备控制与诊断侧栏，覆盖三个主导角色（`foreman`、`audit-lead`、`impl-lead`）、派生子代理视角、全部五项故障开关（含 `subagent_leak`）、暂停/单步/继续执行、手动模拟模型工具调用与实时不变量诊断。普通会话绝不触发 `_ve_lab/state` 请求，实验会话仅隔离运行在内存中且零磁盘写入。

## 目录

- [使用此包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

在 Web 组合中与 `@deepseek-ai/dsh-host-ve-lab` 一并挂载此插件。点击左侧导航栏中的 **VE Lab** 打开独立模拟器页面，首次挂载时会自动通过 `POST _ve_lab/sessions` 启动默认内存实验会话（在打开 VE Lab 之前，普通会话保持零 `_ve_lab/*` 请求）。可随时切换角色或场景切片，在 **Chat** 或 **Trajectory** 模式下检查实时会话，在根主导角色与派生子代理视角间切换，开关五项故障标志，暂停/单步/继续执行，入队手动模拟模型工具调用（含 `subagent_fork`），复制 `diagnostics.json`，或直接重置内存实验状态。

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节 — 点击展开</summary>

`src/client/ve-lab-source.ts` 是无 React 依赖的数据源与 `SessionReference` 生命周期管理器。它从不订阅 `ctx.sessions.list`，确保 VE Lab 页面未挂载时普通会话零 `_ve_lab/state` 请求。首次在 `idle` 态订阅时自动发起默认 `POST _ve_lab/sessions`（通过 `inFlightCreate` 在 React StrictMode 重挂期间去重），使用 `{ source: 'veLab', allowUnlisted: true }` 持有当前根或子代理目标，并在切片切换、视角切换、页面卸载或 HMR `dispose()` 时对称释放前一个 `SessionReference`。`VeLabPage`（`scope: 'root'`）从根作用域 `createVeLabStore()` 句柄读取当前 `chat`/`trajectory` 视图，并在 `<SessionProvider>` 内经由 `renderSlot('ve-lab.conversation', { view })` 转发至 `VeLabConversationHost`（`scope: 'session'`）；后者使用模块级稳定 `options` 常量与 `ChatOnlyView` / `TrajectoryOnlyView` 适配器，在携带 `data-ve-lab-open-state={openState}` 的全高 flex 容器中包裹 `renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero: false, hideModelSelector: true }, view === 'chat' ? CHAT_FACTORY_OPTIONS : TRAJECTORY_FACTORY_OPTIONS)`。

</details>

<a id="further-exploration"></a>
## 进一步探索

- [插槽](../../../docs/subsystems/slots.zh.md) 定义了框架读取器、插槽所有权、`one handle, one scope` 与五项共享属性。
- [Web 样式](../../../docs/web-styling.zh.md) 定义了 CSS Modules 使用的 `--dsw-alias-*` 语义令牌。

<a id="model-experience"></a>
## 模型体验

### 独立模拟器页面

#### 模型看到什么

本浏览器包不直接向模型暴露任何内容。页面仅渲染 Host 内存实验状态并向 `@deepseek-ai/dsh-host-ve-lab` 派发控制请求；入队的手动工具调用与故障标志仅经由 Host 适配器及 `agent/pre-step` 钩子到达模型。

#### Token 影响

无。页面控件、本地化文案与诊断列表均停留在浏览器端，绝不进入模型提示词。

#### KV Cache 影响

无。本浏览器包既不组装也不修改提供方请求。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 实验会话严格运行在内存中，Host 重启或插件卸载后会被清空。
- 除非启用 `triggerTurn`，手动模拟模型覆写会在 Host 队列中等待直到下一代理步骤执行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护上下文 — 点击展开</summary>

无。

</details>
