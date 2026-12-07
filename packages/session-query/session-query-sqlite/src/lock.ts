/**
 * Cross-process kernel exclusive lock for a derived SQLite search index path.
 *
 * POSIX uses a non-blocking `flock(2)` via `@deepseek-ai/node-addon-system/flock`
 * on `<dbPath>.lock` (with inode verification and bounded retry; the lock file
 * is never unlinked on release). Windows uses a named kernel semaphore via
 * `koffi` (`CreateSemaphoreW` / `WaitForSingleObject` / `ReleaseSemaphore`).
 *
 * Contention returns `undefined` so the caller can safely fall back to
 * `:memory:` without creating orphan temporary database files.
 *
 * @module @deepseek-ai/dsh-session-query-sqlite/lock
 */

import { createHash } from 'node:crypto'
import { mkdir, open, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'

type CreateSemaphoreW = (security: null, initial: number, maximum: number, name: string) => number
type WaitForSingleObject = (handle: number, milliseconds: number) => number
type ReleaseSemaphore = (handle: number, count: number, previous: null) => number
type CloseHandle = (handle: number) => number
type GetLastError = () => number

interface Win32LockBindings {
  createSemaphoreW: CreateSemaphoreW
  waitForSingleObject: WaitForSingleObject
  releaseSemaphore: ReleaseSemaphore
  closeHandle: CloseHandle
  getLastError: GetLastError
}

const WAIT_OBJECT_0 = 0
const WAIT_TIMEOUT = 0x00000102

let win32Bindings: Win32LockBindings | undefined

async function loadWin32LockBindings(): Promise<Win32LockBindings> {
  if (win32Bindings !== undefined) return win32Bindings
  const koffi = (await import('koffi')).default
  const kernel32 = koffi.load('kernel32.dll')
  win32Bindings = {
    createSemaphoreW: kernel32.func('__stdcall', 'CreateSemaphoreW', 'intptr', ['void*', 'int', 'int', 'str16']) as CreateSemaphoreW,
    waitForSingleObject: kernel32.func('__stdcall', 'WaitForSingleObject', 'uint', ['intptr', 'uint']) as WaitForSingleObject,
    releaseSemaphore: kernel32.func('__stdcall', 'ReleaseSemaphore', 'int', ['intptr', 'int', 'void*']) as ReleaseSemaphore,
    closeHandle: kernel32.func('__stdcall', 'CloseHandle', 'int', ['intptr']) as CloseHandle,
    getLastError: kernel32.func('__stdcall', 'GetLastError', 'uint', []) as GetLastError,
  }
  return win32Bindings
}

function isLockContention(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EAGAIN' || code === 'EWOULDBLOCK'
}

type HeldIndexLock =
  | { readonly kind: 'posix'; readonly handle: FileHandle }
  | { readonly kind: 'win32'; readonly handle: number }

/** Held kernel exclusive lock over one derived SQLite index path. */
export class IndexFileLock {
  private released = false

  private constructor(private readonly held: HeldIndexLock) {}

  /**
   * Attempt to acquire the non-blocking kernel exclusive lock for `dbPath`.
   * @param dbPath - filesystem path to the derived SQLite database file.
   * @returns held lock on success, or `undefined` when another holder owns the lock.
   */
  static async tryAcquire(dbPath: string): Promise<IndexFileLock | undefined> {
    const resolvedPath = resolve(dbPath)
    if (process.platform === 'win32') {
      const api = await loadWin32LockBindings()
      const name = `Local\\dsh-session-query-lock-${createHash('sha256').update(resolvedPath.toLowerCase()).digest('hex')}`
      const handle = api.createSemaphoreW(null, 1, 1, name)
      if (handle === 0) {
        throw new Error(`CreateSemaphoreW failed (Win32 ${api.getLastError()}) for ${resolvedPath}`)
      }
      const wait = api.waitForSingleObject(handle, 0)
      if (wait === WAIT_OBJECT_0) {
        return new IndexFileLock({ kind: 'win32', handle })
      }
      api.closeHandle(handle)
      if (wait === WAIT_TIMEOUT) return undefined
      throw new Error(`WaitForSingleObject failed (Win32 ${api.getLastError()}) for ${resolvedPath}`)
    }

    const lockPath = `${resolvedPath}.lock`
    await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const handle = await open(lockPath, 'w', 0o600)
      try {
        try {
          await tryLockExclusive(handle.fd)
        } catch (error: unknown) {
          if (isLockContention(error)) {
            await handle.close()
            return undefined
          }
          throw error
        }
        const held = await handle.stat({ bigint: true })
        const current = await stat(lockPath, { bigint: true }).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined
          throw error
        })
        if (current !== undefined && current.ino === held.ino && current.dev === held.dev) {
          return new IndexFileLock({ kind: 'posix', handle })
        }
      } catch (error: unknown) {
        await handle.close()
        throw error
      }
      await handle.close()
    }
    return undefined
  }

  /** Release the kernel lock. Idempotent. */
  async release(): Promise<void> {
    if (this.released) return
    this.released = true
    if (this.held.kind === 'win32') {
      const api = await loadWin32LockBindings()
      api.releaseSemaphore(this.held.handle, 1, null)
      api.closeHandle(this.held.handle)
      return
    }
    await this.held.handle.close()
  }
}
