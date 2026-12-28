/**
 * Host-side SessionController ephemeral session isolation tests:
 * ephemeral sessions and their children are omitted from `session.list()`,
 * `isSearchVisible()`, and the 5 list/activity broadcasts while still
 * forwarding `api-session/status` and `api-session/error`.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createSessionTestRemote } from './test-remote.ts'

const ownedContexts = new Set<Context>()

afterEach(async () => {
  await Promise.all([...ownedContexts].map(ctx => ctx.fiber.dispose()))
  ownedContexts.clear()
})

describe('SessionController Host ephemeral isolation', () => {
  it('filters ephemeral sessions from list, search, and list/activity broadcasts while keeping status/error forwarding', async () => {
    const ctx = new Context()
    ownedContexts.add(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)

    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: '/tmp',
    })

    const added: SessionId[] = []
    const removed: SessionId[] = []
    const activities: SessionId[] = []
    const statuses: Array<{ id: SessionId; running: boolean }> = []
    const errors: Array<{ id: SessionId; message: string }> = []

    ctx.on('api-session/added', (summary) => { added.push(summary.sessionId) })
    ctx.on('api-session/removed', (id) => { removed.push(id) })
    ctx.on('api-session/activity', (id) => { activities.push(id) })
    ctx.on('api-session/status', (id, running) => { statuses.push({ id, running }) })
    ctx.on('api-session/error', (id, message) => { errors.push({ id, message }) })

    const normalId = SessionId('normal-host-1')
    const ephId = SessionId('ephemeral-host-1')
    ctx.sessions.markEphemeral(ephId)

    const normal = ctx.sessions.create(normalId, { meta: { cwd: '/tmp' } })
    const eph = ctx.sessions.create(ephId, { meta: { cwd: '/tmp' } })

    normal.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    eph.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'secret lab' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const partialAgent: Partial<Agent> = { id: eph.id, session: eph }
    const fakeAgent = partialAgent as Agent
    ctx.emit('agent/created', { agent: fakeAgent, source: 'startup' })
    ctx.emit('agent/status', { agent: fakeAgent, status: 'running' })
    ctx.emit('agent/error', { agent: fakeAgent, turn: 1, step: 1, error: new Error('lab boom') })
    ctx.emit('agent/disposed', { agent: fakeAgent })

    const listed = await remote.list({})
    expect(listed.ok).toBe(true)
    if (!listed.ok) throw new Error('list failed')
    expect(listed.value.items.map(item => item.sessionId)).toEqual([normalId])
    expect(added).toEqual([normalId])
    expect(activities).toEqual([normalId])
    expect(statuses).toEqual([{ id: ephId, running: true }])
    expect(errors).toEqual([{ id: ephId, message: 'lab boom' }])
    expect(removed).toEqual([])
  })
})
