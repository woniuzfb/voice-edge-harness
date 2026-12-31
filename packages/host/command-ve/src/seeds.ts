/**
 * Lossless seed initialization and version migration with `meta.json` tracking
 * (auto-upgrading unmodified official seeds including `CONSTITUTION.md`, and
 * preserving user edits via `.seed-vX.Y.Z.md` sidecars).
 *
 * @module @deepseek-ai/dsh-command-ve/seeds
 */

import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { constants, existsSync, readFileSync } from 'node:fs'
import { lstat, mkdir, open, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolvePackageRoot } from './asset-root.ts'
import { sha256Hex } from './path-safety.ts'
import { parseJsonSafe, validateSeedMetaFile } from './schemas.ts'
import type {
  RepoRoleLessonsReport,
  RoleLessonRole,
  RoleLessonsReadResult,
  SeedMetaFile,
  SeedUpgradeAction,
  SeedUpgradeReport,
} from './types.ts'
import {
  resolveVePath,
  VE_LESSONS_DIR_SEGMENTS,
  VE_LESSONS_ROLES_DIR_SEGMENTS,
  VE_ROOT_SEGMENTS,
  veRoleLessonsLockRel,
  veRoleLessonsRel,
  veSharedLessonsRel,
} from './ve-paths.ts'

/** Current bundled seed specification version. */
export const SEED_VERSION = '2.38.0'

/**
 * Human-exclusive safety constitution filename (agents must never modify it;
 * Host `ensureSeeds` auto-upgrades only unmodified official copies).
 */
export const CONSTITUTION_FILE = 'CONSTITUTION.md'

/**
 * Legacy bundled `CONSTITUTION.md` SHA-256 hashes from releases prior to tracking
 * `CONSTITUTION.md` in `meta.json`, allowing untouched legacy installs to upgrade in place.
 */
const LEGACY_BUNDLED_CONSTITUTION_HASHES: ReadonlySet<string> = new Set([
  'e7dfb632a9f16a53e5660e9945b94477bd4886e3736271a6cbb8731d49aecd97',
  'c4baa4ede82249a4bce0c0dda0168008ced57ef9161d74ad5389b70b8713c428',
])

/** Ordered list of all bundled seed files relative to `src/seeds/`. */
export const SEED_FILES: readonly string[] = [
  CONSTITUTION_FILE,
  '00-kickoff.md',
  '01-prompt-spec.md',
  '02-team-workflow.md',
  '03-lessons.md',
  '04-compare-backprop.md',
  'ARCHIVE.md',
  'templates/team-task-prompt.template.md',
  'templates/compare-team-vs-degraded.template.md',
  'templates/prompt-audit-team.template.md',
]

/** Ordered list of Layer 2 repo-local autonomous lesson roles. */
export const ROLE_LESSON_ROLES: readonly RoleLessonRole[] = [
  'foreman',
  'impl-lead',
  'audit-lead',
] as const

/** Ordered list of Layer 2 repo-local role lesson seed files relative to `src/seeds/`. */
export const ROLE_LESSON_SEED_FILES: readonly string[] = [
  'roles/foreman/lessons.md',
  'roles/foreman/ARCHIVE.md',
  'roles/impl-lead/lessons.md',
  'roles/impl-lead/ARCHIVE.md',
  'roles/audit-lead/lessons.md',
  'roles/audit-lead/ARCHIVE.md',
] as const

/**
 * Load a bundled seed file from `src/seeds/` using the dual-mode package root resolver.
 *
 * @param relPath - Seed file path relative to `src/seeds/`.
 * @param startUrl - Optional module URL for package root discovery.
 * @returns UTF-8 content of the bundled seed file.
 */
export function loadBundledSeed(relPath: string, startUrl?: string): string {
  const pkgRoot = resolvePackageRoot(startUrl)
  return readFileSync(join(pkgRoot, 'src/seeds', relPath), 'utf8')
}

/**
 * Build the sidecar filename for a seed file that cannot be auto-upgraded in place.
 *
 * @param relPath - Relative seed filename (e.g. `CONSTITUTION.md` or `01-prompt-spec.md`).
 * @param seedVersion - Target seed version string (e.g. `2.2.0`).
 * @returns Sidecar relative path ending in `.seed-v<version>.md`.
 */
export function sidecarFilename(relPath: string, seedVersion: string): string {
  const suffix = `.seed-v${seedVersion}.md`
  if (relPath.endsWith('.md')) {
    return `${relPath.slice(0, -3)}${suffix}`
  }
  return `${relPath}${suffix}`
}

/**
 * Read existing `meta.json` if present and valid; returns `null` when absent or unreadable.
 *
 * @param targetDir - Seed root directory.
 * @returns Parsed `SeedMetaFile` or `null`.
 */
export async function readSeedMeta(targetDir: string): Promise<SeedMetaFile | null> {
  const metaPath = join(targetDir, 'meta.json')
  if (!existsSync(metaPath)) return null
  const raw = await readFile(metaPath, 'utf8')
  const parsed = parseJsonSafe(raw, metaPath)
  if (!parsed.ok) return null
  const validated = validateSeedMetaFile(parsed.value, metaPath)
  return validated.ok ? validated.value : null
}

/**
 * Initialize or losslessly upgrade seed files in `targetDir` under a writer lock.
 *
 * Rules:
 * - Ensures parent lock directory exists before calling `withFileLock`.
 * - Missing files are created atomically and recorded in `meta.json`.
 * - Unmodified seeds (including `CONSTITUTION.md`) matching `meta.json` origin hash —
 *   or matching a legacy pre-tracking official `CONSTITUTION.md` hash when absent from
 *   `meta.json` — auto-upgrade in place.
 * - User-modified seeds (including customized `CONSTITUTION.md`) are preserved untouched;
 *   the new official version is written to `<name>.seed-vX.Y.Z.md`.
 *
 * @param targetDir - Target directory for global (`$VEH_HOME/ve`) or repo-local (`.memory/ve`) seeds.
 * @param options - Optional version override, content overrides (for testing), or package root start URL.
 * @returns Per-file upgrade summary and generated sidecar paths.
 */
export async function ensureSeeds(
  targetDir: string,
  options?: {
    readonly seedVersion?: string
    readonly seedOverrides?: Readonly<Record<string, string>>
    readonly startUrl?: string
  },
): Promise<SeedUpgradeReport> {
  const seedVersion = options?.seedVersion ?? SEED_VERSION
  const lockTarget = join(targetDir, '.ve-seeds')
  await mkdir(dirname(lockTarget), { recursive: true })

  return withFileLock(lockTarget, async () => {
    const existingMeta = await readSeedMeta(targetDir)
    const actions: Record<string, SeedUpgradeAction> = {}
    const sidecars: string[] = []
    const nextMetaFiles: Record<string, string> = {}

    for (const relPath of SEED_FILES) {
      const bundledContent = options?.seedOverrides?.[relPath] ?? loadBundledSeed(relPath, options?.startUrl)
      const bundledHash = sha256Hex(bundledContent)
      const destPath = join(targetDir, relPath)

      if (!existsSync(destPath)) {
        await writeFileAtomic(destPath, bundledContent, { mode: 0o600 })
        actions[relPath] = 'created'
        nextMetaFiles[relPath] = bundledHash
        continue
      }

      const currentContent = await readFile(destPath, 'utf8')
      const currentHash = sha256Hex(currentContent)
      if (currentHash === bundledHash) {
        actions[relPath] = 'unchanged'
        nextMetaFiles[relPath] = bundledHash
        continue
      }

      const originHash = existingMeta?.files[relPath]
      const isUntouchedLegacyConstitution = (
        relPath === CONSTITUTION_FILE
        && originHash === undefined
        && LEGACY_BUNDLED_CONSTITUTION_HASHES.has(currentHash)
      )
      if ((originHash !== undefined && currentHash === originHash) || isUntouchedLegacyConstitution) {
        await writeFileAtomic(destPath, bundledContent, { mode: 0o600 })
        actions[relPath] = 'upgraded'
        nextMetaFiles[relPath] = bundledHash
      } else {
        const sidecarRel = sidecarFilename(relPath, seedVersion)
        await writeFileAtomic(join(targetDir, sidecarRel), bundledContent, { mode: 0o600 })
        actions[relPath] = 'sidecar'
        sidecars.push(sidecarRel)
        if (originHash !== undefined) {
          nextMetaFiles[relPath] = originHash
        }
      }
    }

    const nextMeta: SeedMetaFile = {
      schema_version: 2,
      seed_version: seedVersion,
      files: nextMetaFiles,
    }
    await writeFileAtomic(join(targetDir, 'meta.json'), `${JSON.stringify(nextMeta, null, 2)}\n`, { mode: 0o600 })

    return {
      seedVersion,
      targetDir,
      actions,
      sidecars,
    }
  })
}

async function ensureSafeDirectory(dirPath: string): Promise<void> {
  try {
    await mkdir(dirPath, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
  }
  const stats = await lstat(dirPath)
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Unsafe or non-directory path: ${dirPath}`)
  }
}

/**
 * Initialize Layer 2 repo-local role autonomous lessons under `<repoRoot>/.memory/ve/lessons/roles/`
 * under a writer lock placed outside `roles/` (`.memory/ve/lessons/.ve-role-lessons`).
 *
 * Rules:
 * - Safely prepares `.memory`, `.memory/ve`, `.memory/ve/lessons`, `.memory/ve/lessons/roles`, and each role directory
 *   via `mkdir`-first plus unconditional non-following `lstat` (fail-closed on any symlink
 *   or non-directory).
 * - Inspects each target leaf file with non-following `lstat` (catching dangling symlinks):
 *   fails closed on symlinks or non-regular files, preserves existing regular files as
 *   `'unchanged'`, and atomically writes missing files with mode `0o600`.
 * - Never touches `CONSTITUTION.md` or global `$VEH_HOME/ve/`.
 *
 * @param repoRoot - Absolute or relative path to the target repository root.
 * @param options - Optional package root URL or seed content overrides (for testing).
 * @returns Initialization report with resolved paths and per-file actions.
 */
export async function ensureRepoRoleLessons(
  repoRoot: string,
  options?: {
    readonly startUrl?: string
    readonly seedOverrides?: Readonly<Record<string, string>>
  },
): Promise<RepoRoleLessonsReport> {
  const resolvedRepoRoot = resolve(repoRoot)
  const memoryDir = join(resolvedRepoRoot, '.memory')
  const veDir = resolveVePath(resolvedRepoRoot, ...VE_ROOT_SEGMENTS)
  const lessonsDir = resolveVePath(resolvedRepoRoot, ...VE_LESSONS_DIR_SEGMENTS)
  const targetDir = resolveVePath(resolvedRepoRoot, ...VE_LESSONS_ROLES_DIR_SEGMENTS)

  await ensureSafeDirectory(memoryDir)
  await ensureSafeDirectory(veDir)
  await ensureSafeDirectory(lessonsDir)

  const lockTarget = resolveVePath(resolvedRepoRoot, veRoleLessonsLockRel())

  return withFileLock(lockTarget, async () => {
    await ensureSafeDirectory(targetDir)
    for (const role of ROLE_LESSON_ROLES) {
      await ensureSafeDirectory(join(targetDir, role))
    }

    const actions: Record<string, 'created' | 'unchanged'> = {}

    for (const relPath of ROLE_LESSON_SEED_FILES) {
      const destPath = join(lessonsDir, relPath)
      let leafStats: Stats | null = null
      try {
        leafStats = await lstat(destPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
      }

      if (leafStats !== null) {
        if (leafStats.isSymbolicLink() || !leafStats.isFile()) {
          throw new Error(`Unsafe or non-regular file at ${destPath}`)
        }
        actions[relPath] = 'unchanged'
        continue
      }

      const content = options?.seedOverrides?.[relPath] ?? loadBundledSeed(relPath, options?.startUrl)
      await writeFileAtomic(destPath, content, { mode: 0o600 })
      actions[relPath] = 'created'
    }

    return {
      repoRoot: resolvedRepoRoot,
      targetDir,
      actions,
    }
  })
}

/** Maximum UTF-8 byte budget for inline Layer 2 role lessons injection. */
export const MAX_ROLE_LESSONS_INJECT_BYTES = 10240

/** Soft warning threshold in UTF-8 bytes when Layer 2 role lessons approach the 10 KiB cap. */
export const ROLE_LESSONS_WARN_BYTES = 9216

/** Maximum regular-file size in bytes (1 MiB) read during read-only lessons health inspection. */
export const MAX_LESSONS_HEALTH_READ_BYTES = 1_048_576

/** Soft UTF-8 byte threshold recommending Foreman curation of Layer 1 `03-lessons.md`. */
export const LAYER1_LESSONS_CURATION_BYTES = 16_384

/** Soft entry-count threshold recommending Foreman curation of Layer 1 `03-lessons.md`. */
export const LAYER1_LESSONS_CURATION_ENTRIES = 15

/**
 * Best-effort wrapper around `ensureRepoRoleLessons` for write-entry call sites.
 *
 * Returns `null` when initialization fails (for example due to an illegal symlink
 * under `.memory/ve/lessons/roles/`) so callers can proceed and surface the artifact issue
 * for remediation instead of crashing the command.
 *
 * @param repoRoot - Absolute or relative path to the target repository root.
 * @param options - Optional package root URL or seed content overrides.
 * @returns Initialization report on success, or `null` if initialization failed.
 */
export async function tryEnsureRepoRoleLessons(
  repoRoot: string,
  options?: {
    readonly startUrl?: string
    readonly seedOverrides?: Readonly<Record<string, string>>
  },
): Promise<RepoRoleLessonsReport | null> {
  try {
    return await ensureRepoRoleLessons(repoRoot, options)
  } catch {
    return null
  }
}

/**
 * Truncate a UTF-8 string to at most `maxBytes` without splitting a multi-byte
 * Unicode code point.
 */
function truncateUtf8ByCharBoundary(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  let bytes = 0
  let result = ''
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) {
      break
    }
    bytes += chBytes
    result += ch
  }
  return result
}

function isEnoentError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

function formatFsUnsafeReason(action: string, target: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN'
  const detail = error instanceof Error ? error.message : String(error)
  return `Failed to ${action} ${target} (${code}): ${detail}`
}

/**
 * Decode a bounded UTF-8 buffer slice while dropping any incomplete trailing
 * multi-byte UTF-8 sequence split by the read cap.
 */
function decodeUtf8DropIncompleteTail(buf: Buffer): string {
  if (buf.length === 0) return ''
  let end = buf.length
  let start = end - 1
  const minStart = Math.max(0, end - 4)
  while (start > minStart) {
    const byte = buf[start]
    if (byte === undefined || (byte & 0xC0) !== 0x80) {
      break
    }
    start -= 1
  }
  const lead = buf[start] ?? 0
  let expectedLen = 1
  if ((lead & 0x80) === 0x00) {
    expectedLen = 1
  } else if ((lead & 0xE0) === 0xC0) {
    expectedLen = 2
  } else if ((lead & 0xF0) === 0xE0) {
    expectedLen = 3
  } else if ((lead & 0xF8) === 0xF0) {
    expectedLen = 4
  }
  if (end - start < expectedLen) {
    end = start
  }
  return buf.subarray(0, end).toString('utf8')
}

/**
 * Strictly read-only, non-following reader for Layer 2 repo-local role lessons
 * at `<repoRoot>/.memory/ve/lessons/roles/<role>/lessons.md`.
 *
 * Performs per-segment `lstat` validation along `.memory` -> `ve` -> `lessons` -> `roles` ->
 * `<role>` -> `lessons.md`, opens the leaf with `O_RDONLY | O_NOFOLLOW`, validates
 * via `fh.stat()`, and performs a bounded `fh.read()` guaranteeing
 * `Buffer.byteLength(result.content, 'utf8') <= budget` for every normalized
 * `budget >= 0`. Only `ENOENT` maps to `status: 'missing'`; all other filesystem
 * errors (`EACCES`, `EPERM`, `EIO`, `ELOOP`, `ENOTDIR`, `EISDIR`, etc.) fail
 * closed as `status: 'unsafe'` with the real `errno` code and reason.
 *
 * @param repoRoot - Absolute or relative path to the target repository root.
 * @param role - Target Layer 2 role (`foreman`, `impl-lead`, or `audit-lead`).
 * @param options - Optional byte budget override (`maxBytes`, default `10240`).
 * @returns Discriminated read result (`ok`, `missing`, or `unsafe`).
 */
export async function readRoleLessons(
  repoRoot: string,
  role: RoleLessonRole,
  options?: { readonly maxBytes?: number },
): Promise<RoleLessonsReadResult> {
  const rawMaxBytes = options?.maxBytes
  const budget = rawMaxBytes !== undefined && Number.isFinite(rawMaxBytes)
    ? Math.max(0, Math.floor(rawMaxBytes))
    : MAX_ROLE_LESSONS_INJECT_BYTES

  const resolvedRepoRoot = resolve(repoRoot)
  const relPath = veRoleLessonsRel(role)
  const parentSegments = [...VE_LESSONS_ROLES_DIR_SEGMENTS, role] as const

  let current = resolvedRepoRoot
  for (const [idx, segment] of parentSegments.entries()) {
    current = join(current, segment)
    const segRel = parentSegments.slice(0, idx + 1).join('/')
    let stats: Stats
    try {
      stats = await lstat(current)
    } catch (error) {
      if (isEnoentError(error)) {
        return { status: 'missing', role, path: relPath }
      }
      return { status: 'unsafe', role, path: relPath, reason: formatFsUnsafeReason('lstat', segRel, error) }
    }
    if (stats.isSymbolicLink()) {
      return { status: 'unsafe', role, path: relPath, reason: `Symlink directory is forbidden at ${segRel}.` }
    }
    if (!stats.isDirectory()) {
      return { status: 'unsafe', role, path: relPath, reason: `Non-directory path at ${segRel}.` }
    }
  }

  const leafPath = join(current, 'lessons.md')
  let leafStats: Stats
  try {
    leafStats = await lstat(leafPath)
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'missing', role, path: relPath }
    }
    return { status: 'unsafe', role, path: relPath, reason: formatFsUnsafeReason('lstat', relPath, error) }
  }
  if (leafStats.isSymbolicLink()) {
    return { status: 'unsafe', role, path: relPath, reason: `Symlink file is forbidden at ${relPath}.` }
  }
  if (!leafStats.isFile()) {
    return { status: 'unsafe', role, path: relPath, reason: `Non-regular file at ${relPath}.` }
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0)
  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(leafPath, openFlags)
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'missing', role, path: relPath }
    }
    return { status: 'unsafe', role, path: relPath, reason: formatFsUnsafeReason('open', relPath, error) }
  }

  try {
    const fhStats = await fh.stat()
    if (!fhStats.isFile()) {
      return { status: 'unsafe', role, path: relPath, reason: `Non-regular file at ${relPath}.` }
    }

    const totalBytes = fhStats.size
    if (budget === 0) {
      return {
        status: 'ok',
        role,
        path: relPath,
        content: '',
        truncated: totalBytes > 0,
        totalBytes,
      }
    }

    const bytesToRead = Math.min(totalBytes, budget + 4)
    const buf = Buffer.allocUnsafe(bytesToRead)
    let offset = 0
    while (offset < bytesToRead) {
      const { bytesRead } = await fh.read(buf, offset, bytesToRead - offset, offset)
      if (bytesRead === 0) {
        break
      }
      offset += bytesRead
    }
    const slice = buf.subarray(0, offset)

    if (totalBytes <= budget) {
      return {
        status: 'ok',
        role,
        path: relPath,
        content: slice.toString('utf8'),
        truncated: false,
        totalBytes: offset,
      }
    }

    const decoded = decodeUtf8DropIncompleteTail(slice)
    const footer = `\n\n[Truncated to ${budget} bytes of ${totalBytes} total bytes; read ${relPath} for full content.]`
    const footerBytes = Buffer.byteLength(footer, 'utf8')
    const content = budget >= footerBytes
      ? `${truncateUtf8ByCharBoundary(decoded, budget - footerBytes)}${footer}`
      : truncateUtf8ByCharBoundary(decoded, budget)

    return {
      status: 'ok',
      role,
      path: relPath,
      content,
      truncated: true,
      totalBytes,
    }
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'missing', role, path: relPath }
    }
    return { status: 'unsafe', role, path: relPath, reason: formatFsUnsafeReason('read', relPath, error) }
  } finally {
    await fh.close()
  }
}

/** Explicit v1 peer-review protocol header for Layer 2 role `lessons.md` files. */
export const ROLE_LESSONS_PEER_REVIEW_HEADER = '<!-- ve-layer2-peer-review: v1 -->'

/** Issue codes emitted by the SSOT Layer 2 role lessons content scanner. */
export type RoleLessonContentIssueCode =
  | 'role_lessons_unreviewed'
  | 'role_lessons_invalid_status'

/** A single content-level governance issue found in a Layer 2 `lessons.md` file. */
export interface RoleLessonContentIssue {
  /** Machine-readable issue code. */
  readonly code: RoleLessonContentIssueCode
  /** 1-based line number where the issue was detected. */
  readonly line: number
  /** Human-readable diagnostic message. */
  readonly message: string
  /** 1-based start line of the enclosing top-level block (or standalone line). */
  readonly blockStartLine: number
  /** 1-based end line of the enclosing top-level block (or standalone line). */
  readonly blockEndLine: number
}

/** Metadata describing a stripped block or line isolated at read time. */
export interface StrippedRoleLessonBlock {
  /** 1-based start line of the stripped block. */
  readonly startLine: number
  /** 1-based end line of the stripped block. */
  readonly endLine: number
  /** Distinct issue codes that triggered isolation of this block. */
  readonly reasons: readonly RoleLessonContentIssueCode[]
}

/** Metadata describing a pending peer-review block isolated into the next-session review queue. */
export interface RoleLessonPendingBlock {
  /** 1-based start line of the pending block. */
  readonly startLine: number
  /** 1-based end line of the pending block. */
  readonly endLine: number
  /** Verbatim block content (including indented continuations/sublists). */
  readonly content: string
  /** Concise single-line preview of the pending block header. */
  readonly preview: string
}

/** Metadata describing a peer-agreed block awaiting automatic promotion at clean closure. */
export interface RoleLessonAgreedBlock {
  /** 1-based start line of the agreed block. */
  readonly startLine: number
  /** 1-based end line of the agreed block. */
  readonly endLine: number
  /** Verbatim block content (including indented continuations/sublists). */
  readonly content: string
  /** Concise single-line preview of the agreed block header. */
  readonly preview: string
}

/** Result returned by `scanRoleLessonsMarkdown`. */
export interface RoleLessonScanResult {
  /** Whether the file declares the explicit `<!-- ve-layer2-peer-review: v1 -->` header. */
  readonly hasProtocolHeader: boolean
  /** Ordered list of detected content issues. */
  readonly issues: readonly RoleLessonContentIssue[]
  /** Markdown content with all pending, agreed-awaiting-closure, unreviewed, and invalid-status blocks excluded. */
  readonly sanitizedContent: string
  /** Summary of blocks/lines isolated from `sanitizedContent` due to hard governance violations. */
  readonly strippedBlocks: readonly StrippedRoleLessonBlock[]
  /** Valid pending peer-review blocks isolated for next-session STARTUP GATE adjudication. */
  readonly pendingBlocks: readonly RoleLessonPendingBlock[]
  /** Valid peer-agreed blocks awaiting automatic promotion when `ve_check_artifacts` passes `stage_6_finalize`. */
  readonly agreedBlocks: readonly RoleLessonAgreedBlock[]
}

const CM_OPEN_BACKTICK_FENCE_RE = /^ {0,3}(`{3,})[^`]*$/u
const CM_OPEN_TILDE_FENCE_RE = /^ {0,3}(~{3,}).*$/u
const CM_CLOSE_BACKTICK_FENCE_RE = /^ {0,3}(`{3,})[ \t]*$/u
const CM_CLOSE_TILDE_FENCE_RE = /^ {0,3}(~{3,})[ \t]*$/u

const PEER_REVIEW_PROTOCOL_HEADER_RE = /^<!--\s*ve-layer2-peer-review:\s*v1\s*-->$/u
const TOP_LEVEL_LIST_ITEM_RE = /^(?:[-*+]|\d+\.)\s+/u
const INDENTED_CONTINUATION_RE = /^[ \t]+\S/u

const INLINE_BACKTICK_SPAN_RE = /`[^`\n]*`/gu

const PASS_STATUS_TAG_RE = /\[(?:同行判定通过(?:\s*[:：][^\]\n]*)?|PEER[_-]REVIEWED(?:\s*[:：][^\]\n]*)?)\]/iu
const AGREED_STATUS_TAG_RE = /\[(?:同行同意(?:\s*[:：][^\]\n]*)?|PEER[_-]AGREED(?:\s*[:：][^\]\n]*)?)\]/iu
const PENDING_STATUS_TAG_RE = /\[(?:待同行判定(?:\s*[:：][^\]\n]*)?|PENDING[_-]PEER[_-]REVIEW(?:\s*[:：][^\]\n]*)?)\]/iu
const INVALID_STATUS_TAG_RE = new RegExp(
  '\\[(?:同行判定驳回|同行判定未通过|同行评审驳回|同行评审未通过|PEER_REVIEW_REJECTED|REJECTED|DRAFT|待删|待删除|待修改|待修订|作废|已废弃)(?:\\s*[:：][^\\]\\n]*)?\\]',
  'iu',
)

interface ClosedMarkdownFenceInfo {
  readonly closedLines: ReadonlySet<number>
  readonly openToClose: ReadonlyMap<number, number>
}

const LIST_INDENTED_OPEN_BACKTICK_RE = /^[ \t]+(`{3,})[^`]*$/u
const LIST_INDENTED_OPEN_TILDE_RE = /^[ \t]+(~{3,}).*$/u
const LIST_INDENTED_CLOSE_BACKTICK_RE = /^[ \t]*(`{3,})[ \t]*$/u
const LIST_INDENTED_CLOSE_TILDE_RE = /^[ \t]*(~{3,})[ \t]*$/u

function collectClosedMarkdownFenceInfo(lines: readonly string[]): ClosedMarkdownFenceInfo {
  const closedLines = new Set<number>()
  const openToClose = new Map<number, number>()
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
      break
    }

    openToClose.set(i, closeIdx)
    for (let k = i; k <= closeIdx; k += 1) {
      closedLines.add(k)
    }
    i = closeIdx + 1
  }
  return { closedLines, openToClose }
}

function findIndentedClosedFenceEnd(lines: readonly string[], openIdx: number): number | null {
  const line = lines[openIdx]
  if (line === undefined) return null
  const openBacktick = LIST_INDENTED_OPEN_BACKTICK_RE.exec(line)?.[1]
  const openTilde = openBacktick === undefined ? LIST_INDENTED_OPEN_TILDE_RE.exec(line)?.[1] : undefined
  const fenceChar: '`' | '~' | null = openBacktick !== undefined ? '`' : openTilde !== undefined ? '~' : null
  const fenceLen = openBacktick?.length ?? openTilde?.length ?? 0
  if (fenceChar === null) return null

  const closeRe = fenceChar === '`' ? LIST_INDENTED_CLOSE_BACKTICK_RE : LIST_INDENTED_CLOSE_TILDE_RE
  for (let j = openIdx + 1; j < lines.length; j += 1) {
    const candidate = lines[j]
    if (candidate === undefined) break
    const closeRun = closeRe.exec(candidate)?.[1]
    if (closeRun !== undefined && closeRun.length >= fenceLen) {
      return j
    }
  }
  return null
}

/**
 * Two-phase Fail-Closed closed-fence line index collector (CommonMark §4.5):
 * - Opening backtick fences disallow backticks in the info string so lines like
 *   ```` ```inline``` ```` never open a fence.
 * - Unclosed fences reaching EOF do NOT exempt any lines (Fail-Closed).
 *
 * @param lines - Markdown lines split by newline.
 * @returns Zero-based line indices belonging to properly closed fenced code blocks.
 */
export function collectClosedMarkdownFenceLines(lines: readonly string[]): ReadonlySet<number> {
  return collectClosedMarkdownFenceInfo(lines).closedLines
}

function partitionRoleLessonsBlocks(lines: readonly string[]): {
  readonly closedFenceLines: ReadonlySet<number>
  readonly exemptFenceLines: ReadonlySet<number>
  readonly lineToBlock: ReadonlyMap<number, { readonly startIdx: number; readonly endIdx: number }>
} {
  const { closedLines: closedFenceLines, openToClose: closedFenceRanges } = collectClosedMarkdownFenceInfo(lines)
  const exemptFenceLines = new Set<number>(closedFenceLines)
  const lineToBlock = new Map<number, { readonly startIdx: number; readonly endIdx: number }>()

  let idx = 0
  while (idx < lines.length) {
    const line = lines[idx]
    if (line === undefined) break
    if (!closedFenceLines.has(idx) && TOP_LEVEL_LIST_ITEM_RE.test(line)) {
      let endIdx = idx
      let nextIdx = idx + 1
      while (nextIdx < lines.length) {
        const nextLine = lines[nextIdx]
        if (nextLine === undefined || nextLine.trim().length === 0) {
          break
        }
        if (INDENTED_CONTINUATION_RE.test(nextLine)) {
          const closedFenceEnd = closedFenceRanges.get(nextIdx) ?? findIndentedClosedFenceEnd(lines, nextIdx)
          if (closedFenceEnd !== null) {
            for (let k = nextIdx; k <= closedFenceEnd; k += 1) {
              exemptFenceLines.add(k)
            }
            endIdx = closedFenceEnd
            nextIdx = closedFenceEnd + 1
            continue
          }
          endIdx = nextIdx
          nextIdx += 1
          continue
        }
        break
      }
      const block = { startIdx: idx, endIdx }
      for (let k = idx; k <= endIdx; k += 1) {
        lineToBlock.set(k, block)
      }
      idx = endIdx + 1
      continue
    }
    idx += 1
  }

  return { closedFenceLines, exemptFenceLines, lineToBlock }
}

/**
 * Single-source-of-truth pure parser and governance scanner for Layer 2 role
 * `lessons.md` Markdown content.
 *
 * Shared by both read-time prompt injection (`formatRoleLessonsSection`),
 * static artifact validation (`checkRoleLessons` in `artifacts.ts`), and
 * closure-time automatic promotion (`promoteAgreedRoleLessons`).
 *
 * @param markdown - UTF-8 Markdown content of a Layer 2 role `lessons.md`.
 * @returns Detected issues, protocol-header status, sanitized active content, and isolated pending/agreed blocks.
 */
export function scanRoleLessonsMarkdown(markdown: string): RoleLessonScanResult {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  const { closedFenceLines, exemptFenceLines, lineToBlock } = partitionRoleLessonsBlocks(lines)

  let hasProtocolHeader = false
  for (let i = 0; i < lines.length; i += 1) {
    if (closedFenceLines.has(i)) continue
    const line = lines[i]
    if (line !== undefined && PEER_REVIEW_PROTOCOL_HEADER_RE.test(line.trim())) {
      hasProtocolHeader = true
      break
    }
  }

  interface UnitAggregation {
    readonly startIdx: number
    readonly endIdx: number
    readonly isTopLevelBlock: boolean
    hasInvalid: boolean
    invalidLineIdx: number
    hasPending: boolean
    hasAgreed: boolean
    hasPass: boolean
    mixedLineIdx: number
  }

  const units = new Map<string, UnitAggregation>()
  const unitOrder: string[] = []

  for (let i = 0; i < lines.length; i += 1) {
    if (exemptFenceLines.has(i)) continue
    const rawLine = lines[i]
    if (rawLine === undefined || rawLine.trim().length === 0) continue

    const block = lineToBlock.get(i)
    const startIdx = block?.startIdx ?? i
    const endIdx = block?.endIdx ?? i
    const key = `${startIdx}:${endIdx}`

    let unit = units.get(key)
    if (unit === undefined) {
      unit = {
        startIdx,
        endIdx,
        isTopLevelBlock: block !== undefined,
        hasInvalid: false,
        invalidLineIdx: -1,
        hasPending: false,
        hasAgreed: false,
        hasPass: false,
        mixedLineIdx: -1,
      }
      units.set(key, unit)
      unitOrder.push(key)
    }

    const statusText = rawLine.replace(INLINE_BACKTICK_SPAN_RE, '')
    if (INVALID_STATUS_TAG_RE.test(statusText)) {
      if (!unit.hasInvalid) {
        unit.hasInvalid = true
        unit.invalidLineIdx = i
      }
    }

    const prevStageCount = Number(unit.hasPending) + Number(unit.hasAgreed) + Number(unit.hasPass)
    if (PENDING_STATUS_TAG_RE.test(statusText)) {
      unit.hasPending = true
    }
    if (AGREED_STATUS_TAG_RE.test(statusText)) {
      unit.hasAgreed = true
    }
    if (PASS_STATUS_TAG_RE.test(statusText)) {
      unit.hasPass = true
    }
    const nextStageCount = Number(unit.hasPending) + Number(unit.hasAgreed) + Number(unit.hasPass)
    if (nextStageCount >= 2 && prevStageCount < 2 && unit.mixedLineIdx === -1) {
      unit.mixedLineIdx = i
    }
  }

  const issues: RoleLessonContentIssue[] = []
  const strippedBlockMap = new Map<string, {
    readonly startIdx: number
    readonly endIdx: number
    readonly reasons: Set<RoleLessonContentIssueCode>
  }>()
  const pendingBlockMap = new Map<string, {
    readonly startIdx: number
    readonly endIdx: number
  }>()
  const agreedBlockMap = new Map<string, {
    readonly startIdx: number
    readonly endIdx: number
  }>()

  const recordIssue = (
    unit: UnitAggregation,
    lineIdx: number,
    code: RoleLessonContentIssueCode,
    message: string,
  ): void => {
    issues.push({
      code,
      line: lineIdx + 1,
      message,
      blockStartLine: unit.startIdx + 1,
      blockEndLine: unit.endIdx + 1,
    })
    const key = `${unit.startIdx}:${unit.endIdx}`
    let entry = strippedBlockMap.get(key)
    if (entry === undefined) {
      entry = { startIdx: unit.startIdx, endIdx: unit.endIdx, reasons: new Set<RoleLessonContentIssueCode>() }
      strippedBlockMap.set(key, entry)
    }
    entry.reasons.add(code)
  }

  for (const key of unitOrder) {
    const unit = units.get(key)
    if (unit === undefined) continue
    const stageTagCount = Number(unit.hasPending) + Number(unit.hasAgreed) + Number(unit.hasPass)

    if (unit.hasInvalid) {
      recordIssue(
        unit,
        unit.invalidLineIdx,
        'role_lessons_invalid_status',
        'Rejected, draft, or invalid peer-review status tag must not remain in active Layer 2 lessons.md (back up to .memory/ve/lessons/history/ and remove/archive).',
      )
      continue
    }

    if (stageTagCount >= 2) {
      recordIssue(
        unit,
        unit.mixedLineIdx >= 0 ? unit.mixedLineIdx : unit.startIdx,
        'role_lessons_invalid_status',
        'Layer 2 lesson mixes mutually exclusive peer-review stage tags in the same block (keep only one of [待同行判定], [同行同意: ...], or [同行判定通过: ...]).',
      )
      continue
    }

    if (unit.hasPending) {
      pendingBlockMap.set(key, { startIdx: unit.startIdx, endIdx: unit.endIdx })
      continue
    }

    if (unit.hasAgreed) {
      agreedBlockMap.set(key, { startIdx: unit.startIdx, endIdx: unit.endIdx })
      continue
    }

    if (hasProtocolHeader && unit.isTopLevelBlock && !unit.hasPass) {
      recordIssue(
        unit,
        unit.startIdx,
        'role_lessons_unreviewed',
        'Top-level Layer 2 lesson under v1 peer-review protocol is missing a status tag ([同行判定通过] / [同行同意] / [待同行判定]).',
      )
    }
  }

  // Block-level override: any block present in strippedBlockMap strictly supersedes pending/agreed queues.
  for (const key of strippedBlockMap.keys()) {
    pendingBlockMap.delete(key)
    agreedBlockMap.delete(key)
  }

  const excludedLineIndices = new Set<number>()
  const strippedBlocks: StrippedRoleLessonBlock[] = []
  const sortedStrippedBlocks = [...strippedBlockMap.values()].sort((a, b) => a.startIdx - b.startIdx)
  for (const entry of sortedStrippedBlocks) {
    for (let k = entry.startIdx; k <= entry.endIdx; k += 1) {
      excludedLineIndices.add(k)
    }
    strippedBlocks.push({
      startLine: entry.startIdx + 1,
      endLine: entry.endIdx + 1,
      reasons: [...entry.reasons],
    })
  }

  const pendingBlocks: RoleLessonPendingBlock[] = []
  const sortedPendingBlocks = [...pendingBlockMap.values()].sort((a, b) => a.startIdx - b.startIdx)
  for (const entry of sortedPendingBlocks) {
    for (let k = entry.startIdx; k <= entry.endIdx; k += 1) {
      excludedLineIndices.add(k)
    }
    const content = lines.slice(entry.startIdx, entry.endIdx + 1).join('\n')
    const headerLine = (lines[entry.startIdx] ?? '').trim()
    const preview = headerLine.length > 140 ? `${headerLine.slice(0, 137)}...` : headerLine
    pendingBlocks.push({
      startLine: entry.startIdx + 1,
      endLine: entry.endIdx + 1,
      content,
      preview,
    })
  }

  const agreedBlocks: RoleLessonAgreedBlock[] = []
  const sortedAgreedBlocks = [...agreedBlockMap.values()].sort((a, b) => a.startIdx - b.startIdx)
  for (const entry of sortedAgreedBlocks) {
    for (let k = entry.startIdx; k <= entry.endIdx; k += 1) {
      excludedLineIndices.add(k)
    }
    const content = lines.slice(entry.startIdx, entry.endIdx + 1).join('\n')
    const headerLine = (lines[entry.startIdx] ?? '').trim()
    const preview = headerLine.length > 140 ? `${headerLine.slice(0, 137)}...` : headerLine
    agreedBlocks.push({
      startLine: entry.startIdx + 1,
      endLine: entry.endIdx + 1,
      content,
      preview,
    })
  }

  const sanitizedContent = lines
    .filter((_, lineIdx) => !excludedLineIndices.has(lineIdx))
    .join('\n')
    .trimEnd()

  return {
    hasProtocolHeader,
    issues,
    sanitizedContent,
    strippedBlocks,
    pendingBlocks,
    agreedBlocks,
  }
}

/** Options for automatic Stage 6 finalize promotion of peer-agreed Layer 2 role lessons. */
export interface PromoteAgreedRoleLessonsOptions {
  /** Optional subset of roles to promote (defaults to all three Layer 2 roles). */
  readonly roles?: readonly RoleLessonRole[]
  /** Optional clock override for deterministic tests. */
  readonly now?: Date
}

/** Per-role result returned by `promoteAgreedRoleLessons`. */
export type RoleLessonsPromotionResult =
  | {
    readonly status: 'promoted'
    readonly role: RoleLessonRole
    readonly path: string
    readonly promotedCount: number
    readonly backupPath: string
  }
  | {
    readonly status: 'noop'
    readonly role: RoleLessonRole
    readonly path: string
    readonly promotedCount: 0
  }
  | {
    readonly status: 'unsafe'
    readonly role: RoleLessonRole
    readonly path: string
    readonly promotedCount: 0
    readonly reason: string
  }

/** Aggregated result returned by `promoteAgreedRoleLessons`. */
export interface RoleLessonsPromotionSummary {
  readonly totalPromoted: number
  readonly entries: readonly RoleLessonsPromotionResult[]
}

function buildPromotedPassTag(matchedTag: string): string {
  const inner = matchedTag.slice(1, -1).trim()
  const isEnglish = /^PEER[_-]AGREED\b/iu.test(inner)
  const colonIdx = inner.search(/[:：]/u)
  const detail = colonIdx >= 0 ? inner.slice(colonIdx + 1).trim() : ''
  if (isEnglish) {
    return detail.length > 0 ? `[Peer-Reviewed: ${detail}]` : '[Peer-Reviewed]'
  }
  return detail.length > 0 ? `[同行判定通过: ${detail}]` : '[同行判定通过]'
}

function replaceAllAgreedTagsOutsideBackticks(
  line: string,
): { readonly replaced: boolean; readonly line: string } {
  INLINE_BACKTICK_SPAN_RE.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  const segments: { readonly text: string; readonly isCode: boolean }[] = []

  while ((match = INLINE_BACKTICK_SPAN_RE.exec(line)) !== null) {
    if (match.index > cursor) {
      segments.push({ text: line.slice(cursor, match.index), isCode: false })
    }
    segments.push({ text: match[0], isCode: true })
    cursor = match.index + match[0].length
  }
  if (cursor < line.length) {
    segments.push({ text: line.slice(cursor), isCode: false })
  }

  let replaced = false
  const out = segments.map((seg) => {
    if (seg.isCode) {
      return seg.text
    }
    const globalAgreedRe = new RegExp(AGREED_STATUS_TAG_RE.source, 'giu')
    return seg.text.replace(globalAgreedRe, (matched) => {
      replaced = true
      return buildPromotedPassTag(matched)
    })
  })

  return { replaced, line: out.join('') }
}

function formatBackupTimestamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}_${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
}

async function readLessonsFileNoFollowStrict(
  repoRoot: string,
  role: RoleLessonRole,
): Promise<
  | { readonly status: 'ok'; readonly lessonsPath: string; readonly veDir: string; readonly relPath: string; readonly content: string }
  | { readonly status: 'missing'; readonly relPath: string }
  | { readonly status: 'unsafe'; readonly relPath: string; readonly reason: string }
> {
  const resolvedRepoRoot = resolve(repoRoot)
  const relPath = veRoleLessonsRel(role)
  const memoryDir = join(resolvedRepoRoot, '.memory')
  const veDir = resolveVePath(resolvedRepoRoot, ...VE_ROOT_SEGMENTS)
  const lessonsDir = resolveVePath(resolvedRepoRoot, ...VE_LESSONS_DIR_SEGMENTS)
  const rolesDir = resolveVePath(resolvedRepoRoot, ...VE_LESSONS_ROLES_DIR_SEGMENTS)
  const roleDir = join(rolesDir, role)
  const lessonsPath = join(roleDir, 'lessons.md')

  for (const dirPath of [memoryDir, veDir, lessonsDir, rolesDir, roleDir]) {
    let dirStats: Stats
    try {
      dirStats = await lstat(dirPath)
    } catch (error) {
      if (isEnoentError(error)) {
        return { status: 'missing', relPath }
      }
      return { status: 'unsafe', relPath, reason: formatFsUnsafeReason('lstat', dirPath, error) }
    }
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      return { status: 'unsafe', relPath, reason: `Unsafe or non-directory path: ${dirPath}` }
    }
  }

  let leafStats: Stats
  try {
    leafStats = await lstat(lessonsPath)
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'missing', relPath }
    }
    return { status: 'unsafe', relPath, reason: formatFsUnsafeReason('lstat', relPath, error) }
  }
  if (leafStats.isSymbolicLink() || !leafStats.isFile()) {
    return { status: 'unsafe', relPath, reason: `Unsafe or non-regular file at ${relPath}` }
  }

  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(lessonsPath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'missing', relPath }
    }
    return { status: 'unsafe', relPath, reason: formatFsUnsafeReason('open', relPath, error) }
  }

  try {
    const fdStats = await fh.stat()
    if (!fdStats.isFile()) {
      return { status: 'unsafe', relPath, reason: `Non-regular file descriptor at ${relPath}` }
    }
    const content = await fh.readFile('utf8')
    return { status: 'ok', lessonsPath, veDir: lessonsDir, relPath, content }
  } catch (error) {
    return { status: 'unsafe', relPath, reason: formatFsUnsafeReason('read', relPath, error) }
  } finally {
    await fh.close()
  }
}

async function promoteAgreedRoleLessonsForRole(
  repoRoot: string,
  role: RoleLessonRole,
  now: Date,
): Promise<RoleLessonsPromotionResult> {
  const preCheck = await readLessonsFileNoFollowStrict(repoRoot, role)
  if (preCheck.status === 'missing') {
    return { status: 'noop', role, path: preCheck.relPath, promotedCount: 0 }
  }
  if (preCheck.status === 'unsafe') {
    return { status: 'unsafe', role, path: preCheck.relPath, promotedCount: 0, reason: preCheck.reason }
  }

  const preScan = scanRoleLessonsMarkdown(preCheck.content)
  if (preScan.agreedBlocks.length === 0) {
    return { status: 'noop', role, path: preCheck.relPath, promotedCount: 0 }
  }

  const lockTarget = join(preCheck.veDir, '.ve-role-lessons')

  return withFileLock(lockTarget, async () => {
    const lockedRead = await readLessonsFileNoFollowStrict(repoRoot, role)
    if (lockedRead.status === 'missing') {
      return { status: 'noop', role, path: lockedRead.relPath, promotedCount: 0 }
    }
    if (lockedRead.status === 'unsafe') {
      return { status: 'unsafe', role, path: lockedRead.relPath, promotedCount: 0, reason: lockedRead.reason }
    }

    const scan = scanRoleLessonsMarkdown(lockedRead.content)
    if (scan.agreedBlocks.length === 0) {
      return { status: 'noop', role, path: lockedRead.relPath, promotedCount: 0 }
    }

    const usesCrlf = lockedRead.content.includes('\r\n')
    const eol = usesCrlf ? '\r\n' : '\n'
    const lines = lockedRead.content.replaceAll('\r\n', '\n').split('\n')
    const { exemptFenceLines } = partitionRoleLessonsBlocks(lines)

    let promotedCount = 0
    for (const block of scan.agreedBlocks) {
      const startIdx = block.startLine - 1
      const endIdx = block.endLine - 1
      let blockReplaced = false
      for (let lineIdx = startIdx; lineIdx <= endIdx && lineIdx < lines.length; lineIdx += 1) {
        if (exemptFenceLines.has(lineIdx)) continue
        const rawLine = lines[lineIdx]
        if (rawLine === undefined) continue
        const result = replaceAllAgreedTagsOutsideBackticks(rawLine)
        if (result.replaced) {
          lines[lineIdx] = result.line
          blockReplaced = true
        }
      }
      if (blockReplaced) {
        promotedCount += 1
      }
    }

    if (promotedCount === 0) {
      return { status: 'noop', role, path: lockedRead.relPath, promotedCount: 0 }
    }

    const historyDir = join(lockedRead.veDir, 'history')
    try {
      await ensureSafeDirectory(historyDir)
    } catch (error) {
      return {
        status: 'unsafe',
        role,
        path: lockedRead.relPath,
        promotedCount: 0,
        reason: formatFsUnsafeReason('ensureSafeDirectory', '.memory/ve/lessons/history', error),
      }
    }
    const rand4 = randomBytes(2).toString('hex')
    const backupName = `${formatBackupTimestamp(now)}_${rand4}_roles_${role}_lessons.md`
    const backupPath = join(historyDir, backupName)
    await writeFileAtomic(backupPath, lockedRead.content, { mode: 0o600 })

    const updatedContent = lines.join(eol)
    await writeFileAtomic(lockedRead.lessonsPath, updatedContent, { mode: 0o600 })

    return {
      status: 'promoted',
      role,
      path: lockedRead.relPath,
      promotedCount,
      backupPath: `.memory/ve/lessons/history/${backupName}`,
    }
  })
}

/**
 * Automatically promote peer-agreed Layer 2 role lessons (`[同行同意: <reviewer> @ <YYYY-MM-DD>]`
 * / `[Peer-Agreed: <reviewer> @ <YYYY-MM-DD>]`) to active status (`[同行判定通过: ...]` /
 * `[Peer-Reviewed: ...]`) across `.memory/ve/lessons/roles/{foreman,audit-lead,impl-lead}/lessons.md`
 * when `ve_check_artifacts` passes `stage_6_finalize`.
 *
 * Guarantees:
 * - Pure read-only lock-free `lstat` pre-check (never creates directories on missing
 *   paths, fails closed on symlinks, and exits immediately with `noop` when no
 *   agreed blocks exist).
 * - Reuses `.memory/ve/lessons/.ve-role-lessons` lock (outside `roles/`), re-reads under
 *   lock, replaces all non-code agreed tags in each valid agreed block via a
 *   callback (preventing `$` expansion), backs up to `.memory/ve/lessons/history/`, and
 *   writes atomically.
 * - Strictly idempotent: a second invocation on already-promoted entries returns `noop`.
 *
 * @param repoRoot - Repository root path.
 * @param options - Optional role subset and deterministic clock override.
 * @returns Aggregated per-role promotion outcomes.
 */
export async function promoteAgreedRoleLessons(
  repoRoot: string,
  options?: PromoteAgreedRoleLessonsOptions,
): Promise<RoleLessonsPromotionSummary> {
  const roles = options?.roles ?? ROLE_LESSON_ROLES
  const now = options?.now ?? new Date()
  const entries: RoleLessonsPromotionResult[] = []
  let totalPromoted = 0

  for (const role of roles) {
    const res = await promoteAgreedRoleLessonsForRole(repoRoot, role, now)
    entries.push(res)
    if (res.status === 'promoted') {
      totalPromoted += res.promotedCount
    }
  }

  return { totalPromoted, entries }
}

/**
 * Render a `RoleLessonsReadResult` into a uniform prompt section for Foreman,
 * Audit Team Lead, or Implementation Team Lead startup contexts.
 *
 * Renders approved (`[同行判定通过]`) entries in the active section, isolates
 * valid `[待同行判定]` entries into `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]`
 * and peer-agreed `[同行同意: ...]` entries into
 * `[PEER-AGREED — NOT ACTIVE YET (AUTO-PROMOTED AT STAGE 6 FINALIZE)]`, and strips untagged
 * bare or invalid-status blocks via the SSOT `scanRoleLessonsMarkdown` parser.
 *
 * @param result - Result returned by `readRoleLessons`.
 * @returns Multiline prompt section with application instructions or safe degradation notice.
 */
export function formatRoleLessonsSection(result: RoleLessonsReadResult): string {
  if (result.status === 'ok') {
    const scan = scanRoleLessonsMarkdown(result.content)
    const lines = [
      `[Layer 2 ${result.role} Lessons (${result.path})]`,
      `- STARTUP MANDATORY GATE (Two-Stage Cross-Session Lifecycle): authority precedence is \`CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md\` (conflicting Layer 2 entries are automatically invalid and forbidden to apply). Before entering main drafting/audit/implementation work, self-check and curate this role-exclusive Layer 2 lessons file first (read the full file if truncated; back up to \`.memory/ve/lessons/history/\` before deleting/archiving any unreviewed, rejected, conflicting, or obsolete entries and keep it <= 10 KiB by archiving older items to \`.memory/ve/lessons/roles/${result.role}/ARCHIVE.md\`). For any entry in the \`[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]\` queue below (written by a prior session), judge it yourself in this independent session's STARTUP GATE: if agreed, mark it ONLY as \`[同行同意: <reviewer> @ YYYY-MM-DD]\` (NEVER jump directly to \`[同行判定通过]\` — \`ve_check_artifacts\` automatically promotes agreed entries to \`[同行判定通过: <reviewer> @ YYYY-MM-DD]\` when \`stage_6_finalize\` passes), or back up to \`.memory/ve/lessons/history/\` and delete/archive unreasonable, conflicting, or useless entries (never leave \`[同行判定驳回]\`). For any NEW or EDITED lessons written during THIS session, mark them ONLY with \`[待同行判定]\` (or \`[待同行判定: <run_id>]\`) — NEVER self-sign \`[同行同意]\` or \`[同行判定通过]\` and NEVER spawn a same-session peer-review subagent to approve your own edits; leave them for the next independent same-role session to judge. Apply ONLY active \`[同行判定通过]\` lessons below during this run (do NOT apply pending or peer-agreed entries yet), and report every agreed/deleted Layer 2 lesson with rationale to the user at session end.`,
    ]
    if (scan.sanitizedContent.length > 0) {
      lines.push(scan.sanitizedContent)
    }
    if (scan.pendingBlocks.length > 0) {
      lines.push(
        '[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]',
        `- The following entries in ${result.path} are pending peer review from a prior session (NOT active yet — DO NOT apply as rules until promoted to \`[同行判定通过]\`). In STARTUP GATE, mark valid entries as \`[同行同意: <reviewer> @ YYYY-MM-DD]\` (\`ve_check_artifacts\` will auto-promote them to \`[同行判定通过: <reviewer> @ YYYY-MM-DD]\` when \`stage_6_finalize\` passes), or back up to \`.memory/ve/lessons/history/\` and delete/archive invalid/obsolete entries, then report all agreed and deleted entries with rationale to the user at session end:`,
      )
      for (const block of scan.pendingBlocks) {
        const range = block.startLine === block.endLine ? `L${block.startLine}` : `L${block.startLine}-L${block.endLine}`
        lines.push(`(${range})\n${block.content}`)
      }
    }
    if (scan.agreedBlocks.length > 0) {
      lines.push(
        '[PEER-AGREED — NOT ACTIVE YET (AUTO-PROMOTED AT STAGE 6 FINALIZE)]',
        `- The following entries in ${result.path} were agreed by an independent peer session and are NOT active yet (DO NOT apply as formal rules during this run; \`ve_check_artifacts\` will automatically promote them to \`[同行判定通过: <reviewer> @ YYYY-MM-DD]\` when \`stage_6_finalize\` passes):`,
      )
      for (const block of scan.agreedBlocks) {
        const range = block.startLine === block.endLine ? `L${block.startLine}` : `L${block.startLine}-L${block.endLine}`
        lines.push(`(${range})\n${block.content}`)
      }
    }
    if (scan.strippedBlocks.length > 0) {
      const summary = scan.strippedBlocks
        .map(b => (b.startLine === b.endLine ? `L${b.startLine}` : `L${b.startLine}-L${b.endLine}`) + ` (${b.reasons.join(', ')})`)
        .join('; ')
      lines.push(
        `- ISOLATED UNREVIEWED / INVALID-STATUS ENTRIES (DO NOT APPLY — stripped from context; inspect ${result.path}, back up to \`.memory/ve/lessons/history/\`, and remediate/delete in Startup Gate): ${summary}`,
      )
    }
    return lines.join('\n')
  }
  if (result.status === 'missing') {
    return [
      `[Layer 2 ${result.role} Lessons (${result.path})]`,
      `- No role lessons file found yet at ${result.path}; proceed normally and record new ${result.role}-specific lessons there tagged \`[待同行判定]\` (NEVER self-sign \`[同行同意]\` or \`[同行判定通过]\` and NEVER spawn a same-session peer-review subagent; leave for the next independent same-role session to judge at STARTUP GATE, and report agreed/deleted entries with rationale at session end).`,
    ].join('\n')
  }
  return [
    `[Layer 2 ${result.role} Lessons (${result.path}) — SECURITY WARNING]`,
    `- Refused to read ${result.path} (${result.reason}). Run \`ve_check_artifacts\` to inspect and remediate path-safety issues before relying on role lessons.`,
  ].join('\n')
}

/** Read-only health inspection result for repo-local Layer 1 `.memory/ve/lessons/03-lessons.md`. */
export interface Layer1LessonsHealth {
  /** Repository-relative path (`.memory/ve/lessons/03-lessons.md`). */
  readonly path: string
  /** Inspection status (`ok`, `missing`, `oversized`, or `unsafe`). */
  readonly status: 'ok' | 'missing' | 'oversized' | 'unsafe'
  /** Total regular-file size in bytes (`0` when missing or unsafe before stat). */
  readonly totalBytes: number
  /** Estimated lesson entry count (`null` when missing, oversized, or unsafe). */
  readonly entryCount: number | null
  /** Whether volume warrants Foreman curation/archival into `.memory/ve/lessons/ARCHIVE.md`. */
  readonly needsCuration: boolean
  /** Diagnostic reason when `status` is `oversized` or `unsafe`. */
  readonly reason?: string
}

/** Read-only health inspection result for repo-local Layer 2 `.memory/ve/lessons/roles/<role>/lessons.md`. */
export interface Layer2RoleLessonsHealth {
  /** Target Layer 2 role (`foreman`, `impl-lead`, or `audit-lead`). */
  readonly role: RoleLessonRole
  /** Repository-relative path (`.memory/ve/lessons/roles/<role>/lessons.md`). */
  readonly path: string
  /** Inspection status (`ok`, `missing`, `oversized`, or `unsafe`). */
  readonly status: 'ok' | 'missing' | 'oversized' | 'unsafe'
  /** Total regular-file size in bytes (`0` when missing or unsafe before stat). */
  readonly totalBytes: number
  /** Inline injection byte budget (`10240`). */
  readonly budgetBytes: number
  /** Soft warning byte threshold (`9216`). */
  readonly warnBytes: number
  /** Whether `totalBytes >= warnBytes` (`>= 9216` B). */
  readonly nearBudget: boolean
  /** Whether `totalBytes > budgetBytes` (`> 10240` B) and inline injection will truncate. */
  readonly truncated: boolean
  /** Diagnostic reason when `status` is `oversized` or `unsafe`. */
  readonly reason?: string
}

/**
 * Format a startup-gate budget warning for a role-exclusive Layer 2 lessons file
 * when it approaches or exceeds the 10 KiB inline injection cap.
 *
 * @param layer2 - Optional Layer 2 role lessons health snapshot from `inspectRepoLessonsHealth`.
 * @returns Formatted startup-gate budget warning string, or `null` when healthy or absent.
 */
export function formatLayer2BudgetWarning(layer2: Layer2RoleLessonsHealth | undefined): string | null {
  if (layer2 === undefined) return null
  if (layer2.status === 'oversized' || layer2.truncated) {
    return `[Layer 2 ${layer2.role} Lessons Budget Warning]: ${layer2.path} is ${layer2.totalBytes} bytes (exceeds the ${layer2.budgetBytes}-byte inline cap and was truncated). STARTUP REQUIRED: read the full file right now, back up to \`.memory/ve/lessons/history/\`, and compact/archive older items to \`.memory/ve/lessons/roles/${layer2.role}/ARCHIVE.md\` so it stays <= ${layer2.warnBytes} bytes (<= 9 KiB, cap 10 KiB) before entering Stage 0 / drafting / external audit.`
  }
  if (layer2.nearBudget) {
    return `[Layer 2 ${layer2.role} Lessons Budget Warning]: ${layer2.path} is ${layer2.totalBytes} bytes (nearing the ${layer2.budgetBytes}-byte inline cap, threshold ${layer2.warnBytes} bytes). STARTUP REQUIRED: read the full file right now, back up to \`.memory/ve/lessons/history/\`, and compact/archive older items to \`.memory/ve/lessons/roles/${layer2.role}/ARCHIVE.md\` so it stays <= ${layer2.warnBytes} bytes (<= 9 KiB, cap 10 KiB) before entering Stage 0 / drafting / external audit.`
  }
  return null
}

/** Aggregated read-only health snapshot for repo-local Layer 1 and optional Layer 2 lessons. */
export interface RepoLessonsHealthReport {
  /** Resolved repository root path. */
  readonly repoRoot: string
  /** Health inspection result for Layer 1 `.memory/ve/lessons/03-lessons.md`. */
  readonly layer1: Layer1LessonsHealth
  /** Optional health inspection result for Layer 2 `.memory/ve/lessons/roles/<role>/lessons.md`. */
  readonly layer2?: Layer2RoleLessonsHealth
}

type SafeInspectOpenResult =
  | { readonly status: 'ok'; readonly fh: Awaited<ReturnType<typeof open>>; readonly size: number }
  | { readonly status: 'missing' }
  | { readonly status: 'unsafe'; readonly reason: string }

async function safeOpenReadOnlyNoFollow(
  resolvedRepoRoot: string,
  parentSegments: readonly string[],
  leafName: string,
  relPath: string,
): Promise<SafeInspectOpenResult> {
  let current = resolvedRepoRoot
  for (const [idx, segment] of parentSegments.entries()) {
    current = join(current, segment)
    const segRel = parentSegments.slice(0, idx + 1).join('/')
    let stats: Stats
    try {
      stats = await lstat(current)
    } catch (error) {
      if (isEnoentError(error)) {
        return { status: 'missing' }
      }
      return { status: 'unsafe', reason: formatFsUnsafeReason('lstat', segRel, error) }
    }
    if (stats.isSymbolicLink()) {
      return { status: 'unsafe', reason: `Symlink directory is forbidden at ${segRel}.` }
    }
    if (!stats.isDirectory()) {
      return { status: 'unsafe', reason: `Non-directory path at ${segRel}.` }
    }
  }

  const leafPath = join(current, leafName)
  let leafStats: Stats
  try {
    leafStats = await lstat(leafPath)
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'missing' }
    }
    return { status: 'unsafe', reason: formatFsUnsafeReason('lstat', relPath, error) }
  }
  if (leafStats.isSymbolicLink()) {
    return { status: 'unsafe', reason: `Symlink file is forbidden at ${relPath}.` }
  }
  if (!leafStats.isFile()) {
    return { status: 'unsafe', reason: `Non-regular file at ${relPath}.` }
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0)
  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(leafPath, openFlags)
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'missing' }
    }
    return { status: 'unsafe', reason: formatFsUnsafeReason('open', relPath, error) }
  }

  try {
    const fhStats = await fh.stat()
    if (!fhStats.isFile()) {
      await fh.close()
      return { status: 'unsafe', reason: `Non-regular file at ${relPath}.` }
    }
    return { status: 'ok', fh, size: fhStats.size }
  } catch (error) {
    await fh.close()
    if (isEnoentError(error)) {
      return { status: 'missing' }
    }
    return { status: 'unsafe', reason: formatFsUnsafeReason('stat', relPath, error) }
  }
}

function countLessonEntries(markdown: string): number {
  let count = 0
  let inFence = false
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (/^`{3,}/u.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence || trimmed.length === 0 || trimmed.startsWith('>')) {
      continue
    }
    if (/^(?:-\s+|###\s+|\d+\.\s+)/u.test(trimmed)) {
      count += 1
    }
  }
  return count
}

async function inspectLayer1Lessons(resolvedRepoRoot: string): Promise<Layer1LessonsHealth> {
  const relPath = veSharedLessonsRel()
  const opened = await safeOpenReadOnlyNoFollow(resolvedRepoRoot, VE_LESSONS_DIR_SEGMENTS, '03-lessons.md', relPath)
  if (opened.status === 'missing') {
    return {
      path: relPath,
      status: 'missing',
      totalBytes: 0,
      entryCount: null,
      needsCuration: false,
    }
  }
  if (opened.status === 'unsafe') {
    return {
      path: relPath,
      status: 'unsafe',
      totalBytes: 0,
      entryCount: null,
      needsCuration: false,
      reason: opened.reason,
    }
  }

  const { fh, size } = opened
  try {
    if (size > MAX_LESSONS_HEALTH_READ_BYTES) {
      return {
        path: relPath,
        status: 'oversized',
        totalBytes: size,
        entryCount: null,
        needsCuration: true,
        reason: `File size ${size} bytes exceeds safe inspection cap (${MAX_LESSONS_HEALTH_READ_BYTES} bytes); skipped full read.`,
      }
    }
    const buf = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await fh.read(buf, offset, size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const content = buf.subarray(0, offset).toString('utf8')
    const entryCount = countLessonEntries(content)
    const needsCuration = offset >= LAYER1_LESSONS_CURATION_BYTES || entryCount >= LAYER1_LESSONS_CURATION_ENTRIES
    return {
      path: relPath,
      status: 'ok',
      totalBytes: offset,
      entryCount,
      needsCuration,
    }
  } catch (error) {
    if (isEnoentError(error)) {
      return {
        path: relPath,
        status: 'missing',
        totalBytes: 0,
        entryCount: null,
        needsCuration: false,
      }
    }
    return {
      path: relPath,
      status: 'unsafe',
      totalBytes: 0,
      entryCount: null,
      needsCuration: false,
      reason: formatFsUnsafeReason('read', relPath, error),
    }
  } finally {
    await fh.close()
  }
}

async function inspectLayer2RoleLessons(
  resolvedRepoRoot: string,
  role: RoleLessonRole,
): Promise<Layer2RoleLessonsHealth> {
  const relPath = veRoleLessonsRel(role)
  const opened = await safeOpenReadOnlyNoFollow(resolvedRepoRoot, [...VE_LESSONS_ROLES_DIR_SEGMENTS, role], 'lessons.md', relPath)
  if (opened.status === 'missing') {
    return {
      role,
      path: relPath,
      status: 'missing',
      totalBytes: 0,
      budgetBytes: MAX_ROLE_LESSONS_INJECT_BYTES,
      warnBytes: ROLE_LESSONS_WARN_BYTES,
      nearBudget: false,
      truncated: false,
    }
  }
  if (opened.status === 'unsafe') {
    return {
      role,
      path: relPath,
      status: 'unsafe',
      totalBytes: 0,
      budgetBytes: MAX_ROLE_LESSONS_INJECT_BYTES,
      warnBytes: ROLE_LESSONS_WARN_BYTES,
      nearBudget: false,
      truncated: false,
      reason: opened.reason,
    }
  }

  const { fh, size } = opened
  try {
    if (size > MAX_LESSONS_HEALTH_READ_BYTES) {
      return {
        role,
        path: relPath,
        status: 'oversized',
        totalBytes: size,
        budgetBytes: MAX_ROLE_LESSONS_INJECT_BYTES,
        warnBytes: ROLE_LESSONS_WARN_BYTES,
        nearBudget: true,
        truncated: true,
        reason: `File size ${size} bytes exceeds safe inspection cap (${MAX_LESSONS_HEALTH_READ_BYTES} bytes); skipped full read.`,
      }
    }
    return {
      role,
      path: relPath,
      status: 'ok',
      totalBytes: size,
      budgetBytes: MAX_ROLE_LESSONS_INJECT_BYTES,
      warnBytes: ROLE_LESSONS_WARN_BYTES,
      nearBudget: size >= ROLE_LESSONS_WARN_BYTES,
      truncated: size > MAX_ROLE_LESSONS_INJECT_BYTES,
    }
  } finally {
    await fh.close()
  }
}

/**
 * Strictly read-only, zero-write health inspector for repo-local Layer 1
 * `.memory/ve/lessons/03-lessons.md` and optional Layer 2 `.memory/ve/lessons/roles/<role>/lessons.md`.
 *
 * Enforces per-segment non-following `lstat`, leaf `O_RDONLY | O_NOFOLLOW` open,
 * `fh.stat()` regular-file verification, and a hard `<= 1_048_576`-byte read cap
 * (oversized files return byte counts and warnings safely without loading full contents).
 *
 * @param repoRoot - Absolute or relative path to the target repository root.
 * @param role - Optional Layer 2 role (`foreman`, `impl-lead`, or `audit-lead`) to inspect.
 * @returns Read-only health snapshot for Layer 1 and (when requested) Layer 2 lessons.
 */
export async function inspectRepoLessonsHealth(
  repoRoot: string,
  role?: RoleLessonRole,
): Promise<RepoLessonsHealthReport> {
  const resolvedRepoRoot = resolve(repoRoot)
  const layer1 = await inspectLayer1Lessons(resolvedRepoRoot)
  if (role === undefined) {
    return { repoRoot: resolvedRepoRoot, layer1 }
  }
  const layer2 = await inspectLayer2RoleLessons(resolvedRepoRoot, role)
  return { repoRoot: resolvedRepoRoot, layer1, layer2 }
}
