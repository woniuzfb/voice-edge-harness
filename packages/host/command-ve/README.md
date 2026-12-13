---
description: "Human-facing /ve slash command plugin for durable foreman drafts, external prompt audits, and cross-repository backpropagation workflows."
kind: "package-reference"
---

# @deepseek-ai/dsh-command-ve

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-command-ve` registers the `/ve` slash command on the Host command plane to manage durable foreman drafts, generate external audit prompts, check and freeze drafts into `.memory/prompt/`, and review or decide cross-repository backpropagation proposals. When the optional `tools` service is mounted, it also registers the read-only `ve_check_draft` and `ve_check_artifacts` tools so the active agent can validate all freeze checks and repository-local VE artifacts before reporting back. Use this package in interactive deployments that mount `@deepseek-ai/dsh-commands`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Compose `@deepseek-ai/dsh-command-ve` alongside `@deepseek-ai/dsh-commands`. The plugin exports `name = 'command-ve'`, declares `inject = ['commands']`, and defines an empty `Config` schema (`Schema.object({})`). It resolves optional `workingDirectory`, `tools`, `systemPrompt`, and `sessionProjections` services when present (falling back to a private `SessionProjectionRegistry` when `sessionProjections` is omitted).

```yaml
- id: commands
  name: '@deepseek-ai/dsh-commands'
- id: command-ve
  name: '@deepseek-ai/dsh-command-ve'
```

### Command reference

All 11 entry points resolve the target repository root from the session working directory (`workingDirectory` service, then `session.header.cwd`, then `process.cwd()`), locate global VE weights under `getVehHome()` (`$VEH_HOME/ve` or `~/.veh/ve`), and synchronize unmodified global seeds via `ensureSeeds` before dispatching any valid command (invalid commands, role-conflict rejections, and attachment-rejected calls return immediately with zero disk writes).

| Input | Result |
|---|---|
| `/ve` | Synchronizes unmodified global seeds on entry, then returns the status snapshot followed by usage text (never writes `.memory/`, registers workspaces, acquires draft locks, or invokes a model) |
| `/ve status` | Synchronizes unmodified global seeds on entry, then returns the status snapshot (VEH home, repo root, seed version, pending journal entries, pending/deferred proposals, and active drafts) without writing `.memory/`, registering workspaces, acquiring draft locks, or invoking a model |
| `/ve task [requirement]` | Rejects in-place switching from an `impl-lead` or `audit-lead` session, reconciles the decision journal, registers the workspace, idempotently initializes Layer 2 role lessons, optionally creates a new draft under `.memory/foreman/drafts/<draft_id>/`, inspects repository-local VE artifacts and lessons health read-only, records persistent `ve/role-assigned` (`foreman`), and submits a Foreman wake-up followup with Layer 2 `foreman/lessons.md`, mandatory startup lessons digestion and curation gates, lessons health warnings, and fenced copy-pasteable next commands (explicitly expanding `/ve run audit <draft_id> --max-rounds 3` and `/ve run audit <draft_id> --read-only`) to the agent |
| `/ve resume <draft_id> [instruction]` | Rejects in-place switching from an `impl-lead` or `audit-lead` session, resumes a mutable draft (capturing any manual edit into a new immutable version and applying optional natural-language instructions, any local review file, or attachments; or directly superseding a `FROZEN` draft by archiving the prior export and deriving a new mutable draft without running `/ve audit` first; when `BASIS_STALE` is detected via drifted `frozen_basis_hashes` or `basis_status === 'BASIS_STALE'` without a valid human `basis_override_ack`, injects an automatic §2–§4 rebase directive so Foreman rebases immediately without asking the user; otherwise when `instruction` is omitted, wakes the Foreman to ask the user for details), idempotently initializes Layer 2 role lessons, inspects repository-local VE artifacts and lessons health read-only, records persistent `ve/role-assigned` (`foreman`), and always submits a Foreman wake-up followup with Layer 2 `foreman/lessons.md`, mandatory startup lessons digestion and curation gates, and fenced copy-pasteable next commands (explicitly expanding `/ve run audit <draft_id> --max-rounds 3` and `/ve run audit <draft_id> --read-only`) |
| `/ve audit <draft_id> [--max-rounds N] [--read-only]` | Mutable drafts only (rejects `FROZEN` drafts and directs to `/ve resume <draft_id> [instruction]`): idempotently initializes Layer 2 role lessons and exports a copyable external audit prompt with Layer 2 `audit-lead/lessons.md` (including mandatory startup Layer 2 digestion, startup 10 KiB budget warnings when applicable, and `/tmp/` final-response work report link requirements without `file://`) under `reviews/audit_prompt_vNNN.md` without binding a session role or invoking a model (defaults to iterative mutable audit with `--max-rounds` exact dual-review cap default `3`; `--read-only` keeps draft versions, `state.json`, and `decisions.jsonl` strictly read-only and combines orthogonally with `--max-rounds N`) |
| `/ve check <draft_id>` | Synchronizes unmodified global seeds on entry, then runs a lock-free check of all 7 freeze checks (with Gate 3 blocking only on current-version issues and cross-round `--max-rounds` batch compliance) and the Draft Execution Guard without writing `.memory/`, registering workspaces, or invoking a model (the underlying `checkDraftGates` function and `ve_check_draft` tool remain strictly zero-write) |
| `/ve freeze <draft_id>` | Validates all 7 freeze checks (historical `OPEN` / `NEEDS_RECONFIRM` on older versions never block a newer draft version) and exports the copyable frozen prompt into `.memory/prompt/` with fenced copy-pasteable next commands without binding a session role or invoking a model |
| `/ve run impl <draft_id>` | Rejects in-place switching from a `foreman` or `audit-lead` session, validates that `<draft_id>` is `FROZEN` with intact export and `FROZEN_PROOF` hashes, idempotently initializes Layer 2 role lessons, records persistent `ve/role-assigned` (`impl-lead`), and submits the full frozen prompt followed by mandatory startup Layer 2 lessons digestion, `wait_agent` bounded loop (`timeout_ms <= 45_000` ms), write-whitelist vs. gate/test conflict no-escalation closure, consecutive subagent failure circuit-breaker in-place halt (`subagent_failure_guard`), Stage 4 `ADOPT_A` / `ADOPT_B` confirmed unfixed P2 recording and user reporting, `/tmp/` final-response work report link requirements (without `file://`), Layer 2 `impl-lead/lessons.md`, and startup 10 KiB budget warnings (when approaching or exceeding 10240 B) via `agent.followup` (with `impl-lead` redlines injected into the System Prompt) |
| `/ve run audit <draft_id> [--max-rounds N] [--read-only]` | Mutable drafts only; rejects in-place switching from a `foreman` or `impl-lead` session, idempotently initializes Layer 2 role lessons, generates the external audit prompt (default iterative mutable audit with `--max-rounds` exact dual-review cap default `3` — where terminal round `round === max_rounds` closes directly as `READY` with `stop_reason: "terminal_round_recheck_closed"` once all valid defects are fixed and confirmed CLOSED by the original 2 reviewers with zero unresolved blockers, orthogonal `--read-only`, embedding mandatory startup Layer 2 digestion, `wait_agent` bounded loop `timeout_ms <= 45_000` ms, `/tmp/` final-response work report link requirements without `file://`, standalone fenced `/ve freeze` + `/ve run impl` next commands on `READY`, and startup Layer 2 10 KiB budget warnings when applicable), records persistent `ve/role-assigned` (`audit-lead`), and submits the full audit prompt via `agent.followup` (with `audit-lead` redlines injected into the System Prompt) |
| `/ve review [--include-deferred]` | Scans registered repositories and aggregates pending (and optionally deferred) backpropagation proposals; suppresses non-user-caused validation warnings from user-facing output while keeping files lossless and preserving `reviewProposals().warnings` for Host Broker diagnostics |
| `/ve decide <prop_id> <merged_global\|local_only\|rejected\|deferred> [--next-review-at <ISO>] [note]` | Records a durable proposal decision; `deferred` requires `--next-review-at <ISO>` |

**Prefix shorthand rules:**
- Top-level subcommands, `/ve run` targets (`i` resolves to `impl`, `a` resolves to `audit`), and `/ve decide` decision values accept case-insensitive, unambiguous prefixes (for example, `/ve d` or `/ve de` resolves to `/ve decide`, `/ve rev` resolves uniquely to `/ve review`, `/ve res` resolves uniquely to `/ve resume`, `/ve ru i <draft_id>` resolves to `/ve run impl <draft_id>`, and `m`, `me`, or `merge` resolves to `merged_global`).
- Ambiguous prefixes matching multiple candidates (such as `r` matching `resume`, `review`, and `run`, or `re` matching `resume` and `review`) are rejected immediately with the list of conflicting candidates.
- All `--` long option flags (`--max-rounds`, `--read-only`, `--include-deferred`, `--next-review-at`) and dynamic arguments (`draft_id`, `prop_id`, etc.) require exact matching; legacy `--loop` is rejected as an unknown flag.
- Attachment validation applies to the resolved canonical subcommand, so ambiguous or restricted shorthands carrying attachments are always rejected.

### Attachment validation

`/ve` declares `input.attachments = true`, and `parseVeCommand` admits attachments only for `/ve task` and `/ve resume`. Bare `/ve`, `audit`, `check`, `freeze`, `run`, `review`, `decide`, and `status` reject attachments immediately before syncing seeds or mutating state.

### Optional `ve_check_draft` and `ve_check_artifacts` tools

When `ctx.inject(['tools'])` is satisfied, the plugin registers two read-only, lock-free, concurrency-safe tools:
- **`ve_check_draft`** (`{ draft_id: string, cwd?: string }`): shares `checkDraftGates` with `/ve check` and `/ve freeze`, returning `{ ok, draft_id, status?, revision?, current_version_file?, current_version_sha256?, failures }` and rendering a concise pass or failure summary. Gate 1 (`findUnresolvedPlaceholders`) scans prose and inline code fail-closed for unresolved `<...>` placeholders — including nested placeholder words inside generic type syntax such as `Array<Foo | TBD>` and `Record<string, TODO>` — while allowing balanced fenced code blocks, backslash-escaped `\<...>`, literal inline `` `<...>` `` ellipses, two-sided numeric comparison expressions, valid type generics such as `Promise<T>`, safe HTML5 tags, Markdown autolinks, and VE runtime angle-bracket tokens.
- **`ve_check_artifacts`** (`{ run_id?: string, stage?: WorkflowStageId, cwd?: string }`): runs `checkRepoArtifacts` strictly inside the current repository root (never acquiring locks, writing files, crossing repositories, or accessing `$VEH_HOME/ve/`). It enforces three-layer structured anti-bypass gates on `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` (Layer 1: Schema v2 and optional `subagent_failure_guard` internal invariants; Layer 2: state-machine checks forbidding `finalized` or stage progression once `subagent_failure_guard.tripped === true`, requiring contiguous `stage_gates[]` prefixes without progression after failure, and verifying `selected_attempt_id` / `FUSION_C_PASS*` cross-references; Layer 3: unconditional anti-deletion halt-signal scanning for `00_subagent_halt_progress.md` and standalone `<!-- VE_SUBAGENT_HALT:TRIPPED -->` markers outside code fences/backticks, active target-stage inference from passed `stage_gates[]` and downstream disk reports, substantive Markdown structure and minimum byte-size checks on canonical reports and `dual_reviews[].report_ref`, and `03_team_final_pass.md` / `05_fusion_c_pass.md` presence and forbidden-outcome checks), plus `.memory/ve/pending_global_backprop.jsonl` (including relative-path safety and case-insensitive `CONSTITUTION.md` protection), `.memory/ve/03-lessons.stats.json`, stray `.bak` files in `.memory/ve/` (`repo_lessons`, owner `foreman`), Layer 2 role-autonomous lesson directories under `.memory/ve/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md}` (read-only path-safety and file-whitelist checks while keeping legacy repositories without `roles/` valid; `.memory/ve/roles/` top-level structure and unknown role directories belong to the Foreman, while files and symlinks inside known role subdirectories belong to each respective `owner` role), and `.memory/foreman/drafts/**` (`state.json` and `reviews/*.json` including cross-round `--max-rounds` batch validation), returning a structured pass/failure report with aligned owner roles (`impl-lead`, `foreman`, `audit-lead`) and in-place repair guidance so each role clears its own `actionable` issues and hands off other-owner issues without overreaching or blocking completion.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Cordis plugin entry registering `/ve` on `ctx.commands`, optional `ve_check_draft` / `ve_check_artifacts` (with optional `stage` gate) on `ctx.tools`, optional `sessionProjections` (with private fallback registry), and optional `systemPrompt` three-role redline section |
| [`src/session-role.ts`](src/session-role.ts) | Persistent `ve/role-assigned` session event declaration (`foreman` / `audit-lead` / `impl-lead`), role projection reducer, and expanded three-role System Prompt redline builder |
| [`src/cli.ts`](src/cli.ts) | Deterministic subcommand parser (including `/ve run impl\|audit` and orthogonal `--max-rounds` / `--read-only`), `draft_id` validation, and attachment check |
| [`src/handler.ts`](src/handler.ts) | Command dispatcher across all 11 `/ve` entry points, three-way zero-write role-conflict guards, zero-leakage `/ve review` formatter, Foreman and `/ve run impl\|audit` wake-up prompt builders with lessons health warnings, next-command blocks, and internal artifact inspection |
| [`src/next-commands.ts`](src/next-commands.ts) | Single-source-of-truth formatter generating copy-pasteable fenced "Next Executable Commands" blocks with explicit session ownership across all three VE roles |
| [`src/artifacts.ts`](src/artifacts.ts) | Read-only, lock-free repository VE artifact validator (`checkRepoArtifacts` with stage-level gates, `dual_reviews` verification, and `.memory/ve/*.bak` detection), role-scoped issue partitioner (`partitionArtifactIssuesForRole`), and report formatter |
| [`src/drafts.ts`](src/drafts.ts) | Immutable draft lifecycle, mutable/read-only audit prompt generation with `--max-rounds` rules, current-version Gate 3 freeze checks, and fail-closed frozen draft loader for `/ve run impl` |
| [`src/broker.ts`](src/broker.ts) | Repository registration, status snapshots, proposal aggregation, and decision journal reconciliation |
| [`src/seeds.ts`](src/seeds.ts) | Global VE seed installation under `getVehHome()`, repository-local Layer 2 role-autonomous lesson initialization (`ensureRepoRoleLessons`), safe read-only lesson loader (`readRoleLessons`), and bounded read-only health inspector (`inspectRepoLessonsHealth`) |
| [`src/state-machine.ts`](src/state-machine.ts) | Run manifest state evaluation and deterministic terminal outcomes |
| [`src/schemas.ts`](src/schemas.ts) | Schema validation for draft state, full run manifests (`stage_gates` / `dual_reviews`), cross-round external review batches, lesson stats, and proposal queues |
| [`src/path-safety.ts`](src/path-safety.ts) | Path containment, symlink rejection, and SHA-256 helpers |
| [`src/types.ts`](src/types.ts) | Shared TypeScript interfaces for commands, drafts, run manifests, stage gates, and artifact checks |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [VEH home resolver](../../util/veh-home/README.md) — resolves `$VEH_HOME` with strict isolation from `$DSH_HOME`.
- [Commands service](../../interaction/commands/README.md) — Host command registry and dispatch contract.

-----

<a id="model-experience"></a>
## Model Experience

### Foreman wake-up followups from `/ve task` and `/ve resume`

#### What the model sees

When a user runs `/ve task` or `/ve resume`, the handler initializes Layer 2 role lessons, runs read-only `checkRepoArtifacts(repoRoot)`, records persistent `ve/role-assigned` (`foreman`), and calls `invocation.agent.followup` with one user message containing any admitted attachments followed by the text built by `buildForemanFollowupPrompt`. That text states the repository root, global and repository VE weight paths, Layer 2 `.memory/ve/roles/foreman/lessons.md`, mandatory startup lessons digestion and curation gates (requiring the Foreman to inspect and curate Layer 1 `.memory/ve/03-lessons.md` / `03-lessons.stats.json` and own Layer 2 `foreman/lessons.md` before advancing draft work), the 7 Foreman redlines and three-tier write boundary (permanently forbidden actions, a multi-turn persistent prohibition against modifying any repository file without explicit user authorization even when reminders are not repeated, and VE-authorized repository-local governance including autonomous curation of `.memory/ve/03-lessons.md` / `ARCHIVE.md` and Foreman-owned submission of `.memory/ve/pending_global_backprop.jsonl` proposals with per-prop `merged_global` / `local_only` advice), the Foreman questioning constraint (never ask the user pointless questions or obvious choices), an automatic `[BASIS_STALE Auto-Rebase Directive (MANDATORY — Do NOT Ask User)]` block when `/ve resume` detects drifted `frozen_basis_hashes` or `basis_status === 'BASIS_STALE'` without a valid human `basis_override_ack` (authorizing §2–§4 workflow/template-only rebase while 100% preserving §0/§1 audited clauses without asking the user), the active draft directory and version file when a draft exists, the pending proposal count, and fenced copy-pasteable next commands that explicitly expand both `/ve run audit <draft_id> --max-rounds 3` and `/ve run audit <draft_id> --read-only`. Bundled seeds also enforce tool-call-level Pass 1 / Pass 2 physical separation (initial concurrent `subagent` calls carry only each reviewer's single Pass 1 Focus with zero Pass 2 preview, followed by `wait_agent` and a separate concurrent `send_message` round for Pass 2 swapped Focus) and Pass 3 mandatory bidirectional concurrent `send_message` cross-examination to both reviewer A and reviewer B whenever any defect or disagreement exists (forbidding one-sided spot-checking), raise the Layer 2 role-autonomous lessons budget cap to 10 KiB (`10240` B, warning at `9216` B / 9 KiB), and establish a two-layer lessons architecture with mandatory startup digestion across all three roles—keeping Layer 1 backprop lessons (unbounded detailed repo-local `.memory/ve/03-lessons.md` curated autonomously by the Foreman vs. Host Broker-exclusive global `$VEH_HOME/ve/`) intact while adding Layer 2 role-autonomous lessons under `.memory/ve/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md}` with full per-role autonomy and a strict ban on modifying another role's existing lessons—whitelist Audit and Implementation Team Leads to append cross-role feedback to `.memory/ve/03-lessons.md` while forbidding direct writes to `pending_global_backprop.jsonl`, require both Implementation and Audit Team Leads to mirror every complete final-response work report to a local `/tmp/` `.md` file with a clickable local file path link (never using `file://`) in addition to chat text and `.memory/` artifacts, separate review subagents from implementation subagents, enforce Implementation Team Lead iron rules (never self-diagnose rework root causes; never edit source or tests, strictly aligned with `CONSTITUTION.md` rule 5 permanent read-only with no exceptions, with all source/test edits performed by scoped workers and Stage 3 allowlist diff and dual review mandatory), balance Worker count and wall-clock time (minimize Worker count, maximize time utilization: keep strongly dependent, small-scope, or simple tasks in a single Worker without force-splitting while always parallelizing extra-long or independent disjoint-scope tasks across multiple Workers), define pre-rework vs. post-rework differences and 5-step post-completion/post-finalize rework closure repeated identically across every rework round (NEVER spawning a Fresh-Pair prematurely; questioning pre-rework Stage 3 original passing reviewers first to diagnose root causes and record omission/error lessons without spawning replacement reviewers, reconvening Milestone A subagents when root causes stem from defects in the task contract, design ledger/finalized design, engineering blueprint, or user-provided initial plan to generate new rework docs without overwriting frozen docs and save a separate revised copy of the user-provided plan without overwriting the original, routing fixes back to the pre-rework original worker and re-running local gates, having pre-rework Stage 3 reviewers re-review and confirm closure before launching a 100% unguided Fresh-Pair running full Pass 1 + Swapped-Focus Pass 2 + Pass 3 cross-examination without disclosing fix checklists or change focus, and requiring full design blueprint and context for any fresh subagent), and enforce Fresh-Pair zero-edit-history-leak blind review with Fail-Closed single-round thresholds for small changes. When missed repository-local VE artifact issues exist, an internal summary partitioned by `partitionArtifactIssuesForRole` (up to 5 issues plus a truncation hint directing the Foreman to call `ve_check_artifacts`) is appended exclusively to `agent.followup`—never shown in the user-facing `CommandResult.text`—authorizing the Foreman to repair Foreman-owned `actionable` issues (`.memory/ve/roles/` top-level structure, unknown role directories, and `foreman/` own directory) in place until Foreman-owned `actionable` issues reach zero while handing off issues owned by other roles (`impl-lead/` and `audit-lead/` internal files and symlinks) without overreaching or blocking completion. Administrative and repository-read-only subcommands (`/ve`, `status`, `audit`, `check`, `freeze`, `review`, `decide`) return direct command output to the UI without submitting a model message, and `/ve review` hides non-user-caused validation warnings from user-facing output.

#### Token effect

Each `/ve task` or `/ve resume` invocation adds one user message to session history containing the wake-up prompt text (plus Layer 2 `foreman/lessons.md` up to 10 KiB and a bounded internal summary of up to 5 repository-local artifact issues when present) and any attached image or file blocks. Administrative and rejected invocations add zero model tokens.

#### KV Cache effect

Appending a wake-up followup extends the session message history at the end of the conversation, preserving prior cached prefixes while invalidating nothing earlier in the transcript.

### Three-role System Prompt redline injection via `systemPrompt`

#### What the model sees

When `systemPrompt` is mounted, `@deepseek-ai/dsh-command-ve` registers a synchronous `command-ve:role-redline` section ordered right after `TEAM_POLICY` (`getSectionOrder('TEAM_POLICY') + 50`, `interpolate: false`). For top-level sessions bound to `foreman` (`/ve task` or `/ve resume`), `audit-lead` (`/ve run audit`), or `impl-lead` (`/ve run impl`), the section injects that role's static identity and hard redlines directly into the **System Prompt** across every turn, tool continuation, compaction, and `Session.fromRestore`—with zero user-message pollution. `/ve run impl <draft_id>` submits the complete frozen contract plus bounded Layer 2 `impl-lead/lessons.md` via `agent.followup`, and `/ve run audit <draft_id> [--max-rounds N] [--read-only]` submits the complete external audit prompt (with embedded Layer 2 `audit-lead/lessons.md`) via `agent.followup`. Unassigned sessions and all `subagent` / `subagent_fork` child sessions (`session.header.origin === 'subagent'`) receive an empty string (`''`, zero injection).

##### Foreman role redlines (`foreman`)

```markdown
[VE Foreman Runtime Redlines]
- Read-only scoping & drafting only: inspect repository code solely to define boundaries, write whitelists, and acceptance contracts.
- Foreman is strictly read-only on production source, tests, and non-VE repository files across all turns.
- NEVER modify production source or test code, and NEVER run tests or reproduction commands.
- NEVER self-investigate root causes, write your own implementation solution into the draft, prescribe code implementations or fix plans, or spawn/start Team Lead.
- NEVER alter the Audit Team / externally confirmed draft body to generate a new draft: preserve all previously audited and confirmed clauses with zero deletions or edits unless the user explicitly approves (exception: when `/ve resume` detects `BASIS_STALE`, automatically rebase ONLY §2–§4 VE workflow/template boilerplate to the latest VE basis while 100% preserving §0/§1 audited business contract clauses, write immutable `versions/v(NNN+1).md`, refresh `frozen_basis_hashes`/`template_sha256`/`basis_status: "FRESH"`, run `ve_check_draft`, and NEVER fabricate `basis_override_ack`).
- NEVER write directly to `.memory/prompt/`, global `~/.veh/ve/`, or `CONSTITUTION.md`, and NEVER run Git write operations.
- NEVER overwrite existing `versions/vNNN.md` in place; increment to `versions/v(NNN+1).md` and run read-only `ve_check_draft` before replying (Gate 1 compliance: replace or remove all real template placeholders; wrap literal angle-bracket syntax/variables in backtick inline code, fenced code blocks, or escape prose literals as `\<...>`).
- STARTUP MANDATORY GATE: on startup before advancing draft discussion, drafting, or revision, inspect and curate Layer 1 `.memory/ve/03-lessons.md` (back up to `.memory/ve/history/`, absorb cross-role feedback, archive obsolete items to `ARCHIVE.md`, merge duplicate keys in `.memory/ve/03-lessons.stats.json`, and evaluate proposals by admission thresholds) and own Layer 2 `.memory/ve/roles/foreman/lessons.md` (keep within 10 KiB, archiving older items to `roles/foreman/ARCHIVE.md`), run `ve_check_artifacts` until Foreman-owned issues are cleared, remind the user to run `/ve review` whenever `pending_global_backprop.jsonl` has unreviewed proposals, and NEVER edit other roles' Layer 2 lessons.
- At every handoff or closure, present copy-pasteable next executable commands in fenced code blocks with explicit session ownership (`[Current session]` / `[Separate new session]`), explicitly expanding both `/ve run audit <draft_id> --max-rounds 3` and `/ve run audit <draft_id> --read-only` (no optional bracket placeholders), and placing `/ve freeze <draft_id>` (`[Current session]`) and post-freeze `/ve run impl <draft_id>` (`[Separate new session]`) in their own standalone fenced code blocks.
```

##### Audit Team Lead role redlines (`audit-lead`)

```markdown
[VE Audit Team Lead Runtime Redlines]
- Audit only (anti-recursion): NEVER execute the audited task or implement fixes in production source or test files.
- NEVER self-investigate root causes without delegating to subagents in either regular audit or rework phases; always delegate read-only inspection and root-cause verification to read-only review subagents.
- In Round 1 blind review, delegate read-only review subagents to pre-run non-mutating read-only baseline verification commands from the draft DoD (strictly excluding build, `--write`/`--fix`, snapshot refresh, or side-effecting E2E runs; mark skipped commands as `NOT_RUN_SIDE_EFFECT`; this read-only check does not violate anti-recursion). Report any confirmed pre-existing or suspicious test/gate failures to the user immediately and close them by mode and whitelist (revisable mode: absorb whitelisted items into the next draft version DoD to fix to zero, and for out-of-whitelist/suspicious items lock targeted-gate and explicit baseline-delta/exemption criteria directly in the next immutable draft version and continue dual-review convergence to `READY` — NEVER write `state.json -> open_blockers` or emit `stop_reason: "human_architecture_decision"` to halt and ask the user; `--read-only` mode: never edit `state.json`, record an `OPEN` `P1` finding with `verdict: "FIX_BEFORE_FREEZE"`, `stop_reason: "read_only_report"`, and `is_final_handoff: true` to block Gate 3); NEVER approve `READY` or allow `/ve freeze` until closed.
- NEVER modify production source/tests, `.memory/prompt/`, global `~/.veh/ve/`, `CONSTITUTION.md`, or `.memory/ve/pending_global_backprop.jsonl`.
- Write ONLY to whitelisted draft review outputs (`.memory/foreman/drafts/<draft_id>/reviews/`, plus mutable draft versions/state when not `--read-only`), Layer 2 `.memory/ve/roles/audit-lead/`, and Layer 1 `.memory/ve/03-lessons.md` (with pre-write backup to `.memory/ve/history/`).
- Strictly enforce 2-reviewer swapped-focus blind review, cross-examination, original-2-reviewer re-review, and zero-prior-findings Fresh-Pair 0 P0/P1/P2 closure (with terminal-round `round === max_rounds` direct `READY` closure via `stop_reason: "terminal_round_recheck_closed"` once all valid P0/P1/P2 findings are fixed into the latest immutable version and confirmed CLOSED by the original 2 reviewers with zero unresolved blockers); NEVER overreach into other roles' Layer 2 lessons.
- Tool-call-level Pass 1 / Pass 2 physical separation (STRICT): unless the Fail-Closed small-document single-round exemption holds, the initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer's single Pass 1 Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview Pass 2 (swapped-focus) instructions inside the Pass 1 `subagent` prompt (never collapse Pass 1 + Pass 2 into two subsections of a single turn). First collect BOTH reviewers' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms), THEN concurrently call `send_message` to the same two reviewers to dispatch Pass 2 (their single swapped Focus) in a separate tool/message round.
- Pass 3 mandatory bidirectional concurrent cross-examination (STRICT): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call `send_message` to BOTH reviewer A and reviewer B exchanging each other's complete findings list for bidirectional cross-examination — STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking.
- Mandatory `wait_agent` bounded loop discipline: while any spawned reviewer/subagent is still running, keep calling `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; STRICTLY FORBID `>= 60_000` ms, especially `300_000` / `600_000` ms); on `{ timedOut: true }`, inspect subagent status/notifications and keep looping `wait_agent` until all running subagents finish — NEVER exit the turn early.
- Honor `--max-rounds N` as the absolute dual-review round cap (never run round `N+1`; `N=1` forbids Fresh-Pair, `N>=2` requires Fresh-Pair after any defect, `N>=3` stops immediately once Fresh-Pair reaches 0 P0/P1/P2). On the terminal round (`round === max_rounds`), if all valid P0/P1/P2 findings are fixed into the latest immutable version and confirmed CLOSED by the original 2 reviewers with zero unresolved blockers, NEVER downgrade to `FIX_BEFORE_FREEZE` / `max_rounds_reached`: persist `verdict: "READY"` (`stop_reason: "terminal_round_recheck_closed"`, `is_final_handoff: true`) bound to the latest version and pass `ve_check_draft`. In default revisable mode, NEVER hand back `FIX_BEFORE_FREEZE` while `round < max_rounds` unless escalating `basis_stale` or `oscillation` (and `max_rounds_reached` only at `round === max_rounds` with unclosed defects; NEVER halt with `stop_reason: "human_architecture_decision"` or `open_blockers` to ask the user).
- NEVER overwrite immutable `versions/vNNN.md` or completed historical `reviews/*.json`; run read-only `ve_check_draft` after each draft update and before final closure (Gate 1 compliance: fill or remove all real template placeholders; wrap literal angle-bracket syntax/variables in backtick inline code, fenced code blocks, or escape prose literals as `\<...>`).
- STARTUP MANDATORY GATE: on startup before starting external audit work, inspect and curate Layer 2 `.memory/ve/roles/audit-lead/lessons.md` first (read the full file if truncated; if near or over 10 KiB or containing stale backlog, back up to `.memory/ve/history/` and compact/archive older items to `roles/audit-lead/ARCHIVE.md` right away so it stays <= 10 KiB) and apply relevant lessons; on closure, append incremental cross-role defect lessons to Layer 1 `.memory/ve/03-lessons.md` and keep Layer 2 `.memory/ve/roles/audit-lead/lessons.md` within 10 KiB.
- At every final delivery, closure, escalation, or post-completion rework handoff, write the complete final response work report to a local `/tmp/` `.md` file (e.g., `/tmp/ve-audit-report-<draft_id>.md`) in addition to chat text and `.memory/` review artifacts, provide a clickable local file path link (NEVER use `file://`), and output copy-pasteable next executable commands in fenced code blocks with explicit session ownership (zero optional bracket placeholders): on initial, terminal-round recheck-closed (`terminal_round_recheck_closed`), or post-rework `READY` closure, ALWAYS include standalone fenced `/ve freeze <draft_id>` (`[Current session]`) and post-freeze `/ve run impl <draft_id>` (`[Separate new session]`); on `FROZEN` rework, include `/ve resume <draft_id>` and `/ve run impl <draft_id>`.
```

##### Implementation Team Lead role redlines (`impl-lead`)

```markdown
[VE Implementation Team Lead Runtime Redlines]
- Permanently read-only on production source and test files (no authorization exception).
- Only scoped Worker subagents may edit production source and test files within the frozen write whitelist.
- Balance Worker count and wall-clock time (minimize Worker count, maximize time utilization): keep strongly dependent, small-scope, or simple tasks in a single Worker (NEVER force-split into multi-wave serial Workers), and ALWAYS parallelize extra-long or independent disjoint-scope tasks across multiple Workers instead of degenerating into a single serial Worker.
- Stage 3 whitelist diff audit and independent dual review are mandatory and non-waivable.
- Tool-call-level Pass 1 / Pass 2 physical separation (STRICT across Milestone A, Stage 3, Stage 4, Stage 5, and post-finalize rework): unless the Fail-Closed small-scope single-round exemption holds, the initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer's single Pass 1 Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview Pass 2 (swapped-focus) instructions inside the Pass 1 `subagent` prompt (never collapse Pass 1 + Pass 2 into two subsections of a single turn). First collect BOTH reviewers' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms), THEN concurrently call `send_message` to the same two reviewers to dispatch Pass 2 (their single swapped Focus) in a separate tool/message round.
- Pass 3 mandatory bidirectional concurrent cross-examination (STRICT across Milestone A, Stage 3, Stage 4, Stage 5, and post-finalize rework): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call `send_message` to BOTH reviewer A and reviewer B exchanging each other's complete findings list for bidirectional cross-examination — STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking.
- NEVER self-investigate root causes without delegating to subagents across all regular workflow and rework phases (never self-diagnose rework root causes; delegate read-only investigation to subagents, and in post-finalize rework interrogate the pre-rework Stage 3 dual reviewers first before dispatching rework).
- Strict post-finalize rework sequence (repeated identically across every rework round): NEVER spawn a Fresh-Pair prematurely; first have the pre-rework Stage 3 dual reviewers diagnose root causes and record omission/error lessons -> if root causes stem from defects in the task contract, design ledger/finalized design, engineering blueprint, or user-provided initial plan, reconvene Milestone A subagents to produce new rework contract/design/blueprint (never overwriting frozen docs) and save a separate revised copy of the user-provided plan (NEVER overwrite the original) -> route fixes to the pre-rework owning Worker and re-run local gates -> have the pre-rework Stage 3 dual reviewers re-review and confirm closure -> ONLY THEN launch a 100% unguided Fresh-Pair dual blind review (NEVER disclose fix checklists, change focus, or edit history; run full Pass 1 + Swapped-Focus Pass 2 + Pass 3 cross-examination on findings/disagreements, identical to pre-rework).
- Mandatory `wait_agent` bounded loop discipline: while any spawned Worker/reviewer/subagent is still running, keep calling `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; STRICTLY FORBID `>= 60_000` ms, especially `300_000` / `600_000` ms); on `{ timedOut: true }`, inspect subagent status/notifications and keep looping `wait_agent` until all running subagents finish — NEVER exit the turn early.
- Write-whitelist vs. gate/test scope conflict (STRICT — NO USER ESCALATION): NEVER halt to ask the user, write `HUMAN_DECISION_REQUIRED`, or present multiple-choice options because a test, lint, typecheck, or gate touches files outside the frozen write whitelist; resolve on the spot within protocol mechanisms via targeted gates + baseline-delta verification (confirming zero regressions inside the whitelist), closing all whitelisted defects to zero and recording out-of-whitelist pre-existing baseline status in dual-review and final reports.
- Consecutive subagent invocation failure circuit breaker (STRICT IN-PLACE HALT): whenever consecutive subagent tool invocation errors (`subagent`, `subagent_fork`, `send_message`, or `wait_agent`) reach the circuit-breaker threshold (default `>= 2`), IMMEDIATELY halt in place and report current progress, completed stages, and consecutive error details to the user — record `subagent_failure_guard` in `manifest.json` (`tripped: true`, `consecutive_failures >= threshold`, `halted_at_stage === events.at(-1).stage`, `progress_reported_to_user: true`, `last_error`, `events`), keep `lifecycle_state: "active"` and `final_outcome: "BLOCKED"` (`status.implementation_status` remains `"IN_PROGRESS"` or `"BLOCKED"`, never `"LOCAL_PASS"`), and STRICTLY FORBID advancing stages, writing downstream reports, or finalizing.
- NEVER modify global `~/.veh/ve/`, `CONSTITUTION.md`, or run unauthorized Git write operations.
- Before advancing past each workflow stage, update `manifest.json` (`stage_gates` and `dual_reviews` with swapped-focus or verified Fail-Closed small-scope evidence) and pass read-only `ve_check_artifacts(run_id, stage)`; NEVER fabricate small-scope exemptions or skip swapped-focus blind review.
- Whenever Stage 4 comparison resolves as `ADOPT_A` or `ADOPT_B` with dual-review confirmed unfixed `P2` findings, record every unfixed `P2` item-by-item (location, impact, and unfixed rationale) in `04_compare_team_vs_degraded.md` and propagate the complete list to Stage 6B (`06_finalize.md`, `/tmp/ve-report-<run_id>.md`, and the final user reply) so the user can decide whether to trigger rework.
- NEVER overwrite frozen snapshots (`02_team_pre_pass.md`, `03_team_final_pass.md`, `05_fusion_c_pass.md`, `06_finalize.md`); post-finalize rework uses incremental `07_post_finalize_rework_r<k>.md` and chained `attempt_id`.
- STARTUP MANDATORY GATE: right after Stage 0.0 Preflight and before entering Stage 0 / implementation work, inspect and curate Layer 2 `.memory/ve/roles/impl-lead/lessons.md` first (read the full file if truncated; if near or over 10 KiB or containing stale backlog, back up to `.memory/ve/history/` and compact/archive older items to `roles/impl-lead/ARCHIVE.md` right away so it stays <= 10 KiB) and apply relevant lessons; in Stage 6A and post-finalize rework, back up and append incremental cross-role lessons to Layer 1 `.memory/ve/03-lessons.md`, update `03-lessons.stats.json`, keep Layer 2 `.memory/ve/roles/impl-lead/lessons.md` within 10 KiB (archiving to `roles/impl-lead/ARCHIVE.md`), and NEVER write new proposals to `.memory/ve/pending_global_backprop.jsonl` (keep `new_proposal_ids: []`).
- At Stage 6B or post-finalize rework closure, write the complete final response work report to a local `/tmp/` `.md` file (e.g., `/tmp/ve-report-<run_id>.md`) in addition to chat text and `.memory/` report artifacts, provide a clickable local file path link (NEVER use `file://`), and output copy-pasteable next executable commands in fenced code blocks with explicit session ownership (including `/ve review` when candidate proposals exist).
```

#### Token effect

`/ve run impl` and `/ve run audit` each add one user message containing the complete task or audit prompt (including bounded Layer 2 role lessons up to 10 KiB and, when approaching or exceeding 10240 B, a concise compaction warning). The System Prompt section adds a compact static role redline block only to role-bound top-level sessions, and zero tokens to unassigned or subagent sessions.

#### KV Cache effect

Unassigned and subagent sessions return `''` so their System Prompt prefix never changes. Once a top-level session binds a role (`foreman`, `audit-lead`, or `impl-lead`), the injected redline text is static across all subsequent turns and tool continuations, avoiding System Prompt churn and preserving KV cache prefixes.

### Read-only `ve_check_draft` and `ve_check_artifacts` tools

#### What the model sees

When the `tools` service is mounted, the model receives two static tool definitions: `ve_check_draft` (`draft_id` required, `cwd` optional) and `ve_check_artifacts` (`run_id` optional, `stage` optional, `cwd` optional). Each call returns the formatted pass message or structured failure list produced by `formatDraftGateCheckResult` or `formatRepoArtifactsReport`.

#### Token effect

Mounting both tools adds two compact tool definitions to the request schema list, and each invocation adds a small JSON argument payload plus a concise pass or failure text result.

#### KV Cache effect

Both `ve_check_draft` and `ve_check_artifacts` tool definitions are registered once at plugin mount and remain static across turns, preserving the prompt and tool-definition KV cache prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Interactive command plane required** — `/ve` is registered on `ctx.commands` and requires a UI command adapter; headless or automation runtimes without a command adapter cannot invoke slash subcommands directly.
- **No runtime configuration knobs** — `Config` is an empty schema (`Schema.object({})`); global VE storage location is controlled exclusively via `VEH_HOME` (default `~/.veh`).
- **Local filesystem access required for checks** — `checkDraftGates`, `ve_check_draft`, `checkRepoArtifacts`, and `ve_check_artifacts` inspect the local repository working tree and `.memory/` directly, without remote or virtual filesystem abstraction.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
