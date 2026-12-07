import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionSearchCursor, type SessionQueryErrorCode } from '@deepseek-ai/dsh-session-query'
import {
  buildCjkChars,
  buildCjkGrams,
  buildEventWhere,
  buildSessionWhere,
  compileTermsQuery,
  dshPhraseMatch,
  extractSnippetAndRanges,
  FTS_HIGHLIGHT_END,
  FTS_HIGHLIGHT_START,
  makeSnippet,
  normalizeEventRequest,
  normalizeSessionRequest,
  quoteFtsData,
  requestFingerprint,
  SQLITE_FTS5_OUTER_PREDICATE_LIMIT,
  SQLITE_MAX_PAGE_LIMIT,
  type NormalizedEventRequest,
  type NormalizedSessionRequest,
} from '../src/query.ts'

const limits = { defaultLimit: 2, maxLimit: 3 }

function expectCode(code: SessionQueryErrorCode): Error {
  return expect.objectContaining({ code }) as Error
}

describe('SQLite search request normalization', () => {
  it('normalizes both scopes, defaults arrays and limits, and preserves cursors', () => {
    expect(normalizeSessionRequest({ query: '  alpha\n beta  ' }, limits)).toEqual({
      query: 'alpha beta',
      queryMode: 'phrase',
      sessionFilters: [],
      eventFilters: [],
      limit: 2,
    })
    expect(normalizeSessionRequest({
      query: 'needle',
      queryMode: 'terms',
      sessionFilters: [{ kind: 'availability', values: ['live'] }],
      eventFilters: [{ kind: 'surface', values: ['current'] }],
      limit: 3,
      cursor: SessionSearchCursor('next'),
    }, limits)).toEqual({
      query: 'needle',
      queryMode: 'terms',
      sessionFilters: [{ kind: 'availability', values: ['live'] }],
      eventFilters: [{ kind: 'surface', values: ['current'] }],
      limit: 3,
      cursor: SessionSearchCursor('next'),
    })
    expect(normalizeEventRequest({ sessionId: SessionId('s'), query: 'needle' }, limits)).toEqual({
      sessionId: SessionId('s'),
      query: 'needle',
      queryMode: 'phrase',
      filters: [],
      limit: 2,
    })
    expect(normalizeEventRequest({
      sessionId: SessionId('s'),
      query: 'needle',
      queryMode: 'terms',
      filters: [{ kind: 'seq', from: 1 }],
      cursor: SessionSearchCursor('next'),
    }, limits)).toEqual({
      sessionId: SessionId('s'),
      query: 'needle',
      queryMode: 'terms',
      filters: [{ kind: 'seq', from: 1 }],
      limit: 2,
      cursor: SessionSearchCursor('next'),
    })
  })

  it('rejects non-text, blank, non-integer, non-positive, and oversized requests', () => {
    expect(() => normalizeSessionRequest({ query: 1 as never }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
    expect(() => normalizeSessionRequest({ query: ' \n ' }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
    expect(() => normalizeSessionRequest({ query: 'bad\0query' }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
    expect(() => normalizeEventRequest({ sessionId: 1 as never, query: 'x' }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => normalizeEventRequest({
      sessionId: SessionId('s'),
      query: 'x',
      cursor: 1 as never,
    }, limits)).toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    expect(() => normalizeSessionRequest({
      query: 'x',
      eventFilters: [{ kind: 'text', text: 'x' } as never],
    }, limits)).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => normalizeSessionRequest({
      query: 'x',
      eventFilters: [{} as never],
    }, limits)).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    for (const limit of [1.5, 0, 4]) {
      expect(() => normalizeEventRequest({ sessionId: SessionId('s'), query: 'x', limit }, limits))
        .toThrow(expectCode('SESSION_QUERY_INVALID_LIMIT'))
    }
    expect(() => normalizeEventRequest({
      sessionId: SessionId('s'),
      query: 'x',
      limit: SQLITE_MAX_PAGE_LIMIT + 1,
    }, { defaultLimit: 1, maxLimit: SQLITE_MAX_PAGE_LIMIT + 1 }))
      .toThrow(expectCode('SESSION_QUERY_INVALID_LIMIT'))
  })

  it('materializes owned filter values during normalization', () => {
    const values = ['live'] as Array<'live' | 'persisted'>
    const filter = { kind: 'availability' as const, values }
    const request = { query: 'needle', sessionFilters: [filter] }
    const normalized = normalizeSessionRequest(request, limits)

    values[0] = 'persisted'
    request.sessionFilters.push({ kind: 'availability', values: ['persisted'] })
    expect(normalized.sessionFilters).toEqual([{ kind: 'availability', values: ['live'] }])
  })
})

describe('SQLite search predicate compilation', () => {
  it('compiles all logical-session clauses including empty and nullable values', () => {
    expect(buildSessionWhere([])).toEqual({ sql: '', params: [], predicateCount: 0 })
    expect(buildSessionWhere([{ kind: 'id', values: [] }])).toEqual({
      sql: '0',
      params: [],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'id', values: [SessionId('a'), SessionId('b')] }])).toEqual({
      sql: 'session_id IN (?, ?)',
      params: [SessionId('a'), SessionId('b')],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'cwd', values: [] }])).toEqual({
      sql: '0',
      params: [],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'cwd', values: [null] }])).toEqual({
      sql: '(cwd IS NULL)',
      params: [],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'cwd', values: ['/a'] }])).toEqual({
      sql: '(cwd IN (?))',
      params: ['/a'],
      predicateCount: 1,
    })
    expect(buildSessionWhere([{ kind: 'parent', values: [SessionId('p'), null] }])).toEqual({
      sql: '(parent_session IN (?) OR parent_session IS NULL)',
      params: [SessionId('p')],
      predicateCount: 1,
    })
    expect(buildSessionWhere([
      { kind: 'created-at', from: 1, to: 2 },
      { kind: 'availability', values: [] },
      { kind: 'availability', values: ['live', 'live'] },
      { kind: 'availability', values: ['live', 'persisted'] },
    ])).toEqual({
      sql: 'CAST(created_at AS INTEGER) >= ? AND CAST(created_at AS INTEGER) <= ? AND 0 AND live = 1',
      params: [1, 2],
      predicateCount: 4,
    })
    expect(buildSessionWhere([{ kind: 'created-at' }])).toEqual({
      sql: '',
      params: [],
      predicateCount: 0,
    })
  })

  it('compiles every event clause and empty lists', () => {
    expect(buildEventWhere([
      { kind: 'seq', from: 1 },
      { kind: 'time', to: 9 },
      { kind: 'type', values: ['user/message'] },
      { kind: 'surface', values: ['current', 'log-only'] },
    ])).toEqual({
      sql: 'CAST(seq AS INTEGER) >= ? AND CAST(time AS INTEGER) <= ? AND type IN (?) AND surface IN (?, ?)',
      params: [1, 9, 'user/message', 'current', 'log-only'],
      predicateCount: 4,
    })
    expect(buildEventWhere([
      { kind: 'type', values: [] },
      { kind: 'surface', values: [] },
    ])).toEqual({ sql: '0 AND 0', params: [], predicateCount: 2 })
  })

  it('rejects predicate builders above the supported FTS5 outer budget', () => {
    const filters = Array.from(
      { length: SQLITE_FTS5_OUTER_PREDICATE_LIMIT },
      () => ({ kind: 'id' as const, values: [SessionId('safe')] }),
    )

    expect(buildSessionWhere(filters).predicateCount).toBe(SQLITE_FTS5_OUTER_PREDICATE_LIMIT)
    expect(() => buildSessionWhere([
      ...filters,
      { kind: 'id', values: [SessionId('over')] },
    ])).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })

  it('rejects runtime-unknown filter discriminants in both SQL builders', () => {
    expect(() => buildSessionWhere([{ kind: 'future' } as never]))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => buildEventWhere([{ kind: 'future' } as never]))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => buildSessionWhere([{ kind: 'availability', values: ['future'] } as never]))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => buildSessionWhere([{} as never]))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })
})

describe('SQLite query identity and presentation', () => {
  it('quotes all caller MATCH syntax as data', () => {
    expect(quoteFtsData('say "needle" OR *')).toBe('"say ""needle"" OR *"')
  })

  it('canonicalizes request and filter ordering in both scopes', () => {
    const sessionA: NormalizedSessionRequest = {
      query: 'needle',
      queryMode: 'phrase',
      limit: 2,
      sessionFilters: [
        { kind: 'cwd', values: ['/b', '/a'] },
        { kind: 'parent', values: [null, SessionId('p')] },
        { kind: 'id', values: [SessionId('same'), SessionId('same')] },
        { kind: 'created-at', from: 1 },
      ],
      eventFilters: [{ kind: 'time', to: 9 }],
    }
    const sessionB: NormalizedSessionRequest = {
      query: 'needle',
      queryMode: 'phrase',
      limit: 2,
      sessionFilters: [
        { kind: 'created-at', from: 1 },
        { kind: 'id', values: [SessionId('same'), SessionId('same')] },
        { kind: 'parent', values: [SessionId('p'), null] },
        { kind: 'cwd', values: ['/a', '/b'] },
      ],
      eventFilters: [{ kind: 'time', to: 9 }],
    }
    expect(requestFingerprint(sessionA)).toBe(requestFingerprint(sessionB))
    expect(requestFingerprint(sessionA)).toMatch(/^[0-9a-f]{64}$/u)
    expect(requestFingerprint(sessionA)).not.toBe(requestFingerprint({ ...sessionB, queryMode: 'terms' }))

    const eventA: NormalizedEventRequest = {
      sessionId: SessionId('s'),
      query: 'needle',
      queryMode: 'phrase',
      limit: 2,
      filters: [{ kind: 'seq' }, { kind: 'surface', values: ['shadowed', 'current'] }],
    }
    const eventB: NormalizedEventRequest = {
      sessionId: SessionId('s'),
      query: 'needle',
      queryMode: 'phrase',
      limit: 2,
      filters: [{ kind: 'surface', values: ['current', 'shadowed'] }, { kind: 'seq' }],
    }
    expect(requestFingerprint(eventA)).toBe(requestFingerprint(eventB))
    expect(requestFingerprint(eventA)).not.toBe(requestFingerprint({ ...eventB, sessionId: SessionId('other') }))
    expect(requestFingerprint(eventA)).not.toBe(requestFingerprint({ ...eventB, queryMode: 'terms' }))
  })

  it('normalizes, bounds, and positions snippets by Unicode code point', () => {
    expect(makeSnippet('  short\ntext  ', 20)).toBe('short text')
    expect(makeSnippet(`abcde${FTS_HIGHLIGHT_START}f${FTS_HIGHLIGHT_END}`, 1)).toBe('…')
    expect(makeSnippet('abcdefghij', 5)).toBe('abcd…')
    expect(makeSnippet(`ab${FTS_HIGHLIGHT_START}c${FTS_HIGHLIGHT_END}defghij`, 5)).toBe('…bcd…')
    expect(makeSnippet(`ab${FTS_HIGHLIGHT_START}c${FTS_HIGHLIGHT_END}defghij`, 3)).toBe('…c…')
    expect(makeSnippet(`abcde${FTS_HIGHLIGHT_START}f${FTS_HIGHLIGHT_END}`, 2)).toBe('…f')
    expect(makeSnippet(`abcde${FTS_HIGHLIGHT_START}f${FTS_HIGHLIGHT_END}`, 5)).toBe('…cdef')
    expect(makeSnippet(`  x—${FTS_HIGHLIGHT_START}café${FTS_HIGHLIGHT_END}\n y  `, 20))
      .toBe('x—café y')
  })

  it('builds CJK 2-grams, deduplicated single-character tokens, and column-prefixed terms queries', () => {
    expect(buildCjkGrams('删除会话delete记录')).toBe('删除 除会 会话 delete 记录')
    expect(buildCjkChars('删除删除会')).toBe('删 除 会')

    const mixed = compileTermsQuery('删除session')
    expect(mixed.matchExpression).toBe('cjk_grams : "删除" AND (text : "session"* OR cjk_grams : "session"*)')
    expect(mixed.runs).toEqual([
      { kind: 'cjk', text: '删除' },
      { kind: 'ascii', text: 'session' },
    ])
    expect(mixed.phrases).toEqual([])

    const single = compileTermsQuery('删')
    expect(single.matchExpression).toBe('cjk_chars : "删"')

    const quoted = compileTermsQuery('"会话delete记录"')
    expect(quoted.matchExpression).toBe('cjk_grams : "会话" AND (text : "delete"* OR cjk_grams : "delete"*) AND cjk_grams : "记录"')
    expect(quoted.phrases).toEqual(['会话delete记录'])

    const hostile = compileTermsQuery('foo:bar OR (NOT "baz*)')
    expect(hostile.matchExpression).toBe(
      '(text : "foo"* OR cjk_grams : "foo"*) AND (text : "bar"* OR cjk_grams : "bar"*) AND (text : "OR"* OR cjk_grams : "OR"*) AND (text : "NOT"* OR cjk_grams : "NOT"*) AND (text : "baz"* OR cjk_grams : "baz"*)',
    )
  })

  it('verifies quoted phrases deterministically and extracts UTF-16 snippet matchRanges', () => {
    const encoded = JSON.stringify(['会话delete记录'])
    expect(dshPhraseMatch('前置 会话DELETE记录 后置', encoded)).toBe(1)
    expect(dshPhraseMatch('会话 干扰 delete 干扰 记录', encoded)).toBe(0)

    const compiled = compileTermsQuery('删除session')
    const extracted = extractSnippetAndRanges('  请先删除session缓存再重试  ', compiled.runs, 240)
    expect(extracted.snippet).toBe('请先删除session缓存再重试')
    expect(extracted.matchRanges.map(r => extracted.snippet.slice(r.start, r.end))).toEqual(['删除session'])

    const windowed = extractSnippetAndRanges('😀'.repeat(10) + '删除session' + '尾'.repeat(20), compiled.runs, 16)
    expect(windowed.snippet.length).toBeLessThanOrEqual(16)
    expect(windowed.matchRanges.length).toBeGreaterThan(0)
    for (const range of windowed.matchRanges) {
      expect(range.start).toBeGreaterThanOrEqual(0)
      expect(range.end).toBeLessThanOrEqual(windowed.snippet.length)
      expect(range.end).toBeGreaterThan(range.start)
    }
  })

  it('prioritizes full-phrase matches and standalone ASCII words in snippet matchRanges', () => {
    const compiled = compileTermsQuery('UI 实机视觉验收')
    // Contiguous full phrase present alongside ui-workspace, isolated ui, and build/require:
    // ONLY the full phrase "UI 实机视觉验收" should be highlighted.
    const fullPhrase = extractSnippetAndRanges(
      '排查 ui-workspace 与孤立 ui 及 build require 后完成 UI 实机视觉验收',
      compiled.runs,
      240,
      compiled.phrases,
    )
    expect(fullPhrase.matchRanges.map(r => fullPhrase.snippet.slice(r.start, r.end))).toEqual([
      'UI 实机视觉验收',
    ])

    // Non-contiguous fallback with standalone UI + ui-workspace + build/require:
    // highlights standalone UI and 实机视觉验收, skipping ui-workspace and build/require.
    const scattered = extractSnippetAndRanges(
      'build require 检查 ui-workspace 后完成 UI 部分的 实机视觉验收',
      compiled.runs,
      240,
      compiled.phrases,
    )
    expect(scattered.matchRanges.map(r => scattered.snippet.slice(r.start, r.end))).toEqual([
      'UI',
      '实机视觉验收',
    ])

    // CJK-adjacent fallback still highlights 中文ui and 实机视觉验收
    const cjkAdjacent = extractSnippetAndRanges(
      'build 之后检查 中文ui 与 实机视觉验收',
      compiled.runs,
      240,
      compiled.phrases,
    )
    expect(cjkAdjacent.matchRanges.map(r => cjkAdjacent.snippet.slice(r.start, r.end))).toEqual([
      'ui',
      '实机视觉验收',
    ])
  })

  it('rejects unsupported queryMode values', () => {
    expect(() => normalizeSessionRequest({ query: 'needle', queryMode: 'fuzzy' as never }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
    expect(() => normalizeEventRequest({ sessionId: SessionId('s'), query: 'needle', queryMode: 'fuzzy' as never }, limits))
      .toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
  })
})
