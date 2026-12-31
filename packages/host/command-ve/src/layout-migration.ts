/**
 * Two-Phase, Fail-Closed, idempotent migration engine consolidating
 * repository-local VE workflow directories under `.memory/ve/{lessons,drafts,prompts,runs}/`,
 * plus automatic `/ve`-entry layout version tracking backed by `$VEH_HOME/ve/workspaces.json`.
 *
 * Phase 1 performs full read-only pre-checks and planning with zero disk mutations.
 * Phase 2 applies the planned moves, structured JSON path rewrites, deterministic
 * `INDEX.md` merge, and empty-legacy-directory cleanup only when Phase 1 succeeds
 * and `dryRun` is false.
 *
 * @module @deepseek-ai/dsh-command-ve/layout-migration
 */

import { createHash } from 'node:crypto'
import type { Dirent, Stats } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  getGlobalVeDir,
  readWorkspacesChecked,
  upsertWorkspaceEntryUnlocked,
  withWorkspacesLock,
} from './broker.ts'
import {
  resolveVePath,
  veDraftStateRel,
  veDraftsDirRel,
  veLessonsDirRel,
  veLessonsHistoryDirRel,
  vePromptsDirRel,
  veQueueLockRel,
  veRoleLessonsLockRel,
  veRunManifestRel,
  veRunsDirRel,
  veRunsIndexRel,
} from './ve-paths.ts'

/** Current repository-local VE `.memory/` layout schema version. */
export const CURRENT_VE_MEMORY_LAYOUT_VERSION = 2

/** Options controlling {@link migrateVeMemoryLayout}. */
export interface MigrateVeMemoryLayoutOptions {
  /** When true, run Phase 1 pre-checks and return the plan without modifying disk. */
  readonly dryRun?: boolean
}

/** A single planned or applied file migration operation. */
export type PlannedMigrationOp =
  | {
    /** Operation kind (`move`, `dedup_remove_source`, or `remove_ds_store`). */
    readonly kind: 'move' | 'dedup_remove_source' | 'remove_ds_store'
    /** Repository-relative source path. */
    readonly src: string
    /** Repository-relative destination path. */
    readonly dst: string
  }
  | {
    /** Operation kind (`rewrite_json` or `write_index`). */
    readonly kind: 'rewrite_json' | 'write_index'
    /** Repository-relative target path. */
    readonly dst: string
  }

/** Structured result returned by {@link migrateVeMemoryLayout}. */
export interface MigrateVeMemoryLayoutResult {
  /** Whether Phase 1 pre-checks (and Phase 2 when not dry-run) succeeded. */
  readonly ok: boolean
  /** Whether the invocation ran in read-only dry-run mode. */
  readonly dryRun: boolean
  /** Number of planned changes (dry-run) or applied file/directory changes (execute). */
  readonly changes: number
  /** Ordered list of planned or applied migration operations. */
  readonly plannedOps: readonly PlannedMigrationOp[]
  /** Source paths skipped because an identical SHA-256 destination already existed. */
  readonly skippedIdentical: readonly string[]
  /** Fail-Closed pre-check errors preventing Phase 2 execution. */
  readonly errors: readonly string[]
}

/** Structured outcome returned by {@link ensureRepoMemoryLayout}. */
export type EnsureRepoMemoryLayoutResult =
  | {
    /** Whether the repository layout is ready for `/ve` command execution. */
    readonly ok: true
    /** Outcome status (`already_current` from `workspaces.json` or `no_legacy_layout` via O(1) scan). */
    readonly status: 'already_current' | 'no_legacy_layout'
    /** Active repository layout version. */
    readonly layoutVersion: number
  }
  | {
    /** Whether the repository layout is ready for `/ve` command execution. */
    readonly ok: true
    /** Outcome status indicating legacy files/directories were migrated and recorded. */
    readonly status: 'migrated'
    /** Recorded repository layout version (`2`). */
    readonly layoutVersion: number
    /** Detailed two-phase migration report. */
    readonly migration: MigrateVeMemoryLayoutResult
    /** Optional non-fatal warnings (e.g. preserved corrupted `workspaces.json`). */
    readonly warnings?: readonly string[]
  }
  | {
    /** Whether the repository layout is ready for `/ve` command execution. */
    readonly ok: false
    /** Outcome status indicating migration failed closed and blocked `/ve` execution. */
    readonly status: 'blocked'
    /** Actionable Fail-Closed error messages. */
    readonly errors: readonly string[]
    /** Detailed migration pre-check report when blocked during Phase 1. */
    readonly migration?: MigrateVeMemoryLayoutResult
  }

const VE_TARGET_SUBDIRS = new Set(['lessons', 'drafts', 'prompts', 'runs'])
const VE_WHITELIST_ENTRIES = new Set([
  '03-lessons.md',
  '03-lessons.stats.json',
  'ARCHIVE.md',
  'pending_global_backprop.jsonl',
  'history',
  'roles',
  '.ve-role-lessons',
  '.ve-role-lessons.lock',
  '.ve-queue',
  '.ve-queue.lock',
])
const LEGACY_TOP_DIRS = [
  '.memory/foreman',
  '.memory/prompt',
  '.memory/DEGRADED_REVIEW',
  '.memory/report',
] as const
const LEGACY_VE_LOCK_PATHS = [
  '.memory/ve/.ve-role-lessons.lock',
  '.memory/ve/.ve-queue.lock',
] as const
const TARGET_LESSONS_LOCK_PATHS = [
  `${veRoleLessonsLockRel()}.lock`,
  `${veQueueLockRel()}.lock`,
] as const
const VE_TARGET_ANCESTORS = [
  '.memory/ve/lessons',
  '.memory/ve/drafts',
  '.memory/ve/prompts',
  '.memory/ve/runs',
] as const
const SKIPPED_MANIFEST_KEYS = new Set([
  'sha256',
  'summary',
  'impact',
  'compare_protocol_source',
])
const MANAGED_PREFIX_REWRITES: readonly (readonly [string, () => string])[] = [
  ['.memory/report/', veRunsDirRel],
  ['.memory/DEGRADED_REVIEW/', veRunsDirRel],
  ['.memory/prompt/', vePromptsDirRel],
  ['.memory/foreman/drafts/', veDraftsDirRel],
]
const RUN_ID_RE = /\b(\d{4}-\d{2}-\d{2}_\d{4}_[A-Za-z0-9._-]+)\b/u

type LstatResult =
  | { readonly kind: 'ok'; readonly stat: Stats }
  | { readonly kind: 'enoent' }
  | { readonly kind: 'enotdir' }

async function lstatChecked(absPath: string): Promise<LstatResult> {
  try {
    return { kind: 'ok', stat: await lstat(absPath) }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'enoent' }
    /* v8 ignore start -- non-ENOENT/ENOTDIR OS lstat errors rethrow to top-level Fail-Closed handler */
    if (code === 'ENOTDIR') return { kind: 'enotdir' }
    throw err
    /* v8 ignore stop */
  }
}

async function lstatOrNull(absPath: string): Promise<Stats | null> {
  try {
    return await lstat(absPath)
  } catch (err) {
    /* v8 ignore start -- unexpected OS lstat failure under a verified parent directory */
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
    /* v8 ignore stop */
  }
}

async function readSortedDirents(absDir: string): Promise<Dirent[]> {
  return (await readdir(absDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
}

function classifySafeDirent(
  entry: Dirent,
  relPath: string,
  symlinkError: string,
  errors: string[],
): 'dir' | 'file' | null {
  if (entry.isSymbolicLink()) {
    errors.push(symlinkError)
    return null
  }
  if (entry.isDirectory()) return 'dir'
  /* v8 ignore start -- special filesystem nodes (FIFO/socket/device) cannot be created portably in unit tests */
  if (entry.isFile()) return 'file'
  errors.push(`Unsupported special filesystem node: ${relPath}`)
  return null
  /* v8 ignore stop */
}

async function sha256File(absPath: string): Promise<string> {
  const buf = await readFile(absPath)
  return createHash('sha256').update(buf).digest('hex')
}

function rewriteManagedVePath(value: string): string {
  for (const [prefix, targetDir] of MANAGED_PREFIX_REWRITES) {
    if (value.startsWith(prefix)) {
      return `${targetDir()}/${value.slice(prefix.length)}`
    }
  }
  return value
}

interface RewriteResult<T> {
  readonly value: T
  readonly changed: boolean
}

function rewriteManifestValue(value: unknown, keyName?: string): RewriteResult<unknown> {
  if (keyName !== undefined && (SKIPPED_MANIFEST_KEYS.has(keyName) || keyName.endsWith('_sha256'))) {
    return { value, changed: false }
  }
  if (typeof value === 'string') {
    const next = rewriteManagedVePath(value)
    return { value: next, changed: next !== value }
  }
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const res = rewriteManifestValue(item)
      if (res.changed) changed = true
      return res.value
    })
    return { value: out, changed }
  }
  if (value !== null && typeof value === 'object') {
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      const res = rewriteManifestValue(v, k)
      if (res.changed) changed = true
      out[k] = res.value
    }
    return { value: out, changed }
  }
  return { value, changed: false }
}

function rewriteDraftStateObject(obj: Record<string, unknown>): RewriteResult<Record<string, unknown>> {
  let changed = false
  const next: Record<string, unknown> = { ...obj }
  for (const field of ['frozen_export_path', 'archived_export_path', 'final_prompt_path'] as const) {
    const val = next[field]
    if (typeof val === 'string' && val.startsWith('.memory/prompt/')) {
      next[field] = `${vePromptsDirRel()}/${val.slice('.memory/prompt/'.length)}`
      changed = true
    }
  }
  return { value: next, changed }
}

function rewriteIndexText(raw: string): string {
  return raw
    .replace(/\]\(\.memory\/(?:report|DEGRADED_REVIEW)\//gu, '](./')
    .replaceAll('../DEGRADED_REVIEW/', './')
    .replaceAll('../report/', './')
    .replaceAll('../prompt/', '../prompts/')
    .replaceAll('.memory/report/', `${veRunsDirRel()}/`)
    .replaceAll('.memory/DEGRADED_REVIEW/', `${veRunsDirRel()}/`)
    .replaceAll('.memory/prompt/', `${vePromptsDirRel()}/`)
}

function parseIndexEntries(content: string, acc: Map<string, string>): void {
  const lines = content.split(/\r?\n/u)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    if (line.startsWith('|')) {
      const cells = line.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map(c => c.trim())
      if (cells.every(c => /^[-:\s]+$/u.test(c))) continue
      let runIdIdx = -1
      let runId = ''
      for (const [i, cell] of cells.entries()) {
        const m = RUN_ID_RE.exec(cell)
        if (m?.[1] !== undefined) {
          runIdIdx = i
          runId = m[1]
          break
        }
      }
      if (runIdIdx === -1) continue
      const rest = cells
        .filter((_, idx) => idx !== runIdIdx)
        .map(c => c.replaceAll('|', '/').trim())
        .filter(c => c.length > 0)
      const tail = rest.length > 0 ? ` — ${rewriteIndexText(rest.join(' — '))}` : ''
      acc.set(runId, `- \`${runId}\`${tail}`)
      continue
    }
    if (line.startsWith('- ') || line.startsWith('* ')) {
      const m = RUN_ID_RE.exec(line)
      if (m?.[1] === undefined) continue
      const runId = m[1]
      const cleaned = rewriteIndexText(line.slice(2).trim())
      const normalized = cleaned.startsWith(`\`${runId}\``)
        ? `- ${cleaned}`
        : `- \`${runId}\` — ${cleaned}`
      acc.set(runId, normalized)
    }
  }
}

interface FileMapping {
  readonly srcRel: string
  readonly dstRel: string
}

async function collectTreeFiles(
  repoRoot: string,
  srcRelDir: string,
  dstRelDir: string,
  mappings: FileMapping[],
  dsStores: string[],
  errors: string[],
): Promise<void> {
  const entries = await readSortedDirents(join(repoRoot, srcRelDir))
  for (const entry of entries) {
    const childSrcRel = `${srcRelDir}/${entry.name}`
    const childDstRel = `${dstRelDir}/${entry.name}`
    const kind = classifySafeDirent(
      entry,
      childSrcRel,
      `Symlink forbidden in migration tree: ${childSrcRel}`,
      errors,
    )
    if (kind === 'dir') {
      await collectTreeFiles(repoRoot, childSrcRel, childDstRel, mappings, dsStores, errors)
    } else if (kind === 'file') {
      if (entry.name === '.DS_Store') {
        dsStores.push(childSrcRel)
      } else {
        mappings.push({ srcRel: childSrcRel, dstRel: childDstRel })
      }
    }
  }
}

async function validateExistingDirChildren(
  repoRoot: string,
  relDir: string,
  errors: string[],
): Promise<void> {
  const entries = await readSortedDirents(join(repoRoot, relDir))
  for (const entry of entries) {
    const childRel = `${relDir}/${entry.name}`
    const kind = classifySafeDirent(
      entry,
      childRel,
      `Symlink forbidden in target tree: ${childRel}`,
      errors,
    )
    if (kind === 'dir') {
      await validateExistingDirChildren(repoRoot, childRel, errors)
    }
  }
}

async function validateExistingTreeSafety(
  repoRoot: string,
  relDir: string,
  errors: string[],
): Promise<boolean> {
  const st = await lstatOrNull(join(repoRoot, relDir))
  if (st === null) return true
  if (st.isSymbolicLink() || !st.isDirectory()) {
    errors.push(`Unsafe or non-directory target ancestor: ${relDir}`)
    return false
  }
  await validateExistingDirChildren(repoRoot, relDir, errors)
  return true
}

function isTargetAncestorSafe(dstRel: string, safeTargetDirs: ReadonlySet<string>): boolean {
  const parts = dstRel.split('/')
  const baseTarget = parts.slice(0, 3).join('/')
  if (!safeTargetDirs.has(baseTarget)) return false
  if (baseTarget === '.memory/ve/prompts' && parts[3] === 'archive') {
    return safeTargetDirs.has('.memory/ve/prompts/archive')
  }
  return true
}

async function checkChildJsonObjectsInRoot(
  repoRoot: string,
  parentRel: string,
  fileName: string,
  label: string,
  errors: string[],
): Promise<void> {
  const absParent = join(repoRoot, parentRel)
  const st = await lstatOrNull(absParent)
  if (st === null || st.isSymbolicLink() || !st.isDirectory()) return
  const entries = await readSortedDirents(absParent)
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    const fileRel = `${parentRel}/${entry.name}/${fileName}`
    const fileAbs = join(repoRoot, fileRel)
    const fst = await lstatOrNull(fileAbs)
    if (fst === null) continue
    if (fst.isSymbolicLink() || !fst.isFile()) {
      errors.push(`Unsafe or non-file ${label}: ${fileRel}`)
      continue
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(fileAbs, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        errors.push(`Corrupted ${label} JSON (not an object): ${fileRel}`)
      }
    } catch {
      errors.push(`Corrupted ${label} JSON: ${fileRel}`)
    }
  }
}

async function scanDraftLocksInDir(
  repoRoot: string,
  dirRel: string,
  errors: string[],
): Promise<void> {
  const entries = await readSortedDirents(join(repoRoot, dirRel))
  for (const entry of entries) {
    const childRel = `${dirRel}/${entry.name}`
    if (entry.name.endsWith('.lock')) {
      errors.push(`Active VE draft lock file detected (${childRel}); stop active VE operations before migrating.`)
      continue
    }
    if (!entry.isSymbolicLink() && entry.isDirectory()) {
      await scanDraftLocksInDir(repoRoot, childRel, errors)
    }
  }
}

async function checkDraftLocksInRoot(
  repoRoot: string,
  draftsParentRel: string,
  errors: string[],
): Promise<void> {
  const st = await lstatOrNull(join(repoRoot, draftsParentRel))
  if (st === null || st.isSymbolicLink() || !st.isDirectory()) return
  await scanDraftLocksInDir(repoRoot, draftsParentRel, errors)
}

async function removeEmptyDirIfClean(absDir: string): Promise<number> {
  const st = await lstatOrNull(absDir)
  if (st === null || st.isSymbolicLink() || !st.isDirectory()) return 0
  let removed = 0
  const entries = await readdir(absDir, { withFileTypes: true })
  for (const entry of entries) {
    /* v8 ignore start -- Phase 1 guarantees zero non-migrated files remain; skip non-dir entries defensively */
    if (!entry.isSymbolicLink() && entry.isDirectory()) {
      removed += await removeEmptyDirIfClean(join(absDir, entry.name))
    }
    /* v8 ignore stop */
  }
  const remaining = await readdir(absDir)
  /* v8 ignore start -- defensive guard if a concurrent file appeared before rmdir */
  if (remaining.length === 0) {
    await rmdir(absDir)
    removed += 1
  }
  /* v8 ignore stop */
  return removed
}

/**
 * Perform an O(1), strictly read-only check determining whether `repoRoot/.memory/`
 * contains legacy VE layout entries or structural anomalies that must be handled
 * by {@link migrateVeMemoryLayout}.
 *
 * Never creates files, directories, or locks, and never recurses into v2 subtrees.
 * Regular `.DS_Store` files and unmanaged non-VE files at `.memory/ve/` root do not
 * trigger migration on their own.
 *
 * @param repoRoot - Repository root path.
 * @returns `true` if legacy VE entries or unsafe `.memory/` / `.memory/ve/` structure exist.
 */
export async function hasLegacyVeMemoryLayout(repoRoot: string): Promise<boolean> {
  const resolvedRoot = resolve(repoRoot)

  // Step 1: inspect .memory root
  const memoryRes = await lstatChecked(join(resolvedRoot, '.memory'))
  if (memoryRes.kind === 'enoent') return false
  if (memoryRes.kind === 'enotdir' || memoryRes.stat.isSymbolicLink() || !memoryRes.stat.isDirectory()) {
    return true
  }

  // Step 2: check legacy top-level directories under .memory/
  for (const legacyDir of LEGACY_TOP_DIRS) {
    if ((await lstatOrNull(resolveVePath(resolvedRoot, legacyDir))) !== null) {
      return true
    }
  }

  // Step 3: inspect .memory/ve root
  const veSt = await lstatOrNull(resolveVePath(resolvedRoot, '.memory/ve'))
  if (veSt === null) return false
  if (veSt.isSymbolicLink() || !veSt.isDirectory()) return true

  // Step 4: inspect direct children of .memory/ve/
  const entries = await readdir(resolveVePath(resolvedRoot, '.memory/ve'), { withFileTypes: true })
  for (const entry of entries) {
    if (VE_TARGET_SUBDIRS.has(entry.name)) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) return true
      continue
    }
    if (VE_WHITELIST_ENTRIES.has(entry.name) || entry.name.endsWith('.bak')) {
      return true
    }
    if (entry.name === '.DS_Store') {
      if (entry.isSymbolicLink() || !entry.isFile()) return true
    }
  }
  return false
}

/**
 * Migrate repository-local VE workflow directories under `repoRoot/.memory/`
 * into `.memory/ve/{lessons,drafts,prompts,runs}/` using Two-Phase Fail-Closed execution.
 *
 * @param repoRoot - Repository root path.
 * @param options - Optional execution flags (`dryRun`).
 * @returns Structured migration result containing plan, skipped duplicates, and any pre-check errors.
 */
export async function migrateVeMemoryLayout(
  repoRoot: string,
  options?: MigrateVeMemoryLayoutOptions,
): Promise<MigrateVeMemoryLayoutResult> {
  const dryRun = options?.dryRun === true
  const resolvedRoot = resolve(repoRoot)
  const errors: string[] = []
  const plannedOps: PlannedMigrationOp[] = []
  const skippedIdentical: string[] = []

  // Phase 1: Full Read-Only Pre-Check & Planning
  const memoryRes = await lstatChecked(join(resolvedRoot, '.memory'))
  if (memoryRes.kind === 'enoent') {
    return { ok: true, dryRun, changes: 0, plannedOps, skippedIdentical, errors }
  }
  if (memoryRes.kind === 'enotdir' || memoryRes.stat.isSymbolicLink() || !memoryRes.stat.isDirectory()) {
    errors.push('Unsafe or non-directory .memory root.')
    return { ok: false, dryRun, changes: 0, plannedOps, skippedIdentical, errors }
  }

  // 1a. Validate .memory/ve root & target ancestor directories (never traverse through symlinks/non-dirs)
  const veSt = await lstatOrNull(resolveVePath(resolvedRoot, '.memory/ve'))
  const veRootIsDir = veSt !== null && !veSt.isSymbolicLink() && veSt.isDirectory()
  const safeTargetDirs = new Set<string>()
  if (veSt !== null && !veRootIsDir) {
    errors.push('Unsafe or non-directory .memory/ve root.')
  } else if (veRootIsDir) {
    for (const ancestor of VE_TARGET_ANCESTORS) {
      if (await validateExistingTreeSafety(resolvedRoot, ancestor, errors)) {
        safeTargetDirs.add(ancestor)
      }
    }
    if (safeTargetDirs.has('.memory/ve/prompts')) {
      if (await validateExistingTreeSafety(resolvedRoot, '.memory/ve/prompts/archive', errors)) {
        safeTargetDirs.add('.memory/ve/prompts/archive')
      }
    }
  } else {
    for (const ancestor of VE_TARGET_ANCESTORS) {
      safeTargetDirs.add(ancestor)
    }
    safeTargetDirs.add('.memory/ve/prompts/archive')
  }

  // 1b. Active lock files check (only under verified non-symlink directories)
  const foremanSt = await lstatOrNull(resolveVePath(resolvedRoot, '.memory/foreman'))
  const foremanRootIsDir = foremanSt !== null && !foremanSt.isSymbolicLink() && foremanSt.isDirectory()
  if (veRootIsDir) {
    for (const lockRel of LEGACY_VE_LOCK_PATHS) {
      if ((await lstatOrNull(join(resolvedRoot, lockRel))) !== null) {
        errors.push(`Active VE lock file detected (${lockRel}); stop active VE operations before migrating.`)
      }
    }
    if (safeTargetDirs.has('.memory/ve/lessons')) {
      for (const lockRel of TARGET_LESSONS_LOCK_PATHS) {
        if ((await lstatOrNull(join(resolvedRoot, lockRel))) !== null) {
          errors.push(`Active VE lock file detected (${lockRel}); stop active VE operations before migrating.`)
        }
      }
    }
    if (safeTargetDirs.has('.memory/ve/drafts')) {
      await checkDraftLocksInRoot(resolvedRoot, '.memory/ve/drafts', errors)
    }
  }
  if (foremanRootIsDir) {
    await checkDraftLocksInRoot(resolvedRoot, '.memory/foreman/drafts', errors)
  }

  // 1c. Validate manifest.json & state.json integrity (historical active manifests are allowed)
  await checkChildJsonObjectsInRoot(resolvedRoot, '.memory/DEGRADED_REVIEW', 'manifest.json', 'manifest', errors)
  await checkChildJsonObjectsInRoot(resolvedRoot, '.memory/report', 'manifest.json', 'manifest', errors)
  if (veRootIsDir && safeTargetDirs.has('.memory/ve/runs')) {
    await checkChildJsonObjectsInRoot(resolvedRoot, '.memory/ve/runs', 'manifest.json', 'manifest', errors)
  }
  if (foremanRootIsDir) {
    await checkChildJsonObjectsInRoot(resolvedRoot, '.memory/foreman/drafts', 'state.json', 'draft state', errors)
  }
  if (veRootIsDir && safeTargetDirs.has('.memory/ve/drafts')) {
    await checkChildJsonObjectsInRoot(resolvedRoot, '.memory/ve/drafts', 'state.json', 'draft state', errors)
  }

  // 1d. Unknown entries check in old dedicated directories & collect all file mappings
  const mappings: FileMapping[] = []
  const dsStores: string[] = []
  const legacyIndexSources: string[] = []
  const legacyVeManagedDirs: string[] = []

  // .memory/ve/ in-place reorganization (skip target subdirs, keep unknown non-VE entries)
  if (veRootIsDir) {
    const veEntries = await readSortedDirents(resolveVePath(resolvedRoot, '.memory', 've'))
    for (const entry of veEntries) {
      if (VE_TARGET_SUBDIRS.has(entry.name)) continue
      const isManagedTopEntry =
        VE_WHITELIST_ENTRIES.has(entry.name) || entry.name === '.DS_Store' || entry.name.endsWith('.bak')
      if (!isManagedTopEntry) continue
      const srcRel = `.memory/ve/${entry.name}`
      const kind = classifySafeDirent(entry, srcRel, `Symlink forbidden in .memory/ve/: ${srcRel}`, errors)
      if (entry.name === '.DS_Store') {
        if (kind === 'file') {
          dsStores.push(srcRel)
        } else if (kind === 'dir') {
          errors.push(`Unsupported non-file .DS_Store in .memory/ve/: ${srcRel}`)
        }
      } else if (kind === 'dir') {
        legacyVeManagedDirs.push(srcRel)
        const dstBaseDir = entry.name.endsWith('.bak') ? veLessonsHistoryDirRel() : veLessonsDirRel()
        await collectTreeFiles(resolvedRoot, srcRel, `${dstBaseDir}/${entry.name}`, mappings, dsStores, errors)
      } else if (kind === 'file') {
        const dstBaseDir = entry.name.endsWith('.bak') ? veLessonsHistoryDirRel() : veLessonsDirRel()
        mappings.push({ srcRel, dstRel: `${dstBaseDir}/${entry.name}` })
      }
    }
  }

  // .memory/foreman/ -> .memory/ve/drafts/
  if (foremanSt !== null) {
    if (!foremanRootIsDir) {
      errors.push('Unsafe or non-directory path: .memory/foreman')
    } else {
      const fEntries = await readSortedDirents(resolveVePath(resolvedRoot, '.memory/foreman'))
      for (const entry of fEntries) {
        const srcRel = `.memory/foreman/${entry.name}`
        if (entry.name === '.DS_Store' && !entry.isSymbolicLink() && entry.isFile()) {
          dsStores.push(srcRel)
          continue
        }
        if (entry.name !== 'drafts') {
          errors.push(`Unexpected entry under .memory/foreman/: ${srcRel}`)
          continue
        }
        if (entry.isSymbolicLink() || !entry.isDirectory()) {
          errors.push('Unsafe or non-directory path: .memory/foreman/drafts')
          continue
        }
        const draftEntries = await readSortedDirents(resolveVePath(resolvedRoot, '.memory/foreman/drafts'))
        for (const dEntry of draftEntries) {
          const dSrcRel = `.memory/foreman/drafts/${dEntry.name}`
          if (dEntry.name === '.DS_Store' && !dEntry.isSymbolicLink() && dEntry.isFile()) {
            dsStores.push(dSrcRel)
            continue
          }
          if (dEntry.isSymbolicLink() || !dEntry.isDirectory()) {
            errors.push(`Unexpected non-directory entry under .memory/foreman/drafts/: ${dSrcRel}`)
            continue
          }
          await collectTreeFiles(resolvedRoot, dSrcRel, `${veDraftsDirRel()}/${dEntry.name}`, mappings, dsStores, errors)
        }
      }
    }
  }

  // .memory/prompt/ -> .memory/ve/prompts/
  const promptSt = await lstatOrNull(resolveVePath(resolvedRoot, '.memory/prompt'))
  if (promptSt !== null) {
    if (promptSt.isSymbolicLink() || !promptSt.isDirectory()) {
      errors.push('Unsafe or non-directory path: .memory/prompt')
    } else {
      const pEntries = await readSortedDirents(resolveVePath(resolvedRoot, '.memory/prompt'))
      for (const entry of pEntries) {
        const srcRel = `.memory/prompt/${entry.name}`
        const kind = classifySafeDirent(entry, srcRel, `Symlink forbidden in .memory/prompt/: ${srcRel}`, errors)
        if (kind === null) continue
        if (entry.name === '.DS_Store' && kind === 'file') {
          dsStores.push(srcRel)
          continue
        }
        if (entry.name === 'archive') {
          if (kind !== 'dir') {
            errors.push('Unsafe or non-directory path: .memory/prompt/archive')
          } else {
            await collectTreeFiles(resolvedRoot, srcRel, `${vePromptsDirRel()}/archive`, mappings, dsStores, errors)
          }
        } else if (kind === 'dir') {
          errors.push(`Unexpected subdirectory under .memory/prompt/: ${srcRel}`)
        } else {
          mappings.push({ srcRel, dstRel: `${vePromptsDirRel()}/${entry.name}` })
        }
      }
    }
  }

  // .memory/DEGRADED_REVIEW/ & .memory/report/ -> .memory/ve/runs/
  for (const legacyRunsRoot of ['.memory/DEGRADED_REVIEW', '.memory/report'] as const) {
    const lrSt = await lstatOrNull(resolveVePath(resolvedRoot, legacyRunsRoot))
    if (lrSt === null) continue
    if (lrSt.isSymbolicLink() || !lrSt.isDirectory()) {
      errors.push(`Unsafe or non-directory path: ${legacyRunsRoot}`)
      continue
    }
    const entries = await readSortedDirents(resolveVePath(resolvedRoot, legacyRunsRoot))
    for (const entry of entries) {
      const srcRel = `${legacyRunsRoot}/${entry.name}`
      const kind = classifySafeDirent(entry, srcRel, `Symlink forbidden in ${legacyRunsRoot}/: ${srcRel}`, errors)
      if (kind === null) continue
      if (entry.name === '.DS_Store' && kind === 'file') {
        dsStores.push(srcRel)
        continue
      }
      if (entry.name === 'INDEX.md') {
        if (kind === 'file') {
          legacyIndexSources.push(srcRel)
        } else {
          errors.push(`Unsafe or non-file INDEX.md in ${legacyRunsRoot}/: ${srcRel}`)
        }
        continue
      }
      if (kind === 'dir') {
        await collectTreeFiles(resolvedRoot, srcRel, `${veRunsDirRel()}/${entry.name}`, mappings, dsStores, errors)
      } else {
        mappings.push({ srcRel, dstRel: `${veRunsDirRel()}/${entry.name}` })
      }
    }
  }

  // 1e. Aggregate conflicts by normalized dstRel (prefix type conflicts, ancestor ENOTDIR/symlink, multi-source, and existing-dst)
  const byDst = new Map<string, [string, ...string[]]>()
  for (const m of mappings) {
    const list = byDst.get(m.dstRel)
    if (list === undefined) {
      byDst.set(m.dstRel, [m.srcRel])
    } else {
      list.push(m.srcRel)
    }
  }

  const dstAncestors = new Set<string>()
  for (const dstRel of byDst.keys()) {
    const parts = dstRel.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      dstAncestors.add(parts.slice(0, i).join('/'))
    }
  }

  for (const [dstRel, srcs] of byDst.entries()) {
    if (dstAncestors.has(dstRel)) {
      errors.push(`Destination path prefix type conflict (mapped as both file and ancestor directory): ${dstRel}`)
      continue
    }

    if (!isTargetAncestorSafe(dstRel, safeTargetDirs)) {
      continue
    }

    let ancestorConflict = false
    const parts = dstRel.split('/')
    for (let i = 4; i < parts.length; i += 1) {
      const ancRel = parts.slice(0, i).join('/')
      const ancSt = await lstatOrNull(resolveVePath(resolvedRoot, ancRel))
      if (ancSt !== null && (ancSt.isSymbolicLink() || !ancSt.isDirectory())) {
        errors.push(`Destination ancestor is not a directory (${ancRel}): ${dstRel}`)
        ancestorConflict = true
        break
      }
    }
    if (ancestorConflict) continue

    const dstAbs = resolveVePath(resolvedRoot, dstRel)
    const dstSt = await lstatOrNull(dstAbs)
    if (dstSt !== null && (dstSt.isSymbolicLink() || !dstSt.isFile())) {
      errors.push(`Destination path type conflict (expected regular file): ${dstRel}`)
      continue
    }

    const [firstSrc, ...otherSrcs] = srcs
    const firstHash = { srcRel: firstSrc, hash: await sha256File(resolveVePath(resolvedRoot, firstSrc)) }
    const otherHashes = await Promise.all(otherSrcs.map(async srcRel => ({
      srcRel,
      hash: await sha256File(resolveVePath(resolvedRoot, srcRel)),
    })))
    const srcHashes = [firstHash, ...otherHashes]

    if (dstSt !== null) {
      const dstHash = await sha256File(dstAbs)
      const mismatched = srcHashes.filter(item => item.hash !== dstHash)
      if (mismatched.length > 0) {
        errors.push(
          `Content hash conflict at destination ${dstRel} with source(s): ${mismatched.map(m => m.srcRel).join(', ')}`,
        )
        continue
      }
      for (const item of srcHashes) {
        skippedIdentical.push(`${item.srcRel} == ${dstRel}`)
        plannedOps.push({ kind: 'dedup_remove_source', src: item.srcRel, dst: dstRel })
      }
    } else {
      const mismatched = otherHashes.filter(item => item.hash !== firstHash.hash)
      if (mismatched.length > 0) {
        errors.push(
          `Multi-source content hash conflict mapping to ${dstRel}: ${srcs.join(', ')}`,
        )
        continue
      }
      plannedOps.push({ kind: 'move', src: firstHash.srcRel, dst: dstRel })
      for (const dup of otherHashes) {
        skippedIdentical.push(`${dup.srcRel} == ${firstHash.srcRel} -> ${dstRel}`)
        plannedOps.push({ kind: 'dedup_remove_source', src: dup.srcRel, dst: dstRel })
      }
    }
  }

  for (const ds of dsStores) {
    plannedOps.push({ kind: 'remove_ds_store', src: ds, dst: ds })
  }

  // Compute merged INDEX.md plan if any legacy INDEX.md exists
  const indexDstRel = veRunsIndexRel()
  let mergedIndexContent = ''
  if (legacyIndexSources.length > 0) {
    /* v8 ignore start -- defense-in-depth: INDEX.md entries are intercepted before entering mappings */
    if (dstAncestors.has(indexDstRel) || byDst.has(indexDstRel)) {
      errors.push(
        `Destination path conflict for merged index ${indexDstRel} (collides with mapped file or ancestor directory).`,
      )
    }
    /* v8 ignore stop */
    const indexMap = new Map<string, string>()
    for (const srcRel of legacyIndexSources) {
      parseIndexEntries(await readFile(resolveVePath(resolvedRoot, srcRel), 'utf8'), indexMap)
    }
    let existingText: string | null = null
    if (safeTargetDirs.has('.memory/ve/runs')) {
      const existingIndexSt = await lstatOrNull(resolveVePath(resolvedRoot, indexDstRel))
      if (existingIndexSt !== null) {
        if (existingIndexSt.isSymbolicLink() || !existingIndexSt.isFile()) {
          errors.push(`Unsafe or non-file existing index: ${indexDstRel}`)
        } else {
          existingText = await readFile(resolveVePath(resolvedRoot, indexDstRel), 'utf8')
          parseIndexEntries(existingText, indexMap)
        }
      }
    }
    const body = [...indexMap.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([, line]) => line)
      .join('\n')
    mergedIndexContent = body.length > 0 ? `# VE Runs Index\n\n${body}\n` : '# VE Runs Index\n'
    if (existingText !== mergedIndexContent) {
      plannedOps.push({ kind: 'write_index', dst: indexDstRel })
    }
    for (const srcRel of legacyIndexSources) {
      plannedOps.push({ kind: 'dedup_remove_source', src: srcRel, dst: indexDstRel })
    }
  }

  if (errors.length > 0) {
    return { ok: false, dryRun, changes: 0, plannedOps, skippedIdentical, errors }
  }

  // Check JSON rewrites that would be needed (both pending moves in dryRun and already-in-place)
  const jsonRewriteTargets = new Map<string, string>()
  const inspectJsonRewrites = async (includePendingMoves: boolean): Promise<void> => {
    const draftsRoot = resolveVePath(resolvedRoot, veDraftsDirRel())
    const draftsSt = await lstatOrNull(draftsRoot)
    if (draftsSt !== null && !draftsSt.isSymbolicLink() && draftsSt.isDirectory()) {
      for (const entry of await readSortedDirents(draftsRoot)) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        const stateRel = veDraftStateRel(entry.name)
        const stateAbs = resolveVePath(resolvedRoot, stateRel)
        const st = await lstatOrNull(stateAbs)
        if (st === null || !st.isFile()) continue
        const raw = await readFile(stateAbs, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const { value: nextObj, changed } = rewriteDraftStateObject(parsed)
        if (changed) {
          jsonRewriteTargets.set(stateRel, `${JSON.stringify(nextObj, null, 2)}\n`)
        }
      }
    }
    const runsRoot = resolveVePath(resolvedRoot, veRunsDirRel())
    const runsSt = await lstatOrNull(runsRoot)
    if (runsSt !== null && !runsSt.isSymbolicLink() && runsSt.isDirectory()) {
      for (const entry of await readSortedDirents(runsRoot)) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        const manifestRel = veRunManifestRel(entry.name)
        const manifestAbs = resolveVePath(resolvedRoot, manifestRel)
        const st = await lstatOrNull(manifestAbs)
        if (st === null || !st.isFile()) continue
        const raw = await readFile(manifestAbs, 'utf8')
        const parsed: unknown = JSON.parse(raw)
        const { value: nextObj, changed } = rewriteManifestValue(parsed)
        if (changed) {
          jsonRewriteTargets.set(manifestRel, `${JSON.stringify(nextObj, null, 2)}\n`)
        }
      }
    }
    if (includePendingMoves) {
      for (const op of plannedOps) {
        if (op.kind !== 'move') continue
        if (/^\.memory\/ve\/drafts\/[^/]+\/state\.json$/u.test(op.dst)) {
          const raw = await readFile(resolveVePath(resolvedRoot, op.src), 'utf8')
          const parsed = JSON.parse(raw) as Record<string, unknown>
          const { value: nextObj, changed } = rewriteDraftStateObject(parsed)
          if (changed) {
            jsonRewriteTargets.set(op.dst, `${JSON.stringify(nextObj, null, 2)}\n`)
          }
        } else if (/^\.memory\/ve\/runs\/[^/]+\/manifest\.json$/u.test(op.dst)) {
          const raw = await readFile(resolveVePath(resolvedRoot, op.src), 'utf8')
          const parsed: unknown = JSON.parse(raw)
          const { value: nextObj, changed } = rewriteManifestValue(parsed)
          if (changed) {
            jsonRewriteTargets.set(op.dst, `${JSON.stringify(nextObj, null, 2)}\n`)
          }
        }
      }
    }
  }

  if (dryRun) {
    await inspectJsonRewrites(true)
    for (const dstRel of jsonRewriteTargets.keys()) {
      plannedOps.push({ kind: 'rewrite_json', dst: dstRel })
    }
    return { ok: true, dryRun: true, changes: plannedOps.length, plannedOps, skippedIdentical, errors }
  }

  // Phase 2: Execute moves, dedup removals, JSON rewrites, INDEX.md write, and empty dir cleanup
  let appliedChanges = 0

  for (const op of plannedOps) {
    switch (op.kind) {
      case 'move': {
        const srcAbs = resolveVePath(resolvedRoot, op.src)
        const dstAbs = resolveVePath(resolvedRoot, op.dst)
        await mkdir(dirname(dstAbs), { recursive: true })
        await rename(srcAbs, dstAbs)
        appliedChanges += 1
        break
      }
      case 'dedup_remove_source':
      case 'remove_ds_store': {
        await unlink(resolveVePath(resolvedRoot, op.src))
        appliedChanges += 1
        break
      }
      case 'write_index': {
        const dstAbs = resolveVePath(resolvedRoot, op.dst)
        await mkdir(dirname(dstAbs), { recursive: true })
        await writeFileAtomic(dstAbs, mergedIndexContent, { mode: 0o644 })
        appliedChanges += 1
        break
      }
      /* v8 ignore next 2 -- rewrite_json ops are only appended after Phase 2 executes */
      case 'rewrite_json':
        break
    }
  }

  // Rewrite all state.json & manifest.json files now in .memory/ve/{drafts,runs}/
  await inspectJsonRewrites(false)
  for (const [dstRel, nextRaw] of jsonRewriteTargets.entries()) {
    await writeFileAtomic(resolveVePath(resolvedRoot, dstRel), nextRaw, { mode: 0o644 })
    plannedOps.push({ kind: 'rewrite_json', dst: dstRel })
    appliedChanges += 1
  }

  // Clean up emptied legacy directories (NEVER delete .memory/ve/)
  for (const legacyDir of [
    ...legacyVeManagedDirs,
    '.memory/foreman/drafts',
    '.memory/foreman',
    '.memory/prompt/archive',
    '.memory/prompt',
    '.memory/report',
    '.memory/DEGRADED_REVIEW',
  ]) {
    appliedChanges += await removeEmptyDirIfClean(resolveVePath(resolvedRoot, legacyDir))
  }

  return { ok: true, dryRun: false, changes: appliedChanges, plannedOps, skippedIdentical, errors }
}

function findCurrentLayoutVersion(
  workspaces: readonly { readonly repo_root: string; readonly layout_version?: number }[],
  normalizedRoot: string,
): number | undefined {
  const entry = workspaces.find(item => item.repo_root === normalizedRoot)
  return entry?.layout_version !== undefined && entry.layout_version >= CURRENT_VE_MEMORY_LAYOUT_VERSION
    ? entry.layout_version
    : undefined
}

/**
 * Ensure `repoRoot/.memory/` conforms to {@link CURRENT_VE_MEMORY_LAYOUT_VERSION},
 * using `$VEH_HOME/ve/workspaces.json` for O(1) fast-path skip and the shared
 * `.ve-workspaces` lock for single-flight automatic migration.
 *
 * Clean repositories and already-v2 repositories remain strictly zero-write (no
 * `veDir` or `workspaces.json` creation). Any pre-check failure or unexpected OS
 * error fails closed without writing `layout_version`.
 *
 * @param repoRoot - Repository root path.
 * @param env - Optional environment dictionary (defaults to `process.env`).
 * @param now - Optional timestamp recorded in `workspaces.json` when migrated.
 * @returns Structured layout check / migration result.
 */
export async function ensureRepoMemoryLayout(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<EnsureRepoMemoryLayoutResult> {
  const normalized = resolve(repoRoot)
  const veDir = getGlobalVeDir(env)
  try {
    // Step 1: lock-free fast-path via workspaces.json
    const initialChecked = await readWorkspacesChecked(veDir)
    if (initialChecked.ok) {
      const existingVersion = findCurrentLayoutVersion(initialChecked.value.workspaces, normalized)
      if (existingVersion !== undefined) {
        return { ok: true, status: 'already_current', layoutVersion: existingVersion }
      }
    }

    // Step 2: lock-free zero-write O(1) legacy layout probe
    if (!(await hasLegacyVeMemoryLayout(normalized))) {
      return {
        ok: true,
        status: 'no_legacy_layout',
        layoutVersion: CURRENT_VE_MEMORY_LAYOUT_VERSION,
      }
    }

    // Step 3: single-flight lock -> double-check -> migrate -> mark layout_version
    return await withWorkspacesLock(veDir, async (): Promise<EnsureRepoMemoryLayoutResult> => {
      const rechecked = await readWorkspacesChecked(veDir)
      if (rechecked.ok) {
        const existingVersion = findCurrentLayoutVersion(rechecked.value.workspaces, normalized)
        if (existingVersion !== undefined) {
          return { ok: true, status: 'already_current', layoutVersion: existingVersion }
        }
      }

      const migration = await migrateVeMemoryLayout(normalized)
      if (!migration.ok) {
        return {
          ok: false,
          status: 'blocked',
          errors: migration.errors,
          migration,
        }
      }

      const { warnings } = await upsertWorkspaceEntryUnlocked(veDir, normalized, now, {
        layoutVersion: CURRENT_VE_MEMORY_LAYOUT_VERSION,
      })
      return {
        ok: true,
        status: 'migrated',
        layoutVersion: CURRENT_VE_MEMORY_LAYOUT_VERSION,
        migration,
        ...(warnings.length > 0 ? { warnings } : {}),
      }
    })
  } catch (err) {
    /* v8 ignore start -- non-Error thrown value fallback */
    const message = err instanceof Error ? err.message : String(err)
    /* v8 ignore stop */
    return {
      ok: false,
      status: 'blocked',
      errors: [`Automatic VE layout migration failed: ${message}`],
    }
  }
}
