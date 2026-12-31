> 可直接复制使用的 Prompt

````markdown
<!-- VE_FROZEN_PROOF:BEGIN -->
> **FROZEN_PROOF**
> - `draft_id`: `2026-12-08_1200_ve_impl_snapshot`
> - `task_slug`: `ve_impl_snapshot`
> - `final_prompt_path`: `.memory/ve/prompts/2026-12-08_1200_ve_impl_snapshot.md`
> - `final_prompt_sha256`: `9999753071a0a9e32d5d1bebc2bb6a91cb464dde7cc09f454947939c06428797`
> - `frozen_at`: `2026-12-08T12:00:00.000Z`
<!-- VE_FROZEN_PROOF:END -->

## 一、Team Lead 执行任务契约

### 1. 目标
- VE_IMPL_CONTRACT_SENTINEL: Execute scoped snapshot implementation task.
### 2. 非目标
- Do not touch unrelated packages.
### 3. 写入白名单
- `src/demo.ts`
### 4. Oracle
- Oracle 1: System prompt carries impl-lead redline and user message carries full frozen prompt.
### 5. DoD
- `pnpm run test`

````

> 本版 Prompt 设计要点摘要

- VE_IMPL_SUMMARY_SENTINEL: Summary item that must stay outside /ve run impl user message.
