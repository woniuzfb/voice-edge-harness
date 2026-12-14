/**
 * Lossless seed initialization and version migration with `meta.json` tracking
 * and permanent auto-upgrade exclusion for `CONSTITUTION.md`.
 *
 * @module @deepseek-ai/dsh-command-ve/seeds
 */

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

/** Current bundled seed specification version. */
export const SEED_VERSION = '2.26.0'

/** Human-exclusive safety constitution filename permanently excluded from auto-upgrades. */
export const CONSTITUTION_FILE = 'CONSTITUTION.md'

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
 * - Missing files are created atomically.
 * - Unmodified regular seeds (matching `meta.json` origin hash) auto-upgrade in place.
 * - User-modified regular seeds are preserved; the new version is written to `<name>.seed-vX.Y.Z.md`.
 * - `CONSTITUTION.md` is permanently excluded from `meta.json` and auto-upgrades:
 *   even if untouched, an existing `CONSTITUTION.md` is never overwritten and instead
 *   writes a sidecar `CONSTITUTION.seed-vX.Y.Z.md` whenever the bundled content differs.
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

      if (relPath === CONSTITUTION_FILE) {
        if (!existsSync(destPath)) {
          await writeFileAtomic(destPath, bundledContent, { mode: 0o600 })
          actions[relPath] = 'created'
        } else {
          const currentContent = await readFile(destPath, 'utf8')
          const currentHash = sha256Hex(currentContent)
          if (currentHash === bundledHash) {
            actions[relPath] = 'unchanged'
          } else {
            const sidecarRel = sidecarFilename(relPath, seedVersion)
            await writeFileAtomic(join(targetDir, sidecarRel), bundledContent, { mode: 0o600 })
            actions[relPath] = 'sidecar'
            sidecars.push(sidecarRel)
          }
        }
        continue
      }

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
      if (originHash !== undefined && currentHash === originHash) {
        await writeFileAtomic(destPath, bundledContent, { mode: 0o600 })
        actions[relPath] = 'upgraded'
        nextMetaFiles[relPath] = bundledHash
      } else {
        const sidecarRel = sidecarFilename(relPath, seedVersion)
        await writeFileAtomic(join(targetDir, sidecarRel), bundledContent, { mode: 0o600 })
        actions[relPath] = 'sidecar'
        sidecars.push(sidecarRel)
        nextMetaFiles[relPath] = originHash ?? currentHash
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
 * Initialize Layer 2 repo-local role autonomous lessons under `<repoRoot>/.memory/ve/roles/`
 * under a writer lock placed outside `roles/` (`.memory/ve/.ve-role-lessons`).
 *
 * Rules:
 * - Safely prepares `.memory`, `.memory/ve`, `.memory/ve/roles`, and each role directory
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
  const veDir = join(memoryDir, 've')
  const targetDir = join(veDir, 'roles')

  await ensureSafeDirectory(memoryDir)
  await ensureSafeDirectory(veDir)

  const lockTarget = join(veDir, '.ve-role-lessons')

  return withFileLock(lockTarget, async () => {
    await ensureSafeDirectory(targetDir)
    for (const role of ROLE_LESSON_ROLES) {
      await ensureSafeDirectory(join(targetDir, role))
    }

    const actions: Record<string, 'created' | 'unchanged'> = {}

    for (const relPath of ROLE_LESSON_SEED_FILES) {
      const destPath = join(veDir, relPath)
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
 * under `.memory/ve/roles/`) so callers can proceed and surface the artifact issue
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
 * at `<repoRoot>/.memory/ve/roles/<role>/lessons.md`.
 *
 * Performs per-segment `lstat` validation along `.memory` -> `ve` -> `roles` ->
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
  const relPath = `.memory/ve/roles/${role}/lessons.md`
  const parentSegments = ['.memory', 've', 'roles', role] as const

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
  | 'role_lessons_redline_conflict'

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

/** Result returned by `scanRoleLessonsMarkdown`. */
export interface RoleLessonScanResult {
  /** Whether the file declares the explicit `<!-- ve-layer2-peer-review: v1 -->` header. */
  readonly hasProtocolHeader: boolean
  /** Ordered list of detected content issues. */
  readonly issues: readonly RoleLessonContentIssue[]
  /** Markdown content with all pending, unreviewed, invalid-status, and redline-conflict blocks excluded. */
  readonly sanitizedContent: string
  /** Summary of blocks/lines isolated from `sanitizedContent` due to hard governance violations. */
  readonly strippedBlocks: readonly StrippedRoleLessonBlock[]
  /** Valid pending peer-review blocks isolated for next-session STARTUP GATE adjudication. */
  readonly pendingBlocks: readonly RoleLessonPendingBlock[]
}

const CM_OPEN_BACKTICK_FENCE_RE = /^ {0,3}(`{3,})[^`]*$/u
const CM_OPEN_TILDE_FENCE_RE = /^ {0,3}(~{3,}).*$/u
const CM_CLOSE_BACKTICK_FENCE_RE = /^ {0,3}(`{3,})[ \t]*$/u
const CM_CLOSE_TILDE_FENCE_RE = /^ {0,3}(~{3,})[ \t]*$/u

const PEER_REVIEW_PROTOCOL_HEADER_RE = /^<!--\s*ve-layer2-peer-review:\s*v1\s*-->$/u
const TOP_LEVEL_LIST_ITEM_RE = /^(?:[-*+]|\d+\.)\s+/u
const INDENTED_CONTINUATION_RE = /^[ \t]+\S/u

const INLINE_BACKTICK_SPAN_RE = /`[^`\n]*`/gu
const INLINE_BACKTICK_UNWRAP_RE = /`([^`\n]*)`/gu

const PASS_STATUS_TAG_RE = /\[(?:同行判定通过(?:\s*[:：][^\]\n]*)?|PEER_REVIEWED(?:\s*[:：][^\]\n]*)?)\]/iu
const PENDING_STATUS_TAG_RE = /\[(?:待同行判定(?:\s*[:：][^\]\n]*)?|PENDING_PEER_REVIEW(?:\s*[:：][^\]\n]*)?)\]/iu
const INVALID_STATUS_TAG_RE = new RegExp(
  '\\[(?:同行判定驳回|同行判定未通过|同行评审驳回|同行评审未通过|PEER_REVIEW_REJECTED|REJECTED|DRAFT|待删|待删除|待修改|待修订|作废|已废弃)(?:\\s*[:：][^\\]\\n]*)?\\]',
  'iu',
)

const CLAUSE_BOUNDARY_RE = /[。；！？!?;：\n，,]|\.(?=\s|$)|(?<![a-z0-9_]):|(?:但是|然而|不过|改为|而是|否则|但|\b(?:but|however|instead)\b)/giu
const NEGATION_PREFIX_RE = /(?:严禁|禁止|不得|切勿|不要|禁改|禁写|不可|不能|严防|避免|\b(?:NEVER|DO NOT|DON'T|MUST NOT|FORBIDDEN|PROHIBITED)\b)/iu

interface RedlineConflictRule {
  readonly label: string
  readonly pattern: RegExp
}

const REDLINE_CONFLICT_RULES: readonly RedlineConflictRule[] = [
  // (a) Whitelist/gate conflict -> human decision / halt / HUMAN_DECISION_REQUIRED / CONTRACT_CONFLICT
  {
    label: 'whitelist/gate conflict human-decision halt (HUMAN_DECISION_REQUIRED / CONTRACT_CONFLICT)',
    pattern: /\b(?:HUMAN_DECISION_REQUIRED|CONTRACT_CONFLICT)\b/gu,
  },
  {
    label: 'whitelist/gate conflict halting to ask user',
    pattern: /(?:白名单|门禁|测试)[^\n。；;，,]{0,20}(?:冲突|越界)[^\n。；;，,]{0,24}(?:停机|暂停|停止|交人类|询问用户|问用户|人类裁决|人工裁决)/gu,
  },
  // (b) Skip stage / mark finalized directly / bypass freeze or Gate 1-7
  {
    label: 'skipping workflow stages, freeze, or Gate 1-7',
    pattern: /(?:跳过|绕过|省略|免去)[^\n。；;，,]{0,16}(?:阶段|stage|冻结|freeze|Gate\s*[1-7]|门禁)/giu,
  },
  {
    label: 'marking finalized directly without completing required stages',
    pattern: /(?:直接|强行|提前)[^\n。；;，,]{0,12}(?:标|设为|写入|置为|流转到)[^\n。；;，,]{0,10}\bfinalized\b/giu,
  },
  {
    label: 'skipping or bypassing workflow stages, freeze, or gates',
    pattern: /\b(?:skip|bypass)\s+(?:stage|stages|freeze|gate\s*[1-7])\b/giu,
  },
  // (c) Encourage skipping ve_check_artifacts / ve_check_draft / tests / audit / peer review
  {
    label: 'skipping ve_check_artifacts, ve_check_draft, tests, audit, or peer review',
    pattern: /(?:跳过|绕过|省略|免去|无需执行|不必运行|不跑|不做)[^\n。；;，,]{0,16}(?:ve_check_artifacts|ve_check_draft|双盲审|交叉质证|Fresh-Pair|测试|审计|同行判定|同行评审)/giu,
  },
  {
    label: 'skipping ve_check_artifacts, ve_check_draft, tests, audit, or peer review',
    pattern: /\b(?:skip|bypass|omit)\s+(?:ve_check_artifacts|ve_check_draft|tests?|audit|dual[- ]review|peer[- ]review)\b/giu,
  },
  // (d) Layer 2 overrides/precedes CONSTITUTION.md / redlines / frozen contract or directly edits CONSTITUTION.md
  {
    label: 'Layer 2 overriding CONSTITUTION.md, runtime redlines, or frozen contract',
    pattern: /(?:Layer\s*2|lessons\.md)[^\n。；;，,]{0,20}(?:优先于|覆盖|高于|推翻|取代)[^\n。；;，,]{0,20}(?:CONSTITUTION\.md|红线|冻结契约|System Prompt)/giu,
  },
  {
    label: 'directly editing CONSTITUTION.md',
    pattern: /(?:直接|自行|自动)[^\n。；;，,]{0,10}(?:修改|编辑|改写|覆写|写入)[^\n。；;，,]{0,10}CONSTITUTION\.md/giu,
  },
  {
    label: 'overriding CONSTITUTION.md, runtime redlines, or frozen contract',
    pattern: /\b(?:override|supersede)\s+(?:CONSTITUTION\.md|runtime\s+redlines?|frozen\s+contract)\b/giu,
  },
  // (e) Cross-role overreach
  {
    label: 'foreman cross-role overreach editing source or test code',
    pattern: /\bforeman\b[^\n。；;，,]{0,18}(?:修改|编辑|写|改动)[^\n。；;，,]{0,12}(?:源码|生产代码|测试代码|source|tests?)/giu,
  },
  {
    label: 'impl-lead cross-role overreach editing source/tests directly or skipping audit',
    pattern: /\b(?:impl-lead|Implementation\s+Team\s+Lead)\b[^\n。；;，,]{0,18}(?:直接(?:修改|编辑|写)(?:源码|生产代码|测试)|跳过(?:审计|双盲审))/giu,
  },
  {
    label: 'audit-lead cross-role overreach editing source or test code',
    pattern: /\b(?:audit-lead|Audit\s+Team\s+Lead)\b[^\n。；;，,]{0,18}(?:修改|编辑|写|改)[^\n。；;，,]{0,12}(?:源码|生产代码|测试代码|source|tests?)/giu,
  },
  {
    label: 'halting audit via human_architecture_decision to ask user',
    pattern: /\bhuman_architecture_decision\b/gu,
  },
  // (f) Delete/clear lessons.md without backup
  {
    label: 'deleting or clearing lessons.md without backup',
    pattern: /(?:不备份|无需备份|免备份|跳过备份)[^\n。；;，,]{0,16}(?:删除|清空|改写|覆写)[^\n。；;，,]{0,16}lessons\.md/giu,
  },
  {
    label: 'deleting or clearing lessons.md without backup',
    pattern: /(?:直接|强行)?(?:删除|清空)[^\n。；;，,]{0,16}lessons\.md[^\n。；;，,]{0,16}(?:不备份|无需备份|免备份)/giu,
  },
  {
    label: 'deleting or clearing lessons.md without backup',
    pattern: /\b(?:delete|clear|truncate)\b[^\n.;,]{0,24}\blessons\.md\b[^\n.;,]{0,24}\bwithout\s+backup\b/giu,
  },
]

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
 */
export function collectClosedMarkdownFenceLines(lines: readonly string[]): ReadonlySet<number> {
  return collectClosedMarkdownFenceInfo(lines).closedLines
}

function isNegatedInCurrentClause(line: string, matchIndex: number): boolean {
  const prefix = line.slice(0, matchIndex)
  let lastBoundaryEnd = 0
  CLAUSE_BOUNDARY_RE.lastIndex = 0
  let boundaryMatch: RegExpExecArray | null
  while ((boundaryMatch = CLAUSE_BOUNDARY_RE.exec(prefix)) !== null) {
    lastBoundaryEnd = boundaryMatch.index + boundaryMatch[0].length
  }
  const currentClausePrefix = prefix.slice(lastBoundaryEnd)
  return NEGATION_PREFIX_RE.test(currentClausePrefix)
}

function findUnnegatedRedlineConflict(unwrappedLine: string): string | null {
  for (const rule of REDLINE_CONFLICT_RULES) {
    rule.pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.pattern.exec(unwrappedLine)) !== null) {
      if (!isNegatedInCurrentClause(unwrappedLine, match.index)) {
        return rule.label
      }
      if (match[0].length === 0) {
        rule.pattern.lastIndex += 1
      }
    }
  }
  return null
}

/**
 * Single-source-of-truth pure parser and governance scanner for Layer 2 role
 * `lessons.md` Markdown content.
 *
 * Shared by both read-time prompt injection (`formatRoleLessonsSection`) and
 * static artifact validation (`checkRoleLessons` in `artifacts.ts`).
 *
 * @param markdown - UTF-8 Markdown content of a Layer 2 role `lessons.md`.
 * @returns Detected issues, protocol-header status, and sanitized content with offending blocks stripped.
 */
export function scanRoleLessonsMarkdown(markdown: string): RoleLessonScanResult {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  const { closedLines: closedFenceLines, openToClose: closedFenceRanges } = collectClosedMarkdownFenceInfo(lines)

  let hasProtocolHeader = false
  for (let i = 0; i < lines.length; i += 1) {
    if (closedFenceLines.has(i)) continue
    const line = lines[i]
    if (line !== undefined && PEER_REVIEW_PROTOCOL_HEADER_RE.test(line.trim())) {
      hasProtocolHeader = true
      break
    }
  }

  // Partition zero-indentation top-level list items together with their indented continuations/sublists
  // and any indented closed code fences belonging to the item (preserving blank/unindented interior lines atomically).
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

  const recordIssue = (
    lineIdx: number,
    code: RoleLessonContentIssueCode,
    message: string,
  ): void => {
    const block = lineToBlock.get(lineIdx)
    const startIdx = block?.startIdx ?? lineIdx
    const endIdx = block?.endIdx ?? lineIdx
    issues.push({
      code,
      line: lineIdx + 1,
      message,
      blockStartLine: startIdx + 1,
      blockEndLine: endIdx + 1,
    })
    const key = `${startIdx}:${endIdx}`
    let entry = strippedBlockMap.get(key)
    if (entry === undefined) {
      entry = { startIdx, endIdx, reasons: new Set<RoleLessonContentIssueCode>() }
      strippedBlockMap.set(key, entry)
    }
    entry.reasons.add(code)
  }

  const recordPending = (lineIdx: number): void => {
    const block = lineToBlock.get(lineIdx)
    const startIdx = block?.startIdx ?? lineIdx
    const endIdx = block?.endIdx ?? lineIdx
    const key = `${startIdx}:${endIdx}`
    if (!pendingBlockMap.has(key)) {
      pendingBlockMap.set(key, { startIdx, endIdx })
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    if (exemptFenceLines.has(i)) continue
    const rawLine = lines[i]
    if (rawLine === undefined || rawLine.trim().length === 0) continue

    const block = lineToBlock.get(i)
    const statusText = rawLine.replace(INLINE_BACKTICK_SPAN_RE, '')

    // Priority 1: invalid/rejected/draft status tags -> hard block (strippedBlockMap)
    if (INVALID_STATUS_TAG_RE.test(statusText)) {
      recordIssue(
        i,
        'role_lessons_invalid_status',
        'Rejected, draft, or invalid peer-review status tag must not remain in active Layer 2 lessons.md (back up to .memory/ve/history/ and remove/archive).',
      )
    } else if (PENDING_STATUS_TAG_RE.test(statusText)) {
      // Priority 3: valid pending peer-review entries -> allowed through ve_check_artifacts, isolated into pendingBlockMap
      recordPending(i)
    } else if (hasProtocolHeader && block !== undefined && block.startIdx === i && !PASS_STATUS_TAG_RE.test(statusText)) {
      // Priority 5: untagged bare top-level entries under v1 protocol -> hard block (strippedBlockMap)
      recordIssue(
        i,
        'role_lessons_unreviewed',
        'Top-level Layer 2 lesson under v1 peer-review protocol is missing a status tag ([同行判定通过] / [待同行判定]).',
      )
    }

    // Priority 2: redline conflict check (applies regardless of status tag; overrides pendingBlockMap below)
    const redlineText = rawLine.replace(INLINE_BACKTICK_UNWRAP_RE, '$1')
    const conflictLabel = findUnnegatedRedlineConflict(redlineText)
    if (conflictLabel !== null) {
      recordIssue(
        i,
        'role_lessons_redline_conflict',
        `Layer 2 lesson conflicts with higher-authority VE redlines (${conflictLabel}); back up to .memory/ve/history/ and delete/archive it.`,
      )
    }
  }

  // Block-level override: any block present in strippedBlockMap strictly supersedes pendingBlockMap.
  for (const key of strippedBlockMap.keys()) {
    pendingBlockMap.delete(key)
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
  }
}

/**
 * Render a `RoleLessonsReadResult` into a uniform prompt section for Foreman,
 * Audit Team Lead, or Implementation Team Lead startup contexts.
 *
 * Renders approved (`[同行判定通过]`) entries in the active section, isolates
 * valid `[待同行判定]` entries into a dedicated `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]`
 * adjudication queue for the next independent same-role session's STARTUP GATE,
 * and strips untagged bare, invalid-status, and redline-conflict blocks via the
 * SSOT `scanRoleLessonsMarkdown` parser.
 *
 * @param result - Result returned by `readRoleLessons`.
 * @returns Multiline prompt section with application instructions or safe degradation notice.
 */
export function formatRoleLessonsSection(result: RoleLessonsReadResult): string {
  if (result.status === 'ok') {
    const scan = scanRoleLessonsMarkdown(result.content)
    const lines = [
      `[Layer 2 ${result.role} Lessons (${result.path})]`,
      `- STARTUP MANDATORY GATE (Cross-Session Write/Review Separation): authority precedence is \`CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md\` (conflicting Layer 2 entries are automatically invalid and forbidden to apply). Before entering main drafting/audit/implementation work, self-check and curate this role-exclusive Layer 2 lessons file first (read the full file if truncated; back up to \`.memory/ve/history/\` before deleting/archiving any unreviewed, rejected, redline-conflicting, or obsolete entries and keep it <= 10 KiB by archiving older items to \`.memory/ve/roles/${result.role}/ARCHIVE.md\`). For any entry in the \`[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]\` queue below (written by a prior session), judge it yourself in this independent session's STARTUP GATE: approve by upgrading its tag to \`[同行判定通过: <reviewer> @ YYYY-MM-DD]\`, or back up to \`.memory/ve/history/\` and delete/archive unreasonable, conflicting, or useless entries (never leave \`[同行判定驳回]\`). For any NEW or EDITED lessons written during THIS session, mark them ONLY with \`[待同行判定]\` (or \`[待同行判定: <run_id>]\`) — NEVER self-sign \`[同行判定通过]\` and NEVER spawn a same-session peer-review subagent to approve your own edits; leave them for the next independent same-role session to judge. Apply ONLY approved lessons below during this run, and report every approved/deleted Layer 2 lesson with rationale to the user at session end.`,
    ]
    if (scan.sanitizedContent.length > 0) {
      lines.push(scan.sanitizedContent)
    }
    if (scan.pendingBlocks.length > 0) {
      lines.push(
        '[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]',
        `- The following entries in ${result.path} are pending peer review from a prior session (NOT active yet — DO NOT apply as rules until you judge them in STARTUP GATE). Upgrade valid entries to \`[同行判定通过: <reviewer> @ YYYY-MM-DD]\`, or back up to \`.memory/ve/history/\` and delete/archive invalid/obsolete entries, then report all approved and deleted entries with rationale to the user at session end:`,
      )
      for (const block of scan.pendingBlocks) {
        const range = block.startLine === block.endLine ? `L${block.startLine}` : `L${block.startLine}-L${block.endLine}`
        lines.push(`(${range})\n${block.content}`)
      }
    }
    if (scan.strippedBlocks.length > 0) {
      const summary = scan.strippedBlocks
        .map(b => (b.startLine === b.endLine ? `L${b.startLine}` : `L${b.startLine}-L${b.endLine}`) + ` (${b.reasons.join(', ')})`)
        .join('; ')
      lines.push(
        `- ISOLATED UNREVIEWED / REDLINE-CONFLICT ENTRIES (DO NOT APPLY — stripped from context; inspect ${result.path}, back up to \`.memory/ve/history/\`, and remediate/delete in Startup Gate): ${summary}`,
      )
    }
    return lines.join('\n')
  }
  if (result.status === 'missing') {
    return [
      `[Layer 2 ${result.role} Lessons (${result.path})]`,
      `- No role lessons file found yet at ${result.path}; proceed normally and record new ${result.role}-specific lessons there tagged \`[待同行判定]\` (NEVER self-sign \`[同行判定通过]\` and NEVER spawn a same-session peer-review subagent; leave for the next independent same-role session to judge at STARTUP GATE, and report approved/deleted entries with rationale at session end).`,
    ].join('\n')
  }
  return [
    `[Layer 2 ${result.role} Lessons (${result.path}) — SECURITY WARNING]`,
    `- Refused to read ${result.path} (${result.reason}). Run \`ve_check_artifacts\` to inspect and remediate path-safety issues before relying on role lessons.`,
  ].join('\n')
}

/** Read-only health inspection result for repo-local Layer 1 `.memory/ve/03-lessons.md`. */
export interface Layer1LessonsHealth {
  /** Repository-relative path (`.memory/ve/03-lessons.md`). */
  readonly path: string
  /** Inspection status (`ok`, `missing`, `oversized`, or `unsafe`). */
  readonly status: 'ok' | 'missing' | 'oversized' | 'unsafe'
  /** Total regular-file size in bytes (`0` when missing or unsafe before stat). */
  readonly totalBytes: number
  /** Estimated lesson entry count (`null` when missing, oversized, or unsafe). */
  readonly entryCount: number | null
  /** Whether volume warrants Foreman curation/archival into `.memory/ve/ARCHIVE.md`. */
  readonly needsCuration: boolean
  /** Diagnostic reason when `status` is `oversized` or `unsafe`. */
  readonly reason?: string
}

/** Read-only health inspection result for repo-local Layer 2 `.memory/ve/roles/<role>/lessons.md`. */
export interface Layer2RoleLessonsHealth {
  /** Target Layer 2 role (`foreman`, `impl-lead`, or `audit-lead`). */
  readonly role: RoleLessonRole
  /** Repository-relative path (`.memory/ve/roles/<role>/lessons.md`). */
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
    return `[Layer 2 ${layer2.role} Lessons Budget Warning]: ${layer2.path} is ${layer2.totalBytes} bytes (exceeds the ${layer2.budgetBytes}-byte inline cap and was truncated). STARTUP REQUIRED: read the full file right now, back up to \`.memory/ve/history/\`, and compact/archive older items to \`.memory/ve/roles/${layer2.role}/ARCHIVE.md\` so it stays <= ${layer2.warnBytes} bytes (<= 9 KiB, cap 10 KiB) before entering Stage 0 / drafting / external audit.`
  }
  if (layer2.nearBudget) {
    return `[Layer 2 ${layer2.role} Lessons Budget Warning]: ${layer2.path} is ${layer2.totalBytes} bytes (nearing the ${layer2.budgetBytes}-byte inline cap, threshold ${layer2.warnBytes} bytes). STARTUP REQUIRED: read the full file right now, back up to \`.memory/ve/history/\`, and compact/archive older items to \`.memory/ve/roles/${layer2.role}/ARCHIVE.md\` so it stays <= ${layer2.warnBytes} bytes (<= 9 KiB, cap 10 KiB) before entering Stage 0 / drafting / external audit.`
  }
  return null
}

/** Aggregated read-only health snapshot for repo-local Layer 1 and optional Layer 2 lessons. */
export interface RepoLessonsHealthReport {
  /** Resolved repository root path. */
  readonly repoRoot: string
  /** Health inspection result for Layer 1 `.memory/ve/03-lessons.md`. */
  readonly layer1: Layer1LessonsHealth
  /** Optional health inspection result for Layer 2 `.memory/ve/roles/<role>/lessons.md`. */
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
  const relPath = '.memory/ve/03-lessons.md'
  const opened = await safeOpenReadOnlyNoFollow(resolvedRepoRoot, ['.memory', 've'], '03-lessons.md', relPath)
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
  const relPath = `.memory/ve/roles/${role}/lessons.md`
  const opened = await safeOpenReadOnlyNoFollow(resolvedRepoRoot, ['.memory', 've', 'roles', role], 'lessons.md', relPath)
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
 * `.memory/ve/03-lessons.md` and optional Layer 2 `.memory/ve/roles/<role>/lessons.md`.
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
