/**
 * Unit tests for JsonlSessionPersistence ephemeral session short-circuit:
 * zero disk writes, abort check precedence, and NoopEphemeralSessionHandle contract.
 */

import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionHandleClosedError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '../src/index.ts'

let activeCtx: Context | undefined
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jsonl-ephemeral-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('JsonlSessionPersistence ephemeral short-circuit', () => {
  it('checks options.signal.throwIfAborted() before short-circuiting ephemeral create()', async () => {
    const dir = makeTempDir()
    const ctx = new Context()
    activeCtx = ctx
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: dir })

    const id = SessionId('eph-aborted')
    ctx.sessions.markEphemeral(id)

    const ac = new AbortController()
    ac.abort(new Error('already aborted'))
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt: Date.now(),
      isSeeded: false,
    }
    await expect(ctx.sessionPersistence.create(header, { signal: ac.signal })).rejects.toThrow('already aborted')
    expect(readdirSync(dir)).toEqual([])
  })

  it('returns NoopEphemeralSessionHandle with zero disk footprint for ephemeral root and child headers', async () => {
    const dir = makeTempDir()
    const ctx = new Context()
    activeCtx = ctx
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: dir })

    const rootId = SessionId('eph-root')
    const childId = SessionId('eph-child')
    ctx.sessions.markEphemeral(rootId)

    const rootHeader: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: rootId,
      createdAt: Date.now(),
      cwd: dir,
      isSeeded: false,
    }
    const handle = await ctx.sessionPersistence.create(rootHeader)
    expect(handle.id).toBe(rootId)
    expect(handle.access).toBe('write')
    expect(handle.inheritedEventCount).toBe(SessionLogOffset(0))
    expect(await handle.read()).toEqual({ eventState: 'detached', events: [] })
    await handle.append([])
    await handle.flush()
    await handle.close()

    await expect(handle.read()).rejects.toThrow(SessionHandleClosedError)
    await expect(handle.append([])).rejects.toThrow(SessionHandleClosedError)
    await expect(handle.flush()).rejects.toThrow(SessionHandleClosedError)
    // Idempotent close & Symbol.asyncDispose
    await handle[Symbol.asyncDispose]()

    // Child inheriting ephemeral parentSession also writes zero files.
    const childHeader: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: childId,
      createdAt: Date.now(),
      cwd: dir,
      parentSession: rootId,
      isSeeded: true,
    }
    const childHandle = await ctx.sessionPersistence.create(childHeader, {
      inheritedEventCount: SessionLogOffset(3),
    })
    expect(childHandle.inheritedEventCount).toBe(SessionLogOffset(3))
    await childHandle[Symbol.asyncDispose]()
    await expect(childHandle.flush()).rejects.toThrow(SessionHandleClosedError)

    expect(readdirSync(dir)).toEqual([])
  })
})
