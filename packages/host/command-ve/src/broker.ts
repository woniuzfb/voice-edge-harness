/**
 * Host Broker for cross-repository workspace registration, proposal review &
 * four-phase idempotent crash-recoverable `/ve decide`, global lesson stats
 * aggregation, and strictly read-only `/ve status`.
 *
 * @module @deepseek-ai/dsh-command-ve/broker
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { getVehHome } from '@deepseek-ai/dsh-veh-home'
import { sha256Hex, validateRelativePath } from './path-safety.ts'
import {
  type JsonlParseResult,
  parseJsonlSafe,
  parseJsonSafe,
  validateDecisionJournalEntry,
  validateDeferredProposalEntry,
  validateDraftState,
  validateLessonStatsFile,
  validateManifestForStats,
  validateProposalRecord,
  validateReviewedProposalEntry,
  validateWorkspaceRegistry,
  type ValidationResult,
  type Validator,
} from './schemas.ts'
import { CONSTITUTION_FILE, readSeedMeta } from './seeds.ts'
import {
  resolveVePath,
  VE_DRAFTS_DIR_SEGMENTS,
  VE_RUNS_DIR_SEGMENTS,
  vePendingProposalsRel,
  veQueueLockRel,
} from './ve-paths.ts'
import type {
  DecideResult,
  DecisionJournalEntry,
  DecisionJournalStage,
  LessonStatEntry,
  LessonStatsFile,
  ProposalRecord,
  ReviewSummary,
  StatusSnapshot,
  VeDecisionKind,
  WorkspaceRegistryEntry,
  WorkspaceRegistryFile,
} from './types.ts'

const execFileAsync = promisify(execFile)

/** Maximum number of recent repositories scanned by the broker. */
export const MAX_SCANNED_REPOS = 20

/** Maximum number of proposals injected per `/ve review`. */
export const MAX_INJECTED_PROPOSALS = 10

/** Maximum serialized UTF-8 byte budget for injected proposals (16 KiB). */
export const MAX_INJECTED_BYTES = 16 * 1024

/** Consecutive `INEFFECTIVE` evaluations required to mark a lesson as retirement candidate. */
export const INEFFECTIVE_RETIREMENT_THRESHOLD = 5

/**
 * Resolve the global VE directory (`$VEH_HOME/ve`).
 *
 * @param env - Environment dictionary; defaults to `process.env`.
 * @returns Absolute path to `$VEH_HOME/ve`.
 */
export function getGlobalVeDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getVehHome(env), 've')
}

/**
 * Resolve the repository root via `git rev-parse --show-toplevel`, falling back
 * to `resolve(cwd)` when `cwd` is outside any Git repository.
 *
 * @param cwd - Working directory to inspect.
 * @param env - Environment dictionary (honors `GIT_CEILING_DIRECTORIES`).
 * @returns Absolute repository root path or normalized `cwd`.
 */
export async function resolveRepoRoot(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const normalizedCwd = resolve(cwd)
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: normalizedCwd,
      env,
    })
    return stdout.trim()
  } catch {
    // Non-Git directory: fall back to cwd.
  }
  return normalizedCwd
}

/**
 * Safely read and validate a JSONL file line by line; returns empty result if missing.
 *
 * @param filePath - Absolute path to the JSONL file.
 * @param validator - Runtime schema validator applied to each line.
 * @returns Validated items, structured warnings, and raw lines for lossless write-back.
 */
async function readJsonlSafe<T>(
  filePath: string,
  validator: Validator<T>,
): Promise<JsonlParseResult<T>> {
  if (!existsSync(filePath)) {
    return { items: [], warnings: [], rawLines: [] }
  }
  const raw = await readFile(filePath, 'utf8')
  return parseJsonlSafe(raw, filePath, validator)
}

/**
 * Atomically write an array of objects as a newline-delimited JSONL file.
 *
 * @param filePath - Absolute target path.
 * @param entries - Records to serialize.
 * @returns Resolves once atomically committed.
 */
async function writeJsonl(filePath: string, entries: readonly unknown[]): Promise<void> {
  const body = `${entries.map(item => JSON.stringify(item)).join('\n')}\n`
  await writeFileAtomic(filePath, body, { mode: 0o600 })
}

/**
 * Atomically write pre-serialized raw JSONL lines, preserving unparseable original lines verbatim.
 *
 * @param filePath - Absolute target path.
 * @param lines - Serialized JSONL lines.
 * @returns Resolves once atomically committed.
 */
async function writeJsonlRawLines(filePath: string, lines: readonly string[]): Promise<void> {
  const body = `${lines.join('\n')}\n`
  await writeFileAtomic(filePath, body, { mode: 0o600 })
}

// Override atomic-write's default 2,000 ms lock timeout so concurrent /ve commands and
// pruneStaleTempWorkspaces wait for first-time multi-file layout migration under .ve-workspaces.
const WORKSPACES_LOCK_WAIT_MS = 30_000

/**
 * Read and validate `$VEH_HOME/ve/workspaces.json` without creating or modifying any files.
 *
 * @param veDir - Absolute `$VEH_HOME/ve` directory path.
 * @returns Validated workspace registry or schema errors when corrupted.
 */
export async function readWorkspacesChecked(veDir: string): Promise<ValidationResult<WorkspaceRegistryFile>> {
  const filePath = join(veDir, 'workspaces.json')
  if (!existsSync(filePath)) {
    return { ok: true, value: { schema_version: 1, workspaces: [] } }
  }
  const raw = await readFile(filePath, 'utf8')
  const parsed = parseJsonSafe(raw, filePath)
  if (!parsed.ok) return parsed
  return validateWorkspaceRegistry(parsed.value, filePath)
}

/**
 * Acquire the exclusive `.ve-workspaces` lock under `$VEH_HOME/ve`, creating
 * `veDir` on demand, and execute `fn` while holding the lock.
 *
 * @param veDir - Absolute `$VEH_HOME/ve` directory path.
 * @param fn - Asynchronous callback executed while holding the workspace lock.
 * @returns Result returned by `fn`.
 */
export async function withWorkspacesLock<T>(
  veDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockTarget = join(veDir, '.ve-workspaces')
  await mkdir(dirname(lockTarget), { recursive: true })
  return withFileLock(lockTarget, fn, { waitMs: WORKSPACES_LOCK_WAIT_MS })
}

/**
 * Lock-free workspace registry upsert primitive for callers that ALREADY hold
 * {@link withWorkspacesLock}.
 *
 * Preserves a corrupted `workspaces.json` file on disk without overwriting and
 * retains any existing `layout_version` unless overridden via `options.layoutVersion`.
 *
 * @param veDir - Absolute `$VEH_HOME/ve` directory path.
 * @param repoRoot - Absolute repository root path.
 * @param now - Timestamp recorded as `last_seen_at`.
 * @param options - Optional entry metadata overrides (such as `layoutVersion`).
 * @returns Updated (or fallback) workspace registry and any validation warnings.
 */
export async function upsertWorkspaceEntryUnlocked(
  veDir: string,
  repoRoot: string,
  now: Date,
  options?: { readonly layoutVersion?: number },
): Promise<{ readonly registry: WorkspaceRegistryFile; readonly warnings: readonly string[] }> {
  const normalized = resolve(repoRoot)
  const checked = await readWorkspacesChecked(veDir)
  if (!checked.ok) {
    return {
      registry: {
        schema_version: 1,
        workspaces: [
          {
            repo_root: normalized,
            last_seen_at: now.toISOString(),
            ...(options?.layoutVersion !== undefined ? { layout_version: options.layoutVersion } : {}),
          },
        ],
      },
      warnings: checked.errors,
    }
  }
  const existing = checked.value.workspaces.find(entry => entry.repo_root === normalized)
  const nextLayoutVersion = options?.layoutVersion ?? existing?.layout_version
  const filtered = checked.value.workspaces.filter(entry => entry.repo_root !== normalized)
  const next: WorkspaceRegistryFile = {
    schema_version: 1,
    workspaces: [
      {
        repo_root: normalized,
        last_seen_at: now.toISOString(),
        ...(nextLayoutVersion !== undefined ? { layout_version: nextLayoutVersion } : {}),
      },
      ...filtered,
    ].slice(0, MAX_SCANNED_REPOS),
  }
  await writeFileAtomic(join(veDir, 'workspaces.json'), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return { registry: next, warnings: [] }
}

/**
 * Read `$VEH_HOME/ve/workspaces.json` in Fail-Soft mode for read-only callers,
 * returning an empty fallback plus warnings when the file is corrupted.
 *
 * @param veDir - Absolute `$VEH_HOME/ve` directory path.
 * @returns Workspace registry (fallback if corrupted) and any validation warnings.
 */
async function readWorkspacesReadOnly(
  veDir: string,
): Promise<{ readonly value: WorkspaceRegistryFile; readonly warnings: readonly string[] }> {
  const checked = await readWorkspacesChecked(veDir)
  if (checked.ok) {
    return { value: checked.value, warnings: [] }
  }
  return {
    value: { schema_version: 1, workspaces: [] },
    warnings: checked.errors,
  }
}

/**
 * Register or refresh a repository root inside `$VEH_HOME/ve/workspaces.json`,
 * preserving a corrupted file on disk without overwriting and returning any warnings.
 *
 * @param repoRoot - Absolute repository root path.
 * @param env - Environment dictionary.
 * @param now - Timestamp.
 * @returns Updated (or fallback) workspace registry and validation warnings.
 */
async function registerWorkspaceChecked(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  now: Date,
): Promise<{ readonly registry: WorkspaceRegistryFile; readonly warnings: readonly string[] }> {
  const veDir = getGlobalVeDir(env)
  return withWorkspacesLock(veDir, () => upsertWorkspaceEntryUnlocked(veDir, repoRoot, now))
}

/**
 * Register or refresh a repository root inside `$VEH_HOME/ve/workspaces.json`,
 * retaining at most {@link MAX_SCANNED_REPOS} most recent entries.
 *
 * When `workspaces.json` exists on disk but is corrupted, refuses to overwrite it
 * and preserves the on-disk file untouched.
 *
 * @param repoRoot - Absolute repository root path.
 * @param env - Environment dictionary.
 * @param now - Optional timestamp.
 * @returns Updated workspace registry file (or in-memory fallback when corrupted).
 */
export async function registerWorkspace(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<WorkspaceRegistryFile> {
  const { registry } = await registerWorkspaceChecked(repoRoot, env, now)
  return registry
}

/** Result of pruning stale temporary test workspace entries from `workspaces.json`. */
export type PruneWorkspacesResult =
  | {
    readonly ok: true
    readonly modified: boolean
    readonly removed: readonly WorkspaceRegistryEntry[]
    readonly kept: readonly WorkspaceRegistryEntry[]
  }
  | {
    readonly ok: false
    readonly corrupt: true
    readonly modified: false
    readonly removed: readonly WorkspaceRegistryEntry[]
    readonly kept: readonly WorkspaceRegistryEntry[]
    readonly error: string
  }

const KNOWN_TEST_TEMP_WORKSPACE_PATTERNS: readonly RegExp[] = [
  /^\/(?:private\/)?tmp\/ve-[^/]+(?:\/|$)/,
  /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\/ve-[^/]+(?:\/|$)/,
]

/**
 * Determine whether an absolute path matches a known temporary VE test workspace
 * under a system temp root (`ve-*`), rejecting relative paths, NUL bytes, and dot segments.
 *
 * @param repoRoot - Candidate repository root path.
 * @returns `true` if `repoRoot` is a lexical absolute path under a known `ve-*` temp directory.
 */
export function isKnownTestTempWorkspacePath(repoRoot: string): boolean {
  if (!repoRoot.startsWith('/') || repoRoot.includes('\0')) {
    return false
  }
  const segments = repoRoot.split('/')
  if (segments.some(segment => segment === '.' || segment === '..')) {
    return false
  }
  return KNOWN_TEST_TEMP_WORKSPACE_PATTERNS.some(pattern => pattern.test(repoRoot))
}

/**
 * Prune stale temporary test workspace entries from `$VEH_HOME/ve/workspaces.json`.
 *
 * Short-circuits before acquiring any lock when `workspaces.json` does not exist
 * (zero directory creation, zero lock files, zero disk writes). Fails closed without
 * overwriting when `workspaces.json` is corrupted. By default, removes only entries
 * that both do not exist on disk and match {@link isKnownTestTempWorkspacePath}.
 *
 * @param options - Optional environment dictionary and custom prune predicate.
 * @returns Outcome with removed and kept entries, modification flag, or corruption details.
 */
export async function pruneStaleTempWorkspaces(options?: {
  readonly env?: NodeJS.ProcessEnv
  readonly shouldPrune?: (entry: WorkspaceRegistryEntry) => boolean
}): Promise<PruneWorkspacesResult> {
  const veDir = getGlobalVeDir(options?.env ?? process.env)
  const workspacesPath = join(veDir, 'workspaces.json')
  if (!existsSync(workspacesPath)) {
    return { ok: true, modified: false, removed: [], kept: [] }
  }

  const lockTarget = join(veDir, '.ve-workspaces')
  const predicate = options?.shouldPrune
    ?? ((entry: WorkspaceRegistryEntry) => !existsSync(entry.repo_root) && isKnownTestTempWorkspacePath(entry.repo_root))

  return withFileLock(lockTarget, async (): Promise<PruneWorkspacesResult> => {
    const checked = await readWorkspacesChecked(veDir)
    if (!checked.ok) {
      return {
        ok: false,
        corrupt: true,
        modified: false,
        removed: [],
        kept: [],
        error: checked.errors.join('; '),
      }
    }

    const removed: WorkspaceRegistryEntry[] = []
    const kept: WorkspaceRegistryEntry[] = []
    for (const entry of checked.value.workspaces) {
      if (predicate(entry)) {
        removed.push(entry)
      } else {
        kept.push(entry)
      }
    }

    if (removed.length === 0) {
      return { ok: true, modified: false, removed: [], kept }
    }

    const next: WorkspaceRegistryFile = {
      schema_version: 1,
      workspaces: kept,
    }
    await writeFileAtomic(workspacesPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    return { ok: true, modified: true, removed, kept }
  }, { waitMs: WORKSPACES_LOCK_WAIT_MS })
}

/**
 * Read and validate `$VEH_HOME/ve/03-lessons.stats.json`, returning errors when corrupted.
 *
 * @param veDir - Absolute `$VEH_HOME/ve` directory path.
 * @returns Validated `LessonStatsFile` or structured validation errors.
 */
async function readGlobalLessonStatsChecked(veDir: string): Promise<ValidationResult<LessonStatsFile>> {
  const filePath = join(veDir, '03-lessons.stats.json')
  if (!existsSync(filePath)) {
    return { ok: true, value: { schema_version: 2, aggregated_run_ids: [], lessons: {} } }
  }
  const raw = await readFile(filePath, 'utf8')
  const parsed = parseJsonSafe(raw, filePath)
  if (!parsed.ok) return parsed
  return validateLessonStatsFile(parsed.value, filePath)
}

/**
 * Read `$VEH_HOME/ve/03-lessons.stats.json` or return an empty v2 stats structure
 * when absent or corrupted.
 *
 * @param veDir - Absolute `$VEH_HOME/ve` directory path.
 * @returns Parsed `LessonStatsFile`.
 */
export async function readGlobalLessonStats(veDir: string): Promise<LessonStatsFile> {
  const checked = await readGlobalLessonStatsChecked(veDir)
  return checked.ok
    ? checked.value
    : { schema_version: 2, aggregated_run_ids: [], lessons: {} }
}

/**
 * Apply one Stage 6A lesson evaluation outcome to a fixed 4-field stat entry.
 *
 * @param prev - Previous stat entry, or undefined if first encounter.
 * @param outcome - Four-state lesson outcome.
 * @param runId - Finalized run identifier.
 * @returns Updated stat entry with strictly fixed keys (`hits`, `last_used`, `ineffective_streak`, `retirement_candidate`).
 */
function applyLessonOutcome(
  prev: LessonStatEntry | undefined,
  outcome: 'NOT_APPLICABLE' | 'EFFECTIVE' | 'INEFFECTIVE' | 'HARMFUL',
  runId: string,
): LessonStatEntry {
  const base: LessonStatEntry = prev ?? {
    hits: 0,
    last_used: null,
    ineffective_streak: 0,
    retirement_candidate: false,
  }
  if (outcome === 'NOT_APPLICABLE') {
    return {
      hits: base.hits,
      last_used: base.last_used,
      ineffective_streak: base.ineffective_streak,
      retirement_candidate: base.retirement_candidate,
    }
  }
  if (outcome === 'EFFECTIVE') {
    return {
      hits: base.hits + 1,
      last_used: runId,
      ineffective_streak: 0,
      retirement_candidate: base.retirement_candidate,
    }
  }
  const nextStreak = base.ineffective_streak + 1
  const retire = outcome === 'HARMFUL'
    || nextStreak >= INEFFECTIVE_RETIREMENT_THRESHOLD
    || base.retirement_candidate
  return {
    hits: base.hits + 1,
    last_used: runId,
    ineffective_streak: nextStreak,
    retirement_candidate: retire,
  }
}

/**
 * Idempotently aggregate finalized `manifest.json -> applied_lessons[]` (`global:*`)
 * across registered repositories into `$VEH_HOME/ve/03-lessons.stats.json`.
 *
 * Strictly maintains the 4 fixed statistical fields (`hits`, `last_used`,
 * `ineffective_streak`, `retirement_candidate`), never double-counts a `run_id`,
 * isolates malformed manifests into `warnings`, and refuses to overwrite a corrupted
 * `03-lessons.stats.json` file on disk.
 *
 * @param env - Environment dictionary.
 * @param repoRoots - Optional explicit list of repository roots to scan (defaults to `workspaces.json`).
 * @returns Updated stats file, count of newly aggregated runs, and optional warnings.
 */
export async function aggregateGlobalLessonStats(
  env: NodeJS.ProcessEnv = process.env,
  repoRoots?: readonly string[],
): Promise<{
  readonly stats: LessonStatsFile
  readonly newlyAggregatedRuns: number
  readonly warnings?: readonly string[]
}> {
  const veDir = getGlobalVeDir(env)
  const lockTarget = join(veDir, '.ve-stats')
  await mkdir(dirname(lockTarget), { recursive: true })

  return withFileLock(lockTarget, async () => {
    const warnings: string[] = []
    const currentChecked = await readGlobalLessonStatsChecked(veDir)
    if (!currentChecked.ok) {
      return {
        stats: { schema_version: 2, aggregated_run_ids: [], lessons: {} },
        newlyAggregatedRuns: 0,
        warnings: currentChecked.errors,
      }
    }
    const current = currentChecked.value
    const seenRuns = new Set(current.aggregated_run_ids)
    const lessons: Record<string, LessonStatEntry> = { ...current.lessons }

    let repos: readonly string[]
    if (repoRoots !== undefined) {
      repos = repoRoots.slice(0, MAX_SCANNED_REPOS)
    } else {
      const wsResult = await readWorkspacesReadOnly(veDir)
      warnings.push(...wsResult.warnings)
      repos = wsResult.value.workspaces.slice(0, MAX_SCANNED_REPOS).map(w => w.repo_root)
    }

    let newlyAggregatedRuns = 0
    for (const repo of repos) {
      const reviewRoot = resolveVePath(repo, ...VE_RUNS_DIR_SEGMENTS)
      if (!existsSync(reviewRoot)) continue
      const runDirs = (await readdir(reviewRoot)).sort()
      for (const runDir of runDirs) {
        const manifestPath = join(reviewRoot, runDir, 'manifest.json')
        if (!existsSync(manifestPath)) continue
        const raw = await readFile(manifestPath, 'utf8')
        const parsed = parseJsonSafe(raw, manifestPath)
        if (!parsed.ok) {
          warnings.push(...parsed.errors)
          continue
        }
        const validated = validateManifestForStats(parsed.value, manifestPath)
        if (!validated.ok) {
          warnings.push(...validated.errors)
          continue
        }
        const manifest = validated.value
        if (manifest.lifecycle_state !== 'finalized') continue
        if (seenRuns.has(manifest.run_id)) continue

        seenRuns.add(manifest.run_id)
        newlyAggregatedRuns += 1
        for (const applied of manifest.applied_lessons) {
          if (!applied.namespaced_id.startsWith('global:')) continue
          lessons[applied.namespaced_id] = applyLessonOutcome(
            lessons[applied.namespaced_id],
            applied.outcome,
            manifest.run_id,
          )
        }
      }
    }

    const updated: LessonStatsFile = {
      schema_version: 2,
      aggregated_run_ids: Array.from(seenRuns).sort(),
      lessons,
    }
    await writeFileAtomic(join(veDir, '03-lessons.stats.json'), `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 })
    return warnings.length > 0
      ? { stats: updated, newlyAggregatedRuns, warnings }
      : { stats: updated, newlyAggregatedRuns }
  })
}

/**
 * Scan registered repositories (up to {@link MAX_SCANNED_REPOS}) for unreviewed
 * or due deferred cross-repo proposals without performing any writes, isolating
 * malformed JSONL lines into `warnings`.
 *
 * @param veDir - Absolute `$VEH_HOME/ve` directory path.
 * @param repos - Ordered repository roots to scan.
 * @param includeDeferred - Whether to include non-due active deferred proposals.
 * @param now - Current reference timestamp.
 * @returns Filtered proposals within count and byte budgets, total bytes, and warnings.
 */
async function scanProposalsReadOnly(
  veDir: string,
  repos: readonly string[],
  includeDeferred: boolean,
  now: Date,
): Promise<{
  readonly proposals: readonly ProposalRecord[]
  readonly totalBytes: number
  readonly warnings: readonly string[]
}> {
  const warnings: string[] = []

  const reviewedResult = await readJsonlSafe(join(veDir, 'reviewed_proposals.jsonl'), validateReviewedProposalEntry)
  warnings.push(...reviewedResult.warnings)
  const reviewedSet = new Set(reviewedResult.items.map(entry => entry.prop_id))

  const deferredResult = await readJsonlSafe(join(veDir, 'deferred_proposals.jsonl'), validateDeferredProposalEntry)
  warnings.push(...deferredResult.warnings)
  const latestActiveDeferred = new Map<string, (typeof deferredResult.items)[number]>()
  for (const entry of deferredResult.items) {
    if (entry.status === 'active' && !reviewedSet.has(entry.prop_id)) {
      latestActiveDeferred.set(entry.prop_id, entry)
    }
  }

  const nowMs = now.getTime()
  const proposals: ProposalRecord[] = []
  const seenPropIds = new Set<string>()
  let totalBytes = 0

  for (const repo of repos.slice(0, MAX_SCANNED_REPOS)) {
    const queuePath = resolveVePath(repo, vePendingProposalsRel())
    const queueResult = await readJsonlSafe(queuePath, validateProposalRecord)
    warnings.push(...queueResult.warnings)
    for (const item of queueResult.items) {
      if (seenPropIds.has(item.prop_id)) continue
      if (reviewedSet.has(item.prop_id)) continue

      const activeDeferred = latestActiveDeferred.get(item.prop_id)
      if (activeDeferred !== undefined) {
        const dueMs = Date.parse(activeDeferred.next_review_at)
        if (!includeDeferred && dueMs > nowMs) continue
      } else if (item.status !== 'unreviewed' && item.status !== 'deferred') {
        continue
      }

      const enriched: ProposalRecord = { ...item, source_repo: repo }
      const itemBytes = Buffer.byteLength(JSON.stringify(enriched), 'utf8')
      if (proposals.length >= MAX_INJECTED_PROPOSALS || totalBytes + itemBytes > MAX_INJECTED_BYTES) {
        return { proposals, totalBytes, warnings }
      }
      seenPropIds.add(item.prop_id)
      proposals.push(enriched)
      totalBytes += itemBytes
    }
  }

  return { proposals, totalBytes, warnings }
}

/**
 * Execute `/ve review [--include-deferred]`: register current repo, idempotently
 * aggregate global lesson stats, and return budgeted cross-repo proposals plus
 * any runtime schema validation warnings.
 *
 * @param repoRoot - Current repository root path.
 * @param options - Optional `--include-deferred` flag, environment, and clock.
 * @returns Review summary with budgeted proposals, aggregation counts, and optional warnings.
 */
export async function reviewProposals(
  repoRoot: string,
  options?: {
    readonly includeDeferred?: boolean
    readonly env?: NodeJS.ProcessEnv
    readonly now?: Date
  },
): Promise<ReviewSummary> {
  const env = options?.env ?? process.env
  const now = options?.now ?? new Date()
  const veDir = getGlobalVeDir(env)
  const warnings: string[] = []

  const regResult = await registerWorkspaceChecked(repoRoot, env, now)
  warnings.push(...regResult.warnings)
  const repos = regResult.registry.workspaces.slice(0, MAX_SCANNED_REPOS).map(entry => entry.repo_root)

  const aggResult = await aggregateGlobalLessonStats(env, repos)
  if (aggResult.warnings !== undefined) {
    warnings.push(...aggResult.warnings)
  }

  const scanResult = await scanProposalsReadOnly(
    veDir,
    repos,
    options?.includeDeferred ?? false,
    now,
  )
  warnings.push(...scanResult.warnings)

  return {
    proposals: scanResult.proposals,
    scannedRepos: repos.length,
    totalBytes: scanResult.totalBytes,
    aggregatedRuns: aggResult.newlyAggregatedRuns,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

/**
 * Locate a validated proposal record across registered repositories and an optional current repo.
 *
 * @param propId - Proposal identifier.
 * @param repos - Candidate repository roots.
 * @returns Matching `ProposalRecord` with `source_repo` set, or `null`.
 */
async function findProposalAcrossRepos(
  propId: string,
  repos: readonly string[],
): Promise<(ProposalRecord & { readonly source_repo: string }) | null> {
  for (const repo of repos.slice(0, MAX_SCANNED_REPOS)) {
    const queueResult = await readJsonlSafe(
      resolveVePath(repo, vePendingProposalsRel()),
      validateProposalRecord,
    )
    const found = queueResult.items.find(entry => entry.prop_id === propId)
    if (found !== undefined) {
      return { ...found, source_repo: repo }
    }
  }
  return null
}

/**
 * Format a backup filename for `$VEH_HOME/ve/history/YYYYMMDD_HHMMSS_<rand4>_<filename>`.
 *
 * @param targetFile - Target relative filename.
 * @param now - Timestamp.
 * @returns Backup filename.
 */
function historyBackupName(targetFile: string, now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}_${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  const rand4 = randomBytes(2).toString('hex')
  return `${stamp}_${rand4}_${basename(targetFile)}`
}

/**
 * Unlocked four-phase idempotent decision executor shared by `decideProposal`
 * and `reconcileDecisionJournal`. Callers must hold the `.ve-broker` file lock
 * and have already verified `decision_journal.jsonl` has zero corrupted lines.
 *
 * @param veDir - Global `$VEH_HOME/ve` directory path.
 * @param journalPath - Path to `decision_journal.jsonl`.
 * @param journal - Mutable in-memory journal entries loaded under lock.
 * @param params - Decision parameters and resolved proposal payload.
 * @returns Decision execution result with allocated `decisionId` and reached stage.
 */
async function executeDecisionUnlocked(
  veDir: string,
  journalPath: string,
  journal: DecisionJournalEntry[],
  params: {
    readonly decisionId: string
    readonly decisionRevision: number
    readonly propId: string
    readonly decision: VeDecisionKind
    readonly proposal: ProposalRecord & { readonly source_repo: string }
    readonly nextReviewAt?: string | undefined
    readonly note?: string | undefined
    readonly now: Date
  },
): Promise<DecideResult> {
  const { decisionId, decisionRevision, propId, decision, proposal, nextReviewAt, note, now } = params
  const pathCheck = validateRelativePath(proposal.target_file)
  if (!pathCheck.valid) {
    return { ok: false, error: `Invalid proposal target_file: ${pathCheck.reason}` }
  }
  if (decision === 'merged_global' && pathCheck.normalizedPath.toUpperCase() === CONSTITUTION_FILE.toUpperCase()) {
    return {
      ok: false,
      error: 'CONSTITUTION.md is human-exclusive and hard-blocked from automated /ve decide writes.',
    }
  }

  const expectedPatchHash = sha256Hex(proposal.patch)
  const reachedStages = new Set<DecisionJournalStage>(
    journal.filter(entry => entry.decision_id === decisionId).map(entry => entry.stage),
  )

  const sourceRepo = proposal.source_repo
  const appendStage = async (stage: DecisionJournalStage): Promise<void> => {
    const entry: DecisionJournalEntry = {
      decision_id: decisionId,
      decision_revision: decisionRevision,
      prop_id: propId,
      decision,
      stage,
      expected_patch_sha256: expectedPatchHash,
      source_repo: sourceRepo,
      target_file: pathCheck.normalizedPath,
      ...(nextReviewAt === undefined ? {} : { next_review_at: nextReviewAt }),
      ...(note === undefined ? {} : { note }),
      timestamp: now.toISOString(),
    }
    journal.push(entry)
    await writeJsonl(journalPath, journal)
    reachedStages.add(stage)
  }

  // Stage 1: started
  if (!reachedStages.has('started')) {
    await appendStage('started')
  }

  // Stage 2: global_applied (for merged_global only)
  if (!reachedStages.has('global_applied')) {
    if (decision === 'merged_global') {
      const targetAbs = join(veDir, pathCheck.normalizedPath)
      const existingContent = existsSync(targetAbs) ? await readFile(targetAbs, 'utf8') : ''
      if (!existingContent.includes(proposal.patch)) {
        if (existingContent.length > 0) {
          await writeFileAtomic(
            join(veDir, 'history', historyBackupName(pathCheck.normalizedPath, now)),
            existingContent,
            { mode: 0o600 },
          )
        }
        const nextContent = existingContent.length === 0
          ? `${proposal.patch}\n`
          : `${existingContent.trimEnd()}\n${proposal.patch}\n`
        await writeFileAtomic(targetAbs, nextContent, { mode: 0o600 })
      }
    }
    await appendStage('global_applied')
  }

  // Stage 3: ledger_committed (preserves unparseable raw lines verbatim)
  let finalStage: DecisionJournalStage = 'ledger_committed'
  if (!reachedStages.has('ledger_committed')) {
    const deferredPath = join(veDir, 'deferred_proposals.jsonl')
    const deferredResult = await readJsonlSafe(deferredPath, validateDeferredProposalEntry)

    if (decision === 'deferred') {
      const newDeferred = {
        decision_id: decisionId,
        prop_id: propId,
        next_review_at: nextReviewAt ?? now.toISOString(),
        status: 'active' as const,
        ...(note === undefined ? {} : { note }),
        timestamp: now.toISOString(),
      }
      await writeJsonlRawLines(deferredPath, [
        ...deferredResult.rawLines.map(line => line.rawLine),
        JSON.stringify(newDeferred),
      ])
    } else {
      const reviewedPath = join(veDir, 'reviewed_proposals.jsonl')
      const reviewedResult = await readJsonlSafe(reviewedPath, validateReviewedProposalEntry)
      const newReviewed = {
        decision_id: decisionId,
        prop_id: propId,
        decision,
        ...(note === undefined ? {} : { note }),
        timestamp: now.toISOString(),
      }
      await writeJsonlRawLines(reviewedPath, [
        ...reviewedResult.rawLines.map(line => line.rawLine),
        JSON.stringify(newReviewed),
      ])

      const resolvedDeferredLines = deferredResult.rawLines.map(line => (
        line.ok && line.value.prop_id === propId && line.value.status === 'active'
          ? JSON.stringify({ ...line.value, status: 'resolved' as const })
          : line.rawLine
      ))
      if (resolvedDeferredLines.length > 0 || existsSync(deferredPath)) {
        await writeJsonlRawLines(deferredPath, resolvedDeferredLines)
      }
    }
    await appendStage('ledger_committed')
  }

  // Stage 4: source_synced (only when source repo queue is reachable; preserves raw invalid lines verbatim)
  const queuePath = resolveVePath(sourceRepo, vePendingProposalsRel())
  if (existsSync(queuePath)) {
    const sourceLock = resolveVePath(sourceRepo, veQueueLockRel())
    await withFileLock(sourceLock, async () => {
      const queueResult = await readJsonlSafe(queuePath, validateProposalRecord)
      const updatedLines = queueResult.rawLines.map(line => (
        line.ok && line.value.prop_id === propId
          ? JSON.stringify({ ...line.value, status: decision, decision_id: decisionId })
          : line.rawLine
      ))
      await writeJsonlRawLines(queuePath, updatedLines)
    })
    await appendStage('source_synced')
    finalStage = 'source_synced'
  }

  return {
    ok: true,
    decisionId,
    decisionRevision,
    stage: finalStage,
    alreadyCompleted: false,
  }
}

/**
 * Resolve and integrity-check the proposal payload for a replay or reconciliation
 * decision. When `decision === 'merged_global'` has not yet reached `global_applied`,
 * the live proposal must be reachable and its SHA-256 digest must match
 * `head.expected_patch_sha256` (never fabricating an empty `patch: ''` placeholder).
 *
 * @param foundProposal - Live proposal found across candidate repositories, if any.
 * @param head - Journal head entry for the decision being replayed or reconciled.
 * @param decision - Effective decision kind being executed.
 * @param reachedStages - Stages already recorded in `decision_journal.jsonl` for this decision.
 * @returns Validated proposal payload or an error message if replay must wait or abort.
 */
function resolveReplayProposal(
  foundProposal: (ProposalRecord & { readonly source_repo: string }) | null,
  head: DecisionJournalEntry,
  decision: VeDecisionKind,
  reachedStages: ReadonlySet<DecisionJournalStage>,
):
  | { readonly ok: true; readonly proposal: ProposalRecord & { readonly source_repo: string } }
  | { readonly ok: false; readonly error: string } {
  const needsGlobalPatch = decision === 'merged_global' && !reachedStages.has('global_applied')
  if (needsGlobalPatch) {
    if (foundProposal === null) {
      return {
        ok: false,
        error: `Cannot replay merged_global ${head.decision_id} before global_applied while source proposal ${head.prop_id} is unavailable.`,
      }
    }
    const expectedHash: unknown = head.expected_patch_sha256
    if (sha256Hex(foundProposal.patch) !== expectedHash) {
      return {
        ok: false,
        error: `Patch hash mismatch for ${head.decision_id}: refusing to apply tampered or unverified merged_global patch.`,
      }
    }
    return { ok: true, proposal: foundProposal }
  }

  if (foundProposal !== null) {
    return { ok: true, proposal: foundProposal }
  }
  if (head.source_repo !== null) {
    return {
      ok: true,
      proposal: {
        prop_id: head.prop_id,
        run_id: 'replay',
        target_file: head.target_file,
        summary: '',
        patch: '',
        status: 'unreviewed',
        source_repo: head.source_repo,
      },
    }
  }
  return {
    ok: false,
    error: `Proposal not found across registered repositories: ${head.prop_id}`,
  }
}

/**
 * Reconcile incomplete transactions in `$VEH_HOME/ve/decision_journal.jsonl`
 * under the `.ve-broker` file lock by advancing each non-`source_synced` decision
 * through the idempotent four-phase state machine.
 *
 * Strictly Fail-Closed when `decision_journal.jsonl` contains any malformed line:
 * refuses to overwrite the journal and reports corrupted entries as pending.
 *
 * @param env - Optional environment dictionary.
 * @param now - Optional clock for reconciliation timestamps.
 * @returns Counts of newly reconciled and still-pending decisions.
 */
export async function reconcileDecisionJournal(
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<{ readonly reconciled: number; readonly pending: number }> {
  const veDir = getGlobalVeDir(env)
  const journalPath = join(veDir, 'decision_journal.jsonl')
  if (!existsSync(journalPath)) {
    return { reconciled: 0, pending: 0 }
  }

  const lockTarget = join(veDir, '.ve-broker')
  await mkdir(dirname(lockTarget), { recursive: true })

  return withFileLock(lockTarget, async () => {
    const journalResult = await readJsonlSafe(journalPath, validateDecisionJournalEntry)
    if (journalResult.warnings.length > 0) {
      return { reconciled: 0, pending: journalResult.warnings.length }
    }
    const journal = journalResult.items
    const grouped = new Map<string, { readonly head: DecisionJournalEntry; readonly stages: Set<DecisionJournalStage> }>()
    for (const entry of journal) {
      const existing = grouped.get(entry.decision_id)
      if (existing === undefined) {
        grouped.set(entry.decision_id, { head: entry, stages: new Set([entry.stage]) })
      } else {
        existing.stages.add(entry.stage)
      }
    }

    const { value: registry } = await readWorkspacesReadOnly(veDir)
    const registeredRepos = registry.workspaces.map(w => w.repo_root)
    let reconciled = 0
    let pending = 0

    for (const [decisionId, { head, stages }] of grouped.entries()) {
      if (stages.has('source_synced')) continue
      const candidateRepos = Array.from(new Set([
        ...(head.source_repo === null ? [] : [head.source_repo]),
        ...registeredRepos,
      ]))
      const foundProposal = await findProposalAcrossRepos(head.prop_id, candidateRepos)
      const resolved = resolveReplayProposal(foundProposal, head, head.decision, stages)
      if (!resolved.ok) {
        pending += 1
        continue
      }

      const res = await executeDecisionUnlocked(veDir, journalPath, journal, {
        decisionId,
        decisionRevision: head.decision_revision,
        propId: head.prop_id,
        decision: head.decision,
        proposal: resolved.proposal,
        nextReviewAt: head.next_review_at,
        note: head.note,
        now,
      })
      if (res.ok && res.stage === 'source_synced') {
        reconciled += 1
      } else {
        pending += 1
      }
    }

    return { reconciled, pending }
  })
}

/**
 * Execute `/ve decide` with monotonic `DEC-<prop_id>-r<N>` allocation,
 * hard `CONSTITUTION.md` write blocking, four-phase idempotent crash recovery
 * (`started -> global_applied -> ledger_committed -> source_synced`),
 * deferred-entry resolution cleanup, Fail-Closed corrupted-journal protection,
 * and global lesson stats aggregation.
 *
 * @param propId - Proposal identifier.
 * @param decision - Decision kind (`merged_global`, `local_only`, `rejected`, or `deferred`).
 * @param options - Optional `nextReviewAt`, `note`, `repoRoot`, `env`, `now`, and `replayDecisionId`.
 * @returns Decision execution result with allocated `decisionId` and reached stage.
 */
export async function decideProposal(
  propId: string,
  decision: VeDecisionKind,
  options?: {
    readonly nextReviewAt?: string | undefined
    readonly note?: string | undefined
    readonly repoRoot?: string | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly now?: Date | undefined
    readonly replayDecisionId?: string | undefined
  },
): Promise<DecideResult> {
  const env = options?.env ?? process.env
  const now = options?.now ?? new Date()
  const veDir = getGlobalVeDir(env)
  const lockTarget = join(veDir, '.ve-broker')
  await mkdir(dirname(lockTarget), { recursive: true })

  const result = await withFileLock(lockTarget, async (): Promise<DecideResult> => {
    const journalPath = join(veDir, 'decision_journal.jsonl')
    const journalResult = await readJsonlSafe(journalPath, validateDecisionJournalEntry)
    if (journalResult.warnings.length > 0) {
      return {
        ok: false,
        error: `Corrupted decision_journal.jsonl; refusing to overwrite: ${journalResult.warnings.join('; ')}`,
      }
    }
    const journal = journalResult.items

    let decisionId: string
    let decisionRevision: number
    let replayHead: DecisionJournalEntry | undefined
    const replayStages = new Set<DecisionJournalStage>()
    const existingForProp = journal.filter(entry => entry.prop_id === propId)

    if (options?.replayDecisionId !== undefined) {
      const replayEntries = journal.filter(entry => entry.decision_id === options.replayDecisionId)
      const firstReplay = replayEntries[0]
      if (firstReplay === undefined) {
        return { ok: false, error: `Unknown replay decision_id: ${options.replayDecisionId}` }
      }
      if (replayEntries.some(entry => entry.stage === 'source_synced')) {
        return {
          ok: true,
          decisionId: firstReplay.decision_id,
          decisionRevision: firstReplay.decision_revision,
          stage: 'source_synced',
          alreadyCompleted: true,
        }
      }
      decisionId = firstReplay.decision_id
      decisionRevision = firstReplay.decision_revision
      replayHead = firstReplay
      for (const entry of replayEntries) {
        replayStages.add(entry.stage)
      }
    } else {
      const maxRev = existingForProp.reduce((max, entry) => Math.max(max, entry.decision_revision), 0)
      decisionRevision = maxRev + 1
      decisionId = `DEC-${propId}-r${decisionRevision}`
    }

    const { value: registry } = await readWorkspacesReadOnly(veDir)
    const candidateRepos = Array.from(new Set([
      ...(options?.repoRoot === undefined ? [] : [resolve(options.repoRoot)]),
      ...registry.workspaces.map(w => w.repo_root),
    ]))
    const foundProposal = await findProposalAcrossRepos(propId, candidateRepos)
    let proposal: ProposalRecord & { readonly source_repo: string }
    if (replayHead !== undefined) {
      const resolved = resolveReplayProposal(foundProposal, replayHead, decision, replayStages)
      if (!resolved.ok) {
        return { ok: false, error: resolved.error }
      }
      proposal = resolved.proposal
    } else {
      if (foundProposal === null) {
        return { ok: false, error: `Proposal not found across registered repositories: ${propId}` }
      }
      proposal = foundProposal
    }

    return executeDecisionUnlocked(veDir, journalPath, journal, {
      decisionId,
      decisionRevision,
      propId,
      decision,
      proposal,
      nextReviewAt: options?.nextReviewAt,
      note: options?.note,
      now,
    })
  })

  if (result.ok) {
    await aggregateGlobalLessonStats(env)
  }

  return result
}

interface SortableActiveDraftEntry {
  readonly item: StatusSnapshot['activeDrafts'][number]
  readonly updatedAtMs: number | null
  readonly createdAtMs: number | null
}

/**
 * Parse an ISO-8601 timestamp string into UTC epoch milliseconds, returning
 * `null` when the input is unparseable or non-finite.
 *
 * @param raw - Raw timestamp string from `state.json`.
 * @returns Finite UTC epoch milliseconds, or `null` if invalid.
 */
function parseTimestampMs(raw: string): number | null {
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Compare two nullable UTC millisecond timestamps in descending order,
 * placing valid timestamps strictly before `null` without producing `NaN`.
 *
 * @param a - Left timestamp in milliseconds or `null`.
 * @param b - Right timestamp in milliseconds or `null`.
 * @returns Negative if `a` sorts before `b`, positive if after, or `0` if tied.
 */
function compareTimestampDesc(a: number | null, b: number | null): number {
  if (a !== null && b !== null) {
    return a === b ? 0 : b - a
  }
  if (a !== null) return -1
  if (b !== null) return 1
  return 0
}

/**
 * Strict weak-ordering comparator for active drafts:
 * `updated_at` descending, then `created_at` descending, then deterministic
 * UTF-16 code-unit `draftId` descending (locale-independent).
 *
 * @param a - Left sortable draft entry.
 * @param b - Right sortable draft entry.
 * @returns Negative if `a` sorts before `b`, positive if after, or `0` if equal.
 */
function compareActiveDraftEntries(a: SortableActiveDraftEntry, b: SortableActiveDraftEntry): number {
  const updatedCmp = compareTimestampDesc(a.updatedAtMs, b.updatedAtMs)
  if (updatedCmp !== 0) return updatedCmp
  const createdCmp = compareTimestampDesc(a.createdAtMs, b.createdAtMs)
  if (createdCmp !== 0) return createdCmp
  if (a.item.draftId === b.item.draftId) return 0
  return a.item.draftId > b.item.draftId ? -1 : 1
}

/**
 * Collect a strictly read-only status snapshot for `/ve status` (zero disk writes).
 *
 * Does not create directories, initialize seeds, register workspaces, or update stats.
 * Isolates corrupted drafts or malformed JSON/JSONL records via Fail-Soft skipping.
 * Active drafts are ordered by `updated_at` descending, then `created_at` descending,
 * then `draftId` descending.
 *
 * @param cwd - Current working directory.
 * @param env - Environment dictionary.
 * @param now - Optional reference timestamp.
 * @returns Strictly read-only `StatusSnapshot`.
 */
export async function getVeStatus(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<StatusSnapshot> {
  const vehHome = getVehHome(env)
  const veDir = join(vehHome, 've')
  const repoRoot = await resolveRepoRoot(cwd, env)
  const meta = await readSeedMeta(veDir)

  const draftsDir = resolveVePath(repoRoot, ...VE_DRAFTS_DIR_SEGMENTS)
  const activeDraftEntries: SortableActiveDraftEntry[] = []

  if (existsSync(draftsDir)) {
    const entries = (await readdir(draftsDir)).sort()
    for (const draftId of entries) {
      const statePath = join(draftsDir, draftId, 'state.json')
      if (!existsSync(statePath)) continue
      const raw = await readFile(statePath, 'utf8')
      const parsed = parseJsonSafe(raw, statePath)
      if (!parsed.ok) continue
      const validated = validateDraftState(parsed.value, statePath)
      if (!validated.ok) continue
      const state = validated.value
      if (state.status !== 'SUPERSEDED' && state.status !== 'CLOSED') {
        activeDraftEntries.push({
          item: {
            draftId: state.draft_id,
            status: state.status,
            revision: state.revision,
            basisStatus: state.basis_status,
          },
          updatedAtMs: parseTimestampMs(state.updated_at),
          createdAtMs: parseTimestampMs(state.created_at),
        })
      }
    }
  }

  const activeDrafts = activeDraftEntries
    .sort(compareActiveDraftEntries)
    .map(entry => entry.item)

  const journalResult = await readJsonlSafe(join(veDir, 'decision_journal.jsonl'), validateDecisionJournalEntry)
  const latestStageByDecision = new Map<string, DecisionJournalStage>()
  for (const entry of journalResult.items) {
    latestStageByDecision.set(entry.decision_id, entry.stage)
  }
  let pendingJournalCount = 0
  for (const stage of latestStageByDecision.values()) {
    if (stage !== 'source_synced') pendingJournalCount += 1
  }

  const { value: registry } = await readWorkspacesReadOnly(veDir)
  const repos = Array.from(new Set([repoRoot, ...registry.workspaces.map(w => w.repo_root)]))
  const { proposals } = await scanProposalsReadOnly(veDir, repos, false, now)

  const deferredResult = await readJsonlSafe(join(veDir, 'deferred_proposals.jsonl'), validateDeferredProposalEntry)
  const reviewedResult = await readJsonlSafe(join(veDir, 'reviewed_proposals.jsonl'), validateReviewedProposalEntry)
  const reviewedSet = new Set(reviewedResult.items.map(entry => entry.prop_id))
  const activeDeferredIds = new Set(
    deferredResult.items
      .filter(entry => entry.status === 'active' && !reviewedSet.has(entry.prop_id))
      .map(entry => entry.prop_id),
  )

  return {
    vehHome,
    repoRoot,
    seedVersion: meta?.seed_version ?? null,
    activeDrafts,
    pendingJournalCount,
    pendingProposalCount: proposals.length,
    deferredProposalCount: activeDeferredIds.size,
  }
}
