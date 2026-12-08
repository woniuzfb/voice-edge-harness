---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-08-ve-role-assigned

English | [中文](2026-12-08-ve-role-assigned.zh.md)

## Summary

Add the `ve/role-assigned` log-only session event in `@deepseek-ai/dsh-command-ve` to persist VE workflow session roles (`foreman`, `audit-lead`, and `impl-lead`) across restore, fork, and compaction so the `systemPrompt` section injects role-specific redlines without appending synthetic user messages.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Additive same-version persistence extension covering three roles (`foreman`, `audit-lead`, and `impl-lead`) with no synthetic user-message source kind. Current readers register `ve/role-assigned` in `KNOWN_SESSION_EVENT_TYPES` as a required-on-read known session event so role boundaries are reconstructed faithfully across restore, fork, and compaction. Older readers that predate `ve/role-assigned` do not have this type in `KNOWN_SESSION_EVENT_TYPES` and, because `ve/role-assigned` is intentionally not marked `ignorable: true`, `validateStoredEvents` in `packages/session/session-persistence/src/storage-contract.ts:75-80` throws `SessionFormatUnsupportedError` and safely refuses to open the entire session log rather than silently dropping role redlines. Existing sessions written by older harnesses remain 100% readable by current readers without migration, so `same-version` holds and no upgrade guide is required.

<a id="verification"></a>
## Verification

Verified with `pnpm run verify-persistence-changes`, `pnpm run verify-persistence-catalog`, `pnpm run verify-doc-graphs`, `pnpm run verify-package-dependencies`, `pnpm run typecheck`, old-reader refusal tests in `packages/session/session-persistence/tests/storage-contract.spec.ts` (`pnpm exec vitest run packages/session/session-persistence/tests/storage-contract.spec.ts`, 18/18 passed, confirming unknown non-`ignorable` event types throw `SessionFormatUnsupportedError`), and end-to-end session restore, compaction, and System Prompt redline tests in `packages/host/command-ve/tests/session-role.spec.ts`.

<a id="dev-note"></a>
## Dev Note

None.
