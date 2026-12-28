/**
 * Client-side unlisted Session retention tests: `allowUnlisted: true` permits
 * retaining a SessionId absent from the Host catalog while preventing status
 * events from mutating `engagedSessions` or list summaries, and preserving
 * live `handleRunning` forwarding.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { ClientSessions } from '../src/client/sessions/service.ts'
import { sessionWorld } from './remote/session.client.ts'

const sid = (s: string): SessionId => s as SessionId
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])

interface Bench {
  ctx: Context
  mock: RemoteMock
  svc: ClientSessions
}

const it = createClientTest({ roster: API_ROSTER }).extend<{ bench: () => Bench }>({
  bench: async ({ mock, start }, use) => {
    mock.load(sessionWorld)
    const client = await start()
    const benches: Bench[] = []
    try {
      await use(() => {
        const ctx = new Context()
        const svc = new ClientSessions(ctx, client.ctx.remote)
        const b = { ctx, mock, svc }
        benches.push(b)
        return b
      })
    } finally {
      await Promise.all(benches.map(b => b.ctx.fiber.dispose()))
    }
  },
})

describe('ClientSessions allowUnlisted retention', () => {
  it('rejects unknown sessions by default and retains them cleanly when allowUnlisted is true', async ({ bench, remote }) => {
    const { svc } = bench()
    const unlistedId = sid('ve-lab-unlisted-1')

    remote.session.list.mockResolvedValueOnce(ok({ items: [] }))
    await svc.refresh()

    expect(() => svc.retain(unlistedId, { source: 'mainView' })).toThrow(`sessions.retain: unknown session ${unlistedId}`)

    const ref = svc.retain(unlistedId, { source: 'mainView', allowUnlisted: true })
    expect(ref.sessionId).toBe(unlistedId)
    expect(svc.list.getSnapshot().ids).toEqual([])

    // Live running status reaches the retained session without mutating list summaries
    svc.handleSessionStatus(unlistedId, true)
    expect(ref.binding.session.getSnapshot().running).toBe(true)
    expect(svc.list.getSnapshot().ids).toEqual([])

    svc.handleSessionStatus(unlistedId, false)
    expect(ref.binding.session.getSnapshot().running).toBe(false)

    ref.release()
  })
})
