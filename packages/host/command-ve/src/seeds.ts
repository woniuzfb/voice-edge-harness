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
export const SEED_VERSION = '2.24.0'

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

/**
 * Render a `RoleLessonsReadResult` into a uniform prompt section for Foreman,
 * Audit Team Lead, or Implementation Team Lead startup contexts.
 *
 * @param result - Result returned by `readRoleLessons`.
 * @returns Multiline prompt section with application instructions or safe degradation notice.
 */
export function formatRoleLessonsSection(result: RoleLessonsReadResult): string {
  if (result.status === 'ok') {
    return [
      `[Layer 2 ${result.role} Lessons (${result.path})]`,
      `- STARTUP MANDATORY GATE: before entering main drafting/audit/implementation work, self-check and curate this role-exclusive Layer 2 lessons file first (read the full file if truncated; if near or over the 10 KiB budget or containing stale backlog, back up to \`.memory/ve/history/\` and compact/archive older items to \`.memory/ve/roles/${result.role}/ARCHIVE.md\` right away so it stays <= 10 KiB). Apply relevant lessons below during this run and record which lesson items were applied or skipped (with brief rationale).`,
      result.content.trimEnd(),
    ].join('\n')
  }
  if (result.status === 'missing') {
    return [
      `[Layer 2 ${result.role} Lessons (${result.path})]`,
      `- No role lessons file found yet at ${result.path}; proceed normally and record new ${result.role}-specific lessons there as needed.`,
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
