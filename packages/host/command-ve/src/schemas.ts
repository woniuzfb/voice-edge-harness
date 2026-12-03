/**
 * Single-source-of-truth runtime JSON/JSONL parsers and entity schema validators
 * for `@deepseek-ai/dsh-command-ve`. Zero external dependencies.
 *
 * @module @deepseek-ai/dsh-command-ve/schemas
 */

import type {
  CandidateKind,
  ComparisonStatus,
  DecisionJournalEntry,
  DeferredProposalEntry,
  DraftState,
  ExternalReviewRecord,
  FinalOutcome,
  ImplementationStatus,
  LessonOutcome,
  LessonStatsFile,
  ManifestAppliedLesson,
  ProposalRecord,
  ReviewedProposalEntry,
  RunManifest,
  SeedMetaFile,
  ValidatedRunManifest,
  VerificationStatus,
  WorkspaceRegistryFile,
} from './types.ts'

/** Standard validation result for runtime schema checks. */
export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly string[] }

/** Generic runtime validator function signature. */
export type Validator<T> = (raw: unknown, sourceLabel: string) => ValidationResult<T>

/** One non-empty line parsed from a JSONL file, preserving raw text for lossless rewrites. */
export type JsonlRawLine<T> =
  | { readonly ok: true; readonly lineNumber: number; readonly rawLine: string; readonly value: T }
  | { readonly ok: false; readonly lineNumber: number; readonly rawLine: string }

/** Result of safely parsing and validating a JSONL document. */
export interface JsonlParseResult<T> {
  /** Validated records in file order. */
  readonly items: T[]
  /** Structured warnings for malformed JSON syntax or schema violations. */
  readonly warnings: string[]
  /** Per-line records preserving original raw text of invalid lines for lossless write-back. */
  readonly rawLines: JsonlRawLine<T>[]
}

/** Minimal manifest slice required by global lesson stats aggregation. */
export type ManifestForStats = Pick<
  RunManifest,
  'schema_version' | 'run_id' | 'lifecycle_state' | 'applied_lessons'
>

const SHA256_PATTERN = /^[a-f0-9]{64}$/u

const VALID_PROPOSAL_STATUSES: ReadonlySet<unknown> = new Set([
  'unreviewed',
  'merged_global',
  'local_only',
  'rejected',
  'deferred',
])
const VALID_LIFECYCLE_STATES: ReadonlySet<unknown> = new Set(['active', 'finalized'])
const VALID_LESSON_OUTCOMES: ReadonlySet<unknown> = new Set([
  'NOT_APPLICABLE',
  'EFFECTIVE',
  'INEFFECTIVE',
  'HARMFUL',
])
const VALID_DECISION_KINDS: ReadonlySet<unknown> = new Set([
  'merged_global',
  'local_only',
  'rejected',
  'deferred',
])
const VALID_TERMINAL_DECISIONS: ReadonlySet<unknown> = new Set([
  'merged_global',
  'local_only',
  'rejected',
])
const VALID_JOURNAL_STAGES: ReadonlySet<unknown> = new Set([
  'started',
  'global_applied',
  'ledger_committed',
  'source_synced',
])
const VALID_DEFERRED_STATUSES: ReadonlySet<unknown> = new Set(['active', 'resolved'])
const VALID_DRAFT_STATUSES: ReadonlySet<unknown> = new Set([
  'DRAFTING',
  'WAITING_USER',
  'EXTERNAL_REVIEW',
  'READY_TO_FREEZE',
  'FROZEN',
  'SUPERSEDED',
  'CLOSED',
])
const VALID_BASIS_STATUSES: ReadonlySet<unknown> = new Set(['FRESH', 'BASIS_STALE'])
const VALID_TARGET_STATES: ReadonlySet<unknown> = new Set(['DRAFT', 'FROZEN'])
const VALID_REVIEW_VERDICTS: ReadonlySet<unknown> = new Set([
  'READY',
  'FIX_BEFORE_FREEZE',
  'SUPERSEDE_AND_REVISE',
  'PROMPT_HASH_MISMATCH',
])
const VALID_REVIEW_SEVERITIES: ReadonlySet<unknown> = new Set(['P0', 'P1', 'P2'])
const VALID_FINDING_STATUSES: ReadonlySet<unknown> = new Set([
  'OPEN',
  'ACCEPTED',
  'REJECTED',
  'DEFERRED',
  'FIXED',
  'NEEDS_RECONFIRM',
])

const VALID_IMPLEMENTATION_STATUSES: ReadonlySet<unknown> = new Set([
  'IN_PROGRESS',
  'TEAM_MODE_REQUIRED',
  'LOCAL_PASS',
  'BLOCKED',
  'HUMAN_DECISION_REQUIRED',
])
const VALID_VERIFICATION_STATUSES: ReadonlySet<unknown> = new Set([
  'NOT_REQUESTED',
  'PENDING',
  'PASS',
  'FAIL',
])
const VALID_COMPARISON_STATUSES: ReadonlySet<unknown> = new Set([
  'NOT_RUN',
  'VALID',
  'BASE_MISMATCH',
  'EVIDENCE_UNAVAILABLE',
  'DEGRADED_FAILED',
  'DEGRADED_PROTOCOL_VIOLATION',
])
const VALID_FINAL_OUTCOMES: ReadonlySet<unknown> = new Set([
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
])
const VALID_CANDIDATE_KINDS: ReadonlySet<unknown> = new Set(['PENDING', 'A', 'B', "A'", "B'", 'C'])

const BASE_TREE_HASH_ALGORITHM = 'sha256-sorted-relpath-type-mode-hash' as const

const PROPOSAL_REQUIRED_STRINGS = ['prop_id', 'run_id', 'target_file', 'summary', 'patch'] as const
const PROPOSAL_OPTIONAL_STRINGS = ['decision_id', 'source_repo'] as const
const LESSON_REQUIRED_STRINGS = ['namespaced_id', 'ring', 'origin_sha256'] as const
const LESSON_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'namespaced_id',
  'ring',
  'origin_sha256',
  'outcome',
])
const MANIFEST_REQUIRED_STRINGS = [
  'run_id',
  'repo_root',
  'draft_id',
  'task_prompt',
  'base_head',
  'stage0_tmp_dir',
] as const
const MANIFEST_STATUS_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'implementation_status',
  'runtime_verification',
  'ci_verification',
  'comparison_status',
])
const MANIFEST_ALLOWED_KEYS: ReadonlySet<string> = new Set([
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
])
const JOURNAL_REQUIRED_STRINGS = ['decision_id', 'prop_id', 'expected_patch_sha256', 'target_file', 'timestamp'] as const
const JOURNAL_OPTIONAL_STRINGS = ['next_review_at', 'note'] as const
const REVIEWED_REQUIRED_STRINGS = ['decision_id', 'prop_id', 'timestamp'] as const
const DEFERRED_REQUIRED_STRINGS = ['decision_id', 'prop_id', 'next_review_at', 'timestamp'] as const
const DRAFT_REQUIRED_STRINGS = [
  'draft_id',
  'task_slug',
  'current_version_file',
  'current_version_sha256',
  'requirement_sha256',
  'created_at',
  'updated_at',
] as const
const DRAFT_NULLABLE_STRINGS = [
  'effective_lessons_sha256',
  'template_sha256',
  'head_sha',
  'frozen_export_path',
  'frozen_at',
  'superseded_by',
  'archived_export_path',
  'parent_draft_id',
] as const
const DRAFT_OPTIONAL_NULLABLE_STRINGS = ['final_prompt_sha256', 'frozen_export_sha256'] as const
const REVIEW_REQUIRED_TOP_STRINGS = ['review_id', 'draft_id'] as const
const REVIEW_REQUIRED_TOP_BOOLEANS = ['start_sha256_verified', 'end_sha256_verified'] as const
const REVIEW_REQUIRED_FINDING_STRINGS = ['location', 'summary', 'evidence', 'suggestion', 'rationale'] as const

/**
 * Check whether an unknown value is a non-null, non-array plain object record.
 *
 * @param value - Unknown value to inspect.
 * @returns `true` if `value` is a plain object record.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/**
 * Check whether an unknown value is a plain object whose own enumerable values are all strings.
 *
 * @param value - Unknown value to inspect.
 * @returns `true` if `value` is a `Record<string, string>`.
 */
export function isStringRecord(value: unknown): value is Record<string, string> {
  return isPlainRecord(value) && Object.values(value).every(v => typeof v === 'string')
}

function checkNonEmptyStrings(
  raw: Record<string, unknown>,
  fields: readonly string[],
  prefix: string,
  errors: string[],
): void {
  for (const field of fields) {
    if (!isNonEmptyString(raw[field])) {
      errors.push(`${prefix}: field "${field}" must be a non-empty string.`)
    }
  }
}

function checkOptionalStrings(
  raw: Record<string, unknown>,
  fields: readonly string[],
  prefix: string,
  errors: string[],
): void {
  for (const field of fields) {
    if (raw[field] !== undefined && typeof raw[field] !== 'string') {
      errors.push(`${prefix}: field "${field}" must be a string when present.`)
    }
  }
}

/**
 * Safely parse a JSON string without throwing.
 *
 * @param raw - Raw UTF-8 JSON text.
 * @param sourceLabel - File or line label included in syntax error messages.
 * @returns Parsed value or a structured syntax error.
 */
export function parseJsonSafe(raw: string, sourceLabel: string): ValidationResult<unknown> {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown }
  } catch {
    return { ok: false, errors: [`${sourceLabel}: invalid JSON syntax.`] }
  }
}

/**
 * Safely parse and validate a newline-delimited JSONL string line by line,
 * isolating malformed JSON or schema violations into `warnings` while preserving
 * every non-empty raw line in `rawLines` for lossless write-back.
 *
 * @param raw - Raw UTF-8 JSONL content.
 * @param sourceLabel - File label included in per-line warnings.
 * @param validator - Runtime schema validator applied to each parsed line.
 * @returns Validated items, warnings, and raw line records.
 */
export function parseJsonlSafe<T>(
  raw: string,
  sourceLabel: string,
  validator: Validator<T>,
): JsonlParseResult<T> {
  const items: T[] = []
  const warnings: string[] = []
  const rawLines: JsonlRawLine<T>[] = []
  const lines = raw.split('\n')

  for (const [idx, rawLine] of lines.entries()) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    const lineNumber = idx + 1
    const lineLabel = `${sourceLabel}:${lineNumber}`
    const parsed = parseJsonSafe(trimmed, lineLabel)
    if (!parsed.ok) {
      warnings.push(...parsed.errors)
      rawLines.push({ ok: false, lineNumber, rawLine: trimmed })
      continue
    }
    const validated = validator(parsed.value, lineLabel)
    if (!validated.ok) {
      warnings.push(...validated.errors)
      rawLines.push({ ok: false, lineNumber, rawLine: trimmed })
      continue
    }
    items.push(validated.value)
    rawLines.push({ ok: true, lineNumber, rawLine: trimmed, value: validated.value })
  }

  return { items, warnings, rawLines }
}

/**
 * Validate a cross-repo backpropagation `ProposalRecord`.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source file/line label.
 * @returns Validated `ProposalRecord` or field-level errors.
 */
export function validateProposalRecord(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<ProposalRecord> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: proposal record must be a JSON object.`] }
  }
  const errors: string[] = []
  checkNonEmptyStrings(raw, PROPOSAL_REQUIRED_STRINGS, sourceLabel, errors)
  if (!VALID_PROPOSAL_STATUSES.has(raw.status)) {
    errors.push(`${sourceLabel}: field "status" must be a valid proposal status.`)
  }
  checkOptionalStrings(raw, PROPOSAL_OPTIONAL_STRINGS, sourceLabel, errors)
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as ProposalRecord }
}

function validateAppliedLessonEntry(
  item: unknown,
  prefix: string,
  errors: string[],
): ManifestAppliedLesson | null {
  if (!isPlainRecord(item)) {
    errors.push(`${prefix} must be an object.`)
    return null
  }
  const startLen = errors.length
  for (const key of Object.keys(item)) {
    if (!LESSON_ALLOWED_KEYS.has(key)) {
      errors.push(`${prefix}: unexpected property "${key}".`)
    }
  }
  checkNonEmptyStrings(item, LESSON_REQUIRED_STRINGS, prefix, errors)
  if (!VALID_LESSON_OUTCOMES.has(item.outcome)) {
    errors.push(`${prefix}: field "outcome" must be NOT_APPLICABLE | EFFECTIVE | INEFFECTIVE | HARMFUL.`)
  }
  if (errors.length > startLen) {
    return null
  }
  return {
    namespaced_id: item.namespaced_id as string,
    ring: item.ring as string,
    origin_sha256: item.origin_sha256 as string,
    outcome: item.outcome as LessonOutcome,
  }
}

/**
 * Validate a `manifest.json` payload for global lesson stats aggregation.
 *
 * Active runs (`lifecycle_state === 'active'`) pass through without checking `applied_lessons`
 * so in-progress runs produce zero noise warnings. Finalized runs strictly require
 * `applied_lessons` to be an array of valid 4-field entries.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source manifest path label.
 * @returns Validated manifest slice or field-level errors.
 */
export function validateManifestForStats(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<ManifestForStats> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: manifest must be a JSON object.`] }
  }
  const errors: string[] = []
  if (raw.schema_version !== 2) {
    errors.push(`${sourceLabel}: field "schema_version" must be 2.`)
  }
  if (!isNonEmptyString(raw.run_id)) {
    errors.push(`${sourceLabel}: field "run_id" must be a non-empty string.`)
  }
  if (!VALID_LIFECYCLE_STATES.has(raw.lifecycle_state)) {
    errors.push(`${sourceLabel}: field "lifecycle_state" must be active | finalized.`)
  }
  const appliedLessons: ManifestAppliedLesson[] = []
  if (raw.lifecycle_state === 'finalized') {
    if (!Array.isArray(raw.applied_lessons)) {
      errors.push(`${sourceLabel}: field "applied_lessons" must be an array.`)
    } else {
      for (let i = 0; i < raw.applied_lessons.length; i += 1) {
        const entry = validateAppliedLessonEntry(
          raw.applied_lessons[i],
          `${sourceLabel}: applied_lessons[${i}]`,
          errors,
        )
        if (entry !== null) appliedLessons.push(entry)
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return {
    ok: true,
    value: {
      schema_version: 2,
      run_id: raw.run_id as string,
      lifecycle_state: raw.lifecycle_state as 'active' | 'finalized',
      applied_lessons: appliedLessons,
    },
  }
}

/**
 * Validate a full Schema v2 `manifest.json` payload matching `manifest.schema.json`.
 *
 * Enforces `additionalProperties: false` on the top-level object, `status`, and each
 * `applied_lessons[]` entry, requires all 23 mandatory fields plus optional boolean
 * `evidence_waiver_signed`, and validates `applied_lessons` for both `active` and
 * `finalized` runs.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source manifest path label.
 * @returns Validated `ValidatedRunManifest` or field-level errors.
 */
export function validateRunManifest(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<ValidatedRunManifest> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: manifest must be a JSON object.`] }
  }
  const errors: string[] = []
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_ALLOWED_KEYS.has(key)) {
      errors.push(`${sourceLabel}: unexpected property "${key}".`)
    }
  }
  if (raw.schema_version !== 2) {
    errors.push(`${sourceLabel}: field "schema_version" must be 2.`)
  }
  checkNonEmptyStrings(raw, MANIFEST_REQUIRED_STRINGS, sourceLabel, errors)
  if (typeof raw.task_prompt_sha256 !== 'string' || !SHA256_PATTERN.test(raw.task_prompt_sha256)) {
    errors.push(`${sourceLabel}: field "task_prompt_sha256" must be a 64-char lowercase hex SHA-256.`)
  }
  if (!VALID_LIFECYCLE_STATES.has(raw.lifecycle_state)) {
    errors.push(`${sourceLabel}: field "lifecycle_state" must be active | finalized.`)
  }

  if (!isPlainRecord(raw.status)) {
    errors.push(`${sourceLabel}: field "status" must be an object.`)
  } else {
    const statusPrefix = `${sourceLabel}: status`
    for (const key of Object.keys(raw.status)) {
      if (!MANIFEST_STATUS_ALLOWED_KEYS.has(key)) {
        errors.push(`${statusPrefix}: unexpected property "${key}".`)
      }
    }
    if (!VALID_IMPLEMENTATION_STATUSES.has(raw.status.implementation_status)) {
      errors.push(`${statusPrefix}.implementation_status must be a valid implementation status.`)
    }
    if (!VALID_VERIFICATION_STATUSES.has(raw.status.runtime_verification)) {
      errors.push(`${statusPrefix}.runtime_verification must be NOT_REQUESTED | PENDING | PASS | FAIL.`)
    }
    if (!VALID_VERIFICATION_STATUSES.has(raw.status.ci_verification)) {
      errors.push(`${statusPrefix}.ci_verification must be NOT_REQUESTED | PENDING | PASS | FAIL.`)
    }
    if (!VALID_COMPARISON_STATUSES.has(raw.status.comparison_status)) {
      errors.push(`${statusPrefix}.comparison_status must be a valid comparison status.`)
    }
  }

  if (!VALID_FINAL_OUTCOMES.has(raw.final_outcome)) {
    errors.push(`${sourceLabel}: field "final_outcome" must be a valid terminal outcome.`)
  }
  if (!VALID_CANDIDATE_KINDS.has(raw.selected_candidate)) {
    errors.push(`${sourceLabel}: field "selected_candidate" must be PENDING | A | B | A' | B' | C.`)
  }
  if (raw.selected_attempt_id !== null && typeof raw.selected_attempt_id !== 'string') {
    errors.push(`${sourceLabel}: field "selected_attempt_id" must be a string or null.`)
  }
  if (raw.evidence_waiver_signed !== undefined && typeof raw.evidence_waiver_signed !== 'boolean') {
    errors.push(`${sourceLabel}: field "evidence_waiver_signed" must be a boolean when present.`)
  }
  if (raw.base_tree_hash_algorithm !== BASE_TREE_HASH_ALGORITHM) {
    errors.push(`${sourceLabel}: field "base_tree_hash_algorithm" must be "${BASE_TREE_HASH_ALGORITHM}".`)
  }
  if (typeof raw.base_a_tree_manifest_sha256 !== 'string' || !SHA256_PATTERN.test(raw.base_a_tree_manifest_sha256)) {
    errors.push(`${sourceLabel}: field "base_a_tree_manifest_sha256" must be a 64-char lowercase hex SHA-256.`)
  }
  if (raw.base_b_tree_manifest_sha256 !== null && typeof raw.base_b_tree_manifest_sha256 !== 'string') {
    errors.push(`${sourceLabel}: field "base_b_tree_manifest_sha256" must be a string or null.`)
  }
  if (!isPlainRecord(raw.frozen_contracts)) {
    errors.push(`${sourceLabel}: field "frozen_contracts" must be an object.`)
  }
  if (!isPlainRecord(raw.runtime_meta)) {
    errors.push(`${sourceLabel}: field "runtime_meta" must be an object.`)
  }
  if (!Array.isArray(raw.attempts)) {
    errors.push(`${sourceLabel}: field "attempts" must be an array.`)
  }
  if (!Array.isArray(raw.comparisons)) {
    errors.push(`${sourceLabel}: field "comparisons" must be an array.`)
  }
  if (!Array.isArray(raw.verifications)) {
    errors.push(`${sourceLabel}: field "verifications" must be an array.`)
  }
  const appliedLessons: ManifestAppliedLesson[] = []
  if (!Array.isArray(raw.applied_lessons)) {
    errors.push(`${sourceLabel}: field "applied_lessons" must be an array.`)
  } else {
    for (let i = 0; i < raw.applied_lessons.length; i += 1) {
      const entry = validateAppliedLessonEntry(
        raw.applied_lessons[i],
        `${sourceLabel}: applied_lessons[${i}]`,
        errors,
      )
      if (entry !== null) appliedLessons.push(entry)
    }
  }
  if (!isStringArray(raw.new_proposal_ids)) {
    errors.push(`${sourceLabel}: field "new_proposal_ids" must be an array of strings.`)
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  const statusObj = raw.status as Record<string, unknown>
  return {
    ok: true,
    value: {
      schema_version: 2,
      run_id: raw.run_id as string,
      repo_root: raw.repo_root as string,
      draft_id: raw.draft_id as string,
      task_prompt: raw.task_prompt as string,
      task_prompt_sha256: raw.task_prompt_sha256 as string,
      lifecycle_state: raw.lifecycle_state as 'active' | 'finalized',
      status: {
        implementation_status: statusObj.implementation_status as ImplementationStatus,
        runtime_verification: statusObj.runtime_verification as VerificationStatus,
        ci_verification: statusObj.ci_verification as VerificationStatus,
        comparison_status: statusObj.comparison_status as ComparisonStatus,
      },
      final_outcome: raw.final_outcome as FinalOutcome,
      selected_candidate: raw.selected_candidate as CandidateKind,
      selected_attempt_id: raw.selected_attempt_id as string | null,
      ...(typeof raw.evidence_waiver_signed === 'boolean'
        ? { evidence_waiver_signed: raw.evidence_waiver_signed }
        : {}),
      base_head: raw.base_head as string,
      stage0_tmp_dir: raw.stage0_tmp_dir as string,
      base_tree_hash_algorithm: BASE_TREE_HASH_ALGORITHM,
      base_a_tree_manifest_sha256: raw.base_a_tree_manifest_sha256 as string,
      base_b_tree_manifest_sha256: raw.base_b_tree_manifest_sha256 as string | null,
      frozen_contracts: raw.frozen_contracts as Readonly<Record<string, unknown>>,
      runtime_meta: raw.runtime_meta as Readonly<Record<string, unknown>>,
      attempts: raw.attempts as readonly unknown[],
      comparisons: raw.comparisons as readonly unknown[],
      verifications: raw.verifications as readonly unknown[],
      applied_lessons: appliedLessons,
      new_proposal_ids: raw.new_proposal_ids as readonly string[],
    },
  }
}

/**
 * Validate `$VEH_HOME/ve/workspaces.json`.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source file label.
 * @returns Validated `WorkspaceRegistryFile` or field-level errors.
 */
export function validateWorkspaceRegistry(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<WorkspaceRegistryFile> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: workspace registry must be a JSON object.`] }
  }
  const errors: string[] = []
  if (raw.schema_version !== 1) {
    errors.push(`${sourceLabel}: field "schema_version" must be 1.`)
  }
  if (!Array.isArray(raw.workspaces)) {
    errors.push(`${sourceLabel}: field "workspaces" must be an array.`)
  } else {
    for (let i = 0; i < raw.workspaces.length; i += 1) {
      const item: unknown = raw.workspaces[i]
      const prefix = `${sourceLabel}: workspaces[${i}]`
      if (!isPlainRecord(item)) {
        errors.push(`${prefix} must be an object.`)
        continue
      }
      checkNonEmptyStrings(item, ['repo_root', 'last_seen_at'], prefix, errors)
    }
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as WorkspaceRegistryFile }
}

/**
 * Validate `03-lessons.stats.json`.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source file label.
 * @returns Validated `LessonStatsFile` or field-level errors.
 */
export function validateLessonStatsFile(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<LessonStatsFile> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: lesson stats file must be a JSON object.`] }
  }
  const errors: string[] = []
  if (raw.schema_version !== 2) {
    errors.push(`${sourceLabel}: field "schema_version" must be 2.`)
  }
  if (!isStringArray(raw.aggregated_run_ids)) {
    errors.push(`${sourceLabel}: field "aggregated_run_ids" must be an array of strings.`)
  }
  if (!isPlainRecord(raw.lessons)) {
    errors.push(`${sourceLabel}: field "lessons" must be an object.`)
  } else {
    for (const [lessonId, entry] of Object.entries(raw.lessons)) {
      const prefix = `${sourceLabel}: lessons["${lessonId}"]`
      if (!isPlainRecord(entry)) {
        errors.push(`${prefix} must be an object.`)
        continue
      }
      if (!isNonNegativeInt(entry.hits)) {
        errors.push(`${prefix}.hits must be a non-negative integer.`)
      }
      if (entry.last_used !== null && typeof entry.last_used !== 'string') {
        errors.push(`${prefix}.last_used must be a string or null.`)
      }
      if (!isNonNegativeInt(entry.ineffective_streak)) {
        errors.push(`${prefix}.ineffective_streak must be a non-negative integer.`)
      }
      if (typeof entry.retirement_candidate !== 'boolean') {
        errors.push(`${prefix}.retirement_candidate must be a boolean.`)
      }
    }
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as LessonStatsFile }
}

/**
 * Validate one entry in `decision_journal.jsonl`.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source file/line label.
 * @returns Validated `DecisionJournalEntry` or field-level errors.
 */
export function validateDecisionJournalEntry(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<DecisionJournalEntry> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: decision journal entry must be a JSON object.`] }
  }
  const errors: string[] = []
  checkNonEmptyStrings(raw, JOURNAL_REQUIRED_STRINGS, sourceLabel, errors)
  if (!isPositiveInt(raw.decision_revision)) {
    errors.push(`${sourceLabel}: field "decision_revision" must be a positive integer.`)
  }
  if (!VALID_DECISION_KINDS.has(raw.decision)) {
    errors.push(`${sourceLabel}: field "decision" must be a valid decision kind.`)
  }
  if (!VALID_JOURNAL_STAGES.has(raw.stage)) {
    errors.push(`${sourceLabel}: field "stage" must be a valid journal stage.`)
  }
  if (raw.source_repo !== null && typeof raw.source_repo !== 'string') {
    errors.push(`${sourceLabel}: field "source_repo" must be a string or null.`)
  }
  checkOptionalStrings(raw, JOURNAL_OPTIONAL_STRINGS, sourceLabel, errors)
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as DecisionJournalEntry }
}

/**
 * Validate one entry in `reviewed_proposals.jsonl`.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source file/line label.
 * @returns Validated `ReviewedProposalEntry` or field-level errors.
 */
export function validateReviewedProposalEntry(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<ReviewedProposalEntry> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: reviewed proposal entry must be a JSON object.`] }
  }
  const errors: string[] = []
  checkNonEmptyStrings(raw, REVIEWED_REQUIRED_STRINGS, sourceLabel, errors)
  if (!VALID_TERMINAL_DECISIONS.has(raw.decision)) {
    errors.push(`${sourceLabel}: field "decision" must be merged_global | local_only | rejected.`)
  }
  checkOptionalStrings(raw, ['note'], sourceLabel, errors)
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as ReviewedProposalEntry }
}

/**
 * Validate one entry in `deferred_proposals.jsonl`, ensuring `next_review_at` parses as a finite timestamp.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source file/line label.
 * @returns Validated `DeferredProposalEntry` or field-level errors.
 */
export function validateDeferredProposalEntry(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<DeferredProposalEntry> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: deferred proposal entry must be a JSON object.`] }
  }
  const errors: string[] = []
  checkNonEmptyStrings(raw, DEFERRED_REQUIRED_STRINGS, sourceLabel, errors)
  if (isNonEmptyString(raw.next_review_at) && !Number.isFinite(Date.parse(raw.next_review_at))) {
    errors.push(`${sourceLabel}: field "next_review_at" must be a valid ISO timestamp.`)
  }
  if (!VALID_DEFERRED_STATUSES.has(raw.status)) {
    errors.push(`${sourceLabel}: field "status" must be active | resolved.`)
  }
  checkOptionalStrings(raw, ['note'], sourceLabel, errors)
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as DeferredProposalEntry }
}

/**
 * Validate a foreman draft `state.json` payload.
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source file label.
 * @returns Validated `DraftState` or field-level errors.
 */
export function validateDraftState(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<DraftState> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: draft state must be a JSON object.`] }
  }
  const errors: string[] = []
  if (raw.schema_version !== 2) {
    errors.push(`${sourceLabel}: field "schema_version" must be 2.`)
  }
  checkNonEmptyStrings(raw, DRAFT_REQUIRED_STRINGS, sourceLabel, errors)
  if (typeof raw.requirement !== 'string') {
    errors.push(`${sourceLabel}: field "requirement" must be a string.`)
  }
  if (!VALID_DRAFT_STATUSES.has(raw.status)) {
    errors.push(`${sourceLabel}: field "status" must be a valid draft status.`)
  }
  if (!VALID_BASIS_STATUSES.has(raw.basis_status)) {
    errors.push(`${sourceLabel}: field "basis_status" must be FRESH | BASIS_STALE.`)
  }
  if (!isPositiveInt(raw.revision)) {
    errors.push(`${sourceLabel}: field "revision" must be a positive integer.`)
  }
  if (!isStringArray(raw.attachment_hashes)) {
    errors.push(`${sourceLabel}: field "attachment_hashes" must be an array of strings.`)
  }
  if (!isStringRecord(raw.frozen_basis_hashes)) {
    errors.push(`${sourceLabel}: field "frozen_basis_hashes" must be a string hash map.`)
  }
  if (!isStringArray(raw.open_blockers)) {
    errors.push(`${sourceLabel}: field "open_blockers" must be an array of strings.`)
  }
  for (const field of DRAFT_NULLABLE_STRINGS) {
    if (raw[field] !== null && typeof raw[field] !== 'string') {
      errors.push(`${sourceLabel}: field "${field}" must be a string or null.`)
    }
  }
  for (const field of DRAFT_OPTIONAL_NULLABLE_STRINGS) {
    if (raw[field] !== undefined && raw[field] !== null && typeof raw[field] !== 'string') {
      errors.push(`${sourceLabel}: field "${field}" must be a string, null, or undefined.`)
    }
  }
  if (raw.basis_override_ack !== null) {
    const ack = raw.basis_override_ack
    const prefix = `${sourceLabel}: basis_override_ack`
    if (!isPlainRecord(ack)) {
      errors.push(`${prefix} must be an object or null.`)
    } else {
      if (ack.acknowledged !== true) {
        errors.push(`${prefix}.acknowledged must be true.`)
      }
      if (ack.acknowledged_by !== 'user') {
        errors.push(`${prefix}.acknowledged_by must be "user".`)
      }
      if (!isNonEmptyString(ack.acknowledged_at)) {
        errors.push(`${prefix}.acknowledged_at must be a non-empty string.`)
      }
      if (!isStringRecord(ack.frozen_basis_hashes)) {
        errors.push(`${prefix}.frozen_basis_hashes must be a string hash map.`)
      }
      if (!isStringRecord(ack.current_basis_hashes)) {
        errors.push(`${prefix}.current_basis_hashes must be a string hash map.`)
      }
    }
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as DraftState }
}

/**
 * Validate `$VEH_HOME/ve/meta.json` (`SeedMetaFile`).
 *
 * @param raw - Parsed JSON value.
 * @param sourceLabel - Source file label.
 * @returns Validated `SeedMetaFile` or field-level errors.
 */
export function validateSeedMetaFile(
  raw: unknown,
  sourceLabel: string,
): ValidationResult<SeedMetaFile> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: seed meta must be a JSON object.`] }
  }
  const errors: string[] = []
  if (!isPositiveInt(raw.schema_version)) {
    errors.push(`${sourceLabel}: field "schema_version" must be a positive integer.`)
  }
  if (!isNonEmptyString(raw.seed_version)) {
    errors.push(`${sourceLabel}: field "seed_version" must be a non-empty string.`)
  }
  if (!isStringRecord(raw.files)) {
    errors.push(`${sourceLabel}: field "files" must be a string hash map.`)
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: raw as unknown as SeedMetaFile }
}

/**
 * Validate an arbitrary parsed JSON value against the strict `ExternalReviewRecord` schema.
 *
 * Preserves the `{ ok: true, record } | { ok: false, errors }` return contract.
 *
 * @param raw - Unknown parsed JSON payload.
 * @param sourceLabel - File or identifier label included in every validation error.
 * @returns Validated record or list of concrete field-level errors.
 */
export function validateExternalReviewRecord(
  raw: unknown,
  sourceLabel: string,
): { readonly ok: true; readonly record: ExternalReviewRecord } | { readonly ok: false; readonly errors: readonly string[] } {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`${sourceLabel}: review record must be a JSON object.`] }
  }

  const errors: string[] = []
  checkNonEmptyStrings(raw, REVIEW_REQUIRED_TOP_STRINGS, sourceLabel, errors)

  if (!VALID_TARGET_STATES.has(raw.target_state)) {
    errors.push(`${sourceLabel}: field "target_state" must be one of DRAFT | FROZEN.`)
  }

  if (typeof raw.prompt_sha256 !== 'string' || !SHA256_PATTERN.test(raw.prompt_sha256)) {
    errors.push(`${sourceLabel}: field "prompt_sha256" must be a 64-char lowercase hex SHA-256.`)
  }

  for (const field of REVIEW_REQUIRED_TOP_BOOLEANS) {
    if (typeof raw[field] !== 'boolean') {
      errors.push(`${sourceLabel}: field "${field}" must be a boolean.`)
    }
  }

  if (!VALID_REVIEW_VERDICTS.has(raw.verdict)) {
    errors.push(`${sourceLabel}: field "verdict" must be one of READY | FIX_BEFORE_FREEZE | SUPERSEDE_AND_REVISE | PROMPT_HASH_MISMATCH.`)
  }

  if (!Array.isArray(raw.findings)) {
    errors.push(`${sourceLabel}: field "findings" must be an array.`)
  } else {
    for (let i = 0; i < raw.findings.length; i += 1) {
      const item: unknown = raw.findings[i]
      const prefix = `${sourceLabel}: findings[${i}]`
      if (!isPlainRecord(item)) {
        errors.push(`${prefix} must be an object.`)
        continue
      }
      if (!isNonEmptyString(item.finding_id)) {
        errors.push(`${prefix}.finding_id must be a non-empty string.`)
      }
      if (!VALID_REVIEW_SEVERITIES.has(item.severity)) {
        errors.push(`${prefix}.severity must be one of P0 | P1 | P2.`)
      }
      for (const field of REVIEW_REQUIRED_FINDING_STRINGS) {
        if (typeof item[field] !== 'string') {
          errors.push(`${prefix}.${field} must be a string.`)
        }
      }
      if (!VALID_FINDING_STATUSES.has(item.status)) {
        errors.push(`${prefix}.status must be one of OPEN | ACCEPTED | REJECTED | DEFERRED | FIXED | NEEDS_RECONFIRM.`)
      }
      if (item.fixed_in_version !== null && typeof item.fixed_in_version !== 'string') {
        errors.push(`${prefix}.fixed_in_version must be a string or null.`)
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return { ok: true, record: raw as unknown as ExternalReviewRecord }
}
