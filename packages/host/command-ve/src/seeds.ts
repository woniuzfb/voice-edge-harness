/**
 * Lossless seed initialization and version migration with `meta.json` tracking
 * and permanent auto-upgrade exclusion for `CONSTITUTION.md`.
 *
 * @module @deepseek-ai/dsh-command-ve/seeds
 */

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolvePackageRoot } from './asset-root.ts'
import { sha256Hex } from './path-safety.ts'
import { parseJsonSafe, validateSeedMetaFile } from './schemas.ts'
import type { SeedMetaFile, SeedUpgradeAction, SeedUpgradeReport } from './types.ts'

/** Current bundled seed specification version. */
export const SEED_VERSION = '2.10.0'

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
