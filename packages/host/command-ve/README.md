---
description: "Human-facing /ve slash command plugin for durable foreman drafts, external prompt audits, and cross-repository backpropagation workflows."
kind: "package-reference"
---

# @deepseek-ai/dsh-command-ve

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-command-ve` registers the `/ve` slash command on the Host command plane to manage durable foreman drafts, generate external audit prompts, check and freeze drafts into `.memory/prompt/`, and review or decide cross-repository backpropagation proposals. When the optional `tools` service is mounted, it also registers the read-only `ve_check_draft` tool so the active agent can validate all freeze checks before reporting back. Use this package in interactive deployments that mount `@deepseek-ai/dsh-commands`.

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
| `/ve task [requirement]` | Ensures global seeds, reconciles the decision journal, registers the workspace, optionally creates a new draft under `.memory/foreman/drafts/<draft_id>/`, and submits a Foreman wake-up followup to the agent |
| `/ve resume <draft_id> [note]` | Resumes an existing draft, captures any manual edit into a new immutable version, and submits a Foreman wake-up followup |
| `/ve revise <draft_id> <instruction_or_review_path>` | Advances the draft to a new immutable version (or supersedes a frozen draft into a new draft) and submits a Foreman wake-up followup |
| `/ve audit <draft_id> [--loop [--max-rounds N]]` | Generates a single-round or multi-round external audit prompt (default `--max-rounds` is `5`) |
| `/ve check <draft_id>` | Runs a read-only, lock-free check of all 7 freeze checks and the Draft Execution Guard |
| `/ve freeze <draft_id>` | Validates all freeze checks and exports the frozen prompt into `.memory/prompt/` |
| `/ve review [--include-deferred]` | Scans registered repositories and aggregates pending (and optionally deferred) backpropagation proposals |
| `/ve decide <prop_id> <merged_global\|local_only\|rejected\|deferred> [--next-review-at <ISO>] [note]` | Records a durable proposal decision; `deferred` requires `--next-review-at <ISO>` |

**Prefix shorthand rules:**
- Top-level subcommands and `/ve decide` decision values accept case-insensitive, unambiguous prefixes (for example, `/ve d` or `/ve de` resolves to `/ve decide`, and `m`, `me`, or `merge` resolves to `merged_global`).
- Ambiguous prefixes matching multiple candidates (such as `r`, `re`, `rev`, or `revi`) are rejected immediately with the list of conflicting candidates.
- All `--` long option flags (`--loop`, `--max-rounds`, `--include-deferred`, `--next-review-at`) and dynamic arguments (`draft_id`, `prop_id`, etc.) require exact matching.
- Attachment validation applies to the resolved canonical subcommand, so ambiguous or restricted shorthands carrying attachments are always rejected.

### Attachment validation

`/ve` declares `input.attachments = true`, and `parseVeCommand` admits attachments only for `/ve task`, `/ve resume`, and `/ve revise`. Bare `/ve`, `audit`, `check`, `freeze`, `review`, `decide`, and `status` reject attachments immediately before mutating state.

### Optional `ve_check_draft` tool

When `ctx.inject(['tools'])` is satisfied, the plugin registers the read-only, concurrency-safe `ve_check_draft` tool with input `{ draft_id: string, cwd?: string }`. It shares `checkDraftGates` with `/ve check` and `/ve freeze`, returning `{ ok, draft_id, status?, revision?, current_version_file?, current_version_sha256?, failures }` and rendering a concise pass or failure summary.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Cordis plugin entry registering `/ve` on `ctx.commands` and optional `ve_check_draft` on `ctx.tools` |
| [`src/cli.ts`](src/cli.ts) | Deterministic subcommand parser, `draft_id` validation, and attachment check |
| [`src/handler.ts`](src/handler.ts) | Command dispatcher, Foreman wake-up prompt builder, and status/check formatters |
| [`src/drafts.ts`](src/drafts.ts) | Immutable draft lifecycle, audit prompt generation, and freeze checks |
| [`src/broker.ts`](src/broker.ts) | Repository registration, status snapshots, proposal aggregation, and decision journal reconciliation |
| [`src/seeds.ts`](src/seeds.ts) | Global VE seed installation under `getVehHome()` |
| [`src/state-machine.ts`](src/state-machine.ts) | Run manifest state evaluation and deterministic terminal outcomes |
| [`src/schemas.ts`](src/schemas.ts) | Schema validation for draft state and run manifests |
| [`src/path-safety.ts`](src/path-safety.ts) | Path containment, symlink rejection, and SHA-256 helpers |
| [`src/types.ts`](src/types.ts) | Shared TypeScript interfaces for commands, drafts, and run manifests |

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

When a user runs `/ve task`, `/ve resume`, or `/ve revise`, the handler calls `invocation.agent.followup` with one user message containing any admitted attachments followed by the text built by `buildForemanFollowupPrompt`. That text states the repository root, global and repository VE weight paths, the 7 Foreman redlines, the active draft directory and version file when a draft exists, and the pending proposal count. Read-only and administrative subcommands (`/ve`, `status`, `audit`, `check`, `freeze`, `review`, `decide`) return direct command output to the UI without submitting a model message.

#### Token effect

Each `/ve task`, `/ve resume`, or `/ve revise` invocation adds one user message to session history containing the wake-up prompt text plus any attached image or file blocks. All other `/ve` subcommands and rejected invocations add zero model tokens.

#### KV Cache effect

Appending a wake-up followup extends the session message history at the end of the conversation, preserving prior cached prefixes while invalidating nothing earlier in the transcript.

### Read-only `ve_check_draft` tool

#### What the model sees

When the `tools` service is mounted, the model receives the `ve_check_draft` tool definition (`draft_id` required, `cwd` optional). Each call returns the formatted single-line pass message or bulleted failure list produced by `formatDraftGateCheckResult`.

#### Token effect

Mounting the tool adds one compact tool definition to the request schema list, and each invocation adds a small JSON argument payload plus a concise pass or failure text result.

#### KV Cache effect

The `ve_check_draft` tool definition is registered once at plugin mount and remains static across turns, so it preserves the prompt and tool-definition KV cache prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Interactive command plane required** — `/ve` is registered on `ctx.commands` and requires a UI command adapter; headless or automation runtimes without a command adapter cannot invoke slash subcommands directly.
- **No runtime configuration knobs** — `Config` is an empty schema (`Schema.object({})`); global VE storage location is controlled exclusively via `VEH_HOME` (default `~/.veh`).
- **Draft freeze checks require local filesystem access** — `checkDraftGates` and `ve_check_draft` inspect the local repository working tree and `.memory/foreman/drafts/` directly, without remote or virtual filesystem abstraction.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
