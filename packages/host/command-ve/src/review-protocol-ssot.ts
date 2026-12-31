/**
 * Single Source of Truth (SSOT) for the VE dual blind review protocol,
 * convergence rules, post-finalize rework 5-step sequence, and drift-guard
 * specifications shared by runtime reminders, System Prompt redlines,
 * startup prompts, artifact validation, and documentation/seed tests.
 *
 * Internal package module only — MUST NOT be value re-exported from `src/index.ts`.
 *
 * @module @deepseek-ai/dsh-command-ve/review-protocol-ssot
 */

import { boundContextSummary } from '@deepseek-ai/dsh-llm'

/**
 * Dynamically constructed forbidden legacy terminology list so source files and
 * comments never contain any removed literal token.
 */
const LEGACY_FORBIDDEN_TERMS: readonly string[] = [
  ['fresh', 'pair'].join('-'),
  ['fresh', 'pair'].join('_'),
  ['fresh', 'pair'].join(' '),
  ['stage_3', 'initial'].join('_'),
  ['stage_3', 'fresh', 'pair'].join('_'),
  ['initial', 'dual'].join('_'),
  ['independent', 'recheck'].join('_'),
]

/**
 * Canonical protocol invariants shared across runtime builders and validators.
 */
export const REVIEW_PROTOCOL_INVARIANTS = {
  /** Maximum blind dual-review rounds per phase or per independent rework batch. */
  maxRoundsPerBatch: 3,
  /** Maximum single-call `wait_agent` timeout in milliseconds. */
  waitAgentMaxTimeoutMs: 45_000,
  /** Recommended single-call `wait_agent` timeout in milliseconds. */
  waitAgentRecommendedTimeoutMs: 30_000,
  /** Ordered 3-Pass single-round blind dual-review sequence. */
  dualReviewPasses: ['Pass 1', 'Pass 2', 'Pass 3'] as const,
  /** Implementation-side dual-review phases enforcing the per-batch <= 3 round cap. */
  implDualReviewPhases: ['stage_3', 'stage_5_rework', 'post_finalize_rework'] as const,
  /** Manifest field distinguishing independent user rework batches (no total cap). */
  reworkBatchField: 'rework_batch',
  /** Incremental report filename template for post-finalize rework records. */
  reworkReportPattern: '07_post_finalize_rework_r<k>.md',
  /** Escalation signal Workers MUST report when hitting coupled out-of-scope or `no-touch` files. */
  scopeConflictSignal: 'SCOPE_CONFLICT',
  /** Engineering-assumption categories requiring unguided dual blind review and finalization user reporting. */
  engineeringAssumptionCategories: [
    'hardcoding',
    'constants',
    'magic numbers',
    'AST any',
    'network-environment assumptions',
  ] as const,
  /** Structured sync command-format / parameter-validation error codes exempt from `VE Subagent Failure Redline`. */
  ignoredSubagentFormatErrorCodes: [
    'INVALID_ARGS',
    'INVALID_AGENT_NAME',
    'DUPLICATE_AGENT_NAME',
    'AGENT_NAME_NOT_FOUND',
  ] as const,
  /** Dynamically assembled legacy terms forbidden across all runtime, seed, doc, and snapshot carriers. */
  legacyForbiddenTerms: LEGACY_FORBIDDEN_TERMS,
} as const

/** Format a millisecond value using underscore grouping (e.g. `45_000`). */
function formatMsToken(ms: number): string {
  return String(ms).replace(/\B(?=(\d{3})+(?!\d))/gu, '_')
}

const MAX_ROUNDS = REVIEW_PROTOCOL_INVARIANTS.maxRoundsPerBatch
const WAIT_MAX_TOKEN = formatMsToken(REVIEW_PROTOCOL_INVARIANTS.waitAgentMaxTimeoutMs)
const WAIT_REC_TOKEN = formatMsToken(REVIEW_PROTOCOL_INVARIANTS.waitAgentRecommendedTimeoutMs)
const [PASS_1, PASS_2, PASS_3] = REVIEW_PROTOCOL_INVARIANTS.dualReviewPasses
const [PHASE_STAGE_3, PHASE_STAGE_5_REWORK, PHASE_POST_FINALIZE_REWORK] =
  REVIEW_PROTOCOL_INVARIANTS.implDualReviewPhases
const SCOPE_CONFLICT_SIGNAL = REVIEW_PROTOCOL_INVARIANTS.scopeConflictSignal

/** Escape a literal string for safe embedding inside a `RegExp` pattern. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

const SCOPE_CONFLICT_PATTERN = escapeRegExp(SCOPE_CONFLICT_SIGNAL)

/**
 * Build a case-insensitive RegExp matching every forbidden legacy term from `REVIEW_PROTOCOL_INVARIANTS`.
 *
 * @returns Compiled case-insensitive RegExp over `REVIEW_PROTOCOL_INVARIANTS.legacyForbiddenTerms`.
 */
export function buildLegacyForbiddenTermsRegex(): RegExp {
  return new RegExp(
    REVIEW_PROTOCOL_INVARIANTS.legacyForbiddenTerms
      .map(escapeRegExp)
      .join('|'),
    'iu',
  )
}

/**
 * Build a case-insensitive RegExp matching misleading zero-defect score shorthand
 * tokens that blur initial clean pass and post-fix re-review closure.
 *
 * Constructed dynamically so this module never embeds a forbidden literal token.
 *
 * @returns Compiled case-insensitive RegExp matching misleading zero-defect shorthand tokens.
 */
export function buildMisleadingReviewScoreRegex(): RegExp {
  const z = String.fromCharCode(48)
  const slash = '\\s*/\\s*'
  const tripleZero = `${z}${slash}${z}${slash}${z}`
  const zeroSeveritySlash = `${z}\\s*个?\\s*P${z}${slash}(?:${z}\\s*)?P1${slash}(?:${z}\\s*)?P2`
  return new RegExp(`(?:${tripleZero}|${zeroSeveritySlash})`, 'iu')
}

/**
 * Build the shared SSOT write-scope boundary redline for `impl-lead`.
 *
 * - `lifecycle`: full-lifecycle VE control-plane paths for `session-role.ts` and `handler.ts`.
 * - `rework`: incremental post-finalize rework control-plane paths for `impl-rework-reminder.ts`.
 *
 * Both scopes share the exact same `STRICTLY FORBIDDEN` deliverable and frozen-original boundary.
 *
 * @param scope - Target scope (`lifecycle` or `rework`).
 * @returns Formatted write-scope boundary redline text.
 */
export function buildImplLeadWriteScopeRedline(scope: 'lifecycle' | 'rework'): string {
  const leadWrite = scope === 'lifecycle'
    ? 'Lead MUST directly write (full-lifecycle VE control-plane artifacts ONLY): '
      + '`.memory/ve/runs/<run_id>/{manifest.json,task_contract.frozen.md,compare_protocol.frozen.md,'
      + 'task_contract_rework_r<k>.md,lesson_candidates.md}`, '
      + '`.memory/ve/runs/<run_id>/{00..06*.md,01_milestone_a_design_rework_r<k>.md,'
      + `${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}}\`, `
      + '`.memory/ve/drafts/<draft_id>/decisions.jsonl` (append-only `intent_clarification`), '
      + '`.memory/ve/lessons/roles/impl-lead/{lessons.md,ARCHIVE.md}`, '
      + '`.memory/ve/lessons/{03-lessons.md,03-lessons.stats.json,history/}` (always back up shared `03-lessons.md` before editing), '
      + 'and `/tmp/ve-report-<run_id>.md`.'
    : 'Lead MUST directly write (post-finalize rework incremental control-plane artifacts ONLY): '
      + '`.memory/ve/runs/<run_id>/{task_contract_rework_r<k>.md,manifest.json,lesson_candidates.md}`, '
      + '`.memory/ve/runs/<run_id>/{01_milestone_a_design_rework_r<k>.md,'
      + `${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}}\`, `
      + '`.memory/ve/drafts/<draft_id>/decisions.jsonl` (append-only `intent_clarification`), '
      + '`.memory/ve/lessons/roles/impl-lead/{lessons.md,ARCHIVE.md}`, '
      + '`.memory/ve/lessons/{03-lessons.md,03-lessons.stats.json,history/}` (always back up shared `03-lessons.md` before editing), '
      + 'and `/tmp/ve-report-<run_id>.md`.'

  const forbidden = 'STRICTLY FORBIDDEN (Permanently read-only — no authorization exception): '
    + 'NEVER directly edit any repository production source, test, snapshot, config, product documentation, '
    + 'or task `write_scopes` deliverable (including `.memory/architecture/*.md`, any user-provided initial plan, '
    + 'or any revised copy of a user-provided plan), and NEVER overwrite frozen originals '
    + '(`task_contract.frozen.md`, `01_milestone_a_design.md`, `02_team_pre_pass.md`, `03_team_final_pass.md`, '
    + '`05_fusion_c_pass.md`, `06_finalize.md`, or any user-provided initial plan). '
    + 'All task `write_scopes` deliverables and revised copies of user-provided plans '
    + 'MUST be written exclusively by scoped Worker subagents.'

  return scope === 'lifecycle'
    ? `- Write scope boundary — ${leadWrite} ${forbidden}`
    : `- ${leadWrite}\n- ${forbidden}`
}

/**
 * Build the shared SSOT scope-governance redline distinguishing unbreakable safety/discipline
 * hard redlines from historical temporary `no-touch` guardrails, establishing `impl-lead` scope
 * adjudication (`Override`), mandatory `SCOPE_CONFLICT` escalation, and pre-contract SSOT
 * dependency back-scan.
 *
 * Orthogonal to the existing full-repo gate/test baseline conflict rule.
 *
 * @param variant - Target carrier variant (`role`, `startup`, or `rework`).
 * @returns Formatted scope-governance redline text.
 */
export function buildImplScopeGovernanceRedline(variant: 'role' | 'startup' | 'rework'): string {
  if (variant === 'rework') {
    return `- Scope governance (orthogonal to gate/test baseline conflicts): hard redlines (\`CONSTITUTION.md\`, Lead read-only, external repos) are unbreakable; temporary \`no-touch\` constrains Workers only (\`impl-lead\` adjudicates scope; complete fixes beat outdated \`no-touch\`). Workers hitting coupled out-of-scope/\`no-touch\` files MUST report \`${SCOPE_CONFLICT_SIGNAL}\` (NEVER silently skip or ship half-fixes); before incremental contracts, \`impl-lead\` runs an SSOT dependency back-scan on shared sources/fixtures and explicitly Overrides to expand \`write_scopes\`, or halts to ask the user only for extreme high-risk boundaries.`
  }
  const prefix = variant === 'startup'
    ? `- SCOPE GOVERNANCE — HARD REDLINES VS. TEMPORARY \`no-touch\` & \`${SCOPE_CONFLICT_SIGNAL}\` ESCALATION (STRICT — orthogonal to full-repo gate/test baseline conflicts): `
    : `- Scope governance — hard redlines vs. temporary \`no-touch\` & \`${SCOPE_CONFLICT_SIGNAL}\` escalation (STRICT — orthogonal to full-repo gate/test baseline conflicts): `
  return prefix
    + 'clearly separate unbreakable safety/discipline hard redlines (Lead permanently read-only on source/tests/deliverables, no user-message injection, no claiming pass without verification, no modifying `CONSTITUTION.md`, global `~/.veh/ve/`, or external repos) from historical/temporary scope guardrails (`no-touch` / inherited old `write_scopes`). '
    + 'Temporary `no-touch` constrains Workers from overreaching, NOT `impl-lead` from correcting outdated boundaries in an incremental contract: complete fixes supersede inherited temporary `no-touch` (NEVER deliver half-fixes blaming an outdated `no-touch`). '
    + `Workers encountering strongly coupled files outside \`write_scopes\` or inside \`no-touch\` MUST escalate \`${SCOPE_CONFLICT_SIGNAL}\` and NEVER silently skip; upon \`${SCOPE_CONFLICT_SIGNAL}\`, \`impl-lead\` has ONLY two legal actions: (1) issue an explicit Override in an incremental contract to lift outdated \`no-touch\` and expand \`write_scopes\` to finish the fix, or (2) halt and ask the user ONLY when touching extreme high-risk boundaries that cannot be unilaterally overridden (\`CONSTITUTION.md\`, external repos, or security/permission boundaries). `
    + 'Before authoring any incremental contract (Milestone A or `task_contract_rework_r<k>.md`) that touches a shared source (`src/seeds/`, `review-protocol-ssot.ts`, schemas, or protocol templates), ALWAYS run a repo-wide SSOT dependency back-scan of all derived copies and snapshot fixtures to reconcile old `no-touch` conflicts up front.'
}

/**
 * Build the shared SSOT engineering-assumption redline requiring unguided blind dual review
 * (zero preset redlines, constraints, or hints) and mandatory item-by-item user reporting at
 * finalization / post-finalize rework.
 *
 * @param variant - Target carrier variant (`foreman`, `audit`, `impl-role`, `impl-startup`, or `impl-rework`).
 * @returns Single bullet line encoding the engineering-assumption redline.
 */
export function buildEngineeringAssumptionRedline(
  variant: 'foreman' | 'audit' | 'impl-role' | 'impl-startup' | 'impl-rework',
): string {
  const categories = REVIEW_PROTOCOL_INVARIANTS.engineeringAssumptionCategories.join(' / ')
  if (variant === 'foreman') {
    return `- Engineering-assumption additions (${categories}, etc.): any addition or introduction MUST pass an unguided blind dual review with zero preset redlines, constraints, or hints (NEVER pre-seed, exempt, or narrow reviewer perspectives in the draft) and MUST be reported item-by-item to the user at finalization (explicitly stating none when zero additions occur).`
  }
  if (variant === 'audit') {
    return `- Engineering-assumption additions (${categories}, etc.): verify the draft mandates that any such addition MUST pass an unguided blind dual review with zero preset redlines, constraints, or hints (NEVER pre-seed exemptions or narrow reviewer perspectives) and MUST be reported item-by-item to the user at finalization (explicitly stating none when zero additions occur).`
  }
  if (variant === 'impl-rework') {
    return `- Engineering assumptions (${categories}, etc.): any addition MUST pass an unguided blind dual review with zero preset redlines, constraints, or hints (NEVER pre-seed exemptions or narrow reviewer perspectives) and MUST be reported item-by-item to the user at finalization / \`${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}\` (explicitly state none if zero).`
  }
  const prefix = variant === 'impl-startup'
    ? `- ENGINEERING-ASSUMPTION ADDITIONS (${categories}, etc. — STRICT): `
    : `- Engineering-assumption additions (${categories}, etc. — STRICT): `
  return prefix
    + 'any addition or newly introduced assumption MUST pass an unguided blind dual review with zero preset redlines, constraints, or hints (STRICTLY FORBIDDEN to inject or imply pre-approved exemptions, constraints, or hints to reviewers or narrow their review perspective), '
    + `and MUST be reported item-by-item to the user at finalization (\`06_finalize.md\`, \`/tmp/ve-report-<run_id>.md\`, final user reply, and \`${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}\`; explicitly state none when zero additions occur) so the user can inspect and decide whether to trigger rework.`
}

/**
 * Build the shared SSOT redline establishing that code correctness takes priority over
 * existing-test compatibility, forbidding existing tests from distorting plan drafting,
 * design, or implementation, and requiring feasibility review of updating existing tests.
 *
 * @param variant - Target carrier variant (`foreman`, `audit`, `impl-role`, `impl-startup`, or `impl-rework`).
 * @returns Single bullet line encoding the code-correctness-over-tests redline.
 */
export function buildCodeCorrectnessOverTestsRedline(
  variant: 'foreman' | 'audit' | 'impl-role' | 'impl-startup' | 'impl-rework',
): string {
  if (variant === 'foreman') {
    return '- Code correctness over existing-test compatibility (STRICT): code correctness takes priority over existing-test compatibility — NEVER let existing tests constrain or distort plan drafting, design, or implementation; whenever a plan or design touches existing tests, ALWAYS evaluate the feasibility of updating existing tests (distinguishing tests bound to obsolete implementations/old contracts from tests guarding core safety/invariants).'
  }
  if (variant === 'audit') {
    return '- Code correctness over existing-test compatibility (STRICT): verify the draft reflects that code correctness takes priority over existing-test compatibility — NEVER let existing tests constrain or distort plan drafting, design, or implementation, and ALWAYS evaluate the feasibility of updating existing tests (distinguishing obsolete-contract tests from core safety/invariant tests).'
  }
  if (variant === 'impl-rework') {
    return '- Code correctness over existing-test compatibility: code correctness takes priority over existing-test compatibility; NEVER let existing tests constrain or distort plan drafting, design, or implementation, and ALWAYS evaluate the feasibility of updating existing tests (update obsolete-contract tests with rationale; preserve core safety/invariant tests unless contract evolution passes dual blind review).'
  }
  const prefix = variant === 'impl-startup'
    ? '- CODE CORRECTNESS OVER EXISTING-TEST COMPATIBILITY (STRICT): '
    : '- Code correctness over existing-test compatibility (STRICT): '
  return prefix
    + 'code correctness takes priority over existing-test compatibility — NEVER let existing tests constrain or distort plan drafting, design, or implementation; whenever a design or implementation touches existing tests, ALWAYS evaluate the feasibility of updating existing tests (separate tests tied to obsolete implementations/old contracts from tests guarding core safety/invariants: update obsolete-contract tests with documented rationale, and evolve core invariant tests only when the contract legitimately evolves and passes dual blind review).'
}

/**
 * Build the incremental suffix appended to the `Subagent failure redline reminder` line
 * documenting that synchronous command-format / parameter-validation errors are exempt while
 * real runtime/infrastructure sync failures and all async `stopReason === 'error'` settlements
 * continue to trigger the redline.
 *
 * @param variant - Target carrier variant (`role` or `startup`).
 * @returns Suffix sentence appended after the existing `ADV-11` redline text.
 */
export function buildSubagentFailureExemptionNote(variant: 'role' | 'startup'): string {
  const codes = REVIEW_PROTOCOL_INVARIANTS.ignoredSubagentFormatErrorCodes.map(c => `\`${c}\``).join(', ')
  if (variant === 'startup') {
    return ` Synchronous invocation-format / parameter-validation errors (${codes}; excluding \`UNSUPPORTED_REASONING_EFFORT\`) do NOT trigger this reminder; all real runtime/infrastructure sync failures and all async \`subagent-settled\` (\`stopReason: 'error'\`) failures MUST still trigger it.`
  }
  return ` Synchronous invocation-format / parameter-validation errors (${codes}; excluding \`UNSUPPORTED_REASONING_EFFORT\`) do NOT trigger this reminder, while all real runtime/infrastructure sync failures and all async \`subagent-settled\` (\`stopReason: 'error'\`) failures continue to trigger it.`
}

/**
 * Build the static 4-section `<system-reminder>` protocol template injected on
 * subsequent user/steer turns in finalized top-level `impl-lead` sessions.
 *
 * @returns Complete `<system-reminder>` rework protocol text.
 */
export function buildImplReworkReminderText(): string {
  return [
    '<system-reminder>',
    '[VE impl-lead Post-Finalize Rework Protocol]',
    '',
    '## 1. Write Scope',
    buildImplLeadWriteScopeRedline('rework'),
    buildImplScopeGovernanceRedline('rework'),
    buildEngineeringAssumptionRedline('impl-rework'),
    buildCodeCorrectnessOverTestsRedline('impl-rework'),
    '- Anti-bypass discipline: NEVER self-investigate root causes, self-edit deliverables, or skip any step.',
    '',
    '## 2. Mandatory 5-Step Rework Sequence',
    `- NO total cap on rework batches (\`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\`++, \`round\` = \`1\`; zero exemptions):`,
    `- (1) Verify feedback (\`Confirmed\` vs \`False Positive\`) against the working tree, frozen evidence, and contract. If ALL items are \`False Positive\`, NEVER edit code, NEVER switch \`manifest.json\` back to \`"active"\`, and NEVER append \`attempt_id\` — keep finalized and write ONLY \`${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}\`.`,
    '- (2) When any item is `Confirmed`, FIRST interrogate the pre-rework Stage 3 original 2 reviewers to diagnose why they missed the defect and record omission lessons (NEVER self-investigate root causes and NEVER spawn new blind reviewers early to replace this step).',
    `- (3) For contract, design, blueprint, or user-plan defects, reconvene Milestone A to write incremental rework files (\`task_contract_rework_r<k>.md\`, \`.memory/ve/runs/<run_id>/01_milestone_a_design_rework_r<k>.md\`, never overwriting frozen originals) and complete Milestone A 3-Pass dual blind review following Section 3 (\`<= ${MAX_ROUNDS}\` rounds).`,
    `- [HARD GATE — STOP] Do NOT dispatch any Worker until Milestone A dual blind review finishes under Section 3. Original-2 re-review passing ONLY confirms the fix is done — on Round 1 or Round 2 (\`round < ${MAX_ROUNDS}\`), you MUST still enter the next round (\`round + 1\`) with 2 brand-new mutually disjoint blind reviewers (NEVER dispatch a Worker or finalize right after Round 1/2 re-review). Only after Milestone A dual blind review completes, let the owning (or fresh scoped) Worker save a separate revised user-plan copy (never overwriting the original), fix within \`write_scopes\`, and re-run local gates.`,
    '- (4) Have the pre-rework Stage 3 original 2 reviewers re-review all fixes and confirm every confirmed defect is fixed and closed.',
    '- [HARD GATE — STOP] Do NOT launch Step (5) new blind reviewers until Step (4) confirms closure.',
    `- (5) Launch a 100% unguided 3-Pass dual blind review with two brand-new mutually disjoint reviewers and zero prior-findings or edit history, following Section 3 (\`<= ${MAX_ROUNDS}\` rounds/batch; never run round ${MAX_ROUNDS + 1}).`,
    '',
    '## 3. 3-Pass Dual Blind Review & Per-Batch Convergence Rules',
    `- Across Milestone A (including rework Milestone A), \`${PHASE_STAGE_3}\`, \`${PHASE_STAGE_5_REWORK}\`, and \`${PHASE_POST_FINALIZE_REWORK}\`: per-batch cap is \`<= ${MAX_ROUNDS}\` rounds (never run round ${MAX_ROUNDS + 1} in the same batch).`,
    `- Separation: \`${PASS_1}\` single Focus via concurrent \`subagent\` (no \`${PASS_2}\` preview) -> \`wait_agent\` (\`<= ${WAIT_MAX_TOKEN}\` ms, recommended \`${WAIT_REC_TOKEN}\` ms) -> concurrent \`send_message\` swapped \`${PASS_2}\` -> bidirectional concurrent \`send_message\` \`${PASS_3}\` on any finding or disagreement.`,
    '- Initial Review (初审): each round dispatches 2 brand-new mutually disjoint blind reviewers for 3-Pass independent review. If Initial Review finds NO defects and triggers NO edits (`triggered_code_change: false`), this dual-review phase PASSES and ENDS immediately (no next round needed).',
    `- Re-review (复审) & Next-Round Rule: if Initial Review finds defects and triggers ANY edit/fix (\`triggered_code_change: true\`), after fixing you MUST have the SAME round's original 2 reviewers re-review to confirm the fix is done. Original-2 re-review passing ONLY confirms that round's fix is done — it does NOT end the phase while \`round < ${MAX_ROUNDS}\`:`,
    `  - On Round 1 or Round 2 (\`round < ${MAX_ROUNDS}\`): after original-2 re-review confirms the fix, you MUST enter the next round (\`round + 1\`) with 2 brand-new mutually disjoint blind reviewers and zero prior-findings/edit history for a fresh Initial Review (NEVER dispatch a Worker or finalize right after Round 1/2 re-review).`,
    `  - On Round ${MAX_ROUNDS} (\`round === ${MAX_ROUNDS}\`): once fixes are done and that round's original 2 reviewers confirm closure in Re-review, this dual-review phase ENDS and advances/closes directly (NEVER run round ${MAX_ROUNDS + 1} in the same batch).`,
    '',
    '## 4. Closure & Verification',
    `- For confirmed rework, set \`manifest.json\` \`"active"\`, chain \`attempt_id\`, record \`dual_reviews[]\`, re-validate \`verifications[]\` if requested, restore \`"finalized"\`, write \`${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}\`, and pass \`ve_check_artifacts(run_id)\`.`,
    '- Record Layer 2 `impl-lead/lessons.md` (`[待同行判定]` only) and Layer 1 `03-lessons.md` (back up first); write final report to `/tmp/ve-report-<run_id>.md` (clickable path, never `file://`).',
    '</system-reminder>',
  ].join('\n')
}

/**
 * Build the bounded single-line `notice.summary` for `ve-impl-rework-reminder`.
 *
 * @returns Bounded single-line summary string.
 */
export function buildImplReworkReminderSummary(): string {
  return boundContextSummary(
    `VE impl-lead rework reminder (write scope, ${SCOPE_CONFLICT_SIGNAL}, 5-step, 3-Pass, <= ${MAX_ROUNDS} rounds/batch, ve_check_artifacts)`,
  )
}

/**
 * Build the `/ve run impl` startup convergence & rework redline line consumed by `handler.ts`.
 *
 * @returns Startup convergence and rework redline text.
 */
export function buildImplStartupConvergenceRedline(): string {
  return `- STAGE 3 & REWORK CLEAN-ROUND CONVERGENCE GATE (STRICT — per-batch \`<= ${MAX_ROUNDS}\` rounds across Milestone A, \`${PHASE_STAGE_3}\`, \`${PHASE_STAGE_5_REWORK}\`, and each \`${PHASE_POST_FINALIZE_REWORK}\` batch; NO total cap on independent user rework batches — increment \`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\` and reset \`round\` to \`1\` for each new rework batch): every blind review round runs the 3-Pass protocol (${PASS_1} single-Focus \`subagent\` with no ${PASS_2} preview -> \`wait_agent <= ${WAIT_MAX_TOKEN}\` ms -> ${PASS_2} mandatory swapped Focus via concurrent \`send_message\` -> ${PASS_3} bidirectional concurrent cross-examination on findings/disagreements). Clearly distinguish Initial Review (初审) vs. Re-review (复审): (a) Initial Review — if a round's 2 new blind reviewers find NO defects and trigger zero edits (\`triggered_code_change: false\`, \`initial_p0_count: 0\`, \`initial_p1_count: 0\`, \`initial_p2_count: 0\`), this dual-review phase PASSES and ENDS immediately (no next round needed); (b) Re-review & next-round rule — whenever ANY edit/fix is triggered on an intermediate round (\`round < ${MAX_ROUNDS}\`), after fixing + local gates + original-2-reviewer Re-review confirming all defects are fixed, record \`triggered_code_change: true\` and \`initial_p{0,1,2}_count\` on that round and you MUST enter the next blind review round (\`round + 1\`, within \`<= ${MAX_ROUNDS}\` rounds in the same batch) with two brand-new unguided mutually disjoint blind reviewers and zero prior-findings/edit-history context (original-2 Re-review passing ONLY confirms that round's fix is done — NEVER dispatch Workers or finalize right after Round 1/2 Re-review); (c) Terminal Round ${MAX_ROUNDS} (\`round === ${MAX_ROUNDS}\`) — once all dual-review confirmed fixes are done and that round's original 2 reviewers confirm closure in Re-review, this phase converges and advances/closes directly (never run round ${MAX_ROUNDS + 1} in the same batch). In every post-finalize rework batch, ALWAYS follow the 5-step sequence: (1) verify Confirmed vs False Positive (if all False Positive, NEVER edit code, NEVER switch manifest back to \`"active"\`, NEVER append \`attempt_id\`, write only \`${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}\`) -> (2) interrogate pre-rework Stage 3 dual reviewers first (never self-investigate or spawn new reviewers early) -> (3) upstream defects flow back to Milestone A as incremental copies AND MUST finish Milestone A 3-Pass dual blind review (\`<= ${MAX_ROUNDS}\` rounds under the exact Initial Review / Re-review / next-round rule above — NEVER dispatch Workers right after R1/R2 Re-review) before dispatching owning Worker fixes & local gates -> (4) pre-rework Stage 3 dual reviewers re-review to confirm fixes are closed -> (5) 100% unguided blind 3-Pass dual review (\`<= ${MAX_ROUNDS}\` rounds under the same rule, zero history, disjoint reviewers) and run \`ve_check_artifacts\` before advancing/closing.`
}

/**
 * Build the `impl-lead` System Prompt Stage 3 & rework convergence redline consumed by `session-role.ts`.
 *
 * @returns Role-level Stage 3 and rework convergence redline text.
 */
export function buildImplRoleConvergenceRedline(): string {
  return `- Stage 3 & rework clean-round convergence gate (STRICT — per-batch \`<= ${MAX_ROUNDS}\` round cap across Milestone A, \`${PHASE_STAGE_3}\`, \`${PHASE_STAGE_5_REWORK}\`, and \`${PHASE_POST_FINALIZE_REWORK}\`; NO total cap on independent user rework batches — increment \`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\` and reset \`round\` to \`1\` for each new rework batch): within any single batch, all phases share the exact \`<= ${MAX_ROUNDS}\` round cap with a strict Initial Review (初审) vs. Re-review (复审) rule. Initial Review: if a round's 2 new blind reviewers find zero defects and trigger zero edits (\`triggered_code_change: false\`, \`initial_p0_count: 0\`, \`initial_p1_count: 0\`, \`initial_p2_count: 0\`), this dual-review phase PASSES and ENDS immediately. Re-review & next-round rule: whenever ANY intermediate round (\`round < ${MAX_ROUNDS}\`) detects defects or triggers any edit/fix, after Worker/Lead fixes + local gates + original-2-reviewer Re-review confirms every defect is fixed, record \`triggered_code_change: true\` and \`initial_p{0,1,2}_count\` on that round and you MUST dispatch two brand-new unguided blind reviewers with zero prior-findings/edit-history context for the next round (\`round + 1\`, within \`<= ${MAX_ROUNDS}\` rounds in that batch, with reviewers mutually disjoint from all earlier rounds and batches across prior Stage 3/rework phases: \`${PHASE_STAGE_3}\` disjoint across rounds 1..${MAX_ROUNDS}; \`${PHASE_STAGE_5_REWORK}\` disjoint from \`${PHASE_STAGE_3}\` + prior \`${PHASE_STAGE_5_REWORK}\` batches/rounds; \`${PHASE_POST_FINALIZE_REWORK}\` disjoint from \`${PHASE_STAGE_3}\` + \`${PHASE_STAGE_5_REWORK}\` + prior \`${PHASE_POST_FINALIZE_REWORK}\` batches/rounds) — original-2 Re-review passing ONLY confirms that round's fix is done and NEVER lets Round 1/2 skip the next blind review round. Terminal Round ${MAX_ROUNDS} (\`round === ${MAX_ROUNDS}\`): completing all dual-review confirmed fixes and passing that round's original-2-reviewer Re-review converges and advances/closes directly (never run round ${MAX_ROUNDS + 1} within the same batch).`
}

/**
 * Build the `impl-lead` System Prompt Pass 1 / Pass 2 physical separation redline (preserving Fail-Closed small-scope exemption).
 *
 * @returns Pass 1 / Pass 2 separation redline text.
 */
export function buildImplRolePass1Pass2Redline(): string {
  return `- Tool-call-level ${PASS_1} / ${PASS_2} physical separation (STRICT across Milestone A, Stage 3, Stage 4, Stage 5, and post-finalize rework): unless the Fail-Closed small-scope single-round exemption holds, the initial concurrent \`subagent\` dispatch for ${PASS_1} MUST contain ONLY each reviewer's single ${PASS_1} Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview ${PASS_2} (swapped-focus) instructions inside the ${PASS_1} \`subagent\` prompt (never collapse ${PASS_1} + ${PASS_2} into two subsections of a single turn). First collect BOTH reviewers' complete ${PASS_1} reports via \`wait_agent\` (\`timeout_ms <= ${WAIT_MAX_TOKEN}\` ms, recommended \`${WAIT_REC_TOKEN}\` ms), THEN regardless of whether ${PASS_1} found defects, concurrently call \`send_message\` to the same two reviewers to dispatch ${PASS_2} (their single swapped Focus) in a separate tool/message round.`
}

/**
 * Build the `impl-lead` System Prompt Pass 3 bidirectional cross-examination redline.
 *
 * @returns Pass 3 bidirectional cross-examination redline text.
 */
export function buildImplRolePass3Redline(): string {
  return `- ${PASS_3} mandatory bidirectional concurrent cross-examination (STRICT across Milestone A, Stage 3, Stage 4, Stage 5, and post-finalize rework): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call \`send_message\` to BOTH reviewer A and reviewer B exchanging each other's complete findings list for bidirectional cross-examination — STRICTLY FORBIDDEN to send a one-sided \`send_message\` to only one reviewer for spot-checking.`
}

/**
 * Build the `impl-lead` System Prompt 5-step post-finalize rework sequence redline with explicit `(1)`–`(5)` numbering.
 *
 * @returns Post-finalize 5-step rework sequence redline text.
 */
export function buildImplRolePostFinalizeReworkRedline(): string {
  return `- Strict post-finalize rework sequence (no total cap on independent user rework batches — increment \`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\` and reset \`round\` to \`1\` per batch; repeated identically across every rework batch, with per-batch blind dual-review cap \`<= ${MAX_ROUNDS}\` rounds): (1) independently verify external feedback (\`Confirmed\` vs \`False Positive\`; if all \`False Positive\`, NEVER edit code, NEVER switch \`manifest.json\` back to \`"active"\`, and NEVER append a meaningless \`attempt_id\` — close with only \`.memory/ve/runs/<run_id>/${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}\`); (2) NEVER self-investigate root causes and NEVER spawn new blind reviewers prematurely — first have the pre-rework Stage 3 original 2 reviewers diagnose root causes and record omission/error lessons (if unrecoverable, Fail-Closed fallback with recorded rationale plus full blueprint & context); (3) if root causes stem from defects in the task contract, design ledger/finalized design, engineering blueprint, or user-provided initial plan, reconvene Milestone A subagents to produce new rework contract/design/blueprint (never overwriting frozen docs) AND MUST finish Milestone A 3-Pass dual blind review (${PASS_1} + mandatory swapped-Focus ${PASS_2} + ${PASS_3} cross-exam; \`<= ${MAX_ROUNDS}\` rounds — R1–R2 pass directly ONLY when Initial Review finds no defects with zero edits; whenever an edit is triggered on R1/R2, original-2 Re-review passing ONLY confirms the fix is done and you MUST still enter the next round with 2 brand-new disjoint blind reviewers; R3 ends directly once fixes pass original-2 Re-review, never run round ${MAX_ROUNDS + 1}; NEVER dispatch Workers before Milestone A dual blind review completes); ONLY AFTER Milestone A dual blind review completes, route fixes to the pre-rework owning Worker (or fresh scoped Worker with full blueprint, context, and recorded rationale if unavailable) to save a separate revised copy of the user-provided plan (NEVER overwrite the original) when needed, implement all fixes within \`write_scopes\`, and re-run local gates; (4) have the pre-rework Stage 3 original 2 reviewers re-review and confirm all fixes are closed; (5) ONLY AFTER step (4) confirms closure, launch a 100% unguided blind 3-Pass dual review with two brand-new mutually disjoint reviewers and zero prior-findings/edit-history context (NEVER disclose fix checklists, change focus, or edit history; run ${PASS_1} + Swapped-Focus ${PASS_2} + ${PASS_3} cross-examination on findings/disagreements, identical to pre-rework, with ${PASS_1}/${PASS_2} physical separation, ${PASS_3} bidirectional concurrent cross-examination, and \`wait_agent <= ${WAIT_MAX_TOKEN}\` ms, capped at \`<= ${MAX_ROUNDS}\` rounds per batch under the exact Initial Review / Re-review / next-round rule above). During confirmed rework, set \`manifest.json\` \`lifecycle_state: "active"\`, chain a new \`attempt_id\` (\`parent_attempt_id\` + \`tree_sha256\`), update \`dual_reviews[]\` (with \`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\`, \`triggered_code_change\`, and \`initial_p{0,1,2}_count\`), re-validate \`verifications[]\` if runtime/CI was requested, restore \`lifecycle_state: "finalized"\`, and pass \`ve_check_artifacts\`; record root-cause lessons in Layer 2 \`.memory/ve/lessons/roles/impl-lead/lessons.md\` and cross-role draft/contract lessons in Layer 1 \`.memory/ve/lessons/03-lessons.md\`.`
}

/**
 * Build the `audit-lead` System Prompt Pass 1 / Pass 2 physical separation redline (preserving Fail-Closed small-document exemption).
 *
 * @returns Audit Pass 1 / Pass 2 separation redline text.
 */
export function buildAuditRolePass1Pass2Redline(): string {
  return `- Tool-call-level ${PASS_1} / ${PASS_2} physical separation (STRICT): unless the Fail-Closed small-document single-round exemption holds, the initial concurrent \`subagent\` dispatch for ${PASS_1} MUST contain ONLY each reviewer's single ${PASS_1} Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview ${PASS_2} (swapped-focus) instructions inside the ${PASS_1} \`subagent\` prompt (never collapse ${PASS_1} + ${PASS_2} into two subsections of a single turn). First collect BOTH reviewers' complete ${PASS_1} reports via \`wait_agent\` (\`timeout_ms <= ${WAIT_MAX_TOKEN}\` ms, recommended \`${WAIT_REC_TOKEN}\` ms), THEN regardless of whether ${PASS_1} found defects, concurrently call \`send_message\` to the same two reviewers to dispatch ${PASS_2} (their single swapped Focus) in a separate tool/message round.`
}

/**
 * Build the `audit-lead` System Prompt Pass 3 bidirectional cross-examination redline.
 *
 * @returns Audit Pass 3 bidirectional cross-examination redline text.
 */
export function buildAuditRolePass3Redline(): string {
  return `- ${PASS_3} mandatory bidirectional concurrent cross-examination (STRICT): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call \`send_message\` to BOTH reviewer A and reviewer B exchanging each other's complete findings list for bidirectional cross-examination — STRICTLY FORBIDDEN to send a one-sided \`send_message\` to only one reviewer for spot-checking.`
}

/**
 * Build the `/ve run impl` startup `wait_agent` bounded-loop redline using SSOT timeout invariants.
 *
 * @returns Startup `wait_agent` bounded-loop redline text.
 */
export function buildImplStartupWaitAgentRedline(): string {
  return `- MANDATORY \`wait_agent\` BOUNDED LOOP (STRICT): whenever any spawned subagent is still running, call \`wait_agent\` with single-call \`timeout_ms <= ${WAIT_MAX_TOKEN}\` ms (recommended \`${WAIT_REC_TOKEN}\` ms; STRICTLY FORBIDDEN to pass \`>= 60_000\` ms, especially \`300_000\` / \`600_000\` ms); when \`wait_agent\` returns \`{ timedOut: true }\`, keep looping \`wait_agent\` until all running subagents finish — NEVER exit the current turn prematurely.`
}

/**
 * Build the role System Prompt `wait_agent` bounded-loop redline using SSOT timeout invariants.
 *
 * @param subject - Delegated entity label (`reviewer/subagent` or `Worker/reviewer/subagent`).
 * @returns Role-level `wait_agent` bounded-loop redline text.
 */
export function buildRoleWaitAgentRedline(subject: 'reviewer/subagent' | 'Worker/reviewer/subagent'): string {
  return `- Mandatory \`wait_agent\` bounded loop discipline: while any spawned ${subject} is still running, keep calling \`wait_agent\` with single-call \`timeout_ms <= ${WAIT_MAX_TOKEN}\` ms (recommended \`${WAIT_REC_TOKEN}\` ms; STRICTLY FORBID \`>= 60_000\` ms, especially \`300_000\` / \`600_000\` ms); on \`{ timedOut: true }\`, inspect subagent status/notifications and keep looping \`wait_agent\` until all running subagents finish — NEVER exit the turn early.`
}

/** One regex-based documentation drift check entry. */
export interface ReviewProtocolDocCheck {
  readonly label: string
  readonly pattern: RegExp
}

/**
 * Layered documentation drift-guard checks consumed by `tests/seeds.spec.ts`
 * so all seeds, templates, role lessons, package READMEs, root READMEs, and
 * core source files stay aligned with `review-protocol-ssot.ts`.
 */
export const REVIEW_PROTOCOL_DOC_CHECKS = {
  /** Group A: 8 bundled seed/template/role-lesson carriers sharing the 3-Pass blind review protocol. */
  groupAFiles: [
    'packages/host/command-ve/src/seeds/01-prompt-spec.md',
    'packages/host/command-ve/src/seeds/02-team-workflow.md',
    'packages/host/command-ve/src/seeds/04-compare-backprop.md',
    'packages/host/command-ve/src/seeds/templates/team-task-prompt.template.md',
    'packages/host/command-ve/src/seeds/templates/prompt-audit-team.template.md',
    'packages/host/command-ve/src/seeds/templates/compare-team-vs-degraded.template.md',
    'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md',
    'packages/host/command-ve/src/seeds/roles/audit-lead/lessons.md',
  ] as const,
  groupAChecks: [
    {
      label: `${PASS_1} single-Focus physical separation`,
      pattern: new RegExp(`${escapeRegExp(PASS_1)}[\\s\\S]{0,160}单一\\s*Focus`, 'u'),
    },
    {
      label: `${PASS_2} swapped Focus via send_message`,
      pattern: new RegExp(`send_message[\\s\\S]{0,80}${escapeRegExp(PASS_2)}`, 'u'),
    },
    { label: `${PASS_2} swapped Focus semantics`, pattern: /互换|Swapped[- ]Focus/iu },
    { label: `${PASS_3} bidirectional concurrent cross-examination`, pattern: /双向(?:并发)?[\s\S]{0,40}(?:交叉|send_message)/u },
    {
      label: `wait_agent bounded timeout <= ${WAIT_MAX_TOKEN} ms`,
      pattern: new RegExp(escapeRegExp(WAIT_MAX_TOKEN), 'u'),
    },
  ] as readonly ReviewProtocolDocCheck[],

  /** Group B: Impl-lead rework 5-step carriers (seeds, template, lessons, and package READMEs). */
  groupBFiles: [
    'packages/host/command-ve/src/seeds/02-team-workflow.md',
    'packages/host/command-ve/src/seeds/templates/team-task-prompt.template.md',
    'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md',
    'packages/host/command-ve/README.md',
    'packages/host/command-ve/README.zh.md',
  ] as const,
  groupBChecks: [
    {
      label: `${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField} batch-decoupling key`,
      pattern: new RegExp(escapeRegExp(REVIEW_PROTOCOL_INVARIANTS.reworkBatchField), 'u'),
    },
    {
      label: `unified ${PHASE_STAGE_3} sequence`,
      pattern: new RegExp(escapeRegExp(PHASE_STAGE_3), 'u'),
    },
    {
      label: `per-batch <= ${MAX_ROUNDS} rounds cap`,
      pattern: new RegExp(`(?:≤|<=)\\s*${MAX_ROUNDS}\`?\\s*(?:轮|rounds)`, 'u'),
    },
    { label: 'Milestone A dual blind review pre-gate', pattern: /(?:里程碑\s*A[\s\S]{0,30}双盲审|Milestone A[\s\S]{0,30}dual blind review)/u },
    { label: '100% unguided blind review', pattern: /(?:100%\s*无引导|100%\s*unguided)/u },
    {
      label: 'post-finalize 5-step rework sequence',
      pattern: new RegExp(
        [
          '\\(1\\)[\\s\\S]{0,120}Confirmed[\\s\\S]{0,80}False Positive[\\s\\S]{0,400}\\(2\\)[\\s\\S]{0,600}\\(3\\)'
          + '[\\s\\S]{0,600}(?:Milestone A|里程碑\\s*A)[\\s\\S]{0,1000}\\(4\\)[\\s\\S]{0,400}\\(5\\)'
          + '[\\s\\S]{0,200}(?:100%\\s*unguided|100%\\s*无引导)',
          '步骤\\s*1[\\s\\S]{0,200}Confirmed[\\s\\S]{0,80}False Positive[\\s\\S]{0,600}步骤\\s*2[\\s\\S]{0,800}步骤\\s*3'
          + '[\\s\\S]{0,800}里程碑\\s*A[\\s\\S]{0,1000}步骤\\s*4[\\s\\S]{0,600}步骤\\s*5[\\s\\S]{0,300}100%\\s*无引导',
          'Confirmed[\\s\\S]{0,120}False Positive[\\s\\S]{0,200}查根因[\\s\\S]{0,400}里程碑\\s*A'
          + '[\\s\\S]{0,200}复审确认修复闭环[\\s\\S]{0,80}100%\\s*无引导',
        ].join('|'),
        'iu',
      ),
    },
    {
      label: `R1-R${MAX_ROUNDS - 1} zero-edit convergence and R${MAX_ROUNDS} closure`,
      pattern: new RegExp(
        `(?:R1[–-]R${MAX_ROUNDS - 1}|round < ${MAX_ROUNDS}|中间轮次|第\\s*1[、/]2\\s*轮)[\\s\\S]{0,400}`
        + `(?:零改码|零修改|未触发修改|没有触发修改|无修改|zero edits|no edits|zero modifications)[\\s\\S]{0,600}(?:round === ${MAX_ROUNDS}|R${MAX_ROUNDS}|第\\s*${MAX_ROUNDS}\\s*轮)`,
        'iu',
      ),
    },
    {
      label: `forbid round ${MAX_ROUNDS + 1} within a batch`,
      pattern: new RegExp(
        `(?:严禁(?:同批次)?执行第\\s*${MAX_ROUNDS + 1}\\s*轮|严禁第\\s*${MAX_ROUNDS + 1}\\s*轮`
        + `|never run round ${MAX_ROUNDS + 1}|forbid round ${MAX_ROUNDS + 1})`,
        'iu',
      ),
    },
  ] as readonly ReviewProtocolDocCheck[],

  /** Bilingual scope-governance checks enforced across all Group B carriers. */
  scopeGovernanceChecks: [
    {
      label: 'hard redlines vs. temporary no-touch and explicit Override',
      pattern: /(?:硬红线[\s\S]{0,160}no-touch[\s\S]{0,360}Override|hard[\s\S]{0,80}redlines[\s\S]{0,160}no-touch[\s\S]{0,360}Override)/iu,
    },
    {
      label: `${SCOPE_CONFLICT_SIGNAL} mandatory escalation and ban on silent skip / half-fixes`,
      pattern: new RegExp(
        `(?:${SCOPE_CONFLICT_PATTERN}[\\s\\S]{0,200}(?:静默跳过|半成品|silently skip|half-?fix)`
        + `|(?:静默跳过|半成品|silently skip|half-?fix)[\\s\\S]{0,200}${SCOPE_CONFLICT_PATTERN})`,
        'iu',
      ),
    },
    {
      label: 'pre-contract SSOT dependency back-scan on shared sources',
      pattern: /(?:SSOT\s*依赖反查|SSOT\s+dependency\s+back-?scan)/iu,
    },
  ] as readonly ReviewProtocolDocCheck[],

  /** Group C: Repository root README carriers (high-level alignment + zero legacy terms). */
  groupCFiles: [
    'README.md',
    'README.zh.md',
  ] as const,
  groupCChecks: [
    {
      label: `${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField} batch decoupling`,
      pattern: new RegExp(escapeRegExp(REVIEW_PROTOCOL_INVARIANTS.reworkBatchField), 'u'),
    },
    {
      label: `unified ${PHASE_STAGE_3} sequence`,
      pattern: new RegExp(escapeRegExp(PHASE_STAGE_3), 'u'),
    },
    { label: 'unified external dual_review', pattern: /dual_review/u },
    { label: 'Milestone A dual blind review pre-gate', pattern: /(?:里程碑\s*A[\s\S]{0,30}双盲审|Milestone A[\s\S]{0,30}dual blind review)/u },
    { label: 've-impl-rework-reminder finalized gate', pattern: /ve-impl-rework-reminder/u },
    {
      label: `${SCOPE_CONFLICT_SIGNAL} escalation and temporary no-touch Override`,
      pattern: new RegExp(
        `(?:${SCOPE_CONFLICT_PATTERN}[\\s\\S]{0,240}(?:no-touch|Override)`
        + `|(?:no-touch|Override)[\\s\\S]{0,240}${SCOPE_CONFLICT_PATTERN})`,
        'iu',
      ),
    },
    {
      label: 'SSOT dependency back-scan',
      pattern: /(?:SSOT\s*依赖反查|SSOT\s+dependency\s+back-?scan)/iu,
    },
  ] as readonly ReviewProtocolDocCheck[],

  /** 12 carriers required to encode the engineering-assumption unguided dual-review & finalization user-report redline. */
  engineeringAssumptionFiles: [
    'packages/host/command-ve/src/seeds/00-kickoff.md',
    'packages/host/command-ve/src/seeds/01-prompt-spec.md',
    'packages/host/command-ve/src/seeds/02-team-workflow.md',
    'packages/host/command-ve/src/seeds/04-compare-backprop.md',
    'packages/host/command-ve/src/seeds/templates/team-task-prompt.template.md',
    'packages/host/command-ve/src/seeds/templates/prompt-audit-team.template.md',
    'packages/host/command-ve/src/seeds/templates/compare-team-vs-degraded.template.md',
    'packages/host/command-ve/src/seeds/roles/foreman/lessons.md',
    'packages/host/command-ve/src/seeds/roles/audit-lead/lessons.md',
    'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md',
    'packages/host/command-ve/README.md',
    'packages/host/command-ve/README.zh.md',
  ] as const,
  engineeringAssumptionChecks: [
    { label: '5 engineering-assumption categories', pattern: /(?:硬编码[\s\S]{0,30}常量[\s\S]{0,30}魔法数字[\s\S]{0,30}AST\s*Any[\s\S]{0,30}网络环境假设|hardcoding[\s\S]{0,30}constants[\s\S]{0,30}magic numbers[\s\S]{0,30}AST\s*any[\s\S]{0,30}network-environment assumptions)/iu },
    { label: 'unguided blind dual review with zero preset redlines/constraints/hints', pattern: /(?:无红线[、/，,\s]*无约束[、/，,\s]*无提示[\s\S]{0,20}(?:独立)?双(?:盲)?审|unguided blind dual review with zero preset redlines, constraints, or hints)/iu },
    { label: 'item-by-item user report at finalization', pattern: /(?:(?:结项|阶段\s*6B)[\s\S]{0,40}向用户[\s\S]{0,20}汇报|report(?:ed)?[\s\S]{0,60}to the user at finalization)/iu },
  ] as readonly ReviewProtocolDocCheck[],

  /** 12 carriers required to encode the code-correctness-over-existing-tests redline. */
  codeCorrectnessOverTestsFiles: [
    'packages/host/command-ve/src/seeds/00-kickoff.md',
    'packages/host/command-ve/src/seeds/01-prompt-spec.md',
    'packages/host/command-ve/src/seeds/02-team-workflow.md',
    'packages/host/command-ve/src/seeds/04-compare-backprop.md',
    'packages/host/command-ve/src/seeds/templates/team-task-prompt.template.md',
    'packages/host/command-ve/src/seeds/templates/prompt-audit-team.template.md',
    'packages/host/command-ve/src/seeds/templates/compare-team-vs-degraded.template.md',
    'packages/host/command-ve/src/seeds/roles/foreman/lessons.md',
    'packages/host/command-ve/src/seeds/roles/audit-lead/lessons.md',
    'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md',
    'packages/host/command-ve/README.md',
    'packages/host/command-ve/README.zh.md',
  ] as const,
  codeCorrectnessOverTestsChecks: [
    { label: 'code correctness takes priority over existing-test compatibility', pattern: /(?:代码正确性高于已有测试兼容|code correctness takes priority over existing-test compatibility)/iu },
    { label: 'ban on letting existing tests distort plan drafting/design/implementation', pattern: /(?:禁止因已有测试影响方案制定(?:和|与)方案实施|NEVER let existing tests constrain or distort plan drafting, design, or implementation)/iu },
    { label: 'mandatory feasibility review of updating existing tests', pattern: /(?:审查修改已有测试的可行性|evaluate the feasibility of updating existing tests)/iu },
  ] as readonly ReviewProtocolDocCheck[],

  /** 9 carriers encoding the subagent failure redline and its sync command-format / parameter-validation exemption. */
  subagentFormatErrorExemptionFiles: [
    'packages/host/command-ve/src/seeds/00-kickoff.md',
    'packages/host/command-ve/src/seeds/01-prompt-spec.md',
    'packages/host/command-ve/src/seeds/02-team-workflow.md',
    'packages/host/command-ve/src/seeds/04-compare-backprop.md',
    'packages/host/command-ve/src/seeds/templates/team-task-prompt.template.md',
    'packages/host/command-ve/src/seeds/roles/audit-lead/lessons.md',
    'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md',
    'packages/host/command-ve/README.md',
    'packages/host/command-ve/README.zh.md',
  ] as const,
  subagentFormatErrorExemptionChecks: [
    { label: 'exempt sync invocation-format / parameter-validation errors', pattern: /(?:(?:调用命令格式|参数校验)[^\n]{0,40}(?:不触发|不发|排除|豁免)|(?:排除|豁免)[^\n]{0,40}(?:调用命令格式|参数校验)|invocation-format \/ parameter-validation errors[^\n]{0,280}do NOT trigger)/iu },
    { label: 'preserve runtime/infra sync and async stopReason error triggers', pattern: /(?:(?:真实运行期|基础设施)[^\n]{0,60}(?:异步|stopReason)|real runtime\/infrastructure sync failures and all async)/iu },
  ] as readonly ReviewProtocolDocCheck[],

  /** 8 carriers required to distinguish Initial Review vs Re-review and state that edits advance to the next blind review round. */
  initialVsRereviewFiles: [
    'packages/host/command-ve/src/review-protocol-ssot.ts',
    'packages/host/command-ve/src/session-role.ts',
    'packages/host/command-ve/src/drafts.ts',
    'packages/host/command-ve/src/seeds/01-prompt-spec.md',
    'packages/host/command-ve/src/seeds/02-team-workflow.md',
    'packages/host/command-ve/src/seeds/templates/team-task-prompt.template.md',
    'packages/host/command-ve/src/seeds/templates/prompt-audit-team.template.md',
    'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md',
  ] as const,
  initialVsRereviewChecks: [
    {
      label: 'explicit Initial Review vs Re-review distinction',
      pattern: /(?:初审[\s\S]{0,600}复审|Initial Review[\s\S]{0,600}Re-review)/iu,
    },
    {
      label: 'edit triggers next blind review round after original-2 re-review',
      pattern: new RegExp(
        [
          '(?:触发(?:了)?(?:草稿)?修改[\\s\\S]{0,260}(?:原\\s*2\\s*位?(?:审员)?复审|复审)',
          '[\\s\\S]{0,260}(?:下一轮|新审员|双审)',
          '|(?:triggers? (?:any )?(?:draft )?(?:edit|fix|modification|revision)',
          '|triggered(?: draft)? edits|any (?:edit|fix|defect|modification))',
          '[\\s\\S]{0,260}(?:original[- ]2(?:[- ]reviewer)? re-review|re-review)',
          '[\\s\\S]{0,260}(?:next(?: blind)?(?: dual-review)? round|brand-new|two new mutually disjoint))',
        ].join(''),
        'iu',
      ),
    },
  ] as readonly ReviewProtocolDocCheck[],

  /** 6 seed/template/role-lesson carriers required to mandate unguided blind subagent probing when editing VE Prompts. */
  blindSubagentProbeFiles: [
    'packages/host/command-ve/src/seeds/01-prompt-spec.md',
    'packages/host/command-ve/src/seeds/02-team-workflow.md',
    'packages/host/command-ve/src/seeds/templates/team-task-prompt.template.md',
    'packages/host/command-ve/src/seeds/roles/foreman/lessons.md',
    'packages/host/command-ve/src/seeds/roles/audit-lead/lessons.md',
    'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md',
  ] as const,
  blindSubagentProbeChecks: [
    {
      label: 'VE Prompt edits require unguided blind subagent probe',
      pattern: new RegExp(
        [
          '(?:VE[\\s\\S]{0,40}Prompt[\\s\\S]{0,140}(?:无引导|零历史|零提示)[\\s\\S]{0,60}子代理[\\s\\S]{0,40}盲测',
          '|VE[\\s\\S]{0,40}Prompt[\\s\\S]{0,140}unguided[\\s\\S]{0,60}subagent[\\s\\S]{0,40}blind)',
        ].join(''),
        'iu',
      ),
    },
  ] as readonly ReviewProtocolDocCheck[],

  /** Core source files guarded against any regression of removed legacy terminology. */
  legacyGuardSourceFiles: [
    'packages/host/command-ve/src/review-protocol-ssot.ts',
    'packages/host/command-ve/src/drafts.ts',
    'packages/host/command-ve/src/validation-hints.ts',
    'packages/host/command-ve/src/handler.ts',
    'packages/host/command-ve/src/session-role.ts',
    'packages/host/command-ve/src/artifacts.ts',
    'packages/host/command-ve/src/impl-rework-reminder.ts',
    'packages/host/command-ve/src/subagent-failure-reminder.ts',
    'packages/host/command-ve/src/seeds.ts',
    'packages/host/command-ve/src/schemas.ts',
    'packages/host/command-ve/src/types.ts',
    'packages/host/command-ve/src/next-commands.ts',
    'packages/host/command-ve/src/schemas/manifest.schema.json',
  ] as const,
} as const
