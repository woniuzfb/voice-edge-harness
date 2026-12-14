/**
 * Single-source-of-truth runtime enum arrays, allowed-key lists, minimal valid
 * artifact examples, and reusable remediation guidance for `@deepseek-ai/dsh-command-ve`.
 *
 * Pure leaf module: imports only compile-time types from `./types.ts` (zero cycles, zero I/O).
 *
 * @module @deepseek-ai/dsh-command-ve/validation-hints
 */

import type {
  BasisStatus,
  CandidateKind,
  ComparisonStatus,
  ComparisonVerdict,
  DecisionJournalStage,
  DraftStatus,
  DualReviewMode,
  DualReviewPhase,
  ExternalReviewAuditMode,
  ExternalReviewKind,
  ExternalReviewStopReason,
  FinalOutcome,
  ImplementationStatus,
  LessonOutcome,
  ReviewFindingStatus,
  ReviewSeverity,
  ReviewVerdict,
  RoleLessonRole,
  SubagentFailureToolName,
  VeDecisionKind,
  VerificationStatus,
  WorkflowStageId,
} from './types.ts'

/** Ordered canonical workflow stage identifiers enforced by `ve_check_artifacts`. */
export const WORKFLOW_STAGE_IDS: readonly WorkflowStageId[] = [
  'stage_0',
  'stage_1_milestone_a',
  'stage_2_milestone_b',
  'stage_3_pre_pass',
  'stage_4_compare',
  'stage_5_rework',
  'stage_6_finalize',
] as const

/** Allowed `dual_reviews[].phase` enum values. */
export const DUAL_REVIEW_PHASES: readonly DualReviewPhase[] = [
  'milestone_a',
  'stage_3_initial',
  'stage_3_fresh_pair',
  'stage_4_compare',
  'stage_5_rework',
  'post_finalize_rework',
] as const

/** Allowed `dual_reviews[].mode` enum values. */
export const DUAL_REVIEW_MODES: readonly DualReviewMode[] = [
  'swapped_focus',
  'small_scope_single_round',
] as const

/** Allowed `small_scope_exemption.kind` enum values. */
export const SMALL_SCOPE_EXEMPTION_KINDS: readonly ('doc' | 'code')[] = [
  'doc',
  'code',
] as const

/** Allowed `ProposalRecord.status` enum values. */
export const PROPOSAL_STATUSES: readonly ('unreviewed' | VeDecisionKind)[] = [
  'unreviewed',
  'merged_global',
  'local_only',
  'rejected',
  'deferred',
] as const

/** Allowed `RunManifest.lifecycle_state` enum values. */
export const LIFECYCLE_STATES: readonly ('active' | 'finalized')[] = [
  'active',
  'finalized',
] as const

/** Allowed `ManifestAppliedLesson.outcome` enum values. */
export const LESSON_OUTCOMES: readonly LessonOutcome[] = [
  'NOT_APPLICABLE',
  'EFFECTIVE',
  'INEFFECTIVE',
  'HARMFUL',
] as const

/** Allowed `VeDecisionKind` enum values. */
export const DECISION_KINDS: readonly VeDecisionKind[] = [
  'merged_global',
  'local_only',
  'rejected',
  'deferred',
] as const

/** Allowed terminal `ReviewedProposalEntry.decision` enum values. */
export const TERMINAL_DECISIONS: readonly Exclude<VeDecisionKind, 'deferred'>[] = [
  'merged_global',
  'local_only',
  'rejected',
] as const

/** Allowed `DecisionJournalEntry.stage` enum values. */
export const JOURNAL_STAGES: readonly DecisionJournalStage[] = [
  'started',
  'global_applied',
  'ledger_committed',
  'source_synced',
] as const

/** Allowed `DeferredProposalEntry.status` enum values. */
export const DEFERRED_STATUSES: readonly ('active' | 'resolved')[] = [
  'active',
  'resolved',
] as const

/** Allowed `DraftState.status` enum values. */
export const DRAFT_STATUSES: readonly DraftStatus[] = [
  'DRAFTING',
  'WAITING_USER',
  'EXTERNAL_REVIEW',
  'READY_TO_FREEZE',
  'FROZEN',
  'SUPERSEDED',
  'CLOSED',
] as const

/** Allowed `DraftState.basis_status` enum values. */
export const BASIS_STATUSES: readonly BasisStatus[] = [
  'FRESH',
  'BASIS_STALE',
] as const

/** Allowed `ExternalReviewRecord.target_state` enum values. */
export const TARGET_STATES: readonly ('DRAFT' | 'FROZEN')[] = [
  'DRAFT',
  'FROZEN',
] as const

/** Allowed `ExternalReviewRecord.verdict` enum values. */
export const REVIEW_VERDICTS: readonly ReviewVerdict[] = [
  'READY',
  'FIX_BEFORE_FREEZE',
  'SUPERSEDE_AND_REVISE',
  'PROMPT_HASH_MISMATCH',
] as const

/** Allowed `ReviewFinding.severity` enum values. */
export const REVIEW_SEVERITIES: readonly ReviewSeverity[] = [
  'P0',
  'P1',
  'P2',
] as const

/** Allowed `ReviewFinding.status` enum values. */
export const FINDING_STATUSES: readonly ReviewFindingStatus[] = [
  'OPEN',
  'ACCEPTED',
  'REJECTED',
  'DEFERRED',
  'FIXED',
  'NEEDS_RECONFIRM',
] as const

/** Allowed `RunManifest.status.implementation_status` enum values. */
export const IMPLEMENTATION_STATUSES: readonly ImplementationStatus[] = [
  'IN_PROGRESS',
  'TEAM_MODE_REQUIRED',
  'LOCAL_PASS',
  'BLOCKED',
  'HUMAN_DECISION_REQUIRED',
] as const

/** Terminal `implementation_status` enum values accepted by the state machine. */
export const TERMINAL_IMPLEMENTATION_STATUSES: readonly Exclude<ImplementationStatus, 'IN_PROGRESS'>[] = [
  'TEAM_MODE_REQUIRED',
  'LOCAL_PASS',
  'BLOCKED',
  'HUMAN_DECISION_REQUIRED',
] as const

/** Allowed `runtime_verification` / `ci_verification` enum values. */
export const VERIFICATION_STATUSES: readonly VerificationStatus[] = [
  'NOT_REQUESTED',
  'PENDING',
  'PASS',
  'FAIL',
] as const

/** Allowed `RunManifest.status.comparison_status` enum values. */
export const COMPARISON_STATUSES: readonly ComparisonStatus[] = [
  'NOT_RUN',
  'VALID',
  'BASE_MISMATCH',
  'EVIDENCE_UNAVAILABLE',
  'DEGRADED_FAILED',
  'DEGRADED_PROTOCOL_VIOLATION',
] as const

/** Allowed `ManifestComparison.verdict` enum values. */
export const COMPARISON_VERDICTS: readonly ComparisonVerdict[] = [
  'ADOPT_A',
  'ADOPT_B',
  'FUSE_BASE_A',
  'FUSE_BASE_B',
  'REWORK_REQUIRED',
  'SKIPPED',
] as const

/** Allowed `RunManifest.final_outcome` enum values. */
export const FINAL_OUTCOMES: readonly FinalOutcome[] = [
  'TEAM_MODE_REQUIRED',
  'BLOCKED',
  'HUMAN_DECISION_REQUIRED',
  'LOCAL_PASS_ONLY',
  'PASS',
  'FUSION_C_PASS',
  'PASS_WITH_BASE_MISMATCH',
  'PASS_WITHOUT_DEGRADED',
  'PASS_WITH_EVIDENCE_WAIVER',
  'FUSION_C_PASS_WITH_EVIDENCE_WAIVER',
] as const

/** Allowed `RunManifest.selected_candidate` enum values. */
export const CANDIDATE_KINDS: readonly CandidateKind[] = [
  'PENDING',
  'A',
  'B',
  "A'",
  "B'",
  'C',
] as const

/** Allowed concrete `selected_candidate` values when finalizing after verification. */
export const CONCRETE_CANDIDATE_KINDS: readonly Exclude<CandidateKind, 'PENDING'>[] = [
  'A',
  'B',
  "A'",
  "B'",
  'C',
] as const

/** Allowed `ExternalReviewRecord.audit_mode` enum values. */
export const AUDIT_MODES: readonly ExternalReviewAuditMode[] = [
  'revisable',
  'read_only',
] as const

/** Allowed `ExternalReviewRecord.review_kind` enum values. */
export const REVIEW_KINDS: readonly ExternalReviewKind[] = [
  'initial_dual',
  'rework_recheck',
  'fresh_pair',
  'read_only_dual',
] as const

/** Allowed `ExternalReviewRecord.stop_reason` enum values. */
export const STOP_REASONS: readonly ExternalReviewStopReason[] = [
  'converged_zero_defects',
  'terminal_round_recheck_closed',
  'max_rounds_reached',
  'human_architecture_decision',
  'basis_stale',
  'oscillation',
  'read_only_report',
  'user_intent_deviation',
] as const

/** Allowed `stop_reason` values when `audit_mode === 'revisable'` (derived from `STOP_REASONS`). */
export const REVISABLE_STOP_REASONS: readonly ExternalReviewStopReason[] = STOP_REASONS.filter(
  reason => reason !== 'read_only_report',
)

/** Allowed `stop_reason` values when `audit_mode === 'read_only'` (derived from `STOP_REASONS`). */
export const READ_ONLY_STOP_REASONS: readonly ExternalReviewStopReason[] = STOP_REASONS.filter(
  reason => reason !== 'oscillation' && reason !== 'terminal_round_recheck_closed',
)

/** Allowed escalation `stop_reason` values for revisable final handoff. */
export const REVISABLE_ESCALATION_STOP_REASONS: readonly ExternalReviewStopReason[] = [
  'max_rounds_reached',
  'human_architecture_decision',
  'basis_stale',
  'oscillation',
  'user_intent_deviation',
] as const

/** Allowed early-escalation `stop_reason` values when stopping before `max_rounds`. */
export const EARLY_ESCALATION_STOP_REASONS: readonly ExternalReviewStopReason[] = [
  'human_architecture_decision',
  'basis_stale',
  'oscillation',
  'user_intent_deviation',
] as const

/** Allowed Layer 2 role-autonomous lesson directory names under `.memory/ve/roles/`. */
export const ROLE_LESSON_ROLES: readonly RoleLessonRole[] = [
  'foreman',
  'impl-lead',
  'audit-lead',
] as const

/** Allowed filenames inside `.memory/ve/roles/<role>/`. */
export const ROLE_LESSON_ALLOWED_FILE_LIST: readonly string[] = [
  'lessons.md',
  'ARCHIVE.md',
] as const

/** Allowed keys for each `applied_lessons[]` entry. */
export const LESSON_ALLOWED_KEY_LIST: readonly string[] = [
  'namespaced_id',
  'ring',
  'origin_sha256',
  'outcome',
] as const

/** Allowed keys for `manifest.json -> status`. */
export const MANIFEST_STATUS_ALLOWED_KEY_LIST: readonly string[] = [
  'implementation_status',
  'runtime_verification',
  'ci_verification',
  'comparison_status',
] as const

/** Allowed keys for each `dual_reviews[]` entry. */
export const DUAL_REVIEW_ALLOWED_KEY_LIST: readonly string[] = [
  'review_round_id',
  'phase',
  'round',
  'reviewer_a',
  'reviewer_b',
  'focus_a',
  'focus_b',
  'mode',
  'swapped_focus_completed',
  'small_scope_exemption',
  'is_fresh_pair',
  'p0_count',
  'p1_count',
  'p2_count',
  'cross_exam_completed',
  'report_ref',
  'triggered_code_change',
  'initial_p0_count',
  'initial_p1_count',
  'initial_p2_count',
] as const

/** Allowed keys for `small_scope_exemption`. */
export const SMALL_SCOPE_EXEMPTION_ALLOWED_KEY_LIST: readonly string[] = [
  'kind',
  'touches_arch_or_state_machine',
  'touches_security_or_schema',
  'changed_files',
  'changed_lines',
  'target_doc_total_lines',
  'evidence_ref',
] as const

/** Allowed keys for each `stage_gates[]` entry. */
export const STAGE_GATE_ALLOWED_KEY_LIST: readonly string[] = [
  'stage',
  'passed',
  'checked_at',
  'required_artifacts',
  'dual_review_ids',
] as const

/** Allowed `subagent_failure_guard.events[].tool_name` enum values. */
export const SUBAGENT_FAILURE_TOOL_NAMES: readonly SubagentFailureToolName[] = [
  'subagent',
  'subagent_fork',
  'send_message',
  'wait_agent',
] as const

/** Allowed keys for `manifest.json -> subagent_failure_guard`. */
export const SUBAGENT_FAILURE_GUARD_ALLOWED_KEY_LIST: readonly string[] = [
  'consecutive_failures',
  'threshold',
  'tripped',
  'halted_at_stage',
  'progress_reported_to_user',
  'last_error',
  'events',
] as const

/** Allowed keys for each `subagent_failure_guard.events[]` entry. */
export const SUBAGENT_FAILURE_EVENT_ALLOWED_KEY_LIST: readonly string[] = [
  'occurred_at',
  'stage',
  'agent_role',
  'tool_name',
  'error_summary',
] as const

/** Allowed top-level keys for `manifest.json`. */
export const MANIFEST_ALLOWED_KEY_LIST: readonly string[] = [
  'schema_version',
  'run_id',
  'repo_root',
  'draft_id',
  'task_prompt',
  'task_prompt_sha256',
  'lifecycle_state',
  'status',
  'final_outcome',
  'selected_candidate',
  'selected_attempt_id',
  'evidence_waiver_signed',
  'base_head',
  'stage0_tmp_dir',
  'base_tree_hash_algorithm',
  'base_a_tree_manifest_sha256',
  'base_b_tree_manifest_sha256',
  'frozen_contracts',
  'runtime_meta',
  'attempts',
  'comparisons',
  'verifications',
  'applied_lessons',
  'new_proposal_ids',
  'dual_reviews',
  'stage_gates',
  'subagent_failure_guard',
] as const

/** Allowed keys for new-protocol `ExternalReviewRecord` JSON files. */
export const EXTERNAL_REVIEW_NEW_PROTOCOL_ALLOWED_KEY_LIST: readonly string[] = [
  'review_id',
  'draft_id',
  'target_state',
  'prompt_sha256',
  'start_sha256_verified',
  'end_sha256_verified',
  'verdict',
  'findings',
  'audit_batch_id',
  'audit_mode',
  'round',
  'max_rounds',
  'review_kind',
  'stop_reason',
  'is_final_handoff',
] as const

/**
 * Format a canonical list of allowed enum values into a single-line clause.
 *
 * @param values - Ordered allowed enum strings.
 * @returns Single-line `Allowed: v1 | v2 | ... .` string.
 */
export function formatAllowedValues(values: readonly string[]): string {
  return `Allowed: ${values.join(' | ')}.`
}

/**
 * Format a canonical list of allowed object property keys into a single-line clause.
 *
 * @param keys - Ordered allowed property keys.
 * @returns Single-line `Allowed keys: k1, k2, ... .` string.
 */
export function formatAllowedKeys(keys: readonly string[]): string {
  return `Allowed keys: ${keys.join(', ')}.`
}

/** Artifact categories that carry a canonical minimal valid example. */
export type MinimalExampleArtifactType =
  | 'run_manifest'
  | 'draft_state'
  | 'external_review'
  | 'lesson_stats'
  | 'proposal_queue'
  | 'role_lessons'

/** Structured minimal valid example entry rendered in failure reports. */
export interface MinimalArtifactExample {
  /** Human-readable artifact heading. */
  readonly label: string
  /** Compact minimal valid JSON, JSONL, or directory structure snippet. */
  readonly example: string
}

const ZERO_SHA256 = '0'.repeat(64)

/** Minimal valid examples indexed by artifact type (rendered at most once per report). */
export const MINIMAL_ARTIFACT_EXAMPLES: Readonly<Record<MinimalExampleArtifactType, MinimalArtifactExample>> = {
  run_manifest: {
    label: 'manifest.json (RunManifest Schema v2)',
    example: JSON.stringify(
      {
        schema_version: 2,
        run_id: '<run_id>',
        repo_root: '/abs/path/to/repo',
        draft_id: '<draft_id>',
        task_prompt: '.memory/prompt/<draft_id>.md',
        task_prompt_sha256: ZERO_SHA256,
        lifecycle_state: 'active',
        status: {
          implementation_status: 'IN_PROGRESS',
          runtime_verification: 'NOT_REQUESTED',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'NOT_RUN',
        },
        final_outcome: 'LOCAL_PASS_ONLY',
        selected_candidate: 'PENDING',
        selected_attempt_id: null,
        base_head: '0000000',
        stage0_tmp_dir: '/tmp/ve-stage0',
        base_tree_hash_algorithm: 'sha256-sorted-relpath-type-mode-hash',
        base_a_tree_manifest_sha256: ZERO_SHA256,
        base_b_tree_manifest_sha256: null,
        frozen_contracts: {},
        runtime_meta: {},
        attempts: [],
        comparisons: [],
        verifications: [],
        applied_lessons: [],
        new_proposal_ids: [],
      },
      null,
      2,
    ),
  },
  draft_state: {
    label: 'state.json (DraftState Schema v2)',
    example: JSON.stringify(
      {
        schema_version: 2,
        draft_id: '<draft_id>',
        task_slug: 'task_slug',
        status: 'DRAFTING',
        basis_status: 'FRESH',
        revision: 1,
        current_version_file: 'versions/v001.md',
        current_version_sha256: ZERO_SHA256,
        requirement: 'Task requirement summary',
        requirement_sha256: ZERO_SHA256,
        attachment_hashes: [],
        frozen_basis_hashes: {},
        basis_override_ack: null,
        effective_lessons_sha256: ZERO_SHA256,
        template_sha256: ZERO_SHA256,
        open_blockers: [],
        head_sha: null,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        frozen_export_path: null,
        frozen_at: null,
        superseded_by: null,
        archived_export_path: null,
        parent_draft_id: null,
      },
      null,
      2,
    ),
  },
  external_review: {
    label: 'reviews/<review_id>.json (ExternalReviewRecord)',
    example: JSON.stringify(
      {
        review_id: 'rev-20260101-0000-r1',
        draft_id: '<draft_id>',
        target_state: 'DRAFT',
        prompt_sha256: ZERO_SHA256,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-20260101-0000',
        audit_mode: 'revisable',
        round: 1,
        max_rounds: 3,
        review_kind: 'initial_dual',
        is_final_handoff: true,
        findings: [],
      },
      null,
      2,
    ),
  },
  lesson_stats: {
    label: '03-lessons.stats.json (LessonStatsFile Schema v2)',
    example: JSON.stringify(
      {
        schema_version: 2,
        aggregated_run_ids: [],
        lessons: {
          'repo:L-001': {
            hits: 1,
            last_used: '2026-01-01T00:00:00.000Z',
            ineffective_streak: 0,
            retirement_candidate: false,
          },
        },
      },
      null,
      2,
    ),
  },
  proposal_queue: {
    label: 'pending_global_backprop.jsonl (one ProposalRecord JSON object per line)',
    example: JSON.stringify({
      prop_id: 'PROP-01',
      run_id: '<run_id>',
      target_file: '03-lessons.md',
      summary: 'Concise lesson summary',
      patch: '- Actionable lesson patch',
      status: 'unreviewed',
    }),
  },
  role_lessons: {
    label: '.memory/ve/roles/ (allowed layout & v1 cross-session Layer 2 lesson entry)',
    example:
      '.memory/ve/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md} (header: <!-- ve-layer2-peer-review: v1 -->; new/edited in current session: - [待同行判定: <run_id>] <lesson>; approved by next independent same-role session: - [同行判定通过: <reviewer> @ YYYY-MM-DD] <lesson>)',
  },
} as const

/**
 * Shared path-free remediation hints for `artifacts.ts` so repeated issues across
 * one or multiple files collapse cleanly in Layer 2 deduplication.
 */
export const ARTIFACT_SHARED_HINTS = {
  manifestMissingClean:
    'Write a valid Schema v2 manifest.json at the expected path (integer schema_version=2, nested status object, no unknown keys) and re-run ve_check_artifacts.',
  manifestPathSafety:
    'Replace the path with a regular UTF-8 JSON file (no symlinks or directories) conforming to RunManifest Schema v2.',
  reportPathSafety:
    'Ensure .memory/report/<run_id>/ is a real directory containing readable regular UTF-8 Markdown report files (<= 1 MiB; no symlinks or directories masquerading as report files).',
  manifestInvalidJson:
    'Repair JSON syntax (valid double-quoted keys, no trailing commas or comments) and re-run ve_check_artifacts.',
  manifestSchemaInvalid:
    'Fix the reported RunManifest Schema v2 field types, enum values, or unexpected keys (see Minimal Valid Example below) and re-run ve_check_artifacts.',
  manifestStateMachineInvalid:
    'Align status dimensions, comparisons[].verdict/evidence_gap, selected_candidate, and final_outcome with the VE state machine and re-run ve_check_artifacts.',
  dualReviewSwapMissing:
    'Unless a verified Fail-Closed small-scope single-round exemption applies, dispatch Pass 1 via concurrent subagent calls with ONLY each reviewer\'s single Pass 1 Focus (strictly forbidden to merge, embed, or preview Pass 2), collect both Pass 1 reports via wait_agent (timeout_ms <= 45_000 ms), then concurrently call send_message to dispatch Pass 2 (swapped single Focus) in a separate round before recording swapped_focus_completed: true.',
  dualReviewCrossExamMissing:
    'Whenever either reviewer reports any P0/P1/P2 defect or any disagreement/open question exists, concurrently call send_message to BOTH reviewer A and reviewer B exchanging each other\'s complete findings list for bidirectional cross-examination (strictly forbidden to send a one-sided spot-check message to only one reviewer) before recording cross_exam_completed: true.',
  dualReviewReportInvalid:
    'Write a non-empty regular review report inside .memory/report/<run_id>/ or .memory/DEGRADED_REVIEW/<run_id>/ and point report_ref to it.',
  stageGateArtifactInvalid:
    'Ensure every required_artifacts path is a non-empty regular file inside .memory/report/<run_id>/ or .memory/DEGRADED_REVIEW/<run_id>/.',
  stageGateArtifactMissing:
    'Create the missing non-empty regular artifact file inside .memory/report/<run_id>/ or .memory/DEGRADED_REVIEW/<run_id>/ before passing the stage gate.',
  subagentFailureHaltInconsistent:
    'Restore subagent_failure_guard (tripped=true, halted_at_stage, consecutive_failures >= threshold, events[]) and keep lifecycle_state="active" with final_outcome="BLOCKED" whenever halt artifacts or standalone VE_SUBAGENT_HALT:TRIPPED markers exist.',
  subagentFailureHaltFinalizeForbidden:
    'Do not finalize a run after consecutive subagent failures trip the circuit breaker; keep lifecycle_state="active", set final_outcome="BLOCKED", and report progress and consecutive errors to the user.',
  subagentFailureHaltOutcomeForbidden:
    'While subagent_failure_guard is tripped, keep lifecycle_state="active", final_outcome="BLOCKED", and status.implementation_status as "IN_PROGRESS" or "BLOCKED".',
  subagentFailureHaltStageSkip:
    'Halt in place at halted_at_stage without advancing stage_gates[] past halted_at_stage or marking halted_at_stage as passed=true while subagent_failure_guard is tripped.',
  subagentFailureHaltForgedReport:
    'Remove any canonical stage report written past halted_at_stage and halt in place after reporting progress and consecutive subagent errors to the user.',
  stageGateMissingRequiredArtifact:
    'Write the required terminal canonical report (03_team_final_pass.md for non-C PASS*, 05_fusion_c_pass.md for FUSION_C_PASS*) with substantive content before finalizing.',
  stageGateForbiddenArtifactForOutcome:
    'Remove forbidden PASS reports (03_team_final_pass.md / 05_fusion_c_pass.md) when final_outcome is BLOCKED or TEAM_MODE_REQUIRED.',
  reportSubstantiveStructureInvalid:
    'Populate the stage/review report with substantive Markdown content (meeting minimum byte size, at least one ATX heading, at least 3 non-empty lines, and >= 80 substantive characters after stripping placeholders/symbols).',
  stageGateProgressedAfterFailure:
    'Do not record later stage_gates[] entries after a failed predecessor stage gate; resolve and re-pass the failed stage first.',
  manifestSelectedAttemptMismatch:
    'Set selected_attempt_id to a valid attempts[].attempt_id whose candidate matches selected_candidate.',
  manifestFusionCAttemptMissing:
    'Record a candidate="C" attempt in manifest.json -> attempts[] before finalizing as FUSION_C_PASS*.',
  proposalPathSafety:
    'Ensure pending_global_backprop.jsonl is a regular UTF-8 JSONL file (no symlinks or directories) inside the repository.',
  proposalInvalidJsonl:
    'Repair each malformed JSONL line to a single-line JSON object matching ProposalRecord (required: prop_id, run_id, target_file, summary, patch, status) and re-run ve_check_artifacts.',
  lessonStatsPathSafety:
    'Ensure 03-lessons.stats.json is a regular UTF-8 JSON file (no symlinks or directories) inside the repository.',
  lessonStatsInvalidJson:
    'Repair JSON syntax in 03-lessons.stats.json and re-run ve_check_artifacts.',
  lessonStatsSchemaInvalid:
    'Update 03-lessons.stats.json to match LessonStatsFile v2 (schema_version=2, aggregated_run_ids: string[], lessons: Record<string, {hits, last_used, ineffective_streak, retirement_candidate}>) and re-run ve_check_artifacts.',
  strayBackupSymlink:
    'Remove the symlink backup file from .memory/ve/ root; store backups strictly as regular files inside .memory/ve/history/.',
  strayBackupFile:
    'Move the .bak file into .memory/ve/history/ or remove it after verifying .memory/ve/03-lessons.md is intact.',
  roleLessonsUnsafeDirEntry:
    'Remove symlinks and non-directory files under .memory/ve/roles/; keep only foreman/, impl-lead/, and audit-lead/ directories.',
  roleLessonsUnknownRole:
    'Remove or rename unknown subdirectories under .memory/ve/roles/ so only foreman/, impl-lead/, and audit-lead/ exist.',
  roleLessonsUnsafeFile:
    'Replace symlinks or subdirectories inside .memory/ve/roles/<role>/ with regular UTF-8 Markdown files (lessons.md or ARCHIVE.md).',
  roleLessonsUnexpectedFile:
    'Remove or move unexpected files out of .memory/ve/roles/<role>/; keep only lessons.md and ARCHIVE.md.',
  roleLessonsOversized:
    'Back up .memory/ve/roles/<role>/lessons.md to .memory/ve/history/, archive older entries into .memory/ve/roles/<role>/ARCHIVE.md, and keep active lessons.md <= 10 KiB.',
  roleLessonsUnreviewed:
    'Do not leave untagged bare lesson entries in active lessons.md: mark new/edited entries in the current session with [待同行判定] (or [待同行判定: <run_id>], NEVER self-sign [同行判定通过] and NEVER spawn a same-session peer-review subagent) for the next independent same-role session to judge at STARTUP GATE, or back up to .memory/ve/history/ and remove them.',
  roleLessonsInvalidStatus:
    'Back up .memory/ve/roles/<role>/lessons.md to .memory/ve/history/ and remove/archive rejected, draft, or invalid-status entries from active lessons.md.',
  roleLessonsRedlineConflict:
    'CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md: back up .memory/ve/roles/<role>/lessons.md to .memory/ve/history/ and delete/archive the conflicting entry immediately.',
  draftStateMissing:
    'Restore or create state.json conforming to DraftState Schema v2 inside the draft directory and re-run ve_check_artifacts.',
  draftStatePathSafety:
    'Replace the path with a regular UTF-8 JSON state.json file (no symlinks or directories).',
  draftStateInvalidJson:
    'Repair JSON syntax in state.json and re-run ve_check_artifacts.',
  draftStateSchemaInvalid:
    'Update state.json to satisfy DraftState Schema v2 (see Minimal Valid Example below) and re-run ve_check_artifacts.',
  externalReviewDirPathSafety:
    'Ensure the draft reviews/ path is a real directory (not a symlink or regular file).',
  externalReviewPathSafety:
    'Ensure each reviews/*.json entry is a regular UTF-8 JSON file (no symlinks or directories).',
  externalReviewInvalidJson:
    'Repair JSON syntax in the external review file and re-run ve_check_artifacts.',
  externalReviewSchemaInvalid:
    'Update the review JSON to match ExternalReviewRecord (see Minimal Valid Example below) and re-run ve_check_artifacts.',
  externalReviewBatchInvalid:
    'Fix the cross-round audit batch invariant violation (consistent audit_mode/max_rounds, unique rounds <= max_rounds, fresh_pair closure after defects, terminal round recheck closure READY via terminal_round_recheck_closed when all defects are closed, no post-convergence rounds, valid escalation stop_reason) and re-run ve_check_artifacts.',
} as const

/** Failure categories recognized by `formatDraftGateFailures`. */
export type DraftGateFailureCategory =
  | 'invalid_draft_id'
  | 'draft_not_found'
  | 'invalid_draft_state'
  | 'terminal_status'
  | 'execution_guard_copy_paste'
  | 'execution_guard_frozen_proof'
  | 'execution_guard_summary'
  | 'gate_1_placeholders'
  | 'gate_2_open_blockers'
  | 'gate_3_review_schema'
  | 'gate_3_review_batch'
  | 'gate_3_review_hash'
  | 'gate_3_review_findings'
  | 'gate_4_missing_sections'
  | 'gate_5_hashes'
  | 'gate_6_version_missing'
  | 'gate_6_hash_mismatch'
  | 'gate_7_basis_stale'

/** Static deduplicated remediation instructions for draft gate / `/ve freeze` failures. */
export const DRAFT_GATE_FIXES: Readonly<Record<DraftGateFailureCategory, string>> = {
  invalid_draft_id:
    'Invalid draft_id: pass a single safe identifier starting with an alphanumeric character using only letters, digits, ".", "_", or "-" (no ".." or path separators), e.g. `2026-12-09_1200_my_task`.',
  draft_not_found:
    'Draft not found: run `/ve status` to list existing drafts under `.memory/foreman/drafts/` or create a new draft with `/ve task <requirement>`.',
  invalid_draft_state:
    'Invalid draft state: repair `.memory/foreman/drafts/<draft_id>/state.json` to valid JSON matching DraftState Schema v2 (see Minimal Valid Example below) and re-run `ve_check_draft`.',
  terminal_status:
    'Terminal draft status: FROZEN, SUPERSEDED, and CLOSED drafts cannot be re-checked or re-frozen. For a FROZEN draft, run `/ve resume <draft_id> [instruction]` to archive and derive a new mutable draft.',
  execution_guard_copy_paste:
    'Draft execution guard (copy-paste header): write a new immutable `versions/v(NNN+1).md` replacing top-level copy-paste headings (e.g. `可直接复制使用的 Prompt`) with `## 一、Team Lead 执行任务契约` and sync `state.json`.',
  execution_guard_frozen_proof:
    'Draft execution guard (VE_FROZEN_PROOF): write a new immutable `versions/v(NNN+1).md` removing raw `<!-- VE_FROZEN_PROOF:BEGIN/END -->` markers from draft prose (only `/ve freeze` injects them) and sync `state.json`.',
  execution_guard_summary:
    'Draft execution guard (design summary): ensure the trailing `## 二、本版 Prompt 设计要点摘要` section is non-empty, contains no `VE_FROZEN_PROOF` markers, and has no top-level `#` ATX headings outside closed code fences.',
  gate_1_placeholders:
    'Gate 1 (placeholders): write a new immutable `versions/v(NNN+1).md` resolving every reported `<...>` hit — (1) if it is an unfilled template slot, replace it with concrete repo-verified details or remove it; (2) if it is a legitimate code example, parameter syntax, or literal text, wrap it in backtick inline code / a fenced code block or escape it as `\\<...>` — then update `state.json` (`revision`, `current_version_file`, `current_version_sha256`) and re-run `ve_check_draft`.',
  gate_2_open_blockers:
    'Gate 2 (open blockers): resolve every item in `state.json -> open_blockers` (obtaining user decisions where required), record the resolution in a new `versions/v(NNN+1).md`, clear `open_blockers: []`, and re-run `ve_check_draft`.',
  gate_3_review_schema:
    'Gate 3 (review JSON/schema): repair the invalid `reviews/*.json` file to match `ExternalReviewRecord` (see Minimal Valid Example below; do not overwrite completed historical rounds) and re-run `ve_check_draft`.',
  gate_3_review_batch:
    'Gate 3 (audit batch invariants): fix the cross-round `audit_batch_id` violation (consistent `audit_mode`/`max_rounds`, unique rounds `<= max_rounds`, `fresh_pair` closure after defects, terminal round recheck closure `READY` via `terminal_round_recheck_closed` when all defects are closed, no post-convergence rounds, valid escalation `stop_reason`).',
  gate_3_review_hash:
    'Gate 3 (review hash verification): re-audit the current `versions/vNNN.md` and persist a new review JSON with matching `prompt_sha256`, `start_sha256_verified: true`, `end_sha256_verified: true`, and non-mismatch `verdict`.',
  gate_3_review_findings:
    'Gate 3 (blocking findings): address every `OPEN`/`ACCEPTED`/`DEFERRED` P0/P1 finding and any `NEEDS_RECONFIRM` finding in a new immutable `versions/v(NNN+1).md`, update `state.json`, and persist a clean `verdict: "READY"` review bound to the new version hash.',
  gate_4_missing_sections:
    'Gate 4 (required sections): write a new immutable `versions/v(NNN+1).md` with structured headings covering all 5 required sections (`目标 / Goals`, `非目标 / Non-Goals`, `白名单 / Whitelist`, `Oracle`, `DoD / 验收`) and sync `state.json`.',
  gate_5_hashes:
    'Gate 5 (basis/template hashes): populate valid 64-char lowercase hex SHA-256 values for `effective_lessons_sha256` and `template_sha256` in `state.json` and re-run `ve_check_draft`.',
  gate_6_version_missing:
    'Gate 6 (missing version file): restore the missing `versions/vNNN.md` file or point `state.json -> current_version_file` and `current_version_sha256` to the latest existing immutable version.',
  gate_6_hash_mismatch:
    'Gate 6 (content hash mismatch): compute the SHA-256 of the non-empty current version file (or run `/ve resume <draft_id>` to ingest manual edits into a new immutable version) and sync `state.json -> current_version_sha256`.',
  gate_7_basis_stale:
    'Gate 7 (BASIS_STALE): run `/ve resume <draft_id>` to rebase §2–§4 onto the latest VE basis (preserving §0/§1), refresh `frozen_basis_hashes` and `basis_status: "FRESH"` in `state.json` (never fabricate `basis_override_ack` without explicit user confirmation), then re-run `ve_check_draft`.',
} as const
