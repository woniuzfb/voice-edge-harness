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
import { CONSTITUTION_FILE } from './seeds.ts'
import { validateManifestTransition } from './state-machine.ts'
import type {
  ArtifactIssuesPartition,
  ArtifactOwnerRole,
  ArtifactValidationIssue,
  CheckRepoArtifactsOptions,
  ComparisonVerdict,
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
  COMPARISON_VERDICTS,
  formatAllowedValues,
  ROLE_LESSON_ALLOWED_FILE_LIST,
  ROLE_LESSON_ROLES,
} from './validation-hints.ts'

export { formatRepoArtifactsReport }

const VALID_COMPARISON_VERDICTS: ReadonlySet<unknown> = new Set(COMPARISON_VERDICTS)

const ROLE_LESSON_OWNER_MAP: ReadonlyMap<string, ArtifactOwnerRole> = new Map<string, ArtifactOwnerRole>([
  ['foreman', 'foreman'],
  ['impl-lead', 'team_lead'],
  ['audit-lead', 'audit_team_lead'],
])

const ROLE_LESSON_ALLOWED_FILES: ReadonlySet<string> = new Set(ROLE_LESSON_ALLOWED_FILE_LIST)

type MemoryPathInspection =
  | { readonly kind: 'missing' }
  | { readonly kind: 'symlink'; readonly relPath: string }
  | { readonly kind: 'not_dir'; readonly relPath: string }
  | { readonly kind: 'ok'; readonly absPath: string; readonly relPath: string; readonly stats: Stats }

function isValidSingleSegment(value: string): boolean {
  return value.length > 0
    && value === value.trim()
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('\0')
}

async function safeLstat(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return null
    }
    throw error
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
    const stats = await safeLstat(current)
    if (stats === null) return { kind: 'missing' }
    if (stats.isSymbolicLink()) return { kind: 'symlink', relPath }
    if (!stats.isDirectory()) return { kind: 'not_dir', relPath }
  }

  const leafPath = join(current, leafSegment)
  const leafRelPath = [...parentSegments, leafSegment].join('/')
  const leafStats = await safeLstat(leafPath)
  if (leafStats === null) return { kind: 'missing' }
  if (leafStats.isSymbolicLink()) return { kind: 'symlink', relPath: leafRelPath }
  return { kind: 'ok', absPath: leafPath, relPath: leafRelPath, stats: leafStats }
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

async function hasMisplacedReportManifest(resolvedRepoRoot: string, runId: string): Promise<boolean> {
  const misplaced = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'report', runId], 'manifest.json')
  return misplaced.kind === 'ok' && misplaced.stats.isFile()
}

const DOC_EXEMPTION_PHASES: ReadonlySet<DualReviewPhase> = new Set([
  'milestone_a',
  'stage_4_compare',
])
const CODE_EXEMPTION_PHASES: ReadonlySet<DualReviewPhase> = new Set([
  'stage_3_initial',
  'stage_3_fresh_pair',
  'stage_5_rework',
  'post_finalize_rework',
])
const STAGE_ALLOWED_DUAL_REVIEW_PHASES: Readonly<Record<WorkflowStageId, ReadonlySet<DualReviewPhase>>> = {
  stage_0: new Set(),
  stage_1_milestone_a: new Set(['milestone_a']),
  stage_2_milestone_b: new Set(),
  stage_3_pre_pass: new Set(['stage_3_initial', 'stage_3_fresh_pair']),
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
const PRE_FINALIZE_STAGES: readonly WorkflowStageId[] = [
  'stage_0',
  'stage_1_milestone_a',
  'stage_2_milestone_b',
  'stage_3_pre_pass',
  'stage_4_compare',
  'stage_5_rework',
] as const
const MAX_EXEMPTION_DOC_BYTES = 1_048_576
const MAX_EXEMPTION_DOC_LINES = 120
const MAX_MILESTONE_A_ROUNDS = 3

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
    const stats = await safeLstat(current)
    if (stats === null) return { ok: false, reason: `Exemption doc parent does not exist: ${relPrefix}` }
    if (stats.isSymbolicLink()) return { ok: false, reason: `Exemption doc parent must not be a symlink: ${relPrefix}` }
    if (!stats.isDirectory()) return { ok: false, reason: `Exemption doc parent is not a directory: ${relPrefix}` }
  }

  const leafPath = join(current, leafSegment)
  const leafLstat = await safeLstat(leafPath)
  if (leafLstat === null) return { ok: false, reason: `Exemption doc does not exist: ${lexical.normalized}` }
  if (leafLstat.isSymbolicLink()) return { ok: false, reason: `Exemption doc must not be a symlink: ${lexical.normalized}` }
  if (!leafLstat.isFile()) return { ok: false, reason: `Exemption doc must be a regular file: ${lexical.normalized}` }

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
  let maxRound = 0
  for (const dr of dualReviews) {
    if (dr.phase === phase && dr.round > maxRound) {
      maxRound = dr.round
    }
  }
  if (maxRound === 0) return []
  return dualReviews.filter(dr => dr.phase === phase && dr.round === maxRound)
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
        owner: 'team_lead',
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
        owner: 'team_lead',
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
        owner: 'team_lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: focus_a ("${dr.focus_a}") and focus_b ("${dr.focus_b}") must be distinct.`,
        hint: 'Assign two distinct review focuses for every dual-review round.',
      })
    }

    if (dr.phase === 'stage_3_fresh_pair' && !dr.is_fresh_pair) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: phase "stage_3_fresh_pair" requires is_fresh_pair === true.`,
        hint: 'Set is_fresh_pair=true and dispatch a zero-prior-findings Fresh-Pair for stage_3_fresh_pair.',
      })
    }

    if (dr.phase === 'stage_3_initial' && dr.is_fresh_pair) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: phase "stage_3_initial" requires is_fresh_pair === false.`,
        hint: 'Set is_fresh_pair=false for stage_3_initial.',
      })
    }

    if (dr.phase === 'milestone_a' && dr.round > MAX_MILESTONE_A_ROUNDS) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
        file: relManifestPath,
        code: 'dual_review_invalid',
        message: `${label}: phase "milestone_a" round ${dr.round} exceeds maximum allowed rounds (${MAX_MILESTONE_A_ROUNDS}).`,
        hint: `Milestone A dual review is strictly capped at <= ${MAX_MILESTONE_A_ROUNDS} rounds (never run round 4); remove invalid round > ${MAX_MILESTONE_A_ROUNDS} records and close within rounds 1..${MAX_MILESTONE_A_ROUNDS}.`,
      })
    }

    if (dr.mode === 'swapped_focus' && !dr.swapped_focus_completed) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
        file: relManifestPath,
        code: 'dual_review_swap_missing',
        message: `${label}: mode "swapped_focus" requires swapped_focus_completed === true.`,
        hint: 'Complete the mandatory swapped-focus blind review before recording this round as passed.',
      })
    }

    if (dr.p0_count + dr.p1_count + dr.p2_count > 0 && !dr.cross_exam_completed) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
        file: relManifestPath,
        code: 'dual_review_cross_exam_missing',
        message: `${label}: defects found (p0=${dr.p0_count}, p1=${dr.p1_count}, p2=${dr.p2_count}) require cross_exam_completed === true.`,
        hint: 'Run concurrent cross-examination whenever any defect is reported.',
      })
    }

    const reportCheck = await verifyScopedMemoryFile(resolvedRepoRoot, runId, dr.report_ref)
    if (!reportCheck.ok) {
      drValid = false
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
        file: relManifestPath,
        code: 'dual_review_report_invalid',
        message: `${label}: invalid report_ref "${dr.report_ref}": ${reportCheck.reason}`,
        hint: ARTIFACT_SHARED_HINTS.dualReviewReportInvalid,
      })
    }

    if (dr.mode === 'small_scope_single_round') {
      const ex = dr.small_scope_exemption
      const failExemption = (reason: string): void => {
        drValid = false
        issues.push({
          kind: 'run_manifest',
          owner: 'team_lead',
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
          if (dr.phase === 'stage_3_initial' || dr.phase === 'stage_3_fresh_pair') {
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
        owner: 'team_lead',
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
          owner: 'team_lead',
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
          owner: 'team_lead',
          file: relManifestPath,
          code: 'stage_gate_dual_review_ref_invalid',
          message: `${label}: dual_review_ids references unknown review_round_id "${drId}".`,
          hint: 'Reference only existing review_round_id values from dual_reviews[].',
        })
      } else if (!allowedPhases.has(dr.phase)) {
        issues.push({
          kind: 'run_manifest',
          owner: 'team_lead',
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
    ?? (manifest.lifecycle_state === 'finalized' ? 'stage_6_finalize' : undefined)
  if (targetStage === undefined) return

  const checkedStages = new Set<WorkflowStageId>()

  const requireStagePassedRecord = (stageId: WorkflowStageId): void => {
    const sg = stageGateByStage.get(stageId)
    if (sg === undefined || !sg.passed) {
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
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
        owner: 'team_lead',
        file: relManifestPath,
        code: 'stage_gate_artifact_missing',
        message: `${relManifestPath}: stage "${stageId}" missing/invalid required artifact "${relPath}": ${check.reason}`,
        hint: ARTIFACT_SHARED_HINTS.stageGateArtifactMissing,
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
        owner: 'team_lead',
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
          owner: 'team_lead',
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
          owner: 'team_lead',
          file: relManifestPath,
          code: 'stage_gate_defects_open',
          message: `${relManifestPath}: stage "${stageId}" final round "${dr.review_round_id}" (round ${dr.round}) for phase "${phase}" has non-zero defects (p0=${dr.p0_count}, p1=${dr.p1_count}, p2=${dr.p2_count}).`,
          hint: `Resolve all P0/P1/P2 findings and record a clean 0/0/0 final dual-review round for "${phase}".`,
        })
      }
      if (stageGate !== undefined && !stageGate.dual_review_ids.includes(dr.review_round_id)) {
        issues.push({
          kind: 'run_manifest',
          owner: 'team_lead',
          file: relManifestPath,
          code: 'stage_gate_dual_review_unbound',
          message: `${relManifestPath}: stage_gates["${stageId}"].dual_review_ids must include final dual review "${dr.review_round_id}".`,
          hint: `Add "${dr.review_round_id}" to stage_gates["${stageId}"].dual_review_ids.`,
        })
      }
    }
    return finalRounds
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
        await requireScopedFile('stage_1_milestone_a', `.memory/report/${runId}/01_milestone_a_design.md`)
        const milestoneARounds = dualReviews.filter(dr => dr.phase === 'milestone_a')
        const finalRounds = requireFinalRoundDualReview(
          'stage_1_milestone_a',
          'milestone_a',
          true,
          dr => dr.round === MAX_MILESTONE_A_ROUNDS && dr.is_fresh_pair && dr.cross_exam_completed,
        )
        const finalRoundIds = new Set(finalRounds.map(dr => dr.review_round_id))

        for (const dr of milestoneARounds) {
          if (!finalRoundIds.has(dr.review_round_id) && !validDualReviewIds.has(dr.review_round_id)) {
            issues.push({
              kind: 'run_manifest',
              owner: 'team_lead',
              file: relManifestPath,
              code: 'stage_gate_dual_review_invalid',
              message: `${relManifestPath}: milestone_a round "${dr.review_round_id}" (round ${dr.round}) failed dual-review validation.`,
              hint: `Ensure earlier milestone_a round "${dr.review_round_id}" satisfies swapped-focus, cross-examination, and <= ${MAX_MILESTONE_A_ROUNDS} round constraints.`,
            })
          }

          if (dr.round >= 2) {
            if (!dr.is_fresh_pair) {
              issues.push({
                kind: 'run_manifest',
                owner: 'team_lead',
                file: relManifestPath,
                code: 'stage_gate_fresh_pair_missing',
                message: `${relManifestPath}: milestone_a round "${dr.review_round_id}" (round ${dr.round}) requires is_fresh_pair === true.`,
                hint: 'Every milestone_a round >= 2 must be executed by a Fresh-Pair (is_fresh_pair: true).',
              })
            }
            const hasValidPrevRound = milestoneARounds.some(
              prev => prev.round === dr.round - 1 && validDualReviewIds.has(prev.review_round_id),
            )
            if (!hasValidPrevRound) {
              issues.push({
                kind: 'run_manifest',
                owner: 'team_lead',
                file: relManifestPath,
                code: 'stage_gate_dual_review_missing',
                message: `${relManifestPath}: milestone_a round "${dr.review_round_id}" (round ${dr.round}) is missing a valid predecessor round ${dr.round - 1}.`,
                hint: `Record a valid milestone_a round ${dr.round - 1} before round ${dr.round} (gapless round progression 1 -> 2 -> 3 is mandatory).`,
              })
            }
          }

          if (dr.is_fresh_pair) {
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
                owner: 'team_lead',
                file: relManifestPath,
                code: 'dual_review_fresh_pair_overlap',
                message: `${relManifestPath}: milestone_a Fresh-Pair "${dr.review_round_id}" (round ${dr.round}) reuses a reviewer from an earlier milestone_a round.`,
                hint: 'Dispatch two completely fresh reviewers for every milestone_a Fresh-Pair round, disjoint from all prior milestone_a rounds.',
              })
            }
          }

          if (dr.round < MAX_MILESTONE_A_ROUNDS && dr.p0_count + dr.p1_count + dr.p2_count > 0) {
            const hasLaterValidFreshPair = milestoneARounds.some(
              later =>
                later.round > dr.round
                && later.is_fresh_pair
                && validDualReviewIds.has(later.review_round_id),
            )
            if (!hasLaterValidFreshPair) {
              issues.push({
                kind: 'run_manifest',
                owner: 'team_lead',
                file: relManifestPath,
                code: 'stage_gate_fresh_pair_missing',
                message: `${relManifestPath}: milestone_a round "${dr.review_round_id}" (round ${dr.round}) found defects (p0=${dr.p0_count}, p1=${dr.p1_count}, p2=${dr.p2_count}) but lacks a subsequent valid Fresh-Pair round.`,
                hint: `After fixing defects in milestone_a round ${dr.round} and passing original-2-reviewer re-review, dispatch a subsequent Fresh-Pair round (round ${dr.round + 1}, is_fresh_pair: true).`,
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
        await requireScopedFile('stage_3_pre_pass', `.memory/report/${runId}/02_team_pre_pass.md`)
        const hasCandidateA = manifest.attempts.some(att => isPlainRecord(att) && att.candidate === 'A')
        if (!hasCandidateA) {
          issues.push({
            kind: 'run_manifest',
            owner: 'team_lead',
            file: relManifestPath,
            code: 'stage_gate_failed',
            message: `${relManifestPath}: stage "stage_3_pre_pass" requires attempts[] to contain a candidate "A" attempt.`,
            hint: 'Record the Team A attempt in manifest.json -> attempts[] before passing stage_3_pre_pass.',
          })
        }

        const freshRounds = requireFinalRoundDualReview('stage_3_pre_pass', 'stage_3_fresh_pair', true)
        const initialRounds = dualReviews.filter(dr => dr.phase === 'stage_3_initial')
        if (initialRounds.length > 0) {
          const initialReviewers = new Set<string>()
          for (const initDr of initialRounds) {
            if (!validDualReviewIds.has(initDr.review_round_id)) {
              issues.push({
                kind: 'run_manifest',
                owner: 'team_lead',
                file: relManifestPath,
                code: 'stage_gate_dual_review_invalid',
                message: `${relManifestPath}: stage_3_initial round "${initDr.review_round_id}" failed dual-review validation.`,
                hint: 'Ensure stage_3_initial also satisfies swapped-focus or valid small-scope exemption.',
              })
            }
            initialReviewers.add(initDr.reviewer_a.trim().toLowerCase())
            initialReviewers.add(initDr.reviewer_b.trim().toLowerCase())
          }
          for (const freshDr of freshRounds) {
            const freshA = freshDr.reviewer_a.trim().toLowerCase()
            const freshB = freshDr.reviewer_b.trim().toLowerCase()
            if (initialReviewers.has(freshA) || initialReviewers.has(freshB)) {
              issues.push({
                kind: 'run_manifest',
                owner: 'team_lead',
                file: relManifestPath,
                code: 'dual_review_fresh_pair_overlap',
                message: `${relManifestPath}: stage_3_fresh_pair "${freshDr.review_round_id}" reuses a reviewer from stage_3_initial.`,
                hint: 'Dispatch two completely fresh reviewers for stage_3_fresh_pair disjoint from stage_3_initial.',
              })
            }
          }
        }

        requireStagePassedRecord('stage_3_pre_pass')
        return
      }

      case 'stage_4_compare': {
        await enforceStage('stage_3_pre_pass')
        const cmpStatus = manifest.status.comparison_status
        if (cmpStatus === 'NOT_RUN') {
          issues.push({
            kind: 'run_manifest',
            owner: 'team_lead',
            file: relManifestPath,
            code: 'stage_gate_compare_not_run',
            message: `${relManifestPath}: stage "stage_4_compare" forbids status.comparison_status === "NOT_RUN".`,
            hint: 'Complete Stage 4 A/B comparison (or record DEGRADED_FAILED / DEGRADED_PROTOCOL_VIOLATION) before passing stage_4_compare.',
          })
        } else if (cmpStatus !== 'DEGRADED_FAILED' && cmpStatus !== 'DEGRADED_PROTOCOL_VIOLATION') {
          await requireScopedFile('stage_4_compare', `.memory/report/${runId}/04_compare_team_vs_degraded.md`)
          if (manifest.comparisons.length === 0) {
            issues.push({
              kind: 'run_manifest',
              owner: 'team_lead',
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
        requireFinalRoundDualReview('stage_5_rework', 'stage_5_rework', false)
        requireStagePassedRecord('stage_5_rework')
        return
      }

      case 'stage_6_finalize': {
        const outcome = manifest.final_outcome
        if (manifest.lifecycle_state !== 'finalized') {
          issues.push({
            kind: 'run_manifest',
            owner: 'team_lead',
            file: relManifestPath,
            code: 'stage_gate_failed',
            message: `${relManifestPath}: stage "stage_6_finalize" requires lifecycle_state === "finalized" (got "${manifest.lifecycle_state}").`,
            hint: 'Set lifecycle_state="finalized" after completing all required stages.',
          })
          const transition = validateManifestTransition({
            status: manifest.status,
            selected_candidate: manifest.selected_candidate,
            final_outcome: manifest.final_outcome,
            ...(manifest.evidence_waiver_signed !== undefined
              ? { evidence_waiver_signed: manifest.evidence_waiver_signed }
              : {}),
            comparisons: extractComparisonInputs(manifest.comparisons),
          })
          if (!transition.valid) {
            issues.push({
              kind: 'run_manifest',
              owner: 'team_lead',
              file: relManifestPath,
              code: 'state_machine_invalid',
              message: `${relManifestPath}: ${transition.reason}`,
              hint: ARTIFACT_SHARED_HINTS.manifestStateMachineInvalid,
            })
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
          await requireScopedFile('stage_6_finalize', `.memory/report/${runId}/06_finalize.md`)
          requireStagePassedRecord('stage_6_finalize')
          return
        }

        if (outcome === 'LOCAL_PASS_ONLY') {
          await enforceStage('stage_3_pre_pass')
          if (manifest.status.comparison_status !== 'NOT_RUN') {
            await enforceStage('stage_4_compare')
          }
          await requireScopedFile('stage_6_finalize', `.memory/report/${runId}/06_finalize.md`)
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
              owner: 'team_lead',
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
                owner: 'team_lead',
                file: relManifestPath,
                code: 'stage_gate_non_contiguous_prefix',
                message: `${relManifestPath}: terminal outcome "${outcome}" requires earlier prefix stage "${currentStage}" to have passed === true.`,
                hint: 'Ensure all earlier prefix stages before the stop point passed cleanly.',
              })
              break
            }
          }
        }
        await requireScopedFile('stage_6_finalize', `.memory/report/${runId}/06_finalize.md`)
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
): Promise<number> {
  const relManifestPath = `.memory/DEGRADED_REVIEW/${runId}/manifest.json`
  const inspected = await inspectMemoryPath(resolvedRepoRoot, ['.memory', 'DEGRADED_REVIEW', runId], 'manifest.json')

  if (inspected.kind === 'missing') {
    const misplaced = await hasMisplacedReportManifest(resolvedRepoRoot, runId)
    const misplacedPath = `.memory/report/${runId}/manifest.json`
    issues.push({
      kind: 'run_manifest',
      owner: 'team_lead',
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
      owner: 'team_lead',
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
        owner: 'team_lead',
        file: relManifestPath,
        code: 'invalid_json',
        message: err,
        hint: ARTIFACT_SHARED_HINTS.manifestInvalidJson,
      })
    }
    return 1
  }

  const validated = validateRunManifest(parsed.value, relManifestPath)
  if (!validated.ok) {
    for (const err of validated.errors) {
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
        file: relManifestPath,
        code: 'schema_invalid',
        message: err,
        hint: ARTIFACT_SHARED_HINTS.manifestSchemaInvalid,
      })
    }
    return 1
  }

  if (validated.value.lifecycle_state === 'finalized') {
    const transition = validateManifestTransition({
      status: validated.value.status,
      selected_candidate: validated.value.selected_candidate,
      final_outcome: validated.value.final_outcome,
      ...(validated.value.evidence_waiver_signed !== undefined
        ? { evidence_waiver_signed: validated.value.evidence_waiver_signed }
        : {}),
      comparisons: extractComparisonInputs(validated.value.comparisons),
    })
    if (!transition.valid) {
      issues.push({
        kind: 'run_manifest',
        owner: 'team_lead',
        file: relManifestPath,
        code: 'state_machine_invalid',
        message: `${relManifestPath}: ${transition.reason}`,
        hint: ARTIFACT_SHARED_HINTS.manifestStateMachineInvalid,
      })
    }
  }

  const hasStageProtocol = validated.value.dual_reviews !== undefined
    || validated.value.stage_gates !== undefined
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
      owner: 'team_lead',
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
        owner: 'team_lead',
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
        owner: 'team_lead',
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
      }
    }
  }

  return checked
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
    checked += 1
    if (stateInspected.kind === 'missing') {
      issues.push({
        kind: 'draft_state',
        owner: 'foreman',
        file: stateRelPath,
        code: 'draft_state_missing',
        message: `Foreman draft directory is missing state.json at ${stateRelPath}.`,
        hint: ARTIFACT_SHARED_HINTS.draftStateMissing,
      })
    } else if (stateInspected.kind !== 'ok' || !stateInspected.stats.isFile()) {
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
        owner: 'audit_team_lead',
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
          owner: 'audit_team_lead',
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
            owner: 'audit_team_lead',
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
            owner: 'audit_team_lead',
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
        owner: 'audit_team_lead',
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
 * 1. `.memory/DEGRADED_REVIEW/<run_id>/manifest.json` (missing/misplaced, JSON, Schema v2, and finalized state machine).
 * 2. `.memory/ve/pending_global_backprop.jsonl` (JSONL syntax, `ProposalRecord`, path safety, and `CONSTITUTION.md` guard).
 * 3. `.memory/ve/03-lessons.stats.json` (JSON syntax and `LessonStatsFile` v2).
 * 4. `.memory/ve/roles/{foreman,impl-lead,audit-lead}/{lessons.md,ARCHIVE.md}` (non-following path safety and role/file whitelist).
 * 5. `.memory/foreman/drafts/<draft_id>/{state.json, reviews/*.json}` (JSON syntax, `DraftState`, and `ExternalReviewRecord`).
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
        owner: 'team_lead',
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
        owner: 'team_lead',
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
        owner: 'team_lead',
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
        owner: 'team_lead',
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
        owner: 'team_lead',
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
        owner: 'team_lead',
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
            owner: 'team_lead',
            file: entryInspected.relPath,
            code: 'path_safety_violation',
            message: `Symlink entry under .memory/DEGRADED_REVIEW is forbidden: ${entryInspected.relPath}.`,
            hint: 'Remove the symlink and keep only real run directories under .memory/DEGRADED_REVIEW/.',
          })
          continue
        }
        if (entryInspected.kind !== 'ok' || !entryInspected.stats.isDirectory()) continue
        checkedCount += await validateRunDirectory(resolvedRepoRoot, entry, issues)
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
 * - `'team_lead'`: `role_lessons` with `owner === 'team_lead'` plus non-`role_lessons`
 *   issues where `owner === 'team_lead'` or `kind === 'proposal_queue'` (never `draft_state`
 *   or `external_review`); all other issues are deferred.
 * - `'audit_team_lead'`: strictly issues where `owner === 'audit_team_lead'`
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
    } else if (actorRole === 'team_lead') {
      isActionable = issue.kind === 'role_lessons'
        ? issue.owner === 'team_lead'
        : (issue.owner === 'team_lead' || issue.kind === 'proposal_queue')
    } else {
      isActionable = issue.owner === 'audit_team_lead'
    }

    if (isActionable) {
      actionable.push(issue)
    } else {
      deferredToOtherOwners.push(issue)
    }
  }

  return { actionable, deferredToOtherOwners }
}
