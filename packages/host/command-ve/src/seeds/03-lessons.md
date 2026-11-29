# 03 — 流程进化教训（Lessons — ≤ 15 条，单条 ≤ 400B）

> 规则正文与运行时统计 `03-lessons.stats.json` 严格解耦；仅增量追加，删除/修改/归档/满槽替换需用户确认。

- `global:L-001` | ring: `01` | when: `draft-freeze` | action: 定稿前强制核验零占位符、未决阻断与 `basis_override_ack` 哈希一致性。
- `global:L-002` | ring: `02` | when: `path-safety` | action: 全链路执行词法规范化与逐级 `lstat` 非跟随校验，阻断中间目录与目标 symlink 逃逸。
