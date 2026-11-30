---
description: "共享的 VoiceEdge Harness 主目录解析器，仅读取 VEH_HOME 并与 DSH_HOME 严格隔离。"
kind: "package-reference"
---

# @deepseek-ai/dsh-veh-home

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-veh-home` 提供 `getVehHome`，用于在各包之间统一解析 VoiceEdge Harness（VEH）主目录。它仅读取 `VEH_HOME`，绝不回退到 `DSH_HOME`，以保持 VEH 用户状态与 DeepSeek Harness 状态隔离。空或仅含空白字符的 `VEH_HOME` 会回退到操作系统主目录下的 `~/.veh`。请把它作为库依赖直接使用，不要通过 `cordis.yml` 加载。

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

当任意包需要定位 VoiceEdge Harness 数据根目录时调用 `getVehHome`。

```ts
import { getVehHome } from '@deepseek-ai/dsh-veh-home'

const home = getVehHome()                  // $VEH_HOME if non-empty, else ~/.veh
const custom = getVehHome({ VEH_HOME: '~/custom-veh' })
```

解析规则：

- 读取 `env.VEH_HOME`（`env` 默认为 `process.env`），并忽略 `DSH_HOME`。
- 将未设置、空字符串或仅含空白字符的 `VEH_HOME` 视为未设置，返回 `join(homedir(), '.veh')`。
- 先裁剪首尾空白，再将 `~`、`~/...` 或 `~\...` 针对 `os.homedir()` 展开。
- 其余非空相对路径或绝对路径通过 `path.resolve` 基于当前工作目录解析。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`getVehHome` 是纯路径解析辅助函数，无文件系统副作用，也不注册任何 Cordis 插件。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `getVehHome` 解析、波浪号展开以及与 `DSH_HOME` 的严格隔离 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [主目录路径](../home-paths/README.zh.md)——DeepSeek Harness `$DSH_HOME` 与 `$DSH_AGENTS_HOME` 根目录的共享解析器。
- [VE 斜杠命令](../../host/command-ve/README.zh.md)——在 `getVehHome()` 下解析全局 VE 权重的主要消费方。

-----

<a id="model-experience"></a>
## 模型体验

### 通过 `getVehHome` 进行宿主侧路径解析

#### 模型可见内容

`getVehHome` 不注册提示词段落、工具或会话事件；除非消费方包将解析后的路径写入自身提示词或命令输出，否则模型不会直接看到其返回值。

#### Token 影响

调用 `getVehHome` 不会向模型请求增加任何 token，因为该辅助函数仅在宿主侧 TypeScript 代码中运行。

#### KV Cache 影响

本库不修改提示词、工具定义或会话历史，因此对 KV cache 前缀没有影响。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **波浪号展开仅限于当前用户**——只有单独的 `~`、`~/...` 和 `~\...` 会针对 `os.homedir()` 展开；`~alice/...` 等指定用户形式、shell 变量与通配符会原样传给 `path.resolve`。
- **不执行文件系统变更或校验**——`getVehHome` 返回规范化后的绝对路径，不会创建目录、解析符号链接或验证写权限。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
