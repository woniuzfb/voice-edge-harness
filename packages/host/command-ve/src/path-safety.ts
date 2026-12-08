/**
 * Four-layer path, symlink, and payload safety validator using non-following `lstat` semantics.
 *
 * @module @deepseek-ai/dsh-command-ve/path-safety
 */

import { createHash } from 'node:crypto'
import { lstat, readFile, readlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { ManifestChange, PathValidationResult } from './types.ts'

const FORBIDDEN_TOP_SEGMENTS: ReadonlySet<string> = new Set(['.git', '.memory'])
const MODE_PATTERN = /^[0-7]{3,4}$/u
const SHA256_PATTERN = /^[a-f0-9]{64}$/u

/**
 * Compute a lowercase hexadecimal SHA-256 digest of text or binary data.
 *
 * @param content - UTF-8 string or raw bytes to hash.
 * @returns 64-character lowercase hexadecimal SHA-256 digest.
 */
export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Check whether an errno error represents `ENOENT`.
 *
 * @param error - Unknown thrown value.
 * @returns `true` when `error` has code `ENOENT`.
 */
function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * Verify that `candidatePath` stays strictly inside `resolvedRoot` (not equal to root or escaping).
 *
 * @param resolvedRoot - Absolute root directory path.
 * @param candidatePath - Absolute candidate path.
 * @returns Relative POSIX path inside root, or `null` if outside/equal to root.
 */
function relativeInsideRoot(resolvedRoot: string, candidatePath: string): string | null {
  const rel = relative(resolvedRoot, candidatePath).replaceAll('\\', '/')
  if (rel.length === 0 || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    return null
  }
  return rel
}

/**
 * Layer 1: Lexical normalization and path-escape rejection.
 *
 * Rejects empty paths, NUL bytes, absolute paths, drive prefixes, `.` / `..` segments,
 * empty segments, `.git/` or `.memory/` subtrees, and paths outside an optional allowlist.
 *
 * @param relPath - Candidate repository-relative path.
 * @param allowlistPrefixes - Optional allowed path prefixes.
 * @returns Validation result with normalized POSIX path when valid.
 */
export function validateRelativePath(
  relPath: string,
  allowlistPrefixes?: readonly string[],
): PathValidationResult {
  if (relPath.length === 0 || relPath.includes('\0')) {
    return {
      valid: false,
      reason: 'Path must be a non-empty repo-relative POSIX string without NUL bytes (e.g. "src/file.ts").',
    }
  }
  const posixPath = relPath.replaceAll('\\', '/')
  if (posixPath.startsWith('/') || /^[a-zA-Z]:/u.test(posixPath)) {
    return {
      valid: false,
      reason: `Absolute paths are forbidden: ${relPath}. Use a repo-relative POSIX path without leading "/" or drive letters (e.g. "src/file.ts").`,
    }
  }
  const segments = posixPath.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return {
        valid: false,
        reason: `Invalid or escaping path segment in: ${relPath}. Remove empty segments, ".", and ".." so the path stays relative to the repository root.`,
      }
    }
  }
  const topSegment = String(segments[0])
  if (FORBIDDEN_TOP_SEGMENTS.has(topSegment)) {
    return {
      valid: false,
      reason: `Protected directory is forbidden: ${topSegment}. Target a repository-relative path outside .git/ and .memory/.`,
    }
  }

  const normalizedPath = segments.join('/')
  if (allowlistPrefixes !== undefined && allowlistPrefixes.length > 0) {
    const allowed = allowlistPrefixes.some((rawPrefix) => {
      const prefix = rawPrefix.replaceAll('\\', '/').replace(/\/+$/u, '')
      return normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`)
    })
    if (!allowed) {
      return {
        valid: false,
        reason: `Path is outside allowed write scope: ${normalizedPath}. Allowed prefixes: ${allowlistPrefixes.join(', ')}.`,
      }
    }
  }

  return { valid: true, normalizedPath }
}

/**
 * Layer 3: Validate that a symlink's target resolves strictly within `rootDir`
 * and does not point into `.git/` or `.memory/`.
 *
 * @param rootDir - Absolute root directory boundary.
 * @param linkRelPath - Validated repository-relative path of the symlink itself.
 * @param symlinkTarget - Raw symlink target string.
 * @returns Validation result with the target's normalized root-relative path.
 */
export function validateSymlinkTarget(
  rootDir: string,
  linkRelPath: string,
  symlinkTarget: string,
): PathValidationResult {
  if (symlinkTarget.length === 0 || symlinkTarget.includes('\0')) {
    return {
      valid: false,
      reason: 'Symlink target must be a non-empty relative path free of NUL bytes resolving inside the repository root.',
    }
  }
  const resolvedRoot = resolve(rootDir)
  const linkDir = dirname(join(resolvedRoot, linkRelPath))
  const resolvedTarget = resolve(linkDir, symlinkTarget)
  const relToRoot = relativeInsideRoot(resolvedRoot, resolvedTarget)
  if (relToRoot === null) {
    return {
      valid: false,
      reason: `Symlink target escapes root boundary: ${symlinkTarget}. Point the symlink to a target inside the repository root (outside .git/ and .memory/).`,
    }
  }
  const firstSegment = String(relToRoot.split('/')[0])
  if (FORBIDDEN_TOP_SEGMENTS.has(firstSegment)) {
    return {
      valid: false,
      reason: `Symlink target points into protected directory: ${firstSegment}. Retarget the symlink outside .git/ and .memory/.`,
    }
  }
  return { valid: true, normalizedPath: relToRoot }
}

/**
 * Layer 2: Walk every existing parent component and the leaf with non-following `lstat`.
 *
 * Rejects any intermediate symlink directory, non-directory parent component,
 * escaping leaf symlink, or missing leaf when `allowMissingLeaf` is `false`.
 *
 * @param rootDir - Absolute root directory boundary.
 * @param relPath - Candidate relative path inside `rootDir`.
 * @param options - Optional allowlist prefixes and missing-leaf permission.
 * @returns Validation result with normalized POSIX path when valid.
 */
export async function validatePathInRoot(
  rootDir: string,
  relPath: string,
  options?: {
    readonly allowlistPrefixes?: readonly string[] | undefined
    readonly allowMissingLeaf?: boolean | undefined
  },
): Promise<PathValidationResult> {
  const lexical = validateRelativePath(relPath, options?.allowlistPrefixes)
  if (!lexical.valid) return lexical

  const resolvedRoot = resolve(rootDir)
  const segments = lexical.normalizedPath.split('/')
  let current = resolvedRoot

  for (const [i, segment] of segments.entries()) {
    current = join(current, segment)
    const isLeaf = i === segments.length - 1
    try {
      const stats = await lstat(current)
      if (!isLeaf) {
        if (stats.isSymbolicLink()) {
          return {
            valid: false,
            reason: `Intermediate symlink directory is forbidden: ${segments.slice(0, i + 1).join('/')}. Replace the symlink with a real directory inside the repository.`,
          }
        }
        if (!stats.isDirectory()) {
          return {
            valid: false,
            reason: `Parent path component is not a directory: ${segments.slice(0, i + 1).join('/')}. Ensure every parent segment is an existing directory.`,
          }
        }
      } else if (stats.isSymbolicLink()) {
        const target = await readlink(current)
        const targetCheck = validateSymlinkTarget(resolvedRoot, lexical.normalizedPath, target)
        if (!targetCheck.valid) return targetCheck
      }
    } catch (error) {
      if (isEnoent(error)) {
        if (options?.allowMissingLeaf !== true) {
          return {
            valid: false,
            reason: `Target path does not exist: ${lexical.normalizedPath}. Create the file/parent directories or verify the relative path.`,
          }
        }
        return lexical
      }
      throw error
    }
  }

  return lexical
}

/**
 * Layer 4: Validate a `manifest.json -> attempts[].changes[]` entry and bind its
 * `entry_type`, `mode`, `size_bytes`, `sha256`, and `symlink_target` against an optional payload tree.
 *
 * @param rootDir - Target repository or sandbox root boundary.
 * @param change - Manifest change descriptor to verify.
 * @param payloadRoot - Optional directory containing staged payload files for `add`/`modify`.
 * @param allowlistPrefixes - Optional allowed write-scope prefixes.
 * @returns Validation result indicating whether the change and payload are safe and authentic.
 */
export async function validateChangePayload(
  rootDir: string,
  change: ManifestChange,
  payloadRoot?: string,
  allowlistPrefixes?: readonly string[],
): Promise<PathValidationResult> {
  const pathCheck = await validatePathInRoot(rootDir, change.path, {
    allowlistPrefixes,
    allowMissingLeaf: true,
  })
  if (!pathCheck.valid) return pathCheck

  if (!MODE_PATTERN.test(change.mode)) {
    return {
      valid: false,
      reason: `Invalid octal file mode: ${change.mode}. Provide a 3- or 4-digit octal string (e.g. "0644" or "0755").`,
    }
  }
  if (!Number.isInteger(change.size_bytes) || change.size_bytes < 0) {
    return {
      valid: false,
      reason: `Invalid size_bytes: ${String(change.size_bytes)}. Provide a non-negative integer byte count matching the payload.`,
    }
  }
  if (!SHA256_PATTERN.test(change.sha256)) {
    return {
      valid: false,
      reason: `Invalid sha256 digest: ${change.sha256}. Provide a 64-character lowercase hexadecimal SHA-256 digest.`,
    }
  }

  if (change.entry_type === 'symlink') {
    if (change.symlink_target === undefined) {
      return {
        valid: false,
        reason: `Symlink change is missing symlink_target: ${pathCheck.normalizedPath}. Set symlink_target to the link target path inside the repository.`,
      }
    }
    const symlinkCheck = validateSymlinkTarget(rootDir, pathCheck.normalizedPath, change.symlink_target)
    if (!symlinkCheck.valid) return symlinkCheck
  }

  if (payloadRoot !== undefined && (change.op === 'add' || change.op === 'modify')) {
    const payloadPathCheck = await validatePathInRoot(payloadRoot, pathCheck.normalizedPath, {
      allowMissingLeaf: false,
    })
    if (!payloadPathCheck.valid) return payloadPathCheck

    const fullPayloadPath = join(resolve(payloadRoot), pathCheck.normalizedPath)
    const stats = await lstat(fullPayloadPath)
    if (change.entry_type === 'symlink') {
      if (!stats.isSymbolicLink()) {
        return {
          valid: false,
          reason: `Payload entry_type mismatch (expected symlink): ${pathCheck.normalizedPath}. Update entry_type to "file" or stage a symlink payload.`,
        }
      }
      const actualTarget = await readlink(fullPayloadPath)
      if (actualTarget !== change.symlink_target) {
        return {
          valid: false,
          reason: `Payload symlink_target mismatch: ${pathCheck.normalizedPath}. Sync symlink_target with the staged symlink target.`,
        }
      }
      const actualSize = Buffer.byteLength(actualTarget, 'utf8')
      const actualHash = sha256Hex(actualTarget)
      if (actualSize !== change.size_bytes || actualHash !== change.sha256) {
        return {
          valid: false,
          reason: `Payload symlink metadata mismatch: ${pathCheck.normalizedPath}. Recompute size_bytes and sha256 from the UTF-8 symlink target string.`,
        }
      }
    } else {
      if (!stats.isFile()) {
        return {
          valid: false,
          reason: `Payload entry_type mismatch (expected file): ${pathCheck.normalizedPath}. Update entry_type to "symlink" or stage a regular file payload.`,
        }
      }
      const expectedMode = Number.parseInt(change.mode, 8) & 0o777
      const actualMode = stats.mode & 0o777
      if (actualMode !== expectedMode) {
        return {
          valid: false,
          reason: `Payload mode mismatch for ${pathCheck.normalizedPath}: expected ${expectedMode.toString(8).padStart(3, '0')}, got ${actualMode.toString(8).padStart(3, '0')}. Sync mode with the staged file permissions.`,
        }
      }
      const bytes = await readFile(fullPayloadPath)
      if (bytes.byteLength !== change.size_bytes) {
        return {
          valid: false,
          reason: `Payload size_bytes mismatch: ${pathCheck.normalizedPath} (expected ${change.size_bytes}, got ${bytes.byteLength}). Update size_bytes to match the staged file.`,
        }
      }
      const actualHash = sha256Hex(bytes)
      if (actualHash !== change.sha256) {
        return {
          valid: false,
          reason: `Payload sha256 mismatch: ${pathCheck.normalizedPath}. Recompute sha256 from the staged file bytes.`,
        }
      }
    }
  }

  return pathCheck
}
