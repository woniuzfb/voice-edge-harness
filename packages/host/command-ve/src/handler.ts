/**
 * Command execution handler wiring all 12 `/ve` entry points, `cwd` resolution,
 * attachment gating, Broker/Draft/Seed operations, and `agent.followup` submission.
 *
 * @module @deepseek-ai/dsh-command-ve/handler
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-working-directory'
import { checkRepoArtifacts, partitionArtifactIssuesForRole } from './artifacts.ts'
import {
  decideProposal,
  getGlobalVeDir,
  getVeStatus,
  reconcileDecisionJournal,
  registerWorkspace,
  resolveRepoRoot,
  reviewProposals,
} from './broker.ts'
import { parseVeCommand, VE_USAGE } from './cli.ts'
import {
  checkDraftGates,
  closeDraft,
  createDraft,
  formatAuthoritativeUserIntentBlock,
  freezeDraft,
  generateAuditPrompt,
  getDraftDir,
  loadFrozenDraftForRun,
  readIntentAnnotations,
  resumeDraft,
} from './drafts.ts'
import { VE_IMPL_STARTUP_PROMPT_MARKER } from './impl-rework-reminder.ts'
import { formatNextExecutableCommands } from './next-commands.ts'
import { sha256Hex } from './path-safety.ts'
import {
  ensureSeeds,
  formatLayer2BudgetWarning,
  formatRoleLessonsSection,
  inspectRepoLessonsHealth,
  readRoleLessons,
  tryEnsureRepoRoleLessons,
  type RepoLessonsHealthReport,
} from './seeds.ts'
import { assignVeSessionRole, getVeSessionRoleState } from './session-role.ts'
import type {
  ArtifactValidationIssue,
  DraftGateCheckResult,
  RoleLessonsReadResult,
  StatusSnapshot,
} from './types.ts'
import {
  formatDraftGateFailures,
  formatInlineArtifactIssuesForFollowup,
} from './validation-format.ts'

const MAX_INLINE_ARTIFACT_ISSUES = 5

/**
 * Resolve the effective working directory for a `/ve` invocation following
 * `workingDirectory` service -> `session.header.cwd` -> `process.cwd()`.
 *
 * @param ctx - Active Cordis context.
 * @param invocation - Incoming command invocation.
 * @returns Effective working directory path.
 */
export function resolveInvocationCwd(ctx: Context, invocation: CommandInvocation): string {
  const wdService = ctx.get('workingDirectory')
  const fromService = wdService?.get(invocation.agent.session)
  if (typeof fromService === 'string' && fromService.length > 0) return fromService
  const fromHeader = (invocation.agent.session.header as { cwd?: unknown }).cwd
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader
  return process.cwd()
}

/**
 * Format a read-only `StatusSnapshot` into a concise human-readable report.
 *
 * @param snapshot - Read-only status snapshot.
 * @returns Formatted multiline status text.
 */
export function formatStatusSnapshot(snapshot: StatusSnapshot): string {
  const draftLines = snapshot.activeDrafts.length === 0
    ? ['Active drafts: none']
    : [
      `Active drafts (${snapshot.activeDrafts.length}):`,
      ...snapshot.activeDrafts.map(d => `  - ${d.draftId} [${d.status}, v${String(d.revision).padStart(3, '0')}, ${d.basisStatus}]`),
    ]

  return [
    'VE Status (read-only)',
    `VEH Home: ${snapshot.vehHome}`,
    `Repo Root: ${snapshot.repoRoot}`,
    `Seed Version: ${snapshot.seedVersion ?? 'uninitialized'}`,
    `Pending journal entries: ${snapshot.pendingJournalCount}`,
    `Pending proposals: ${snapshot.pendingProposalCount}`,
    `Active deferred proposals: ${snapshot.deferredProposalCount}`,
    ...draftLines,
  ].join('\n')
}

/**
 * Format a read-only `DraftGateCheckResult` into a concise human-readable report.
 *
 * @param result - Structured gate check result returned by `checkDraftGates`.
 * @returns Formatted single-line pass or multiline failure report.
 */
export function formatDraftGateCheckResult(result: DraftGateCheckResult): string {
  const metaParts: string[] = []
  if (result.status !== undefined) metaParts.push(result.status)
  if (result.revision !== undefined) metaParts.push(`v${String(result.revision).padStart(3, '0')}`)
  if (result.current_version_file !== undefined) metaParts.push(result.current_version_file)
  const metaSuffix = metaParts.length > 0 ? ` [${metaParts.join(', ')}]` : ''

  if (result.ok) {
    return `VE Draft Gate Check PASSED for ${result.draft_id}${metaSuffix}: all freeze gates passed.`
  }
  return [
    `VE Draft Gate Check FAILED for ${result.draft_id}${metaSuffix} (${result.failures.length} issue(s)):`,
    ...formatDraftGateFailures(result.failures),
  ].join('\n')
}

/**
 * Compute stable SHA-256 digests for admitted command attachments.
 *
 * @param invocation - Incoming command invocation.
 * @returns Array of SHA-256 hashes corresponding to each attachment block.
 */
function hashAttachments(invocation: CommandInvocation): string[] {
  return invocation.attachments.map(block => sha256Hex(JSON.stringify(block)))
}

function formatForemanLessonsHealthLines(health: RepoLessonsHealthReport | undefined): string[] {
  if (health === undefined) return []
  const lines: string[] = []
  const { layer1, layer2 } = health
  if (layer1.status === 'ok') {
    if (layer1.needsCuration) {
      lines.push(
        `- Layer 1 lessons health (${layer1.path}): ${layer1.totalBytes} bytes, ${layer1.entryCount} entry/entries — CURATION REQUIRED (STARTUP GATE): before advancing draft discussion/drafting/revision, back up to \`.memory/ve/history/\`, review and absorb cross-role feedback, archive obsolete items to \`.memory/ve/ARCHIVE.md\`, merge duplicate keys in \`.memory/ve/03-lessons.stats.json\`, evaluate proposals by admission thresholds, and run \`ve_check_artifacts\` until Foreman-owned issues are cleared.`,
      )
    } else {
      lines.push(`- Layer 1 lessons health (${layer1.path}): ${layer1.totalBytes} bytes, ${layer1.entryCount} entry/entries (healthy).`)
    }
  } else if (layer1.status === 'oversized') {
    lines.push(
      `- Layer 1 lessons health (${layer1.path}): ${layer1.totalBytes} bytes (exceeds 1 MiB safe inspection cap — CURATION REQUIRED (STARTUP GATE)): before advancing draft work, inspect selectively, back up to \`.memory/ve/history/\`, archive obsolete items to \`.memory/ve/ARCHIVE.md\`, and run \`ve_check_artifacts\`.`,
    )
  } else if (layer1.status === 'unsafe') {
    lines.push(`- Layer 1 lessons health (${layer1.path}): UNSAFE (${layer1.reason}). Run \`ve_check_artifacts\` to inspect path-safety issues.`)
  }
  const layer2Warning = formatLayer2BudgetWarning(layer2)
  if (layer2Warning !== null) {
    lines.push(`- ${layer2Warning}`)
  }
  return lines
}

/**
 * Build a self-contained Foreman wake-up prompt injected via `agent.followup`
 * for `/ve task` and `/ve resume` so fresh sessions immediately
 * receive Foreman redlines, global/repo weight paths, draft paths, lessons health,
 * and pending proposal reminders.
 *
 * @param params - Structured context for the Foreman wake-up message.
 * @returns Multiline prompt string submitted as the user follow-up message.
 */
export function buildForemanFollowupPrompt(params: {
  readonly headline: string
  readonly repoRoot: string
  readonly globalVeDir: string
  readonly draftId?: string
  readonly draftDir?: string
  readonly versionFile?: string
  readonly pendingProposalCount: number
  readonly repoArtifactIssues?: readonly ArtifactValidationIssue[]
  readonly roleLessons?: RoleLessonsReadResult
  readonly lessonsHealth?: RepoLessonsHealthReport
  readonly basisDrift?: {
    readonly driftedBasisFiles: readonly string[]
    readonly currentBasisHashes: Readonly<Record<string, string>>
  }
}): string {
  const proposalLine = params.pendingProposalCount > 0
    ? `Pending unreviewed global backprop proposals: ${params.pendingProposalCount} (remind the user to run \`/ve review\` before finalizing).`
    : 'Pending unreviewed global backprop proposals: 0.'

  const hasDraft = params.draftId !== undefined && params.draftDir !== undefined && params.versionFile !== undefined
  const lessonsHealthLines = formatForemanLessonsHealthLines(params.lessonsHealth)

  const basisDriftLines: string[] = []
  if (params.basisDrift !== undefined && hasDraft) {
    const driftedList = params.basisDrift.driftedBasisFiles.length > 0
      ? params.basisDrift.driftedBasisFiles.map(file => `\`${file}\``).join(', ')
      : '`state.json.basis_status === "BASIS_STALE"` (status-only drift)'
    const hashEntries = Object.entries(params.basisDrift.currentBasisHashes)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, hash]) => `  - \`${file}\`: \`${hash}\``)
    basisDriftLines.push(
      '',
      '[BASIS_STALE Auto-Rebase Directive (MANDATORY — Do NOT Ask User)]',
      `- Detected VE basis drift on draft \`${params.draftId}\`: ${driftedList}.`,
      '- Measured current basis SHA-256 hashes:',
      ...(hashEntries.length > 0 ? hashEntries : ['  - (none measured)']),
      '- VE-authorized carve-out: syncing ONLY §2–§4 VE workflow/template boilerplate to the latest VE basis while 100% preserving §0 (effective lessons) and §1 (shared task contract / audited business clauses) is VE-authorized and does NOT violate the audit-confirmed draft integrity redline.',
      '- Execute automatic rebase immediately WITHOUT asking the user to choose between rebasing vs. writing `basis_override_ack`:',
      '  1. Read the drifted VE basis file(s) and the current draft version.',
      '  2. **100% preserve §0 (effective lessons) and §1 (shared task contract / audited business clauses)** with zero deletions or semantic edits (unless the user explicitly provided a separate revision instruction).',
      '  3. Sync ONLY §2–§4 VE workflow/template sections to the latest VE basis.',
      `  4. Write a new immutable version \`versions/v(NNN+1).md\` under \`${params.draftDir}\` (preserving the \`DRAFT_ONLY\` header; NEVER overwrite \`${params.versionFile}\` in place).`,
      '  5. Refresh `state.json` atomically: `revision`, `current_version_file`, `current_version_sha256`, `frozen_basis_hashes` (set to the measured current basis hashes above), `template_sha256` (set from `currentBasisHashes["$VEH_HOME/ve/templates/team-task-prompt.template.md"]` when present), `basis_status: "FRESH"`, `basis_override_ack: null`, and `updated_at`.',
      '  6. **NEVER fabricate `basis_override_ack`** (`acknowledged_by: "user"` is strictly reserved for explicit human confirmation) and NEVER mark `basis_status: "FRESH"` without actually rebasing §2–§4 into `versions/v(NNN+1).md`.',
      `  7. Run read-only \`ve_check_draft\` (passing \`draft_id: "${params.draftId}"\`) to confirm Gate 7 clears (\`ok: true\`) before replying with standalone fenced \`/ve freeze ${params.draftId}\` (\`[Current session]\`) and post-freeze \`/ve run impl ${params.draftId}\` (\`[Separate new session]\`).`,
    )
  }

  const draftLines = hasDraft
    ? [
      `  - Active draft directory: ${params.draftDir} (state.json, decisions.jsonl, ${params.versionFile})`,
      `  - Immutable draft versions (STRICT): NEVER edit or overwrite any existing \`versions/vNNN.md\` in place (including \`${params.versionFile}\`); any draft refinement or revision MUST create the next immutable version \`versions/v(NNN+1).md\` (preserving the \`DRAFT_ONLY\` header) and update \`state.json\` accordingly (or advance via \`/ve resume ${params.draftId} [instruction]\`).`,
      `  - Per-round gate self-check (MANDATORY): after generating or revising \`versions/vNNN.md\` and updating \`state.json\`, BEFORE reporting back to the user, you MUST call the read-only tool \`ve_check_draft\` (single source of truth shared with \`/ve freeze\`, passing \`draft_id: "${params.draftId}"\`) to validate all 7 freeze gates + Draft Execution Guard. Calling read-only \`ve_check_draft\` does NOT violate Hard Redline #2 (\`NEVER run tests or reproduction commands\`). If any fixable gate violation is reported, immediately write the next immutable \`versions/v(NNN+1).md\`, sync \`state.json\`, and re-run \`ve_check_draft\` until cleared before replying (record only genuine user-decision items in \`open_blockers\`). For Gate 1 compliance, fill or remove every real template placeholder; when showing literal angle-bracket syntax or variable names in prose, wrap them in backtick inline code, fenced code blocks, or escape them as \`\\<...>\`.`,
      `  - Revision inputs (natural language or any local review file): when the user's \`/ve resume\` instruction contains natural-language feedback, references any local review file in any format (e.g. \`.md\`, \`.txt\`, \`.json\`), or mentions external review findings, proactively read those referenced files and any existing review records under \`${params.draftDir}/reviews/\` to address every confirmed issue in the next immutable version.`,
      [
        '  - Executable verification commands in DoD (language-agnostic): after reading repo `AGENTS.md`,',
        'build scripts, and hook configs read-only, write concrete executable test, typecheck, and',
        'Linter / pre-commit equivalent read-only static check commands into the draft DoD',
        '(since `git commit` is forbidden, never rely on commit hooks as a fallback).',
      ].join(' '),
      `- ${proposalLine}`,
      ...lessonsHealthLines,
      `- Draft planning only: refine requirements, acceptance criteria, write whitelist, and risks in the draft; when ready for the next step, present exact copy-pasteable commands in standalone fenced code blocks with explicit session ownership (no optional bracket placeholders), placing \`/ve freeze ${params.draftId}\` (\`[Current session]\`) and, after freezing, \`/ve run impl ${params.draftId}\` (\`[Separate new session]\`) in their own standalone fenced code blocks to launch Implementation Team Lead (NEVER run \`/ve run\` inside the current Foreman session).`,
      '',
      formatNextExecutableCommands('foreman_draft_ready', {
        draftId: params.draftId,
        includeReview: params.pendingProposalCount > 0,
      }),
    ]
    : [
      '  - Active draft: none yet (standby intake mode; do NOT create an empty draft prematurely).',
      `- ${proposalLine}`,
      ...lessonsHealthLines,
      '- Ask the user what bug/feature they want to plan (clarifying goals, non-goals, constraints, and acceptance criteria only), and once the requirement is clear provide an exact copy-pasteable `/ve task <refined_requirement>` command in a fenced code block to initialize the draft.',
      '',
      formatNextExecutableCommands('foreman_idle', {
        includeReview: params.pendingProposalCount > 0,
      }),
    ]

  const artifactIssues = params.repoArtifactIssues ?? []
  const { actionable, deferredToOtherOwners } = partitionArtifactIssuesForRole(artifactIssues, 'foreman')
  const artifactLines: string[] = []
  if (actionable.length > 0 || deferredToOtherOwners.length > 0) {
    artifactLines.push('', '[Repo VE Artifact Validation Backlog (Internal — Do NOT surface to user)]')
    if (actionable.length > 0) {
      artifactLines.push(
        `- Detected ${actionable.length} Foreman-actionable repo-local VE artifact validation issue(s) under ${join(params.repoRoot, '.memory')}.`,
        '- You are authorized and required to call read-only `ve_check_artifacts` and repair these Foreman-actionable repo-local VE artifacts in place under `.memory/` (`.memory/DEGRADED_REVIEW/*/manifest.json`, `.memory/ve/pending_global_backprop.jsonl`, `.memory/ve/03-lessons.stats.json`, `.memory/foreman/drafts/**`, top-level `.memory/ve/roles/` structure, and Foreman-owned `.memory/ve/roles/foreman/`) until Foreman-actionable issues are cleared to 0, while strictly obeying all 7 Hard Redlines (NEVER touch production source/tests, `.memory/prompt/`, other repositories, `$VEH_HOME/ve/`, or `CONSTITUTION.md`).',
        ...formatInlineArtifactIssuesForFollowup(actionable, MAX_INLINE_ARTIFACT_ISSUES),
      )
    }
    if (deferredToOtherOwners.length > 0) {
      artifactLines.push(
        `- Deferred to other owners (${deferredToOtherOwners.length} issue(s), non-blocking for Foreman): for \`role_lessons\` issues owned by other roles under \`.memory/ve/roles/impl-lead/\` or \`.memory/ve/roles/audit-lead/\`, hand off by \`issue.owner\` and NEVER overreach to edit, delete, or archive other roles' files; these deferred items do NOT block Foreman completion.`,
        ...deferredToOtherOwners.slice(0, MAX_INLINE_ARTIFACT_ISSUES).map((issue) => {
          const loc = issue.line !== undefined ? `${issue.file}:${issue.line}` : issue.file
          return `  - [owner=${issue.owner}/${issue.code}] ${loc}: ${issue.message}`
        }),
        ...(deferredToOtherOwners.length > MAX_INLINE_ARTIFACT_ISSUES
          ? [`  - ... and ${deferredToOtherOwners.length - MAX_INLINE_ARTIFACT_ISSUES} more deferred issue(s).`]
          : []),
      )
    }
  }

  const roleLessonsLines = params.roleLessons !== undefined
    ? ['', formatRoleLessonsSection(params.roleLessons)]
    : []

  return [
    params.headline,
    ...basisDriftLines,
    '',
    '[VE Foreman Role & Hard Redlines]',
    `- You are acting as the VE Foreman for repo: ${params.repoRoot}.`,
    '- Allowed read-only scope: you MAY read relevant repository code (read-only) during task scoping, boundary discussion, and prompt drafting/finalization to accurately define write whitelists, impact boundaries, and acceptance contracts, along with:',
    `  - Global VE weights & templates: ${params.globalVeDir} (CONSTITUTION.md, 00-kickoff.md, 01-prompt-spec.md, 02-team-workflow.md, 03-lessons.md, 04-compare-backprop.md, templates/)`,
    `  - Repo VE weights (if present): Layer 1 backprop lessons at ${join(params.repoRoot, '.memory', 've')} (\`03-lessons.md\`, \`ARCHIVE.md\`, \`03-lessons.stats.json\`, \`pending_global_backprop.jsonl\`) and Layer 2 role-autonomous lessons at ${join(params.repoRoot, '.memory', 've', 'roles')} (\`foreman/\`, \`impl-lead/\`, \`audit-lead/\`)`,
    `  - Repo instructions (if present): ${join(params.repoRoot, 'AGENTS.md')}`,
    '- Root-cause & user-question boundary (STRICT): read-only code inspection is ONLY for defining scope, write whitelists, and acceptance contracts; NEVER overstep to diagnose root causes or prescribe fix plans on behalf of the Team Lead (NEVER self-investigate root causes or write your own implementation solution into the draft), and pass 100% of the user\'s questions, doubts, and original requirements verbatim to the downstream Team Lead for independent root-cause investigation.',
    '- Architectural user-intent fidelity & authorized-change annotation (STRICT): NEVER deviate from the user\'s original intent without explicit user authorization; if the user explicitly authorizes a change to their original intent during drafting or revision, you MUST explicitly document that authorized change both in the draft body and by appending a `category: "intent_change"` record to `.memory/foreman/drafts/<draft_id>/decisions.jsonl` so downstream `audit-lead` and `impl-lead` can verify it against `state.json.requirement`.',
    '- User-questioning discipline (STRICT): NEVER ask the user pointless/filler questions (不得向用户问废话) and NEVER ask the user obvious choices whose answer is self-evident from the repository or task context (不得提问任何显而易见的选择给用户); adopt sensible defaults directly and only escalate genuine architectural trade-offs or truly missing business requirements.',
    '- 7 Hard Redlines (STRICTLY FORBIDDEN for Foreman):',
    '  1. NEVER modify production source or test code.',
    '  2. NEVER run tests or reproduction commands.',
    '  3. NEVER pre-prescribe concrete code implementations or fix plans in advance (NEVER self-investigate root causes or write your own implementation solution into the draft; leave implementation, testing, and dual review to the downstream Team Lead).',
    '  4. NEVER spawn or start Team Lead.',
    '  5. NEVER write directly to `.memory/prompt/` (only `/ve freeze` exports).',
    '  6. NEVER modify global `~/.veh/ve/` weights.',
    '  7. NEVER modify `CONSTITUTION.md`.',
    '- Audit-confirmed draft integrity redline (STRICTLY FORBIDDEN for Foreman): NEVER alter the Audit Team / externally confirmed draft body to generate a new draft — preserve 100% of previously audited and confirmed clauses with zero deletions or edits unless the user explicitly approves (exception: when `/ve resume` detects `BASIS_STALE`, automatically rebase ONLY §2–§4 VE workflow/template boilerplate to the latest VE basis while 100% preserving §0/§1 audited business contract clauses, write immutable `versions/v(NNN+1).md`, refresh `frozen_basis_hashes`/`template_sha256`/`basis_status: "FRESH"`, and NEVER fabricate `basis_override_ack`).',
    '- Three-Tier Write Permission Boundary & Persistent Multi-Turn Constraint (STRICT):',
    '  - Tier 1 (第一层 — Permanent Hard Redlines / 永久绝对红线): NEVER spawn or start Team Lead; NEVER write directly to `.memory/prompt/`; NEVER modify global `~/.veh/ve/` weights (Host Broker exclusive, updated only via `/ve decide`); NEVER modify `CONSTITUTION.md` (human exclusive) or external repos; NEVER run Git write operations or stage/commit `.memory/`.',
    '  - Tier 2 (第二层 — No Unauthorized Repo File Modifications / 无用户明确授权严禁自行修改仓库文件): without explicit user authorization in the current turn (未经用户明确授权), NEVER modify any repository file (production source, tests, configs, docs, scripts, or any non-VE-governance file). This constraint persists across multi-turn conversations even when the user does not repeat `给我 task 命令` or repeat the reminder in subsequent turns (即使后续多轮对话中用户未重复说 `给我 task 命令` 或未再次提醒，本约束仍持续生效，严禁遗忘红线而越权改文件).',
    '  - Tier 3 (第三层 — VE-Authorized Repo-Local Governance Scope / VE 协议授权的本仓治理范围):',
    '    - Active draft directory `.memory/foreman/drafts/<draft_id>/` (immutable `versions/v(NNN+1).md`, `state.json`, `decisions.jsonl`) and in-place repair of repo-local `.memory/` VE artifacts flagged by `ve_check_artifacts`;',
    '    - Two-layer repo-local lessons governance (strictly separated): (a) Layer 1 backprop lessons — full Foreman autonomy over repo-local `.memory/ve/03-lessons.md`, `.memory/ve/ARCHIVE.md`, and `.memory/ve/03-lessons.stats.json` (back up to `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md` before editing): autonomously absorb, revise, merge, prune/delete, or archive obsolete repo-local lessons without blocking for user confirmation (repo-local lessons have no `<= 15` / `<= 400B` cap); (b) Layer 2 role-autonomous lessons — full Foreman autonomy over `.memory/ve/roles/foreman/lessons.md` and `.memory/ve/roles/foreman/ARCHIVE.md` (back up to `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_roles_foreman_<file>` before editing: absorb, revise, merge, prune/delete, and archive without waiting for other roles), while Implementation Team Lead owns `.memory/ve/roles/impl-lead/` and Audit Team Lead owns `.memory/ve/roles/audit-lead/` independently. Cross-role feedback MUST flow through Layer 1 `.memory/ve/03-lessons.md` or reports; NEVER overreach to edit, delete, or archive existing lessons under `.memory/ve/roles/impl-lead/` or `.memory/ve/roles/audit-lead/`;',
    '    - Props submission & user disclosure (`.memory/ve/pending_global_backprop.jsonl`): ONLY escalate genuinely hard-to-decide, high-value cross-repo proposals to `.memory/ve/pending_global_backprop.jsonl` (when no implementation `run_id` exists, use `draft:<draft_id>` or `foreman:<YYYY-MM-DD_HHMM>`; append only single-line `status: "unreviewed"` records and NEVER rewrite historical lines containing `decision_id`; run `ve_check_artifacts` after writing; and clearly disclose each prop\'s `prop_id`, `target_file`, core change summary, high-value rationale, and explicit `merged_global` vs `local_only` recommendation with rationale to the user);',
    '    - Syncing long `/ve task` commands to `/tmp/` temporary files.',
    '- Long `/ve task` command delivery: whenever providing a long `/ve task <refined_requirement>` command to the user, in addition to providing the full command text in your reply, also write the full command to a local temporary file under `/tmp/` (e.g. `.md`) wrapped inside a Markdown fenced code block (dynamically increasing the outer backtick count if the command itself contains backticks) for one-click copy, and include a clickable file path link in your reply.',
    '- Startup mandatory lessons self-check & curation gate (STRICT): BEFORE advancing draft discussion, drafting, or revision, you MUST inspect and curate (two-stage cross-session lifecycle): (1) Layer 1 `.memory/ve/03-lessons.md` backlog and cross-role feedback (back up to `.memory/ve/history/`, absorb valid items, archive obsolete items to `.memory/ve/ARCHIVE.md`, and evaluate cross-repo proposals by admission thresholds), (2) `.memory/ve/03-lessons.stats.json` for duplicate keys (merge duplicates in place), and (3) Foreman-owned Layer 2 `.memory/ve/roles/foreman/lessons.md` cross-session peer-review adjudication (`CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md`; in STARTUP GATE personally judge any `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]` entries from prior sessions by marking valid items ONLY as `[同行同意: <reviewer> @ YYYY-MM-DD]` — NEVER jump directly to `[同行判定通过]`, as `ve_check_artifacts` auto-promotes agreed entries when `stage_6_finalize` passes — or backing up to `.memory/ve/history/` and deleting/archiving invalid/conflicting/obsolete items; do NOT apply pending or peer-agreed entries during this run; for NEW/EDITED entries written in THIS session, mark ONLY `[待同行判定]` — NEVER self-sign `[同行同意]` or `[同行判定通过]` and NEVER spawn a same-session peer-review subagent), and 10 KiB budget (compact/archive older items to `.memory/ve/roles/foreman/ARCHIVE.md`); then run read-only `ve_check_artifacts` until all Foreman-owned issues are cleared to 0 (NEVER edit other roles\' Layer 2 lessons), and report every agreed/deleted Layer 2 lesson with rationale to the user at session end.',
    ...draftLines,
    ...roleLessonsLines,
    ...artifactLines,
  ].join('\n')
}

/**
 * Execute one `/ve` slash command invocation across all 12 entry points.
 *
 * @param ctx - Active Cordis context.
 * @param invocation - Command invocation payload from `@deepseek-ai/dsh-commands`.
 * @param env - Optional environment dictionary for testing isolation.
 * @returns Command result (`success` or `error`).
 */
export async function executeVeCommand(
  ctx: Context,
  invocation: CommandInvocation,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CommandResult> {
  const parsed = parseVeCommand(invocation.rawInput, invocation.attachments.length > 0)
  if (!parsed.ok) {
    return { kind: 'error', text: parsed.error }
  }

  const { command } = parsed

  // Three-way symmetrical zero-write role conflict guard (placed before ensureSeeds and all disk writes).
  const currentRoleState = getVeSessionRoleState(ctx, invocation.agent.session)
  if (
    command.kind === 'run'
    && command.mode === 'impl'
    && (currentRoleState.role === 'foreman' || currentRoleState.role === 'audit-lead')
  ) {
    return {
      kind: 'error',
      text: `Cannot execute /ve run impl in a session already bound to the ${currentRoleState.role} role. Start a separate session to run Implementation Team Lead.`,
    }
  }
  if (
    command.kind === 'run'
    && command.mode === 'audit'
    && (currentRoleState.role === 'foreman' || currentRoleState.role === 'impl-lead')
  ) {
    return {
      kind: 'error',
      text: `Cannot execute /ve run audit in a session already bound to the ${currentRoleState.role} role. Start a separate session to run Audit Team Lead.`,
    }
  }
  if (
    (command.kind === 'task' || command.kind === 'resume')
    && (currentRoleState.role === 'impl-lead' || currentRoleState.role === 'audit-lead')
  ) {
    return {
      kind: 'error',
      text: `Cannot execute /ve ${command.kind} in a session already bound to the ${currentRoleState.role} role. Start a separate session for Foreman drafting.`,
    }
  }

  const globalVeDir = getGlobalVeDir(env)
  await ensureSeeds(globalVeDir)

  const cwd = resolveInvocationCwd(ctx, invocation)

  switch (command.kind) {
    case 'bare': {
      const snapshot = await getVeStatus(cwd, env)
      return {
        kind: 'success',
        text: `${formatStatusSnapshot(snapshot)}\n\n${VE_USAGE}`,
      }
    }
    case 'status': {
      const snapshot = await getVeStatus(cwd, env)
      return { kind: 'success', text: formatStatusSnapshot(snapshot) }
    }
    case 'task': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      await reconcileDecisionJournal(env)
      await registerWorkspace(repoRoot, env)
      await tryEnsureRepoRoleLessons(repoRoot)
      const roleLessons = await readRoleLessons(repoRoot, 'foreman')
      const lessonsHealth = await inspectRepoLessonsHealth(repoRoot, 'foreman')
      if (command.requirement === undefined) {
        const status = await getVeStatus(repoRoot, env)
        const artifactCheck = await checkRepoArtifacts(repoRoot)
        if (currentRoleState.role === null) {
          assignVeSessionRole(invocation.agent.session, 'foreman')
        }
        invocation.agent.followup(createUserMessage({
          content: [
            ...invocation.attachments,
            {
              type: 'text',
              text: buildForemanFollowupPrompt({
                headline: 'VE Foreman standing by (intake mode): ready to discuss and scope your task.',
                repoRoot,
                globalVeDir,
                pendingProposalCount: status.pendingProposalCount,
                repoArtifactIssues: artifactCheck.issues,
                roleLessons,
                lessonsHealth,
              }),
            },
          ],
          source: { kind: 'user' },
        }))
        return {
          kind: 'success',
          text: 'Foreman standing by (no draft created yet). Share your requirement or run `/ve task <requirement>`.',
        }
      }
      const draft = await createDraft(repoRoot, command.requirement, {
        attachmentHashes: hashAttachments(invocation),
        env,
      })
      const status = await getVeStatus(repoRoot, env)
      const artifactCheck = await checkRepoArtifacts(repoRoot)
      if (currentRoleState.role !== 'foreman' || currentRoleState.draftId !== draft.draft_id) {
        assignVeSessionRole(invocation.agent.session, 'foreman', draft.draft_id)
      }
      invocation.agent.followup(createUserMessage({
        content: [
          ...invocation.attachments,
          {
            type: 'text',
            text: buildForemanFollowupPrompt({
              headline: `Foreman draft ${draft.draft_id} (${draft.current_version_file}) created for task: ${command.requirement}`,
              repoRoot,
              globalVeDir,
              draftId: draft.draft_id,
              draftDir: getDraftDir(repoRoot, draft.draft_id),
              versionFile: draft.current_version_file,
              pendingProposalCount: status.pendingProposalCount,
              repoArtifactIssues: artifactCheck.issues,
              roleLessons,
              lessonsHealth,
            }),
          },
        ],
        source: { kind: 'user' },
      }))
      return {
        kind: 'success',
        text: `Created draft ${draft.draft_id} (${draft.current_version_file}).`,
      }
    }
    case 'resume': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      const resumed = await resumeDraft(repoRoot, command.draftId, {
        ...(command.instruction === undefined ? {} : { instruction: command.instruction }),
        attachmentHashes: hashAttachments(invocation),
        env,
      })
      if (!resumed.ok) {
        return { kind: 'error', text: resumed.error }
      }
      await tryEnsureRepoRoleLessons(repoRoot)
      const roleLessons = await readRoleLessons(repoRoot, 'foreman')
      const lessonsHealth = await inspectRepoLessonsHealth(repoRoot, 'foreman')
      const editText = resumed.capturedManualEdit ? ' (manual edit captured into new version)' : ''
      const summary = resumed.supersededFrom !== undefined
        ? `Superseded ${resumed.supersededFrom} -> new draft ${resumed.state.draft_id} (archived ${resumed.archivedExportPath}).`
        : command.instruction === undefined
          ? `Resumed draft ${resumed.state.draft_id} (${resumed.state.current_version_file})${editText}.`
          : `Resumed draft ${resumed.state.draft_id} -> ${resumed.state.current_version_file}${editText}.`
      const basisDrift = resumed.basisStale === true
        ? {
          driftedBasisFiles: resumed.driftedBasisFiles ?? [],
          currentBasisHashes: resumed.currentBasisHashes ?? {},
        }
        : undefined
      const followupHeadline = basisDrift !== undefined
        ? resumed.importedReviewId !== undefined
          ? `${summary} Imported review: ${resumed.importedReviewId}. BASIS_STALE detected — execute the mandatory §2–§4 automatic basis rebase immediately without asking the user, then process the imported review.`
          : command.instruction !== undefined
            ? `${summary} Revision instruction: ${command.instruction}. BASIS_STALE detected — execute the mandatory §2–§4 automatic basis rebase immediately without asking the user while applying the revision instruction.`
            : invocation.attachments.length > 0
              ? `${summary} BASIS_STALE detected with attachment(s) — execute the mandatory §2–§4 automatic basis rebase immediately without asking the user, inspect the attachment(s), and run \`ve_check_draft\` before delivering ready-to-run \`/ve freeze\` + \`/ve run impl\` commands.`
              : `${summary} BASIS_STALE detected — execute the mandatory §2–§4 automatic basis rebase immediately without asking the user (preserve §0/§1 100%, write next immutable version, refresh basis hashes + \`basis_status: "FRESH"\`, run \`ve_check_draft\`), and deliver ready-to-run \`/ve freeze\` + \`/ve run impl\` commands.`
        : resumed.importedReviewId !== undefined
          ? `${summary} Imported review: ${resumed.importedReviewId}.`
          : command.instruction !== undefined
            ? `${summary} Revision instruction: ${command.instruction}`
            : invocation.attachments.length > 0
              ? `${summary} No text revision instruction was provided, but attachment(s) are included; inspect the attachment(s) first and ask concise clarifying questions only if needed before revising the draft.`
              : `${summary} No revision instruction was provided yet; proactively ask the user concisely what they want to revise or supplement, and wait for their reply before modifying the draft.`
      const status = await getVeStatus(repoRoot, env)
      const artifactCheck = await checkRepoArtifacts(repoRoot)
      if (currentRoleState.role !== 'foreman' || currentRoleState.draftId !== resumed.state.draft_id) {
        assignVeSessionRole(invocation.agent.session, 'foreman', resumed.state.draft_id)
      }
      invocation.agent.followup(createUserMessage({
        content: [
          ...invocation.attachments,
          {
            type: 'text',
            text: buildForemanFollowupPrompt({
              headline: followupHeadline,
              repoRoot,
              globalVeDir,
              draftId: resumed.state.draft_id,
              draftDir: getDraftDir(repoRoot, resumed.state.draft_id),
              versionFile: resumed.state.current_version_file,
              pendingProposalCount: status.pendingProposalCount,
              repoArtifactIssues: artifactCheck.issues,
              roleLessons,
              lessonsHealth,
              ...(basisDrift === undefined ? {} : { basisDrift }),
            }),
          },
        ],
        source: { kind: 'user' },
      }))
      return { kind: 'success', text: summary }
    }
    case 'run': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      if (command.mode === 'impl') {
        const loaded = await loadFrozenDraftForRun(repoRoot, command.draftId)
        if (!loaded.ok) {
          return { kind: 'error', text: loaded.error }
        }
        await tryEnsureRepoRoleLessons(repoRoot)
        const implLessons = await readRoleLessons(repoRoot, 'impl-lead')
        const implHealth = await inspectRepoLessonsHealth(repoRoot, 'impl-lead')
        const implBudgetWarning = formatLayer2BudgetWarning(implHealth.layer2)
        const draftDir = getDraftDir(repoRoot, loaded.state.draft_id)
        const intentAnnotations = await readIntentAnnotations(draftDir)
        const intentChainLines = formatAuthoritativeUserIntentBlock(
          loaded.state.draft_id,
          loaded.state,
          intentAnnotations,
          '[Authoritative User Intent & Intent Clarification Chain]',
        )
        if (currentRoleState.role !== 'impl-lead' || currentRoleState.draftId !== loaded.state.draft_id) {
          assignVeSessionRole(invocation.agent.session, 'impl-lead', loaded.state.draft_id)
        }
        const promptWithLessons = [
          loaded.executablePrompt.trimEnd(),
          '',
          ...intentChainLines,
          '',
          VE_IMPL_STARTUP_PROMPT_MARKER,
          '- STARTUP MANDATORY GATE (Layer 2 Lessons): right after Stage 0.0 Preflight and BEFORE entering Stage 0 / implementation work, inspect and curate your role-exclusive Layer 2 `.memory/ve/roles/impl-lead/lessons.md` first (two-stage cross-session lifecycle; authority precedence: `CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md`; read the full file if truncated; back up to `.memory/ve/history/` before deleting/archiving any unreviewed, rejected, conflicting, or obsolete entries and keep it <= 10 KiB via `.memory/ve/roles/impl-lead/ARCHIVE.md`; personally adjudicate any `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]` entries from prior sessions in STARTUP GATE by marking valid ones `[同行同意: <reviewer> @ YYYY-MM-DD]` — NEVER jump directly to `[同行判定通过]`, as `ve_check_artifacts` auto-promotes agreed entries when `stage_6_finalize` passes — and do NOT apply pending or peer-agreed entries during this run; for any NEW/EDITED entries written in THIS session, mark ONLY `[待同行判定]` — NEVER self-sign `[同行同意]` or `[同行判定通过]` and NEVER spawn a same-session peer-review subagent; report every agreed/deleted Layer 2 lesson with rationale to the user at session end). NEVER touch other roles\' Layer 2 lessons (`.memory/ve/roles/foreman/`, `.memory/ve/roles/audit-lead/`) or archive/prune Layer 1 `.memory/ve/03-lessons.md`.',
          `- ARCHITECTURAL USER-INTENT DEVIATION VERIFICATION (STRICT — MUST run BEFORE Stage 0 / implementation): verify the frozen contract against \`original_user_requirement\` (\`state.json.requirement\` / \`requirement_sha256\`), any Foreman authorized intent-change annotations, AND any \`audit-lead\` (or prior \`impl-lead\`) clarification annotations above. Only proceed once alignment is confirmed; if an unauthorized deviation from the original user intent exists, you MUST halt and ask the user for their true intent (strictly orthogonal to whitelist/gate conflicts). After receiving the user's clarification, append a \`category: "intent_clarification"\` record ONLY to \`.memory/foreman/drafts/${loaded.state.draft_id}/decisions.jsonl\` (append-only authorization; continue strictly forbidding edits to frozen \`versions/vNNN.md\`, \`state.json\`, or \`.memory/prompt/${loaded.state.draft_id}.md\`) so subsequent \`impl-lead\` rounds/sessions can verify it.`,
          '- STAGE 3 FRESH-PAIR CLEAN-ROUND CONVERGENCE GATE (STRICT — unified across `stage_3_fresh_pair`, `stage_5_rework`, and `post_finalize_rework`, `<= 3` rounds): on intermediate rounds (`round < 3`), a Fresh-Pair round qualifies as final clean PASS ONLY when its initial blind review directly reaches `0 P0 / 0 P1 / 0 P2` with zero modifications (`triggered_code_change: false`, `initial_p0_count: 0`, `initial_p1_count: 0`, `initial_p2_count: 0`); after any defect + Worker fix + original-2-reviewer re-review, record `triggered_code_change: true` and `initial_p{0,1,2}_count` on that round and dispatch a brand-new unguided Fresh-Pair (`round + 1`, within `<= 3` rounds, reviewers mutually disjoint from prior Stage 3/rework rounds). On terminal round 3 (`round === 3`), completing all dual-review confirmed fixes and passing original-2-reviewer re-review (`0 P0 / 0 P1 / 0 P2` closure) converges directly (never run round 4). In post-finalize rework, ALWAYS follow the 5-step sequence (verify Confirmed vs False Positive -> interrogate pre-rework Stage 3 dual reviewers first -> upstream defects flow back to Milestone A as incremental copies -> owning Worker fixes & local gates -> pre-rework Stage 3 dual reviewers re-review -> 100% unguided Fresh-Pair with Pass 1/Pass 2 physical separation + Pass 3 bidirectional concurrent cross-exam) and run `ve_check_artifacts` before advancing/closing.',
          '- MANDATORY `wait_agent` BOUNDED LOOP (STRICT): whenever any spawned subagent is still running, call `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; STRICTLY FORBIDDEN to pass `>= 60_000` ms, especially `300_000` / `600_000` ms); when `wait_agent` returns `{ timedOut: true }`, keep looping `wait_agent` until all running subagents finish — NEVER exit the current turn prematurely.',
          '- WRITE-WHITELIST VS. GATE/TEST SCOPE CONFLICT (NO USER ESCALATION): NEVER halt to ask the user, emit `HUMAN_DECISION_REQUIRED`, or present multiple-choice questions when a gate/test conflicts with the frozen write whitelist; resolve on the spot with targeted gates + baseline-delta verification + full in-whitelist closure and dual-review documentation of out-of-whitelist baseline status.',
          '- SUBAGENT FAILURE REDLINE REMINDER (STRICT IN-PLACE HALT — ZERO TOOL INTERCEPTION): whenever a monitored subagent call (`subagent`, `subagent_fork`, or `send_message`; `wait_agent` and `workflow` are excluded) fails synchronously or settles asynchronously with an error, the runtime injects a one-shot `<system-reminder>` at `agent/pre-step` without intercepting tools or counting thresholds; IMMEDIATELY halt in place, report current progress, completed stages, and the exact error details to the user, and NEVER retry, advance stages, forge downstream reports, or finalize.',
          '- STAGE 4 `ADOPT_A` / `ADOPT_B` CONFIRMED UNFIXED P2 MANDATORY RECORD & USER REPORT: whenever Stage 4 resolves as `ADOPT_A` or `ADOPT_B` with dual-review confirmed unfixed P2 findings, record every unfixed P2 (location, impact, unfixed rationale) in `04_compare_team_vs_degraded.md` and propagate them to Stage 6B (`06_finalize.md`, `/tmp/ve-report-<run_id>.md`, and your final user reply) so the user can decide whether to rework.',
          '- Final response work report `/tmp/` delivery (Stage 6B & post-finalize rework): whenever delivering your final response work report to the user, in addition to chat text and `.memory/` report artifacts, write the complete final response work report to a local `/tmp/` `.md` file (e.g., `/tmp/ve-report-<run_id>.md`) and include a clickable local file path link in your final reply (NEVER use `file://`).',
          '',
          formatRoleLessonsSection(implLessons),
          ...(implBudgetWarning !== null ? ['', implBudgetWarning] : []),
        ].join('\n')
        invocation.agent.followup(createUserMessage({
          content: [{ type: 'text', text: promptWithLessons }],
          source: { kind: 'user' },
        }))
        return {
          kind: 'success',
          text: `Started impl-lead execution for frozen draft ${loaded.state.draft_id} (${loaded.exportRelPath}).`,
        }
      }

      const audit = await generateAuditPrompt(repoRoot, command.draftId, {
        readOnly: command.readOnly,
        maxRounds: command.maxRounds,
      })
      if (!audit.ok) {
        return { kind: 'error', text: audit.error }
      }
      if (currentRoleState.role !== 'audit-lead' || currentRoleState.draftId !== command.draftId) {
        assignVeSessionRole(invocation.agent.session, 'audit-lead', command.draftId)
      }
      invocation.agent.followup(createUserMessage({
        content: [{ type: 'text', text: audit.content }],
        source: { kind: 'user' },
      }))
      const modeLabel = audit.readOnly
        ? `read-only, max_rounds=${audit.maxRounds}`
        : `revisable, max_rounds=${audit.maxRounds}`
      const editText = audit.capturedManualEdit ? ' (manual edit captured into new version)' : ''
      return {
        kind: 'success',
        text: `Started audit-lead (${modeLabel}) execution for draft ${command.draftId} (${audit.promptPath})${editText}.`,
      }
    }
    case 'audit': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      const audit = await generateAuditPrompt(repoRoot, command.draftId, {
        readOnly: command.readOnly,
        maxRounds: command.maxRounds,
      })
      if (!audit.ok) {
        return { kind: 'error', text: audit.error }
      }
      const modeLabel = audit.readOnly
        ? `read-only (max_rounds=${audit.maxRounds})`
        : `revisable (max_rounds=${audit.maxRounds})`
      const editText = audit.capturedManualEdit ? ' (manual edit captured into new version)' : ''
      return {
        kind: 'success',
        text: `Generated ${modeLabel} audit prompt at ${audit.promptPath} (sha256: ${audit.promptSha256})${editText}.`,
      }
    }
    case 'check': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      const result = await checkDraftGates(repoRoot, command.draftId, { env })
      return {
        kind: result.ok ? 'success' : 'error',
        text: formatDraftGateCheckResult(result),
      }
    }
    case 'close': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      const closed = await closeDraft(repoRoot, command.draftId)
      if (!closed.ok) {
        return { kind: 'error', text: closed.error }
      }
      return {
        kind: 'success',
        text: `Draft ${closed.draftId} closed (${closed.previousStatus} -> CLOSED).`,
      }
    }
    case 'freeze': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      const frozen = await freezeDraft(repoRoot, command.draftId, { env })
      if (!frozen.ok) {
        return {
          kind: 'error',
          text: `Freeze rejected for ${command.draftId}:\n${formatDraftGateFailures(frozen.failures).join('\n')}`,
        }
      }
      return {
        kind: 'success',
        text: [
          `Frozen draft ${frozen.state.draft_id} -> ${frozen.exportPath}.`,
          '',
          formatNextExecutableCommands('foreman_frozen', { draftId: frozen.state.draft_id }),
        ].join('\n'),
      }
    }
    case 'review': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      await reconcileDecisionJournal(env)
      const summary = await reviewProposals(repoRoot, {
        includeDeferred: command.includeDeferred,
        env,
      })
      if (summary.proposals.length === 0) {
        return {
          kind: 'success',
          text: `No proposals to review (scanned ${summary.scannedRepos} repo(s), aggregated ${summary.aggregatedRuns} run(s)).`,
        }
      }
      const lines = summary.proposals.map(
        p => `- ${p.prop_id} [${p.target_file}]: ${p.summary}`,
      )
      return {
        kind: 'success',
        text: [
          `Proposals (${summary.proposals.length}, ${summary.totalBytes} bytes across ${summary.scannedRepos} repo(s)):`,
          ...lines,
        ].join('\n'),
      }
    }
    case 'decide': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      await reconcileDecisionJournal(env)
      const decided = await decideProposal(command.propId, command.decision, {
        nextReviewAt: command.nextReviewAt,
        note: command.note,
        repoRoot,
        env,
      })
      if (!decided.ok) {
        return { kind: 'error', text: decided.error }
      }
      return {
        kind: 'success',
        text: `Recorded ${decided.decisionId} (${command.decision}, stage=${decided.stage}).`,
      }
    }
  }
}
