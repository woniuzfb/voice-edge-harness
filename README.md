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
- **Persistent session deletion and UI enhancements**: Adds `AgentRegistry.dispose`, `WorkspaceRegistry.deleteSession`, and sidebar deletion menus, along with a raster-only inline base64 image rendering gate (rejecting SVG), `/ve` command cards, and direct click-to-open artifact paths.

## The /ve workflow

`@deepseek-ai/dsh-command-ve` registers the `/ve` slash command to separate **Foreman** prompt drafting from **Team Lead** execution and cross-repository lesson backpropagation.

### Command reference

| Command | Mode | Purpose |
| --- | --- | --- |
| `/ve` | Read-only (repo) | Synchronize unmodified global `$VEH_HOME/ve` seeds on entry, then print the current VE status snapshot (VEH home, repo root, seed version, active drafts, pending journal entries, pending/deferred proposals) plus full usage help without writing `.memory/`, registering workspaces, or invoking a model. |
| `/ve task [requirement]` | Foreman | Without `requirement`, enter standby intake mode to clarify scope before creating a draft; with `requirement`, create a durable Foreman draft under `.memory/foreman/drafts/<draft_id>/` with immutable `versions/v001.md` and `state.json`. |
| `/ve resume <draft_id> [instruction]` | Foreman | Resume a mutable Foreman draft (capturing any manual edit into `versions/v(NNN+1).md`) and apply optional natural-language instructions, any local review file (format-agnostic), or attachments, always waking the Foreman (when `instruction` is omitted, the Foreman asks the user for details; for `FROZEN` drafts, directly supersedes the frozen contract, archives the prior export, and derives a new mutable draft without running `/ve audit` first). |
| `/ve audit <draft_id> [--loop [--max-rounds N]]` | Audit | Mutable drafts only (rejects `FROZEN` drafts and directs to `/ve resume <draft_id> [instruction]`): generate an external Fresh-Pair blind-audit prompt bound to `current_version_sha256` (`--loop` enables multi-round cycles, default `N = 5`). |
| `/ve check <draft_id>` | Read-only (repo) | Synchronize unmodified global `$VEH_HOME/ve` seeds on entry, then run a lock-free pre-check of all 7 freeze gates and the Draft Execution Guard without writing `.memory/`, registering workspaces, or invoking a model (underlying `checkDraftGates` and `ve_check_draft` remain strictly zero-write). |
| `/ve freeze <draft_id>` | Freeze | Verify all 7 freeze gates, strip the `DRAFT_ONLY` banner, attach `VE_FROZEN_PROOF` metadata, and export the frozen Team Lead task contract to `.memory/prompt/<draft_id>.md`. |
| `/ve review [--include-deferred]` | Governance | Aggregate and inspect sanitized global backpropagation proposals across registered repositories via the Host Broker (optionally including deferred items); non-user-caused artifact validation warnings are hidden from user output and deferred to the owning repository's next Foreman/Team Lead self-check. |
| `/ve decide <prop_id> <merged_global\|local_only\|rejected\|deferred> [--next-review-at <ISO>] [note]` | Governance | Record a governance decision for a global proposal via the four-phase transaction journal and update global rules/stats (`--next-review-at <ISO>` is required for `deferred` and rejected for other decisions). |
| `/ve status` | Read-only (repo) | Synchronize unmodified global `$VEH_HOME/ve` seeds on entry, then print a snapshot of active drafts, registered workspaces, pending proposals, and global rule metadata without writing `.memory/`, registering workspaces, acquiring draft locks, or invoking a model. |

**Seed sync & attachment gate**: Any valid `/ve` command entry point synchronizes unmodified global `$VEH_HOME/ve` seeds via `ensureSeeds` before dispatch (invalid commands and attachment-rejected calls exit immediately with zero disk writes, and `CONSTITUTION.md` plus user-edited seeds remain protected via sidecars). Only `task` and `resume` accept attachments; all other seven entry points immediately reject attachments without syncing seeds or invoking a model.

**Read-only self-check tools (`ve_check_draft`, `ve_check_artifacts`)**: When the `tools` service is mounted, `@deepseek-ai/dsh-command-ve` registers two lock-free, zero-write, concurrency-safe tools. `ve_check_draft` shares the single-source `checkDraftGates` implementation with `/ve check` and `/ve freeze` so the Foreman can self-verify every draft version before replying. `ve_check_artifacts` validates repository-local VE artifacts (`.memory/DEGRADED_REVIEW/<run_id>/manifest.json` including missing/misplaced checks and finalized state-machine consistency, `.memory/ve/pending_global_backprop.jsonl`, `.memory/ve/03-lessons.stats.json`, and `.memory/foreman/drafts/*/{state.json,reviews/*.json}`) with step-by-step `lstat` symlink-escape protection without touching other repositories or `~/.veh/ve/`.

### End-to-end workflow

1. **Foreman drafting and immutable version iteration**: Start a draft with `/ve task [requirement]` (or run bare `/ve task` to clarify scope in standby mode first) and refine or supersede drafts through `/ve resume <draft_id> [instruction]`. Each edit writes a new immutable `versions/vNNN.md` and updates `state.json`; the Foreman may inspect repository files read-only, self-checks every version with `ve_check_draft`, and must never ask pointless questions or obvious choices, edit code, or run tests.
2. **Optional external Fresh-Pair audit (mutable drafts only)**: Run `/ve audit <draft_id>` for a single-round read-only external blind-audit prompt, or pass `--loop [--max-rounds N]` (default `N = 5`) for iterative cycles. Audit Lead must keep waiting via `wait_agent` while subagents are running; every review round runs two different-Focus reviewers independently, unconditionally swaps Focus for a second blind pass, and cross-examines any findings or disagreements so every accepted finding has two-reviewer agreement (`--loop` further requires fixes, re-review by the original two reviewers, and a mandatory zero-prior-findings Fresh-Pair dual-blind pass reaching 0 P0/P1/P2 before closing). Afterward, run `/ve resume <draft_id> [instruction]` with optional natural language, any local review file (format-agnostic), or attachments (omitting `instruction` wakes the Foreman to ask for details) to read and apply the revision (with digest `PROMPT_HASH_MISMATCH` and symlink-safe checks where applicable).
3. **7-gate pre-check and freeze export**: Validate all 7 freeze gates and the Draft Execution Guard via `/ve check <draft_id>`, then run `/ve freeze <draft_id>` to export the frozen task contract to `.memory/prompt/<draft_id>.md` (archiving any superseded contract under `.memory/prompt/archive/`). The 7 gates enforce: (1) zero unresolved `<...>` placeholders, (2) zero `open_blockers`, (3) schema-validated reviews with zero `NEEDS_RECONFIRM` and all P0/P1 findings closed, (4) required core sections (Goals, Non-Goals, Write Scope/Whitelist, Oracle, DoD), (5) valid `effective_lessons_sha256` and `template_sha256`, (6) draft content hash matching `state.current_version_sha256`, and (7) basis freshness (`BASIS_STALE` requires an explicit human `basis_override_ack`).
4. **Team Lead orchestration (Phases 0–6B) and A/B comparison**: Launch a new Team Lead session from the frozen `.memory/prompt/<draft_id>.md`. Team Lead must call `wait_agent` whenever subagents are still running, executing Phase 0.0 Preflight (`DRAFT_NOT_FROZEN`, `PROMPT_NOT_FROZEN`, and `TEAM_MODE_REQUIRED`), Milestone A design and Milestone B parallel Worker implementation under the 5-step dual-review closure loop (independent blind review → mandatory Focus-swap blind review → cross-examination → Worker fixes → original 2-reviewer re-review → mandatory zero-prior-findings Fresh-Pair dual-blind pass reaching 0 P0/P1/P2), Phase 3 local static and test verification, Phase 4 read-only `degraded-solo` A/B comparison inside an isolated `/tmp` sandbox (independent blind review → mandatory Focus-swap blind review → cross-examination on findings/disagreements), optional Phase 5 fusion/rework with zero-inheritance re-verification, and Phase 6A/6B finalization (`06_finalize.md` and `.memory/DEGRADED_REVIEW/<run_id>/manifest.json`), running `ve_check_artifacts` after initialization and before finalization to fix any validation issues on the spot.
5. **Cross-repository global backpropagation governance**: Run `/ve review [--include-deferred]` to inspect sanitized global lesson proposals queued across registered repositories, then adjudicate each proposal with `/ve decide`. The Host Broker commits decisions through the four-phase `decision_journal.jsonl` transaction log and idempotently aggregates global `03-lessons.stats.json`. Non-user-caused validation warnings are suppressed from `/ve review` user output and surfaced internally during the owning repository's next `/ve task`, `/ve resume`, or Team Lead run for in-place repair.

### Safety guardrails

- **Human-owned constitution (`~/.veh/ve/CONSTITUTION.md`)**: Permanently excluded from `meta.json` auto-upgrades and enforces 8 non-weakenable boundaries (Foreman never launches Team Lead; Team Lead never writes `~/.veh/ve/`; `.memory/prompt/` stores frozen deliverables only; zero Git pollution; Lead stays read-only on source and tests with full whitelist diff review; Phase 0.0 Team mode Preflight cannot be skipped; `degraded-solo` runs strictly inside `/tmp` without subagents or Team tools; fusion artifact C inherits zero prior passes).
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
| `/tmp/` | Isolated sandbox for Phase 4 `degraded-solo` A/B comparison runs and optional saved long `/ve task` command files, keeping the real repository untouched. |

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
