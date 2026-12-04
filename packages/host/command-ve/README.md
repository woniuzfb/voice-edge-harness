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

Compose `@deepseek-ai/dsh-command-ve` alongside `@deepseek-ai/dsh-commands`. The plugin exports `name = 'command-ve'`, declares `inject = ['commands']`, and defines an empty `Config` schema (`Schema.object({})`). It resolves optional `workingDirectory` and `tools` services when present.

```yaml
- id: commands
  name: '@deepseek-ai/dsh-commands'
- id: command-ve
  name: '@deepseek-ai/dsh-command-ve'
```

### Command reference

All 10 entry points resolve the target repository root from the session working directory (`workingDirectory` service, then `session.header.cwd`, then `process.cwd()`) and locate global VE weights under `getVehHome()` (`$VEH_HOME/ve` or `~/.veh/ve`).

| Input | Result |
|---|---|
| `/ve` | Returns the read-only status snapshot followed by usage text |
| `/ve status` | Returns the read-only status snapshot (VEH home, repo root, seed version, active drafts, pending journal entries, and proposal counts) |
| `/ve task [requirement]` | Ensures global seeds, reconciles the decision journal, registers the workspace, optionally creates a new draft under `.memory/foreman/drafts/<draft_id>/`, inspects repository-local VE artifacts read-only, and submits a Foreman wake-up followup to the agent |
| `/ve resume <draft_id> [note]` | Resumes an existing draft, captures any manual edit into a new immutable version, inspects repository-local VE artifacts read-only, and submits a Foreman wake-up followup |
| `/ve revise <draft_id> [instruction]` | Advances a mutable draft to a new immutable version (or directly supersedes a `FROZEN` draft into a new draft without running `/ve audit` first) from optional natural-language instructions, any local review file (format-agnostic), or attachments (when `instruction` is omitted, wakes the Foreman to ask the user for details), inspects repository-local VE artifacts read-only, and always submits a Foreman wake-up followup |
| `/ve audit <draft_id> [--loop [--max-rounds N]]` | Mutable drafts only (rejects `FROZEN` drafts and directs to `/ve revise <draft_id> [instruction]`): generates a single-round or multi-round external audit prompt (default `--max-rounds` is `5`) |
| `/ve check <draft_id>` | Runs a read-only, lock-free check of all 7 freeze checks and the Draft Execution Guard |
| `/ve freeze <draft_id>` | Validates all freeze checks and exports the frozen prompt into `.memory/prompt/` |
| `/ve review [--include-deferred]` | Scans registered repositories and aggregates pending (and optionally deferred) backpropagation proposals; suppresses non-user-caused validation warnings from user-facing output while keeping files lossless and preserving `reviewProposals().warnings` for Host Broker diagnostics |
| `/ve decide <prop_id> <merged_global\|local_only\|rejected\|deferred> [--next-review-at <ISO>] [note]` | Records a durable proposal decision; `deferred` requires `--next-review-at <ISO>` |

**Prefix shorthand rules:**
- Top-level subcommands and `/ve decide` decision values accept case-insensitive, unambiguous prefixes (for example, `/ve d` or `/ve de` resolves to `/ve decide`, and `m`, `me`, or `merge` resolves to `merged_global`).
- Ambiguous prefixes matching multiple candidates (such as `r`, `re`, `rev`, or `revi`) are rejected immediately with the list of conflicting candidates.
- All `--` long option flags (`--loop`, `--max-rounds`, `--include-deferred`, `--next-review-at`) and dynamic arguments (`draft_id`, `prop_id`, etc.) require exact matching.
- Attachment validation applies to the resolved canonical subcommand, so ambiguous or restricted shorthands carrying attachments are always rejected.

### Attachment validation

`/ve` declares `input.attachments = true`, and `parseVeCommand` admits attachments only for `/ve task`, `/ve resume`, and `/ve revise`. Bare `/ve`, `audit`, `check`, `freeze`, `review`, `decide`, and `status` reject attachments immediately before mutating state.

### Optional `ve_check_draft` and `ve_check_artifacts` tools

When `ctx.inject(['tools'])` is satisfied, the plugin registers two read-only, lock-free, concurrency-safe tools:
- **`ve_check_draft`** (`{ draft_id: string, cwd?: string }`): shares `checkDraftGates` with `/ve check` and `/ve freeze`, returning `{ ok, draft_id, status?, revision?, current_version_file?, current_version_sha256?, failures }` and rendering a concise pass or failure summary.
- **`ve_check_artifacts`** (`{ run_id?: string, cwd?: string }`): runs `checkRepoArtifacts` strictly inside the current repository root (never acquiring locks, writing files, crossing repositories, or accessing `$VEH_HOME/ve/`). It validates `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` (detecting missing or misplaced manifests, Schema v2 errors, and finalized state-machine inconsistencies), `.memory/ve/pending_global_backprop.jsonl` (including relative-path safety and case-insensitive `CONSTITUTION.md` protection), `.memory/ve/03-lessons.stats.json`, and `.memory/foreman/drafts/**` (`state.json` and `reviews/*.json`), returning a structured pass/failure report with owner roles and in-place repair guidance.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Cordis plugin entry registering `/ve` on `ctx.commands` and optional `ve_check_draft` / `ve_check_artifacts` on `ctx.tools` |
| [`src/cli.ts`](src/cli.ts) | Deterministic subcommand parser, `draft_id` validation, and attachment check |
| [`src/handler.ts`](src/handler.ts) | Command dispatcher, zero-leakage `/ve review` formatter, Foreman wake-up prompt builder with internal artifact inspection, and status/check formatters |
| [`src/artifacts.ts`](src/artifacts.ts) | Read-only, lock-free repository VE artifact validator (`checkRepoArtifacts`) and report formatter |
| [`src/drafts.ts`](src/drafts.ts) | Immutable draft lifecycle, audit prompt generation, and freeze checks |
| [`src/broker.ts`](src/broker.ts) | Repository registration, status snapshots, proposal aggregation, and decision journal reconciliation |
| [`src/seeds.ts`](src/seeds.ts) | Global VE seed installation under `getVehHome()` |
| [`src/state-machine.ts`](src/state-machine.ts) | Run manifest state evaluation and deterministic terminal outcomes |
| [`src/schemas.ts`](src/schemas.ts) | Schema validation for draft state, full run manifests, lesson stats, and proposal queues |
| [`src/path-safety.ts`](src/path-safety.ts) | Path containment, symlink rejection, and SHA-256 helpers |
| [`src/types.ts`](src/types.ts) | Shared TypeScript interfaces for commands, drafts, run manifests, and artifact checks |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [VEH home resolver](../../util/veh-home/README.md) — resolves `$VEH_HOME` with strict isolation from `$DSH_HOME`.
- [Commands service](../../interaction/commands/README.md) — Host command registry and dispatch contract.

-----

<a id="model-experience"></a>
## Model Experience

### Foreman wake-up followups from `/ve task`, `/ve resume`, and `/ve revise`

#### What the model sees

When a user runs `/ve task`, `/ve resume`, or `/ve revise`, the handler runs read-only `checkRepoArtifacts(repoRoot)` and calls `invocation.agent.followup` with one user message containing any admitted attachments followed by the text built by `buildForemanFollowupPrompt`. That text states the repository root, global and repository VE weight paths, the 7 Foreman redlines, the Foreman questioning constraint (never ask the user pointless questions or obvious choices), the active draft directory and version file when a draft exists, and the pending proposal count. When missed repository-local VE artifact issues exist, an internal summary (up to 5 issues plus a truncation hint directing the Foreman to call `ve_check_artifacts`) is appended exclusively to `agent.followup`—never shown in the user-facing `CommandResult.text`—authorizing the Foreman to repair those repository-local VE artifacts in place while obeying all 7 redlines. Read-only and administrative subcommands (`/ve`, `status`, `audit`, `check`, `freeze`, `review`, `decide`) return direct command output to the UI without submitting a model message, and `/ve review` hides non-user-caused validation warnings from user-facing output.

#### Token effect

Each `/ve task`, `/ve resume`, or `/ve revise` invocation adds one user message to session history containing the wake-up prompt text (plus a bounded internal summary of up to 5 repository-local artifact issues when present) and any attached image or file blocks. All other `/ve` subcommands and rejected invocations add zero model tokens.

#### KV Cache effect

Appending a wake-up followup extends the session message history at the end of the conversation, preserving prior cached prefixes while invalidating nothing earlier in the transcript.

### Read-only `ve_check_draft` and `ve_check_artifacts` tools

#### What the model sees

When the `tools` service is mounted, the model receives two static tool definitions: `ve_check_draft` (`draft_id` required, `cwd` optional) and `ve_check_artifacts` (`run_id` optional, `cwd` optional). Each call returns the formatted pass message or structured failure list produced by `formatDraftGateCheckResult` or `formatRepoArtifactsReport`.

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
