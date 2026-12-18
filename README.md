# VoiceEdge Harness

English | [中文](README.zh.md)

VoiceEdge Harness (`veh`) is an open-source fork of upstream [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`), originally developed by [DeepSeek AI](https://deepseek.com).

It inherits the **everything-is-a-plugin** architecture powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512).

Upstream documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Developer preview

VoiceEdge Harness and upstream DeepSeek Harness are in _developer preview_ and iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

Review the [safety notice](SAFETY.md) before running the project.

## Differences from upstream

Relative to upstream DeepSeek Harness, VoiceEdge Harness adds four workspace packages and runtime, Desktop, collaboration, and UI enhancements:

| Package | Path | Role |
| --- | --- | --- |
| `@deepseek-ai/dsh-veh-home` | `packages/util/veh-home/` | Resolves isolated `VEH_HOME` paths defaulting to `~/.veh` without falling back to `DSH_HOME`. |
| `@deepseek-ai/dsh-voice-edge` | [`packages/host/voice-edge/`](packages/host/voice-edge/README.md) | Provides the `/api/voice-edge` HTTP bridge (`/session/bind`, `/event`, `/tool/execute`), outbound brand rewriting (`brand.ts`), and the `--import ./packages/host/voice-edge/src/register.ts` runtime interceptor. |
| `@deepseek-ai/dsh-client-ui-voice-edge` | [`packages/client/ui-voice-edge/`](packages/client/ui-voice-edge/README.md) | Renders read-only mirrored `voice-edge/*` session events in the Web chat view. |
| `@deepseek-ai/dsh-command-ve` | `packages/host/command-ve/` | Provides the `/ve` slash command and two-layer backpropagation engineering workflow mounted in `packages/bundle/web-app/cordis.patch.yml`. |

- **VEH runtime interceptor and environment isolation**: Preloading `--import ./packages/host/voice-edge/src/register.ts` isolates runtime storage under `~/.veh` (`VEH_HOME`), handles first-run migration from `~/.dsh` to `~/.veh`, and applies outbound brand rewriting.
- **Desktop VEH build plugin and release tooling**: Adds `apps/desktop/scripts/plugins/veh-build-plugin.mjs`, Desktop runtime interceptors (`apps/desktop/src/veh-interceptor.ts` and `apps/desktop-host/src/veh-interceptor.ts`), source packaging (`pnpm run pack:source`), release scripts (`pnpm run release` and `pnpm run release:delete`), and `.github/workflows/desktop-release.yml`.
- **Agent teamwork enabled by default in Web and Desktop**: `packages/bundle/web-app/cordis.patch.yml` overrides `agent-team` with `defaultEnabled: true` (keeping `maxTasks: 256`), so new interactive root sessions start with Agent Teams active while Headless, SDK, and ACP profiles keep explicit opt-in (`defaultEnabled: false`).
- **Default-enabled SQLite FTS full-text session search and in-session match navigation**: Enables SQLite FTS search by default (`openAt: first-search`, `journalMode: wal`) with per-profile persistent indexes at `<profileHome>/cache/session-search-<profile>.sqlite`, `session/searchEvents`, source (regular vs. Mirror) and workspace filters, cold-index progress reporting, match jump-and-highlight with in-session previous/next match navigation, and registered `voice-edge` Mirror event extractors.
- **Unified read-only session preview and archived session preview**: Adds `session/preview` and the `SessionPreviewOverlay` read-only modal (without waking an agent or changing archive state, with pagination and in-preview search navigation); clicking an archived session in the sidebar opens read-only preview directly with an **Unarchive & open** action.
- **Session archive/delete concurrency state machine, cascading deletion, and UI enhancements**: Builds on `AgentRegistry.dispose`, `WorkspaceRegistry.deleteSession`, and sidebar deletion menus with `getSessionArchiveState` / `getSessionDeleteState` delete-tombstone protection, `ArchivedSessionGate` ancestor-chain interception, post-order cascading deletion of `subagent` descendant trees in `WorkspaceRegistry.deleteSession`, drain barriers and crash recovery via `pendingSessionDeletes`, Voice Edge Mirror archive/delete lifecycle integration, empty-session slash-command card visibility fixes, a raster-only inline base64 image rendering gate (rejecting SVG), `/ve` command cards, and direct click-to-open artifact paths.

## The /ve workflow

`@deepseek-ai/dsh-command-ve` registers the `/ve` slash command to separate **Foreman** prompt drafting from **Team Lead** execution and cross-repository lesson backpropagation.

### Command reference

| Command | Mode | Purpose |
| --- | --- | --- |
| `/ve` | Read-only (repo) | Synchronize unmodified global `$VEH_HOME/ve` seeds on entry, then print the current VE status snapshot (VEH home, repo root, seed version, pending journal entries, pending/deferred proposals, active drafts) plus full usage help without writing `.memory/`, registering workspaces, or invoking a model. |
| `/ve task [requirement]` | Foreman | Without `requirement`, enter standby intake mode to clarify scope before creating a draft; with `requirement`, create a durable Foreman draft under `.memory/foreman/drafts/<draft_id>/` with immutable `versions/v001.md` and `state.json`. Unconditionally injects a startup mandatory Lessons self-check and pre-work curation gate before drafting proceeds. |
| `/ve resume <draft_id> [instruction]` | Foreman | Resume a mutable Foreman draft (capturing any manual edit into `versions/v(NNN+1).md`) and apply optional natural-language instructions, any local review file (format-agnostic), or attachments, always waking the Foreman with the startup mandatory Lessons curation gate (when `BASIS_STALE` is detected without a valid human `basis_override_ack`, automatically triggers a §2–§4 basis rebase without asking the user while preserving §0/§1 100%; otherwise when `instruction` is omitted, the Foreman asks the user for details; for `FROZEN` drafts, directly supersedes the frozen contract, archives the prior export, and derives a new mutable draft without running `/ve audit` first). |
| `/ve audit <draft_id> [--max-rounds N] [--read-only]` | Audit (export) | Mutable drafts only (rejects `FROZEN` drafts and directs to `/ve resume <draft_id> [instruction]`): export a copyable external blind dual-review audit prompt (unified `review_kind: "dual_review"`) under `reviews/audit_prompt_vNNN.md` bound to `current_version_sha256` without binding a session role or invoking a model. Defaults to iterative mutable audit (`--max-rounds` defaults to `3`), enforces startup mandatory Layer 2 `audit-lead` Lessons curation and `/tmp/` final-report mirroring, and supports orthogonal `--read-only` (keeping draft versions, `state.json`, and `decisions.jsonl` strictly read-only). |
| `/ve check <draft_id>` | Read-only (repo) | Synchronize unmodified global `$VEH_HOME/ve` seeds on entry, then run a lock-free pre-check of all 7 freeze gates and the Draft Execution Guard without writing `.memory/`, registering workspaces, or invoking a model (underlying `checkDraftGates` and `ve_check_draft` remain strictly zero-write). |
| `/ve close <draft_id>` | Close (draft) | Atomically transition a mutable draft (`DRAFTING`, `WAITING_USER`, `EXTERNAL_REVIEW`, or `READY_TO_FREEZE`) to terminal `CLOSED` status while preserving all historical draft files on disk without binding a session role or invoking a model; rejects terminal (`FROZEN`, `SUPERSEDED`, `CLOSED`), missing, corrupt, ID-mismatched, or symlinked drafts fail-closed with zero disk writes. |
| `/ve freeze <draft_id>` | Freeze (export) | Verify all 7 freeze gates, strip the `DRAFT_ONLY` banner, attach `VE_FROZEN_PROOF` metadata, and export the copyable frozen Team Lead task contract to `.memory/prompt/<draft_id>.md` without binding a session role or invoking a model. |
| `/ve run impl <draft_id>` | Implementation Lead | Validate that `<draft_id>` is `FROZEN` with intact export and `FROZEN_PROOF` hashes (rejects `foreman` and `audit-lead` sessions with zero disk writes), bind persistent `ve/role-assigned` (`impl-lead`), and submit the full frozen contract plus Layer 2 `impl-lead/lessons.md` via `agent.followup` with `impl-lead` redlines (including startup mandatory Layer 2 Lessons curation, `wait_agent` bounded loop `timeout_ms <= 45_000` ms, Stage 4 `ADOPT_A` / `ADOPT_B` confirmed unfixed `P2` recording & user reporting, and `/tmp/` final-report mirroring with a clickable local path link) injected into the System Prompt. |
| `/ve run audit <draft_id> [--max-rounds N] [--read-only]` | Audit Lead | Mutable drafts only (rejects `foreman` and `impl-lead` sessions with zero disk writes): generate the external audit prompt (default iterative mutable audit with `--max-rounds` default `3` — where terminal round `round === max_rounds` closes directly as `READY` with `stop_reason: "terminal_round_recheck_closed"` once all valid defects are fixed and confirmed CLOSED by the original 2 reviewers with zero unresolved blockers, orthogonal `--read-only`), bind persistent `ve/role-assigned` (`audit-lead`), and submit the full audit prompt via `agent.followup` with `audit-lead` redlines (including startup mandatory Layer 2 Lessons curation, `wait_agent` bounded loop `timeout_ms <= 45_000` ms, standalone fenced `/ve freeze` + `/ve run impl` on `READY`, and `/tmp/` final-report mirroring with a clickable local path link) injected into the System Prompt. |
| `/ve review [--include-deferred]` | Governance | Aggregate and inspect sanitized global backpropagation proposals across registered repositories via the Host Broker (optionally including deferred items); non-user-caused artifact validation warnings are hidden from user output and deferred to the owning repository's next Foreman/Team Lead self-check. |
| `/ve decide <prop_id> <merged_global\|local_only\|rejected\|deferred> [--next-review-at <ISO>] [note]` | Governance | Record a governance decision for a global proposal via the four-phase transaction journal and update global rules/stats (`--next-review-at <ISO>` is required for `deferred` and rejected for other decisions). |
| `/ve status` | Read-only (repo) | Synchronize unmodified global `$VEH_HOME/ve` seeds on entry, then print a snapshot of VEH home, repo root, seed version, pending journal entries, pending/deferred proposals, and active drafts without writing `.memory/`, registering workspaces, acquiring draft locks, or invoking a model. |

**Seed sync & attachment gate**: Any valid `/ve` command entry point synchronizes unmodified global `$VEH_HOME/ve` seeds via `ensureSeeds` before dispatch (invalid commands, role-conflict rejections, and attachment-rejected calls exit immediately with zero disk writes, and `CONSTITUTION.md` plus user-edited seeds remain protected via sidecars). Only `task` and `resume` accept attachments; all other entry points immediately reject attachments without syncing seeds or invoking a model. Top-level subcommands, `/ve run` targets (`i` → `impl`, `a` → `audit`), and `/ve decide` decision values accept unambiguous prefixes.

**Read-only self-check tools (`ve_check_draft`, `ve_check_artifacts`)**: When the `tools` service is mounted, `@deepseek-ai/dsh-command-ve` registers two lock-free, zero-write, concurrency-safe tools. `ve_check_draft` shares the single-source `checkDraftGates` implementation with `/ve check` and `/ve freeze` so the Foreman can self-verify every draft version before replying. `ve_check_artifacts` validates repository-local VE artifacts (`.memory/DEGRADED_REVIEW/<run_id>/manifest.json` including missing/misplaced checks and finalized state-machine consistency, `.memory/ve/pending_global_backprop.jsonl`, `.memory/ve/03-lessons.stats.json`, Layer 2 `.memory/ve/roles/**`, and `.memory/foreman/drafts/*/{state.json,reviews/*.json}`) with step-by-step `lstat` symlink-escape protection without touching other repositories or `~/.veh/ve/`.

### End-to-end workflow

1. **Foreman drafting and immutable version iteration**: Start a draft with `/ve task [requirement]` (or run bare `/ve task` to clarify scope in standby mode first) and refine or supersede drafts through `/ve resume <draft_id> [instruction]` (when `/ve resume` detects `BASIS_STALE` without a valid human `basis_override_ack`, the Foreman automatically rebases only §2–§4 workflow/template boilerplate to the latest VE basis while preserving §0/§1 100%, writes `versions/v(NNN+1).md`, refreshes basis hashes/`basis_status: "FRESH"`, and runs `ve_check_draft` without asking the user). On startup, the Foreman must first inspect and curate Layer 1 `.memory/ve/03-lessons.md` (including cross-role feedback and duplicate keys in `03-lessons.stats.json`) and its own Layer 2 `.memory/ve/roles/foreman/lessons.md` (backing up to `.memory/ve/history/`, archiving older entries to `ARCHIVE.md`, and running `ve_check_artifacts` to zero issues) before advancing draft work. Each edit writes a new immutable `versions/vNNN.md` and updates `state.json`; the Foreman may inspect repository files read-only, self-checks every version with `ve_check_draft`, must never ask pointless questions or obvious choices, edit code, run tests, self-investigate root causes or write its own solution into the draft, or alter Audit Team / externally confirmed draft text (zero deletions or edits to previously confirmed clauses unless the user explicitly approves, except for §2–§4 `BASIS_STALE` auto-rebase), and presents two explicit external audit commands (`/ve run audit <draft_id> --max-rounds 3` and `/ve run audit <draft_id> --read-only`) once a draft is ready.
2. **Optional external blind dual-review audit (mutable drafts only, unified `review_kind: "dual_review"`)**: Either start a fresh session and run `/ve run audit <draft_id> --max-rounds 3` (or `/ve run audit <draft_id> --read-only`) to launch Audit Team Lead directly, or run `/ve audit <draft_id> [--max-rounds N] [--read-only]` to export a copyable audit prompt under `reviews/audit_prompt_vNNN.md`. Both commands default to iterative mutable audit (`--max-rounds` defaults to `3`), reject `--loop`, and support orthogonal `--read-only` (keeping draft versions, `state.json`, and `decisions.jsonl` strictly read-only). On startup, Audit Lead must first inspect and curate its own Layer 2 `.memory/ve/roles/audit-lead/lessons.md` before beginning audit execution, must never self-investigate root causes without delegating to subagents across regular and rework phases, and must keep looping `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; strictly forbidding `>= 60_000` ms) while subagents are running; in Round 1 blind review, Audit Lead delegates read-only review subagents to pre-run non-mutating read-only baseline gates from the draft DoD (excluding build, `--write`/`--fix`, snapshot refresh, or side-effecting E2E runs, marking skipped commands `NOT_RUN_SIDE_EFFECT`), reports confirmed pre-existing or suspicious failures to the user immediately, and enforces mode/whitelist closure before any `READY` or `/ve freeze`; every review round runs two different-Focus reviewers independently, unconditionally swaps Focus for a second blind pass, and cross-examines any findings or disagreements so every accepted finding has two-reviewer agreement (mutable cycles further require fixes, re-review by the original two reviewers, and—while `round < max_rounds`—a mandatory zero-prior-findings blind dual review by two new mutually disjoint reviewers reaching 0 P0/P1/P2, or on the terminal round `round === max_rounds` direct `READY` closure via `stop_reason: "terminal_round_recheck_closed"` once all valid defects are fixed into the latest immutable version and confirmed CLOSED by the original 2 reviewers with zero unresolved blockers, never downgrading to `FIX_BEFORE_FREEZE` / `max_rounds_reached`, always closing with standalone fenced `/ve freeze <draft_id>` (`[Current session]`) and fresh-session `/ve run impl <draft_id>` (`[Separate new session]`) commands). In its final delivery reply, Audit Lead also mirrors the complete report to a local `/tmp/` `.md` file (such as `/tmp/ve-audit-report-<draft_id>.md`) and provides a clickable local path link (never `file://`). Afterward, run `/ve resume <draft_id> [instruction]` with optional natural language, any local review file (format-agnostic), or attachments (omitting `instruction` wakes the Foreman to ask for details) to read and apply revisions.
3. **7-gate pre-check, draft closing, and freeze export**: To abandon a mutable draft without freezing, run `/ve close <draft_id>` to transition it atomically to terminal `CLOSED` status while keeping historical files intact on disk. Otherwise, validate all 7 freeze gates and the Draft Execution Guard via `/ve check <draft_id>`, then run `/ve freeze <draft_id>` to export the copyable frozen task contract to `.memory/prompt/<draft_id>.md` (archiving any superseded contract under `.memory/prompt/archive/`). The 7 gates enforce: (1) zero unresolved `<...>` placeholders, (2) zero `open_blockers`, (3) schema-validated reviews with zero `NEEDS_RECONFIRM` and all P0/P1 findings closed, (4) required core sections (Goals, Non-Goals, Write Scope/Whitelist, Oracle, DoD), (5) valid `effective_lessons_sha256` and `template_sha256`, (6) draft content hash matching `state.current_version_sha256`, and (7) basis freshness (`BASIS_STALE` requires an explicit human `basis_override_ack`).
4. **Team Lead orchestration (Phases 0–6B) and A/B comparison**: Open a new session and run `/ve run impl <draft_id>` (or copy `.memory/prompt/<draft_id>.md` into a fresh session) to start Implementation Team Lead. On startup, Team Lead must first inspect and curate its own Layer 2 `.memory/ve/roles/impl-lead/lessons.md` before entering Phase 0 execution, and must keep looping `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; strictly forbidding `>= 60_000` ms) whenever subagents are still running, executing Phase 0.0 Preflight (`DRAFT_NOT_FROZEN`, `PROMPT_NOT_FROZEN`, and `TEAM_MODE_REQUIRED`), Milestone A design (capped strictly at ≤ 3 rounds aligned with `audit --max-rounds 3` with no Milestone A `HUMAN_DECISION_REQUIRED` circuit-breaker, balancing Worker count and wall-clock time under the dual objective of minimizing Worker count and maximizing time utilization—keeping strongly dependent, small-scope, or simple tasks in a single Worker without force-splitting while always parallelizing extra-long or independent disjoint-scope tasks across multiple Workers) and Milestone B parallel Worker implementation under the 5-step dual-review closure loop (independent blind review → mandatory Focus-swap blind review → cross-examination → Worker fixes → original 2-reviewer re-review → mandatory zero-prior-findings blind dual review by two new mutually disjoint reviewers reaching 0 P0/P1/P2), Phase 3 local static and test verification (unified `stage_3` sequence, `<= 3` rounds, clean R1 zero-edit convergence), Phase 4 read-only `degraded-solo` A/B comparison inside an isolated `/tmp` sandbox (independent blind review → mandatory Focus-swap blind review → cross-examination on findings/disagreements; whenever Stage 4 resolves as `ADOPT_A` or `ADOPT_B` with dual-review confirmed unfixed `P2` findings, every unfixed `P2` must be recorded in `04_compare_team_vs_degraded.md` and propagated to Stage 6B `06_finalize.md`, `/tmp/ve-report-<run_id>.md`, and the final user reply so the user can decide whether to rework), optional Phase 5 fusion/rework with zero-inheritance re-verification, and Phase 6A/6B finalization (`06_finalize.md` and `.memory/DEGRADED_REVIEW/<run_id>/manifest.json`), running `ve_check_artifacts` after initialization and before finalization to fix any validation issues on the spot. For the Phase 6B final reply (and any post-finalize rework closure), Team Lead mirrors the complete final work report to a local `/tmp/` `.md` file (such as `/tmp/ve-report-<run_id>.md`) and includes a clickable local path link (never `file://`).
5. **Cross-repository global backpropagation governance**: Run `/ve review [--include-deferred]` to inspect sanitized global lesson proposals queued across registered repositories, then adjudicate each proposal with `/ve decide`. The Host Broker commits decisions through the four-phase `decision_journal.jsonl` transaction log and idempotently aggregates global `03-lessons.stats.json`. Non-user-caused validation warnings are suppressed from `/ve review` user output and surfaced internally during the owning repository's next `/ve task`, `/ve resume`, or Team Lead run for in-place repair.

### Safety guardrails

- **Human-owned constitution (`~/.veh/ve/CONSTITUTION.md`)**: Permanently excluded from `meta.json` auto-upgrades and enforces 8 non-weakenable boundaries (Foreman never launches Team Lead; Team Lead never writes `~/.veh/ve/`; `.memory/prompt/` stores frozen deliverables only; zero Git pollution; Lead stays permanently read-only on source/tests with full whitelist diff review; Phase 0.0 Team mode Preflight cannot be skipped; `degraded-solo` runs strictly inside `/tmp` without subagents or Team tools; fusion artifact C inherits zero prior passes).
- **Two-layer VE lessons & Team Lead iron rules**: Layer 1 backprop lessons (`.memory/ve/03-lessons.md`, `03-lessons.stats.json`, `ARCHIVE.md`, `pending_global_backprop.jsonl`, global `$VEH_HOME/ve/`) stay intact; Layer 2 role-autonomous lessons live under `.memory/ve/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md}` with per-role autonomy (backup to `.memory/ve/history/`) and a ban on modifying another role's lessons (cross-role feedback via `.memory/ve/03-lessons.md`), and every role enforces startup mandatory pre-work curation of its owned lessons before entering main work. Team Lead iron rules across all regular and rework phases: never self-investigate root causes without delegating to subagents (never self-diagnose rework root causes; question original passing reviewers first), never edit source/tests (`CONSTITUTION.md` rule 5 permanently read-only on source/tests, no exceptions; scoped workers only, Stage 3 diff/dual-review mandatory), balance Worker count and wall-clock time in Milestone A (minimize Worker count, maximize time utilization: keep strongly dependent, small-scope, or simple tasks in a single Worker without force-splitting, and ALWAYS parallelize extra-long or independent disjoint-scope tasks across multiple Workers), and enforce the strict multi-round post-finalize rework sequence identically on every round (NEVER spawn new blind reviewers prematurely; have pre-rework Stage 3 dual reviewers diagnose root causes and record omission/error lessons first; reconvene Milestone A subagents when root causes stem from task contract, design ledger/finalized design, engineering blueprint, or user-provided initial plan defects to produce new rework docs without overwriting frozen docs and save a separate revised copy of the user-provided plan without overwriting the original, and pass Milestone A dual blind review (`0 P0 / 0 P1 / 0 P2`, `<= 3` rounds) BEFORE dispatching Workers; route rework to the original worker and re-run local gates; obtain pre-rework Stage 3 dual-reviewer closure confirmation before launching a 100% unguided blind dual review with two new mutually disjoint reviewers and zero prior-findings context (no total cap on independent user rework batches via `rework_batch`, per-batch `<= 3` rounds; `ve-impl-rework-reminder` injected only when a finalized `manifest.json` matching `draft_id` exists) running Pass 1 + Swapped-Focus Pass 2 + Pass 3 cross-examination without disclosing fix checklists or change focus; or supply full design blueprint and context for any fresh subagent) ([command-ve README](packages/host/command-ve/README.md)).
- **Three-role System Prompt redline injection**: Binding a top-level session via `/ve task` or `/ve resume` (`foreman`), `/ve run audit` (`audit-lead`), or `/ve run impl` (`impl-lead`) persists `ve/role-assigned` and injects the matching role identity and hard redlines directly into the **System Prompt** (`systemPrompt` section) across every turn, compaction, and restore—with zero user-message pollution, three-way zero-write role conflict guards, and full isolation from `subagent` / `subagent_fork` child sessions.
- **Draft Execution Guard**: Every Foreman draft carries a mandatory `DRAFT_ONLY / NOT_FROZEN` header, and Team Lead Phase 0.0 validates both header absence and a matching `VE_FROZEN_PROOF` SHA-256 checksum against disk state before creating any run directory.
- **Git isolation for `.memory/`**: All `.memory/` directories are local-only workflow artifacts and must never be staged or committed with `git add` or `git commit`.
- **Proposal sanitization and crash-recoverable decisions**: Global proposals queued in `pending_global_backprop.jsonl` are sanitized and capped at 600 bytes each, and `/ve decide` executes through the four-phase `decision_journal.jsonl` log for idempotent crash recovery.

### Key artifact paths

| Path | Responsibility |
| --- | --- |
| `~/.veh/ve/` | Global VE home storing human-owned `CONSTITUTION.md`, bundled seed rules (`00-kickoff.md`–`04-compare-backprop.md`, `ARCHIVE.md`, `templates/`), `workspaces.json`, `03-lessons.stats.json`, `reviewed_proposals.jsonl`, `deferred_proposals.jsonl`, and `decision_journal.jsonl`. |
| `.memory/foreman/drafts/<draft_id>/` | Durable Foreman draft state (`state.json`), immutable `versions/vNNN.md` files, and external audit prompts and records. |
| `.memory/prompt/` | Frozen Team Lead task contracts exported exclusively by `/ve freeze <draft_id>` (`<draft_id>.md`) and superseded contracts in `.memory/prompt/archive/`. |
| `.memory/report/<run_id>/` | Per-run Team Lead evidence ledger (`00_workflow_patch.md`, `01_milestone_a_design.md`, `02_team_pre_pass.md`, `03_team_final_pass.md`, `04_compare_team_vs_degraded.md`, `05_fusion_c_pass.md`, and `06_finalize.md`). |
| `.memory/DEGRADED_REVIEW/<run_id>/` | Required per-run Schema v2 `manifest.json` (integer `schema_version: 2`, 4D status, attempts/comparisons/verifications, `applied_lessons`), frozen `task_contract.frozen.md` / `compare_protocol.frozen.md`, `degraded_review.md`, and `lesson_candidates.md`. |
| `.memory/ve/` | Repository-local VE lessons, `03-lessons.stats.json`, and the `pending_global_backprop.jsonl` queue awaiting `/ve review` and `/ve decide`. |
| `/tmp/` | Isolated sandbox for Phase 4 `degraded-solo` A/B comparison runs, mirrored Team Lead final work reports (`/tmp/ve-report-<run_id>.md`, `/tmp/ve-audit-report-<draft_id>.md`), and optional saved long `/ve task` command files, keeping the real repository untouched. |

## Run

### Run from source

To build and run VoiceEdge Harness from a repository checkout:

```sh
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` starts the Web UI at `http://127.0.0.1:3080` using those built artifacts without rebuilding, opening the default browser on a local launch (an SSH launch only prints the host URL; pass `--no-open` to skip opening a browser). Use `pnpm run pack:source` to package a distributable source tarball. See [Web UI guide](docs/user/guide/index.md).

### Run upstream from `npm`

To run the upstream DeepSeek Harness `npm` package (without VoiceEdge Harness fork additions), install `Node.js` and run:

```sh
npx @deepseek-ai/dsh web
```

## Community and support

- Submit upstream feedback or bug reports through [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, `pnpm run dev:desktop` starts the Desktop shell in development mode, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
