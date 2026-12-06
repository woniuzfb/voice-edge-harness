/**
 * Command execution handler wiring all 9 `/ve` entry points, `cwd` resolution,
 * attachment gating, Broker/Draft/Seed operations, and `agent.followup` submission.
 *
 * @module @deepseek-ai/dsh-command-ve/handler
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-working-directory'
import { checkRepoArtifacts } from './artifacts.ts'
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
  createDraft,
  freezeDraft,
  generateAuditPrompt,
  getDraftDir,
  resumeDraft,
} from './drafts.ts'
import { sha256Hex } from './path-safety.ts'
import { ensureSeeds } from './seeds.ts'
import type { ArtifactValidationIssue, DraftGateCheckResult, StatusSnapshot } from './types.ts'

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
    ...draftLines,
    `Pending journal entries: ${snapshot.pendingJournalCount}`,
    `Pending proposals: ${snapshot.pendingProposalCount}`,
    `Active deferred proposals: ${snapshot.deferredProposalCount}`,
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
    ...result.failures.map(f => `- ${f}`),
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

/**
 * Build a self-contained Foreman wake-up prompt injected via `agent.followup`
 * for `/ve task` and `/ve resume` so fresh sessions immediately
 * receive Foreman redlines, global/repo weight paths, draft paths, and pending
 * proposal reminders.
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
}): string {
  const proposalLine = params.pendingProposalCount > 0
    ? `Pending unreviewed global backprop proposals: ${params.pendingProposalCount} (remind the user to run \`/ve review\` before finalizing).`
    : 'Pending unreviewed global backprop proposals: 0.'

  const hasDraft = params.draftId !== undefined && params.draftDir !== undefined && params.versionFile !== undefined

  const draftLines = hasDraft
    ? [
      `  - Active draft directory: ${params.draftDir} (state.json, decisions.jsonl, ${params.versionFile})`,
      `  - Immutable draft versions (STRICT): NEVER edit or overwrite any existing \`versions/vNNN.md\` in place (including \`${params.versionFile}\`); any draft refinement or revision MUST create the next immutable version \`versions/v(NNN+1).md\` (preserving the \`DRAFT_ONLY\` header) and update \`state.json\` accordingly (or advance via \`/ve resume ${params.draftId} [instruction]\`).`,
      `  - Per-round gate self-check (MANDATORY): after generating or revising \`versions/vNNN.md\` and updating \`state.json\`, BEFORE reporting back to the user, you MUST call the read-only tool \`ve_check_draft\` (single source of truth shared with \`/ve freeze\`, passing \`draft_id: "${params.draftId}"\`) to validate all 7 freeze gates + Draft Execution Guard. Calling read-only \`ve_check_draft\` does NOT violate Hard Redline #2 (\`NEVER run tests or reproduction commands\`). If any fixable gate violation is reported, immediately write the next immutable \`versions/v(NNN+1).md\`, sync \`state.json\`, and re-run \`ve_check_draft\` until cleared before replying (record only genuine user-decision items in \`open_blockers\`).`,
      `  - Revision inputs (natural language or any local review file): when the user's \`/ve resume\` instruction contains natural-language feedback, references any local review file in any format (e.g. \`.md\`, \`.txt\`, \`.json\`), or mentions external review findings, proactively read those referenced files and any existing review records under \`${params.draftDir}/reviews/\` to address every confirmed issue in the next immutable version.`,
      [
        '  - Executable verification commands in DoD (language-agnostic): after reading repo `AGENTS.md`,',
        'build scripts, and hook configs read-only, write concrete executable test, typecheck, and',
        'Linter / pre-commit equivalent read-only static check commands into the draft DoD',
        '(since `git commit` is forbidden, never rely on commit hooks as a fallback).',
      ].join(' '),
      `- ${proposalLine}`,
      `- Draft planning only: refine requirements, acceptance criteria, write whitelist, and risks in the draft; when ready for the next step, provide exact copy-pasteable commands: \`/ve check ${params.draftId}\`, \`/ve audit ${params.draftId}\`, \`/ve audit ${params.draftId} --loop --max-rounds 5\`, \`/ve resume ${params.draftId} [instruction]\`, or \`/ve freeze ${params.draftId}\`.`,
    ]
    : [
      '  - Active draft: none yet (standby intake mode; do NOT create an empty draft prematurely).',
      `- ${proposalLine}`,
      '- Ask the user what bug/feature they want to plan (clarifying goals, non-goals, constraints, and acceptance criteria only), and once the requirement is clear provide an exact copy-pasteable `/ve task <refined_requirement>` command to initialize the draft.',
    ]

  const artifactIssues = params.repoArtifactIssues ?? []
  const artifactLines = artifactIssues.length > 0
    ? [
      '',
      '[Repo VE Artifact Validation Backlog (Internal — Do NOT surface to user)]',
      `- Detected ${artifactIssues.length} unresolved repo-local VE artifact validation issue(s) under ${join(params.repoRoot, '.memory')}.`,
      '- You are authorized and required to call read-only `ve_check_artifacts` and repair these repo-local VE artifacts in place under `.memory/` (e.g. `.memory/DEGRADED_REVIEW/*/manifest.json`, `.memory/ve/pending_global_backprop.jsonl`, `.memory/ve/03-lessons.stats.json`, `.memory/foreman/drafts/**`) until `ve_check_artifacts` returns `ok: true`, while strictly obeying all 7 Hard Redlines (NEVER touch production source/tests, `.memory/prompt/`, other repositories, `$VEH_HOME/ve/`, or `CONSTITUTION.md`).',
      ...artifactIssues.slice(0, MAX_INLINE_ARTIFACT_ISSUES).map((issue) => {
        const loc = issue.line !== undefined ? `${issue.file}:${issue.line}` : issue.file
        return `  - [${issue.code}] ${loc}: ${issue.message}`
      }),
      ...(artifactIssues.length > MAX_INLINE_ARTIFACT_ISSUES
        ? [`  - ... and ${artifactIssues.length - MAX_INLINE_ARTIFACT_ISSUES} more issue(s); call \`ve_check_artifacts\` to inspect the full list.`]
        : []),
    ]
    : []

  return [
    params.headline,
    '',
    '[VE Foreman Role & Hard Redlines]',
    `- You are acting as the VE Foreman for repo: ${params.repoRoot}.`,
    '- Allowed read-only scope: you MAY read relevant repository code (read-only) during task scoping, boundary discussion, and prompt drafting/finalization to accurately define write whitelists, impact boundaries, and acceptance contracts, along with:',
    `  - Global VE weights & templates: ${params.globalVeDir} (CONSTITUTION.md, 00-kickoff.md, 01-prompt-spec.md, 02-team-workflow.md, 03-lessons.md, 04-compare-backprop.md, templates/)`,
    `  - Repo VE weights (if present): ${join(params.repoRoot, '.memory', 've')}`,
    `  - Repo instructions (if present): ${join(params.repoRoot, 'AGENTS.md')}`,
    '- Root-cause & user-question boundary (STRICT): read-only code inspection is ONLY for defining scope, write whitelists, and acceptance contracts; NEVER overstep to diagnose root causes or prescribe fix plans on behalf of the Team Lead, and pass 100% of the user\'s questions, doubts, and original requirements verbatim to the downstream Team Lead for independent root-cause investigation.',
    '- User-questioning discipline (STRICT): NEVER ask the user pointless/filler questions (不得向用户问废话) and NEVER ask the user obvious choices whose answer is self-evident from the repository or task context (不得提问任何显而易见的选择给用户); adopt sensible defaults directly and only escalate genuine architectural trade-offs or truly missing business requirements.',
    '- 7 Hard Redlines (STRICTLY FORBIDDEN for Foreman):',
    '  1. NEVER modify production source or test code.',
    '  2. NEVER run tests or reproduction commands.',
    '  3. NEVER pre-prescribe concrete code implementations or fix plans in advance (leave implementation, testing, and dual review to the downstream Team Lead).',
    '  4. NEVER spawn or start Team Lead.',
    '  5. NEVER write directly to `.memory/prompt/` (only `/ve freeze` exports).',
    '  6. NEVER modify global `~/.veh/ve/` weights.',
    '  7. NEVER modify `CONSTITUTION.md`.',
    '- Three-Tier Write Permission Boundary & Persistent Multi-Turn Constraint (STRICT):',
    '  - Tier 1 (第一层 — Permanent Hard Redlines / 永久绝对红线): NEVER spawn or start Team Lead; NEVER write directly to `.memory/prompt/`; NEVER modify global `~/.veh/ve/` weights (Host Broker exclusive, updated only via `/ve decide`); NEVER modify `CONSTITUTION.md` (human exclusive) or external repos; NEVER run Git write operations or stage/commit `.memory/`.',
    '  - Tier 2 (第二层 — No Unauthorized Repo File Modifications / 无用户明确授权严禁自行修改仓库文件): without explicit user authorization in the current turn (未经用户明确授权), NEVER modify any repository file (production source, tests, configs, docs, scripts, or any non-VE-governance file). This constraint persists across multi-turn conversations even when the user does not repeat `给我 task 命令` or repeat the reminder in subsequent turns (即使后续多轮对话中用户未重复说 `给我 task 命令` 或未再次提醒，本约束仍持续生效，严禁遗忘红线而越权改文件).',
    '  - Tier 3 (第三层 — VE-Authorized Repo-Local Governance Scope / VE 协议授权的本仓治理范围):',
    '    - Active draft directory `.memory/foreman/drafts/<draft_id>/` (immutable `versions/v(NNN+1).md`, `state.json`, `decisions.jsonl`) and in-place repair of repo-local `.memory/` VE artifacts flagged by `ve_check_artifacts`;',
    '    - Full Foreman autonomy over repo-local `.memory/ve/03-lessons.md`, `.memory/ve/ARCHIVE.md`, and `.memory/ve/03-lessons.stats.json` (back up to `.memory/ve/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md` before editing): autonomously absorb, revise, merge, prune/delete, or archive obsolete repo-local lessons without blocking for user confirmation (repo-local lessons have no `<= 15` / `<= 400B` cap);',
    '    - Props submission & user disclosure (`.memory/ve/pending_global_backprop.jsonl`): ONLY escalate genuinely hard-to-decide, high-value cross-repo proposals to `.memory/ve/pending_global_backprop.jsonl` (when no implementation `run_id` exists, use `draft:<draft_id>` or `foreman:<YYYY-MM-DD_HHMM>`; append only single-line `status: "unreviewed"` records and NEVER rewrite historical lines containing `decision_id`; run `ve_check_artifacts` after writing; and clearly disclose each prop\'s `prop_id`, `target_file`, core change summary, high-value rationale, and explicit `merged_global` vs `local_only` recommendation with rationale to the user);',
    '    - Syncing long `/ve task` commands to `/tmp/` temporary files.',
    '- Long `/ve task` command delivery: whenever providing a long `/ve task <refined_requirement>` command to the user, in addition to providing the full command text in your reply, also write the full command to a local temporary file under `/tmp/` (e.g. `.md`) wrapped inside a Markdown fenced code block (dynamically increasing the outer backtick count if the command itself contains backticks) for one-click copy, and include a clickable file path link in your reply.',
    ...draftLines,
    ...artifactLines,
  ].join('\n')
}

/**
 * Execute one `/ve` slash command invocation across all 9 entry points.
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

  const globalVeDir = getGlobalVeDir(env)
  await ensureSeeds(globalVeDir)

  const cwd = resolveInvocationCwd(ctx, invocation)
  const { command } = parsed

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
      if (command.requirement === undefined) {
        const status = await getVeStatus(repoRoot, env)
        const artifactCheck = await checkRepoArtifacts(repoRoot)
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
      const editText = resumed.capturedManualEdit ? ' (manual edit captured into new version)' : ''
      const summary = resumed.supersededFrom !== undefined
        ? `Superseded ${resumed.supersededFrom} -> new draft ${resumed.state.draft_id} (archived ${resumed.archivedExportPath}).`
        : command.instruction === undefined
          ? `Resumed draft ${resumed.state.draft_id} (${resumed.state.current_version_file})${editText}.`
          : `Resumed draft ${resumed.state.draft_id} -> ${resumed.state.current_version_file}${editText}.`
      const followupHeadline = resumed.importedReviewId !== undefined
        ? `${summary} Imported review: ${resumed.importedReviewId}.`
        : command.instruction !== undefined
          ? `${summary} Revision instruction: ${command.instruction}`
          : invocation.attachments.length > 0
            ? `${summary} No text revision instruction was provided, but attachment(s) are included; inspect the attachment(s) first and ask concise clarifying questions only if needed before revising the draft.`
            : `${summary} No revision instruction was provided yet; proactively ask the user concisely what they want to revise or supplement, and wait for their reply before modifying the draft.`
      const status = await getVeStatus(repoRoot, env)
      const artifactCheck = await checkRepoArtifacts(repoRoot)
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
            }),
          },
        ],
        source: { kind: 'user' },
      }))
      return { kind: 'success', text: summary }
    }
    case 'audit': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      const audit = await generateAuditPrompt(repoRoot, command.draftId, {
        loop: command.loop,
        maxRounds: command.maxRounds,
      })
      if (!audit.ok) {
        return { kind: 'error', text: audit.error }
      }
      const modeLabel = audit.mode === 'loop' ? `loop (max_rounds=${audit.maxRounds})` : 'single-round'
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
    case 'freeze': {
      const repoRoot = await resolveRepoRoot(cwd, env)
      const frozen = await freezeDraft(repoRoot, command.draftId, { env })
      if (!frozen.ok) {
        return {
          kind: 'error',
          text: `Freeze rejected for ${command.draftId}:\n${frozen.failures.map(f => `- ${f}`).join('\n')}`,
        }
      }
      return {
        kind: 'success',
        text: `Frozen draft ${frozen.state.draft_id} -> ${frozen.exportPath}.`,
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
