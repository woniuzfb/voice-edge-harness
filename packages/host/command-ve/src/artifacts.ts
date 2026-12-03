/**
 * Strictly read-only, lock-free validator for repo-local VE artifacts under
 * `<repo>/.memory/`. Never writes to disk, never acquires locks, never crosses
 * repositories, and never accesses global `$VEH_HOME/ve/`.
 *
 * @module @deepseek-ai/dsh-command-ve/artifacts
 */

import type { Stats } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { validateRelativePath } from './path-safety.ts'
import {
  isPlainRecord,
  parseJsonlSafe,
  parseJsonSafe,
  validateDraftState,
  validateExternalReviewRecord,
  validateLessonStatsFile,
  validateProposalRecord,
  validateRunManifest,
} from './schemas.ts'
import { CONSTITUTION_FILE } from './seeds.ts'
import { validateManifestTransition } from './state-machine.ts'
import type {
  ArtifactValidationIssue,
  CheckRepoArtifactsOptions,
  ComparisonVerdict,
  ManifestTransitionInput,
  RepoArtifactsCheckResult,
} from './types.ts'

const VALID_COMPARISON_VERDICTS: ReadonlySet<unknown> = new Set([
  'ADOPT_A',
  'ADOPT_B',
  'FUSE_BASE_A',
  'FUSE_BASE_B',
  'REWORK_REQUIRED',
  'SKIPPED',
])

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

async function validateRunDirectory(
  resolvedRepoRoot: string,
  runId: string,
  issues: ArtifactValidationIssue[],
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
        : `Write a valid Schema v2 manifest.json at ${relManifestPath} and re-run ve_check_artifacts.`,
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
      hint: `Replace ${relManifestPath} with a regular UTF-8 JSON file conforming to manifest.schema.json.`,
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
        hint: `Repair JSON syntax in ${relManifestPath} and re-run ve_check_artifacts.`,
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
        hint: `Update ${relManifestPath} to satisfy manifest.schema.json (integer schema_version=2, nested status object, no unknown keys) and re-run ve_check_artifacts.`,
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
        hint: `Align status dimensions, comparisons, and final_outcome in ${relManifestPath} with the VE state machine and re-run ve_check_artifacts.`,
      })
    }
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
      owner: 'team_lead',
      file: inspected.relPath,
      code: 'path_safety_violation',
      message: `Unsafe or non-regular file at ${relPath} (symlinks and directories are forbidden).`,
      hint: `Ensure ${relPath} is a regular UTF-8 JSONL file inside the repository.`,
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
      owner: 'team_lead',
      file: relPath,
      code: isJsonError ? 'invalid_json' : 'schema_invalid',
      message: warning,
      line: lineNumber,
      hint: `Fix the malformed JSONL record in ${relPath} so every line matches ProposalRecord (prop_id, run_id, target_file, summary, patch, status).`,
    })
  }

  for (const entry of parsed.rawLines) {
    if (!entry.ok) continue
    const pathCheck = validateRelativePath(entry.value.target_file)
    if (!pathCheck.valid) {
      issues.push({
        kind: 'proposal_queue',
        owner: 'team_lead',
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
        owner: 'team_lead',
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
      hint: `Ensure ${relPath} is a regular UTF-8 JSON file inside the repository.`,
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
        hint: `Repair JSON syntax in ${relPath} and re-run ve_check_artifacts.`,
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
        hint: `Update ${relPath} to match LessonStatsFile v2 (schema_version=2, aggregated_run_ids, lessons) and re-run ve_check_artifacts.`,
      })
    }
  }

  return 1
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
    checked += 1
    if (stateInspected.kind === 'missing') {
      issues.push({
        kind: 'draft_state',
        owner: 'foreman',
        file: stateRelPath,
        code: 'draft_state_missing',
        message: `Foreman draft directory is missing state.json at ${stateRelPath}.`,
        hint: `Restore or repair ${stateRelPath} to match draft-state.schema.json.`,
      })
    } else if (stateInspected.kind !== 'ok' || !stateInspected.stats.isFile()) {
      issues.push({
        kind: 'draft_state',
        owner: 'foreman',
        file: stateInspected.relPath,
        code: 'path_safety_violation',
        message: `Unsafe or non-regular file at ${stateRelPath}.`,
        hint: `Ensure ${stateRelPath} is a regular UTF-8 JSON file.`,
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
            hint: `Repair JSON syntax in ${stateRelPath} and re-run ve_check_artifacts.`,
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
              hint: `Repair ${stateRelPath} to match draft-state.schema.json and re-run ve_check_artifacts.`,
            })
          }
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
        hint: `Ensure .memory/foreman/drafts/${draftId}/reviews is a real directory.`,
      })
      continue
    }

    const reviewFiles = (await readdir(reviewsDir.absPath))
      .filter(name => name.endsWith('.json'))
      .sort()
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
          hint: `Ensure ${reviewRelPath} is a regular UTF-8 JSON file.`,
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
            hint: `Repair JSON syntax in ${reviewRelPath} and re-run ve_check_artifacts.`,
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
            hint: `Update ${reviewRelPath} to match ExternalReviewRecord schema and re-run ve_check_artifacts.`,
          })
        }
      }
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
 * 4. `.memory/foreman/drafts/<draft_id>/{state.json, reviews/*.json}` (JSON syntax, `DraftState`, and `ExternalReviewRecord`).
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
      checkedCount += await validateRunDirectory(resolvedRepoRoot, options.runId, issues)
    }

    if (options.includeProposals === true) {
      checkedCount += await checkProposalQueue(resolvedRepoRoot, issues)
    }

    return {
      ok: issues.length === 0,
      repoRoot: resolvedRepoRoot,
      runId: options.runId,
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
  checkedCount += await checkForemanDrafts(resolvedRepoRoot, issues)

  return {
    ok: issues.length === 0,
    repoRoot: resolvedRepoRoot,
    checkedCount,
    issues,
  }
}

/**
 * Format a `RepoArtifactsCheckResult` into a structured human- and agent-readable report.
 *
 * @param result - Result returned by `checkRepoArtifacts`.
 * @returns Single-line `PASS` or multiline `FAILED` report with file paths, owners, and hints.
 */
export function formatRepoArtifactsReport(result: RepoArtifactsCheckResult): string {
  const scope = result.runId !== undefined ? ` (run: ${result.runId})` : ''
  if (result.ok) {
    return `VE Repo Artifacts Check PASSED for ${result.repoRoot}${scope}: ${result.checkedCount} artifact(s) checked, 0 issue(s).`
  }
  return [
    `VE Repo Artifacts Check FAILED for ${result.repoRoot}${scope} (${result.issues.length} issue(s) across ${result.checkedCount} artifact(s)):`,
    ...result.issues.map((issue) => {
      const location = issue.line !== undefined ? `${issue.file}:${issue.line}` : issue.file
      const hintSuffix = issue.hint !== undefined ? ` Fix: ${issue.hint}` : ''
      return `- [${issue.owner}/${issue.code}] ${location}: ${issue.message}${hintSuffix}`
    }),
  ].join('\n')
}
