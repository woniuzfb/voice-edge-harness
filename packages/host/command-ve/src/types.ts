/**
 * Shared TypeScript interfaces and domain types for the `/ve` command plugin.
 *
 * @module @deepseek-ai/dsh-command-ve/types
 */

/** Named subcommands supported by `/ve`. */
export type VeSubcommandName =
  | 'task'
  | 'resume'
  | 'revise'
  | 'audit'
  | 'check'
  | 'freeze'
  | 'review'
  | 'decide'
  | 'status'

/** Allowed proposal decision kinds for `/ve decide`. */
export type VeDecisionKind = 'merged_global' | 'local_only' | 'rejected' | 'deferred'

/** Parsed representation of any `/ve` invocation (bare + 9 named subcommands). */
export type ParsedVeCommand =
  | { readonly kind: 'bare' }
  | { readonly kind: 'task'; readonly requirement?: string }
  | { readonly kind: 'resume'; readonly draftId: string; readonly note?: string }
  | { readonly kind: 'revise'; readonly draftId: string; readonly target?: string }
  | {
    readonly kind: 'audit'
    readonly draftId: string
    readonly loop: boolean
    readonly maxRounds: number
  }
  | { readonly kind: 'check'; readonly draftId: string }
  | { readonly kind: 'freeze'; readonly draftId: string }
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
}

/** Minimal structural manifest subset required by `validateManifestTransition`. */
export type ManifestTransitionInput = Pick<
  RunManifest,
  'status' | 'selected_candidate' | 'final_outcome' | 'evidence_waiver_signed'
> & {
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
  /** Map from relative seed file path (excluding `CONSTITUTION.md`) to origin SHA-256. */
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

/** Lifecycle status of a durable foreman draft. */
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

/** Result of generating an external audit prompt (`/ve audit`). */
export type DraftAuditResult =
  | {
    readonly ok: true
    readonly promptPath: string
    readonly mode: 'single' | 'loop'
    readonly maxRounds: number
    readonly promptSha256: string
    readonly capturedManualEdit?: boolean
  }
  | {
    readonly ok: false
    readonly error: string
  }

/** Result of revising a draft or importing an external review (`/ve revise`). */
export type DraftReviseResult =
  | {
    readonly ok: true
    readonly state: DraftState
    readonly supersededFrom?: string
    readonly archivedExportPath?: string
    readonly importedReviewId?: string
    readonly capturedManualEdit?: boolean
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
  /** Active foreman drafts found in `<repo>/.memory/foreman/drafts/`. */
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

/** Category of a repo-local VE artifact checked by `checkRepoArtifacts`. */
export type ArtifactKind =
  | 'run_manifest'
  | 'proposal_queue'
  | 'lesson_stats'
  | 'draft_state'
  | 'external_review'

/** Owning agent role responsible for fixing a repo-local VE artifact issue in place. */
export type ArtifactOwnerRole = 'team_lead' | 'foreman' | 'audit_team_lead'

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

/** Options for strictly read-only, lock-free repo-local artifact validation. */
export interface CheckRepoArtifactsOptions {
  /** Optional single-segment run ID under `.memory/DEGRADED_REVIEW/<runId>/` to scope the check. */
  readonly runId?: string
  /** When `runId` is specified, also include `.memory/ve/pending_global_backprop.jsonl`. */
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
  /** Total number of repo-local artifacts inspected. */
  readonly checkedCount: number
  /** Structured validation issues (empty when `ok === true`). */
  readonly issues: readonly ArtifactValidationIssue[]
}
