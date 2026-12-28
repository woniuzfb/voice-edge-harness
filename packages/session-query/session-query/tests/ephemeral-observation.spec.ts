import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionQueryError } from '../src/config.ts'
import { TestSessionQueryEngine } from './test-service.ts'

let activeCtx: Context | undefined

afterEach(async () => {
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
})

function buildDetachedSession(ctx: Context, id: string, messages: readonly string[]): Session {
  const sessionId = SessionId(id)
  const unmark = ctx.sessions.markEphemeral(sessionId)
  const session = ctx.sessions.prepare(sessionId, {
    meta: { cwd: '/workspace', origin: 'subagent' },
  })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  for (const text of messages) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  detach()
  unmark()
  return session
}

describe('SessionQueryEngine.registerEphemeralObservation', () => {
  it('serves detached ephemeral sessions in memory without touching persistence or projection cache, and stays out of listSessions', async () => {
    const ctx = new Context()
    activeCtx = ctx
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)

    const statSpy = vi.fn(() => Promise.resolve(undefined))
    const listSpy = vi.fn(() => Promise.resolve([]))
    const fakePersistence: Partial<SessionPersistence> = {
      identity: Symbol('fake-persistence'),
      stat: statSpy,
      list: listSpy,
    }
    ctx.provide('sessionPersistence', fakePersistence as SessionPersistence)

    const hydratePreparedSpy = vi.fn(() => {
      throw new Error('sessionProjectionCache must not be called for ephemeral observations')
    })
    ctx.provide('sessionProjectionCache', { hydratePrepared: hydratePreparedSpy } as never)

    await ctx.plugin(TestSessionQueryEngine)

    await ctx.sessionProjections.register({
      key: 'testCount' as never,
      stateVersion: 1,
      stateSchema: z.number(),
      init: () => 0,
      apply: (state: number, event: { readonly type: string }) => (event.type === 'user/message' ? state + 1 : state),
      wire: {
        viewSchema: z.number(),
        view: (state: number) => state,
      },
    } as never)

    const detached = buildDetachedSession(ctx, 'ephemeral-sub-1', ['hello blind review', 'done'])
    expect(ctx.sessions.get(detached.id)).toBeUndefined()

    const unregister = ctx.sessionQuery.registerEphemeralObservation(detached)

    // Ephemeral observations stay out of corpus listings.
    expect(await ctx.sessionQuery.listSessions()).toEqual([])

    // Observe with projections: hydrates in memory, skips persistence and projection cache.
    const obs = await ctx.sessionQuery.observeSession(detached.id)
    expect(obs.source).toBe('prepared')
    expect(obs.revision).toBeUndefined()
    expect(obs.header.id).toBe(detached.id)
    expect(obs.inheritedEventCount).toBe(SessionLogOffset(0))
    expect(obs.events).toHaveLength(2)
    expect(obs.cursor).toBe(SessionSeq(1))
    expect(obs.projections?.values['testCount' as keyof typeof obs.projections.values]).toBe(2)
    expect(statSpy).not.toHaveBeenCalled()
    expect(hydratePreparedSpy).not.toHaveBeenCalled()

    // Independent retain() and idempotent disposal contract.
    const retained = obs.retain()
    obs[Symbol.dispose]()
    obs[Symbol.dispose]()
    expect(() => obs.retain()).toThrow(`session observation "${detached.id}" is disposed`)
    const retainedAgain = retained.retain()
    retained[Symbol.dispose]()
    expect(() => retained.retain()).toThrow(`session observation "${detached.id}" is disposed`)
    retainedAgain[Symbol.dispose]()

    // projectionMode: 'none' skips projection hydration.
    const noProj = await ctx.sessionQuery.observeSession(detached.id, { projectionMode: 'none' })
    expect(noProj.projections).toBeUndefined()
    noProj[Symbol.dispose]()

    // inspectSession reads from the ephemeral session without touching persistence.
    const inspectedSeq = await ctx.sessionQuery.inspectSession(detached.id, s => s.seq)
    expect(inspectedSeq).toBe(2)
    expect(statSpy).not.toHaveBeenCalled()

    // allowLive: false does NOT skip ephemeral observations; live session wins when allowLive is true.
    const liveSession = ctx.sessions.prepare(detached.id, { meta: { cwd: '/workspace' } })
    const detachLive = ctx.sessions.enter(liveSession)
    try {
      const liveObs = await ctx.sessionQuery.observeSession(detached.id, { allowLive: true })
      expect(liveObs.source).toBe('live')
      liveObs[Symbol.dispose]()

      const ephObs = await ctx.sessionQuery.observeSession(detached.id, { allowLive: false })
      expect(ephObs.source).toBe('prepared')
      expect(ephObs.events).toHaveLength(2)
      ephObs[Symbol.dispose]()
    } finally {
      detachLive()
    }

    unregister()
    unregister()
    await expect(ctx.sessionQuery.observeSession(detached.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })
  })

  it('handles empty logs, missing projection registry, identity-checked replacement disposers, and service disposal', async () => {
    const ctx = new Context()
    activeCtx = ctx
    await ctx.plugin(SessionStore)
    const queryFiber = ctx.plugin(TestSessionQueryEngine)
    await queryFiber

    const emptyFirst = buildDetachedSession(ctx, 'ephemeral-empty', [])
    const disposeFirst = ctx.sessionQuery.registerEphemeralObservation(emptyFirst)

    // Without sessionProjections mounted, projections is undefined and empty log has cursor -1.
    const emptyObs = await ctx.sessionQuery.observeSession(emptyFirst.id)
    expect(emptyObs.source).toBe('prepared')
    expect(emptyObs.events).toEqual([])
    expect(emptyObs.cursor).toBe(-1)
    expect(emptyObs.projections).toBeUndefined()
    emptyObs[Symbol.dispose]()

    // Replacing the same id protects the newer registration from an old disposer.
    const second = buildDetachedSession(ctx, 'ephemeral-empty', ['updated'])
    const disposeSecond = ctx.sessionQuery.registerEphemeralObservation(second)
    disposeFirst()

    const secondObs = await ctx.sessionQuery.observeSession(second.id)
    expect(secondObs.events).toHaveLength(1)
    secondObs[Symbol.dispose]()

    // Service disposal clears the ephemeral table via ctx.effect.
    const third = buildDetachedSession(ctx, 'ephemeral-third', ['kept until dispose'])
    ctx.sessionQuery.registerEphemeralObservation(third)
    await queryFiber.dispose()

    // Re-mounting starts with an empty table; old disposer is safe to invoke.
    disposeSecond()
    await ctx.plugin(TestSessionQueryEngine)
    await expect(ctx.sessionQuery.observeSession(third.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })
  })

  it('wraps projection hydration failures as SESSION_QUERY_CORRUPT_SESSION with cause', async () => {
    const ctx = new Context()
    activeCtx = ctx
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TestSessionQueryEngine)

    const boom = new Error('projection boom')
    await ctx.sessionProjections.register({
      key: 'brokenProj' as never,
      stateVersion: 1,
      stateSchema: z.number(),
      init: () => 0,
      apply: () => {
        throw boom
      },
    } as never)

    const detached = buildDetachedSession(ctx, 'ephemeral-corrupt', ['trigger fold'])
    const unregister = ctx.sessionQuery.registerEphemeralObservation(detached)
    try {
      await expect(ctx.sessionQuery.observeSession(detached.id)).rejects.toSatisfy((error: unknown) => {
        return error instanceof SessionQueryError
          && error.code === 'SESSION_QUERY_CORRUPT_SESSION'
          && error.cause === boom
      })
    } finally {
      unregister()
    }

    expect(() => ctx.sessionQuery.registerEventExtractor('  ', { version: '1', extract: () => '' }))
      .toThrow(SessionQueryError)
    expect(() => ctx.sessionQuery.registerEventExtractor('custom/event', { version: ' ', extract: () => '' }))
      .toThrow(SessionQueryError)
  })
})
