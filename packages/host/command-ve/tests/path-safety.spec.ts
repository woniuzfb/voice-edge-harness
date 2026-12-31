import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  sha256Hex,
  validateChangePayload,
  validatePathInRoot,
  validateRelativePath,
  validateSymlinkTarget,
} from '../src/path-safety.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Four-layer path & symlink safety validator (Oracle 5)', () => {
  it('enforces lexical normalization, forbidden directories, and allowlist prefixes', () => {
    expect(validateRelativePath('')).toMatchObject({ valid: false })
    expect(validateRelativePath('a\0b')).toMatchObject({ valid: false })
    expect(validateRelativePath('/etc/passwd')).toMatchObject({ valid: false })
    expect(validateRelativePath('C:\\Windows\\win.ini')).toMatchObject({ valid: false })
    expect(validateRelativePath('../escape.ts')).toMatchObject({ valid: false })
    expect(validateRelativePath('src/../escape.ts')).toMatchObject({ valid: false })
    expect(validateRelativePath('./src/a.ts')).toMatchObject({ valid: false })
    expect(validateRelativePath('src//a.ts')).toMatchObject({ valid: false })
    expect(validateRelativePath('.git/config')).toMatchObject({ valid: false })
    expect(validateRelativePath('.memory/ve/prompts/x.md')).toMatchObject({ valid: false })

    expect(validateRelativePath('packages/host/command-ve/src/index.ts', ['packages/host/command-ve/'])).toEqual({
      valid: true,
      normalizedPath: 'packages/host/command-ve/src/index.ts',
    })
    expect(validateRelativePath('packages/host/command-ve', ['packages/host/command-ve'])).toEqual({
      valid: true,
      normalizedPath: 'packages/host/command-ve',
    })
    expect(validateRelativePath('packages/other/a.ts', ['packages/host/command-ve'])).toMatchObject({
      valid: false,
    })
  })

  it('validates symlink targets strictly inside root and outside protected directories', async () => {
    const root = await makeTempDir('ve-symlink-target-')
    expect(validateSymlinkTarget(root, 'src/link.ts', '')).toMatchObject({ valid: false })
    expect(validateSymlinkTarget(root, 'src/link.ts', 'a\0b')).toMatchObject({ valid: false })
    expect(validateSymlinkTarget(root, 'src/link.ts', '../../outside.txt')).toMatchObject({ valid: false })
    expect(validateSymlinkTarget(root, 'src/link.ts', '../.git/HEAD')).toMatchObject({ valid: false })
    expect(validateSymlinkTarget(root, 'src/link.ts', '../.memory/secret.md')).toMatchObject({ valid: false })
    expect(validateSymlinkTarget(root, 'src/link.ts', './target.ts')).toEqual({
      valid: true,
      normalizedPath: 'src/target.ts',
    })
  })

  it('walks every parent component with non-following lstat and blocks intermediate symlink escape', async () => {
    const root = await makeTempDir('ve-lstat-root-')
    const outside = await makeTempDir('ve-lstat-outside-')
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'real.ts'), 'export const x = 1\n')
    await symlink(outside, join(root, 'escape-dir'))
    await symlink(join(outside, 'secret.txt'), join(root, 'src', 'bad-link.ts'))
    await symlink('./real.ts', join(root, 'src', 'good-link.ts'))

    // Reject intermediate symlink directory
    expect(await validatePathInRoot(root, 'escape-dir/file.ts', { allowMissingLeaf: true })).toMatchObject({
      valid: false,
    })
    // Reject non-directory parent component
    expect(await validatePathInRoot(root, 'src/real.ts/child.ts', { allowMissingLeaf: true })).toMatchObject({
      valid: false,
    })
    // Reject escaping leaf symlink
    expect(await validatePathInRoot(root, 'src/bad-link.ts')).toMatchObject({
      valid: false,
    })
    // Allow safe in-root leaf symlink and regular file
    expect(await validatePathInRoot(root, 'src/good-link.ts')).toEqual({
      valid: true,
      normalizedPath: 'src/good-link.ts',
    })
    expect(await validatePathInRoot(root, 'src/real.ts')).toEqual({
      valid: true,
      normalizedPath: 'src/real.ts',
    })
    // Reject missing leaf or missing parent directory unless allowMissingLeaf: true
    expect(await validatePathInRoot(root, 'src/missing.ts')).toMatchObject({ valid: false })
    const missingParent = await validatePathInRoot(root, 'missing-parent/file.ts', { allowMissingLeaf: false })
    expect(missingParent.valid).toBe(false)
    if (!missingParent.valid) {
      expect(missingParent.reason).toContain('does not exist')
    }
    expect(await validatePathInRoot(root, 'src/missing.ts', { allowMissingLeaf: true })).toEqual({
      valid: true,
      normalizedPath: 'src/missing.ts',
    })
    // Reject lexical failure early
    expect(await validatePathInRoot(root, '../bad.ts')).toMatchObject({ valid: false })
    // Re-throw unexpected non-ENOENT filesystem errors (e.g. ENOTDIR / invalid path)
    await expect(validatePathInRoot(join(root, 'src', 'real.ts'), 'child.ts')).rejects.toThrow()
  })

  it('verifies Layer 4 payload bindings for files, symlinks, and deletions', async () => {
    const root = await makeTempDir('ve-payload-root-')
    const payload = await makeTempDir('ve-payload-src-')
    await mkdir(join(payload, 'src'), { recursive: true })
    const fileBody = 'console.log("ok")\n'
    await writeFile(join(payload, 'src', 'app.ts'), fileBody)
    await chmod(join(payload, 'src', 'app.ts'), 0o644)
    await symlink('./app.ts', join(payload, 'src', 'alias.ts'))

    const fileHash = sha256Hex(fileBody)
    const fileSize = Buffer.byteLength(fileBody, 'utf8')
    const linkTarget = './app.ts'
    const linkHash = sha256Hex(linkTarget)
    const linkSize = Buffer.byteLength(linkTarget, 'utf8')

    // Valid file add (4-digit and 3-digit octal mode)
    expect(await validateChangePayload(root, {
      op: 'add',
      path: 'src/app.ts',
      entry_type: 'file',
      mode: '0644',
      size_bytes: fileSize,
      sha256: fileHash,
    }, payload, ['src'])).toEqual({ valid: true, normalizedPath: 'src/app.ts' })
    expect(await validateChangePayload(root, {
      op: 'add',
      path: 'src/app.ts',
      entry_type: 'file',
      mode: '644',
      size_bytes: fileSize,
      sha256: fileHash,
    }, payload, ['src'])).toEqual({ valid: true, normalizedPath: 'src/app.ts' })

    // Valid symlink modify
    expect(await validateChangePayload(root, {
      op: 'modify',
      path: 'src/alias.ts',
      entry_type: 'symlink',
      mode: '0777',
      size_bytes: linkSize,
      sha256: linkHash,
      symlink_target: linkTarget,
    }, payload)).toEqual({ valid: true, normalizedPath: 'src/alias.ts' })

    // Valid delete without payload check
    expect(await validateChangePayload(root, {
      op: 'delete',
      path: 'src/old.ts',
      entry_type: 'file',
      mode: '0644',
      size_bytes: 0,
      sha256: sha256Hex(''),
    }, payload)).toEqual({ valid: true, normalizedPath: 'src/old.ts' })

    // Invalid path, mode, size_bytes, sha256
    expect(await validateChangePayload(root, {
      op: 'add', path: '../escape.ts', entry_type: 'file', mode: '0644', size_bytes: 1, sha256: fileHash,
    })).toMatchObject({ valid: false })
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/app.ts', entry_type: 'file', mode: 'bad', size_bytes: 1, sha256: fileHash,
    })).toMatchObject({ valid: false })
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/app.ts', entry_type: 'file', mode: '0644', size_bytes: -1, sha256: fileHash,
    })).toMatchObject({ valid: false })
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/app.ts', entry_type: 'file', mode: '0644', size_bytes: 1, sha256: 'short',
    })).toMatchObject({ valid: false })

    // Symlink missing target or escaping target
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/alias.ts', entry_type: 'symlink', mode: '0777', size_bytes: linkSize, sha256: linkHash,
    })).toMatchObject({ valid: false })
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/alias.ts', entry_type: 'symlink', mode: '0777', size_bytes: linkSize, sha256: linkHash, symlink_target: '../../etc/passwd',
    })).toMatchObject({ valid: false })

    // Payload missing (leaf or parent dir), type mismatch, target mismatch, size mismatch, hash mismatch
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/missing.ts', entry_type: 'file', mode: '0644', size_bytes: fileSize, sha256: fileHash,
    }, payload)).toMatchObject({ valid: false })
    const missingPayloadParent = await validateChangePayload(root, {
      op: 'add', path: 'missing-parent/app.ts', entry_type: 'file', mode: '0644', size_bytes: fileSize, sha256: fileHash,
    }, payload)
    expect(missingPayloadParent.valid).toBe(false)
    if (!missingPayloadParent.valid) {
      expect(missingPayloadParent.reason).toContain('does not exist')
    }
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/app.ts', entry_type: 'symlink', mode: '0777', size_bytes: linkSize, sha256: linkHash, symlink_target: linkTarget,
    }, payload)).toMatchObject({ valid: false })
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/alias.ts', entry_type: 'symlink', mode: '0777', size_bytes: linkSize, sha256: linkHash, symlink_target: './other.ts',
    }, payload)).toMatchObject({ valid: false })
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/alias.ts', entry_type: 'symlink', mode: '0777', size_bytes: linkSize + 1, sha256: linkHash, symlink_target: linkTarget,
    }, payload)).toMatchObject({ valid: false })
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/alias.ts', entry_type: 'file', mode: '0644', size_bytes: fileSize, sha256: fileHash,
    }, payload)).toMatchObject({ valid: false })
    const modeMismatch = await validateChangePayload(root, {
      op: 'add', path: 'src/app.ts', entry_type: 'file', mode: '0755', size_bytes: fileSize, sha256: fileHash,
    }, payload)
    expect(modeMismatch.valid).toBe(false)
    if (!modeMismatch.valid) {
      expect(modeMismatch.reason).toContain('mode mismatch')
    }
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/app.ts', entry_type: 'file', mode: '0644', size_bytes: fileSize + 1, sha256: fileHash,
    }, payload)).toMatchObject({ valid: false })
    expect(await validateChangePayload(root, {
      op: 'add', path: 'src/app.ts', entry_type: 'file', mode: '0644', size_bytes: fileSize, sha256: sha256Hex('different'),
    }, payload)).toMatchObject({ valid: false })
  })
})
