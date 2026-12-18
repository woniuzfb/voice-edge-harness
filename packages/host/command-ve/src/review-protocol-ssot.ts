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
  /** Maximum UTF-8 byte budget for the compact `ve-impl-rework-reminder` notice. */
  reworkReminderMaxBytes: 1228,
  /** Ordered 3-Pass single-round blind dual-review sequence. */
  dualReviewPasses: ['Pass 1', 'Pass 2', 'Pass 3'] as const,
  /** Implementation-side dual-review phases enforcing the per-batch <= 3 round cap. */
  implDualReviewPhases: ['stage_3', 'stage_5_rework', 'post_finalize_rework'] as const,
  /** Manifest field distinguishing independent user rework batches (no total cap). */
  reworkBatchField: 'rework_batch',
  /** Incremental report filename template for post-finalize rework records. */
  reworkReportPattern: '07_post_finalize_rework_r<k>.md',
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

/** Escape a literal string for safe embedding inside a `RegExp` pattern. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Build a case-insensitive RegExp matching every forbidden legacy term from `REVIEW_PROTOCOL_INVARIANTS`.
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
 * Build the compact `<system-reminder>` text injected on subsequent user/steer
 * turns in finalized top-level `impl-lead` sessions (strictly `<= 1228` UTF-8 bytes).
 */
export function buildImplReworkReminderText(): string {
  return [
    '<system-reminder>',
    '[VE impl-lead Rework Redline Reminder]',
    '- Read-only on source/tests; NEVER self-investigate root causes or spawn blind reviewers early.',
    `- 3-Pass dual review (Milestone A, ${PHASE_STAGE_3}, ${PHASE_STAGE_5_REWORK}, ${PHASE_POST_FINALIZE_REWORK}; Per-batch cap <= ${MAX_ROUNDS} rounds): ${PASS_1} single-Focus reviewers (no ${PASS_2} preview) -> wait_agent <= ${WAIT_MAX_TOKEN} ms -> ${PASS_2} mandatory swapped Focus (concurrent send_message) -> ${PASS_3} bidirectional cross-exam on findings/disagreement. Round < ${MAX_ROUNDS} converges ONLY on initial 0/0/0 + triggered_code_change: false; any edit/fix -> original-2 re-review 0/0/0 -> MUST run round+1 with 2 new disjoint no-history reviewers; round === ${MAX_ROUNDS} closes on original-2 re-review 0/0/0 (never round ${MAX_ROUNDS + 1} in a batch).`,
    `- Rework batches: NO total cap (${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}++, round=1); 5-step sequence: (1) Confirmed/FP (all FP: no edits, keep finalized, ${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}); (2) interrogate Stage 3 reviewers for omission lessons; (3) upstream defects -> Milestone A copies (no overwrite) & 3-Pass dual review (<= ${MAX_ROUNDS} rounds) before owning Worker fixes & gates; (4) Stage 3 reviewers re-review; (5) 100% unguided blind 3-Pass dual review (no history, <= ${MAX_ROUNDS} rounds). Update manifest.json & ve_check_artifacts.`,
    '</system-reminder>',
  ].join('\n')
}

/**
 * Build the bounded single-line `notice.summary` for `ve-impl-rework-reminder`.
 */
export function buildImplReworkReminderSummary(): string {
  return boundContextSummary(
    `VE impl-lead rework redline reminder (5-step sequence, 3-Pass dual review, per-batch <= ${MAX_ROUNDS} rounds, ve_check_artifacts)`,
  )
}

/**
 * Build the `/ve run impl` startup convergence & rework redline line consumed by `handler.ts`.
 */
export function buildImplStartupConvergenceRedline(): string {
  return `- STAGE 3 & REWORK CLEAN-ROUND CONVERGENCE GATE (STRICT — per-batch \`<= ${MAX_ROUNDS}\` rounds across \`${PHASE_STAGE_3}\`, \`${PHASE_STAGE_5_REWORK}\`, and each \`${PHASE_POST_FINALIZE_REWORK}\` batch; NO total cap on independent user rework batches — increment \`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\` and reset \`round\` to \`1\` for each new rework batch): every blind review round runs the 3-Pass protocol (${PASS_1} single-Focus \`subagent\` with no ${PASS_2} preview -> \`wait_agent <= ${WAIT_MAX_TOKEN}\` ms -> ${PASS_2} mandatory swapped Focus via concurrent \`send_message\` -> ${PASS_3} bidirectional concurrent cross-examination on findings/disagreements). Within a single batch, on intermediate rounds (\`round < ${MAX_ROUNDS}\`), a round qualifies as final clean PASS ONLY when its initial blind review directly reaches \`0 P0 / 0 P1 / 0 P2\` with zero modifications (\`triggered_code_change: false\`, \`initial_p0_count: 0\`, \`initial_p1_count: 0\`, \`initial_p2_count: 0\`); after any edit/fix + original-2-reviewer re-review \`0/0/0\` closure, record \`triggered_code_change: true\` and \`initial_p{0,1,2}_count\` on that round and MUST dispatch two brand-new unguided blind reviewers with zero prior-findings/edit-history context (\`round + 1\`, within \`<= ${MAX_ROUNDS}\` rounds in the same batch, reviewers mutually disjoint from all prior Stage 3/rework batches and rounds). On terminal round ${MAX_ROUNDS} (\`round === ${MAX_ROUNDS}\`), completing all dual-review confirmed fixes and passing original-2-reviewer re-review (\`0 P0 / 0 P1 / 0 P2\` closure) converges directly (never run round ${MAX_ROUNDS + 1} in the same batch). In every post-finalize rework batch, ALWAYS follow the 5-step sequence: (1) verify Confirmed vs False Positive -> (2) interrogate pre-rework Stage 3 dual reviewers first -> (3) upstream defects flow back to Milestone A as incremental copies AND MUST pass Milestone A 3-Pass dual blind review (\`0 P0 / 0 P1 / 0 P2\`, \`<= ${MAX_ROUNDS}\` rounds, R1–R2 zero-edit convergence / R3 re-review closure) before dispatching owning Worker fixes & local gates -> (4) pre-rework Stage 3 dual reviewers re-review closure -> (5) 100% unguided blind 3-Pass dual review (\`<= ${MAX_ROUNDS}\` rounds, zero history, disjoint reviewers) and run \`ve_check_artifacts\` before advancing/closing.`
}

/**
 * Build the `impl-lead` System Prompt Stage 3 & rework convergence redline consumed by `session-role.ts`.
 */
export function buildImplRoleConvergenceRedline(): string {
  return `- Stage 3 & rework clean-round convergence gate (STRICT — per-batch \`<= ${MAX_ROUNDS}\` round cap across \`${PHASE_STAGE_3}\`, \`${PHASE_STAGE_5_REWORK}\`, and \`${PHASE_POST_FINALIZE_REWORK}\`; NO total cap on independent user rework batches — increment \`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\` and reset \`round\` to \`1\` for each new rework batch): within any single batch, all three phases share the exact \`<= ${MAX_ROUNDS}\` round cap; on intermediate rounds (\`round < ${MAX_ROUNDS}\`), a round qualifies as the final clean PASS convergence round ONLY when its initial blind review directly reaches \`0 P0 / 0 P1 / 0 P2\` with zero code/test/doc modifications (\`triggered_code_change: false\`, \`initial_p0_count: 0\`, \`initial_p1_count: 0\`, \`initial_p2_count: 0\`); whenever ANY intermediate round detects defects or triggers any edit/fix, after Worker fixes + local gates + original-2-reviewer re-review \`0/0/0\` closure, record \`triggered_code_change: true\` and \`initial_p{0,1,2}_count\` on that round and MUST dispatch two brand-new unguided blind reviewers with zero prior-findings/edit-history context (\`round + 1\`, within \`<= ${MAX_ROUNDS}\` rounds in that batch, with reviewers mutually disjoint from all earlier rounds and batches across prior Stage 3/rework phases: \`${PHASE_STAGE_3}\` disjoint across rounds 1..${MAX_ROUNDS}; \`${PHASE_STAGE_5_REWORK}\` disjoint from \`${PHASE_STAGE_3}\` + prior \`${PHASE_STAGE_5_REWORK}\` batches/rounds; \`${PHASE_POST_FINALIZE_REWORK}\` disjoint from \`${PHASE_STAGE_3}\` + \`${PHASE_STAGE_5_REWORK}\` + prior \`${PHASE_POST_FINALIZE_REWORK}\` batches/rounds). On terminal round ${MAX_ROUNDS} (\`round === ${MAX_ROUNDS}\`), completing all dual-review confirmed fixes and passing original-2-reviewer re-review (\`0 P0 / 0 P1 / 0 P2\` closure) converges and advances/closes directly (never run round ${MAX_ROUNDS + 1} within the same batch).`
}

/**
 * Build the `impl-lead` System Prompt Pass 1 / Pass 2 physical separation redline (preserving Fail-Closed small-scope exemption).
 */
export function buildImplRolePass1Pass2Redline(): string {
  return `- Tool-call-level ${PASS_1} / ${PASS_2} physical separation (STRICT across Milestone A, Stage 3, Stage 4, Stage 5, and post-finalize rework): unless the Fail-Closed small-scope single-round exemption holds, the initial concurrent \`subagent\` dispatch for ${PASS_1} MUST contain ONLY each reviewer's single ${PASS_1} Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview ${PASS_2} (swapped-focus) instructions inside the ${PASS_1} \`subagent\` prompt (never collapse ${PASS_1} + ${PASS_2} into two subsections of a single turn). First collect BOTH reviewers' complete ${PASS_1} reports via \`wait_agent\` (\`timeout_ms <= ${WAIT_MAX_TOKEN}\` ms, recommended \`${WAIT_REC_TOKEN}\` ms), THEN regardless of whether ${PASS_1} found defects, concurrently call \`send_message\` to the same two reviewers to dispatch ${PASS_2} (their single swapped Focus) in a separate tool/message round.`
}

/**
 * Build the `impl-lead` System Prompt Pass 3 bidirectional cross-examination redline.
 */
export function buildImplRolePass3Redline(): string {
  return `- ${PASS_3} mandatory bidirectional concurrent cross-examination (STRICT across Milestone A, Stage 3, Stage 4, Stage 5, and post-finalize rework): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call \`send_message\` to BOTH reviewer A and reviewer B exchanging each other's complete findings list for bidirectional cross-examination — STRICTLY FORBIDDEN to send a one-sided \`send_message\` to only one reviewer for spot-checking.`
}

/**
 * Build the `impl-lead` System Prompt 5-step post-finalize rework sequence redline with explicit `(1)`–`(5)` numbering.
 */
export function buildImplRolePostFinalizeReworkRedline(): string {
  return `- Strict post-finalize rework sequence (no total cap on independent user rework batches — increment \`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\` and reset \`round\` to \`1\` per batch; repeated identically across every rework batch, with per-batch blind dual-review cap \`<= ${MAX_ROUNDS}\` rounds): (1) independently verify external feedback (\`Confirmed\` vs \`False Positive\`; if all \`False Positive\`, NEVER edit code, NEVER switch \`manifest.json\` back to \`"active"\` or append a meaningless \`attempt_id\`, and close with only \`.memory/report/<run_id>/${REVIEW_PROTOCOL_INVARIANTS.reworkReportPattern}\`); (2) NEVER self-investigate root causes and NEVER spawn new blind reviewers prematurely — first have the pre-rework Stage 3 dual reviewers diagnose root causes and record omission/error lessons (if unrecoverable, Fail-Closed fallback with recorded rationale plus full blueprint & context); (3) if root causes stem from defects in the task contract, design ledger/finalized design, engineering blueprint, or user-provided initial plan, reconvene Milestone A subagents to produce new rework contract/design/blueprint (never overwriting frozen docs) and save a separate revised copy of the user-provided plan (NEVER overwrite the original) AND MUST pass Milestone A 3-Pass dual blind review (${PASS_1} + mandatory swapped-Focus ${PASS_2} + ${PASS_3} cross-exam; \`<= ${MAX_ROUNDS}\` rounds — R1–R2 converge ONLY on initial \`0 P0 / 0 P1 / 0 P2\` with zero edits, any edit -> original-2 re-review -> next disjoint round; R3 closes on original-2 re-review \`0/0/0\`; NEVER dispatch Workers before Milestone A dual review passes), then route fixes to the pre-rework owning Worker and re-run local gates (or fresh Worker with full blueprint, context, and recorded rationale if unavailable); (4) have the pre-rework Stage 3 dual reviewers re-review and confirm closure; (5) ONLY AFTER step (4) confirms closure, launch a 100% unguided blind 3-Pass dual review with two new mutually disjoint reviewers and zero prior-findings/edit-history context (NEVER disclose fix checklists, change focus, or edit history; run ${PASS_1} + Swapped-Focus ${PASS_2} + ${PASS_3} cross-examination on findings/disagreements, identical to pre-rework, with ${PASS_1}/${PASS_2} physical separation, ${PASS_3} bidirectional concurrent cross-examination, and \`wait_agent <= ${WAIT_MAX_TOKEN}\` ms, capped at \`<= ${MAX_ROUNDS}\` rounds per batch under the R1–R2 clean-round convergence, R3 original-2 re-review closure, and cross-batch reviewer disjointness rules above). During rework, set \`manifest.json\` \`lifecycle_state: "active"\`, chain a new \`attempt_id\` (\`parent_attempt_id\` + \`tree_sha256\`), update \`dual_reviews[]\` (with \`${REVIEW_PROTOCOL_INVARIANTS.reworkBatchField}\`, \`triggered_code_change\`, and \`initial_p{0,1,2}_count\`), re-validate \`verifications[]\` if runtime/CI was requested, restore \`lifecycle_state: "finalized"\`, and pass \`ve_check_artifacts\`; record root-cause lessons in Layer 2 \`.memory/ve/roles/impl-lead/lessons.md\` and cross-role draft/contract lessons in Layer 1 \`.memory/ve/03-lessons.md\`.`
}

/**
 * Build the `audit-lead` System Prompt Pass 1 / Pass 2 physical separation redline (preserving Fail-Closed small-document exemption).
 */
export function buildAuditRolePass1Pass2Redline(): string {
  return `- Tool-call-level ${PASS_1} / ${PASS_2} physical separation (STRICT): unless the Fail-Closed small-document single-round exemption holds, the initial concurrent \`subagent\` dispatch for ${PASS_1} MUST contain ONLY each reviewer's single ${PASS_1} Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview ${PASS_2} (swapped-focus) instructions inside the ${PASS_1} \`subagent\` prompt (never collapse ${PASS_1} + ${PASS_2} into two subsections of a single turn). First collect BOTH reviewers' complete ${PASS_1} reports via \`wait_agent\` (\`timeout_ms <= ${WAIT_MAX_TOKEN}\` ms, recommended \`${WAIT_REC_TOKEN}\` ms), THEN regardless of whether ${PASS_1} found defects, concurrently call \`send_message\` to the same two reviewers to dispatch ${PASS_2} (their single swapped Focus) in a separate tool/message round.`
}

/**
 * Build the `audit-lead` System Prompt Pass 3 bidirectional cross-examination redline.
 */
export function buildAuditRolePass3Redline(): string {
  return `- ${PASS_3} mandatory bidirectional concurrent cross-examination (STRICT): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call \`send_message\` to BOTH reviewer A and reviewer B exchanging each other's complete findings list for bidirectional cross-examination — STRICTLY FORBIDDEN to send a one-sided \`send_message\` to only one reviewer for spot-checking.`
}

/**
 * Build the `/ve run impl` startup `wait_agent` bounded-loop redline using SSOT timeout invariants.
 */
export function buildImplStartupWaitAgentRedline(): string {
  return `- MANDATORY \`wait_agent\` BOUNDED LOOP (STRICT): whenever any spawned subagent is still running, call \`wait_agent\` with single-call \`timeout_ms <= ${WAIT_MAX_TOKEN}\` ms (recommended \`${WAIT_REC_TOKEN}\` ms; STRICTLY FORBIDDEN to pass \`>= 60_000\` ms, especially \`300_000\` / \`600_000\` ms); when \`wait_agent\` returns \`{ timedOut: true }\`, keep looping \`wait_agent\` until all running subagents finish — NEVER exit the current turn prematurely.`
}

/**
 * Build the role System Prompt `wait_agent` bounded-loop redline using SSOT timeout invariants.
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
        `(?:R1[–-]R${MAX_ROUNDS - 1}|round < ${MAX_ROUNDS}|中间轮次)[\\s\\S]{0,260}`
        + `(?:零改码|零修改|zero edits)[\\s\\S]{0,500}(?:round === ${MAX_ROUNDS}|R${MAX_ROUNDS}|第\\s*${MAX_ROUNDS}\\s*轮)`,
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
    'packages/host/command-ve/src/seeds.ts',
    'packages/host/command-ve/src/schemas.ts',
    'packages/host/command-ve/src/types.ts',
    'packages/host/command-ve/src/next-commands.ts',
    'packages/host/command-ve/src/schemas/manifest.schema.json',
  ] as const,
} as const
