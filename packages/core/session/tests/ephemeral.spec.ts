/**
 * Unit tests for SessionStore ephemeral session registration, re-entrancy
 * idempotency, child/fork inheritance, and post-disposal cleanup ordering.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '../src/index.ts'

let activeCtx: Context | undefined

afterEach(async () => {
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
})

async function bootStore(): Promise<{ ctx: Context; store: SessionStore }> {
  const ctx = new Context()
  activeCtx = ctx
  await ctx.plugin(SessionStore)
  return { ctx, store: ctx.sessions }
}

describe('SessionStore ephemeral sessions', () => {
  it('supports re-entrant markEphemeral with idempotent unmark (outer mark survives inner rollback)', async () => {
    const { store } = await bootStore()
    const id = SessionId('eph-reentrant')

    const outerUnmark = store.markEphemeral(id)
    expect(store.isEphemeral(id)).toBe(true)

    const innerUnmark = store.markEphemeral(id)
    expect(store.isEphemeral(id)).toBe(true)

    // Inner disposer did not add the mark, so calling it must not clear the outer mark.
    innerUnmark()
    expect(store.isEphemeral(id)).toBe(true)

    outerUnmark()
    expect(store.isEphemeral(id)).toBe(false)

    // Calling outerUnmark again is a no-op even if re-marked later.
    store.markEphemeral(id)
    outerUnmark()
    expect(store.isEphemeral(id)).toBe(true)
  })

  it('does not leak ephemeralIds during prepare(), and registers inherited child ids on enter()', async () => {
    const { store } = await bootStore()
    const parentId = SessionId('eph-parent')
    const childAbortedId = SessionId('eph-child-aborted')
    const childEnteredId = SessionId('eph-child-entered')

    store.markEphemeral(parentId)
    const parent = store.create(parentId)
    expect(store.isEphemeral(parent.header)).toBe(true)

    // prepare() must NOT add childAbortedId to ephemeralIds, though isEphemeral(header) sees parentSession.
    const prepared = store.prepare(childAbortedId, { meta: { parentSession: parentId } })
    expect(store.isEphemeral(prepared.header)).toBe(true)
    expect(store.isEphemeral(childAbortedId)).toBe(false)

    // enter() registers the inherited child id directly.
    const child = store.create(childEnteredId, { meta: { parentSession: parentId } })
    expect(store.isEphemeral(child.id)).toBe(true)
  })

  it('keeps isEphemeral true during session/disposed and clears it in finally afterwards', async () => {
    const { ctx, store } = await bootStore()
    const id = SessionId('eph-dispose-order')
    store.markEphemeral(id)

    let seenDuringDisposed: boolean | undefined
    ctx.on('session/disposed', (session) => {
      if (session.id === id) {
        seenDuringDisposed = store.isEphemeral(session.header)
      }
    })

    const session = store.prepare(id)
    const detach = store.enter(session)
    store.announce(session)
    detach()

    expect(seenDuringDisposed).toBe(true)
    expect(store.isEphemeral(id)).toBe(false)
  })

  it('clears ephemeralIds on pending-announcement detach rollback', async () => {
    const { store } = await bootStore()
    const id = SessionId('eph-pending-rollback')
    store.markEphemeral(id)

    const session = store.prepare(id)
    const detach = store.enter(session)
    expect(store.isEphemeral(id)).toBe(true)
    detach()
    expect(store.isEphemeral(id)).toBe(false)
  })

  it('propagates ephemeral status across fork() and rolls back when create throws', async () => {
    const { ctx, store } = await bootStore()
    const parentId = SessionId('eph-fork-src')
    store.markEphemeral(parentId)
    const parent = store.create(parentId)

    // Normal fork with auto-allocated childSessionId
    const forked = store.fork(parent)
    expect(store.isEphemeral(forked.id)).toBe(true)

    // Failed fork (session/created listener throws) must roll back child ephemeral mark
    const failChildId = SessionId('eph-fork-fail')
    const stopVeto = ctx.on('session/created', (session) => {
      if (session.id === failChildId) throw new Error('veto fork')
    })
    expect(() => store.fork(parent, undefined, failChildId)).toThrow('veto fork')
    stopVeto()
    expect(store.isEphemeral(failChildId)).toBe(false)
  })
})
