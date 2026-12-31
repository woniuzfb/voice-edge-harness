/**
 * One-shot, Two-Phase, Fail-Closed, idempotent migration script consolidating
 * repository-local VE workflow directories under `.memory/ve/{lessons,drafts,prompts,runs}/`.
 *
 * Phase 1 performs full read-only pre-checks and planning with zero disk mutations.
 * Phase 2 applies the planned moves, structured JSON path rewrites, deterministic
 * `INDEX.md` merge, and empty-legacy-directory cleanup only when Phase 1 succeeds
 * and `dryRun` is false.
 *
 * @module scripts/migrate-ve-memory-layout
 */

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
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
} from '../packages/host/command-ve/src/ve-paths.ts'

/** Options controlling `migrateVeMemoryLayout`. */
export interface MigrateVeMemoryLayoutOptions {
  /** When true, run Phase 1 pre-checks and return the plan without modifying disk. */
  readonly dryRun?: boolean
}

/** A single planned or applied file migration operation. */
export interface PlannedMigrationOp {
  readonly kind: 'move' | 'dedup_remove_source' | 'rewrite_json' | 'write_index' | 'remove_ds_store'
  readonly src?: string
  readonly dst: string
}

/** Structured result returned by `migrateVeMemoryLayout`. */
export interface MigrateVeMemoryLayoutResult {
  readonly ok: boolean
  readonly dryRun: boolean
  readonly changes: number
  readonly plannedOps: readonly PlannedMigrationOp[]
  readonly skippedIdentical: readonly string[]
  readonly errors: readonly string[]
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
const ACTIVE_LOCK_PATHS = [
  '.memory/ve/.ve-role-lessons.lock',
  '.memory/ve/.ve-queue.lock',
  `${veRoleLessonsLockRel()}.lock`,
  `${veQueueLockRel()}.lock`,
] as const
const SKIPPED_MANIFEST_KEYS = new Set([
  'sha256',
  'summary',
  'impact',
  'compare_protocol_source',
])
const RUN_ID_RE = /\b(\d{4}-\d{2}-\d{2}_\d{4}_[A-Za-z0-9._-]+)\b/u
const OLD_MANAGED_PREFIX_RE = /^\.memory\/(?:report|DEGRADED_REVIEW|prompt|foreman\/drafts)\//u

function getErrCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined
}

type LstatResult =
  | { readonly kind: 'ok'; readonly stat: Stats }
  | { readonly kind: 'enoent' }
  | { readonly kind: 'enotdir' }

async function lstatChecked(absPath: string): Promise<LstatResult> {
  try {
    return { kind: 'ok', stat: await lstat(absPath) }
  } catch (err) {
    const code = getErrCode(err)
    if (code === 'ENOENT') return { kind: 'enoent' }
    if (code === 'ENOTDIR') return { kind: 'enotdir' }
    throw err
  }
}

async function sha256File(absPath: string): Promise<string> {
  const buf = await readFile(absPath)
  return createHash('sha256').update(buf).digest('hex')
}

function rewriteManagedVePath(value: string): string {
  if (!OLD_MANAGED_PREFIX_RE.test(value)) return value
  if (value.startsWith('.memory/report/')) {
    return `${veRunsDirRel()}/${value.slice('.memory/report/'.length)}`
  }
  if (value.startsWith('.memory/DEGRADED_REVIEW/')) {
    return `${veRunsDirRel()}/${value.slice('.memory/DEGRADED_REVIEW/'.length)}`
  }
  if (value.startsWith('.memory/prompt/')) {
    return `${vePromptsDirRel()}/${value.slice('.memory/prompt/'.length)}`
  }
  if (value.startsWith('.memory/foreman/drafts/')) {
    return `${veDraftsDirRel()}/${value.slice('.memory/foreman/drafts/'.length)}`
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
      if (cells.length === 0 || cells.every(c => /^[-:\s]+$/u.test(c))) continue
      let runIdIdx = -1
      let runId = ''
      for (let i = 0; i < cells.length; i += 1) {
        const m = RUN_ID_RE.exec(cells[i] ?? '')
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
  const absDir = join(repoRoot, srcRelDir)
  const res = await lstatChecked(absDir)
  if (res.kind === 'enoent') return
  if (res.kind === 'enotdir') {
    errors.push(`Unsafe or non-directory path (ENOTDIR): ${srcRelDir}`)
    return
  }
  const st = res.stat
  if (st.isSymbolicLink() || !st.isDirectory()) {
    errors.push(`Unsafe or non-directory path: ${srcRelDir}`)
    return
  }
  const entries = (await readdir(absDir)).sort()
  for (const entry of entries) {
    const childSrcRel = `${srcRelDir}/${entry}`
    const childDstRel = `${dstRelDir}/${entry}`
    const childAbs = join(repoRoot, childSrcRel)
    const childRes = await lstatChecked(childAbs)
    if (childRes.kind === 'enoent') continue
    if (childRes.kind === 'enotdir') {
      errors.push(`Unsafe or non-directory path (ENOTDIR): ${childSrcRel}`)
      continue
    }
    const childSt = childRes.stat
    if (childSt.isSymbolicLink()) {
      errors.push(`Symlink forbidden in migration tree: ${childSrcRel}`)
      continue
    }
    if (childSt.isDirectory()) {
      await collectTreeFiles(repoRoot, childSrcRel, childDstRel, mappings, dsStores, errors)
    } else if (childSt.isFile()) {
      if (entry === '.DS_Store') {
        dsStores.push(childSrcRel)
      } else {
        mappings.push({ srcRel: childSrcRel, dstRel: childDstRel })
      }
    } else {
      errors.push(`Unsupported special filesystem node: ${childSrcRel}`)
    }
  }
}

async function validateExistingTreeSafety(
  repoRoot: string,
  relDir: string,
  errors: string[],
): Promise<void> {
  const absDir = join(repoRoot, relDir)
  const res = await lstatChecked(absDir)
  if (res.kind === 'enoent') return
  if (res.kind === 'enotdir') {
    errors.push(`Unsafe or non-directory target ancestor (ENOTDIR): ${relDir}`)
    return
  }
  const st = res.stat
  if (st.isSymbolicLink() || !st.isDirectory()) {
    errors.push(`Unsafe or non-directory target ancestor: ${relDir}`)
    return
  }
  const entries = (await readdir(absDir)).sort()
  for (const entry of entries) {
    const childRel = `${relDir}/${entry}`
    const childRes = await lstatChecked(join(repoRoot, childRel))
    if (childRes.kind === 'enoent') continue
    if (childRes.kind === 'enotdir') {
      errors.push(`Unsafe or non-directory target path (ENOTDIR): ${childRel}`)
      continue
    }
    const childSt = childRes.stat
    if (childSt.isSymbolicLink()) {
      errors.push(`Symlink forbidden in target tree: ${childRel}`)
    } else if (childSt.isDirectory()) {
      await validateExistingTreeSafety(repoRoot, childRel, errors)
    } else if (!childSt.isFile()) {
      errors.push(`Unsupported special filesystem node in target tree: ${childRel}`)
    }
  }
}

async function checkManifestsInRoot(
  repoRoot: string,
  runsParentRel: string,
  activeManifests: string[],
  errors: string[],
): Promise<void> {
  const absParent = join(repoRoot, runsParentRel)
  const res = await lstatChecked(absParent)
  if (res.kind !== 'ok' || res.stat.isSymbolicLink() || !res.stat.isDirectory()) return
  const entries = (await readdir(absParent)).sort()
  for (const entry of entries) {
    const runDirRel = `${runsParentRel}/${entry}`
    const runDirRes = await lstatChecked(join(repoRoot, runDirRel))
    if (runDirRes.kind !== 'ok' || runDirRes.stat.isSymbolicLink() || !runDirRes.stat.isDirectory()) continue
    const manifestRel = `${runDirRel}/manifest.json`
    const manifestAbs = join(repoRoot, manifestRel)
    const mstRes = await lstatChecked(manifestAbs)
    if (mstRes.kind === 'enoent') continue
    if (mstRes.kind === 'enotdir') {
      errors.push(`Unsafe or non-file manifest (ENOTDIR): ${manifestRel}`)
      continue
    }
    const mst = mstRes.stat
    if (mst.isSymbolicLink() || !mst.isFile()) {
      errors.push(`Unsafe or non-file manifest: ${manifestRel}`)
      continue
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(manifestAbs, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        errors.push(`Corrupted manifest JSON (not an object): ${manifestRel}`)
        continue
      }
      if ('lifecycle_state' in parsed && parsed.lifecycle_state === 'active') {
        activeManifests.push(manifestRel)
      }
    } catch {
      errors.push(`Corrupted manifest JSON: ${manifestRel}`)
    }
  }
}

async function checkDraftStatesInRoot(
  repoRoot: string,
  draftsParentRel: string,
  errors: string[],
): Promise<void> {
  const absParent = join(repoRoot, draftsParentRel)
  const res = await lstatChecked(absParent)
  if (res.kind !== 'ok' || res.stat.isSymbolicLink() || !res.stat.isDirectory()) return
  const entries = (await readdir(absParent)).sort()
  for (const entry of entries) {
    const draftDirRel = `${draftsParentRel}/${entry}`
    const draftDirRes = await lstatChecked(join(repoRoot, draftDirRel))
    if (draftDirRes.kind !== 'ok' || draftDirRes.stat.isSymbolicLink() || !draftDirRes.stat.isDirectory()) continue
    const stateRel = `${draftDirRel}/state.json`
    const stateAbs = join(repoRoot, stateRel)
    const sstRes = await lstatChecked(stateAbs)
    if (sstRes.kind === 'enoent') continue
    if (sstRes.kind === 'enotdir') {
      errors.push(`Unsafe or non-file draft state (ENOTDIR): ${stateRel}`)
      continue
    }
    const sst = sstRes.stat
    if (sst.isSymbolicLink() || !sst.isFile()) {
      errors.push(`Unsafe or non-file draft state: ${stateRel}`)
      continue
    }
    try {
      const parsed: unknown = JSON.parse(await readFile(stateAbs, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        errors.push(`Corrupted draft state JSON (not an object): ${stateRel}`)
      }
    } catch {
      errors.push(`Corrupted draft state JSON: ${stateRel}`)
    }
  }
}

async function checkDraftLocksInRoot(
  repoRoot: string,
  draftsParentRel: string,
  errors: string[],
): Promise<void> {
  const absParent = join(repoRoot, draftsParentRel)
  const res = await lstatChecked(absParent)
  if (res.kind !== 'ok' || res.stat.isSymbolicLink() || !res.stat.isDirectory()) return
  const entries = (await readdir(absParent)).sort()
  for (const entry of entries) {
    const childRel = `${draftsParentRel}/${entry}`
    const childAbs = join(repoRoot, childRel)
    const childRes = await lstatChecked(childAbs)
    if (childRes.kind !== 'ok') continue
    if (entry.endsWith('.lock')) {
      errors.push(`Active VE draft lock file detected (${childRel}); stop active VE operations before migrating.`)
      continue
    }
    if (!childRes.stat.isSymbolicLink() && childRes.stat.isDirectory()) {
      await checkDraftLocksInRoot(repoRoot, childRel, errors)
    }
  }
}

async function removeEmptyDirIfClean(absDir: string): Promise<void> {
  const res = await lstatChecked(absDir)
  if (res.kind !== 'ok' || res.stat.isSymbolicLink() || !res.stat.isDirectory()) return
  const entries = await readdir(absDir)
  for (const entry of entries) {
    const childAbs = join(absDir, entry)
    const childRes = await lstatChecked(childAbs)
    if (childRes.kind === 'ok' && !childRes.stat.isSymbolicLink() && childRes.stat.isDirectory()) {
      await removeEmptyDirIfClean(childAbs)
    } else if (
      entry === '.DS_Store' &&
      childRes.kind === 'ok' &&
      !childRes.stat.isSymbolicLink() &&
      childRes.stat.isFile()
    ) {
      await unlink(childAbs)
    }
  }
  const remaining = await readdir(absDir)
  if (remaining.length === 0) {
    await rmdir(absDir)
  }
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

  // 1a. Validate .memory/ve root & target ancestor directories
  const veRes = await lstatChecked(join(resolvedRoot, '.memory/ve'))
  const veSt = veRes.kind === 'ok' ? veRes.stat : null
  if (veRes.kind === 'enotdir' || (veSt !== null && (veSt.isSymbolicLink() || !veSt.isDirectory()))) {
    errors.push('Unsafe or non-directory .memory/ve root.')
  }
  for (const ancestor of [
    '.memory/ve/lessons',
    '.memory/ve/drafts',
    '.memory/ve/prompts',
    '.memory/ve/prompts/archive',
    '.memory/ve/runs',
  ]) {
    await validateExistingTreeSafety(resolvedRoot, ancestor, errors)
  }

  // 1b. Active lock files check (including recursive *.lock / .draft.lock under draft roots)
  for (const lockRel of ACTIVE_LOCK_PATHS) {
    const lockRes = await lstatChecked(join(resolvedRoot, lockRel))
    if (lockRes.kind === 'ok') {
      errors.push(`Active VE lock file detected (${lockRel}); stop active VE operations before migrating.`)
    }
  }
  await checkDraftLocksInRoot(resolvedRoot, '.memory/foreman/drafts', errors)
  await checkDraftLocksInRoot(resolvedRoot, '.memory/ve/drafts', errors)

  // 1c. Maintenance window check (active / corrupted manifests) & state.json validity
  const activeManifests: string[] = []
  await checkManifestsInRoot(resolvedRoot, '.memory/DEGRADED_REVIEW', activeManifests, errors)
  await checkManifestsInRoot(resolvedRoot, '.memory/report', activeManifests, errors)
  await checkManifestsInRoot(resolvedRoot, '.memory/ve/runs', activeManifests, errors)
  if (activeManifests.length > 0) {
    errors.push(
      `Active VE run manifest(s) block migration (finalize or archive before migrating): ${activeManifests.join(', ')}`,
    )
  }
  await checkDraftStatesInRoot(resolvedRoot, '.memory/foreman/drafts', errors)
  await checkDraftStatesInRoot(resolvedRoot, '.memory/ve/drafts', errors)

  // 1d. Unknown entries check in old dedicated directories & collect all file mappings
  const mappings: FileMapping[] = []
  const dsStores: string[] = []
  const legacyIndexSources: string[] = []
  const legacyVeManagedDirs: string[] = []

  // .memory/ve/ in-place reorganization (skip target subdirs, keep unknown non-VE entries)
  if (veSt !== null && !veSt.isSymbolicLink() && veSt.isDirectory()) {
    const veEntries = (await readdir(resolveVePath(resolvedRoot, '.memory', 've'))).sort()
    for (const entry of veEntries) {
      if (VE_TARGET_SUBDIRS.has(entry)) continue
      const srcRel = `.memory/ve/${entry}`
      const stRes = await lstatChecked(resolveVePath(resolvedRoot, srcRel))
      if (stRes.kind === 'enoent') continue
      if (stRes.kind === 'enotdir') {
        errors.push(`Unsafe or non-directory path (ENOTDIR): ${srcRel}`)
        continue
      }
      const st = stRes.stat
      const isManagedTopEntry =
        VE_WHITELIST_ENTRIES.has(entry) || entry === '.DS_Store' || entry.endsWith('.bak')
      if (!isManagedTopEntry) continue
      if (st.isSymbolicLink()) {
        errors.push(`Symlink forbidden in .memory/ve/: ${srcRel}`)
      } else if (entry === '.DS_Store') {
        if (st.isFile()) {
          dsStores.push(srcRel)
        } else {
          errors.push(`Unsupported non-file .DS_Store in .memory/ve/: ${srcRel}`)
        }
      } else if (st.isDirectory()) {
        legacyVeManagedDirs.push(srcRel)
        const dstBaseDir = entry.endsWith('.bak') ? veLessonsHistoryDirRel() : veLessonsDirRel()
        await collectTreeFiles(resolvedRoot, srcRel, `${dstBaseDir}/${entry}`, mappings, dsStores, errors)
      } else if (st.isFile()) {
        const dstBaseDir = entry.endsWith('.bak') ? veLessonsHistoryDirRel() : veLessonsDirRel()
        mappings.push({ srcRel, dstRel: `${dstBaseDir}/${entry}` })
      } else {
        errors.push(`Unsupported special filesystem node: ${srcRel}`)
      }
    }
  }

  // .memory/foreman/ -> .memory/ve/drafts/
  const foremanRes = await lstatChecked(resolveVePath(resolvedRoot, '.memory/foreman'))
  if (foremanRes.kind === 'enotdir') {
    errors.push('Unsafe or non-directory path (ENOTDIR): .memory/foreman')
  } else if (foremanRes.kind === 'ok') {
    const foremanSt = foremanRes.stat
    if (foremanSt.isSymbolicLink() || !foremanSt.isDirectory()) {
      errors.push('Unsafe or non-directory path: .memory/foreman')
    } else {
      const fEntries = (await readdir(resolveVePath(resolvedRoot, '.memory/foreman'))).sort()
      for (const entry of fEntries) {
        const srcRel = `.memory/foreman/${entry}`
        const stRes = await lstatChecked(resolveVePath(resolvedRoot, srcRel))
        if (stRes.kind === 'enoent') continue
        if (stRes.kind === 'enotdir') {
          errors.push(`Unsafe or non-directory path (ENOTDIR): ${srcRel}`)
          continue
        }
        const st = stRes.stat
        if (entry === '.DS_Store' && !st.isSymbolicLink() && st.isFile()) {
          dsStores.push(srcRel)
          continue
        }
        if (entry !== 'drafts') {
          errors.push(`Unexpected entry under .memory/foreman/: ${srcRel}`)
          continue
        }
        if (st.isSymbolicLink() || !st.isDirectory()) {
          errors.push('Unsafe or non-directory path: .memory/foreman/drafts')
          continue
        }
        const draftEntries = (await readdir(resolveVePath(resolvedRoot, '.memory/foreman/drafts'))).sort()
        for (const dEntry of draftEntries) {
          const dSrcRel = `.memory/foreman/drafts/${dEntry}`
          const dStRes = await lstatChecked(resolveVePath(resolvedRoot, dSrcRel))
          if (dStRes.kind === 'enoent') continue
          if (dStRes.kind === 'enotdir') {
            errors.push(`Unsafe or non-directory path (ENOTDIR): ${dSrcRel}`)
            continue
          }
          const dSt = dStRes.stat
          if (dEntry === '.DS_Store' && !dSt.isSymbolicLink() && dSt.isFile()) {
            dsStores.push(dSrcRel)
            continue
          }
          if (dSt.isSymbolicLink() || !dSt.isDirectory()) {
            errors.push(`Unexpected non-directory entry under .memory/foreman/drafts/: ${dSrcRel}`)
            continue
          }
          await collectTreeFiles(resolvedRoot, dSrcRel, `${veDraftsDirRel()}/${dEntry}`, mappings, dsStores, errors)
        }
      }
    }
  }

  // .memory/prompt/ -> .memory/ve/prompts/
  const promptRes = await lstatChecked(resolveVePath(resolvedRoot, '.memory/prompt'))
  if (promptRes.kind === 'enotdir') {
    errors.push('Unsafe or non-directory path (ENOTDIR): .memory/prompt')
  } else if (promptRes.kind === 'ok') {
    const promptSt = promptRes.stat
    if (promptSt.isSymbolicLink() || !promptSt.isDirectory()) {
      errors.push('Unsafe or non-directory path: .memory/prompt')
    } else {
      const pEntries = (await readdir(resolveVePath(resolvedRoot, '.memory/prompt'))).sort()
      for (const entry of pEntries) {
        const srcRel = `.memory/prompt/${entry}`
        const stRes = await lstatChecked(resolveVePath(resolvedRoot, srcRel))
        if (stRes.kind === 'enoent') continue
        if (stRes.kind === 'enotdir') {
          errors.push(`Unsafe or non-directory path (ENOTDIR): ${srcRel}`)
          continue
        }
        const st = stRes.stat
        if (st.isSymbolicLink()) {
          errors.push(`Symlink forbidden in .memory/prompt/: ${srcRel}`)
          continue
        }
        if (entry === '.DS_Store' && st.isFile()) {
          dsStores.push(srcRel)
          continue
        }
        if (entry === 'archive') {
          if (!st.isDirectory()) {
            errors.push('Unsafe or non-directory path: .memory/prompt/archive')
          } else {
            await collectTreeFiles(resolvedRoot, srcRel, `${vePromptsDirRel()}/archive`, mappings, dsStores, errors)
          }
        } else if (st.isDirectory()) {
          errors.push(`Unexpected subdirectory under .memory/prompt/: ${srcRel}`)
        } else if (st.isFile()) {
          mappings.push({ srcRel, dstRel: `${vePromptsDirRel()}/${entry}` })
        } else {
          errors.push(`Unsupported special filesystem node: ${srcRel}`)
        }
      }
    }
  }

  // .memory/DEGRADED_REVIEW/ & .memory/report/ -> .memory/ve/runs/
  for (const legacyRunsRoot of ['.memory/DEGRADED_REVIEW', '.memory/report'] as const) {
    const lrRes = await lstatChecked(resolveVePath(resolvedRoot, legacyRunsRoot))
    if (lrRes.kind === 'enoent') continue
    if (lrRes.kind === 'enotdir') {
      errors.push(`Unsafe or non-directory path (ENOTDIR): ${legacyRunsRoot}`)
      continue
    }
    const lrSt = lrRes.stat
    if (lrSt.isSymbolicLink() || !lrSt.isDirectory()) {
      errors.push(`Unsafe or non-directory path: ${legacyRunsRoot}`)
      continue
    }
    const entries = (await readdir(resolveVePath(resolvedRoot, legacyRunsRoot))).sort()
    for (const entry of entries) {
      const srcRel = `${legacyRunsRoot}/${entry}`
      const stRes = await lstatChecked(resolveVePath(resolvedRoot, srcRel))
      if (stRes.kind === 'enoent') continue
      if (stRes.kind === 'enotdir') {
        errors.push(`Unsafe or non-directory path (ENOTDIR): ${srcRel}`)
        continue
      }
      const st = stRes.stat
      if (st.isSymbolicLink()) {
        errors.push(`Symlink forbidden in ${legacyRunsRoot}/: ${srcRel}`)
        continue
      }
      if (entry === '.DS_Store' && st.isFile()) {
        dsStores.push(srcRel)
        continue
      }
      if (entry === 'INDEX.md') {
        if (st.isFile()) {
          legacyIndexSources.push(srcRel)
        } else {
          errors.push(`Unsafe or non-file INDEX.md in ${legacyRunsRoot}/: ${srcRel}`)
        }
        continue
      }
      if (st.isDirectory()) {
        await collectTreeFiles(resolvedRoot, srcRel, `${veRunsDirRel()}/${entry}`, mappings, dsStores, errors)
      } else if (st.isFile()) {
        mappings.push({ srcRel, dstRel: `${veRunsDirRel()}/${entry}` })
      } else {
        errors.push(`Unsupported special filesystem node: ${srcRel}`)
      }
    }
  }

  // 1e. Aggregate conflicts by normalized dstRel (prefix type conflicts, ancestor ENOTDIR/symlink, multi-source, and existing-dst)
  const byDst = new Map<string, string[]>()
  for (const m of mappings) {
    const list = byDst.get(m.dstRel) ?? []
    list.push(m.srcRel)
    byDst.set(m.dstRel, list)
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

    let ancestorConflict = false
    const parts = dstRel.split('/')
    for (let i = 4; i < parts.length; i += 1) {
      const ancRel = parts.slice(0, i).join('/')
      const ancRes = await lstatChecked(resolveVePath(resolvedRoot, ancRel))
      if (ancRes.kind === 'enotdir') {
        errors.push(`Destination ancestor is not a directory (ENOTDIR): ${dstRel}`)
        ancestorConflict = true
        break
      }
      if (ancRes.kind === 'ok' && (ancRes.stat.isSymbolicLink() || !ancRes.stat.isDirectory())) {
        errors.push(`Destination ancestor is not a directory (${ancRel}): ${dstRel}`)
        ancestorConflict = true
        break
      }
    }
    if (ancestorConflict) continue

    const dstAbs = resolveVePath(resolvedRoot, dstRel)
    const dstCheck = await lstatChecked(dstAbs)
    if (dstCheck.kind === 'enotdir') {
      errors.push(`Destination ancestor is not a directory (ENOTDIR): ${dstRel}`)
      continue
    }
    const dstSt = dstCheck.kind === 'ok' ? dstCheck.stat : null
    if (dstSt !== null && (dstSt.isSymbolicLink() || !dstSt.isFile())) {
      errors.push(`Destination path type conflict (expected regular file): ${dstRel}`)
      continue
    }

    const srcHashes = await Promise.all(srcs.map(async srcRel => ({
      srcRel,
      hash: await sha256File(resolveVePath(resolvedRoot, srcRel)),
    })))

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
      const first = srcHashes[0]
      if (first === undefined) continue
      const mismatched = srcHashes.slice(1).filter(item => item.hash !== first.hash)
      if (mismatched.length > 0) {
        errors.push(
          `Multi-source content hash conflict mapping to ${dstRel}: ${srcs.join(', ')}`,
        )
        continue
      }
      plannedOps.push({ kind: 'move', src: first.srcRel, dst: dstRel })
      for (const dup of srcHashes.slice(1)) {
        skippedIdentical.push(`${dup.srcRel} == ${first.srcRel} -> ${dstRel}`)
        plannedOps.push({ kind: 'dedup_remove_source', src: dup.srcRel, dst: dstRel })
      }
    }
  }

  for (const ds of dsStores) {
    plannedOps.push({ kind: 'remove_ds_store', src: ds, dst: ds })
  }

  // Compute merged INDEX.md plan if any legacy INDEX.md exists
  const indexDstRel = veRunsIndexRel()
  let mergedIndexContent: string | null = null
  if (legacyIndexSources.length > 0) {
    if (dstAncestors.has(indexDstRel) || byDst.has(indexDstRel)) {
      errors.push(
        `Destination path conflict for merged index ${indexDstRel} (collides with mapped file or ancestor directory).`,
      )
    }
    const indexMap = new Map<string, string>()
    for (const srcRel of legacyIndexSources) {
      parseIndexEntries(await readFile(resolveVePath(resolvedRoot, srcRel), 'utf8'), indexMap)
    }
    const existingIndexCheck = await lstatChecked(resolveVePath(resolvedRoot, indexDstRel))
    const existingIndexSt = existingIndexCheck.kind === 'ok' ? existingIndexCheck.stat : null
    if (existingIndexCheck.kind === 'enotdir') {
      errors.push(`Destination ancestor is not a directory (ENOTDIR): ${indexDstRel}`)
    } else if (existingIndexSt !== null) {
      if (existingIndexSt.isSymbolicLink() || !existingIndexSt.isFile()) {
        errors.push(`Unsafe or non-file existing index: ${indexDstRel}`)
      } else {
        parseIndexEntries(await readFile(resolveVePath(resolvedRoot, indexDstRel), 'utf8'), indexMap)
      }
    }
    const sortedIds = [...indexMap.keys()].sort((a, b) => b.localeCompare(a))
    const body = sortedIds.map(id => indexMap.get(id)).filter((v): v is string => v !== undefined).join('\n')
    mergedIndexContent = body.length > 0 ? `# VE Runs Index\n\n${body}\n` : '# VE Runs Index\n'
    const existingText = existingIndexSt !== null && existingIndexSt.isFile()
      ? await readFile(resolveVePath(resolvedRoot, indexDstRel), 'utf8')
      : null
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
    const draftsRes = await lstatChecked(draftsRoot)
    if (draftsRes.kind === 'ok' && !draftsRes.stat.isSymbolicLink() && draftsRes.stat.isDirectory()) {
      for (const entry of (await readdir(draftsRoot)).sort()) {
        const entryRes = await lstatChecked(join(draftsRoot, entry))
        if (entryRes.kind !== 'ok' || entryRes.stat.isSymbolicLink() || !entryRes.stat.isDirectory()) continue
        const stateRel = veDraftStateRel(entry)
        const stateAbs = resolveVePath(resolvedRoot, stateRel)
        const stRes = await lstatChecked(stateAbs)
        if (stRes.kind !== 'ok' || !stRes.stat.isFile()) continue
        const raw = await readFile(stateAbs, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const { value: nextObj, changed } = rewriteDraftStateObject(parsed)
        if (changed) {
          jsonRewriteTargets.set(stateRel, `${JSON.stringify(nextObj, null, 2)}\n`)
        }
      }
    }
    const runsRoot = resolveVePath(resolvedRoot, veRunsDirRel())
    const runsRes = await lstatChecked(runsRoot)
    if (runsRes.kind === 'ok' && !runsRes.stat.isSymbolicLink() && runsRes.stat.isDirectory()) {
      for (const entry of (await readdir(runsRoot)).sort()) {
        const entryRes = await lstatChecked(join(runsRoot, entry))
        if (entryRes.kind !== 'ok' || entryRes.stat.isSymbolicLink() || !entryRes.stat.isDirectory()) continue
        const manifestRel = veRunManifestRel(entry)
        const manifestAbs = resolveVePath(resolvedRoot, manifestRel)
        const stRes = await lstatChecked(manifestAbs)
        if (stRes.kind !== 'ok' || !stRes.stat.isFile()) continue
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
        if (op.kind !== 'move' || op.src === undefined) continue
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
    if (op.kind === 'move' && op.src !== undefined) {
      const srcAbs = resolveVePath(resolvedRoot, op.src)
      const dstAbs = resolveVePath(resolvedRoot, op.dst)
      await mkdir(dirname(dstAbs), { recursive: true })
      await rename(srcAbs, dstAbs)
      appliedChanges += 1
    } else if ((op.kind === 'dedup_remove_source' || op.kind === 'remove_ds_store') && op.src !== undefined) {
      await unlink(resolveVePath(resolvedRoot, op.src))
      appliedChanges += 1
    } else if (op.kind === 'write_index' && mergedIndexContent !== null) {
      const dstAbs = resolveVePath(resolvedRoot, op.dst)
      await mkdir(dirname(dstAbs), { recursive: true })
      await writeFileAtomic(dstAbs, mergedIndexContent, { mode: 0o644 })
      appliedChanges += 1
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
    await removeEmptyDirIfClean(resolveVePath(resolvedRoot, legacyDir))
  }

  return { ok: true, dryRun: false, changes: appliedChanges, plannedOps, skippedIdentical, errors }
}

const isMainModule =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isMainModule) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const repoArg = args.find(a => !a.startsWith('--')) ?? process.cwd()
  const result = await migrateVeMemoryLayout(repoArg, { dryRun })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (!result.ok) {
    process.exitCode = 1
  }
}
