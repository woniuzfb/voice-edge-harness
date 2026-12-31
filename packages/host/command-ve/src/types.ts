/**
 * Shared TypeScript interfaces and domain types for the `/ve` command plugin.
 *
 * @module @deepseek-ai/dsh-command-ve/types
 */

/** Named subcommands supported by `/ve`. */
export type VeSubcommandName =
  | 'task'
  | 'resume'
  | 'audit'
  | 'check'
  | 'close'
  | 'freeze'
  | 'review'
  | 'decide'
  | 'status'
  | 'run'

/** Allowed proposal decision kinds for `/ve decide`. */
export type VeDecisionKind = 'merged_global' | 'local_only' | 'rejected' | 'deferred'

/** Allowed target modes for `/ve run <impl|audit>`. */
export type VeRunMode = 'impl' | 'audit'

/** Parsed representation of any `/ve` invocation (bare + 10 named subcommands). */
export type ParsedVeCommand =
  | { readonly kind: 'bare' }
  | { readonly kind: 'task'; readonly requirement?: string }
  | { readonly kind: 'resume'; readonly draftId: string; readonly instruction?: string }
  | {
    readonly kind: 'audit'
    readonly draftId: string
    readonly readOnly: boolean
    readonly maxRounds: number
  }
  | { readonly kind: 'check'; readonly draftId: string }
  | { readonly kind: 'close'; readonly draftId: string }
  | { readonly kind: 'freeze'; readonly draftId: string }
  | { readonly kind: 'run'; readonly mode: 'impl'; readonly draftId: string }
  | {
    readonly kind: 'run'
    readonly mode: 'audit'
    readonly draftId: string
    readonly readOnly: boolean
    readonly maxRounds: number
  }
  | { readonly kind: 'review'; readonly includeDeferred: boolean }
  | {
    readonly kind: 'decide'
    readonly propId: string
    readonly decision: VeDecisionKind
    readonly nextReviewAt?: string
    readonly note?: string
  }
  | { readonly kind: 'status' }

/** Result of parsing a `/ve` invocation string and attachment guard. */
export type VeCliParseResult =
  | { readonly ok: true; readonly command: ParsedVeCommand }
  | { readonly ok: false; readonly error: string }

/** File change operation recorded in a run manifest attempt. */
export type ChangeOp = 'add' | 'modify' | 'delete'

/** Filesystem entry kind recorded in a run manifest attempt. */
export type ChangeEntryType = 'file' | 'symlink'

/** One file or symlink change entry inside `manifest.json -> attempts[].changes[]`. */
export interface ManifestChange {
  /** Change operation kind. */
  readonly op: ChangeOp
  /** Repository-relative POSIX path. */
  readonly path: string
  /** Filesystem entry type. */
  readonly entry_type: ChangeEntryType
  /** Four-digit octal file mode string (e.g. `0644`). */
  readonly mode: string
  /** Payload size in bytes. */
  readonly size_bytes: number
  /** Base SHA-256 hash prior to modification, if any. */
  readonly base_sha256?: string | null
  /** Expected SHA-256 hash of file contents or symlink target string. */
  readonly sha256: string
  /** Target path when `entry_type === 'symlink'`. */
  readonly symlink_target?: string
}

/** Result of validating a relative path, symlink, or payload against root constraints. */
export type PathValidationResult =
  | { readonly valid: true; readonly normalizedPath: string }
  | { readonly valid: false; readonly reason: string }

/** Orthogonal implementation status dimension in `manifest.json`. */
export type ImplementationStatus =
  | 'IN_PROGRESS'
  | 'TEAM_MODE_REQUIRED'
  | 'LOCAL_PASS'
  | 'BLOCKED'
  | 'HUMAN_DECISION_REQUIRED'

/** Orthogonal runtime or CI verification status dimension in `manifest.json`. */
export type VerificationStatus = 'NOT_REQUESTED' | 'PENDING' | 'PASS' | 'FAIL'

/** Orthogonal comparison status dimension in `manifest.json`. */
export type ComparisonStatus =
  | 'NOT_RUN'
  | 'VALID'
  | 'BASE_MISMATCH'
  | 'EVIDENCE_UNAVAILABLE'
  | 'DEGRADED_FAILED'
  | 'DEGRADED_PROTOCOL_VIOLATION'

/** Root-cause verifiability tag recorded on comparison records. */
export type RootCauseVerifiability = 'VERIFIED' | 'ROOT_CAUSE_UNVERIFIABLE'

/** Comparison verdict recorded in `manifest.json -> comparisons[]`. */
export type ComparisonVerdict =
  | 'ADOPT_A'
  | 'ADOPT_B'
  | 'FUSE_BASE_A'
  | 'FUSE_BASE_B'
  | 'REWORK_REQUIRED'
  | 'SKIPPED'

/** Candidate identifier in `manifest.json`. */
export type CandidateKind = 'PENDING' | 'A' | 'B' | "A'" | "B'" | 'C'

/** Complete set of 10 deterministic terminal outcomes. */
export type FinalOutcome =
  | 'TEAM_MODE_REQUIRED'
  | 'BLOCKED'
  | 'HUMAN_DECISION_REQUIRED'
  | 'LOCAL_PASS_ONLY'
  | 'PASS'
  | 'FUSION_C_PASS'
  | 'PASS_WITH_BASE_MISMATCH'
  | 'PASS_WITHOUT_DEGRADED'
  | 'PASS_WITH_EVIDENCE_WAIVER'
  | 'FUSION_C_PASS_WITH_EVIDENCE_WAIVER'

/** Four-state lesson evaluation outcome recorded in Stage 6A. */
export type LessonOutcome = 'NOT_APPLICABLE' | 'EFFECTIVE' | 'INEFFECTIVE' | 'HARMFUL'

/** One implementation attempt tracked in `manifest.json -> attempts[]`. */
export interface ManifestAttempt {
  /** Unique attempt identifier (e.g. `att-a1`). */
  readonly attempt_id: string
  /** Candidate label for this attempt. */
  readonly candidate: Exclude<CandidateKind, 'PENDING'>
  /** Parent attempt identifier when derived from a previous attempt. */
  readonly parent_attempt_id: string | null
  /** Deterministic tree SHA-256 hash of this attempt. */
  readonly tree_sha256: string
  /** Pre-pass report path, if generated. */
  readonly pre_pass_report: string | null
  /** Recorded file changes in this attempt. */
  readonly changes: readonly ManifestChange[]
}

/** One comparison record tracked in `manifest.json -> comparisons[]`. */
export interface ManifestComparison {
  /** Unique comparison identifier (e.g. `cmp-1`). */
  readonly comparison_id: string
  /** Team A attempt identifier bound to this comparison. */
  readonly a_attempt_id: string
  /** Degraded B attempt identifier bound to this comparison, if available. */
  readonly b_attempt_id: string | null
  /** Comparison status. */
  readonly status: Exclude<ComparisonStatus, 'NOT_RUN'>
  /** Whether root cause could be verified against frozen evidence. */
  readonly root_cause_verifiability: RootCauseVerifiability
  /** Whether a required accident evidence gap remains. */
  readonly evidence_gap: boolean
  /** Five-way verdict or `SKIPPED`. */
  readonly verdict: ComparisonVerdict
  /** Report filename, if written. */
  readonly report_path: string | null
}

/** One verification record tracked in `manifest.json -> verifications[]`. */
export interface ManifestVerification {
  /** Unique verification identifier. */
  readonly verification_id: string
  /** Exact attempt identifier verified. */
  readonly attempt_id: string
  /** Verification channel kind. */
  readonly kind: 'runtime' | 'ci'
  /** Verification result. */
  readonly result: 'PASS' | 'FAIL'
  /** Reference to verification evidence. */
  readonly evidence_ref: string
  /** ISO-8601 timestamp. */
  readonly timestamp: string
}

/** One applied lesson record tracked in `manifest.json -> applied_lessons[]`. */
export interface ManifestAppliedLesson {
  /** Namespaced lesson identifier (`global:...` or `repo:...`). */
  readonly namespaced_id: string
  /** Workflow ring identifier (e.g. `01`, `02`). */
  readonly ring: string
  /** Origin content SHA-256 hash. */
  readonly origin_sha256: string
  /** Stage 6A evaluation outcome. */
  readonly outcome: LessonOutcome
}

/** Workflow stage identifier enforced by stage-level artifact gates. */
export type WorkflowStageId =
  | 'stage_0'
  | 'stage_1_milestone_a'
  | 'stage_2_milestone_b'
  | 'stage_3_pre_pass'
  | 'stage_4_compare'
  | 'stage_5_rework'
  | 'stage_6_finalize'

/** Dual-review phase recorded in `manifest.json -> dual_reviews[]`. */
export type DualReviewPhase =
  | 'milestone_a'
  | 'stage_3'
  | 'stage_4_compare'
  | 'stage_5_rework'
  | 'post_finalize_rework'

/** Dual-review execution mode recorded in `manifest.json -> dual_reviews[]`. */
export type DualReviewMode = 'swapped_focus' | 'small_scope_single_round'

/** Quantitative Fail-Closed exemption evidence for `small_scope_single_round` dual reviews. */
export interface SmallScopeExemptionEvidence {
  /** Scope kind (`'doc'` for document phases, `'code'` for code phases). */
  readonly kind: 'doc' | 'code'
  /** Whether the change touches architecture or state machines (must be `false`). */
  readonly touches_arch_or_state_machine: boolean
  /** Whether the change touches security or schema contracts (must be `false`). */
  readonly touches_security_or_schema: boolean
  /** Changed file count when `kind === 'code'` (must be `<= 3`). */
  readonly changed_files?: number
  /** Changed line count when `kind === 'code'` (must be `<= 150`). */
  readonly changed_lines?: number
  /** Target document total line count when `kind === 'doc'` (must be `<= 120`). */
  readonly target_doc_total_lines?: number
  /** Repository-relative path to the target document when `kind === 'doc'`. */
  readonly evidence_ref?: string
}

/** One dual-review round record in `manifest.json -> dual_reviews[]`. */
export interface ManifestDualReviewRecord {
  /** Unique identifier for this dual-review round. */
  readonly review_round_id: string
  /** Workflow phase audited in this round. */
  readonly phase: DualReviewPhase
  /** Positive 1-based round number within this phase (or within `rework_batch` for rework phases). */
  readonly round: number
  /**
   * Optional positive 1-based rework batch index (`>= 1`, allowed only for
   * `stage_5_rework` and `post_finalize_rework`; defaults to batch `1` when omitted).
   */
  readonly rework_batch?: number
  /** Identifier of reviewer A (must differ from `reviewer_b`). */
  readonly reviewer_a: string
  /** Identifier of reviewer B (must differ from `reviewer_a`). */
  readonly reviewer_b: string
  /** Primary focus of reviewer A (must differ from `focus_b`). */
  readonly focus_a: string
  /** Primary focus of reviewer B (must differ from `focus_a`). */
  readonly focus_b: string
  /** Review mode (`'swapped_focus'` or `'small_scope_single_round'`). */
  readonly mode: DualReviewMode
  /** Whether mandatory swapped-focus blind review completed. */
  readonly swapped_focus_completed: boolean
  /** Quantitative exemption evidence when `mode === 'small_scope_single_round'`, else `null`. */
  readonly small_scope_exemption: SmallScopeExemptionEvidence | null
  /** Count of confirmed P0 findings in this round. */
  readonly p0_count: number
  /** Count of confirmed P1 findings in this round. */
  readonly p1_count: number
  /** Count of confirmed P2 findings in this round. */
  readonly p2_count: number
  /** Whether cross-examination completed (mandatory when `p0 + p1 + p2 > 0`). */
  readonly cross_exam_completed: boolean
  /** Relative path to the non-empty review report under `.memory/ve/runs/<run_id>/`. */
  readonly report_ref: string
  /** Whether this dual-review round triggered any code/test/doc modification (`false` = clean first-pass convergence). */
  readonly triggered_code_change?: boolean
  /** Optional count of confirmed P0 findings detected on initial blind pass before fixes. */
  readonly initial_p0_count?: number
  /** Optional count of confirmed P1 findings detected on initial blind pass before fixes. */
  readonly initial_p1_count?: number
  /** Optional count of confirmed P2 findings detected on initial blind pass before fixes. */
  readonly initial_p2_count?: number
}

/** One stage gate record in `manifest.json -> stage_gates[]`. */
export interface ManifestStageGateRecord {
  /** Unique workflow stage identifier. */
  readonly stage: WorkflowStageId
  /** Whether this stage gate passed. */
  readonly passed: boolean
  /** ISO-8601 timestamp when the gate was checked. */
  readonly checked_at: string
  /** Relative paths to required stage artifacts under `.memory/ve/runs/<run_id>/`. */
  readonly required_artifacts: readonly string[]
  /** Dual-review round IDs (`dual_reviews[].review_round_id`) associated with this stage. */
  readonly dual_review_ids: readonly string[]
}

/** Allowed subagent delegation or messaging tool names tracked by `subagent_failure_guard`. */
export type SubagentFailureToolName = 'subagent' | 'subagent_fork' | 'send_message'

/** One recorded subagent invocation failure event inside `subagent_failure_guard.events[]`. */
export interface SubagentFailureEvent {
  /** ISO-8601 timestamp when the subagent invocation failed. */
  readonly occurred_at: string
  /** Workflow stage where the failure occurred. */
  readonly stage: WorkflowStageId
  /** Target subagent role or identifier. */
  readonly agent_role: string
  /** Failing subagent delegation or messaging tool name. */
  readonly tool_name: SubagentFailureToolName
  /** Concise summary of the failure error. */
  readonly error_summary: string
}

/** Consecutive subagent failure circuit-breaker state recorded in `manifest.json`. */
export interface SubagentFailureGuard {
  /** Count of consecutive subagent invocation failures. */
  readonly consecutive_failures: number
  /** Consecutive-failure threshold that trips the circuit breaker (integer >= 2). */
  readonly threshold: number
  /** Whether the consecutive-failure circuit breaker has tripped. */
  readonly tripped: boolean
  /** Workflow stage at which execution halted when tripped, or `null`. */
  readonly halted_at_stage: WorkflowStageId | null
  /** Whether current progress and consecutive failure details were reported to the user. */
  readonly progress_reported_to_user: boolean
  /** Most recent subagent failure error summary, or `null`. */
  readonly last_error: string | null
  /** Chronological list of recorded consecutive failure events. */
  readonly events: readonly SubagentFailureEvent[]
}

/** Full Schema v2 run manifest structure. */
export interface RunManifest {
  /** Manifest schema version (fixed at 2). */
  readonly schema_version: 2
  /** Unique run identifier. */
  readonly run_id: string
  /** Absolute repository root path. */
  readonly repo_root: string
  /** Source foreman draft identifier. */
  readonly draft_id: string
  /** Frozen prompt relative path. */
  readonly task_prompt: string
  /** Frozen prompt SHA-256 hash. */
  readonly task_prompt_sha256: string
  /** Lifecycle state of this run. */
  readonly lifecycle_state: 'active' | 'finalized'
  /** Four orthogonal status dimensions. */
  readonly status: {
    /** Implementation dimension. */
    readonly implementation_status: ImplementationStatus
    /** Runtime verification dimension. */
    readonly runtime_verification: VerificationStatus
    /** CI verification dimension. */
    readonly ci_verification: VerificationStatus
    /** Comparison dimension. */
    readonly comparison_status: ComparisonStatus
  }
  /** Deterministic final outcome. */
  readonly final_outcome: FinalOutcome
  /** Selected candidate label. */
  readonly selected_candidate: CandidateKind
  /** Selected attempt identifier, if any. */
  readonly selected_attempt_id: string | null
  /** Explicit human waiver flag when `evidence_gap` is true. */
  readonly evidence_waiver_signed?: boolean
  /** Base git HEAD SHA. */
  readonly base_head: string
  /** Stage 0 temporary directory path. */
  readonly stage0_tmp_dir: string
  /** Tree hash algorithm identifier. */
  readonly base_tree_hash_algorithm: 'sha256-sorted-relpath-type-mode-hash'
  /** Tree manifest hash for Base A. */
  readonly base_a_tree_manifest_sha256: string
  /** Tree manifest hash for Base B. */
  readonly base_b_tree_manifest_sha256: string | null
  /** Frozen contract hashes. */
  readonly frozen_contracts: {
    /** Hash of `task_contract.frozen.md`. */
    readonly task_contract_sha256: string
    /** Hash of `00_workflow_patch.md`. */
    readonly effective_lessons_sha256: string
    /** Source path of comparison template. */
    readonly compare_template_source: string
    /** Hash of comparison template. */
    readonly compare_template_sha256: string
  }
  /** Runtime agent metadata. */
  readonly runtime_meta: {
    /** List of agent execution records. */
    readonly agents: readonly {
      /** Role label. */
      readonly role: string
      /** Model provider name. */
      readonly provider: string
      /** Model identifier. */
      readonly model: string
      /** Reasoning effort setting. */
      readonly reasoning_effort: string
      /** Elapsed wall-clock seconds. */
      readonly elapsed_sec: number
      /** Number of spawned child agents. */
      readonly spawned_children: number
    }[]
  }
  /** Recorded attempts. */
  readonly attempts: readonly ManifestAttempt[]
  /** Recorded comparisons. */
  readonly comparisons: readonly ManifestComparison[]
  /** Recorded verifications. */
  readonly verifications: readonly ManifestVerification[]
  /** Applied lessons evaluated in Stage 6A. */
  readonly applied_lessons: readonly ManifestAppliedLesson[]
  /** Proposal identifiers emitted during Stage 6A. */
  readonly new_proposal_ids: readonly string[]
  /** Optional dual-review round records enforcing swapped-focus / Fail-Closed exemption rules. */
  readonly dual_reviews?: readonly ManifestDualReviewRecord[]
  /** Optional stage-level gate records enforcing sequential workflow progression. */
  readonly stage_gates?: readonly ManifestStageGateRecord[]
  /** Optional consecutive subagent failure circuit-breaker state. */
  readonly subagent_failure_guard?: SubagentFailureGuard
}

/** Validated Schema v2 run manifest structure matching `manifest.schema.json` granularity. */
export interface ValidatedRunManifest {
  /** Manifest schema version (fixed at 2). */
  readonly schema_version: 2
  /** Unique run identifier. */
  readonly run_id: string
  /** Absolute repository root path. */
  readonly repo_root: string
  /** Source foreman draft identifier. */
  readonly draft_id: string
  /** Frozen prompt relative path. */
  readonly task_prompt: string
  /** Frozen prompt SHA-256 hash. */
  readonly task_prompt_sha256: string
  /** Lifecycle state of this run. */
  readonly lifecycle_state: 'active' | 'finalized'
  /** Four orthogonal status dimensions. */
  readonly status: {
    /** Implementation dimension. */
    readonly implementation_status: ImplementationStatus
    /** Runtime verification dimension. */
    readonly runtime_verification: VerificationStatus
    /** CI verification dimension. */
    readonly ci_verification: VerificationStatus
    /** Comparison dimension. */
    readonly comparison_status: ComparisonStatus
  }
  /** Deterministic final outcome. */
  readonly final_outcome: FinalOutcome
  /** Selected candidate label. */
  readonly selected_candidate: CandidateKind
  /** Selected attempt identifier, if any. */
  readonly selected_attempt_id: string | null
  /** Explicit human waiver flag when `evidence_gap` is true. */
  readonly evidence_waiver_signed?: boolean
  /** Base git HEAD SHA. */
  readonly base_head: string
  /** Stage 0 temporary directory path. */
  readonly stage0_tmp_dir: string
  /** Tree hash algorithm identifier. */
  readonly base_tree_hash_algorithm: 'sha256-sorted-relpath-type-mode-hash'
  /** Tree manifest hash for Base A. */
  readonly base_a_tree_manifest_sha256: string
  /** Tree manifest hash for Base B. */
  readonly base_b_tree_manifest_sha256: string | null
  /** Frozen contract hashes object. */
  readonly frozen_contracts: Readonly<Record<string, unknown>>
  /** Runtime agent metadata object. */
  readonly runtime_meta: Readonly<Record<string, unknown>>
  /** Recorded attempts array. */
  readonly attempts: readonly unknown[]
  /** Recorded comparisons array. */
  readonly comparisons: readonly unknown[]
  /** Recorded verifications array. */
  readonly verifications: readonly unknown[]
  /** Applied lessons evaluated in Stage 6A. */
  readonly applied_lessons: readonly ManifestAppliedLesson[]
  /** Proposal identifiers emitted during Stage 6A. */
  readonly new_proposal_ids: readonly string[]
  /** Optional dual-review round records enforcing swapped-focus / Fail-Closed exemption rules. */
  readonly dual_reviews?: readonly ManifestDualReviewRecord[]
  /** Optional stage-level gate records enforcing sequential workflow progression. */
  readonly stage_gates?: readonly ManifestStageGateRecord[]
  /** Optional consecutive subagent failure circuit-breaker state. */
  readonly subagent_failure_guard?: SubagentFailureGuard
}

/** Minimal structural manifest subset required by `validateManifestTransition`. */
export type ManifestTransitionInput = Pick<
  RunManifest,
  'status' | 'selected_candidate' | 'final_outcome' | 'evidence_waiver_signed'
> & {
  /** Optional run lifecycle state (`active` runs return early after T1/T2 checks). */
  readonly lifecycle_state?: 'active' | 'finalized'
  /** Optional stage-level gate records validated for monotonic progression and halt constraints. */
  readonly stage_gates?: readonly ManifestStageGateRecord[]
  /** Optional consecutive subagent failure circuit-breaker state. */
  readonly subagent_failure_guard?: SubagentFailureGuard
  /** Optional attempt records carrying `attempt_id` and `candidate` for T3 cross-reference checks. */
  readonly attempts?: readonly {
    /** Unique attempt identifier. */
    readonly attempt_id?: string
    /** Candidate label produced by this attempt. */
    readonly candidate?: CandidateKind
  }[]
  /** Optional selected attempt identifier for T3 cross-reference checks. */
  readonly selected_attempt_id?: string | null
  /** Comparison records carrying optional `evidence_gap` and `verdict` fields. */
  readonly comparisons: readonly {
    /** Whether a required accident evidence gap remains. */
    readonly evidence_gap?: boolean
    /** Five-way verdict or `SKIPPED`. */
    readonly verdict?: ComparisonVerdict
  }[]
}

/** Input parameters for deterministic final outcome resolution. */
export interface StateMachineInput {
  /** Implementation status dimension. */
  readonly implementation_status: ImplementationStatus
  /** Runtime verification dimension. */
  readonly runtime_verification: VerificationStatus
  /** CI verification dimension. */
  readonly ci_verification: VerificationStatus
  /** Comparison status dimension. */
  readonly comparison_status: ComparisonStatus
  /** Selected candidate label. */
  readonly selected_candidate: CandidateKind
  /** Whether an accident evidence gap exists. */
  readonly evidence_gap?: boolean | undefined
  /** Whether the human operator explicitly signed an evidence waiver. */
  readonly evidence_waiver_signed?: boolean | undefined
  /** Comparison verdict if a comparison occurred. */
  readonly verdict?: ComparisonVerdict | undefined
  /** Whether `subagent_failure_guard` has tripped (forbids finalizing the run). */
  readonly subagent_failure_tripped?: boolean | undefined
}

/** Outcome of state machine transition validation. */
export type StateMachineResult =
  | {
    readonly valid: true
    readonly final_outcome: FinalOutcome
    readonly reports: readonly string[]
  }
  | {
    readonly valid: false
    readonly reason: string
  }

/** Metadata file tracking seed versions and origin hashes (`meta.json`). */
export interface SeedMetaFile {
  /** Schema version of `meta.json`. */
  readonly schema_version: number
  /** Installed seed version string. */
  readonly seed_version: string
  /** Map from relative seed file path (including `CONSTITUTION.md`) to origin SHA-256. */
  readonly files: Readonly<Record<string, string>>
}

/** Action taken on a single seed file during initialization or upgrade. */
export type SeedUpgradeAction = 'created' | 'upgraded' | 'sidecar' | 'unchanged'

/** Summary report returned by `ensureSeeds` / `upgradeSeeds`. */
export interface SeedUpgradeReport {
  /** Seed version applied. */
  readonly seedVersion: string
  /** Target directory where seeds live. */
  readonly targetDir: string
  /** Per-file upgrade actions. */
  readonly actions: Readonly<Record<string, SeedUpgradeAction>>
  /** List of sidecar files written (e.g. `CONSTITUTION.seed-vX.Y.Z.md`). */
  readonly sidecars: readonly string[]
}

/**
 * Lifecycle status of a durable foreman draft.
 *
 * Note: `'READY_TO_FREEZE'` is retained strictly for historical read compatibility;
 * new `resumeDraft` review imports always write `'EXTERNAL_REVIEW'`.
 */
export type DraftStatus =
  | 'DRAFTING'
  | 'WAITING_USER'
  | 'EXTERNAL_REVIEW'
  | 'READY_TO_FREEZE'
  | 'FROZEN'
  | 'SUPERSEDED'
  | 'CLOSED'

/** Orthogonal basis freshness status of a draft. */
export type BasisStatus = 'FRESH' | 'BASIS_STALE'

/** Explicit user acknowledgement overriding a stale drafting basis. */
export interface BasisOverrideAck {
  /** Must be `true`. */
  readonly acknowledged: true
  /** Must be `'user'`. */
  readonly acknowledged_by: 'user'
  /** ISO-8601 acknowledgement timestamp. */
  readonly acknowledged_at: string
  /** Original basis hashes captured at draft creation or rebase. */
  readonly frozen_basis_hashes: Readonly<Record<string, string>>
  /** Measured basis hashes at acknowledgement time (must match freeze-time hashes). */
  readonly current_basis_hashes: Readonly<Record<string, string>>
}

/** Persistent state file (`state.json`) for one foreman draft. */
export interface DraftState {
  /** Schema version (fixed at 2). */
  readonly schema_version: 2
  /** Unique draft identifier. */
  readonly draft_id: string
  /** Snake-case task slug. */
  readonly task_slug: string
  /** Current lifecycle status. */
  readonly status: DraftStatus
  /** Orthogonal basis freshness status. */
  readonly basis_status: BasisStatus
  /** Current immutable version number (1-based). */
  readonly revision: number
  /** Relative path to current version markdown file (`versions/vNNN.md`). */
  readonly current_version_file: string
  /** SHA-256 hash of current version file content. */
  readonly current_version_sha256: string
  /** Original task requirement string. */
  readonly requirement: string
  /** SHA-256 hash of the original requirement. */
  readonly requirement_sha256: string
  /** SHA-256 hashes of admitted attachments. */
  readonly attachment_hashes: readonly string[]
  /** Basis file hashes frozen when drafting started or rebased. */
  readonly frozen_basis_hashes: Readonly<Record<string, string>>
  /** Optional user override acknowledgement when `basis_status === 'BASIS_STALE'`. */
  readonly basis_override_ack: BasisOverrideAck | null
  /** SHA-256 hash of materialized effective lessons. */
  readonly effective_lessons_sha256: string | null
  /** SHA-256 hash of the prompt template used. */
  readonly template_sha256: string | null
  /** Open blocking issues that prevent freezing. */
  readonly open_blockers: readonly string[]
  /** Git HEAD SHA at draft creation, or null outside git. */
  readonly head_sha: string | null
  /** ISO-8601 creation timestamp. */
  readonly created_at: string
  /** ISO-8601 last-update timestamp. */
  readonly updated_at: string
  /** Exported frozen prompt path relative to repo root, if frozen. */
  readonly frozen_export_path: string | null
  /** SHA-256 hash of the canonical frozen prompt body (without `FROZEN_PROOF`), if frozen. */
  readonly final_prompt_sha256?: string | null
  /** SHA-256 hash of the full exported frozen prompt file (including `FROZEN_PROOF`), if frozen. */
  readonly frozen_export_sha256?: string | null
  /** ISO-8601 freeze timestamp, if frozen. */
  readonly frozen_at: string | null
  /** Replacement draft ID when status is `SUPERSEDED`. */
  readonly superseded_by: string | null
  /** Archived export path when superseded. */
  readonly archived_export_path: string | null
  /** Parent draft ID when derived from a superseded frozen draft. */
  readonly parent_draft_id: string | null
}

/** Persistent user decision entry in `decisions.jsonl`. */
export interface DraftDecisionRecord {
  /** Unique decision record identifier. */
  readonly id: string
  /** Decision category (e.g. `scope`, `whitelist`, `oracle`). */
  readonly category: string
  /** Decision summary text. */
  readonly summary: string
  /** ISO-8601 timestamp. */
  readonly timestamp: string
  /** Optional previous decision ID superseded by this decision. */
  readonly supersedes?: string
}

/** Status of a single external review finding. */
export type ReviewFindingStatus =
  | 'OPEN'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'DEFERRED'
  | 'FIXED'
  | 'NEEDS_RECONFIRM'

/** Severity level of an external review finding. */
export type ReviewSeverity = 'P0' | 'P1' | 'P2'

/** Overall verdict of an external read-only prompt review. */
export type ReviewVerdict =
  | 'READY'
  | 'FIX_BEFORE_FREEZE'
  | 'SUPERSEDE_AND_REVISE'
  | 'PROMPT_HASH_MISMATCH'

/** One structured finding inside an external review JSON report. */
export interface ReviewFinding {
  /** Finding identifier (e.g. `F-01`). */
  readonly finding_id: string
  /** Severity (`P0` and `P1` block freeze; `P2` does not). */
  readonly severity: ReviewSeverity
  /** Line range or section location in the reviewed prompt. */
  readonly location: string
  /** Concise defect summary. */
  readonly summary: string
  /** Concrete evidence citing code or docs. */
  readonly evidence: string
  /** Minimal suggested fix. */
  readonly suggestion: string
  /** Current resolution status. */
  readonly status: ReviewFindingStatus
  /** Version filename in which the finding was fixed, if any. */
  readonly fixed_in_version: string | null
  /** Rationale for resolution or deferral. */
  readonly rationale: string
}

/** External audit execution mode recorded on new-protocol `ExternalReviewRecord` entries. */
export type ExternalReviewAuditMode = 'revisable' | 'read_only'

/** Review round kind recorded on new-protocol `ExternalReviewRecord` entries. */
export type ExternalReviewKind = 'dual_review' | 'rework_recheck' | 'read_only_dual'

/** Allowed stop reason recorded when an external audit batch terminates or hands off. */
export type ExternalReviewStopReason =
  | 'converged_zero_defects'
  | 'terminal_round_recheck_closed'
  | 'max_rounds_reached'
  | 'basis_stale'
  | 'oscillation'
  | 'read_only_report'
  | 'user_intent_deviation'

/** Structured external review report (`reviews/<review_id>.json`). */
export interface ExternalReviewRecord {
  /** Unique review identifier. */
  readonly review_id: string
  /** Target draft identifier. */
  readonly draft_id: string
  /** State of the target prompt at review time. */
  readonly target_state: 'DRAFT' | 'FROZEN'
  /** SHA-256 hash of the reviewed prompt file. */
  readonly prompt_sha256: string
  /** Whether start-of-review hash matched. */
  readonly start_sha256_verified: boolean
  /** Whether end-of-review hash matched. */
  readonly end_sha256_verified: boolean
  /** Overall review verdict. */
  readonly verdict: ReviewVerdict
  /** Structured findings list. */
  readonly findings: readonly ReviewFinding[]
  /** Optional batch identifier grouping rounds of one `/ve run audit` execution. */
  readonly audit_batch_id?: string
  /** Optional audit mode (`'revisable'` or `'read_only'`). */
  readonly audit_mode?: ExternalReviewAuditMode
  /** Optional 1-based dual-review round index within the audit batch. */
  readonly round?: number
  /** Optional `--max-rounds N` hard round cap for the audit batch. */
  readonly max_rounds?: number
  /** Optional dual-review kind for this round. */
  readonly review_kind?: ExternalReviewKind
  /** Optional stop reason when the audit batch hands off or terminates. */
  readonly stop_reason?: ExternalReviewStopReason
  /** Optional flag indicating whether this round is the final handoff to the user. */
  readonly is_final_handoff?: boolean
}

/** Result of evaluating all 7 freeze gates on a draft. */
export interface FreezeGateResult {
  /** Whether all 7 gates passed. */
  readonly ok: boolean
  /** List of gate failure reasons (empty when `ok === true`). */
  readonly failures: readonly string[]
}

/** One unresolved placeholder hit detected by Gate 1. */
export interface UnresolvedPlaceholderHit {
  /** 1-based line number in the original draft file. */
  readonly line: number
  /** Exact matched placeholder token including angle brackets. */
  readonly token: string
  /** Trimmed line excerpt containing the placeholder. */
  readonly context: string
}

/** Options for strictly read-only draft gate pre-check (`checkDraftGates`). */
export interface DraftGateCheckOptions {
  /** Optional pre-measured basis hashes overriding live disk measurement. */
  readonly currentBasisHashes?: Readonly<Record<string, string>>
  /** Optional environment dictionary used to resolve `$VEH_HOME`. */
  readonly env?: NodeJS.ProcessEnv | undefined
}

/** Result of strictly read-only, lock-free draft gate pre-check (`checkDraftGates`). */
export interface DraftGateCheckResult {
  /** Whether all freeze gates passed. */
  readonly ok: boolean
  /** Target draft identifier. */
  readonly draft_id: string
  /** Draft lifecycle status when `state.json` was loaded and valid. */
  readonly status?: DraftStatus
  /** Current revision number when `state.json` was loaded and valid. */
  readonly revision?: number
  /** Current version relative path when `state.json` was loaded and valid. */
  readonly current_version_file?: string
  /** Current version SHA-256 when `state.json` was loaded and valid. */
  readonly current_version_sha256?: string
  /** List of gate or state failure reasons (empty when `ok === true`). */
  readonly failures: readonly string[]
}

/** Result of generating an external audit prompt (`/ve audit` or `/ve run audit`). */
export type DraftAuditResult =
  | {
    readonly ok: true
    readonly promptPath: string
    readonly readOnly: boolean
    readonly maxRounds: number
    readonly promptSha256: string
    readonly content: string
    readonly capturedManualEdit?: boolean
  }
  | {
    readonly ok: false
    readonly error: string
  }

/** Result of resuming or revising a draft, or importing an external review (`/ve resume`). */
export type DraftResumeResult =
  | {
    readonly ok: true
    readonly state: DraftState
    readonly capturedManualEdit: boolean
    readonly supersededFrom?: string
    readonly archivedExportPath?: string
    readonly importedReviewId?: string
    readonly basisStale?: boolean
    readonly driftedBasisFiles?: readonly string[]
    readonly currentBasisHashes?: Readonly<Record<string, string>>
  }
  | {
    readonly ok: false
    readonly error: string
  }

/** Result of freezing a draft (`/ve freeze`). */
export type DraftFreezeResult =
  | {
    readonly ok: true
    readonly state: DraftState
    readonly exportPath: string
  }
  | {
    readonly ok: false
    readonly failures: readonly string[]
  }

/** Result of strictly validating and loading a `FROZEN` draft export for `/ve run`. */
export type FrozenDraftForRunResult =
  | {
    readonly ok: true
    readonly state: DraftState
    readonly exportRelPath: string
    readonly rawExport: string
    readonly canonicalBody: string
    /**
     * Executable frozen prompt payload with any outer copy-paste presentation wrapper
     * (`> 可直接复制使用的 Prompt` / `## 可直接复制使用的 Prompt`, outer `markdown` fence)
     * and trailing design summary stripped, retaining the top-anchored `VE_FROZEN_PROOF`
     * block, original separator newline(s), and byte-exact `canonicalBody`.
     */
    readonly executablePrompt: string
  }
  | {
    readonly ok: false
    readonly error: string
  }

/** Result of closing a mutable foreman draft (`/ve close`). */
export type CloseDraftResult =
  | {
    readonly ok: true
    readonly draftId: string
    readonly previousStatus: DraftStatus
    readonly state: DraftState
  }
  | {
    readonly ok: false
    readonly error: string
  }

/** Per-lesson runtime statistics entry with strictly fixed 4 fields. */
export interface LessonStatEntry {
  /** Number of applicable runs where this lesson was applied. */
  readonly hits: number
  /** ISO-8601 timestamp or run ID of most recent use. */
  readonly last_used: string | null
  /** Consecutive `INEFFECTIVE` evaluation streak. */
  readonly ineffective_streak: number
  /** Whether the lesson is flagged for user-approved retirement. */
  readonly retirement_candidate: boolean
}

/** Global or repo-local `03-lessons.stats.json` file schema. */
export interface LessonStatsFile {
  /** Schema version (fixed at 2). */
  readonly schema_version: 2
  /** Run IDs already aggregated for idempotency. */
  readonly aggregated_run_ids: readonly string[]
  /** Per-lesson statistics keyed by namespaced lesson ID. */
  readonly lessons: Readonly<Record<string, LessonStatEntry>>
}

/** One registered workspace repository entry in `workspaces.json`. */
export interface WorkspaceRegistryEntry {
  /** Absolute path to the repository root. */
  readonly repo_root: string
  /** ISO-8601 timestamp when last seen. */
  readonly last_seen_at: string
  /** Optional repository-local VE `.memory/` layout schema version (positive integer). */
  readonly layout_version?: number
}

/** Global `workspaces.json` registry file schema. */
export interface WorkspaceRegistryFile {
  /** Schema version (fixed at 1). */
  readonly schema_version: 1
  /** Registered workspace entries sorted by recency. */
  readonly workspaces: readonly WorkspaceRegistryEntry[]
}

/** One sanitized cross-repo backpropagation proposal entry. */
export interface ProposalRecord {
  /** Unique proposal identifier (e.g. `PROP-01`). */
  readonly prop_id: string
  /** Source run identifier. */
  readonly run_id: string
  /** Target global file relative to `$VEH_HOME/ve/` (e.g. `03-lessons.md`). */
  readonly target_file: string
  /** Concise proposal summary. */
  readonly summary: string
  /** Append-only patch content to apply when merged globally. */
  readonly patch: string
  /** Current proposal status in the source repo queue. */
  readonly status: 'unreviewed' | VeDecisionKind
  /** Optional decision identifier synced from global broker. */
  readonly decision_id?: string
  /** Source repository root attached during scanning. */
  readonly source_repo?: string
}

/** Stage markers for four-phase idempotent crash recovery in `decision_journal.jsonl`. */
export type DecisionJournalStage =
  | 'started'
  | 'global_applied'
  | 'ledger_committed'
  | 'source_synced'

/** One line in `~/.veh/ve/decision_journal.jsonl`. */
export interface DecisionJournalEntry {
  /** Monotonic decision identifier `DEC-<prop_id>-r<N>`. */
  readonly decision_id: string
  /** Monotonic 1-based revision number for `prop_id`. */
  readonly decision_revision: number
  /** Target proposal identifier. */
  readonly prop_id: string
  /** Decision outcome. */
  readonly decision: VeDecisionKind
  /** Journal stage reached. */
  readonly stage: DecisionJournalStage
  /** Expected SHA-256 of the patch payload. */
  readonly expected_patch_sha256: string
  /** Source repository root path, if known. */
  readonly source_repo: string | null
  /** Target global file relative path. */
  readonly target_file: string
  /** Optional next review ISO timestamp for deferred decisions. */
  readonly next_review_at?: string
  /** Optional operator note. */
  readonly note?: string
  /** ISO-8601 timestamp. */
  readonly timestamp: string
}

/** One terminal entry in `~/.veh/ve/reviewed_proposals.jsonl`. */
export interface ReviewedProposalEntry {
  /** Monotonic decision identifier. */
  readonly decision_id: string
  /** Target proposal identifier. */
  readonly prop_id: string
  /** Terminal decision kind. */
  readonly decision: Exclude<VeDecisionKind, 'deferred'>
  /** Optional operator note. */
  readonly note?: string
  /** ISO-8601 timestamp. */
  readonly timestamp: string
}

/** One entry in `~/.veh/ve/deferred_proposals.jsonl`. */
export interface DeferredProposalEntry {
  /** Monotonic decision identifier. */
  readonly decision_id: string
  /** Target proposal identifier. */
  readonly prop_id: string
  /** ISO-8601 timestamp after which the proposal resurfaces. */
  readonly next_review_at: string
  /** Lifecycle status (`active` until terminally resolved). */
  readonly status: 'active' | 'resolved'
  /** Optional operator note. */
  readonly note?: string
  /** ISO-8601 timestamp. */
  readonly timestamp: string
}

/** Result of executing `/ve decide`. */
export type DecideResult =
  | {
    readonly ok: true
    readonly decisionId: string
    readonly decisionRevision: number
    readonly stage: DecisionJournalStage
    readonly alreadyCompleted: boolean
  }
  | {
    readonly ok: false
    readonly error: string
  }

/** Result of scanning proposals and aggregating stats during `/ve review`. */
export interface ReviewSummary {
  /** Active proposals within budget (max 10 items, <= 16 KiB). */
  readonly proposals: readonly ProposalRecord[]
  /** Number of repositories scanned (max 20). */
  readonly scannedRepos: number
  /** Total UTF-8 bytes of serialized proposals injected. */
  readonly totalBytes: number
  /** Number of newly aggregated finalized runs into global lesson stats. */
  readonly aggregatedRuns: number
  /** Optional schema validation warnings encountered while scanning repos/manifests/queues. */
  readonly warnings?: readonly string[]
}

/** Strictly read-only status snapshot produced by `/ve status`. */
export interface StatusSnapshot {
  /** Resolved VEH home directory. */
  readonly vehHome: string
  /** Resolved repository root directory. */
  readonly repoRoot: string
  /** Installed seed version if `meta.json` exists, else null. */
  readonly seedVersion: string | null
  /** Active foreman drafts found in `<repo>/.memory/ve/drafts/`. */
  readonly activeDrafts: readonly {
    /** Draft identifier. */
    readonly draftId: string
    /** Current draft status. */
    readonly status: DraftStatus
    /** Current revision number. */
    readonly revision: number
    /** Orthogonal basis freshness. */
    readonly basisStatus: BasisStatus
  }[]
  /** Count of pending decision journal entries not yet `source_synced`. */
  readonly pendingJournalCount: number
  /** Count of unreviewed or due proposals across registered repos. */
  readonly pendingProposalCount: number
  /** Count of active deferred proposals. */
  readonly deferredProposalCount: number
}

/** Role identifier for Layer 2 repo-local autonomous lessons under `.memory/ve/lessons/roles/<role>/`. */
export type RoleLessonRole = 'foreman' | 'impl-lead' | 'audit-lead'

/** Result of safely reading a Layer 2 role lessons file without following symlinks. */
export type RoleLessonsReadResult =
  | {
    readonly status: 'ok'
    readonly role: RoleLessonRole
    readonly path: string
    readonly content: string
    readonly truncated: boolean
    readonly totalBytes: number
  }
  | {
    readonly status: 'missing'
    readonly role: RoleLessonRole
    readonly path: string
  }
  | {
    readonly status: 'unsafe'
    readonly role: RoleLessonRole
    readonly path: string
    readonly reason: string
  }

/** Summary report returned by `ensureRepoRoleLessons`. */
export interface RepoRoleLessonsReport {
  /** Resolved repository root path. */
  readonly repoRoot: string
  /** Target roles directory (`<repoRoot>/.memory/ve/lessons/roles`). */
  readonly targetDir: string
  /** Per-file initialization actions keyed by `ROLE_LESSON_SEED_FILES` relative paths. */
  readonly actions: Readonly<Record<string, 'created' | 'unchanged'>>
}

/** Category of a repo-local VE artifact checked by `checkRepoArtifacts`. */
export type ArtifactKind =
  | 'run_manifest'
  | 'proposal_queue'
  | 'lesson_stats'
  | 'role_lessons'
  | 'repo_lessons'
  | 'draft_state'
  | 'external_review'

/** Owning agent role responsible for fixing a repo-local VE artifact issue in place. */
export type ArtifactOwnerRole = 'impl-lead' | 'foreman' | 'audit-lead'

/** One structured validation issue discovered in a repo-local VE artifact. */
export interface ArtifactValidationIssue {
  /** Artifact category where the issue occurred. */
  readonly kind: ArtifactKind
  /** Role responsible for remediating this artifact in place. */
  readonly owner: ArtifactOwnerRole
  /** Repository-relative POSIX path of the offending artifact. */
  readonly file: string
  /** Concise machine-readable issue code. */
  readonly code: string
  /** Human-readable description of the validation error. */
  readonly message: string
  /** Optional 1-based line number for JSONL files. */
  readonly line?: number
  /** Actionable in-place remediation guidance. */
  readonly hint?: string
}

/** Partition of repo-local VE artifact issues into actor-actionable vs deferred to other owners. */
export interface ArtifactIssuesPartition {
  /** Issues the acting role is authorized and required to remediate. */
  readonly actionable: readonly ArtifactValidationIssue[]
  /** Issues owned by other roles that must be handed off without overreach or blocking. */
  readonly deferredToOtherOwners: readonly ArtifactValidationIssue[]
}

/** Options for strictly read-only, lock-free repo-local artifact validation. */
export interface CheckRepoArtifactsOptions {
  /** Optional single-segment run ID under `.memory/ve/runs/<runId>/` to scope the check. */
  readonly runId?: string
  /** Optional workflow stage gate to enforce (requires `runId`). */
  readonly stage?: WorkflowStageId
  /** When `runId` is specified, also include `.memory/ve/lessons/pending_global_backprop.jsonl`. */
  readonly includeProposals?: boolean
}

/** Structured result returned by `checkRepoArtifacts`. */
export interface RepoArtifactsCheckResult {
  /** Whether all inspected repo-local VE artifacts passed validation. */
  readonly ok: boolean
  /** Resolved repository root path. */
  readonly repoRoot: string
  /** Scoped run identifier when `options.runId` was provided. */
  readonly runId?: string
  /** Validated workflow stage gate identifier when `options.stage` was provided and valid. */
  readonly stage?: WorkflowStageId
  /** Total number of repo-local artifacts inspected. */
  readonly checkedCount: number
  /** Structured validation issues (empty when `ok === true`). */
  readonly issues: readonly ArtifactValidationIssue[]
}
