/**
 * Unit tests verifying SessionProjectionCache skips all disk/domain writes for
 * ephemeral sessions and their children across create, event, dispose, and direct write().
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import {
  apply as storageJsonApply, Config as storageJsonConfig, inject as storageJsonInject, name as storageJsonName,
} from '@deepseek-ai/dsh-storage-json'
import {
  apply as storageDomainApply, Config as storageDomainConfig, inject as storageDomainInject, name as storageDomainName,
} from '@deepseek-ai/dsh-storage-domain'
import SessionProjectionCache from '../src/index.ts'

let activeCtx: Context | undefined
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'projcache-ephemeral-test-'))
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

describe('SessionProjectionCache ephemeral short-circuit', () => {
  it('writes zero cache records for ephemeral sessions and their children', async () => {
    const dir = makeTempDir()
    const ctx = new Context()
    activeCtx = ctx
    await ctx.plugin(Storage)
    await ctx.plugin({
      name: storageJsonName,
      inject: storageJsonInject,
      Config: storageJsonConfig,
      apply: storageJsonApply,
    }, { root: dir })
    await ctx.plugin({
      name: storageDomainName,
      inject: storageDomainInject,
      Config: storageDomainConfig,
      apply: storageDomainApply,
    }, { backend: 'json' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 1, writeIntervalMs: 10 })

    const rootId = SessionId('eph-cache-root')
    const childId = SessionId('eph-cache-child')
    ctx.sessions.markEphemeral(rootId)

    const root = ctx.sessions.create(rootId)
    root.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessionProjectionCache.write(root)

    const child = ctx.sessions.create(childId, { meta: { parentSession: rootId } })
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessionProjectionCache.write(child)

    ctx.sessionProjectionCache.coldSnapshot(root.header, SessionLogOffset(0), [])

    await ctx.fiber.dispose()
    activeCtx = undefined

    const sessionsDir = join(dir, 'session_projcache', 'sessions')
    const files = existsSync(sessionsDir) ? readdirSync(sessionsDir) : []
    expect(files).toEqual([])
  })
})
