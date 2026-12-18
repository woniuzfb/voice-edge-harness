/**
 * Strictly read-only, lock-free validator for repo-local VE artifacts under
 * `<repo>/.memory/`. Never writes to disk, never acquires locks, never crosses
 * repositories, and never accesses global `$VEH_HOME/ve/`.
 *
 * @module @deepseek-ai/dsh-command-ve/artifacts
 */

import { constants as fsConstants, type Stats } from 'node:fs'
import { lstat, open, readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { validateRelativePath } from './path-safety.ts'
import { REVIEW_PROTOCOL_INVARIANTS } from './review-protocol-ssot.ts'
import {
  isPlainRecord,
  isWorkflowStageId,
  parseJsonlSafe,
  parseJsonSafe,
  validateDraftState,
  validateExternalReviewBatches,
  validateExternalReviewRecord,
  validateLessonStatsFile,
  validateProposalRecord,
  validateRunManifest,
  WORKFLOW_STAGE_IDS,
} from './schemas.ts'
import {
  CONSTITUTION_FILE,
  MAX_ROLE_LESSONS_INJECT_BYTES,
  scanRoleLessonsMarkdown,
} from './seeds.ts'
import { validateManifestTransition } from './state-machine.ts'
import type {
  ArtifactIssuesPartition,
  ArtifactOwnerRole,
  ArtifactValidationIssue,
  CandidateKind,
  CheckRepoArtifactsOptions,
  ComparisonVerdict,
  DraftStatus,
  DualReviewPhase,
  ExternalReviewRecord,
  FinalOutcome,
  ManifestDualReviewRecord,
  ManifestStageGateRecord,
  ManifestTransitionInput,
  RepoArtifactsCheckResult,
  ValidatedRunManifest,
  WorkflowStageId,
} from './types.ts'
import { formatRepoArtifactsReport } from './validation-format.ts'
import {
  ARTIFACT_SHARED_HINTS,
  CANDIDATE_KINDS,
  COMPARISON_VERDICTS,
  formatAllowedValues,
  ROLE_LESSON_ALLOWED_FILE_LIST,
  ROLE_LESSON_ROLES,
} from './validation-hints.ts'

export { formatRepoArtifactsReport }

const VALID_COMPARISON_VERDICTS: ReadonlySet<unknown> = new Set(COMPARISON_VERDICTS)
const VALID_CANDIDATE_KINDS: ReadonlySet<unknown> = new Set(CANDIDATE_KINDS)

const ROLE_LESSON_OWNER_MAP: ReadonlyMap<string, ArtifactOwnerRole> = new Map<string, ArtifactOwnerRole>([
  ['foreman', 'foreman'],
  ['impl-lead', 'impl-lead'],
  ['audit-lead', 'audit-lead'],
])

const ROLE_LESSON_ALLOWED_FILES: ReadonlySet<string> = new Set(ROLE_LESSON_ALLOWED_FILE_LIST)

type MemoryPathInspection =
  | { readonly kind: 'missing' }
  | { readonly kind: 'symlink'; readonly relPath: string }
  | { readonly kind: 'not_dir'; readonly relPath: string }
  | { readonly kind: 'unreadable'; readonly relPath: string; readonly detail: string }
  | { readonly kind: 'ok'; readonly absPath: string; readonly relPath: string; readonly stats: Stats }

type SafeLstatResult =
  | { readonly kind: 'ok'; readonly stats: Stats }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error'; readonly code: string | undefined; readonly detail: string }

function isValidSingleSegment(value: string): boolean {
  return value.length > 0
    && value === value.trim()
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('\0')
}

async function safeLstat(targetPath: string): Promise<SafeLstatResult> {
  try {
    return { kind: 'ok', stats: await lstat(targetPath) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') {
      return { kind: 'missing' }
    }
    return {
      kind: 'error',
      code,
      detail: code !== undefined ? `unable to inspect path (${code})` : 'unable to inspect path',
    }
  }
}

async function inspectMemoryPath(
  resolvedRepoRoot: string,
  parentSegments: readonly string[],
  leafSegment: string,
): Promise<MemoryPathInspection> {
  let current = resolvedRepoRoot
  for (const [i, segment] of parentSegments.entries()) {
    current = join(current, segment)
    const relPath = parentSegments.slice(0, i + 1).join('/')
    const res = await safeLstat(current)
    if (res.kind === 'missing') return { kind: 'missing' }
    if (res.kind === 'error') {
      const errorRelPath = (res.code === 'EACCES' || res.code === 'EPERM') && i > 0
        ? parentSegments.slice(0, i).join('/')
        : relPath
      return { kind: 'unreadable', relPath: errorRelPath, detail: res.detail }
    }
    if (res.stats.isSymbolicLink()) return { kind: 'symlink', relPath }
    if (!res.stats.isDirectory()) return { kind: 'not_dir', relPath }
  }

  const leafPath = join(current, leafSegment)
  const leafRelPath = [...parentSegments, leafSegment].join('/')
  const leafRes = await safeLstat(leafPath)
  if (leafRes.kind === 'missing') return { kind: 'missing' }
  if (leafRes.kind === 'error') {
    const errorRelPath = (leafRes.code === 'EACCES' || leafRes.code === 'EPERM') && parentSegments.length > 0
      ? parentSegments.join('/')
      : leafRelPath
    return { kind: 'unreadable', relPath: errorRelPath, detail: leafRes.detail }
  }
  if (leafRes.stats.isSymbolicLink()) return { kind: 'symlink', relPath: leafRelPath }
  return { kind: 'ok', absPath: leafPath, relPath: leafRelPath, stats: leafRes.stats }
}

function extractComparisonInputs(
  comparisons: readonly unknown[],
): ManifestTransitionInput['comparisons'] {
  const result: { readonly evidence_gap?: boolean; readonly verdict?: ComparisonVerdict }[] = []
  for (const entry of comparisons) {
    if (!isPlainRecord(entry)) continue
    const item: { evidence_gap?: boolean; verdict?: ComparisonVerdict } = {}
    if (typeof entry.evidence_gap === 'boolean') {
      item.evidence_gap = entry.evidence_gap
    }
    if (VALID_COMPARISON_VERDICTS.has(entry.verdict)) {
      item.verdict = entry.verdict as ComparisonVerdict
    }
    result.push(item)
  }
  return result
}

function extractAttemptInputs(
  attempts: readonly unknown[],
): NonNullable<ManifestTransitionInput['attempts']> {
  const result: { readonly attempt_id?: string; readonly candidate?: CandidateKind }[] = []
  for (const entry of attempts) {
    if (!isPlainRecord(entry)) continue
    const item: { attempt_id?: string; candidate?: CandidateKind } = {}
    if (typeof entry.attempt_id === 'string') {
      item.attempt_id = entry.attempt_id
    }
    if (VALID_CANDIDATE_KINDS.has(entry.candidate)) {
      item.candidate = entry.candidate as CandidateKind
    }
    result.push(item)
  }
  return result
}

async function hasMisplacedReportManifest(resolvedRepoRoot: string, runId: string): Promise<boolean> {
  const misplaced = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'report', runId], 'manifest.json')
  return misplaced.kind === 'ok' && misplaced.stats.isFile()
}

const DOC_EXEMPTION_PHASES: ReadonlySet<DualReviewPhase> = new Set([
  'milestone_a',
  'stage_4_compare',
])
const CODE_EXEMPTION_PHASES: ReadonlySet<DualReviewPhase> = new Set<DualReviewPhase>(
  REVIEW_PROTOCOL_INVARIANTS.implDualReviewPhases,
)
const STAGE_ALLOWED_DUAL_REVIEW_PHASES: Readonly<Record<WorkflowStageId, ReadonlySet<DualReviewPhase>>> = {
  stage_0: new Set(),
  stage_1_milestone_a: new Set(['milestone_a']),
  stage_2_milestone_b: new Set(),
  stage_3_pre_pass: new Set(['stage_3']),
  stage_4_compare: new Set(['stage_4_compare']),
  stage_5_rework: new Set(['stage_5_rework']),
  stage_6_finalize: new Set(['post_finalize_rework']),
}
const PASS_FAMILY_OUTCOMES: ReadonlySet<FinalOutcome> = new Set([
  'PASS',
  'FUSION_C_PASS',
  'PASS_WITH_BASE_MISMATCH',
  'PASS_WITHOUT_DEGRADED',
  'PASS_WITH_EVIDENCE_WAIVER',
  'FUSION_C_PASS_WITH_EVIDENCE_WAIVER',
])
const FUSION_C_OUTCOMES: ReadonlySet<FinalOutcome> = new Set([
  'FUSION_C_PASS',
  'FUSION_C_PASS_WITH_EVIDENCE_WAIVER',
])
const STAGE_INDEX_MAP: ReadonlyMap<WorkflowStageId, number> = new Map(
  WORKFLOW_STAGE_IDS.map((stage, idx) => [stage, idx]),
)
const PRE_FINALIZE_STAGES: readonly WorkflowStageId[] = [
  'stage_0',
  'stage_1_milestone_a',
  'stage_2_milestone_b',
  'stage_3_pre_pass',
  'stage_4_compare',
  'stage_5_rework',
] as const
const CANONICAL_REPORT_SPECS: readonly {
  readonly fileName: string
  readonly stage: WorkflowStageId
  readonly minBytes: number
  readonly downstreamForActiveInference: boolean
}[] = [
  { fileName: '00_workflow_patch.md', stage: 'stage_0', minBytes: 0, downstreamForActiveInference: false },
  { fileName: '01_milestone_a_design.md', stage: 'stage_1_milestone_a', minBytes: 400, downstreamForActiveInference: false },
  { fileName: '02_team_pre_pass.md', stage: 'stage_3_pre_pass', minBytes: 300, downstreamForActiveInference: true },
  { fileName: '04_compare_team_vs_degraded.md', stage: 'stage_4_compare', minBytes: 200, downstreamForActiveInference: true },
  { fileName: '03_team_final_pass.md', stage: 'stage_6_finalize', minBytes: 200, downstreamForActiveInference: true },
  { fileName: '05_fusion_c_pass.md', stage: 'stage_6_finalize', minBytes: 200, downstreamForActiveInference: true },
  { fileName: '06_finalize.md', stage: 'stage_6_finalize', minBytes: 200, downstreamForActiveInference: true },
] as const
const SUBAGENT_HALT_PROGRESS_FILE = '00_subagent_halt_progress.md'
const STANDALONE_SUBAGENT_HALT_MARKER_RE = /^<!--\s*VE_SUBAGENT_HALT:TRIPPED\s*-->$/u
const ATX_HEADING_RE = /^#{1,3}[ \t]+\S/mu
const PLACEHOLDER_WORD_RE = /\b(?:TBD|TODO|placeholder)\b|N\/A|待定|待补充|待填写|占位符/giu
const MARKDOWN_PUNCT_SPACE_RE = /[#>*`_\-|~[\]()!:=.,;'"\\/\s]/gu
const CM_OPEN_BACKTICK_FENCE_RE = /^ {0,3}(`{3,})[^`]*$/u
const CM_OPEN_TILDE_FENCE_RE = /^ {0,3}(~{3,}).*$/u
const CM_CLOSE_BACKTICK_FENCE_RE = /^ {0,3}(`{3,})[ \t]*$/u
const CM_CLOSE_TILDE_FENCE_RE = /^ {0,3}(~{3,})[ \t]*$/u
const MIN_SUBSTANTIVE_NON_EMPTY_LINES = 3
const MIN_SUBSTANTIVE_CHARS = 80
const MAX_REPORT_READ_BYTES = 1_048_576
const MAX_EXEMPTION_DOC_BYTES = 1_048_576
const MAX_EXEMPTION_DOC_LINES = 120
const MAX_MILESTONE_A_ROUNDS = REVIEW_PROTOCOL_INVARIANTS.maxRoundsPerBatch
const MAX_STAGE_3_ROUNDS = REVIEW_PROTOCOL_INVARIANTS.maxRoundsPerBatch
const MAX_REWORK_ROUNDS = REVIEW_PROTOCOL_INVARIANTS.maxRoundsPerBatch

const TERMINAL_DRAFT_STATUS_LIST: readonly DraftStatus[] = ['FROZEN', 'CLOSED', 'SUPERSEDED']

/** Terminal foreman draft statuses skipped during unscoped repo-wide artifact scans. */
export const TERMINAL_DRAFT_STATUSES: ReadonlySet<string> = new Set(TERMINAL_DRAFT_STATUS_LIST)

/**
 * Two-phase Fail-Closed closed-fence line index collector (CommonMark §4.5):
 * - Opening backtick fences disallow backticks in the info string so lines like
 *   ```` ```inline``` ```` never open a fence.
 * - Unclosed fences reaching EOF do NOT exempt any lines (Fail-Closed).
 */
function collectClosedFenceLineIndices(lines: readonly string[]): ReadonlySet<number> {
  const closedLines = new Set<number>()
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line === undefined) break
    const openBacktick = CM_OPEN_BACKTICK_FENCE_RE.exec(line)?.[1]
    const openTilde = openBacktick === undefined ? CM_OPEN_TILDE_FENCE_RE.exec(line)?.[1] : undefined
    const fenceChar: '`' | '~' | null = openBacktick !== undefined ? '`' : openTilde !== undefined ? '~' : null
    const fenceLen = openBacktick?.length ?? openTilde?.length ?? 0

    if (fenceChar === null) {
      i += 1
      continue
    }

    const closeRe = fenceChar === '`' ? CM_CLOSE_BACKTICK_FENCE_RE : CM_CLOSE_TILDE_FENCE_RE
    let closeIdx = -1
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j]
      if (candidate === undefined) break
      const closeRun = closeRe.exec(candidate)?.[1]
      if (closeRun !== undefined && closeRun.length >= fenceLen) {
        closeIdx = j
        break
      }
    }

    if (closeIdx === -1) {
      // Unclosed fence: Fail-Closed — do not exempt this line or any following lines.
      break
    }

    for (let k = i; k <= closeIdx; k += 1) {
      closedLines.add(k)
    }
    i = closeIdx + 1
  }
  return closedLines
}

function hasStandaloneSubagentHaltMarker(content: string): boolean {
  const lines = content.replaceAll('\r\n', '\n').split('\n')
  const closedFenceLines = collectClosedFenceLineIndices(lines)
  for (let i = 0; i < lines.length; i += 1) {
    if (closedFenceLines.has(i)) continue
    const line = lines[i]
    if (line !== undefined && STANDALONE_SUBAGENT_HALT_MARKER_RE.test(line.trim())) {
      return true
    }
  }
  return false
}

type BoundedFileReadResult =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly reason: 'exceeds_limit' | 'unreadable'; readonly detail: string }

async function readBoundedMemoryFileUtf8(
  absPath: string,
  maxBytes: number,
): Promise<BoundedFileReadResult> {
  const openFlags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
  let handle
  try {
    handle = await open(absPath, openFlags)
    const fstats = await handle.stat()
    if (!fstats.isFile()) {
      return { ok: false, reason: 'unreadable', detail: 'target is not a regular file' }
    }
    if (fstats.size > maxBytes) {
      return {
        ok: false,
        reason: 'exceeds_limit',
        detail: `file size ${fstats.size} B exceeds maximum allowed ${maxBytes} B`,
      }
    }
    if (fstats.size <= 0) return { ok: true, content: '' }
    const buf = Buffer.alloc(fstats.size)
    let totalRead = 0
    while (totalRead < fstats.size) {
      const { bytesRead } = await handle.read(buf, totalRead, fstats.size - totalRead, totalRead)
      if (bytesRead <= 0) break
      totalRead += bytesRead
    }
    return { ok: true, content: buf.subarray(0, totalRead).toString('utf8') }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    return {
      ok: false,
      reason: 'unreadable',
      detail: code !== undefined ? `unable to safely read file (${code})` : 'unable to safely read file',
    }
  } finally {
    if (handle !== undefined) {
      await handle.close()
    }
  }
}

type SubstantiveReportCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: 'missing_or_invalid' | 'substantive_invalid'; readonly reason: string }

async function verifySubstantiveReportFile(
  resolvedRepoRoot: string,
  runId: string,
  relPath: string,
  minBytes: number,
): Promise<SubstantiveReportCheckResult> {
  const lexical = normalizeStrictRepoRelPath(relPath)
  if (!lexical.ok) return { ok: false, kind: 'missing_or_invalid', reason: lexical.reason }

  const reportPrefix = `.memory/report/${runId}/`
  const degradedPrefix = `.memory/DEGRADED_REVIEW/${runId}/`
  if (!lexical.normalized.startsWith(reportPrefix) && !lexical.normalized.startsWith(degradedPrefix)) {
    return {
      ok: false,
      kind: 'missing_or_invalid',
      reason: `Path "${relPath}" must stay strictly inside ${reportPrefix} or ${degradedPrefix}.`,
    }
  }

  const parentSegments = lexical.segments.slice(0, -1)
  const leafSegment = lexical.segments.at(-1)
  if (leafSegment === undefined) {
    return { ok: false, kind: 'missing_or_invalid', reason: `Missing leaf segment in path: ${relPath}` }
  }
  const inspected = await inspectMemoryPath(resolvedRepoRoot, parentSegments, leafSegment)
  if (inspected.kind === 'missing') {
    return { ok: false, kind: 'missing_or_invalid', reason: `Required file does not exist: ${lexical.normalized}` }
  }
  if (inspected.kind === 'unreadable') {
    return {
      ok: false,
      kind: 'missing_or_invalid',
      reason: `Unable to inspect report path "${inspected.relPath}": ${inspected.detail}`,
    }
  }
  if (inspected.kind !== 'ok' || !inspected.stats.isFile()) {
    return {
      ok: false,
      kind: 'missing_or_invalid',
      reason: `Unsafe or non-regular file (symlinks and directories are forbidden): ${lexical.normalized}`,
    }
  }
  if (inspected.stats.size <= 0) {
    return { ok: false, kind: 'missing_or_invalid', reason: `Required file must be non-empty (size > 0): ${lexical.normalized}` }
  }
  if (inspected.stats.size < minBytes) {
    return {
      ok: false,
      kind: 'substantive_invalid',
      reason: `Report "${lexical.normalized}" is too small (${inspected.stats.size} B < minimum ${minBytes} B).`,
    }
  }

  const readResult = await readBoundedMemoryFileUtf8(inspected.absPath, MAX_REPORT_READ_BYTES)
  if (!readResult.ok) {
    return {
      ok: false,
      kind: 'missing_or_invalid',
      reason: `Unable to safely read report file "${lexical.normalized}": ${readResult.detail}`,
    }
  }
  const content = readResult.content

  if (!ATX_HEADING_RE.test(content)) {
    return {
      ok: false,
      kind: 'substantive_invalid',
      reason: `Report "${lexical.normalized}" must contain at least one Markdown ATX heading (# / ## / ###).`,
    }
  }

  const nonEmptyLines = content
    .replaceAll('\r\n', '\n')
    .split('\n')
    .filter(line => line.trim().length > 0)
  if (nonEmptyLines.length < MIN_SUBSTANTIVE_NON_EMPTY_LINES) {
    return {
      ok: false,
      kind: 'substantive_invalid',
      reason: `Report "${lexical.normalized}" must contain at least ${MIN_SUBSTANTIVE_NON_EMPTY_LINES} non-empty lines (got ${nonEmptyLines.length}).`,
    }
  }

  const strippedSubstantive = content
    .replace(PLACEHOLDER_WORD_RE, '')
    .replace(MARKDOWN_PUNCT_SPACE_RE, '')
  if (strippedSubstantive.length < MIN_SUBSTANTIVE_CHARS) {
    return {
      ok: false,
      kind: 'substantive_invalid',
      reason: `Report "${lexical.normalized}" lacks substantive content (${strippedSubstantive.length} chars < minimum ${MIN_SUBSTANTIVE_CHARS} chars after stripping placeholders and Markdown syntax).`,
    }
  }

  return { ok: true }
}

function reportUnsafeMemoryPath(
  inspected: MemoryPathInspection,
  label: string,
  reportedUnsafePaths: Set<string>,
  issues: ArtifactValidationIssue[],
): boolean {
  if (inspected.kind === 'missing') return false
  if (inspected.kind === 'symlink' || inspected.kind === 'not_dir' || inspected.kind === 'unreadable') {
    if (!reportedUnsafePaths.has(inspected.relPath)) {
      reportedUnsafePaths.add(inspected.relPath)
      const reasonText = inspected.kind === 'symlink'
        ? 'unsafe symlink detected'
        : inspected.kind === 'not_dir'
          ? 'unsafe non-directory parent detected'
          : `unreadable path (${inspected.detail})`
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: inspected.relPath,
        code: 'path_safety_violation',
        message: `${inspected.relPath}: ${reasonText} while scanning ${label}.`,
        hint: ARTIFACT_SHARED_HINTS.reportPathSafety,
      })
    }
    return true
  }
  if (!inspected.stats.isFile()) {
    if (!reportedUnsafePaths.has(inspected.relPath)) {
      reportedUnsafePaths.add(inspected.relPath)
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: inspected.relPath,
        code: 'path_safety_violation',
        message: `${inspected.relPath}: expected regular file for ${label}.`,
        hint: ARTIFACT_SHARED_HINTS.reportPathSafety,
      })
    }
    return true
  }
  return false
}

async function validateSubagentFailureGuardArtifacts(
  resolvedRepoRoot: string,
  runId: string,
  relManifestPath: string,
  manifest: ValidatedRunManifest,
  issues: ArtifactValidationIssue[],
): Promise<void> {
  const haltSignals: string[] = []
  const reportedUnsafePaths = new Set<string>()
  const inspectedCanonicalReports = new Map<string, MemoryPathInspection>()

  const progressFile = await inspectMemoryPath(
    resolvedRepoRoot,
    ['.memory', 'report', runId],
    SUBAGENT_HALT_PROGRESS_FILE,
  )
  if (
    !reportUnsafeMemoryPath(progressFile, 'subagent halt progress artifact', reportedUnsafePaths, issues)
    && progressFile.kind === 'ok'
  ) {
    haltSignals.push(`.memory/report/${runId}/${SUBAGENT_HALT_PROGRESS_FILE}`)
  }

  for (const spec of CANONICAL_REPORT_SPECS) {
    const inspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'report', runId], spec.fileName)
    inspectedCanonicalReports.set(spec.fileName, inspected)
    if (reportUnsafeMemoryPath(inspected, `canonical report "${spec.fileName}"`, reportedUnsafePaths, issues)) {
      continue
    }
    if (inspected.kind !== 'ok') continue
    const readResult = await readBoundedMemoryFileUtf8(inspected.absPath, MAX_REPORT_READ_BYTES)
    if (!readResult.ok) {
      const reportRelPath = `.memory/report/${runId}/${spec.fileName}`
      if (!reportedUnsafePaths.has(reportRelPath)) {
        reportedUnsafePaths.add(reportRelPath)
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: reportRelPath,
          code: 'path_safety_violation',
          message: `${reportRelPath}: failed Fail-Closed read while scanning canonical report "${spec.fileName}": ${readResult.detail}.`,
          hint: ARTIFACT_SHARED_HINTS.reportPathSafety,
        })
      }
      continue
    }
    if (hasStandaloneSubagentHaltMarker(readResult.content)) {
      haltSignals.push(`.memory/report/${runId}/${spec.fileName} (standalone VE_SUBAGENT_HALT:TRIPPED marker)`)
    }
  }

  const guard = manifest.subagent_failure_guard
  const isTripped = guard !== undefined && (guard.tripped || guard.consecutive_failures >= guard.threshold)

  if (haltSignals.length > 0 && (!isTripped || manifest.lifecycle_state === 'finalized')) {
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'subagent_failure_halt_inconsistent',
      message: `${relManifestPath}: subagent halt artifact signal(s) detected (${haltSignals.join(', ')}), but manifest does not record an active tripped subagent_failure_guard (lifecycle_state="${manifest.lifecycle_state}", tripped=${String(guard?.tripped ?? false)}).`,
      hint: ARTIFACT_SHARED_HINTS.subagentFailureHaltInconsistent,
    })
  }

  if (!isTripped) return

  if (manifest.lifecycle_state === 'finalized') {
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'subagent_failure_halt_finalize_forbidden',
      message: `${relManifestPath}: cannot set lifecycle_state="finalized" while subagent_failure_guard is tripped.`,
      hint: ARTIFACT_SHARED_HINTS.subagentFailureHaltFinalizeForbidden,
    })
  }

  if (guard.halted_at_stage === null) return
  const haltedIdx = STAGE_INDEX_MAP.get(guard.halted_at_stage) ?? -1

  for (const sg of manifest.stage_gates ?? []) {
    const sgIdx = STAGE_INDEX_MAP.get(sg.stage) ?? -1
    if (sgIdx > haltedIdx) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'subagent_failure_halt_stage_skip',
        message: `${relManifestPath}: stage_gates contains "${sg.stage}" beyond halted_at_stage "${guard.halted_at_stage}" while subagent_failure_guard is tripped.`,
        hint: ARTIFACT_SHARED_HINTS.subagentFailureHaltStageSkip,
      })
    } else if (sg.stage === guard.halted_at_stage && sg.passed) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'subagent_failure_halt_stage_skip',
        message: `${relManifestPath}: halted_at_stage "${guard.halted_at_stage}" must not be marked passed=true while subagent_failure_guard is tripped.`,
        hint: ARTIFACT_SHARED_HINTS.subagentFailureHaltStageSkip,
      })
    }
  }

  for (const spec of CANONICAL_REPORT_SPECS) {
    const reportStageIdx = STAGE_INDEX_MAP.get(spec.stage) ?? -1
    if (reportStageIdx <= haltedIdx) continue
    const inspected = inspectedCanonicalReports.get(spec.fileName)
    if (inspected?.kind === 'ok' && inspected.stats.isFile()) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'subagent_failure_halt_forged_report',
        message: `${relManifestPath}: canonical report ".memory/report/${runId}/${spec.fileName}" (stage "${spec.stage}") exists past halted_at_stage "${guard.halted_at_stage}" while subagent_failure_guard is tripped.`,
        hint: ARTIFACT_SHARED_HINTS.subagentFailureHaltForgedReport,
      })
    }
  }
}

async function inferActiveTargetStage(
  resolvedRepoRoot: string,
  runId: string,
  stageGates: readonly ManifestStageGateRecord[],
  subagentFailureGuard?: ValidatedRunManifest['subagent_failure_guard'],
): Promise<WorkflowStageId | undefined> {
  let maxStageIdx = -1
  for (const sg of stageGates) {
    if (!sg.passed) continue
    const idx = STAGE_INDEX_MAP.get(sg.stage) ?? -1
    if (idx > maxStageIdx) maxStageIdx = idx
  }
  const isTripped = subagentFailureGuard !== undefined
    && (subagentFailureGuard.tripped || subagentFailureGuard.consecutive_failures >= subagentFailureGuard.threshold)
  const haltedIdx = isTripped && subagentFailureGuard.halted_at_stage !== null
    ? (STAGE_INDEX_MAP.get(subagentFailureGuard.halted_at_stage) ?? -1)
    : -1
  for (const spec of CANONICAL_REPORT_SPECS) {
    if (!spec.downstreamForActiveInference) continue
    const idx = STAGE_INDEX_MAP.get(spec.stage) ?? -1
    if (haltedIdx !== -1 && idx >= haltedIdx) continue
    const inspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'report', runId], spec.fileName)
    if (inspected.kind === 'ok' && inspected.stats.isFile()) {
      if (idx > maxStageIdx) maxStageIdx = idx
    }
  }
  return maxStageIdx >= 0 ? WORKFLOW_STAGE_IDS[maxStageIdx] : undefined
}

function pushTransitionIssue(
  relManifestPath: string,
  reason: string,
  issues: ArtifactValidationIssue[],
): void {
  const hasCodeForFile = (code: string): boolean =>
    issues.some(issue => issue.file === relManifestPath && issue.code === code)

  if (reason.startsWith('STAGE_GATE_DUPLICATE_STAGE:')) {
    // Reported by Step B as `stage_gate_invalid` to avoid duplicate issues.
    return
  }
  if (reason.startsWith('SUBAGENT_FAILURE_HALT_FINALIZE_FORBIDDEN:')) {
    if (hasCodeForFile('subagent_failure_halt_finalize_forbidden')) return
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'subagent_failure_halt_finalize_forbidden',
      message: `${relManifestPath}: ${reason}`,
      hint: ARTIFACT_SHARED_HINTS.subagentFailureHaltFinalizeForbidden,
    })
    return
  }
  if (reason.startsWith('SUBAGENT_FAILURE_HALT_OUTCOME_FORBIDDEN:')) {
    if (hasCodeForFile('subagent_failure_halt_outcome_forbidden')) return
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'subagent_failure_halt_outcome_forbidden',
      message: `${relManifestPath}: ${reason}`,
      hint: ARTIFACT_SHARED_HINTS.subagentFailureHaltOutcomeForbidden,
    })
    return
  }
  if (reason.startsWith('SUBAGENT_FAILURE_HALT_STAGE_SKIP_FORBIDDEN:')) {
    if (hasCodeForFile('subagent_failure_halt_stage_skip')) return
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'subagent_failure_halt_stage_skip',
      message: `${relManifestPath}: ${reason}`,
      hint: ARTIFACT_SHARED_HINTS.subagentFailureHaltStageSkip,
    })
    return
  }
  if (reason.startsWith('STAGE_GATE_PROGRESSED_AFTER_FAILURE:')) {
    if (hasCodeForFile('stage_gate_progressed_after_failure')) return
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'stage_gate_progressed_after_failure',
      message: `${relManifestPath}: ${reason}`,
      hint: ARTIFACT_SHARED_HINTS.stageGateProgressedAfterFailure,
    })
    return
  }
  if (reason.startsWith('MANIFEST_SELECTED_ATTEMPT_MISMATCH:')) {
    if (hasCodeForFile('manifest_selected_attempt_mismatch')) return
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'manifest_selected_attempt_mismatch',
      message: `${relManifestPath}: ${reason}`,
      hint: ARTIFACT_SHARED_HINTS.manifestSelectedAttemptMismatch,
    })
    return
  }
  if (reason.startsWith('MANIFEST_FUSION_C_ATTEMPT_MISSING:')) {
    if (hasCodeForFile('manifest_fusion_c_attempt_missing')) return
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'manifest_fusion_c_attempt_missing',
      message: `${relManifestPath}: ${reason}`,
      hint: ARTIFACT_SHARED_HINTS.manifestFusionCAttemptMissing,
    })
    return
  }
  const message = `${relManifestPath}: ${reason}`
  if (issues.some(issue => issue.file === relManifestPath && issue.code === 'state_machine_invalid' && issue.message === message)) {
    return
  }
  issues.push({
    kind: 'run_manifest',
    owner: 'impl-lead',
    file: relManifestPath,
    code: 'state_machine_invalid',
    message,
    hint: ARTIFACT_SHARED_HINTS.manifestStateMachineInvalid,
  })
}

type StrictRelPathResult =
  | { readonly ok: true; readonly normalized: string; readonly segments: readonly string[] }
  | { readonly ok: false; readonly reason: string }

function normalizeStrictRepoRelPath(rawPath: string): StrictRelPathResult {
  if (rawPath.length === 0 || rawPath.trim() !== rawPath || rawPath.includes('\0')) {
    return { ok: false, reason: 'Path must be a non-empty trimmed string without NUL bytes.' }
  }
  if (rawPath.includes('\\')) {
    return { ok: false, reason: `Backslash separators are forbidden: ${rawPath}` }
  }
  if (rawPath.startsWith('/') || /^[a-zA-Z]:/u.test(rawPath)) {
    return { ok: false, reason: `Absolute or drive-prefixed paths are forbidden: ${rawPath}` }
  }
  const segments = rawPath.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return { ok: false, reason: `Invalid or traversal path segment in: ${rawPath}` }
    }
  }
  if (segments[0] === '.git') {
    return { ok: false, reason: `Protected .git directory is forbidden: ${rawPath}` }
  }
  return { ok: true, normalized: segments.join('/'), segments }
}

async function verifyScopedMemoryFile(
  resolvedRepoRoot: string,
  runId: string,
  relPath: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const lexical = normalizeStrictRepoRelPath(relPath)
  if (!lexical.ok) return lexical

  const reportPrefix = `.memory/report/${runId}/`
  const degradedPrefix = `.memory/DEGRADED_REVIEW/${runId}/`
  if (!lexical.normalized.startsWith(reportPrefix) && !lexical.normalized.startsWith(degradedPrefix)) {
    return {
      ok: false,
      reason: `Path "${relPath}" must stay strictly inside ${reportPrefix} or ${degradedPrefix}.`,
    }
  }

  const parentSegments = lexical.segments.slice(0, -1)
  const leafSegment = lexical.segments.at(-1)
  if (leafSegment === undefined) {
    return { ok: false, reason: `Missing leaf segment in path: ${relPath}` }
  }
  const inspected = await inspectMemoryPath(resolvedRepoRoot, parentSegments, leafSegment)
  if (inspected.kind === 'missing') {
    return { ok: false, reason: `Required file does not exist: ${lexical.normalized}` }
  }
  if (inspected.kind === 'unreadable') {
    return { ok: false, reason: `Unable to inspect path "${inspected.relPath}": ${inspected.detail}` }
  }
  if (inspected.kind !== 'ok' || !inspected.stats.isFile()) {
    return { ok: false, reason: `Unsafe or non-regular file (symlinks and directories are forbidden): ${lexical.normalized}` }
  }
  if (inspected.stats.size <= 0) {
    return { ok: false, reason: `Required file must be non-empty (size > 0): ${lexical.normalized}` }
  }
  return { ok: true }
}

async function verifyExemptionDocLineCount(
  resolvedRepoRoot: string,
  evidenceRef: string,
): Promise<{ readonly ok: true; readonly actualLines: number } | { readonly ok: false; readonly reason: string }> {
  const lexical = normalizeStrictRepoRelPath(evidenceRef)
  if (!lexical.ok) return lexical

  const parentSegments = lexical.segments.slice(0, -1)
  const leafSegment = lexical.segments.at(-1)
  if (leafSegment === undefined) {
    return { ok: false, reason: `Missing leaf segment in evidence_ref: ${evidenceRef}` }
  }
  let current = resolvedRepoRoot
  for (const [i, segment] of parentSegments.entries()) {
    current = join(current, segment)
    const relPrefix = parentSegments.slice(0, i + 1).join('/')
    const res = await safeLstat(current)
    if (res.kind === 'missing') return { ok: false, reason: `Exemption doc parent does not exist: ${relPrefix}` }
    if (res.kind === 'error') return { ok: false, reason: `Unable to inspect exemption doc parent "${relPrefix}": ${res.detail}` }
    if (res.stats.isSymbolicLink()) return { ok: false, reason: `Exemption doc parent must not be a symlink: ${relPrefix}` }
    if (!res.stats.isDirectory()) return { ok: false, reason: `Exemption doc parent is not a directory: ${relPrefix}` }
  }

  const leafPath = join(current, leafSegment)
  const leafRes = await safeLstat(leafPath)
  if (leafRes.kind === 'missing') return { ok: false, reason: `Exemption doc does not exist: ${lexical.normalized}` }
  if (leafRes.kind === 'error') return { ok: false, reason: `Unable to inspect exemption doc "${lexical.normalized}": ${leafRes.detail}` }
  if (leafRes.stats.isSymbolicLink()) return { ok: false, reason: `Exemption doc must not be a symlink: ${lexical.normalized}` }
  if (!leafRes.stats.isFile()) return { ok: false, reason: `Exemption doc must be a regular file: ${lexical.normalized}` }

  const openFlags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
  let handle
  try {
    handle = await open(leafPath, openFlags)
    const fstats = await handle.stat()
    if (!fstats.isFile()) {
      return { ok: false, reason: `Exemption doc is not a regular file: ${lexical.normalized}` }
    }
    if (fstats.size > MAX_EXEMPTION_DOC_BYTES) {
      return {
        ok: false,
        reason: `Exemption doc exceeds 1 MiB limit (${fstats.size} bytes): ${lexical.normalized}`,
      }
    }
    const content = await handle.readFile({ encoding: 'utf8' })
    const normalizedText = content.replaceAll('\r\n', '\n')
    const strippedTrailing = normalizedText.endsWith('\n') ? normalizedText.slice(0, -1) : normalizedText
    const actualLines = strippedTrailing.length === 0 ? 0 : strippedTrailing.split('\n').length
    if (actualLines === 0) {
      return {
        ok: false,
        reason: `Exemption doc "${lexical.normalized}" must be non-empty (0 lines on disk).`,
      }
    }
    if (actualLines > MAX_EXEMPTION_DOC_LINES) {
      return {
        ok: false,
        reason: `Exemption doc "${lexical.normalized}" has ${actualLines} lines on disk (exceeds <= ${MAX_EXEMPTION_DOC_LINES} lines).`,
      }
    }
    return { ok: true, actualLines }
  } catch (error) {
    return {
      ok: false,
      reason: `Unable to safely read exemption doc "${lexical.normalized}": ${(error as Error).message}`,
    }
  } finally {
    if (handle !== undefined) {
      await handle.close()
    }
  }
}

function getLatestCandidateAAttemptChanges(attempts: readonly unknown[]): readonly unknown[] | null {
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const item = attempts[i]
    if (!isPlainRecord(item)) continue
    if (item.candidate !== 'A') continue
    if (!Array.isArray(item.changes)) return null
    return item.changes as readonly unknown[]
  }
  return null
}

function getMaxRoundDualReviewsForPhase(
  dualReviews: readonly ManifestDualReviewRecord[],
  phase: DualReviewPhase,
): readonly ManifestDualReviewRecord[] {
  const maxRoundByBatch = new Map<number, number>()
  for (const dr of dualReviews) {
    if (dr.phase !== phase) continue
    const batch = dr.rework_batch ?? 1
    const prevMax = maxRoundByBatch.get(batch) ?? 0
    if (dr.round > prevMax) {
      maxRoundByBatch.set(batch, dr.round)
    }
  }
  if (maxRoundByBatch.size === 0) return []
  const sortedBatches = [...maxRoundByBatch.keys()].sort((a, b) => a - b)
  const result: ManifestDualReviewRecord[] = []
  for (const batch of sortedBatches) {
    const maxRound = maxRoundByBatch.get(batch)
    if (maxRound === undefined) continue
    for (const dr of dualReviews) {
      if (dr.phase === phase && (dr.rework_batch ?? 1) === batch && dr.round === maxRound) {
        result.push(dr)
      }
    }
  }
  return result
}

async function validateManifestDualReviewsAndStageGates(
  resolvedRepoRoot: string,
  runId: string,
  relManifestPath: string,
  manifest: ValidatedRunManifest,
  requestedStage: WorkflowStageId | undefined,
  issues: ArtifactValidationIssue[],
): Promise<void> {
  const dualReviews = manifest.dual_reviews ?? []
  const stageGates = manifest.stage_gates ?? []

  // Step A: Validate every dual_reviews entry & build lookup maps
  const dualReviewById = new Map<string, ManifestDualReviewRecord>()
  const validDualReviewIds = new Set<string>()

  for (const [idx, dr] of dualReviews.entries()) {
    const label = `${relManifestPath}: dual_reviews[${idx}] (${dr.review_round_id})`
    let drValid = true

    if (dualReviewById.has(dr.review_round_id)) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: duplicate review_round_id "${dr.review_round_id}".`,
        hint: 'Ensure every entry in dual_reviews[] has a unique review_round_id.',
      })
    } else {
      dualReviewById.set(dr.review_round_id, dr)
    }

    if (dr.reviewer_a.trim().toLowerCase() === dr.reviewer_b.trim().toLowerCase()) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: reviewer_a ("${dr.reviewer_a}") and reviewer_b ("${dr.reviewer_b}") must be distinct.`,
        hint: 'Assign two distinct independent reviewers for every dual-review round.',
      })
    }

    if (dr.focus_a.trim().toLowerCase() === dr.focus_b.trim().toLowerCase()) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: focus_a ("${dr.focus_a}") and focus_b ("${dr.focus_b}") must be distinct.`,
        hint: 'Assign two distinct review focuses for every dual-review round.',
      })
    }

    if (dr.phase === 'milestone_a' && dr.round > MAX_MILESTONE_A_ROUNDS) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: phase "milestone_a" round ${dr.round} exceeds maximum allowed rounds (${MAX_MILESTONE_A_ROUNDS}).`,
        hint: `Milestone A dual review is strictly capped at <= ${MAX_MILESTONE_A_ROUNDS} rounds (never run round ${MAX_MILESTONE_A_ROUNDS + 1}); remove invalid round > ${MAX_MILESTONE_A_ROUNDS} records and close within rounds 1..${MAX_MILESTONE_A_ROUNDS}.`,
      })
    }

    if (dr.phase === 'stage_3' && dr.round > MAX_STAGE_3_ROUNDS) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: phase "${dr.phase}" round ${dr.round} exceeds maximum allowed rounds (${MAX_STAGE_3_ROUNDS}).`,
        hint: `Stage 3 dual review is strictly capped at <= ${MAX_STAGE_3_ROUNDS} rounds (never run round ${MAX_STAGE_3_ROUNDS + 1}); remove invalid round > ${MAX_STAGE_3_ROUNDS} records and close within rounds 1..${MAX_STAGE_3_ROUNDS}.`,
      })
    }

    if (dr.phase === 'stage_5_rework' || dr.phase === 'post_finalize_rework') {
      if (dr.round > MAX_REWORK_ROUNDS) {
        drValid = false
        const batch = dr.rework_batch ?? 1
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'dual_review_invalid',
          message: `${label}: phase "${dr.phase}" (batch ${batch}) round ${dr.round} exceeds maximum allowed rounds (${MAX_REWORK_ROUNDS}).`,
          hint: `Each rework batch for "${dr.phase}" is strictly capped at <= ${MAX_REWORK_ROUNDS} dual-review rounds (never run round ${MAX_REWORK_ROUNDS + 1} in the same batch); to start a new user rework batch, increment rework_batch and reset round to 1.`,
        })
      }
    }

    if (dr.triggered_code_change === false) {
      const mismatches: string[] = []
      if (dr.initial_p0_count !== undefined && dr.initial_p0_count !== dr.p0_count) {
        mismatches.push(`initial_p0_count=${dr.initial_p0_count} !== p0_count=${dr.p0_count}`)
      }
      if (dr.initial_p1_count !== undefined && dr.initial_p1_count !== dr.p1_count) {
        mismatches.push(`initial_p1_count=${dr.initial_p1_count} !== p1_count=${dr.p1_count}`)
      }
      if (dr.initial_p2_count !== undefined && dr.initial_p2_count !== dr.p2_count) {
        mismatches.push(`initial_p2_count=${dr.initial_p2_count} !== p2_count=${dr.p2_count}`)
      }
      if (mismatches.length > 0) {
        drValid = false
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'dual_review_invalid',
          message: `${label}: triggered_code_change is false but initial defect counts differ from final counts (${mismatches.join(', ')}).`,
          hint: 'When triggered_code_change is false, any explicit initial_p{0,1,2}_count must equal p{0,1,2}_count; if fixes occurred, set triggered_code_change: true.',
        })
      }
    }

    if (dr.mode === 'swapped_focus' && !dr.swapped_focus_completed) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'dual_review_swap_missing',
        message: `${label}: mode "swapped_focus" requires swapped_focus_completed === true.`,
        hint: ARTIFACT_SHARED_HINTS.dualReviewSwapMissing,
      })
    }

    const initialDefectTotal = (dr.initial_p0_count ?? 0) + (dr.initial_p1_count ?? 0) + (dr.initial_p2_count ?? 0)
    const finalDefectTotal = dr.p0_count + dr.p1_count + dr.p2_count
    if ((finalDefectTotal > 0 || dr.triggered_code_change === true || initialDefectTotal > 0) && !dr.cross_exam_completed) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'dual_review_cross_exam_missing',
        message: `${label}: defects found or fixes triggered (p0=${dr.p0_count}, p1=${dr.p1_count}, p2=${dr.p2_count}, initial=${initialDefectTotal}, triggered_code_change=${String(dr.triggered_code_change ?? false)}) require cross_exam_completed === true.`,
        hint: ARTIFACT_SHARED_HINTS.dualReviewCrossExamMissing,
      })
    }

    const reportCheck = await verifySubstantiveReportFile(resolvedRepoRoot, runId, dr.report_ref, 200)
    if (!reportCheck.ok) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: reportCheck.kind === 'substantive_invalid'
          ? 'report_substantive_structure_invalid'
          : 'dual_review_report_invalid',
        message: `${label}: invalid report_ref "${dr.report_ref}": ${reportCheck.reason}`,
        hint: reportCheck.kind === 'substantive_invalid'
          ? ARTIFACT_SHARED_HINTS.reportSubstantiveStructureInvalid
          : ARTIFACT_SHARED_HINTS.dualReviewReportInvalid,
      })
    }

    if (dr.mode === 'small_scope_single_round') {
      const ex = dr.small_scope_exemption
      const failExemption = (reason: string): void => {
        drValid = false
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'small_scope_exemption_invalid',
          message: `${label}: ${reason}`,
          hint: 'Satisfy all Fail-Closed small-scope exemption criteria or execute full swapped_focus dual review.',
        })
      }

      if (ex === null) {
        failExemption('mode "small_scope_single_round" requires non-null small_scope_exemption evidence.')
      } else {
        if (ex.touches_arch_or_state_machine || ex.touches_security_or_schema) {
          failExemption('small_scope_exemption requires touches_arch_or_state_machine === false and touches_security_or_schema === false.')
        }
        if (DOC_EXEMPTION_PHASES.has(dr.phase) && ex.kind !== 'doc') {
          failExemption(`phase "${dr.phase}" only permits small_scope_exemption.kind === "doc" (got "${ex.kind}").`)
        }
        if (CODE_EXEMPTION_PHASES.has(dr.phase) && ex.kind !== 'code') {
          failExemption(`phase "${dr.phase}" only permits small_scope_exemption.kind === "code" (got "${ex.kind}").`)
        }

        if (ex.kind === 'code') {
          if (ex.changed_files === undefined || ex.changed_files > 3) {
            failExemption(`code exemption requires changed_files <= 3 (got ${String(ex.changed_files)}).`)
          }
          if (ex.changed_lines === undefined || ex.changed_lines > 150) {
            failExemption(`code exemption requires changed_lines <= 150 (got ${String(ex.changed_lines)}).`)
          }
          if (dr.phase === 'stage_3') {
            const changes = getLatestCandidateAAttemptChanges(manifest.attempts)
            if (changes === null || changes.length === 0) {
              failExemption(`phase "${dr.phase}" code exemption requires a latest candidate "A" attempt with non-empty changes[].`)
            } else if (changes.length > 3 || changes.length !== ex.changed_files) {
              failExemption(
                `phase "${dr.phase}" code exemption changed_files (${String(ex.changed_files)}) must match latest candidate "A" attempt changes.length (${changes.length}) and be <= 3.`,
              )
            }
          }
        } else {
          if (ex.target_doc_total_lines === undefined || ex.target_doc_total_lines > MAX_EXEMPTION_DOC_LINES) {
            failExemption(
              `doc exemption requires target_doc_total_lines <= ${MAX_EXEMPTION_DOC_LINES} (got ${String(ex.target_doc_total_lines)}).`,
            )
          }
          if (ex.evidence_ref === undefined) {
            failExemption('doc exemption requires evidence_ref pointing to the target document on disk.')
          } else {
            const diskCheck = await verifyExemptionDocLineCount(resolvedRepoRoot, ex.evidence_ref)
            if (!diskCheck.ok) {
              failExemption(diskCheck.reason)
            }
          }
        }
      }
    }

    if (drValid) {
      validDualReviewIds.add(dr.review_round_id)
    }
  }

  // Step B: Validate stage_gates structural & referential integrity
  const stageGateByStage = new Map<WorkflowStageId, ManifestStageGateRecord>()
  for (const [idx, sg] of stageGates.entries()) {
    const label = `${relManifestPath}: stage_gates[${idx}] (${sg.stage})`
    if (stageGateByStage.has(sg.stage)) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'stage_gate_invalid',
        message: `${label}: duplicate stage gate entry for "${sg.stage}".`,
        hint: 'Ensure each WorkflowStageId appears at most once in stage_gates[].',
      })
    } else {
      stageGateByStage.set(sg.stage, sg)
    }

    for (const artifactPath of sg.required_artifacts) {
      const check = await verifyScopedMemoryFile(resolvedRepoRoot, runId, artifactPath)
      if (!check.ok) {
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'stage_gate_artifact_invalid',
          message: `${label}: invalid required_artifacts entry "${artifactPath}": ${check.reason}`,
          hint: ARTIFACT_SHARED_HINTS.stageGateArtifactInvalid,
        })
      }
    }

    const allowedPhases = STAGE_ALLOWED_DUAL_REVIEW_PHASES[sg.stage]
    for (const drId of sg.dual_review_ids) {
      const dr = dualReviewById.get(drId)
      if (dr === undefined) {
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'stage_gate_dual_review_ref_invalid',
          message: `${label}: dual_review_ids references unknown review_round_id "${drId}".`,
          hint: 'Reference only existing review_round_id values from dual_reviews[].',
        })
      } else if (!allowedPhases.has(dr.phase)) {
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'stage_gate_dual_review_ref_invalid',
          message: `${label}: dual_review_id "${drId}" has phase "${dr.phase}" which does not match stage "${sg.stage}".`,
          hint: `Bind only phase-matching dual_reviews[] records to stage "${sg.stage}".`,
        })
      }
    }
  }

  // Step C: Determine target stage to enforce
  const targetStage: WorkflowStageId | undefined = requestedStage
    ?? (manifest.lifecycle_state === 'finalized'
      ? 'stage_6_finalize'
      : await inferActiveTargetStage(resolvedRepoRoot, runId, stageGates, manifest.subagent_failure_guard))
  if (targetStage === undefined) return

  const checkedStages = new Set<WorkflowStageId>()

  const requireStagePassedRecord = (stageId: WorkflowStageId): void => {
    const sg = stageGateByStage.get(stageId)
    if (sg === undefined || !sg.passed) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'stage_gate_failed',
        message: `${relManifestPath}: stage "${stageId}" requires a stage_gates[] record with passed === true.`,
        hint: `Record { stage: "${stageId}", passed: true, ... } in stage_gates[] after completing ${stageId}.`,
      })
    }
  }

  const requireScopedFile = async (stageId: WorkflowStageId, relPath: string): Promise<void> => {
    const check = await verifyScopedMemoryFile(resolvedRepoRoot, runId, relPath)
    if (!check.ok) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'stage_gate_artifact_missing',
        message: `${relManifestPath}: stage "${stageId}" missing/invalid required artifact "${relPath}": ${check.reason}`,
        hint: ARTIFACT_SHARED_HINTS.stageGateArtifactMissing,
      })
    }
  }

  const requireSubstantiveReport = async (
    stageId: WorkflowStageId,
    relPath: string,
    minBytes: number,
    missingCode = 'stage_gate_artifact_missing',
    missingHint: string = ARTIFACT_SHARED_HINTS.stageGateArtifactMissing,
  ): Promise<void> => {
    const check = await verifySubstantiveReportFile(resolvedRepoRoot, runId, relPath, minBytes)
    if (!check.ok) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: check.kind === 'substantive_invalid' ? 'report_substantive_structure_invalid' : missingCode,
        message: `${relManifestPath}: stage "${stageId}" ${check.kind === 'substantive_invalid' ? 'substantive report check failed' : 'missing/invalid required artifact'} "${relPath}": ${check.reason}`,
        hint: check.kind === 'substantive_invalid'
          ? ARTIFACT_SHARED_HINTS.reportSubstantiveStructureInvalid
          : missingHint,
      })
    }
  }

  const requireFinalRoundDualReview = (
    stageId: WorkflowStageId,
    phase: DualReviewPhase,
    requireZeroDefects: boolean,
    allowOpenDefects?: (dr: ManifestDualReviewRecord) => boolean,
  ): readonly ManifestDualReviewRecord[] => {
    const finalRounds = getMaxRoundDualReviewsForPhase(dualReviews, phase)
    if (finalRounds.length === 0) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'stage_gate_dual_review_missing',
        message: `${relManifestPath}: stage "${stageId}" requires at least one dual_reviews[] record with phase "${phase}".`,
        hint: `Complete dual review for phase "${phase}" and record it in dual_reviews[].`,
      })
      return []
    }
    const stageGate = stageGateByStage.get(stageId)
    for (const dr of finalRounds) {
      if (!validDualReviewIds.has(dr.review_round_id)) {
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'stage_gate_dual_review_invalid',
          message: `${relManifestPath}: stage "${stageId}" final round "${dr.review_round_id}" (round ${dr.round}) for phase "${phase}" failed dual-review validation.`,
          hint: `Fix dual-review violations on "${dr.review_round_id}" or complete a new valid round.`,
        })
      }
      const defectsAllowed = allowOpenDefects?.(dr) === true
      if (requireZeroDefects && !defectsAllowed && (dr.p0_count !== 0 || dr.p1_count !== 0 || dr.p2_count !== 0)) {
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'stage_gate_defects_open',
          message: `${relManifestPath}: stage "${stageId}" final round "${dr.review_round_id}" (round ${dr.round}) for phase "${phase}" has non-zero defects (p0=${dr.p0_count}, p1=${dr.p1_count}, p2=${dr.p2_count}).`,
          hint: `Resolve all P0/P1/P2 findings and record a clean 0/0/0 final dual-review round for "${phase}".`,
        })
      }
      if (stageGate !== undefined && !stageGate.dual_review_ids.includes(dr.review_round_id)) {
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'stage_gate_dual_review_unbound',
          message: `${relManifestPath}: stage_gates["${stageId}"].dual_review_ids must include final dual review "${dr.review_round_id}".`,
          hint: `Add "${dr.review_round_id}" to stage_gates["${stageId}"].dual_review_ids.`,
        })
      }
    }
    return finalRounds
  }

  const validateRoundConvergenceAndDisjointness = (options: {
    readonly stageId: WorkflowStageId
    readonly phase: 'stage_3' | 'stage_5_rework' | 'post_finalize_rework'
    readonly maxRounds: number
    readonly priorPhases: readonly DualReviewPhase[]
    readonly priorPhaseLabel: string
    readonly alreadyValidatedFinalRoundIds?: ReadonlySet<string>
    readonly requireGaplessRounds?: boolean
  }): void => {
    const {
      stageId,
      phase,
      maxRounds,
      priorPhases,
      priorPhaseLabel,
      alreadyValidatedFinalRoundIds,
      requireGaplessRounds,
    } = options
    const phaseRounds = dualReviews.filter(dr => dr.phase === phase)
    if (phaseRounds.length === 0) return

    const isReworkPhase = phase === 'stage_5_rework' || phase === 'post_finalize_rework'
    const formatRoundLabel = (batch: number, round: number): string =>
      isReworkPhase ? `batch ${batch}, round ${round}` : `round ${round}`
    const skipFinalIds = alreadyValidatedFinalRoundIds ?? new Set<string>()
    const batches = new Map<number, ManifestDualReviewRecord[]>()
    for (const dr of phaseRounds) {
      const batch = dr.rework_batch ?? 1
      const bucket = batches.get(batch)
      if (bucket) {
        bucket.push(dr)
      } else {
        batches.set(batch, [dr])
      }
    }
    const sortedBatches = [...batches.keys()].sort((a, b) => a - b)

    for (const batch of sortedBatches) {
      const batchRounds = batches.get(batch)
      if (!batchRounds) continue
      const withinBatchSuffix = isReworkPhase ? ` within batch ${batch}` : ''
      const parenBatchSuffix = isReworkPhase ? ` (batch ${batch})` : ''
      const seenRoundNumbers = new Set<number>()
      let batchMaxRound = 0

      for (const dr of batchRounds) {
        if (dr.round > batchMaxRound) {
          batchMaxRound = dr.round
        }
        if (!skipFinalIds.has(dr.review_round_id) && !validDualReviewIds.has(dr.review_round_id)) {
          issues.push({
            kind: 'run_manifest',
            owner: 'impl-lead',
            file: relManifestPath,
            code: 'stage_gate_dual_review_invalid',
            message: `${relManifestPath}: ${phase} round "${dr.review_round_id}" (${formatRoundLabel(batch, dr.round)}) failed dual-review validation.`,
            hint: `Ensure ${phase} round "${dr.review_round_id}" satisfies swapped-focus, cross-examination, mutually disjoint blind reviewer, and <= ${maxRounds} round constraints${withinBatchSuffix}.`,
          })
        }
        if (seenRoundNumbers.has(dr.round)) {
          issues.push({
            kind: 'run_manifest',
            owner: 'impl-lead',
            file: relManifestPath,
            code: 'dual_review_invalid',
            message: `${relManifestPath}: phase "${phase}"${parenBatchSuffix} has duplicate round ${dr.round} ("${dr.review_round_id}").`,
            hint: isReworkPhase
              ? `Assign a strictly unique round number (1..${maxRounds}) to each ${phase} record within batch ${batch}; increment rework_batch for a new rework batch.`
              : `Assign a strictly unique round number (1..${maxRounds}) to each ${phase} record.`,
          })
        } else {
          seenRoundNumbers.add(dr.round)
        }
        if (requireGaplessRounds === true && dr.round >= 2) {
          const hasValidPrevRound = batchRounds.some(
            prev => prev.round === dr.round - 1 && validDualReviewIds.has(prev.review_round_id),
          )
          if (!hasValidPrevRound) {
            issues.push({
              kind: 'run_manifest',
              owner: 'impl-lead',
              file: relManifestPath,
              code: 'stage_gate_dual_review_missing',
              message: `${relManifestPath}: ${phase} round "${dr.review_round_id}" (${formatRoundLabel(batch, dr.round)}) is missing a valid predecessor round ${dr.round - 1}.`,
              hint: `Record a valid ${phase} round ${dr.round - 1} before round ${dr.round} (gapless round progression 1 -> 2 -> 3 is mandatory).`,
            })
          }
        }
      }

      const batchFinalRounds = batchRounds.filter(dr => dr.round === batchMaxRound)
      for (const dr of batchFinalRounds) {
        if (!skipFinalIds.has(dr.review_round_id) && (dr.p0_count !== 0 || dr.p1_count !== 0 || dr.p2_count !== 0)) {
          issues.push({
            kind: 'run_manifest',
            owner: 'impl-lead',
            file: relManifestPath,
            code: 'stage_gate_defects_open',
            message: `${relManifestPath}: stage "${stageId}" final round "${dr.review_round_id}" (${formatRoundLabel(batch, dr.round)}) for phase "${phase}" has non-zero defects (p0=${dr.p0_count}, p1=${dr.p1_count}, p2=${dr.p2_count}).`,
            hint: `Resolve all P0/P1/P2 findings and record a clean 0/0/0 final dual-review round for "${phase}"${parenBatchSuffix}.`,
          })
        }
        const initialTotal = (dr.initial_p0_count ?? 0) + (dr.initial_p1_count ?? 0) + (dr.initial_p2_count ?? 0)
        const triggeredFix = dr.triggered_code_change === true || initialTotal > 0
        if (triggeredFix && dr.round < maxRounds) {
          issues.push({
            kind: 'run_manifest',
            owner: 'impl-lead',
            file: relManifestPath,
            code: 'stage_gate_dual_review_invalid',
            message: `${relManifestPath}: ${stageId} final dual-review round "${dr.review_round_id}" (${formatRoundLabel(batch, dr.round)}) triggered code changes or detected initial defects (triggered_code_change=${String(dr.triggered_code_change ?? false)}, initial_defects=${initialTotal}) and cannot serve as a clean convergence round.`,
            hint: `After fixing defects and passing original-2-reviewer re-review, dispatch two new mutually disjoint blind reviewers with zero prior-findings context (round ${dr.round + 1}, <= ${maxRounds})${withinBatchSuffix} until a round passes cleanly with 0/0/0 and triggered_code_change: false (or close on terminal round ${maxRounds} after original-2-reviewer re-review confirms 0/0/0 closure).`,
          })
        }
      }
    }

    const priorPhaseSet = new Set<DualReviewPhase>(priorPhases)
    const priorReviewers = new Set<string>()
    for (const prevDr of dualReviews) {
      if (!priorPhaseSet.has(prevDr.phase)) continue
      priorReviewers.add(prevDr.reviewer_a.trim().toLowerCase())
      priorReviewers.add(prevDr.reviewer_b.trim().toLowerCase())
    }

    const priorScope = priorPhaseLabel.length > 0
      ? `${priorPhaseLabel} or an earlier ${phase} round`
      : `an earlier ${phase} round`
    const priorHintScope = priorPhaseLabel.length > 0
      ? `${priorPhaseLabel} and all prior ${phase} rounds`
      : `all prior ${phase} rounds`

    const sortedRounds = [...phaseRounds].sort(
      (a, b) => (a.rework_batch ?? 1) - (b.rework_batch ?? 1) || a.round - b.round,
    )
    for (const curDr of sortedRounds) {
      const curA = curDr.reviewer_a.trim().toLowerCase()
      const curB = curDr.reviewer_b.trim().toLowerCase()
      if (priorReviewers.has(curA) || priorReviewers.has(curB)) {
        issues.push({
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: relManifestPath,
          code: 'dual_review_reviewer_overlap',
          message: `${relManifestPath}: ${phase} "${curDr.review_round_id}" (${formatRoundLabel(curDr.rework_batch ?? 1, curDr.round)}) reuses a reviewer from ${priorScope}.`,
          hint: isReworkPhase
            ? `Dispatch two completely new mutually disjoint reviewers for every ${phase} round, disjoint from ${priorHintScope} across all batches.`
            : `Dispatch two completely new mutually disjoint reviewers for every ${phase} round, disjoint from ${priorHintScope}.`,
        })
      }
      priorReviewers.add(curA)
      priorReviewers.add(curB)
    }
  }

  const enforceStrictReworkForFinalize = (): void => {
    if (!stageGateByStage.has('stage_5_rework') && dualReviews.some(dr => dr.phase === 'stage_5_rework')) {
      validateRoundConvergenceAndDisjointness({
        stageId: 'stage_6_finalize',
        phase: 'stage_5_rework',
        maxRounds: MAX_REWORK_ROUNDS,
        priorPhases: ['stage_3'],
        priorPhaseLabel: 'stage_3',
        requireGaplessRounds: true,
      })
    }
    if (dualReviews.some(dr => dr.phase === 'post_finalize_rework')) {
      validateRoundConvergenceAndDisjointness({
        stageId: 'stage_6_finalize',
        phase: 'post_finalize_rework',
        maxRounds: MAX_REWORK_ROUNDS,
        priorPhases: ['stage_3', 'stage_5_rework'],
        priorPhaseLabel: 'stage_3 / stage_5_rework',
        requireGaplessRounds: true,
      })
    }
  }

  const enforceStage = async (stageId: WorkflowStageId): Promise<void> => {
    if (checkedStages.has(stageId)) return
    checkedStages.add(stageId)

    switch (stageId) {
      case 'stage_0': {
        await requireScopedFile('stage_0', `.memory/DEGRADED_REVIEW/${runId}/task_contract.frozen.md`)
        await requireScopedFile('stage_0', `.memory/DEGRADED_REVIEW/${runId}/compare_protocol.frozen.md`)
        await requireScopedFile('stage_0', `.memory/report/${runId}/00_workflow_patch.md`)
        requireStagePassedRecord('stage_0')
        return
      }

      case 'stage_1_milestone_a': {
        await enforceStage('stage_0')
        await requireSubstantiveReport('stage_1_milestone_a', `.memory/report/${runId}/01_milestone_a_design.md`, 400)
        const milestoneARounds = dualReviews.filter(dr => dr.phase === 'milestone_a')
        const finalRounds = requireFinalRoundDualReview(
          'stage_1_milestone_a',
          'milestone_a',
          true,
          dr => dr.round === MAX_MILESTONE_A_ROUNDS && dr.cross_exam_completed,
        )
        const finalRoundIds = new Set(finalRounds.map(dr => dr.review_round_id))
        const seenRoundNumbers = new Set<number>()

        for (const dr of milestoneARounds) {
          if (!finalRoundIds.has(dr.review_round_id) && !validDualReviewIds.has(dr.review_round_id)) {
            issues.push({
              kind: 'run_manifest',
              owner: 'impl-lead',
              file: relManifestPath,
              code: 'stage_gate_dual_review_invalid',
              message: `${relManifestPath}: milestone_a round "${dr.review_round_id}" (round ${dr.round}) failed dual-review validation.`,
              hint: `Ensure earlier milestone_a round "${dr.review_round_id}" satisfies swapped-focus, cross-examination, and <= ${MAX_MILESTONE_A_ROUNDS} round constraints.`,
            })
          }

          if (seenRoundNumbers.has(dr.round)) {
            issues.push({
              kind: 'run_manifest',
              owner: 'impl-lead',
              file: relManifestPath,
              code: 'dual_review_invalid',
              message: `${relManifestPath}: phase "milestone_a" has duplicate round ${dr.round} ("${dr.review_round_id}").`,
              hint: `Assign a strictly unique round number (1..${MAX_MILESTONE_A_ROUNDS}) to each milestone_a record.`,
            })
          } else {
            seenRoundNumbers.add(dr.round)
          }

          if (dr.round >= 2) {
            const hasValidPrevRound = milestoneARounds.some(
              prev => prev.round === dr.round - 1 && validDualReviewIds.has(prev.review_round_id),
            )
            if (!hasValidPrevRound) {
              issues.push({
                kind: 'run_manifest',
                owner: 'impl-lead',
                file: relManifestPath,
                code: 'stage_gate_dual_review_missing',
                message: `${relManifestPath}: milestone_a round "${dr.review_round_id}" (round ${dr.round}) is missing a valid predecessor round ${dr.round - 1}.`,
                hint: `Record a valid milestone_a round ${dr.round - 1} before round ${dr.round} (gapless round progression 1 -> 2 -> 3 is mandatory).`,
              })
            }

            const priorReviewers = new Set<string>()
            for (const prev of milestoneARounds) {
              if (prev.round < dr.round) {
                priorReviewers.add(prev.reviewer_a.trim().toLowerCase())
                priorReviewers.add(prev.reviewer_b.trim().toLowerCase())
              }
            }
            const curA = dr.reviewer_a.trim().toLowerCase()
            const curB = dr.reviewer_b.trim().toLowerCase()
            if (priorReviewers.has(curA) || priorReviewers.has(curB)) {
              issues.push({
                kind: 'run_manifest',
                owner: 'impl-lead',
                file: relManifestPath,
                code: 'dual_review_reviewer_overlap',
                message: `${relManifestPath}: milestone_a round "${dr.review_round_id}" (round ${dr.round}) reuses a reviewer from an earlier milestone_a round.`,
                hint: 'Dispatch two completely new mutually disjoint blind reviewers for every milestone_a round >= 2, disjoint from all prior milestone_a rounds.',
              })
            }
          }

          if (dr.round < MAX_MILESTONE_A_ROUNDS && dr.p0_count + dr.p1_count + dr.p2_count > 0) {
            const hasLaterValidRound = milestoneARounds.some(
              later => later.round > dr.round && validDualReviewIds.has(later.review_round_id),
            )
            if (!hasLaterValidRound) {
              issues.push({
                kind: 'run_manifest',
                owner: 'impl-lead',
                file: relManifestPath,
                code: 'stage_gate_review_missing',
                message: `${relManifestPath}: milestone_a round "${dr.review_round_id}" (round ${dr.round}) found defects (p0=${dr.p0_count}, p1=${dr.p1_count}, p2=${dr.p2_count}) but lacks a subsequent valid disjoint dual-review round.`,
                hint: `After fixing defects in milestone_a round ${dr.round} and passing original-2-reviewer re-review, dispatch a subsequent blind dual-review round (round ${dr.round + 1}) with two new mutually disjoint reviewers.`,
              })
            }
          }
        }

        requireStagePassedRecord('stage_1_milestone_a')
        return
      }

      case 'stage_2_milestone_b': {
        await enforceStage('stage_1_milestone_a')
        requireStagePassedRecord('stage_2_milestone_b')
        return
      }

      case 'stage_3_pre_pass': {
        await enforceStage('stage_2_milestone_b')
        await requireSubstantiveReport('stage_3_pre_pass', `.memory/report/${runId}/02_team_pre_pass.md`, 300)
        const hasCandidateA = manifest.attempts.some(att => isPlainRecord(att) && att.candidate === 'A')
        if (!hasCandidateA) {
          issues.push({
            kind: 'run_manifest',
            owner: 'impl-lead',
            file: relManifestPath,
            code: 'stage_gate_failed',
            message: `${relManifestPath}: stage "stage_3_pre_pass" requires attempts[] to contain a candidate "A" attempt.`,
            hint: 'Record the Team A attempt in manifest.json -> attempts[] before passing stage_3_pre_pass.',
          })
        }

        const finalRounds = requireFinalRoundDualReview('stage_3_pre_pass', 'stage_3', true)
        const finalRoundIds = new Set(finalRounds.map(dr => dr.review_round_id))
        validateRoundConvergenceAndDisjointness({
          stageId: 'stage_3_pre_pass',
          phase: 'stage_3',
          maxRounds: MAX_STAGE_3_ROUNDS,
          priorPhases: [],
          priorPhaseLabel: '',
          alreadyValidatedFinalRoundIds: finalRoundIds,
          requireGaplessRounds: true,
        })

        requireStagePassedRecord('stage_3_pre_pass')
        return
      }

      case 'stage_4_compare': {
        await enforceStage('stage_3_pre_pass')
        const cmpStatus = manifest.status.comparison_status
        if (cmpStatus === 'NOT_RUN') {
          issues.push({
            kind: 'run_manifest',
            owner: 'impl-lead',
            file: relManifestPath,
            code: 'stage_gate_compare_not_run',
            message: `${relManifestPath}: stage "stage_4_compare" forbids status.comparison_status === "NOT_RUN".`,
            hint: 'Complete Stage 4 A/B comparison (or record DEGRADED_FAILED / DEGRADED_PROTOCOL_VIOLATION) before passing stage_4_compare.',
          })
        } else if (cmpStatus !== 'DEGRADED_FAILED' && cmpStatus !== 'DEGRADED_PROTOCOL_VIOLATION') {
          await requireSubstantiveReport('stage_4_compare', `.memory/report/${runId}/04_compare_team_vs_degraded.md`, 200)
          if (manifest.comparisons.length === 0) {
            issues.push({
              kind: 'run_manifest',
              owner: 'impl-lead',
              file: relManifestPath,
              code: 'stage_gate_failed',
              message: `${relManifestPath}: stage "stage_4_compare" requires non-empty comparisons[] when comparison_status is "${cmpStatus}".`,
              hint: 'Record the comparison verdict in manifest.json -> comparisons[].',
            })
          }
          requireFinalRoundDualReview('stage_4_compare', 'stage_4_compare', false)
        }
        requireStagePassedRecord('stage_4_compare')
        return
      }

      case 'stage_5_rework': {
        await enforceStage('stage_4_compare')
        const finalRounds = requireFinalRoundDualReview('stage_5_rework', 'stage_5_rework', true)
        const finalRoundIds = new Set(finalRounds.map(dr => dr.review_round_id))
        validateRoundConvergenceAndDisjointness({
          stageId: 'stage_5_rework',
          phase: 'stage_5_rework',
          maxRounds: MAX_REWORK_ROUNDS,
          priorPhases: ['stage_3'],
          priorPhaseLabel: 'stage_3',
          alreadyValidatedFinalRoundIds: finalRoundIds,
          requireGaplessRounds: true,
        })
        requireStagePassedRecord('stage_5_rework')
        return
      }

      case 'stage_6_finalize': {
        const outcome = manifest.final_outcome
        if (manifest.lifecycle_state !== 'finalized') {
          issues.push({
            kind: 'run_manifest',
            owner: 'impl-lead',
            file: relManifestPath,
            code: 'stage_gate_failed',
            message: `${relManifestPath}: stage "stage_6_finalize" requires lifecycle_state === "finalized" (got "${manifest.lifecycle_state}").`,
            hint: 'Set lifecycle_state="finalized" after completing all required stages.',
          })
          // Intentionally omit lifecycle_state so validateManifestTransition checks terminal outcome rules.
          const transition = validateManifestTransition({
            status: manifest.status,
            selected_candidate: manifest.selected_candidate,
            selected_attempt_id: manifest.selected_attempt_id,
            final_outcome: manifest.final_outcome,
            ...(manifest.evidence_waiver_signed !== undefined
              ? { evidence_waiver_signed: manifest.evidence_waiver_signed }
              : {}),
            comparisons: extractComparisonInputs(manifest.comparisons),
            attempts: extractAttemptInputs(manifest.attempts),
            ...(manifest.stage_gates !== undefined ? { stage_gates: manifest.stage_gates } : {}),
            ...(manifest.subagent_failure_guard !== undefined
              ? { subagent_failure_guard: manifest.subagent_failure_guard }
              : {}),
          })
          if (!transition.valid) {
            pushTransitionIssue(relManifestPath, transition.reason, issues)
          }
        }

        if (outcome === 'BLOCKED' || outcome === 'TEAM_MODE_REQUIRED') {
          for (const forbiddenReport of ['03_team_final_pass.md', '05_fusion_c_pass.md'] as const) {
            const inspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'report', runId], forbiddenReport)
            if (inspected.kind === 'ok' && inspected.stats.isFile()) {
              issues.push({
                kind: 'run_manifest',
                owner: 'impl-lead',
                file: relManifestPath,
                code: 'stage_gate_forbidden_artifact_for_outcome',
                message: `${relManifestPath}: terminal outcome "${outcome}" forbids pass report ".memory/report/${runId}/${forbiddenReport}".`,
                hint: ARTIFACT_SHARED_HINTS.stageGateForbiddenArtifactForOutcome,
              })
            }
          }
        }

        if (outcome === 'TEAM_MODE_REQUIRED') {
          // Aligns with state-machine.ts reports: [] — no 06_finalize.md or downstream stages required.
          return
        }

        if (PASS_FAMILY_OUTCOMES.has(outcome)) {
          await enforceStage('stage_4_compare')
          if (stageGateByStage.has('stage_5_rework')) {
            await enforceStage('stage_5_rework')
          }
          enforceStrictReworkForFinalize()
          if (FUSION_C_OUTCOMES.has(outcome)) {
            await requireSubstantiveReport(
              'stage_6_finalize',
              `.memory/report/${runId}/05_fusion_c_pass.md`,
              200,
              'stage_gate_missing_required_artifact',
              ARTIFACT_SHARED_HINTS.stageGateMissingRequiredArtifact,
            )
          } else {
            await requireSubstantiveReport(
              'stage_6_finalize',
              `.memory/report/${runId}/03_team_final_pass.md`,
              200,
              'stage_gate_missing_required_artifact',
              ARTIFACT_SHARED_HINTS.stageGateMissingRequiredArtifact,
            )
          }
          await requireSubstantiveReport('stage_6_finalize', `.memory/report/${runId}/06_finalize.md`, 200)
          requireStagePassedRecord('stage_6_finalize')
          return
        }

        if (outcome === 'LOCAL_PASS_ONLY') {
          await enforceStage('stage_3_pre_pass')
          if (manifest.status.comparison_status !== 'NOT_RUN' || stageGateByStage.has('stage_4_compare')) {
            await enforceStage('stage_4_compare')
          }
          if (stageGateByStage.has('stage_5_rework')) {
            await enforceStage('stage_5_rework')
          }
          enforceStrictReworkForFinalize()
          await requireSubstantiveReport('stage_6_finalize', `.memory/report/${runId}/06_finalize.md`, 200)
          return
        }

        // BLOCKED | HUMAN_DECISION_REQUIRED: recorded pre-finalize stage_gates must form a contiguous prefix from stage_0
        const recordedIndices: number[] = []
        for (const [i, st] of PRE_FINALIZE_STAGES.entries()) {
          if (stageGateByStage.has(st)) {
            recordedIndices.push(i)
          }
        }
        for (const [pos, idx] of recordedIndices.entries()) {
          const currentStage = PRE_FINALIZE_STAGES[idx]
          if (currentStage === undefined) continue
          if (idx !== pos) {
            const skippedStage = PRE_FINALIZE_STAGES[pos] ?? 'stage_0'
            issues.push({
              kind: 'run_manifest',
              owner: 'impl-lead',
              file: relManifestPath,
              code: 'stage_gate_non_contiguous_prefix',
              message: `${relManifestPath}: terminal outcome "${outcome}" has non-contiguous stage_gates prefix (missing "${skippedStage}" before "${currentStage}").`,
              hint: 'Ensure recorded stage_gates form a monotonic gapless prefix starting from stage_0.',
            })
            break
          }
          if (pos < recordedIndices.length - 1) {
            const prevGate = stageGateByStage.get(currentStage)
            if (prevGate?.passed !== true) {
              issues.push({
                kind: 'run_manifest',
                owner: 'impl-lead',
                file: relManifestPath,
                code: 'stage_gate_non_contiguous_prefix',
                message: `${relManifestPath}: terminal outcome "${outcome}" requires earlier prefix stage "${currentStage}" to have passed === true.`,
                hint: 'Ensure all earlier prefix stages before the stop point passed cleanly.',
              })
              break
            }
          }
        }
        await requireSubstantiveReport('stage_6_finalize', `.memory/report/${runId}/06_finalize.md`, 200)
      }
    }
  }

  await enforceStage(targetStage)
}

async function validateRunDirectory(
  resolvedRepoRoot: string,
  runId: string,
  issues: ArtifactValidationIssue[],
  requestedStage?: WorkflowStageId,
  options?: { readonly skipFinalized?: boolean },
): Promise<number> {
  const relManifestPath = `.memory/DEGRADED_REVIEW/${runId}/manifest.json`
  const inspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'DEGRADED_REVIEW', runId], 'manifest.json')

  if (inspected.kind === 'missing') {
    const misplaced = await hasMisplacedReportManifest(resolvedRepoRoot, runId)
    const misplacedPath = `.memory/report/${runId}/manifest.json`
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: relManifestPath,
      code: 'manifest_missing',
      message: misplaced
        ? `manifest.json is missing at ${relManifestPath} (found misplaced file at ${misplacedPath}).`
        : `manifest.json is missing at ${relManifestPath}.`,
      hint: misplaced
        ? `Move ${misplacedPath} to ${relManifestPath}, fix any Schema v2 violations (integer schema_version=2, nested status object), and re-run ve_check_artifacts.`
        : ARTIFACT_SHARED_HINTS.manifestMissingClean,
    })
    return 1
  }

  if (inspected.kind !== 'ok' || !inspected.stats.isFile()) {
    issues.push({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: inspected.relPath,
      code: 'path_safety_violation',
      message: `Unsafe or non-regular file at ${relManifestPath} (symlinks and directories are forbidden).`,
      hint: ARTIFACT_SHARED_HINTS.manifestPathSafety,
    })
    return 1
  }

  const rawText = await readFile(inspected.absPath, 'utf8')
  const parsed = parseJsonSafe(rawText, relManifestPath)
  if (!parsed.ok) {
    for (const err of parsed.errors) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'invalid_json',
        message: err,
        hint: ARTIFACT_SHARED_HINTS.manifestInvalidJson,
      })
    }
    return 1
  }

  if (
    options?.skipFinalized === true
    && isPlainRecord(parsed.value)
    && parsed.value.lifecycle_state === 'finalized'
  ) {
    return 0
  }

  const validated = validateRunManifest(parsed.value, relManifestPath)
  if (!validated.ok) {
    for (const err of validated.errors) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: relManifestPath,
        code: 'schema_invalid',
        message: err,
        hint: ARTIFACT_SHARED_HINTS.manifestSchemaInvalid,
      })
    }
    return 1
  }

  await validateSubagentFailureGuardArtifacts(
    resolvedRepoRoot,
    runId,
    relManifestPath,
    validated.value,
    issues,
  )

  const hasStageProtocol = validated.value.dual_reviews !== undefined
    || validated.value.stage_gates !== undefined
    || validated.value.subagent_failure_guard !== undefined

  if (validated.value.lifecycle_state === 'finalized' || hasStageProtocol) {
    const transition = validateManifestTransition({
      lifecycle_state: validated.value.lifecycle_state,
      status: validated.value.status,
      selected_candidate: validated.value.selected_candidate,
      selected_attempt_id: validated.value.selected_attempt_id,
      final_outcome: validated.value.final_outcome,
      ...(validated.value.evidence_waiver_signed !== undefined
        ? { evidence_waiver_signed: validated.value.evidence_waiver_signed }
        : {}),
      comparisons: extractComparisonInputs(validated.value.comparisons),
      attempts: extractAttemptInputs(validated.value.attempts),
      ...(validated.value.stage_gates !== undefined ? { stage_gates: validated.value.stage_gates } : {}),
      ...(validated.value.subagent_failure_guard !== undefined
        ? { subagent_failure_guard: validated.value.subagent_failure_guard }
        : {}),
    })
    if (!transition.valid) {
      pushTransitionIssue(relManifestPath, transition.reason, issues)
    }
  }

  if (requestedStage !== undefined || hasStageProtocol) {
    await validateManifestDualReviewsAndStageGates(
      resolvedRepoRoot,
      runId,
      relManifestPath,
      validated.value,
      requestedStage,
      issues,
    )
  }

  return 1
}

async function checkProposalQueue(
  resolvedRepoRoot: string,
  issues: ArtifactValidationIssue[],
): Promise<number> {
  const relPath = '.memory/ve/pending_global_backprop.jsonl'
  const inspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 've'], 'pending_global_backprop.jsonl')
  if (inspected.kind === 'missing') return 0
  if (inspected.kind !== 'ok' || !inspected.stats.isFile()) {
    issues.push({
      kind: 'proposal_queue',
      owner: 'foreman',
      file: inspected.relPath,
      code: 'path_safety_violation',
      message: `Unsafe or non-regular file at ${relPath} (symlinks and directories are forbidden).`,
      hint: ARTIFACT_SHARED_HINTS.proposalPathSafety,
    })
    return 1
  }

  const rawText = await readFile(inspected.absPath, 'utf8')
  const parsed = parseJsonlSafe(rawText, relPath, validateProposalRecord)

  for (const warning of parsed.warnings) {
    const colonAfterLine = warning.indexOf(':', relPath.length + 1)
    const lineNumber = Number.parseInt(warning.slice(relPath.length + 1, colonAfterLine), 10)
    const isJsonError = warning.includes('invalid JSON syntax.')
    issues.push({
      kind: 'proposal_queue',
      owner: 'foreman',
      file: relPath,
      code: isJsonError ? 'invalid_json' : 'schema_invalid',
      message: warning,
      line: lineNumber,
      hint: ARTIFACT_SHARED_HINTS.proposalInvalidJsonl,
    })
  }

  for (const entry of parsed.rawLines) {
    if (!entry.ok) continue
    const pathCheck = validateRelativePath(entry.value.target_file)
    if (!pathCheck.valid) {
      issues.push({
        kind: 'proposal_queue',
        owner: 'foreman',
        file: relPath,
        code: 'invalid_target_path',
        line: entry.lineNumber,
        message: `${relPath}:${entry.lineNumber}: invalid target_file "${entry.value.target_file}": ${pathCheck.reason}`,
        hint: 'Replace target_file with a safe relative filename under global VE weights (e.g. "03-lessons.md").',
      })
      continue
    }
    if (pathCheck.normalizedPath.toUpperCase() === CONSTITUTION_FILE.toUpperCase()) {
      issues.push({
        kind: 'proposal_queue',
        owner: 'foreman',
        file: relPath,
        code: 'constitution_forbidden',
        line: entry.lineNumber,
        message: `${relPath}:${entry.lineNumber}: target_file "${entry.value.target_file}" targets human-exclusive ${CONSTITUTION_FILE}.`,
        hint: `Remove or retarget this proposal; automated backpropagation must never modify ${CONSTITUTION_FILE}.`,
      })
    }
  }

  return 1
}

async function checkLessonStats(
  resolvedRepoRoot: string,
  issues: ArtifactValidationIssue[],
): Promise<number> {
  const relPath = '.memory/ve/03-lessons.stats.json'
  const inspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 've'], '03-lessons.stats.json')
  if (inspected.kind === 'missing') return 0
  if (inspected.kind !== 'ok' || !inspected.stats.isFile()) {
    issues.push({
      kind: 'lesson_stats',
      owner: 'impl-lead',
      file: inspected.relPath,
      code: 'path_safety_violation',
      message: `Unsafe or non-regular file at ${relPath} (symlinks and directories are forbidden).`,
      hint: ARTIFACT_SHARED_HINTS.lessonStatsPathSafety,
    })
    return 1
  }

  const rawText = await readFile(inspected.absPath, 'utf8')
  const parsed = parseJsonSafe(rawText, relPath)
  if (!parsed.ok) {
    for (const err of parsed.errors) {
      issues.push({
        kind: 'lesson_stats',
        owner: 'impl-lead',
        file: relPath,
        code: 'invalid_json',
        message: err,
        hint: ARTIFACT_SHARED_HINTS.lessonStatsInvalidJson,
      })
    }
    return 1
  }

  const validated = validateLessonStatsFile(parsed.value, relPath)
  if (!validated.ok) {
    for (const err of validated.errors) {
      issues.push({
        kind: 'lesson_stats',
        owner: 'impl-lead',
        file: relPath,
        code: 'schema_invalid',
        message: err,
        hint: ARTIFACT_SHARED_HINTS.lessonStatsSchemaInvalid,
      })
    }
  }

  return 1
}

async function checkRepoLessonsArtifacts(
  resolvedRepoRoot: string,
  issues: ArtifactValidationIssue[],
): Promise<number> {
  const veDir = await inspectMemoryPath(resolvedRepoRoot, ['.memory'], 've')
  if (veDir.kind !== 'ok' || !veDir.stats.isDirectory()) return 0

  let checked = 0
  const entries = (await readdir(veDir.absPath)).sort()
  for (const entry of entries) {
    if (!entry.endsWith('.bak')) continue
    checked += 1
    const relPath = `.memory/ve/${entry}`
    const inspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 've'], entry)
    if (inspected.kind === 'symlink') {
      issues.push({
        kind: 'repo_lessons',
        owner: 'foreman',
        file: relPath,
        code: 'path_safety_violation',
        message: `Stray symlink backup file in .memory/ve/ root is forbidden: ${relPath}.`,
        hint: ARTIFACT_SHARED_HINTS.strayBackupSymlink,
      })
      continue
    }
    issues.push({
      kind: 'repo_lessons',
      owner: 'foreman',
      file: relPath,
      code: 'stray_backup_file',
      message: `Stray .bak file detected in .memory/ve/ root: ${relPath}.`,
      hint: ARTIFACT_SHARED_HINTS.strayBackupFile,
    })
  }
  return checked
}

async function checkRoleLessons(
  resolvedRepoRoot: string,
  issues: ArtifactValidationIssue[],
): Promise<number> {
  const veDir = await inspectMemoryPath(resolvedRepoRoot, ['.memory'], 've')
  if (veDir.kind !== 'ok' || !veDir.stats.isDirectory()) return 0

  const rolesDir = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 've'], 'roles')
  if (rolesDir.kind === 'missing') return 0
  if (rolesDir.kind !== 'ok' || !rolesDir.stats.isDirectory()) {
    issues.push({
      kind: 'role_lessons',
      owner: 'foreman',
      file: rolesDir.relPath,
      code: 'path_safety_violation',
      message: 'Unsafe or non-directory path at .memory/ve/roles.',
      hint: 'Ensure .memory/ve/roles is a real directory inside the repository.',
    })
    return 1
  }

  let checked = 0
  const roleEntries = (await readdir(rolesDir.absPath)).sort()
  for (const entry of roleEntries) {
    const entryInspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 've', 'roles'], entry)
    if (entry === '.DS_Store' && entryInspected.kind === 'ok' && entryInspected.stats.isFile()) {
      continue
    }
    if (entryInspected.kind !== 'ok' || !entryInspected.stats.isDirectory()) {
      checked += 1
      issues.push({
        kind: 'role_lessons',
        owner: 'foreman',
        file: `.memory/ve/roles/${entry}`,
        code: 'path_safety_violation',
        message: `Unsafe or non-directory entry under .memory/ve/roles: .memory/ve/roles/${entry}.`,
        hint: ARTIFACT_SHARED_HINTS.roleLessonsUnsafeDirEntry,
      })
      continue
    }

    const owner = ROLE_LESSON_OWNER_MAP.get(entry)
    if (owner === undefined) {
      checked += 1
      issues.push({
        kind: 'role_lessons',
        owner: 'foreman',
        file: `.memory/ve/roles/${entry}`,
        code: 'schema_invalid',
        message: `Unknown role directory under .memory/ve/roles: "${entry}". ${formatAllowedValues(ROLE_LESSON_ROLES)}`,
        hint: ARTIFACT_SHARED_HINTS.roleLessonsUnknownRole,
      })
      continue
    }

    const fileEntries = (await readdir(entryInspected.absPath)).sort()
    for (const fileName of fileEntries) {
      const fileRelPath = `.memory/ve/roles/${entry}/${fileName}`
      const fileInspected = await inspectMemoryPath(
        resolvedRepoRoot,
        ['.memory', 've', 'roles', entry],
        fileName,
      )
      if (fileName === '.DS_Store' && fileInspected.kind === 'ok' && fileInspected.stats.isFile()) {
        continue
      }
      checked += 1
      if (fileInspected.kind !== 'ok' || !fileInspected.stats.isFile()) {
        issues.push({
          kind: 'role_lessons',
          owner,
          file: fileRelPath,
          code: 'path_safety_violation',
          message: `Unsafe or non-regular entry at ${fileRelPath} (symlinks and subdirectories are forbidden).`,
          hint: ARTIFACT_SHARED_HINTS.roleLessonsUnsafeFile,
        })
        continue
      }
      if (!ROLE_LESSON_ALLOWED_FILES.has(fileName)) {
        issues.push({
          kind: 'role_lessons',
          owner,
          file: fileRelPath,
          code: 'schema_invalid',
          message: `Unexpected file under role lessons directory: ${fileRelPath}. ${formatAllowedValues(ROLE_LESSON_ALLOWED_FILE_LIST)}`,
          hint: ARTIFACT_SHARED_HINTS.roleLessonsUnexpectedFile,
        })
        continue
      }
      if (fileName === 'lessons.md') {
        const readResult = await readBoundedMemoryFileUtf8(
          fileInspected.absPath,
          MAX_ROLE_LESSONS_INJECT_BYTES * 4,
        )
        if (!readResult.ok) {
          if (readResult.reason === 'exceeds_limit') {
            issues.push({
              kind: 'role_lessons',
              owner,
              file: fileRelPath,
              code: 'schema_invalid',
              message: `${fileRelPath}: ${readResult.detail} (active Layer 2 lessons.md must stay compact and <= 10 KiB).`,
              hint: ARTIFACT_SHARED_HINTS.roleLessonsOversized,
            })
          } else {
            issues.push({
              kind: 'role_lessons',
              owner,
              file: fileRelPath,
              code: 'path_safety_violation',
              message: `${fileRelPath}: failed Fail-Closed read while scanning Layer 2 lessons (${readResult.detail}).`,
              hint: ARTIFACT_SHARED_HINTS.roleLessonsUnsafeFile,
            })
          }
          continue
        }
        scanRoleLessonsContent(fileRelPath, owner, readResult.content, issues)
      }
    }
  }

  return checked
}

function scanRoleLessonsContent(
  fileRelPath: string,
  owner: ArtifactOwnerRole,
  content: string,
  issues: ArtifactValidationIssue[],
): void {
  const scan = scanRoleLessonsMarkdown(content)
  for (const item of scan.issues) {
    const hint = item.code === 'role_lessons_unreviewed'
      ? ARTIFACT_SHARED_HINTS.roleLessonsUnreviewed
      : ARTIFACT_SHARED_HINTS.roleLessonsInvalidStatus
    issues.push({
      kind: 'role_lessons',
      owner,
      file: fileRelPath,
      line: item.line,
      code: item.code,
      message: item.message,
      hint,
    })
  }
}

async function checkForemanDrafts(
  resolvedRepoRoot: string,
  issues: ArtifactValidationIssue[],
): Promise<number> {
  const draftsRoot = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'foreman'], 'drafts')
  if (draftsRoot.kind === 'missing') return 0
  if (draftsRoot.kind !== 'ok' || !draftsRoot.stats.isDirectory()) {
    issues.push({
      kind: 'draft_state',
      owner: 'foreman',
      file: draftsRoot.relPath,
      code: 'path_safety_violation',
      message: 'Unsafe or non-directory path at .memory/foreman/drafts.',
      hint: 'Ensure .memory/foreman/drafts is a real directory inside the repository.',
    })
    return 1
  }

  let checked = 0
  const draftEntries = (await readdir(draftsRoot.absPath)).sort()
  for (const draftId of draftEntries) {
    const draftDir = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'foreman', 'drafts'], draftId)
    if (draftDir.kind === 'symlink') {
      checked += 1
      issues.push({
        kind: 'draft_state',
        owner: 'foreman',
        file: draftDir.relPath,
        code: 'path_safety_violation',
        message: `Symlink draft directory is forbidden: ${draftDir.relPath}.`,
        hint: 'Remove the symlink and keep only real draft directories under .memory/foreman/drafts/.',
      })
      continue
    }
    if (draftDir.kind !== 'ok' || !draftDir.stats.isDirectory()) continue

    // 1. Validate state.json
    const stateRelPath = `.memory/foreman/drafts/${draftId}/state.json`
    const stateInspected = await inspectMemoryPath(
      resolvedRepoRoot,
      ['.memory', 'foreman', 'drafts', draftId],
      'state.json',
    )
    let currentVersionSha256: string | undefined
    if (stateInspected.kind === 'missing') {
      checked += 1
      issues.push({
        kind: 'draft_state',
        owner: 'foreman',
        file: stateRelPath,
        code: 'draft_state_missing',
        message: `Foreman draft directory is missing state.json at ${stateRelPath}.`,
        hint: ARTIFACT_SHARED_HINTS.draftStateMissing,
      })
    } else if (stateInspected.kind !== 'ok' || !stateInspected.stats.isFile()) {
      checked += 1
      issues.push({
        kind: 'draft_state',
        owner: 'foreman',
        file: stateInspected.relPath,
        code: 'path_safety_violation',
        message: `Unsafe or non-regular file at ${stateRelPath}.`,
        hint: ARTIFACT_SHARED_HINTS.draftStatePathSafety,
      })
    } else {
      const rawState = await readFile(stateInspected.absPath, 'utf8')
      const parsedState = parseJsonSafe(rawState, stateRelPath)
      if (!parsedState.ok) {
        checked += 1
        for (const err of parsedState.errors) {
          issues.push({
            kind: 'draft_state',
            owner: 'foreman',
            file: stateRelPath,
            code: 'invalid_json',
            message: err,
            hint: ARTIFACT_SHARED_HINTS.draftStateInvalidJson,
          })
        }
      } else {
        if (
          isPlainRecord(parsedState.value)
          && typeof parsedState.value.status === 'string'
          && TERMINAL_DRAFT_STATUSES.has(parsedState.value.status)
        ) {
          continue
        }
        checked += 1
        const validatedState = validateDraftState(parsedState.value, stateRelPath)
        if (!validatedState.ok) {
          for (const err of validatedState.errors) {
            issues.push({
              kind: 'draft_state',
              owner: 'foreman',
              file: stateRelPath,
              code: 'schema_invalid',
              message: err,
              hint: ARTIFACT_SHARED_HINTS.draftStateSchemaInvalid,
            })
          }
        } else {
          currentVersionSha256 = validatedState.value.current_version_sha256
        }
      }
    }

    // 2. Validate reviews/*.json
    const reviewsDir = await inspectMemoryPath(
      resolvedRepoRoot,
      ['.memory', 'foreman', 'drafts', draftId],
      'reviews',
    )
    if (reviewsDir.kind === 'missing') continue
    if (reviewsDir.kind !== 'ok' || !reviewsDir.stats.isDirectory()) {
      checked += 1
      issues.push({
        kind: 'external_review',
        owner: 'audit-lead',
        file: reviewsDir.relPath,
        code: 'path_safety_violation',
        message: `Unsafe or non-directory path at .memory/foreman/drafts/${draftId}/reviews.`,
        hint: ARTIFACT_SHARED_HINTS.externalReviewDirPathSafety,
      })
      continue
    }

    const reviewFiles = (await readdir(reviewsDir.absPath))
      .filter(name => name.endsWith('.json'))
      .sort()
    const validReviews: { readonly sourceLabel: string; readonly record: ExternalReviewRecord }[] = []
    for (const reviewFile of reviewFiles) {
      const reviewRelPath = `.memory/foreman/drafts/${draftId}/reviews/${reviewFile}`
      const reviewInspected = await inspectMemoryPath(
        resolvedRepoRoot,
        ['.memory', 'foreman', 'drafts', draftId, 'reviews'],
        reviewFile,
      )
      checked += 1
      if (reviewInspected.kind !== 'ok' || !reviewInspected.stats.isFile()) {
        issues.push({
          kind: 'external_review',
          owner: 'audit-lead',
          file: reviewRelPath,
          code: 'path_safety_violation',
          message: `Unsafe or non-regular review file at ${reviewRelPath}.`,
          hint: ARTIFACT_SHARED_HINTS.externalReviewPathSafety,
        })
        continue
      }
      const rawReview = await readFile(reviewInspected.absPath, 'utf8')
      const parsedReview = parseJsonSafe(rawReview, reviewRelPath)
      if (!parsedReview.ok) {
        for (const err of parsedReview.errors) {
          issues.push({
            kind: 'external_review',
            owner: 'audit-lead',
            file: reviewRelPath,
            code: 'invalid_json',
            message: err,
            hint: ARTIFACT_SHARED_HINTS.externalReviewInvalidJson,
          })
        }
        continue
      }
      const validatedReview = validateExternalReviewRecord(parsedReview.value, reviewRelPath)
      if (!validatedReview.ok) {
        for (const err of validatedReview.errors) {
          issues.push({
            kind: 'external_review',
            owner: 'audit-lead',
            file: reviewRelPath,
            code: 'schema_invalid',
            message: err,
            hint: ARTIFACT_SHARED_HINTS.externalReviewSchemaInvalid,
          })
        }
      } else {
        validReviews.push({ sourceLabel: reviewRelPath, record: validatedReview.record })
      }
    }

    const batchViolations = validateExternalReviewBatches(
      validReviews,
      currentVersionSha256 !== undefined ? { currentVersionSha256 } : undefined,
    )
    for (const violation of batchViolations) {
      issues.push({
        kind: 'external_review',
        owner: 'audit-lead',
        file: violation.sourceLabel,
        code: violation.code,
        message: violation.message,
        hint: ARTIFACT_SHARED_HINTS.externalReviewBatchInvalid,
      })
    }
  }

  return checked
}

/**
 * Strictly read-only, lock-free validator for repo-local VE artifacts under `<repoRoot>/.memory/`.
 *
 * Checks:
 * 1. `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` (missing/misplaced, JSON, Schema v2, and finalized state machine;
 *    unscoped full-repo scans skip `lifecycle_state === 'finalized'` runs after path-safety and JSON checks, while
 *    explicit `runId` calls enforce finalized runs strictly).
 * 2. `.memory/ve/pending_global_backprop.jsonl` (JSONL syntax, `ProposalRecord`, path safety, and `CONSTITUTION.md` guard).
 * 3. `.memory/ve/03-lessons.stats.json` (JSON syntax and `LessonStatsFile` v2).
 * 4. `.memory/ve/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md}` (non-following path safety and role/file whitelist).
 * 5. `.memory/foreman/drafts/<draft_id>/{state.json, reviews/*.json}` (active mutable drafts only during unscoped scans;
 *    terminal `FROZEN`/`CLOSED`/`SUPERSEDED` drafts are skipped after path-safety and JSON checks and remain strictly
 *    validated by `ve_check_draft` / `/ve check`).
 *
 * When `options.runId` is specified, only that run directory is validated (plus `pending_global_backprop.jsonl`
 * when `options.includeProposals === true`).
 *
 * @param repoRoot - Absolute or relative path to the target repository root.
 * @param options - Optional scoping flags (`runId`, `includeProposals`).
 * @returns Structured validation result with all discovered issues.
 */
export async function checkRepoArtifacts(
  repoRoot: string,
  options?: CheckRepoArtifactsOptions,
): Promise<RepoArtifactsCheckResult> {
  const resolvedRepoRoot = resolve(repoRoot)
  const issues: ArtifactValidationIssue[] = []
  let checkedCount = 0

  if (options?.stage !== undefined) {
    if (!isWorkflowStageId(options.stage)) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: '.memory/DEGRADED_REVIEW',
        code: 'stage_gate_invalid_request',
        message: `Invalid stage "${String(options.stage)}". ${formatAllowedValues(WORKFLOW_STAGE_IDS)}`,
        hint: 'Pass one of the allowed WorkflowStageId values together with a non-empty run_id.',
      })
      return {
        ok: false,
        repoRoot: resolvedRepoRoot,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
        checkedCount: 0,
        issues,
      }
    }

    if (options.runId === undefined) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: '.memory/DEGRADED_REVIEW',
        code: 'stage_gate_invalid_request',
        message: `Stage gate check for "${options.stage}" requires a non-empty run_id.`,
        hint: 'Provide run_id together with stage when invoking ve_check_artifacts.',
      })
      return {
        ok: false,
        repoRoot: resolvedRepoRoot,
        stage: options.stage,
        checkedCount: 0,
        issues,
      }
    }
  }

  const validatedStage = options?.stage

  if (options?.runId !== undefined) {
    if (!isValidSingleSegment(options.runId)) {
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: '.memory/DEGRADED_REVIEW',
        code: 'invalid_run_id',
        message: `Invalid run_id "${options.runId}": must be a non-empty single path segment without slashes, NUL bytes, or dot traversal.`,
        hint: 'Pass a valid single-segment run directory name under .memory/DEGRADED_REVIEW/.',
      })
      return {
        ok: false,
        repoRoot: resolvedRepoRoot,
        runId: options.runId,
        ...(validatedStage !== undefined ? { stage: validatedStage } : {}),
        checkedCount: 0,
        issues,
      }
    }

    const runDir = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'DEGRADED_REVIEW'], options.runId)
    if (runDir.kind === 'symlink') {
      checkedCount += 1
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: runDir.relPath,
        code: 'path_safety_violation',
        message: `Symlink run directory is forbidden: ${runDir.relPath}.`,
        hint: `Use a real directory at .memory/DEGRADED_REVIEW/${options.runId}/.`,
      })
    } else if (runDir.kind !== 'ok' || !runDir.stats.isDirectory()) {
      checkedCount += 1
      const misplaced = await hasMisplacedReportManifest(resolvedRepoRoot, options.runId)
      const misplacedPath = `.memory/report/${options.runId}/manifest.json`
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: `.memory/DEGRADED_REVIEW/${options.runId}`,
        code: 'run_dir_missing',
        message: misplaced
          ? `Run directory .memory/DEGRADED_REVIEW/${options.runId} does not exist (found misplaced manifest at ${misplacedPath}).`
          : `Run directory .memory/DEGRADED_REVIEW/${options.runId} does not exist.`,
        hint: misplaced
          ? `Create .memory/DEGRADED_REVIEW/${options.runId}/ and move ${misplacedPath} into it.`
          : `Verify run_id or initialize .memory/DEGRADED_REVIEW/${options.runId}/manifest.json.`,
      })
    } else {
      checkedCount += await validateRunDirectory(resolvedRepoRoot, options.runId, issues, validatedStage)
    }

    if (options.includeProposals === true) {
      checkedCount += await checkProposalQueue(resolvedRepoRoot, issues)
    }

    return {
      ok: issues.length === 0,
      repoRoot: resolvedRepoRoot,
      runId: options.runId,
      ...(validatedStage !== undefined ? { stage: validatedStage } : {}),
      checkedCount,
      issues,
    }
  }

  // Unscoped full repo-local VE artifact scan
  const degradedRoot = await inspectMemoryPath(resolvedRepoRoot, ['.memory'], 'DEGRADED_REVIEW')
  if (degradedRoot.kind !== 'missing') {
    if (degradedRoot.kind !== 'ok' || !degradedRoot.stats.isDirectory()) {
      checkedCount += 1
      issues.push({
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: degradedRoot.relPath,
        code: 'path_safety_violation',
        message: 'Unsafe or non-directory path at .memory/DEGRADED_REVIEW.',
        hint: 'Ensure .memory/DEGRADED_REVIEW is a real directory inside the repository.',
      })
    } else {
      const entries = (await readdir(degradedRoot.absPath)).sort()
      for (const entry of entries) {
        const entryInspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'DEGRADED_REVIEW'], entry)
        if (entryInspected.kind === 'symlink') {
          checkedCount += 1
          issues.push({
            kind: 'run_manifest',
            owner: 'impl-lead',
            file: entryInspected.relPath,
            code: 'path_safety_violation',
            message: `Symlink entry under .memory/DEGRADED_REVIEW is forbidden: ${entryInspected.relPath}.`,
            hint: 'Remove the symlink and keep only real run directories under .memory/DEGRADED_REVIEW/.',
          })
          continue
        }
        if (entryInspected.kind !== 'ok' || !entryInspected.stats.isDirectory()) continue
        checkedCount += await validateRunDirectory(resolvedRepoRoot, entry, issues, undefined, { skipFinalized: true })
      }
    }
  }

  checkedCount += await checkProposalQueue(resolvedRepoRoot, issues)
  checkedCount += await checkLessonStats(resolvedRepoRoot, issues)
  checkedCount += await checkRepoLessonsArtifacts(resolvedRepoRoot, issues)
  checkedCount += await checkRoleLessons(resolvedRepoRoot, issues)
  checkedCount += await checkForemanDrafts(resolvedRepoRoot, issues)

  return {
    ok: issues.length === 0,
    repoRoot: resolvedRepoRoot,
    checkedCount,
    issues,
  }
}

/**
 * Partition repo-local VE artifact issues into those actionable by `actorRole`
 * versus those belonging to other owner roles that must be deferred/handed off
 * without overreaching or blocking closure.
 *
 * Ownership rules:
 * - `'foreman'`: all non-`role_lessons` issues plus `role_lessons` with `owner === 'foreman'`
 *   (top-level `.memory/ve/roles/` structure, unknown role directories, and `foreman/`);
 *   all other `role_lessons` (`impl-lead/`, `audit-lead/`) are deferred.
 * - `'impl-lead'`: `role_lessons` with `owner === 'impl-lead'` plus non-`role_lessons`
 *   issues where `owner === 'impl-lead'` or `kind === 'proposal_queue'` (never `draft_state`
 *   or `external_review`); all other issues are deferred.
 * - `'audit-lead'`: strictly issues where `owner === 'audit-lead'`
 *   (`external_review` and `audit-lead/`); all other issues are deferred.
 *
 * @param issues - Full list of artifact validation issues from `checkRepoArtifacts`.
 * @param actorRole - Acting role evaluating its remediation responsibilities.
 * @returns Partition with `actionable` and `deferredToOtherOwners` arrays.
 */
export function partitionArtifactIssuesForRole(
  issues: readonly ArtifactValidationIssue[],
  actorRole: ArtifactOwnerRole,
): ArtifactIssuesPartition {
  const actionable: ArtifactValidationIssue[] = []
  const deferredToOtherOwners: ArtifactValidationIssue[] = []

  for (const issue of issues) {
    let isActionable = false
    if (actorRole === 'foreman') {
      isActionable = issue.kind !== 'role_lessons' || issue.owner === 'foreman'
    } else if (actorRole === 'impl-lead') {
      isActionable = issue.kind === 'role_lessons'
        ? issue.owner === 'impl-lead'
        : (issue.owner === 'impl-lead' || issue.kind === 'proposal_queue')
    } else {
      isActionable = issue.owner === 'audit-lead'
    }

    if (isActionable) {
      actionable.push(issue)
    } else {
      deferredToOtherOwners.push(issue)
    }
  }

  return { actionable, deferredToOtherOwners }
}
