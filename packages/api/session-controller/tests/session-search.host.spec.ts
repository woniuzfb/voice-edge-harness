/**
 * Session Controller search projection: list-equivalent visibility, fixed message
 * filters and result bound, cancellation mapping, and unavailable/failure
 * behavior.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import {
  SessionQueryEngine,
  SessionQueryError,
  type SessionSearchHit,
  type SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import { createSessionTestRemote, testSessionPersistence, TEST_IMAGE_LIMITS } from './test-remote.ts'
import { ApiSessionList } from '../src/list.ts'

const sid = (value: string): SessionId => value as SessionId
const defaults = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }

function request(query: string): { query: string } {
  return { query }
}

function header(id: string, cwd: string | null = '/project'): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt: 100,
    isSeeded: false,
    ...(cwd === null ? {} : { cwd }),
  }
}

function hit(id: string, index = 0): SessionSearchHit {
  const session = header(id)
  return {
    header: session,
    live: true,
    persisted: false,
    bestMatch: {
      sessionId: session.id,
      seq: SessionSeq(index),
      type: 'user/message',
      time: 200 + index,
      surface: 'current',
      snippet: `match ${index}`,
    },
  }
}

async function baseContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  return ctx
}

/** Real query core with a programmable full-text provider for Host search tests. */
class SearchSessionQuery extends SessionQueryEngine {
  constructor(
    ctx: Context,
    private readonly search: (
      ...args: Parameters<SessionQueryEngine['searchSessions']>
    ) => Promise<unknown>,
  ) {
    super(ctx)
  }

  override searchSessions(
    ...args: Parameters<SessionQueryEngine['searchSessions']>
  ): ReturnType<SessionQueryEngine['searchSessions']> {
    return this.search(...args) as ReturnType<SessionQueryEngine['searchSessions']>
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

function installSearchQuery(
  ctx: Context,
  searchSessions: (
    ...args: Parameters<SessionQueryEngine['searchSessions']>
  ) => Promise<unknown>,
): void {
  new SearchSessionQuery(ctx, searchSessions)
}

describe('session.search', () => {
  it('rejects search when the query service is absent', async () => {
    const ctx = await baseContext()
    ctx.provide('attachments', { imageLimits: TEST_IMAGE_LIMITS } as never)
    const list = new ApiSessionList(ctx, 8)
    await list.initialize()

    await expect(list.search('query', new AbortController().signal)).rejects.toMatchObject({
      code: 'gateway/internal',
    })
    await ctx.fiber.dispose()
  })

  it('searches only list-visible ids and current conversation-message events', async () => {
    const ctx = await baseContext()
    const live = ctx.sessions.create(sid('live'), { meta: header('live', '/live') })
    live.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'live text' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const cold = header('cold', '/cold')
    const legacy = header('legacy', null)
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([cold, legacy]),
    }) as never)

    const searchSessions = vi.fn((
      _request: SessionSearchRequest,
      _exec?: { signal?: AbortSignal },
    ) => Promise.resolve({
      items: [
        {
          header: legacy,
          live: false,
          persisted: true,
          bestMatch: {
            sessionId: legacy.id,
            seq: 3,
            type: 'user/message' as const,
            time: 190,
            surface: 'current' as const,
            snippet: 'must remain hidden',
          },
        },
        {
          header: cold,
          live: false,
          persisted: true,
          bestMatch: {
            sessionId: cold.id,
            seq: 4,
            type: 'assistant/message' as const,
            time: 200,
            surface: 'current' as const,
            snippet: 'the matching answer',
          },
        },
      ],
    }))
    installSearchQuery(ctx, searchSessions)
    const remote = await createSessionTestRemote(ctx, defaults)
    const signal = new AbortController().signal

    const response = await remote.search(request('  matching answer  '), signal)

    expect(response).toEqual({
      ok: true,
      value: {
        items: [{
          sessionId: 'cold',
          snippet: 'the matching answer',
          bestMatch: {
            seq: 4,
            eventType: 'assistant/message',
            time: 200,
            snippet: 'the matching answer',
          },
          sourceKind: 'standard',
        }],
        hasMore: false,
      },
    })
    expect(searchSessions).toHaveBeenCalledOnce()
    const [query, exec] = searchSessions.mock.calls[0] as [
      SessionSearchRequest,
      { signal: AbortSignal },
    ]
    expect(query).toEqual({
      query: 'matching answer',
      queryMode: 'phrase',
      sessionFilters: [{ kind: 'id', values: ['cold', 'live'] }],
      eventFilters: [
        {
          kind: 'type',
          values: ['user/message', 'assistant/message'],
        },
        { kind: 'surface', values: ['current'] },
      ],
      limit: 20,
    })
    expect(exec.signal).toBe(signal)
  })

  it('rejects invalid wire queries before invoking the search provider', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const searchSessions = vi.fn()
    installSearchQuery(ctx, searchSessions)
    const remote = await createSessionTestRemote(ctx, defaults)

    for (const query of ['', '   ', 'contains\0nul', 'x'.repeat(501)]) {
      await expect(remote.search(request(query), new AbortController().signal))
        .resolves.toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    }
    expect(searchSessions).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('returns an empty page without invoking the index when no session is visible', async () => {
    const ctx = await baseContext()
    const searchSessions = vi.fn()
    installSearchQuery(ctx, searchSessions)
    const remote = await createSessionTestRemote(ctx, defaults)

    const response = await remote.search(
      request('anything'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: { items: [], hasMore: false },
    })
    expect(searchSessions).not.toHaveBeenCalled()
  })

  it('rejects snippets whose recorded provider violates the Host filters', async () => {
    const ctx = await baseContext()
    const visible = hit('visible')
    ctx.sessions.create(visible.header.id, { meta: visible.header })
    const withBestMatch = (
      index: number,
      bestMatch: Partial<SessionSearchHit['bestMatch']>,
    ): SessionSearchHit => {
      const base = hit('visible', index)
      return { ...base, bestMatch: { ...base.bestMatch, ...bestMatch } }
    }
    installSearchQuery(ctx, () => Promise.resolve({
      items: [
        withBestMatch(0, { sessionId: sid('hidden') }),
        withBestMatch(1, { surface: 'shadowed' }),
        withBestMatch(2, { type: 'tool/result' }),
        withBestMatch(3, { type: 'user/message', snippet: 'allowed snippet' }),
      ],
    }))

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('match'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [{
          sessionId: 'visible',
          snippet: 'allowed snippet',
          bestMatch: {
            seq: 3,
            eventType: 'user/message',
            time: 203,
            snippet: 'allowed snippet',
          },
          sourceKind: 'standard',
        }],
        hasMore: false,
      },
    })
  })

  it('pages the globally ranked stream until the 20-item Host boundary is known', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 22 }, (_, index) => hit(`visible-${index}`, index))
    for (const item of items) {
      ctx.sessions.create(item.header.id, { meta: item.header })
    }
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({
        items: [hit('hidden-ranked-first'), ...items.slice(0, 19)],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({ items: items.slice(19) })
    installSearchQuery(ctx, searchSessions)
    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('match'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: true,
      value: { hasMore: true },
    })
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.items).toHaveLength(20)
    expect(response.value.items.at(-1)?.sessionId).toBe('visible-19')
    expect(searchSessions).toHaveBeenCalledTimes(2)
    expect(searchSessions.mock.calls[1]?.[0]).toMatchObject({ cursor: 'page-2' })
  })

  it('learns a provider maxLimit of 10 and collects the 20-item result plus lookahead', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 21 }, (_, index) => hit(`visible-${index}`, index))
    for (const item of items) {
      ctx.sessions.create(item.header.id, { meta: item.header })
    }
    const invalidLimit = new SessionQueryError(
      'provider accepts at most 10 items',
      'SESSION_QUERY_INVALID_LIMIT',
    )
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      const limit = providerRequest.limit
      if (limit === undefined) throw new Error('Host search must request an explicit provider limit')
      if (limit > 10) return Promise.reject(invalidLimit)
      const offset = providerRequest.cursor === undefined
        ? 0
        : Number.parseInt(providerRequest.cursor.slice('offset-'.length), 10)
      const end = Math.min(items.length, offset + limit)
      return Promise.resolve({
        items: items.slice(offset, end),
        ...end < items.length ? { nextCursor: `offset-${end}` } : {},
      })
    })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('adaptive-page-limit'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: true,
      value: { hasMore: true },
    })
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.items.map(item => item.sessionId))
      .toEqual(items.slice(0, 20).map(item => item.header.id))
    expect(searchSessions.mock.calls.map(([providerRequest]) => ({
      limit: providerRequest.limit,
      cursor: providerRequest.cursor,
    }))).toEqual([
      { limit: 20, cursor: undefined },
      { limit: 10, cursor: undefined },
      { limit: 10, cursor: 'offset-10' },
      { limit: 10, cursor: 'offset-20' },
    ])
  })

  it('counts a page-limit probe inside the 100-call budget', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const invalidLimit = new SessionQueryError(
      'provider accepts at most 10 items',
      'SESSION_QUERY_INVALID_LIMIT',
    )
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      if (searchSessions.mock.calls.length === 1) {
        expect(providerRequest).toMatchObject({ limit: 20 })
        return Promise.reject(invalidLimit)
      }
      expect(providerRequest.limit).toBe(10)
      return Promise.resolve({
        items: [],
        nextCursor: `page-${searchSessions.mock.calls.length}`,
      })
    })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('endless-pages'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error).toMatchObject({ code: 'gateway/internal' })
    expect(response.error.message).toContain('100-call work budget')
    expect(searchSessions).toHaveBeenCalledTimes(100)
  })

  it('restarts a stale continuation with its learned limit and original visibility snapshot', async () => {
    const ctx = await baseContext()
    const oldOnly = hit('old-only', 0)
    const shared = hit('shared', 1)
    const freshFirst = hit('fresh-first', 2)
    const freshLast = hit('fresh-last', 3)
    for (const item of [oldOnly, shared, freshFirst, freshLast]) {
      ctx.sessions.create(item.header.id, { meta: item.header })
    }
    const late = hit('late-visible', 4)
    const stale = new SessionQueryError(
      'provider generation changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
    const invalidLimit = new SessionQueryError(
      'provider accepts at most 10 items',
      'SESSION_QUERY_INVALID_LIMIT',
    )
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      switch (searchSessions.mock.calls.length) {
        case 1:
          expect(providerRequest).toMatchObject({ limit: 20 })
          expect(providerRequest).not.toHaveProperty('cursor')
          return Promise.reject(invalidLimit)
        case 2:
          expect(providerRequest).toMatchObject({ limit: 10 })
          expect(providerRequest).not.toHaveProperty('cursor')
          return Promise.resolve({
            items: [oldOnly, shared],
            nextCursor: 'old-cursor',
          })
        case 3:
          expect(providerRequest).toMatchObject({ limit: 10 })
          expect(providerRequest.cursor).toBe('old-cursor')
          ctx.sessions.create(late.header.id, { meta: late.header })
          return Promise.reject(stale)
        case 4:
          expect(providerRequest).toMatchObject({ limit: 10 })
          expect(providerRequest).not.toHaveProperty('cursor')
          return Promise.resolve({
            items: [freshFirst, shared],
            nextCursor: 'old-cursor',
          })
        case 5:
          expect(providerRequest).toMatchObject({ limit: 10 })
          expect(providerRequest.cursor).toBe('old-cursor')
          return Promise.resolve({ items: [freshLast, late] })
        default:
          return Promise.reject(new Error('unexpected provider call'))
      }
    })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('stale-restart'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [
          {
            sessionId: 'fresh-first',
            snippet: 'match 2',
            bestMatch: { seq: 2, eventType: 'user/message', time: 202, snippet: 'match 2' },
            sourceKind: 'standard',
          },
          {
            sessionId: 'shared',
            snippet: 'match 1',
            bestMatch: { seq: 1, eventType: 'user/message', time: 201, snippet: 'match 1' },
            sourceKind: 'standard',
          },
          {
            sessionId: 'fresh-last',
            snippet: 'match 3',
            bestMatch: { seq: 3, eventType: 'user/message', time: 203, snippet: 'match 3' },
            sourceKind: 'standard',
          },
        ],
        hasMore: false,
      },
    })
    expect(searchSessions).toHaveBeenCalledTimes(5)
  })

  it('counts continuous stale restarts against the 100-call budget', async () => {
    const ctx = await baseContext()
    const partial = hit('partial')
    ctx.sessions.create(partial.header.id, { meta: partial.header })
    const stale = new SessionQueryError(
      'provider generation changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      if (searchSessions.mock.calls.length > 100) {
        return Promise.reject(new Error('provider was called after the shared budget'))
      }
      if (providerRequest.cursor !== undefined) return Promise.reject(stale)
      return Promise.resolve({
        items: [partial],
        nextCursor: `cursor-${searchSessions.mock.calls.length}`,
      })
    })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('stale-churn'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error.code).toBe('gateway/internal')
    expect(response.error.message).toContain('100-call work budget')
    expect(response).not.toHaveProperty('value')
    expect(searchSessions).toHaveBeenCalledTimes(100)
  })

  it('gives abort priority over a coincident stale continuation failure', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const controller = new AbortController()
    const stale = new SessionQueryError(
      'provider generation changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: [], nextCursor: 'stale-cursor' })
      .mockImplementationOnce(() => {
        controller.abort()
        return Promise.reject(stale)
      })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('abort-stale'),
      controller.signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })
    expect(searchSessions).toHaveBeenCalledTimes(2)
  })

  it('does not retry a stale first-page failure', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const searchSessions = vi.fn(() => Promise.reject(new SessionQueryError(
      'provider generation changed before paging',
      'SESSION_QUERY_STALE_CURSOR',
    )))
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('first-page-stale'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    })
    expect(response).not.toHaveProperty('value')
    expect(searchSessions).toHaveBeenCalledOnce()
  })

  it('does not adapt an invalid-limit continuation failure', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: [], nextCursor: 'page-2' })
      .mockRejectedValueOnce(new SessionQueryError(
        'continuation limit is invalid',
        'SESSION_QUERY_INVALID_LIMIT',
      ))
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('continuation-invalid-limit'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    })
    expect(searchSessions).toHaveBeenCalledTimes(2)
    expect(searchSessions.mock.calls.map(([providerRequest]) => (
      providerRequest as SessionSearchRequest
    ).limit))
      .toEqual([20, 20])
  })

  it('stops page-limit adaptation at one item', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => Promise.reject(
      new SessionQueryError(
        `provider rejects ${providerRequest.limit}`,
        'SESSION_QUERY_INVALID_LIMIT',
      ),
    ))
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('minimum-page-limit'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    })
    expect(searchSessions.mock.calls.map(([providerRequest]) => providerRequest.limit))
      .toEqual([20, 10, 5, 2, 1])
  })

  it('gives abort priority over a coincident invalid first-page limit', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const controller = new AbortController()
    const searchSessions = vi.fn(() => {
      controller.abort()
      return Promise.reject(new SessionQueryError(
        'provider rejects 20',
        'SESSION_QUERY_INVALID_LIMIT',
      ))
    })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('abort-invalid-limit'),
      controller.signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })
    expect(searchSessions).toHaveBeenCalledOnce()
  })

  it('rejects an oversized provider page', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const oversized = Array.from({ length: 21 }, (_, index) => hit(`oversized-${index}`))
    const searchSessions = vi.fn(() => Promise.resolve({ items: oversized }))
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('oversized-page'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error).toMatchObject({ code: 'gateway/internal' })
    expect(response.error.message).toContain('returned 21 items; maximum is 20')
  })

  it('uses the learned provider limit for the overproduction guard', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const oversized = Array.from({ length: 11 }, (_, index) => hit(`oversized-${index}`))
    const searchSessions = vi.fn((providerRequest: SessionSearchRequest) => {
      if (providerRequest.limit === 20) {
        return Promise.reject(new SessionQueryError(
          'provider accepts at most 10 items',
          'SESSION_QUERY_INVALID_LIMIT',
        ))
      }
      return Promise.resolve({ items: oversized })
    })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('adapted-oversized-page'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error).toMatchObject({ code: 'gateway/internal' })
    expect(response.error.message).toContain('returned 11 items; maximum is 10')
    expect(searchSessions).toHaveBeenCalledTimes(2)
  })

  it('bounds provider snippets to 240 Unicode code points without splitting astral text', async () => {
    const ctx = await baseContext()
    const visible = hit('visible')
    ctx.sessions.create(visible.header.id, { meta: visible.header })
    const expected = `${'x'.repeat(239)}😀`
    const overlong = {
      ...visible,
      bestMatch: {
        ...visible.bestMatch,
        snippet: `${expected}${'y'.repeat(10_000)}`,
      },
    }
    installSearchQuery(ctx, () => Promise.resolve({ items: [overlong] }))

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('bounded-snippet'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [{
          sessionId: 'visible',
          snippet: expected,
          bestMatch: {
            seq: 0,
            eventType: 'user/message',
            time: 200,
            snippet: expected,
          },
          sourceKind: 'standard',
        }],
        hasMore: false,
      },
    })
  })

  it('fails closed when the provider repeats a continuation cursor', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: [], nextCursor: 'repeated' })
      .mockResolvedValueOnce({ items: [], nextCursor: 'repeated' })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('repeated-cursor'),
      new AbortController().signal,
    )

    expect(response.ok).toBe(false)
    if (response.ok) throw new Error('unreachable')
    expect(response.error).toMatchObject({ code: 'gateway/internal' })
    expect(response.error.message).toContain('repeated a continuation cursor')
    expect(searchSessions).toHaveBeenCalledTimes(2)
  })

  it('validates a repeated cursor before accepting the authorized lookahead', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 21 }, (_, index) => hit(`visible-${index}`, index))
    for (const item of items) {
      ctx.sessions.create(item.header.id, { meta: item.header })
    }
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: items.slice(0, 20), nextCursor: 'repeated' })
      .mockResolvedValueOnce({ items: items.slice(20), nextCursor: 'repeated' })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('repeated-lookahead-cursor'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    })
    expect(response).not.toHaveProperty('value')
    if (response.ok) throw new Error('unreachable')
    expect(response.error.message).toContain('repeated a continuation cursor')
    expect(searchSessions).toHaveBeenCalledTimes(2)
  })

  it('does not count duplicate session ids toward the result or lookahead boundary', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 21 }, (_, index) => hit(`visible-${index}`, index))
    for (const item of items) {
      ctx.sessions.create(item.header.id, { meta: item.header })
    }
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: items.slice(0, 20), nextCursor: 'page-2' })
      .mockResolvedValueOnce({ items: items.slice(0, 20), nextCursor: 'page-3' })
      .mockResolvedValueOnce({ items: items.slice(20) })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('duplicate-pages'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: true,
      value: { hasMore: true },
    })
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.items.map(item => item.sessionId)).toEqual(
      items.slice(0, 20).map(item => item.header.id),
    )
    expect(searchSessions).toHaveBeenCalledTimes(3)
  })

  it('cancels on a continuation page and passes the carrier signal to both calls', async () => {
    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const controller = new AbortController()
    const searchSessions = vi.fn()
      .mockResolvedValueOnce({ items: [], nextCursor: 'page-2' })
      .mockImplementationOnce(() => {
        controller.abort()
        return Promise.resolve({ items: [] })
      })
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('cancel-continuation'),
      controller.signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })
    expect(searchSessions).toHaveBeenCalledTimes(2)
    for (const call of searchSessions.mock.calls) {
      expect(call[1]).toEqual({ signal: controller.signal })
    }
  })

  it('pushes down full visibility sets above 32,750 sessions without truncation', async () => {
    const ctx = await baseContext()
    const cold = Array.from(
      { length: 32_751 },
      (_, index) => header(`cold-${index}`, `/cold-${index}`),
    )
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(cold),
    }) as never)
    const searchSessions = vi.fn((_request: SessionSearchRequest) => Promise.resolve({
      items: [hit('cold-32750')],
    }))
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('large corpus'),
      new AbortController().signal,
    )

    expect(response).toEqual({
      ok: true,
      value: {
        items: [{
          sessionId: 'cold-32750',
          snippet: 'match 0',
          bestMatch: {
            seq: 0,
            eventType: 'user/message',
            time: 200,
            snippet: 'match 0',
          },
          sourceKind: 'standard',
        }],
        hasMore: false,
      },
    })
    expect(searchSessions).toHaveBeenCalledOnce()
    const pushed = searchSessions.mock.calls[0]?.[0]
    expect(pushed?.sessionFilters).toHaveLength(1)
    expect(pushed?.sessionFilters?.[0]?.kind).toBe('id')
    if (pushed?.sessionFilters?.[0]?.kind === 'id') {
      expect(pushed.sessionFilters[0].values).toHaveLength(32_751)
    }
  })

  it('propagates cancellation through the lightweight visibility listing', async () => {
    const ctx = await baseContext()
    const controller = new AbortController()
    const cold = Array.from({ length: 32 }, (_, index) => header(`cold-${index}`, `/cold-${index}`))
    const list = vi.fn((signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal)
      controller.abort()
      return Promise.resolve(cold)
    })
    let statCalls = 0
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list,
      stat: () => {
        statCalls++
        return Promise.resolve(undefined)
      },
    }) as never)
    const searchSessions = vi.fn()
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('cancel-during-visibility'),
      controller.signal,
    )

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })
    expect(list).toHaveBeenCalledOnce()
    expect(statCalls).toBe(0)
    expect(searchSessions).not.toHaveBeenCalled()
  })

  it('does not stat or open cold artifacts while collecting search visibility', async () => {
    const ctx = await baseContext()
    const cold = Array.from({ length: 16 }, (_, index) => header(`cold-${index}`, `/cold-${index}`))
    const stat = vi.fn()
    const inspect = vi.fn()
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve(cold),
      stat,
      inspect,
    }) as never)
    const searchSessions = vi.fn(() => Promise.resolve({ items: [] }))
    installSearchQuery(ctx, searchSessions)

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('header-only-visibility'),
      new AbortController().signal,
    )
    expect(response).toMatchObject({
      ok: true,
      value: { items: [], hasMore: false },
    })
    expect(stat).not.toHaveBeenCalled()
    expect(inspect).not.toHaveBeenCalled()
    expect(searchSessions).toHaveBeenCalledOnce()
  })

  it('maps preflight cancellation, query cancellation, and provider failure', async () => {
    const missingCtx = await baseContext()
    missingCtx.sessions.create(sid('visible'), { meta: header('visible') })
    const missingApi = await createSessionTestRemote(missingCtx, defaults)
    const preAborted = new AbortController()
    preAborted.abort()
    const cancelledBeforeLookup = await missingApi.search(
      request('cancel-before-lookup'),
      preAborted.signal,
    )
    expect(cancelledBeforeLookup).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })

    const ctx = await baseContext()
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const aborted = new SessionQueryError('provider stopped', 'SESSION_QUERY_ABORTED')
    const searchSessions = vi.fn()
      .mockRejectedValueOnce(aborted)
      .mockRejectedValueOnce(new Error('database unavailable'))
    installSearchQuery(ctx, searchSessions)
    const remote = await createSessionTestRemote(ctx, defaults)

    const cancelled = await remote.search(
      request('first'),
      new AbortController().signal,
    )
    expect(cancelled).toMatchObject({
      ok: false,
      error: { code: 'gateway/cancelled' },
    })

    const failed = await remote.search(
      request('second'),
      new AbortController().signal,
    )
    expect(failed.ok).toBe(false)
    if (failed.ok) throw new Error('unreachable')
    expect(failed.error.code).toBe('gateway/internal')
    expect(failed.error.message).toContain('database unavailable')
  })

  it('enforces dual-fingerprint cursor checks on queryMode switch and allowedIds drift, and suppresses nextCursor while indexing', async () => {
    const ctx = await baseContext()
    const s1 = hit('s-1', 0)
    const s2 = hit('s-2', 1)
    ctx.sessions.create(s1.header.id, { meta: s1.header })
    ctx.sessions.create(s2.header.id, { meta: s2.header })

    const searchSessions = vi.fn()
      // Page 1 (limit 1): returns s1 + nextCursor 'inner-2'
      .mockResolvedValueOnce({ items: [s1], nextCursor: 'inner-2' })
      // Lookahead for page 1: returns s2
      .mockResolvedValueOnce({ items: [s2] })
      // Indexing response: must suppress nextCursor
      .mockResolvedValueOnce({
        items: [s1],
        nextCursor: 'must-not-leak',
        indexing: { indexedSessions: 1, totalSessions: 2 },
      })
    installSearchQuery(ctx, searchSessions)
    await createSessionTestRemote(ctx, defaults)
    const controller = ctx.sessionController

    const page1 = await controller.search({ query: 'match', queryMode: 'phrase', limit: 1 }, new AbortController().signal)
    expect(page1.hasMore).toBe(true)
    expect(page1.nextCursor).toBeTypeOf('string')
    if (page1.nextCursor === undefined) throw new Error('expected nextCursor')

    // Switching queryMode with the same cursor must fail with gateway/bad-request
    await expect(controller.search({
      query: 'match',
      queryMode: 'terms',
      limit: 1,
      cursor: page1.nextCursor,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'gateway/bad-request' })

    // Drifting allowedIds (new session added) with same queryMode must fail with session/search-cursor-stale
    const s3 = hit('s-3', 2)
    ctx.sessions.create(s3.header.id, { meta: s3.header })
    await expect(controller.search({
      query: 'match',
      queryMode: 'phrase',
      limit: 1,
      cursor: page1.nextCursor,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'session/search-cursor-stale' })

    // Indexing response must omit nextCursor and set hasMore: false
    const indexingPage = await controller.search({ query: 'match', limit: 1 }, new AbortController().signal)
    expect(indexingPage.hasMore).toBe(false)
    expect(indexingPage.nextCursor).toBeUndefined()
    expect(indexingPage.indexing).toEqual({ indexedSessions: 1, totalSessions: 2 })
  })

  it('merges SearchScopeContributor eventTypes, surfaces, and open-string sourceKind filtering', async () => {
    const ctx = await baseContext()
    const customHeader = header('custom-1', '/custom')
    const stdHeader = header('std-1', '/std')
    ctx.sessions.create(customHeader.id, { meta: customHeader })
    ctx.sessions.create(stdHeader.id, { meta: stdHeader })

    const searchSessions = vi.fn((_req: SessionSearchRequest) => Promise.resolve({
      items: [{
        header: customHeader,
        live: true,
        persisted: false,
        bestMatch: {
          sessionId: customHeader.id,
          seq: 1,
          type: 'custom/sync' as never,
          time: 300,
          surface: 'log-only' as const,
          snippet: 'synced text',
        },
        matchCount: 3,
      }],
    }))
    installSearchQuery(ctx, searchSessions)
    await createSessionTestRemote(ctx, defaults)
    const dispose = ctx.sessionController.registerSearchScopeContributor({
      eventTypes: ['custom/sync'],
      surfaces: ['log-only'],
      sourceKind: 'custom-mirror',
      matchesSession: h => h.id === customHeader.id,
    })
    try {
      const result = await ctx.sessionController.search({
        query: 'synced',
        queryMode: 'terms',
        sourceKind: 'custom-mirror',
      }, new AbortController().signal)
      expect(result.items).toEqual([{
        sessionId: customHeader.id,
        snippet: 'synced text',
        bestMatch: {
          seq: 1,
          eventType: 'custom/sync',
          time: 300,
          snippet: 'synced text',
        },
        matchCount: 3,
        sourceKind: 'custom-mirror',
      }])
      const pushed = searchSessions.mock.calls[0]?.[0]
      expect(pushed?.queryMode).toBe('terms')
      expect(pushed?.sessionFilters).toEqual([{ kind: 'id', values: [customHeader.id] }])
      expect(pushed?.eventFilters).toEqual([
        { kind: 'type', values: ['user/message', 'assistant/message', 'custom/sync'] },
        { kind: 'surface', values: ['current', 'log-only'] },
      ])
    } finally {
      dispose()
    }
  })

  it('supports session/searchEvents with queryMode and delete tombstone rejection', async () => {
    const ctx = await baseContext()
    const target = header('evt-target', '/evt')
    ctx.sessions.create(target.id, { meta: target })
    installSearchQuery(ctx, () => Promise.resolve({ items: [] }))
    const searchEventsSpy = vi.spyOn(ctx.sessionQuery, 'searchEvents').mockResolvedValueOnce({
      session: target,
      items: [{
        sessionId: target.id,
        seq: 2 as never,
        type: 'assistant/message',
        time: 500,
        surface: 'current',
        snippet: 'needle in haystack',
        matchRanges: [{ start: 0, end: 6 }],
      }],
      nextCursor: 'evt-next' as never,
    })
    await createSessionTestRemote(ctx, defaults)

    const result = await ctx.sessionController.searchEvents({
      sessionId: target.id,
      query: 'needle',
      queryMode: 'terms',
      limit: 10,
    }, new AbortController().signal)
    expect(result).toEqual({
      items: [{
        seq: 2,
        eventType: 'assistant/message',
        time: 500,
        snippet: 'needle in haystack',
        matchRanges: [{ start: 0, end: 6 }],
      }],
      hasMore: true,
      nextCursor: 'evt-next',
    })
    expect(searchEventsSpy.mock.calls[0]?.[0]).toMatchObject({
      sessionId: target.id,
      query: 'needle',
      queryMode: 'terms',
      limit: 10,
    })
  })

  it('serves session/preview with > 4 MiB single-message parity against native history and enforces all isolation rules', async () => {
    const ctx = await baseContext()
    const hugeBody = `PREFIX_NEEDLE_${'A'.repeat(4 * 1024 * 1024 + 1024)}_SUFFIX`
    const session = ctx.sessions.create(sid('huge-preview'), { meta: header('huge-preview', '/huge') })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: hugeBody }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await createSessionTestRemote(ctx, defaults)
    const observeSpy = vi.spyOn(ctx.sessionQuery, 'observeSession')
    const agentResumeSpy = vi.spyOn(ctx.agents, 'resume')

    const nativePage = await ctx.sessionController.events({
      address: { kind: 'session', sessionId: session.id },
      maxMessages: 50,
    }, new AbortController().signal)

    const previewPage = await ctx.sessionController.preview({
      sessionId: session.id,
      maxMessages: 50,
      query: 'PREFIX_NEEDLE',
    }, new AbortController().signal)

    // Parity with native history() including > 4 MiB message (zero truncation)
    expect(previewPage.cursor).toBe(nativePage.cursor)
    expect(previewPage.hasMore).toBe(nativePage.hasMore)
    expect(previewPage.records).toEqual(nativePage.records)
    expect(previewPage.sessionId).toBe(session.id)
    expect(previewPage.isArchived).toBe(false)
    expect(previewPage.sourceKind).toBe('standard')
    expect(previewPage.matchRanges?.[0]).toEqual([{ start: 0, end: 'PREFIX_NEEDLE'.length }])

    // Isolation: projectionMode: 'none', memoize: false, allowLive: true (unarchived), no agent activation
    const previewCall = observeSpy.mock.calls.at(-1)
    expect(previewCall?.[1]).toMatchObject({
      projectionMode: 'none',
      memoize: false,
      allowLive: true,
    })
    expect(agentResumeSpy).not.toHaveBeenCalled()

    // Archived session forces allowLive: false, and delete tombstone rejects with workspace/session-deleting
    const registryState: { archive?: 'archived'; deleting?: 'deleting' } = { archive: 'archived' }
    ctx.provide('workspaceRegistry', {
      list: () => [],
      get archivedSessionIds() { return registryState.archive === 'archived' ? [session.id] : [] },
      get: () => undefined,
      getSessionArchiveState: (id: SessionId) => (id === session.id ? registryState.archive : undefined),
      getSessionDeleteState: (id: SessionId) => (id === session.id ? registryState.deleting : undefined),
    } as never)
    observeSpy.mockClear()
    observeSpy.mockResolvedValueOnce({
      source: 'prepared',
      header: session.header,
      inheritedEventCount: 0 as never,
      events: session.snapshotEvents(),
      cursor: 0 as never,
      retain() { return this },
      [Symbol.dispose]() {},
    })
    const archivedPreview = await ctx.sessionController.preview({
      sessionId: session.id,
      maxMessages: 50,
    }, new AbortController().signal)
    expect(archivedPreview.isArchived).toBe(true)
    expect(observeSpy.mock.calls[0]?.[1]).toMatchObject({
      projectionMode: 'none',
      memoize: false,
      allowLive: false,
    })

    // Delete tombstone rejects preview with workspace/session-deleting
    delete registryState.archive
    registryState.deleting = 'deleting'
    await expect(ctx.sessionController.preview({
      sessionId: session.id,
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'workspace/session-deleting' })
  })

  it('computes session/preview matchRanges for records containing data.messages arrays', async () => {
    const ctx = await baseContext()
    const session = ctx.sessions.create(sid('messages-preview'), { meta: header('messages-preview', '/msgs') })
    session.append('user/message', {
      messages: [
        { text: '  alpha beta  ' },
        { text: '   ' },
        { text: 'needle gamma' },
      ],
    } as never, { surfaceOp: 'append' })

    await createSessionTestRemote(ctx, defaults)

    const previewPage = await ctx.sessionController.preview({
      sessionId: session.id,
      maxMessages: 50,
      query: 'needle',
    }, new AbortController().signal)

    // Joined trimmed texts: "alpha beta\nneedle gamma" -> "needle" sits at [11, 17]
    expect(previewPage.matchRanges?.[0]).toEqual([{ start: 11, end: 17 }])
  })

  it('computes session/preview matchRanges for assistant/message text blocks without reasoning offset, filters non-user user/message sources, and honors searchable contributor event types', async () => {
    const ctx = await baseContext()
    const session = ctx.sessions.create(sid('preview-mixed-events'), { meta: header('preview-mixed-events', '/mixed') })
    // seq 0: system-injected time-context user/message (must NOT produce matchRanges)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'needle inside time-context' }],
      source: { kind: 'time-context' },
    }), { surfaceOp: 'append' })
    // seq 1: real user/message (must produce matchRanges)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'user asks about needle here' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // seq 2: assistant/message with reasoning + text blocks (must only cover text block, zero offset from reasoning)
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'internal reasoning mentioning needle first' },
          { type: 'text', text: 'Reply: needle found' },
        ],
        source: { provider: 'test', model: 'test' },
      }),
    }, { surfaceOp: 'append' })
    // seq 3: registered contributor sync event with data.messages (must produce matchRanges)
    session.append('custom/sync' as 'turn/end', {
      messages: [
        { text: '  sync header  ' },
        { text: 'sync needle payload' },
      ],
    } as never)
    // seq 4: unregistered event type with data.text (must NOT produce matchRanges)
    session.append('unregistered/event' as 'turn/end', {
      text: 'unregistered needle text',
    } as never)

    await createSessionTestRemote(ctx, defaults)
    const disposeContributor = ctx.sessionController.registerSearchScopeContributor({
      eventTypes: ['custom/sync'],
    })

    try {
      const previewPage = await ctx.sessionController.preview({
        sessionId: session.id,
        maxMessages: 50,
        query: 'needle',
      }, new AbortController().signal)

      expect(previewPage.matchRanges?.[0]).toBeUndefined()
      expect(previewPage.matchRanges?.[1]).toEqual([{ start: 16, end: 22 }])
      // "Reply: needle found" -> "needle" starts at index 7 (no offset from reasoning block)
      expect(previewPage.matchRanges?.[2]).toEqual([{ start: 7, end: 13 }])
      // "sync header\nsync needle payload" -> "needle" starts at index 17
      expect(previewPage.matchRanges?.[3]).toEqual([{ start: 17, end: 23 }])
      expect(previewPage.matchRanges?.[4]).toBeUndefined()
    } finally {
      disposeContributor()
    }
  })

  it('splits preview query terms on CJK/ASCII script boundaries while preserving quoted phrases', async () => {
    const ctx = await baseContext()
    const session = ctx.sessions.create(sid('preview-script-runs'), { meta: header('preview-script-runs', '/script') })
    // seq 0: contiguous mixed phrase
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '前置 会话delete记录 后置' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // seq 1: separated mixed tokens
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '会话 干扰词 delete 干扰词 记录' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await createSessionTestRemote(ctx, defaults)

    // Unquoted mixed query splits into ['会话', 'delete', '记录'] and merges adjacent hits
    const unquoted = await ctx.sessionController.preview({
      sessionId: session.id,
      maxMessages: 50,
      query: '会话delete记录',
    }, new AbortController().signal)
    expect(unquoted.matchRanges?.[0]).toEqual([{ start: 3, end: 13 }])
    expect(unquoted.matchRanges?.[1]).toEqual([
      { start: 0, end: 2 },
      { start: 7, end: 13 },
      { start: 18, end: 20 },
    ])

    // Quoted phrase stays intact and matches only the exact contiguous occurrence
    const quoted = await ctx.sessionController.preview({
      sessionId: session.id,
      maxMessages: 50,
      query: '"会话delete记录"',
    }, new AbortController().signal)
    expect(quoted.matchRanges?.[0]).toEqual([{ start: 3, end: 13 }])
    expect(quoted.matchRanges?.[1]).toBeUndefined()
  })

  it('skips empty text blocks without offset drift and matches quoted phrases across newlines and multiple spaces', async () => {
    const ctx = await baseContext()
    const session = ctx.sessions.create(sid('preview-empty-and-multiline'), { meta: header('preview-empty-and-multiline', '/ml') })
    // seq 0: assistant/message with leading empty text block + real text block containing multi-line phrase
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [
          { type: 'text', text: '' },
          { type: 'text', text: 'Prefix Alpha\n  Beta   Gamma Suffix' },
        ],
        source: { provider: 'test', model: 'test' },
      }),
    }, { surfaceOp: 'append' })

    await createSessionTestRemote(ctx, defaults)

    const previewPage = await ctx.sessionController.preview({
      sessionId: session.id,
      maxMessages: 50,
      query: '"alpha beta gamma"',
    }, new AbortController().signal)

    // Raw text without empty-block leading '\n': "Prefix Alpha\n  Beta   Gamma Suffix"
    // "Alpha\n  Beta   Gamma" spans [7, 27]
    expect(previewPage.matchRanges?.[0]).toEqual([{ start: 7, end: 27 }])
  })

  it('enforces AND semantics and ASCII word-start boundaries for multi-term mixed queries in session/preview', async () => {
    const ctx = await baseContext()
    const session = ctx.sessions.create(sid('preview-and-boundary'), { meta: header('preview-and-boundary', '/and') })
    // seq 0: contains only ui-workspace without 实机视觉验收 -> must NOT produce matchRanges (AND semantics)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '仅包含 ui-workspace 但不含验收词' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // seq 1: contains build/require/guide + 实机视觉验收 -> ui inside words must NOT match, so AND fails
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'build require guide 实机视觉验收' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // seq 2: contains ui-workspace, isolated ui, build/require AND full phrase UI 实机视觉验收
    // -> full-phrase priority highlights ONLY "UI 实机视觉验收"
    const seq2Text = '排查 ui-workspace 与孤立 ui 及 build require 后执行 UI 实机视觉验收'
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: seq2Text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // seq 3: non-contiguous UI + 实机视觉验收 alongside ui-workspace -> highlights standalone UI and 实机视觉验收 only
    const seq3Text = '检查 ui-workspace 后，完成 UI 部分的 实机视觉验收'
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: seq3Text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    // seq 4: CJK-adjacent 中文ui + 实机视觉验收 -> highlights both ui and 实机视觉验收
    const seq4Text = '中文ui 与 实机视觉验收'
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: seq4Text }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await createSessionTestRemote(ctx, defaults)

    const previewPage = await ctx.sessionController.preview({
      sessionId: session.id,
      maxMessages: 50,
      query: 'UI 实机视觉验收',
    }, new AbortController().signal)

    expect(previewPage.matchRanges?.[0]).toBeUndefined()
    expect(previewPage.matchRanges?.[1]).toBeUndefined()
    expect(previewPage.matchRanges?.[2]?.map(r => seq2Text.slice(r.start, r.end))).toEqual([
      'UI 实机视觉验收',
    ])
    expect(previewPage.matchRanges?.[3]?.map(r => seq3Text.slice(r.start, r.end))).toEqual([
      'UI',
      '实机视觉验收',
    ])
    expect(previewPage.matchRanges?.[4]?.map(r => seq4Text.slice(r.start, r.end))).toEqual([
      'ui',
      '实机视觉验收',
    ])
  })

  it('avoids redundant lookahead provider call when provider advertises exactPageHasMore and all page items pass validation', async () => {
    const ctx = await baseContext()
    const items = Array.from({ length: 25 }, (_, index) => hit(`exact-${index}`, index))
    for (const item of items) {
      ctx.sessions.create(item.header.id, { meta: item.header })
    }
    const searchSessions = vi.fn().mockResolvedValueOnce({
      items: items.slice(0, 20),
      nextCursor: 'sqlite-cursor-20',
    })
    installSearchQuery(ctx, searchSessions)
    Object.assign(ctx.sessionQuery, { exactPageHasMore: true })

    const response = await (await createSessionTestRemote(ctx, defaults)).search(
      request('exact-has-more'),
      new AbortController().signal,
    )

    expect(response).toMatchObject({
      ok: true,
      value: { hasMore: true },
    })
    if (!response.ok) throw new Error('unreachable')
    expect(response.value.items).toHaveLength(20)
    expect(response.value.nextCursor).toBeDefined()
    expect(searchSessions).toHaveBeenCalledTimes(1)
  })
})
