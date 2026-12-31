/**
 * Single-source-of-truth runtime JSON/JSONL parsers and entity schema validators
 * for `@deepseek-ai/dsh-command-ve`. Zero external dependencies.
 *
 * @module @deepseek-ai/dsh-command-ve/schemas
 */

import type {
  BasisOverrideAck,
  BasisStatus,
  CandidateKind,
  ComparisonStatus,
  DecisionJournalEntry,
  DecisionJournalStage,
  DeferredProposalEntry,
  DraftState,
  DraftStatus,
  DualReviewMode,
  DualReviewPhase,
  ExternalReviewAuditMode,
  ExternalReviewKind,
  ExternalReviewRecord,
  ExternalReviewStopReason,
  FinalOutcome,
  ImplementationStatus,
  LessonOutcome,
  LessonStatEntry,
  LessonStatsFile,
  ManifestAppliedLesson,
  ManifestDualReviewRecord,
  ManifestStageGateRecord,
  ProposalRecord,
  ReviewedProposalEntry,
  ReviewFinding,
  ReviewFindingStatus,
  ReviewSeverity,
  ReviewVerdict,
  RunManifest,
  SeedMetaFile,
  SmallScopeExemptionEvidence,
  SubagentFailureEvent,
  SubagentFailureGuard,
  SubagentFailureToolName,
  ValidatedRunManifest,
  VeDecisionKind,
  VerificationStatus,
  WorkflowStageId,
  WorkspaceRegistryEntry,
  WorkspaceRegistryFile,
} from './types.ts'
import {
  AUDIT_MODES,
  BASIS_STATUSES,
  CANDIDATE_KINDS,
  COMPARISON_STATUSES,
  DECISION_KINDS,
  DEFERRED_STATUSES,
  DRAFT_STATUSES,
  DUAL_REVIEW_ALLOWED_KEY_LIST,
  DUAL_REVIEW_MODES,
  DUAL_REVIEW_PHASES,
  EARLY_ESCALATION_STOP_REASONS,
  EXTERNAL_REVIEW_NEW_PROTOCOL_ALLOWED_KEY_LIST,
  FINAL_OUTCOMES,
  FINDING_STATUSES,
  formatAllowedKeys,
  formatAllowedValues,
  IMPLEMENTATION_STATUSES,
  JOURNAL_STAGES,
  LESSON_ALLOWED_KEY_LIST,
  LESSON_OUTCOMES,
  LIFECYCLE_STATES,
  MANIFEST_ALLOWED_KEY_LIST,
  MANIFEST_STATUS_ALLOWED_KEY_LIST,
  PROPOSAL_STATUSES,
  READ_ONLY_STOP_REASONS,
  REVISABLE_ESCALATION_STOP_REASONS,
  REVISABLE_STOP_REASONS,
  REVIEW_KINDS,
  REVIEW_SEVERITIES,
  REVIEW_VERDICTS,
  SMALL_SCOPE_EXEMPTION_ALLOWED_KEY_LIST,
  SMALL_SCOPE_EXEMPTION_KINDS,
  STAGE_GATE_ALLOWED_KEY_LIST,
  STOP_REASONS,
  SUBAGENT_FAILURE_EVENT_ALLOWED_KEY_LIST,
  SUBAGENT_FAILURE_GUARD_ALLOWED_KEY_LIST,
  SUBAGENT_FAILURE_TOOL_NAMES,
  TARGET_STATES,
  TERMINAL_DECISIONS,
  VERIFICATION_STATUSES,
  WORKFLOW_STAGE_IDS,
} from './validation-hints.ts'

export { WORKFLOW_STAGE_IDS } from './validation-hints.ts'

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

const VALID_PROPOSAL_STATUSES: ReadonlySet<unknown> = new Set(PROPOSAL_STATUSES)
const VALID_LIFECYCLE_STATES: ReadonlySet<unknown> = new Set(LIFECYCLE_STATES)
const VALID_LESSON_OUTCOMES: ReadonlySet<unknown> = new Set(LESSON_OUTCOMES)
const VALID_DECISION_KINDS: ReadonlySet<unknown> = new Set(DECISION_KINDS)
const VALID_TERMINAL_DECISIONS: ReadonlySet<unknown> = new Set(TERMINAL_DECISIONS)
const VALID_JOURNAL_STAGES: ReadonlySet<unknown> = new Set(JOURNAL_STAGES)
const VALID_DEFERRED_STATUSES: ReadonlySet<unknown> = new Set(DEFERRED_STATUSES)
const VALID_DRAFT_STATUSES: ReadonlySet<unknown> = new Set(DRAFT_STATUSES)
const VALID_BASIS_STATUSES: ReadonlySet<unknown> = new Set(BASIS_STATUSES)
const VALID_TARGET_STATES: ReadonlySet<unknown> = new Set(TARGET_STATES)
const VALID_REVIEW_VERDICTS: ReadonlySet<unknown> = new Set(REVIEW_VERDICTS)
const VALID_REVIEW_SEVERITIES: ReadonlySet<unknown> = new Set(REVIEW_SEVERITIES)
const VALID_FINDING_STATUSES: ReadonlySet<unknown> = new Set(FINDING_STATUSES)

const VALID_IMPLEMENTATION_STATUSES: ReadonlySet<unknown> = new Set(IMPLEMENTATION_STATUSES)
const VALID_VERIFICATION_STATUSES: ReadonlySet<unknown> = new Set(VERIFICATION_STATUSES)
const VALID_COMPARISON_STATUSES: ReadonlySet<unknown> = new Set(COMPARISON_STATUSES)
const VALID_FINAL_OUTCOMES: ReadonlySet<unknown> = new Set(FINAL_OUTCOMES)
const VALID_CANDIDATE_KINDS: ReadonlySet<unknown> = new Set(CANDIDATE_KINDS)

const BASE_TREE_HASH_ALGORITHM = 'sha256-sorted-relpath-type-mode-hash' as const

const PROPOSAL_REQUIRED_STRINGS = ['prop_id', 'run_id', 'target_file', 'summary', 'patch'] as const
const PROPOSAL_OPTIONAL_STRINGS = ['decision_id', 'source_repo'] as const
const LESSON_REQUIRED_STRINGS = ['namespaced_id', 'ring', 'origin_sha256'] as const
const LESSON_ALLOWED_KEYS: ReadonlySet<string> = new Set(LESSON_ALLOWED_KEY_LIST)
const MANIFEST_REQUIRED_STRINGS = [
  'run_id',
  'repo_root',
  'draft_id',
  'task_prompt',
  'base_head',
  'stage0_tmp_dir',
] as const
const MANIFEST_STATUS_ALLOWED_KEYS: ReadonlySet<string> = new Set(MANIFEST_STATUS_ALLOWED_KEY_LIST)
const VALID_WORKFLOW_STAGE_IDS: ReadonlySet<unknown> = new Set(WORKFLOW_STAGE_IDS)

/**
 * Type guard checking whether an unknown value is a valid `WorkflowStageId`.
 *
 * @param value - Unknown value to inspect.
 * @returns `true` if `value` is one of the 7 canonical workflow stage identifiers.
 */
export function isWorkflowStageId(value: unknown): value is WorkflowStageId {
  return VALID_WORKFLOW_STAGE_IDS.has(value)
}

const VALID_DUAL_REVIEW_PHASES: ReadonlySet<unknown> = new Set(DUAL_REVIEW_PHASES)
const VALID_DUAL_REVIEW_MODES: ReadonlySet<unknown> = new Set(DUAL_REVIEW_MODES)
const DUAL_REVIEW_ALLOWED_KEYS: ReadonlySet<string> = new Set(DUAL_REVIEW_ALLOWED_KEY_LIST)
const DUAL_REVIEW_REQUIRED_STRINGS = [
  'review_round_id',
  'reviewer_a',
  'reviewer_b',
  'focus_a',
  'focus_b',
  'report_ref',
] as const
const DUAL_REVIEW_REQUIRED_BOOLEANS = [
  'swapped_focus_completed',
  'cross_exam_completed',
] as const
const DUAL_REVIEW_REQUIRED_COUNTS = ['p0_count', 'p1_count', 'p2_count'] as const
const DUAL_REVIEW_OPTIONAL_COUNTS = ['initial_p0_count', 'initial_p1_count', 'initial_p2_count'] as const
const SMALL_SCOPE_EXEMPTION_ALLOWED_KEYS: ReadonlySet<string> = new Set(SMALL_SCOPE_EXEMPTION_ALLOWED_KEY_LIST)
const STAGE_GATE_ALLOWED_KEYS: ReadonlySet<string> = new Set(STAGE_GATE_ALLOWED_KEY_LIST)
const VALID_SUBAGENT_FAILURE_TOOL_NAMES: ReadonlySet<unknown> = new Set(SUBAGENT_FAILURE_TOOL_NAMES)
const SUBAGENT_FAILURE_GUARD_ALLOWED_KEYS: ReadonlySet<string> = new Set(SUBAGENT_FAILURE_GUARD_ALLOWED_KEY_LIST)
const SUBAGENT_FAILURE_EVENT_ALLOWED_KEYS: ReadonlySet<string> = new Set(SUBAGENT_FAILURE_EVENT_ALLOWED_KEY_LIST)
const MANIFEST_ALLOWED_KEYS: ReadonlySet<string> = new Set(MANIFEST_ALLOWED_KEY_LIST)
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
    const value: unknown = JSON.parse(raw)
    return { ok: true, value }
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
    return {
      ok: false,
      errors: [
        `${sourceLabel}: proposal record must be a JSON object with required fields: prop_id, run_id, target_file, summary, patch, status.`,
      ],
    }
  }
  const errors: string[] = []
  checkNonEmptyStrings(raw, PROPOSAL_REQUIRED_STRINGS, sourceLabel, errors)
  if (!VALID_PROPOSAL_STATUSES.has(raw.status)) {
    errors.push(`${sourceLabel}: field "status" must be a valid proposal status. ${formatAllowedValues(PROPOSAL_STATUSES)}`)
  }
  checkOptionalStrings(raw, PROPOSAL_OPTIONAL_STRINGS, sourceLabel, errors)
  return errors.length > 0
    ? { ok: false, errors }
    : {
      ok: true,
      value: {
        prop_id: raw.prop_id as string,
        run_id: raw.run_id as string,
        target_file: raw.target_file as string,
        summary: raw.summary as string,
        patch: raw.patch as string,
        status: raw.status as ProposalRecord['status'],
        ...(raw.decision_id !== undefined ? { decision_id: raw.decision_id as string } : {}),
        ...(raw.source_repo !== undefined ? { source_repo: raw.source_repo as string } : {}),
      },
    }
}

function validateAppliedLessonEntry(
  item: unknown,
  prefix: string,
  errors: string[],
): ManifestAppliedLesson | null {
  if (!isPlainRecord(item)) {
    errors.push(`${prefix} must be an object. ${formatAllowedKeys(LESSON_ALLOWED_KEY_LIST)}`)
    return null
  }
  const startLen = errors.length
  for (const key of Object.keys(item)) {
    if (!LESSON_ALLOWED_KEYS.has(key)) {
      errors.push(`${prefix}: unexpected property "${key}". ${formatAllowedKeys(LESSON_ALLOWED_KEY_LIST)}`)
    }
  }
  checkNonEmptyStrings(item, LESSON_REQUIRED_STRINGS, prefix, errors)
  if (!VALID_LESSON_OUTCOMES.has(item.outcome)) {
    errors.push(`${prefix}: field "outcome" is invalid. ${formatAllowedValues(LESSON_OUTCOMES)}`)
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

function validateSmallScopeExemption(
  raw: unknown,
  prefix: string,
  errors: string[],
): SmallScopeExemptionEvidence | null {
  if (raw === null) return null
  if (!isPlainRecord(raw)) {
    errors.push(`${prefix} must be an object or null. ${formatAllowedKeys(SMALL_SCOPE_EXEMPTION_ALLOWED_KEY_LIST)}`)
    return null
  }
  const startLen = errors.length
  for (const key of Object.keys(raw)) {
    if (!SMALL_SCOPE_EXEMPTION_ALLOWED_KEYS.has(key)) {
      errors.push(`${prefix}: unexpected property "${key}". ${formatAllowedKeys(SMALL_SCOPE_EXEMPTION_ALLOWED_KEY_LIST)}`)
    }
  }
  if (raw.kind !== 'doc' && raw.kind !== 'code') {
    errors.push(`${prefix}.kind is invalid. ${formatAllowedValues(SMALL_SCOPE_EXEMPTION_KINDS)}`)
  }
  if (typeof raw.touches_arch_or_state_machine !== 'boolean') {
    errors.push(`${prefix}.touches_arch_or_state_machine must be a boolean.`)
  }
  if (typeof raw.touches_security_or_schema !== 'boolean') {
    errors.push(`${prefix}.touches_security_or_schema must be a boolean.`)
  }
  if (raw.changed_files !== undefined && !isNonNegativeInt(raw.changed_files)) {
    errors.push(`${prefix}.changed_files must be a non-negative integer when present.`)
  }
  if (raw.changed_lines !== undefined && !isNonNegativeInt(raw.changed_lines)) {
    errors.push(`${prefix}.changed_lines must be a non-negative integer when present.`)
  }
  if (raw.target_doc_total_lines !== undefined && !isNonNegativeInt(raw.target_doc_total_lines)) {
    errors.push(`${prefix}.target_doc_total_lines must be a non-negative integer when present.`)
  }
  if (raw.evidence_ref !== undefined && !isNonEmptyString(raw.evidence_ref)) {
    errors.push(`${prefix}.evidence_ref must be a non-empty string when present.`)
  }
  if (errors.length > startLen) {
    return null
  }
  return {
    kind: raw.kind as 'doc' | 'code',
    touches_arch_or_state_machine: raw.touches_arch_or_state_machine as boolean,
    touches_security_or_schema: raw.touches_security_or_schema as boolean,
    ...(typeof raw.changed_files === 'number' ? { changed_files: raw.changed_files } : {}),
    ...(typeof raw.changed_lines === 'number' ? { changed_lines: raw.changed_lines } : {}),
    ...(typeof raw.target_doc_total_lines === 'number' ? { target_doc_total_lines: raw.target_doc_total_lines } : {}),
    ...(typeof raw.evidence_ref === 'string' ? { evidence_ref: raw.evidence_ref } : {}),
  }
}

function validateDualReviewEntry(
  item: unknown,
  prefix: string,
  errors: string[],
): ManifestDualReviewRecord | null {
  if (!isPlainRecord(item)) {
    errors.push(`${prefix} must be an object. ${formatAllowedKeys(DUAL_REVIEW_ALLOWED_KEY_LIST)}`)
    return null
  }
  const startLen = errors.length
  for (const key of Object.keys(item)) {
    if (!DUAL_REVIEW_ALLOWED_KEYS.has(key)) {
      errors.push(`${prefix}: unexpected property "${key}". ${formatAllowedKeys(DUAL_REVIEW_ALLOWED_KEY_LIST)}`)
    }
  }
  checkNonEmptyStrings(item, DUAL_REVIEW_REQUIRED_STRINGS, prefix, errors)
  if (!VALID_DUAL_REVIEW_PHASES.has(item.phase)) {
    errors.push(`${prefix}: field "phase" must be a valid dual review phase. ${formatAllowedValues(DUAL_REVIEW_PHASES)}`)
  }
  if (!isPositiveInt(item.round)) {
    errors.push(`${prefix}: field "round" must be a positive integer.`)
  }
  if (item.rework_batch !== undefined) {
    if (!isPositiveInt(item.rework_batch)) {
      errors.push(`${prefix}: field "rework_batch" must be a positive integer when present.`)
    } else if (
      VALID_DUAL_REVIEW_PHASES.has(item.phase)
      && item.phase !== 'stage_5_rework'
      && item.phase !== 'post_finalize_rework'
    ) {
      errors.push(
        `${prefix}: field "rework_batch" is only allowed for rework phases ("stage_5_rework" or "post_finalize_rework").`,
      )
    }
  }
  if (!VALID_DUAL_REVIEW_MODES.has(item.mode)) {
    errors.push(`${prefix}: field "mode" is invalid. ${formatAllowedValues(DUAL_REVIEW_MODES)}`)
  }
  for (const field of DUAL_REVIEW_REQUIRED_BOOLEANS) {
    if (typeof item[field] !== 'boolean') {
      errors.push(`${prefix}: field "${field}" must be a boolean.`)
    }
  }
  for (const field of DUAL_REVIEW_REQUIRED_COUNTS) {
    if (!isNonNegativeInt(item[field])) {
      errors.push(`${prefix}: field "${field}" must be a non-negative integer.`)
    }
  }
  if (item.triggered_code_change !== undefined && typeof item.triggered_code_change !== 'boolean') {
    errors.push(`${prefix}: field "triggered_code_change" must be a boolean when present.`)
  }
  for (const field of DUAL_REVIEW_OPTIONAL_COUNTS) {
    if (item[field] !== undefined && !isNonNegativeInt(item[field])) {
      errors.push(`${prefix}: field "${field}" must be a non-negative integer when present.`)
    }
  }
  const exemption = validateSmallScopeExemption(
    item.small_scope_exemption,
    `${prefix}.small_scope_exemption`,
    errors,
  )
  if (errors.length > startLen) {
    return null
  }
  return {
    review_round_id: item.review_round_id as string,
    phase: item.phase as DualReviewPhase,
    round: item.round as number,
    ...(typeof item.rework_batch === 'number' ? { rework_batch: item.rework_batch } : {}),
    reviewer_a: item.reviewer_a as string,
    reviewer_b: item.reviewer_b as string,
    focus_a: item.focus_a as string,
    focus_b: item.focus_b as string,
    mode: item.mode as DualReviewMode,
    swapped_focus_completed: item.swapped_focus_completed as boolean,
    small_scope_exemption: exemption,
    p0_count: item.p0_count as number,
    p1_count: item.p1_count as number,
    p2_count: item.p2_count as number,
    cross_exam_completed: item.cross_exam_completed as boolean,
    report_ref: item.report_ref as string,
    ...(typeof item.triggered_code_change === 'boolean' ? { triggered_code_change: item.triggered_code_change } : {}),
    ...(typeof item.initial_p0_count === 'number' ? { initial_p0_count: item.initial_p0_count } : {}),
    ...(typeof item.initial_p1_count === 'number' ? { initial_p1_count: item.initial_p1_count } : {}),
    ...(typeof item.initial_p2_count === 'number' ? { initial_p2_count: item.initial_p2_count } : {}),
  }
}

function validateStageGateEntry(
  item: unknown,
  prefix: string,
  errors: string[],
): ManifestStageGateRecord | null {
  if (!isPlainRecord(item)) {
    errors.push(`${prefix} must be an object. ${formatAllowedKeys(STAGE_GATE_ALLOWED_KEY_LIST)}`)
    return null
  }
  const startLen = errors.length
  for (const key of Object.keys(item)) {
    if (!STAGE_GATE_ALLOWED_KEYS.has(key)) {
      errors.push(`${prefix}: unexpected property "${key}". ${formatAllowedKeys(STAGE_GATE_ALLOWED_KEY_LIST)}`)
    }
  }
  if (!isWorkflowStageId(item.stage)) {
    errors.push(`${prefix}: field "stage" must be a valid WorkflowStageId. ${formatAllowedValues(WORKFLOW_STAGE_IDS)}`)
  }
  if (typeof item.passed !== 'boolean') {
    errors.push(`${prefix}: field "passed" must be a boolean.`)
  }
  if (!isNonEmptyString(item.checked_at) || !Number.isFinite(Date.parse(item.checked_at))) {
    errors.push(`${prefix}: field "checked_at" must be a valid ISO-8601 timestamp string.`)
  }
  if (!Array.isArray(item.required_artifacts) || !item.required_artifacts.every(isNonEmptyString)) {
    errors.push(`${prefix}: field "required_artifacts" must be an array of non-empty strings.`)
  }
  if (!Array.isArray(item.dual_review_ids) || !item.dual_review_ids.every(isNonEmptyString)) {
    errors.push(`${prefix}: field "dual_review_ids" must be an array of non-empty strings.`)
  }
  if (errors.length > startLen) {
    return null
  }
  return {
    stage: item.stage as WorkflowStageId,
    passed: item.passed as boolean,
    checked_at: item.checked_at as string,
    required_artifacts: item.required_artifacts as readonly string[],
    dual_review_ids: item.dual_review_ids as readonly string[],
  }
}

function validateSubagentFailureEvent(
  item: unknown,
  prefix: string,
  errors: string[],
): SubagentFailureEvent | null {
  if (!isPlainRecord(item)) {
    errors.push(`${prefix} must be an object. ${formatAllowedKeys(SUBAGENT_FAILURE_EVENT_ALLOWED_KEY_LIST)}`)
    return null
  }
  const startLen = errors.length
  for (const key of Object.keys(item)) {
    if (!SUBAGENT_FAILURE_EVENT_ALLOWED_KEYS.has(key)) {
      errors.push(`${prefix}: unexpected property "${key}". ${formatAllowedKeys(SUBAGENT_FAILURE_EVENT_ALLOWED_KEY_LIST)}`)
    }
  }
  if (!isNonEmptyString(item.occurred_at) || !Number.isFinite(Date.parse(item.occurred_at))) {
    errors.push(`${prefix}: field "occurred_at" must be a valid ISO-8601 timestamp string.`)
  }
  if (!isWorkflowStageId(item.stage)) {
    errors.push(`${prefix}: field "stage" must be a valid WorkflowStageId. ${formatAllowedValues(WORKFLOW_STAGE_IDS)}`)
  }
  if (!isNonEmptyString(item.agent_role)) {
    errors.push(`${prefix}: field "agent_role" must be a non-empty string.`)
  }
  if (!VALID_SUBAGENT_FAILURE_TOOL_NAMES.has(item.tool_name)) {
    errors.push(`${prefix}: field "tool_name" is invalid. ${formatAllowedValues(SUBAGENT_FAILURE_TOOL_NAMES)}`)
  }
  if (!isNonEmptyString(item.error_summary)) {
    errors.push(`${prefix}: field "error_summary" must be a non-empty string.`)
  }
  if (errors.length > startLen) {
    return null
  }
  return {
    occurred_at: item.occurred_at as string,
    stage: item.stage as WorkflowStageId,
    agent_role: item.agent_role as string,
    tool_name: item.tool_name as SubagentFailureToolName,
    error_summary: item.error_summary as string,
  }
}

function validateSubagentFailureGuard(
  item: unknown,
  prefix: string,
  errors: string[],
): SubagentFailureGuard | null {
  if (!isPlainRecord(item)) {
    errors.push(`${prefix} must be an object. ${formatAllowedKeys(SUBAGENT_FAILURE_GUARD_ALLOWED_KEY_LIST)}`)
    return null
  }
  const startLen = errors.length
  for (const key of Object.keys(item)) {
    if (!SUBAGENT_FAILURE_GUARD_ALLOWED_KEYS.has(key)) {
      errors.push(`${prefix}: unexpected property "${key}". ${formatAllowedKeys(SUBAGENT_FAILURE_GUARD_ALLOWED_KEY_LIST)}`)
    }
  }
  const hasConsecutiveFailures = isNonNegativeInt(item.consecutive_failures)
  if (!hasConsecutiveFailures) {
    errors.push(`${prefix}: field "consecutive_failures" must be an integer >= 0.`)
  }
  const hasThreshold = typeof item.threshold === 'number' && Number.isInteger(item.threshold) && item.threshold >= 2
  if (!hasThreshold) {
    errors.push(`${prefix}: field "threshold" must be an integer >= 2.`)
  }
  const hasTripped = typeof item.tripped === 'boolean'
  if (!hasTripped) {
    errors.push(`${prefix}: field "tripped" must be a boolean.`)
  }
  const hasHaltedAtStage = item.halted_at_stage === null || isWorkflowStageId(item.halted_at_stage)
  if (!hasHaltedAtStage) {
    errors.push(`${prefix}: field "halted_at_stage" must be null or a valid WorkflowStageId. ${formatAllowedValues(WORKFLOW_STAGE_IDS)}`)
  }
  if (typeof item.progress_reported_to_user !== 'boolean') {
    errors.push(`${prefix}: field "progress_reported_to_user" must be a boolean.`)
  }
  if (item.last_error !== null && typeof item.last_error !== 'string') {
    errors.push(`${prefix}: field "last_error" must be a string or null.`)
  }
  const events: SubagentFailureEvent[] = []
  if (!Array.isArray(item.events)) {
    errors.push(`${prefix}: field "events" must be an array.`)
  } else {
    for (let i = 0; i < item.events.length; i += 1) {
      const ev = validateSubagentFailureEvent(item.events[i], `${prefix}.events[${i}]`, errors)
      if (ev !== null) events.push(ev)
    }
  }
  if (hasConsecutiveFailures && hasThreshold && hasTripped) {
    const consecutive = item.consecutive_failures as number
    const threshold = item.threshold as number
    const tripped = item.tripped as boolean
    if (consecutive >= threshold && !tripped) {
      errors.push(`${prefix}: field "tripped" must be true when consecutive_failures (${consecutive}) >= threshold (${threshold}).`)
    }
    if (tripped) {
      if (consecutive < threshold) {
        errors.push(`${prefix}: field "consecutive_failures" (${consecutive}) must be >= threshold (${threshold}) when tripped is true.`)
      }
      if (item.halted_at_stage === null) {
        errors.push(`${prefix}: field "halted_at_stage" must be a non-null WorkflowStageId when tripped is true.`)
      }
      if (!isNonEmptyString(item.last_error)) {
        errors.push(`${prefix}: field "last_error" must be a non-empty string when tripped is true.`)
      }
      if (Array.isArray(item.events) && item.events.length < threshold) {
        errors.push(`${prefix}: field "events" must contain at least ${threshold} entries when tripped is true (got ${item.events.length}).`)
      }
      const lastEvent = events.at(-1)
      if (hasHaltedAtStage && typeof item.halted_at_stage === 'string' && lastEvent !== undefined && item.halted_at_stage !== lastEvent.stage) {
        errors.push(`${prefix}: field "halted_at_stage" ("${item.halted_at_stage}") must match the last failure event stage ("${lastEvent.stage}").`)
      }
    }
  }
  if (errors.length > startLen) {
    return null
  }
  return {
    consecutive_failures: item.consecutive_failures as number,
    threshold: item.threshold as number,
    tripped: item.tripped as boolean,
    halted_at_stage: item.halted_at_stage as WorkflowStageId | null,
    progress_reported_to_user: item.progress_reported_to_user as boolean,
    last_error: item.last_error as string | null,
    events,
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
    return {
      ok: false,
      errors: [
        `${sourceLabel}: manifest must be a JSON object with schema_version=2, run_id, lifecycle_state, and applied_lessons (when finalized).`,
      ],
    }
  }
  const errors: string[] = []
  if (raw.schema_version !== 2) {
    errors.push(`${sourceLabel}: field "schema_version" must be 2.`)
  }
  if (!isNonEmptyString(raw.run_id)) {
    errors.push(`${sourceLabel}: field "run_id" must be a non-empty string.`)
  }
  if (!VALID_LIFECYCLE_STATES.has(raw.lifecycle_state)) {
    errors.push(`${sourceLabel}: field "lifecycle_state" is invalid. ${formatAllowedValues(LIFECYCLE_STATES)}`)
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
    return {
      ok: false,
      errors: [
        `${sourceLabel}: manifest must be a JSON object. ${formatAllowedKeys(MANIFEST_ALLOWED_KEY_LIST)}`,
      ],
    }
  }
  const errors: string[] = []
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_ALLOWED_KEYS.has(key)) {
      errors.push(`${sourceLabel}: unexpected property "${key}". ${formatAllowedKeys(MANIFEST_ALLOWED_KEY_LIST)}`)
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
    errors.push(`${sourceLabel}: field "lifecycle_state" is invalid. ${formatAllowedValues(LIFECYCLE_STATES)}`)
  }

  if (!isPlainRecord(raw.status)) {
    errors.push(`${sourceLabel}: field "status" must be an object. ${formatAllowedKeys(MANIFEST_STATUS_ALLOWED_KEY_LIST)}`)
  } else {
    const statusPrefix = `${sourceLabel}: status`
    for (const key of Object.keys(raw.status)) {
      if (!MANIFEST_STATUS_ALLOWED_KEYS.has(key)) {
        errors.push(`${statusPrefix}: unexpected property "${key}". ${formatAllowedKeys(MANIFEST_STATUS_ALLOWED_KEY_LIST)}`)
      }
    }
    if (!VALID_IMPLEMENTATION_STATUSES.has(raw.status.implementation_status)) {
      errors.push(`${statusPrefix}.implementation_status must be a valid implementation status. ${formatAllowedValues(IMPLEMENTATION_STATUSES)}`)
    }
    if (!VALID_VERIFICATION_STATUSES.has(raw.status.runtime_verification)) {
      errors.push(`${statusPrefix}.runtime_verification is invalid. ${formatAllowedValues(VERIFICATION_STATUSES)}`)
    }
    if (!VALID_VERIFICATION_STATUSES.has(raw.status.ci_verification)) {
      errors.push(`${statusPrefix}.ci_verification is invalid. ${formatAllowedValues(VERIFICATION_STATUSES)}`)
    }
    if (!VALID_COMPARISON_STATUSES.has(raw.status.comparison_status)) {
      errors.push(`${statusPrefix}.comparison_status must be a valid comparison status. ${formatAllowedValues(COMPARISON_STATUSES)}`)
    }
  }

  if (!VALID_FINAL_OUTCOMES.has(raw.final_outcome)) {
    errors.push(`${sourceLabel}: field "final_outcome" must be a valid terminal outcome. ${formatAllowedValues(FINAL_OUTCOMES)}`)
  }
  if (!VALID_CANDIDATE_KINDS.has(raw.selected_candidate)) {
    errors.push(`${sourceLabel}: field "selected_candidate" is invalid. ${formatAllowedValues(CANDIDATE_KINDS)}`)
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

  let dualReviews: ManifestDualReviewRecord[] | undefined
  if (raw.dual_reviews !== undefined) {
    if (!Array.isArray(raw.dual_reviews)) {
      errors.push(`${sourceLabel}: field "dual_reviews" must be an array when present.`)
    } else {
      dualReviews = []
      for (let i = 0; i < raw.dual_reviews.length; i += 1) {
        const entry = validateDualReviewEntry(
          raw.dual_reviews[i],
          `${sourceLabel}: dual_reviews[${i}]`,
          errors,
        )
        if (entry !== null) dualReviews.push(entry)
      }
    }
  }

  let stageGates: ManifestStageGateRecord[] | undefined
  if (raw.stage_gates !== undefined) {
    if (!Array.isArray(raw.stage_gates)) {
      errors.push(`${sourceLabel}: field "stage_gates" must be an array when present.`)
    } else {
      stageGates = []
      for (let i = 0; i < raw.stage_gates.length; i += 1) {
        const entry = validateStageGateEntry(
          raw.stage_gates[i],
          `${sourceLabel}: stage_gates[${i}]`,
          errors,
        )
        if (entry !== null) stageGates.push(entry)
      }
    }
  }

  let subagentFailureGuard: SubagentFailureGuard | undefined
  if (raw.subagent_failure_guard !== undefined) {
    const guard = validateSubagentFailureGuard(
      raw.subagent_failure_guard,
      `${sourceLabel}: subagent_failure_guard`,
      errors,
    )
    if (guard !== null) subagentFailureGuard = guard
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
      ...(dualReviews !== undefined ? { dual_reviews: dualReviews } : {}),
      ...(stageGates !== undefined ? { stage_gates: stageGates } : {}),
      ...(subagentFailureGuard !== undefined ? { subagent_failure_guard: subagentFailureGuard } : {}),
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
    return {
      ok: false,
      errors: [`${sourceLabel}: workspace registry must be a JSON object with schema_version=1 and workspaces[].`],
    }
  }
  const errors: string[] = []
  if (raw.schema_version !== 1) {
    errors.push(`${sourceLabel}: field "schema_version" must be 1.`)
  }
  const workspaces: WorkspaceRegistryEntry[] = []
  if (!Array.isArray(raw.workspaces)) {
    errors.push(`${sourceLabel}: field "workspaces" must be an array.`)
  } else {
    for (let i = 0; i < raw.workspaces.length; i += 1) {
      const item: unknown = raw.workspaces[i]
      const prefix = `${sourceLabel}: workspaces[${i}]`
      if (!isPlainRecord(item)) {
        errors.push(`${prefix} must be an object with repo_root and last_seen_at.`)
        continue
      }
      const startLen = errors.length
      checkNonEmptyStrings(item, ['repo_root', 'last_seen_at'], prefix, errors)
      let layoutVersion: number | undefined
      if (item.layout_version !== undefined) {
        if (!isPositiveInt(item.layout_version)) {
          errors.push(`${prefix}.layout_version must be a positive integer.`)
        } else {
          layoutVersion = item.layout_version
        }
      }
      if (errors.length === startLen) {
        workspaces.push({
          repo_root: item.repo_root as string,
          last_seen_at: item.last_seen_at as string,
          ...(layoutVersion !== undefined ? { layout_version: layoutVersion } : {}),
        })
      }
    }
  }
  return errors.length > 0
    ? { ok: false, errors }
    : {
      ok: true,
      value: {
        schema_version: 1,
        workspaces,
      },
    }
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
    return {
      ok: false,
      errors: [`${sourceLabel}: lesson stats file must be a JSON object with schema_version=2, aggregated_run_ids, and lessons.`],
    }
  }
  const errors: string[] = []
  if (raw.schema_version !== 2) {
    errors.push(`${sourceLabel}: field "schema_version" must be 2.`)
  }
  if (!isStringArray(raw.aggregated_run_ids)) {
    errors.push(`${sourceLabel}: field "aggregated_run_ids" must be an array of strings.`)
  }
  const lessons: Record<string, LessonStatEntry> = {}
  if (!isPlainRecord(raw.lessons)) {
    errors.push(`${sourceLabel}: field "lessons" must be an object.`)
  } else {
    for (const [lessonId, entry] of Object.entries(raw.lessons)) {
      const prefix = `${sourceLabel}: lessons["${lessonId}"]`
      if (!isPlainRecord(entry)) {
        errors.push(`${prefix} must be an object with hits, last_used, ineffective_streak, and retirement_candidate.`)
        continue
      }
      const startLen = errors.length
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
      if (errors.length === startLen) {
        lessons[lessonId] = {
          hits: entry.hits as number,
          last_used: entry.last_used as string | null,
          ineffective_streak: entry.ineffective_streak as number,
          retirement_candidate: entry.retirement_candidate as boolean,
        }
      }
    }
  }
  return errors.length > 0
    ? { ok: false, errors }
    : {
      ok: true,
      value: {
        schema_version: 2,
        aggregated_run_ids: raw.aggregated_run_ids as readonly string[],
        lessons,
      },
    }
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
    return {
      ok: false,
      errors: [`${sourceLabel}: decision journal entry must be a JSON object with decision_id, prop_id, decision_revision, decision, stage, expected_patch_sha256, target_file, source_repo, and timestamp.`],
    }
  }
  const errors: string[] = []
  checkNonEmptyStrings(raw, JOURNAL_REQUIRED_STRINGS, sourceLabel, errors)
  if (!isPositiveInt(raw.decision_revision)) {
    errors.push(`${sourceLabel}: field "decision_revision" must be a positive integer.`)
  }
  if (!VALID_DECISION_KINDS.has(raw.decision)) {
    errors.push(`${sourceLabel}: field "decision" must be a valid decision kind. ${formatAllowedValues(DECISION_KINDS)}`)
  }
  if (!VALID_JOURNAL_STAGES.has(raw.stage)) {
    errors.push(`${sourceLabel}: field "stage" must be a valid journal stage. ${formatAllowedValues(JOURNAL_STAGES)}`)
  }
  if (raw.source_repo !== null && typeof raw.source_repo !== 'string') {
    errors.push(`${sourceLabel}: field "source_repo" must be a string or null.`)
  }
  checkOptionalStrings(raw, JOURNAL_OPTIONAL_STRINGS, sourceLabel, errors)
  return errors.length > 0
    ? { ok: false, errors }
    : {
      ok: true,
      value: {
        decision_id: raw.decision_id as string,
        decision_revision: raw.decision_revision as number,
        prop_id: raw.prop_id as string,
        decision: raw.decision as VeDecisionKind,
        stage: raw.stage as DecisionJournalStage,
        expected_patch_sha256: raw.expected_patch_sha256 as string,
        source_repo: raw.source_repo as string | null,
        target_file: raw.target_file as string,
        ...(raw.next_review_at !== undefined ? { next_review_at: raw.next_review_at as string } : {}),
        ...(raw.note !== undefined ? { note: raw.note as string } : {}),
        timestamp: raw.timestamp as string,
      },
    }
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
    return {
      ok: false,
      errors: [`${sourceLabel}: reviewed proposal entry must be a JSON object with decision_id, prop_id, decision, and timestamp.`],
    }
  }
  const errors: string[] = []
  checkNonEmptyStrings(raw, REVIEWED_REQUIRED_STRINGS, sourceLabel, errors)
  if (!VALID_TERMINAL_DECISIONS.has(raw.decision)) {
    errors.push(`${sourceLabel}: field "decision" is invalid. ${formatAllowedValues(TERMINAL_DECISIONS)}`)
  }
  checkOptionalStrings(raw, ['note'], sourceLabel, errors)
  return errors.length > 0
    ? { ok: false, errors }
    : {
      ok: true,
      value: {
        decision_id: raw.decision_id as string,
        prop_id: raw.prop_id as string,
        decision: raw.decision as ReviewedProposalEntry['decision'],
        ...(raw.note !== undefined ? { note: raw.note as string } : {}),
        timestamp: raw.timestamp as string,
      },
    }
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
    return {
      ok: false,
      errors: [`${sourceLabel}: deferred proposal entry must be a JSON object with decision_id, prop_id, next_review_at, status, and timestamp.`],
    }
  }
  const errors: string[] = []
  checkNonEmptyStrings(raw, DEFERRED_REQUIRED_STRINGS, sourceLabel, errors)
  if (isNonEmptyString(raw.next_review_at) && !Number.isFinite(Date.parse(raw.next_review_at))) {
    errors.push(`${sourceLabel}: field "next_review_at" must be a valid ISO timestamp.`)
  }
  if (!VALID_DEFERRED_STATUSES.has(raw.status)) {
    errors.push(`${sourceLabel}: field "status" is invalid. ${formatAllowedValues(DEFERRED_STATUSES)}`)
  }
  checkOptionalStrings(raw, ['note'], sourceLabel, errors)
  return errors.length > 0
    ? { ok: false, errors }
    : {
      ok: true,
      value: {
        decision_id: raw.decision_id as string,
        prop_id: raw.prop_id as string,
        next_review_at: raw.next_review_at as string,
        status: raw.status as DeferredProposalEntry['status'],
        ...(raw.note !== undefined ? { note: raw.note as string } : {}),
        timestamp: raw.timestamp as string,
      },
    }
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
    return {
      ok: false,
      errors: [`${sourceLabel}: draft state must be a JSON object matching DraftState Schema v2 (schema_version=2, draft_id, task_slug, status, basis_status, revision, current_version_file, current_version_sha256, ...).`],
    }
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
    errors.push(`${sourceLabel}: field "status" must be a valid draft status. ${formatAllowedValues(DRAFT_STATUSES)}`)
  }
  if (!VALID_BASIS_STATUSES.has(raw.basis_status)) {
    errors.push(`${sourceLabel}: field "basis_status" is invalid. ${formatAllowedValues(BASIS_STATUSES)}`)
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
  let basisOverrideAck: BasisOverrideAck | null = null
  if (raw.basis_override_ack !== null) {
    const ack = raw.basis_override_ack
    const prefix = `${sourceLabel}: basis_override_ack`
    if (!isPlainRecord(ack)) {
      errors.push(`${prefix} must be an object or null.`)
    } else {
      const startLen = errors.length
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
      if (errors.length === startLen) {
        basisOverrideAck = {
          acknowledged: true,
          acknowledged_by: 'user',
          acknowledged_at: ack.acknowledged_at as string,
          frozen_basis_hashes: ack.frozen_basis_hashes as Readonly<Record<string, string>>,
          current_basis_hashes: ack.current_basis_hashes as Readonly<Record<string, string>>,
        }
      }
    }
  }
  return errors.length > 0
    ? { ok: false, errors }
    : {
      ok: true,
      value: {
        schema_version: 2,
        draft_id: raw.draft_id as string,
        task_slug: raw.task_slug as string,
        status: raw.status as DraftStatus,
        basis_status: raw.basis_status as BasisStatus,
        revision: raw.revision as number,
        current_version_file: raw.current_version_file as string,
        current_version_sha256: raw.current_version_sha256 as string,
        requirement: raw.requirement as string,
        requirement_sha256: raw.requirement_sha256 as string,
        attachment_hashes: raw.attachment_hashes as readonly string[],
        frozen_basis_hashes: raw.frozen_basis_hashes as Readonly<Record<string, string>>,
        basis_override_ack: basisOverrideAck,
        effective_lessons_sha256: raw.effective_lessons_sha256 as string | null,
        template_sha256: raw.template_sha256 as string | null,
        open_blockers: raw.open_blockers as readonly string[],
        head_sha: raw.head_sha as string | null,
        created_at: raw.created_at as string,
        updated_at: raw.updated_at as string,
        frozen_export_path: raw.frozen_export_path as string | null,
        ...(raw.final_prompt_sha256 !== undefined ? { final_prompt_sha256: raw.final_prompt_sha256 as string | null } : {}),
        ...(raw.frozen_export_sha256 !== undefined ? { frozen_export_sha256: raw.frozen_export_sha256 as string | null } : {}),
        frozen_at: raw.frozen_at as string | null,
        superseded_by: raw.superseded_by as string | null,
        archived_export_path: raw.archived_export_path as string | null,
        parent_draft_id: raw.parent_draft_id as string | null,
      },
    }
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
    return {
      ok: false,
      errors: [`${sourceLabel}: seed meta must be a JSON object with schema_version, seed_version, and files.`],
    }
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
    : {
      ok: true,
      value: {
        schema_version: raw.schema_version as number,
        seed_version: raw.seed_version as string,
        files: raw.files as Readonly<Record<string, string>>,
      },
    }
}

/** Structured batch-level violation emitted by `validateExternalReviewBatches`. */
export interface ExternalReviewBatchViolation {
  /** Source file or review label of the offending record. */
  readonly sourceLabel: string
  /** Machine-readable violation code. */
  readonly code: string
  /** Human-readable description of the cross-round violation. */
  readonly message: string
}

/** Options for `validateExternalReviewBatches`. */
export interface ValidateExternalReviewBatchesOptions {
  /** Current draft version SHA-256 used to scope layered early-handoff enforcement. */
  readonly currentVersionSha256?: string
}

const VALID_AUDIT_MODES: ReadonlySet<unknown> = new Set(AUDIT_MODES)
const VALID_REVIEW_KINDS: ReadonlySet<unknown> = new Set(REVIEW_KINDS)
const VALID_STOP_REASONS: ReadonlySet<unknown> = new Set(STOP_REASONS)
const VALID_REVISABLE_ESCALATION_STOP_REASONS: ReadonlySet<unknown> = new Set(REVISABLE_ESCALATION_STOP_REASONS)
const VALID_EARLY_ESCALATION_STOP_REASONS: ReadonlySet<unknown> = new Set(EARLY_ESCALATION_STOP_REASONS)
const EXTERNAL_REVIEW_PROTOCOL_TRIGGER_KEYS = [
  'audit_batch_id',
  'audit_mode',
  'max_rounds',
  'review_kind',
  'stop_reason',
  'is_final_handoff',
] as const
const EXTERNAL_REVIEW_NEW_PROTOCOL_ALLOWED_KEYS: ReadonlySet<string> = new Set(
  EXTERNAL_REVIEW_NEW_PROTOCOL_ALLOWED_KEY_LIST,
)

/**
 * Validate an arbitrary parsed JSON value against the strict `ExternalReviewRecord` schema.
 *
 * Preserves the `{ ok: true, record } | { ok: false, errors }` return contract.
 * Legacy records without any of the 6 new-protocol trigger keys remain 100% compatible
 * (including historical files that carry a standalone `round` key). When any of the 6
 * new-protocol keys is present, an allowed-keys whitelist and single-round invariants
 * are enforced strictly.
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
    return {
      ok: false,
      errors: [
        `${sourceLabel}: review record must be a JSON object. ${formatAllowedKeys(EXTERNAL_REVIEW_NEW_PROTOCOL_ALLOWED_KEY_LIST)}`,
      ],
    }
  }

  const errors: string[] = []
  checkNonEmptyStrings(raw, REVIEW_REQUIRED_TOP_STRINGS, sourceLabel, errors)

  if (!VALID_TARGET_STATES.has(raw.target_state)) {
    errors.push(`${sourceLabel}: field "target_state" is invalid. ${formatAllowedValues(TARGET_STATES)}`)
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
    errors.push(`${sourceLabel}: field "verdict" is invalid. ${formatAllowedValues(REVIEW_VERDICTS)}`)
  }

  const findings: ReviewFinding[] = []
  if (!Array.isArray(raw.findings)) {
    errors.push(`${sourceLabel}: field "findings" must be an array.`)
  } else {
    for (let i = 0; i < raw.findings.length; i += 1) {
      const item: unknown = raw.findings[i]
      const prefix = `${sourceLabel}: findings[${i}]`
      if (!isPlainRecord(item)) {
        errors.push(`${prefix} must be an object with finding_id, severity, location, summary, evidence, suggestion, rationale, status, and fixed_in_version.`)
        continue
      }
      const startLen = errors.length
      if (!isNonEmptyString(item.finding_id)) {
        errors.push(`${prefix}.finding_id must be a non-empty string.`)
      }
      if (!VALID_REVIEW_SEVERITIES.has(item.severity)) {
        errors.push(`${prefix}.severity is invalid. ${formatAllowedValues(REVIEW_SEVERITIES)}`)
      }
      for (const field of REVIEW_REQUIRED_FINDING_STRINGS) {
        if (typeof item[field] !== 'string') {
          errors.push(`${prefix}.${field} must be a string.`)
        }
      }
      if (!VALID_FINDING_STATUSES.has(item.status)) {
        errors.push(`${prefix}.status is invalid. ${formatAllowedValues(FINDING_STATUSES)}`)
      }
      if (item.fixed_in_version !== null && typeof item.fixed_in_version !== 'string') {
        errors.push(`${prefix}.fixed_in_version must be a string or null.`)
      }
      if (errors.length === startLen) {
        findings.push({
          finding_id: item.finding_id as string,
          severity: item.severity as ReviewSeverity,
          location: item.location as string,
          summary: item.summary as string,
          evidence: item.evidence as string,
          suggestion: item.suggestion as string,
          status: item.status as ReviewFindingStatus,
          fixed_in_version: item.fixed_in_version as string | null,
          rationale: item.rationale as string,
        })
      }
    }
  }

  // Atomic new-protocol trigger: strictly the 6 new non-legacy keys (never standalone `round`).
  const hasNewProtocolKey = EXTERNAL_REVIEW_PROTOCOL_TRIGGER_KEYS.some(key => raw[key] !== undefined)
  if (hasNewProtocolKey) {
    for (const key of Object.keys(raw)) {
      if (!EXTERNAL_REVIEW_NEW_PROTOCOL_ALLOWED_KEYS.has(key)) {
        errors.push(
          `${sourceLabel}: unexpected property "${key}" in new-protocol external review record. ${formatAllowedKeys(EXTERNAL_REVIEW_NEW_PROTOCOL_ALLOWED_KEY_LIST)}`,
        )
      }
    }

    if (!isNonEmptyString(raw.audit_batch_id)) {
      errors.push(`${sourceLabel}: field "audit_batch_id" must be a non-empty string in new-protocol review records.`)
    }
    if (!VALID_AUDIT_MODES.has(raw.audit_mode)) {
      errors.push(`${sourceLabel}: field "audit_mode" is invalid in new-protocol review records. ${formatAllowedValues(AUDIT_MODES)}`)
    }
    if (!isPositiveInt(raw.round)) {
      errors.push(`${sourceLabel}: field "round" must be a positive integer in new-protocol review records.`)
    }
    if (!isPositiveInt(raw.max_rounds)) {
      errors.push(`${sourceLabel}: field "max_rounds" must be a positive integer in new-protocol review records.`)
    }
    if (!VALID_REVIEW_KINDS.has(raw.review_kind)) {
      errors.push(`${sourceLabel}: field "review_kind" is invalid in new-protocol review records. ${formatAllowedValues(REVIEW_KINDS)}`)
    }
    if (raw.stop_reason !== undefined && !VALID_STOP_REASONS.has(raw.stop_reason)) {
      errors.push(`${sourceLabel}: field "stop_reason" must be a valid stop reason when present. ${formatAllowedValues(STOP_REASONS)}`)
    }
    if (raw.is_final_handoff !== undefined && typeof raw.is_final_handoff !== 'boolean') {
      errors.push(`${sourceLabel}: field "is_final_handoff" must be a boolean when present.`)
    }

    if (isPositiveInt(raw.round) && isPositiveInt(raw.max_rounds)) {
      if (raw.round > raw.max_rounds) {
        errors.push(`${sourceLabel}: field "round" (${raw.round}) must not exceed "max_rounds" (${raw.max_rounds}). Set round <= max_rounds or start a new audit_batch_id.`)
      }
      if (raw.stop_reason === 'max_rounds_reached' && raw.round !== raw.max_rounds) {
        errors.push(`${sourceLabel}: stop_reason "max_rounds_reached" requires round (${raw.round}) === max_rounds (${raw.max_rounds}). Use an early escalation stop_reason or continue until round === max_rounds.`)
      }
    }

    if (raw.stop_reason === 'user_intent_deviation') {
      if (raw.verdict !== 'FIX_BEFORE_FREEZE') {
        errors.push(
          `${sourceLabel}: stop_reason "user_intent_deviation" requires verdict "FIX_BEFORE_FREEZE" in both revisable and read_only modes (got "${String(raw.verdict)}").`,
        )
      }
      const hasOpenBlockingFinding = Array.isArray(raw.findings) && raw.findings.some(
        item => isPlainRecord(item)
          && item.status === 'OPEN'
          && (item.severity === 'P0' || item.severity === 'P1'),
      )
      if (!hasOpenBlockingFinding) {
        errors.push(
          `${sourceLabel}: stop_reason "user_intent_deviation" requires at least one OPEN P0 or P1 finding documenting the unauthorized user intent deviation.`,
        )
      }
    }

    if (raw.audit_mode === 'read_only') {
      if (VALID_REVIEW_KINDS.has(raw.review_kind) && raw.review_kind !== 'read_only_dual') {
        errors.push(`${sourceLabel}: audit_mode "read_only" requires review_kind "read_only_dual" (got "${String(raw.review_kind)}").`)
      }
      if (raw.stop_reason === 'oscillation' || raw.stop_reason === 'terminal_round_recheck_closed') {
        errors.push(
          `${sourceLabel}: audit_mode "read_only" forbids stop_reason "${raw.stop_reason}". ${formatAllowedValues(READ_ONLY_STOP_REASONS)}`,
        )
      }
    }

    if (raw.audit_mode === 'revisable') {
      if (raw.review_kind === 'read_only_dual') {
        errors.push(`${sourceLabel}: audit_mode "revisable" forbids review_kind "read_only_dual". Use "dual_review" or "rework_recheck".`)
      }
      if (raw.stop_reason === 'read_only_report') {
        errors.push(`${sourceLabel}: audit_mode "revisable" forbids stop_reason "read_only_report". ${formatAllowedValues(REVISABLE_STOP_REASONS)}`)
      }
      if (raw.stop_reason === 'terminal_round_recheck_closed') {
        if (raw.verdict !== 'READY') {
          errors.push(
            `${sourceLabel}: stop_reason "terminal_round_recheck_closed" requires verdict "READY" (got "${String(raw.verdict)}").`,
          )
        }
        if (isPositiveInt(raw.round) && isPositiveInt(raw.max_rounds) && raw.round !== raw.max_rounds) {
          errors.push(
            `${sourceLabel}: stop_reason "terminal_round_recheck_closed" requires round (${raw.round}) === max_rounds (${raw.max_rounds}). Continue to the next independent blind recheck round while round < max_rounds.`,
          )
        }
      }
      if (raw.verdict === 'READY') {
        if (VALID_REVISABLE_ESCALATION_STOP_REASONS.has(raw.stop_reason)) {
          errors.push(
            `${sourceLabel}: revisable verdict "READY" forbids escalation stop_reason "${String(raw.stop_reason)}". Use "converged_zero_defects" or "terminal_round_recheck_closed" (or omit stop_reason).`,
          )
        }
        if (Array.isArray(raw.findings)) {
          for (let i = 0; i < raw.findings.length; i += 1) {
            const item: unknown = raw.findings[i]
            if (!isPlainRecord(item)) continue
            if (item.status === 'OPEN' || item.status === 'ACCEPTED' || item.status === 'NEEDS_RECONFIRM') {
              errors.push(
                `${sourceLabel}: revisable verdict "READY" forbids active finding status "${item.status}" at findings[${i}]. Close all active findings before emitting READY, or emit FIX_BEFORE_FREEZE.`,
              )
            }
          }
        }
      }
      if (raw.verdict === 'FIX_BEFORE_FREEZE' && raw.is_final_handoff === true) {
        if (!VALID_REVISABLE_ESCALATION_STOP_REASONS.has(raw.stop_reason)) {
          errors.push(
            `${sourceLabel}: revisable final handoff with verdict FIX_BEFORE_FREEZE requires an escalation stop_reason. ${formatAllowedValues(REVISABLE_ESCALATION_STOP_REASONS)}`,
          )
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return {
    ok: true,
    record: {
      review_id: raw.review_id as string,
      draft_id: raw.draft_id as string,
      target_state: raw.target_state as 'DRAFT' | 'FROZEN',
      prompt_sha256: raw.prompt_sha256 as string,
      start_sha256_verified: raw.start_sha256_verified as boolean,
      end_sha256_verified: raw.end_sha256_verified as boolean,
      verdict: raw.verdict as ReviewVerdict,
      findings,
      ...(raw.audit_batch_id !== undefined ? { audit_batch_id: raw.audit_batch_id as string } : {}),
      ...(raw.audit_mode !== undefined ? { audit_mode: raw.audit_mode as ExternalReviewAuditMode } : {}),
      ...(typeof raw.round === 'number' ? { round: raw.round } : {}),
      ...(raw.max_rounds !== undefined ? { max_rounds: raw.max_rounds as number } : {}),
      ...(raw.review_kind !== undefined ? { review_kind: raw.review_kind as ExternalReviewKind } : {}),
      ...(raw.stop_reason !== undefined ? { stop_reason: raw.stop_reason as ExternalReviewStopReason } : {}),
      ...(raw.is_final_handoff !== undefined ? { is_final_handoff: raw.is_final_handoff as boolean } : {}),
    },
  }
}

/**
 * Validate cross-round `--max-rounds N` invariants across all new-protocol external
 * review records sharing an `audit_batch_id`.
 *
 * Pure, lock-free validator shared by `drafts.ts:evaluateGate3` and
 * `artifacts.ts:checkForemanDrafts`. Legacy records without `audit_batch_id` are
 * skipped with zero warnings.
 *
 * @param reviews - Validated external review records with their source labels.
 * @param options - Optional current draft version SHA-256 for layered early-handoff enforcement.
 * @returns Array of cross-round batch violations (empty when valid).
 */
export function validateExternalReviewBatches(
  reviews: readonly { readonly sourceLabel: string; readonly record: ExternalReviewRecord }[],
  options?: ValidateExternalReviewBatchesOptions,
): readonly ExternalReviewBatchViolation[] {
  const violations: ExternalReviewBatchViolation[] = []
  const batches = new Map<string, { readonly sourceLabel: string; readonly record: ExternalReviewRecord }[]>()

  for (const item of reviews) {
    const batchId = item.record.audit_batch_id
    if (batchId === undefined) continue
    const list = batches.get(batchId)
    if (list === undefined) {
      batches.set(batchId, [item])
    } else {
      list.push(item)
    }
  }

  for (const [batchId, items] of batches.entries()) {
    const first = items[0]
    if (first === undefined) continue

    const expectedMaxRounds = first.record.max_rounds
    const expectedAuditMode = first.record.audit_mode
    const seenRounds = new Set<number>()
    let maxObservedRound = 0

    // Rule 1 & 2: consistent max_rounds / audit_mode; unique rounds & total records / max round <= max_rounds
    let consistentBatch = true
    for (const item of items) {
      const { record, sourceLabel } = item
      if (record.max_rounds !== expectedMaxRounds) {
        consistentBatch = false
        violations.push({
          sourceLabel,
          code: 'audit_batch_inconsistent',
          message: `audit_batch_id "${batchId}" has inconsistent max_rounds (${String(record.max_rounds)} vs ${String(expectedMaxRounds)}). Align max_rounds across all rounds in this batch or use a new audit_batch_id.`,
        })
      }
      if (record.audit_mode !== expectedAuditMode) {
        consistentBatch = false
        violations.push({
          sourceLabel,
          code: 'audit_batch_inconsistent',
          message: `audit_batch_id "${batchId}" has inconsistent audit_mode (${String(record.audit_mode)} vs ${String(expectedAuditMode)}). Align audit_mode across all rounds in this batch or use a new audit_batch_id.`,
        })
      }
      if (typeof record.round === 'number') {
        if (seenRounds.has(record.round)) {
          violations.push({
            sourceLabel,
            code: 'audit_duplicate_round',
            message: `audit_batch_id "${batchId}" has duplicate round ${record.round} (each round number must be unique within a batch). Assign a unique round number or remove the duplicate review file.`,
          })
        } else {
          seenRounds.add(record.round)
        }
        if (record.round > maxObservedRound) {
          maxObservedRound = record.round
        }
      }
    }

    if (!consistentBatch || expectedMaxRounds === undefined || expectedAuditMode === undefined) {
      continue
    }

    if (items.length > expectedMaxRounds || seenRounds.size > expectedMaxRounds || maxObservedRound > expectedMaxRounds) {
      violations.push({
        sourceLabel: first.sourceLabel,
        code: 'audit_max_rounds_exceeded',
        message: `audit_batch_id "${batchId}" exceeded max_rounds=${expectedMaxRounds} (records=${items.length}, distinct rounds=${seenRounds.size}, max round=${maxObservedRound}). Start a new audit_batch_id or remove out-of-budget rounds.`,
      })
    }

    // Sort items by round ascending for cross-round temporal rules
    const sorted = [...items].sort((a, b) => (a.record.round ?? 0) - (b.record.round ?? 0))

    // Rule 3: Revisable mode with max_rounds >= 2: if any earlier round detected defects,
    // any subsequent READY closure round MUST be review_kind === 'dual_review'.
    if (expectedAuditMode === 'revisable' && expectedMaxRounds >= 2) {
      let earliestDefectRound: number | null = null
      for (const item of sorted) {
        const round = item.record.round ?? 0
        const hasDefect = item.record.verdict === 'FIX_BEFORE_FREEZE'
          || item.record.findings.length > 0
        if (hasDefect && (earliestDefectRound === null || round < earliestDefectRound)) {
          earliestDefectRound = round
        }
      }

      if (earliestDefectRound !== null) {
        for (const item of sorted) {
          const round = item.record.round ?? 0
          if (round > earliestDefectRound && item.record.verdict === 'READY' && item.record.review_kind !== 'dual_review') {
            violations.push({
              sourceLabel: item.sourceLabel,
              code: 'audit_next_round_required',
              message: `audit_batch_id "${batchId}" round ${round} closed READY after defects in round ${earliestDefectRound}, but review_kind is "${String(item.record.review_kind)}" instead of "dual_review". Dispatch the next blind dual-review round (review_kind: "dual_review") with two new mutually disjoint reviewers to close after defects.`,
            })
          }
        }
      }
    }

    // Rule 4: Early convergence interception — once a dual_review round converges with 0 active P0/P1/P2 (verdict READY),
    // no higher round may be dispatched in the same batch.
    let earliestConvergedRound: number | null = null
    for (const item of sorted) {
      const round = item.record.round ?? 0
      const activeDefectCount = item.record.findings.filter(
        f => f.status !== 'FIXED'
          && f.status !== 'REJECTED'
          && f.status !== 'DEFERRED',
      ).length
      if (
        item.record.review_kind === 'dual_review'
        && item.record.verdict === 'READY'
        && activeDefectCount === 0
      ) {
        if (earliestConvergedRound === null || round < earliestConvergedRound) {
          earliestConvergedRound = round
        }
      }
    }
    if (earliestConvergedRound !== null) {
      for (const item of sorted) {
        const round = item.record.round ?? 0
        if (round > earliestConvergedRound) {
          violations.push({
            sourceLabel: item.sourceLabel,
            code: 'audit_post_convergence_round_forbidden',
            message: `audit_batch_id "${batchId}" dispatched round ${round} after dual_review already converged with zero defects in round ${earliestConvergedRound}. Remove the redundant post-convergence round or start a new audit_batch_id.`,
          })
        }
      }
    }

    // Rule 5: Layered early-handoff check for revisable mode when stopped at round < max_rounds
    // with FIX_BEFORE_FREEZE (no higher round in batch). Never lets an intermediate historical-version
    // round (is_final_handoff !== true) deadlock a newer draft version.
    if (expectedAuditMode === 'revisable' && maxObservedRound < expectedMaxRounds) {
      for (const item of sorted) {
        if (item.record.round !== maxObservedRound) continue
        if (item.record.verdict !== 'FIX_BEFORE_FREEZE') continue

        const isExplicitFinalHandoff = item.record.is_final_handoff === true
        const isCurrentVersionImplicitHandoff = options?.currentVersionSha256 !== undefined
          && item.record.prompt_sha256 === options.currentVersionSha256
          && item.record.is_final_handoff !== false

        if (!isExplicitFinalHandoff && !isCurrentVersionImplicitHandoff) {
          continue
        }

        const reason = item.record.stop_reason
        const hasValidEarlyEscalation = VALID_EARLY_ESCALATION_STOP_REASONS.has(reason)
        if (!hasValidEarlyEscalation) {
          violations.push({
            sourceLabel: item.sourceLabel,
            code: 'audit_premature_fix_before_freeze',
            message: `audit_batch_id "${batchId}" stopped with FIX_BEFORE_FREEZE at round ${maxObservedRound} < max_rounds=${expectedMaxRounds} without a valid escalation stop_reason; continue to the next round or set an allowed early-escalation stop_reason. ${formatAllowedValues(EARLY_ESCALATION_STOP_REASONS)}`,
          })
        }
      }
    }
  }

  return violations
}
