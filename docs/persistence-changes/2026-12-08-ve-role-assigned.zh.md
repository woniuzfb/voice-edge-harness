---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-08-ve-role-assigned

[English](2026-12-08-ve-role-assigned.md) | 中文

## 概述

在 `@deepseek-ai/dsh-command-ve` 中新增仅日志会话事件 `ve/role-assigned`，用于在会话恢复、分支与 compaction 之后持久化重建 VE 工作流三角色（`foreman`、`audit-lead` 与 `impl-lead`），并由 `systemPrompt` 段在 System Prompt 中注入对应角色红线，不追加合成用户消息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-08-ve-role-assigned
baseline: false
changes:
  - root: "event:ve/role-assigned"
    previous: null
    after: "8174e4fcb18d48f526b1470958766acf2b49d225ec6f3f20763ad8115d956139"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

同版本增量兼容扩展，覆盖三角色（`foreman`、`audit-lead` 与 `impl-lead`）且不包含合成用户消息来源类型。当前读取端将 `ve/role-assigned` 纳入 `KNOWN_SESSION_EVENT_TYPES` 作为 `required-on-read` 已知事件，确保恢复、分支与 compaction 后完整重建角色边界。尚未认识 `ve/role-assigned` 的旧读取端在遇到该未知且未标记 `ignorable: true` 的事件时，会在 `packages/session/session-persistence/src/storage-contract.ts:75-80` 的 `validateStoredEvents` 中抛出 `SessionFormatUnsupportedError`，安全拒绝整份会话日志而不会静默丢弃角色红线。旧版本写入的既有日志可由当前读取端 100% 无迁移读取，因此维持 `same-version` 且无需升级指南。

<a id="verification"></a>
## 验证

已通过 `pnpm run verify-persistence-changes`、`pnpm run verify-persistence-catalog`、`pnpm run verify-doc-graphs`、`pnpm run verify-package-dependencies`、`pnpm run typecheck`、`packages/session/session-persistence/tests/storage-contract.spec.ts` 旧读取端拒读单测（`pnpm exec vitest run packages/session/session-persistence/tests/storage-contract.spec.ts`，18/18 通过，确认未知且未标 `ignorable` 的事件类型会抛出 `SessionFormatUnsupportedError`）以及 `packages/host/command-ve/tests/session-role.spec.ts` 端到端恢复、compaction 与 System Prompt 红线测试验证。

<a id="dev-note"></a>
## 开发备注

无。
