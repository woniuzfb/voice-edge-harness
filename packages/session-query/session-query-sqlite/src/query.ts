/** Request normalization, parameterized predicates, query compilation, and result presentation. */

import { createHash } from 'node:crypto'
import {
  SessionQueryError,
  materializeSessionEventResultFilters,
  materializeSessionResultFilters,
} from '@deepseek-ai/dsh-session-query'
import type {
  SessionAvailability,
  SessionEventMetadataFilter,
  SessionEventResultFilter,
  SessionEventSearchRequest,
  SessionResultFilter,
  SessionSearchCursor,
  SessionSearchMatchRange,
  SessionSearchQueryMode,
  SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'

/** Collision-free marker inserted before an FTS5 match by `highlight()`. */
export const FTS_HIGHLIGHT_START = '\uFDD0'
/** Collision-free marker inserted after an FTS5 match by `highlight()`. */
export const FTS_HIGHLIGHT_END = '\uFDD1'

/** Largest page size whose internal lookahead remains an exact SQLite integer binding. */
export const SQLITE_MAX_PAGE_LIMIT = Number.MAX_SAFE_INTEGER - 1

/** Portable host-parameter ceiling shared by predicate and statement builders. */
export const SQLITE_PORTABLE_VARIABLE_LIMIT = 32_766

/** Supported outer-predicate budget that keeps SQLite FTS5 MATCH usable. */
export const SQLITE_FTS5_OUTER_PREDICATE_LIMIT = 14

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u

/** One script-homogeneous run extracted from a `terms` query. */
export interface CompiledQueryRun {
  readonly kind: 'ascii' | 'cjk'
  readonly text: string
}

/** Compiled FTS5 `terms` expression plus runs for highlighting and exact quoted phrases. */
export interface CompiledTermsQuery {
  readonly matchExpression: string
  readonly runs: readonly CompiledQueryRun[]
  readonly phrases: readonly string[]
}

/**
 * Reject prospective SQLite binding growth beyond the portable ceiling.
 * @param count - binding count at the current construction boundary.
 */
export function assertPortableBindingCount(count: number): void {
  if (count > SQLITE_PORTABLE_VARIABLE_LIMIT) {
    throw new SessionQueryError(
      `session-search request exceeds SQLite's portable ${SQLITE_PORTABLE_VARIABLE_LIMIT}-variable limit; reduce filter values`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
}

/**
 * Reject compiled outer predicates beyond the supported FTS5 planner budget.
 * @param count - predicate count including fixed statement predicates.
 */
export function assertFts5OuterPredicateCount(count: number): void {
  if (count > SQLITE_FTS5_OUTER_PREDICATE_LIMIT) {
    throw new SessionQueryError(
      `session-search request exceeds the supported SQLite FTS5 outer-predicate budget of ${SQLITE_FTS5_OUTER_PREDICATE_LIMIT}; reduce filters`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
}

/** Limit defaults needed to normalize a search request. */
export interface QueryLimits {
  /** Page size used when the request omits one. */
  defaultLimit: number
  /** Largest accepted page size. */
  maxLimit: number
}

/** Normalized cross-session request. */
export interface NormalizedSessionRequest {
  query: string
  queryMode: SessionSearchQueryMode
  sessionFilters: readonly SessionResultFilter[]
  eventFilters: readonly SessionEventMetadataFilter[]
  limit: number
  cursor?: SessionSearchCursor
}

/** Normalized within-session request. */
export interface NormalizedEventRequest {
  sessionId: SessionEventSearchRequest['sessionId']
  query: string
  queryMode: SessionSearchQueryMode
  filters: readonly SessionEventMetadataFilter[]
  limit: number
  cursor?: SessionSearchCursor
}

/** Parameterized SQL predicate fragment. */
export interface SqlWhere {
  /** SQL without the leading `WHERE`. */
  sql: string
  /** Bindings in placeholder order. */
  params: Array<string | number>
  /** Number of compiled predicates in `sql`. */
  predicateCount: number
}

/**
 * Validate and canonicalize a cross-session request.
 * @param request - caller-provided query, queryMode, filters, limit, and cursor.
 * @param limits - configured default and maximum page sizes.
 * @returns normalized request with explicit arrays, queryMode, and limit.
 */
export function normalizeSessionRequest(
  request: SessionSearchRequest,
  limits: QueryLimits,
): NormalizedSessionRequest {
  const sessionFilters = materializeSessionResultFilters(request.sessionFilters ?? [])
  const eventFilters = materializeMetadataFilters(request.eventFilters ?? [])
  const cursor = materializeCursor(request.cursor)
  return {
    query: normalizeQuery(request.query),
    queryMode: normalizeQueryMode(request.queryMode),
    sessionFilters,
    eventFilters,
    limit: normalizeLimit(request.limit, limits),
    ...cursor === undefined ? {} : { cursor },
  }
}

/**
 * Validate and canonicalize a within-session request.
 * @param request - caller-provided target, query, queryMode, filters, limit, and cursor.
 * @param limits - configured default and maximum page sizes.
 * @returns normalized request with an explicit filter array, queryMode, and limit.
 */
export function normalizeEventRequest(
  request: SessionEventSearchRequest,
  limits: QueryLimits,
): NormalizedEventRequest {
  if (typeof request.sessionId !== 'string') {
    throw new SessionQueryError('session-search session id must be text', 'SESSION_QUERY_INVALID_FILTER')
  }
  const filters = materializeMetadataFilters(request.filters ?? [])
  const cursor = materializeCursor(request.cursor)
  return {
    sessionId: request.sessionId,
    query: normalizeQuery(request.query),
    queryMode: normalizeQueryMode(request.queryMode),
    filters,
    limit: normalizeLimit(request.limit, limits),
    ...cursor === undefined ? {} : { cursor },
  }
}

/**
 * Compile logical-session predicates against selected-document columns.
 * @param filters - validated ANDed logical-session clauses.
 * @returns parameterized SQL fragment and ordered bindings.
 */
export function buildSessionWhere(filters: readonly SessionResultFilter[]): SqlWhere {
  const clauses: string[] = []
  const params: Array<string | number> = []
  for (const filter of filters) {
    switch (filter.kind) {
      case 'id':
        addList(clauses, params, 'session_id', filter.values)
        break
      case 'cwd':
        addNullableList(clauses, params, 'cwd', filter.values)
        break
      case 'created-at':
        addRange(clauses, params, 'created_at', filter)
        break
      case 'parent':
        addNullableList(clauses, params, 'parent_session', filter.values)
        break
      case 'availability': {
        const availability = [...new Set(filter.values)]
        if (availability.length === 0) clauses.push('0')
        else if (availability.length === 1) {
          const value = availability[0] as SessionAvailability
          switch (value) {
            case 'live':
              clauses.push('live = 1')
              break
            case 'persisted':
              clauses.push('persisted = 1')
              break
            default:
              unknownAvailability(value)
          }
        }
        break
      }
      default:
        unknownFilter(filter)
    }
  }
  assertFts5OuterPredicateCount(clauses.length)
  return { sql: clauses.join(' AND '), params, predicateCount: clauses.length }
}

/**
 * Compile event metadata predicates against selected-document columns.
 * @param filters - validated ANDed event metadata clauses.
 * @returns parameterized SQL fragment and ordered bindings.
 */
export function buildEventWhere(filters: readonly SessionEventMetadataFilter[]): SqlWhere {
  const clauses: string[] = []
  const params: Array<string | number> = []
  for (const filter of filters) {
    switch (filter.kind) {
      case 'seq':
        addRange(clauses, params, 'seq', filter)
        break
      case 'time':
        addRange(clauses, params, 'time', filter)
        break
      case 'type':
        addList(clauses, params, 'type', filter.values)
        break
      case 'surface':
        addList(clauses, params, 'surface', filter.values)
        break
      default:
        unknownFilter(filter)
    }
  }
  assertFts5OuterPredicateCount(clauses.length)
  return { sql: clauses.join(' AND '), params, predicateCount: clauses.length }
}

/**
 * Quote caller text as one FTS5 phrase so query syntax remains inert data.
 * @param query - normalized caller query.
 * @returns FTS5 expression containing one escaped literal phrase.
 */
export function quoteFtsData(query: string): string {
  return `"${query.replaceAll('"', '""')}"`
}

/**
 * Build space-separated 2-grams over contiguous CJK runs plus any ASCII/word
 * runs directly adjacent to CJK characters so `unicode61` does not fuse mixed
 * tokens like `删除session` or `会话delete记录` into unsearchable super-tokens.
 * @param text - sanitized document text.
 * @returns space-separated CJK 2-grams and CJK-adjacent word tokens.
 */
export function buildCjkGrams(text: string): string {
  const tokens: string[] = []
  const runs = splitScriptRunsWithAdjacency(text)
  for (const run of runs) {
    if (run.kind === 'cjk') {
      const chars = Array.from(run.text)
      for (let i = 0; i < chars.length - 1; i += 1) {
        tokens.push(`${chars[i]}${chars[i + 1]}`)
      }
    } else if (run.adjacentToCjk) {
      tokens.push(run.text)
    }
  }
  return tokens.join(' ')
}

/**
 * Build space-separated unique single CJK characters for FTS5 `cjk_chars`.
 * @param text - sanitized document text.
 * @returns space-separated deduplicated single-character CJK tokens.
 */
export function buildCjkChars(text: string): string {
  const unique = new Set<string>()
  for (const char of text) {
    if (CJK_CHAR_RE.test(char)) unique.add(char)
  }
  return [...unique].join(' ')
}

/**
 * Compile a `terms` query into a column-prefixed FTS5 MATCH expression,
 * script-split runs for highlighting, and exact quoted phrases for SQL
 * post-filtering via `dsh_phrase_match`.
 * @param rawQuery - normalized caller query.
 * @returns compiled FTS5 expression, highlight runs, and quoted phrases.
 */
export function compileTermsQuery(rawQuery: string): CompiledTermsQuery {
  const segments = splitQuotedSegments(rawQuery)
  const runs: CompiledQueryRun[] = []
  const clauses: string[] = []
  const phrases: string[] = []

  for (const segment of segments) {
    if (segment.quoted) {
      const normalizedPhrase = segment.text.trim().replace(/\s+/gu, ' ')
      if (normalizedPhrase.length > 0) phrases.push(normalizedPhrase)
    }
    const segmentRuns = splitScriptRuns(segment.text)
    for (const run of segmentRuns) {
      runs.push(run)
      if (run.kind === 'ascii') {
        const quoted = quoteFtsData(run.text)
        clauses.push(`(text : ${quoted}* OR cjk_grams : ${quoted}*)`)
      } else {
        const chars = Array.from(run.text)
        if (chars.length === 1) {
          clauses.push(`cjk_chars : ${quoteFtsData(chars[0] ?? '')}`)
        } else {
          const grams: string[] = []
          for (let i = 0; i < chars.length - 1; i += 1) {
            grams.push(`${chars[i]}${chars[i + 1]}`)
          }
          clauses.push(`cjk_grams : ${quoteFtsData(grams.join(' '))}`)
        }
      }
    }
  }

  if (clauses.length === 0) {
    return {
      matchExpression: `text : ${quoteFtsData(rawQuery)}`,
      runs: [],
      phrases,
    }
  }

  return {
    matchExpression: clauses.join(' AND '),
    runs,
    phrases,
  }
}

/**
 * Deterministic SQLite scalar UDF verifying that every quoted phrase appears
 * verbatim (case-insensitive, whitespace-collapsed) in the candidate text.
 * @param text - candidate document text.
 * @param encodedPhrases - JSON-encoded `readonly string[]` of normalized phrases.
 * @returns `1` when all phrases match, `0` otherwise.
 */
export function dshPhraseMatch(text: string, encodedPhrases: string): number {
  let phrases: unknown
  try {
    phrases = JSON.parse(encodedPhrases)
  } catch {
    return 0
  }
  if (!Array.isArray(phrases)) return 0
  if (phrases.length === 0) return 1
  const normalizedText = text.trim().replace(/\s+/gu, ' ').toLowerCase()
  for (const phrase of phrases) {
    if (typeof phrase !== 'string') return 0
    const normalizedPhrase = phrase.trim().replace(/\s+/gu, ' ').toLowerCase()
    if (normalizedPhrase.length > 0 && !normalizedText.includes(normalizedPhrase)) {
      return 0
    }
  }
  return 1
}

/**
 * Remove reserved marker collisions before text enters FTS5 or MATCH.
 * @param text - extracted document text or normalized caller query.
 * @returns text with reserved noncharacters mapped to replacement characters.
 */
export function sanitizeFtsText(text: string): string {
  return text
    .replaceAll('\0', '\uFFFD')
    .replaceAll(FTS_HIGHLIGHT_START, '\uFFFD')
    .replaceAll(FTS_HIGHLIGHT_END, '\uFFFD')
}

/**
 * Build the stable fixed-length SHA-256 request identity stored in opaque cursors.
 * @param request - normalized request whose filter ordering is canonicalized.
 * @returns deterministic 64-character hex SHA-256 digest for cursor binding.
 */
export function requestFingerprint(request: NormalizedSessionRequest | NormalizedEventRequest): string {
  const payload = 'sessionId' in request
    ? JSON.stringify({
      scope: 'events',
      sessionId: request.sessionId,
      query: request.query,
      queryMode: request.queryMode,
      filters: canonicalFilters(request.filters),
      limit: request.limit,
    })
    : JSON.stringify({
      scope: 'sessions',
      query: request.query,
      queryMode: request.queryMode,
      sessionFilters: canonicalFilters(request.sessionFilters),
      eventFilters: canonicalFilters(request.eventFilters),
      limit: request.limit,
    })
  return createHash('sha256').update(payload).digest('hex')
}

/**
 * Build a whitespace-normalized excerpt no longer than `maxChars`.
 * @param markedText - complete document with FTS5 `highlight()` markers.
 * @param maxChars - maximum result length in Unicode code points.
 * @returns bounded plain-text snippet.
 */
export function makeSnippet(markedText: string, maxChars: number): string {
  return extractMarkedSnippetAndRanges(markedText, maxChars).snippet
}

/**
 * Build a whitespace-normalized excerpt and snippet-relative UTF-16 match ranges
 * from FTS5 `highlight()` marked text.
 * @param markedText - complete document with FTS5 `highlight()` markers.
 * @param maxChars - maximum result length in Unicode code points.
 * @returns bounded snippet and half-open UTF-16 `matchRanges`.
 */
export function extractMarkedSnippetAndRanges(
  markedText: string,
  maxChars: number,
): { snippet: string; matchRanges: readonly SessionSearchMatchRange[] } {
  const { text: clean, matchStart, spans } = normalizeMarkedText(markedText)
  const characters = Array.from(clean)
  if (characters.length <= maxChars) {
    return { snippet: clean, matchRanges: spans }
  }
  if (maxChars === 1) return { snippet: '…', matchRanges: [] }
  const matchedIndex = Math.min(matchStart, characters.length - 1)
  let start = Math.max(0, matchedIndex - Math.floor(maxChars / 3))
  const prefix = start > 0 ? '…' : ''
  let suffix = '…'
  let contentLength = maxChars - prefix.length - suffix.length
  if (contentLength < 1) {
    start = matchedIndex
    suffix = ''
    contentLength = maxChars - prefix.length - suffix.length
  } else if (matchedIndex >= start + contentLength) {
    start = matchedIndex - contentLength + 1
  }
  let end = Math.min(characters.length, start + contentLength)
  if (end === characters.length) {
    suffix = ''
    contentLength = maxChars - prefix.length
    start = Math.max(0, end - contentLength)
  }
  end = Math.min(characters.length, start + contentLength)
  const windowUtf16Start = codePointIndexToUtf16(characters, start)
  const windowUtf16End = codePointIndexToUtf16(characters, end)
  const snippet = `${prefix}${characters.slice(start, end).join('')}${suffix}`
  return {
    snippet,
    matchRanges: projectSpans(spans, windowUtf16Start, windowUtf16End, prefix.length),
  }
}

/**
 * Build a bounded plain-text excerpt and snippet-relative UTF-16 match ranges
 * directly in JS for `terms` queries (including CJK single-char, 2-gram, and mixed runs).
 * @param rawText - raw document text.
 * @param runs - compiled query runs to highlight.
 * @param maxCodeUnits - maximum snippet length in UTF-16 code units; defaults to 240.
 * @param phrases - optional quoted phrases to highlight verbatim.
 * @returns bounded snippet with ellipsis compensation and UTF-16 `matchRanges`.
 */
export function extractSnippetAndRanges(
  rawText: string,
  runs: readonly CompiledQueryRun[],
  maxCodeUnits = 240,
  phrases: readonly string[] = [],
): { snippet: string; matchRanges: readonly SessionSearchMatchRange[] } {
  const clean = rawText.trim().replace(/\s+/gu, ' ')
  const spans = findMatchSpans(clean, runs, phrases)
  if (clean.length <= maxCodeUnits) {
    return { snippet: clean, matchRanges: spans }
  }
  if (maxCodeUnits <= 1) return { snippet: '…', matchRanges: [] }

  const firstMatchStart = spans[0]?.start ?? 0
  let start = Math.max(0, firstMatchStart - Math.floor(maxCodeUnits / 3))
  start = snapStartAwayFromLowSurrogate(clean, start)
  const prefix = start > 0 ? '…' : ''
  let suffix = '…'
  let contentLength = maxCodeUnits - prefix.length - suffix.length
  if (contentLength < 1) {
    start = snapStartAwayFromLowSurrogate(clean, firstMatchStart)
    suffix = ''
    contentLength = maxCodeUnits - prefix.length
  } else if (firstMatchStart >= start + contentLength) {
    start = snapStartAwayFromLowSurrogate(clean, Math.max(0, firstMatchStart - contentLength + 1))
  }
  let end = Math.min(clean.length, start + contentLength)
  if (end === clean.length) {
    suffix = ''
    contentLength = maxCodeUnits - prefix.length
    start = snapStartAwayFromLowSurrogate(clean, Math.max(0, end - contentLength))
  } else {
    end = snapEndAwayFromHighSurrogate(clean, end)
  }
  const snippet = `${prefix}${clean.slice(start, end)}${suffix}`
  return {
    snippet,
    matchRanges: projectSpans(spans, start, end, prefix.length),
  }
}

function splitQuotedSegments(rawQuery: string): Array<{ quoted: boolean; text: string }> {
  const segments: Array<{ quoted: boolean; text: string }> = []
  let i = 0
  while (i < rawQuery.length) {
    if (rawQuery[i] === '"') {
      const close = rawQuery.indexOf('"', i + 1)
      if (close === -1) {
        // Unclosed quote: treat remainder as unquoted tokens so syntax stays safe.
        const rest = rawQuery.slice(i + 1)
        if (rest.trim().length > 0) segments.push({ quoted: false, text: rest })
        break
      }
      const inside = rawQuery.slice(i + 1, close)
      if (inside.trim().length > 0) segments.push({ quoted: true, text: inside })
      i = close + 1
    } else {
      const nextQuote = rawQuery.indexOf('"', i)
      const chunk = nextQuote === -1 ? rawQuery.slice(i) : rawQuery.slice(i, nextQuote)
      if (chunk.trim().length > 0) segments.push({ quoted: false, text: chunk })
      if (nextQuote === -1) break
      i = nextQuote
    }
  }
  return segments
}

function splitScriptRuns(text: string): CompiledQueryRun[] {
  return splitScriptRunsWithAdjacency(text).map(({ kind, text: runText }) => ({ kind, text: runText }))
}

function splitScriptRunsWithAdjacency(
  text: string,
): Array<{ kind: 'ascii' | 'cjk'; text: string; adjacentToCjk: boolean }> {
  const runs: Array<{ kind: 'ascii' | 'cjk'; text: string; adjacentToCjk: boolean }> = []
  let currentKind: 'ascii' | 'cjk' | undefined
  let buffer = ''
  let prevWasCjk = false
  let currentAdjacentToCjk = false
  const flush = (nextIsCjk: boolean): void => {
    if (currentKind !== undefined && buffer.length > 0) {
      runs.push({
        kind: currentKind,
        text: buffer,
        adjacentToCjk: currentKind === 'ascii' && (currentAdjacentToCjk || nextIsCjk),
      })
    }
    prevWasCjk = currentKind === 'cjk' && !nextIsCjk ? true : nextIsCjk
    currentKind = undefined
    buffer = ''
    currentAdjacentToCjk = false
  }
  for (const char of text) {
    if (CJK_CHAR_RE.test(char)) {
      if (currentKind !== 'cjk') flush(true)
      currentKind = 'cjk'
      buffer += char
    } else if (WORD_CHAR_RE.test(char)) {
      if (currentKind !== 'ascii') {
        const precededByCjk = currentKind === 'cjk'
        flush(false)
        currentAdjacentToCjk = precededByCjk || prevWasCjk
      }
      currentKind = 'ascii'
      buffer += char
    } else {
      flush(false)
      prevWasCjk = false
    }
  }
  flush(false)
  return runs
}

function charBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined
  const code = text.charCodeAt(index - 1)
  return code >= 0xDC00 && code <= 0xDFFF && index >= 2
    ? text.slice(index - 2, index)
    : text.charAt(index - 1)
}

function charAt(text: string, index: number): string | undefined {
  if (index >= text.length) return undefined
  const code = text.charCodeAt(index)
  return code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length
    ? text.slice(index, index + 2)
    : text.charAt(index)
}

function isWordStartBoundary(text: string, index: number): boolean {
  const prevChar = charBefore(text, index)
  if (prevChar === undefined || CJK_CHAR_RE.test(prevChar)) return true
  return !WORD_CHAR_RE.test(prevChar)
}

function isWordEndBoundary(text: string, index: number): boolean {
  const nextChar = charAt(text, index)
  if (nextChar === undefined || CJK_CHAR_RE.test(nextChar)) return true
  return !WORD_CHAR_RE.test(nextChar) && nextChar !== '-'
}

function isStandaloneAsciiBoundaryBefore(text: string, index: number): boolean {
  const prevChar = charBefore(text, index)
  if (prevChar === undefined || CJK_CHAR_RE.test(prevChar)) return true
  return !WORD_CHAR_RE.test(prevChar) && prevChar !== '-'
}

function findFullPhraseSpans(
  clean: string,
  runs: readonly CompiledQueryRun[],
): SessionSearchMatchRange[] {
  if (runs.length < 2) return []
  let patternText = ''
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i]
    if (run === undefined) continue
    if (i > 0) {
      const prev = runs[i - 1]
      patternText += prev?.kind === run.kind ? '\\s+' : '\\s*'
    }
    patternText += escapeRegex(run.text)
  }
  const firstAscii = runs[0]?.kind === 'ascii'
  const lastAscii = runs.at(-1)?.kind === 'ascii'
  const pattern = new RegExp(patternText, 'giu')
  const spans: Array<{ start: number; end: number }> = []
  let match: RegExpExecArray | null
  while ((match = pattern.exec(clean)) !== null) {
    if (match[0].length === 0) break
    const start = match.index
    const end = start + match[0].length
    if ((firstAscii && !isWordStartBoundary(clean, start)) || (lastAscii && !isWordEndBoundary(clean, end))) {
      pattern.lastIndex = start + 1
      continue
    }
    spans.push({ start, end })
  }
  return mergeSpans(spans)
}

function findMatchSpans(
  clean: string,
  runs: readonly CompiledQueryRun[],
  phrases: readonly string[],
): SessionSearchMatchRange[] {
  if (clean.length === 0) return []
  if (phrases.length === 0 && runs.length >= 2) {
    const fullPhraseSpans = findFullPhraseSpans(clean, runs)
    if (fullPhraseSpans.length > 0) return fullPhraseSpans
  }
  const needles: Array<{ text: string; requireWordStart: boolean }> = []
  const seen = new Set<string>()
  for (const phrase of phrases) {
    const normalized = phrase.trim().replace(/\s+/gu, ' ')
    const key = `phrase:${normalized.toLowerCase()}`
    if (normalized.length > 0 && !seen.has(key)) {
      seen.add(key)
      needles.push({ text: normalized, requireWordStart: false })
    }
  }
  for (const run of runs) {
    const requireWordStart = run.kind === 'ascii'
    const key = `${requireWordStart ? 'ascii' : 'cjk'}:${run.text.toLowerCase()}`
    if (run.text.length > 0 && !seen.has(key)) {
      seen.add(key)
      needles.push({ text: run.text, requireWordStart })
    }
  }
  const rawSpans: Array<{ start: number; end: number }> = []
  for (const needle of needles) {
    const pattern = new RegExp(escapeRegex(needle.text), 'giu')
    const standaloneSpans: Array<{ start: number; end: number }> = []
    const fallbackSpans: Array<{ start: number; end: number }> = []
    let match: RegExpExecArray | null
    while ((match = pattern.exec(clean)) !== null) {
      if (match[0].length === 0) break
      const start = match.index
      const end = start + match[0].length
      if (needle.requireWordStart) {
        if (!isWordStartBoundary(clean, start)) {
          pattern.lastIndex = start + 1
          continue
        }
        if (isStandaloneAsciiBoundaryBefore(clean, start) && isWordEndBoundary(clean, end)) {
          standaloneSpans.push({ start, end })
        } else {
          fallbackSpans.push({ start, end })
        }
      } else {
        fallbackSpans.push({ start, end })
      }
    }
    rawSpans.push(...(standaloneSpans.length > 0 ? standaloneSpans : fallbackSpans))
  }
  return mergeSpans(rawSpans)
}

function mergeSpans(rawSpans: Array<{ start: number; end: number }>): SessionSearchMatchRange[] {
  if (rawSpans.length === 0) return []
  rawSpans.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const span of rawSpans) {
    const prev = merged.at(-1)
    if (prev !== undefined && span.start <= prev.end) {
      if (span.end > prev.end) prev.end = span.end
    } else {
      merged.push({ start: span.start, end: span.end })
    }
  }
  return merged
}

function projectSpans(
  spans: readonly SessionSearchMatchRange[],
  windowStart: number,
  windowEnd: number,
  prefixLength: number,
): SessionSearchMatchRange[] {
  const result: SessionSearchMatchRange[] = []
  for (const span of spans) {
    if (span.end <= windowStart || span.start >= windowEnd) continue
    const start = Math.max(span.start, windowStart) - windowStart + prefixLength
    const end = Math.min(span.end, windowEnd) - windowStart + prefixLength
    if (end > start) result.push({ start, end })
  }
  return result
}

function codePointIndexToUtf16(characters: readonly string[], cpIndex: number): number {
  let offset = 0
  for (let i = 0; i < cpIndex && i < characters.length; i += 1) {
    offset += characters[i]?.length ?? 0
  }
  return offset
}

function snapStartAwayFromLowSurrogate(text: string, index: number): number {
  if (index > 0 && index < text.length) {
    const code = text.charCodeAt(index)
    if (code >= 0xDC00 && code <= 0xDFFF) return index + 1
  }
  return index
}

function snapEndAwayFromHighSurrogate(text: string, index: number): number {
  if (index > 0 && index < text.length) {
    const code = text.charCodeAt(index - 1)
    if (code >= 0xD800 && code <= 0xDBFF) return index - 1
  }
  return index
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function normalizeMarkedText(
  markedText: string,
): { text: string; matchStart: number; spans: SessionSearchMatchRange[] } {
  const characters: string[] = []
  let utf16Length = 0
  let matchStart: number | undefined
  let activeSpanStart: number | undefined
  const rawSpans: Array<{ start: number; end: number }> = []
  for (const character of markedText) {
    if (character === FTS_HIGHLIGHT_START) {
      matchStart ??= characters.length
      activeSpanStart ??= utf16Length
      continue
    }
    if (character === FTS_HIGHLIGHT_END) {
      if (activeSpanStart !== undefined && utf16Length > activeSpanStart) {
        rawSpans.push({ start: activeSpanStart, end: utf16Length })
      }
      activeSpanStart = undefined
      continue
    }
    if (/\s/u.test(character)) {
      if (characters.length > 0 && characters.at(-1) !== ' ') {
        characters.push(' ')
        utf16Length += 1
      }
    } else {
      characters.push(character)
      utf16Length += character.length
    }
  }
  if (characters.at(-1) === ' ') {
    characters.pop()
    utf16Length -= 1
  }
  if (activeSpanStart !== undefined && utf16Length > activeSpanStart) {
    rawSpans.push({ start: activeSpanStart, end: utf16Length })
  }
  const clamped = rawSpans
    .map(span => ({ start: span.start, end: Math.min(span.end, utf16Length) }))
    .filter(span => span.end > span.start)
  return {
    text: characters.join(''),
    matchStart: matchStart ?? 0,
    spans: mergeSpans(clamped),
  }
}

function normalizeQuery(value: string): string {
  if (typeof value !== 'string') {
    throw new SessionQueryError('session-search query must be text', 'SESSION_QUERY_INVALID_QUERY')
  }
  const query = value.trim().replace(/\s+/gu, ' ')
  if (query.length === 0) {
    throw new SessionQueryError(
      'session-search query must contain non-whitespace text',
      'SESSION_QUERY_INVALID_QUERY',
    )
  }
  if (query.includes('\0')) {
    throw new SessionQueryError(
      'session-search query must not contain NUL',
      'SESSION_QUERY_INVALID_QUERY',
    )
  }
  return sanitizeFtsText(query)
}

function normalizeQueryMode(mode: SessionSearchQueryMode | undefined): SessionSearchQueryMode {
  if (mode === undefined) return 'phrase'
  const candidate: string = mode
  if (candidate === 'phrase' || candidate === 'terms') return candidate
  throw new SessionQueryError(
    `session-search queryMode "${candidate}" is not supported`,
    'SESSION_QUERY_INVALID_QUERY',
  )
}

function materializeCursor(cursor: SessionSearchCursor | undefined): SessionSearchCursor | undefined {
  if (cursor === undefined) return undefined
  if (typeof cursor !== 'string') {
    throw new SessionQueryError('session-search cursor must be text', 'SESSION_QUERY_INVALID_CURSOR')
  }
  return cursor
}

function materializeMetadataFilters(
  filters: readonly SessionEventMetadataFilter[],
): SessionEventMetadataFilter[] {
  const candidates: readonly SessionEventResultFilter[] = filters
  for (const filter of candidates) {
    switch (filter.kind) {
      case 'seq':
      case 'time':
      case 'type':
      case 'surface':
        break
      case 'text':
        throw new SessionQueryError(
          'session-search metadata filters do not accept text clauses',
          'SESSION_QUERY_INVALID_FILTER',
        )
      default:
        unknownFilter(filter)
    }
  }
  return materializeSessionEventResultFilters(filters) as SessionEventMetadataFilter[]
}

function normalizeLimit(value: number | undefined, limits: QueryLimits): number {
  const limit = value ?? limits.defaultLimit
  const maxLimit = Math.min(limits.maxLimit, SQLITE_MAX_PAGE_LIMIT)
  if (
    !Number.isSafeInteger(limit)
    || limit < 1
    || limit > maxLimit
  ) {
    throw new SessionQueryError(
      `session-search limit must be an integer between 1 and ${maxLimit}`,
      'SESSION_QUERY_INVALID_LIMIT',
    )
  }
  return limit
}

function addList(
  clauses: string[],
  params: Array<string | number>,
  column: string,
  values: readonly (string | number)[],
): void {
  if (values.length === 0) {
    clauses.push('0')
    return
  }
  clauses.push(`${column} IN (${appendListBindings(params, values)})`)
}

function addNullableList(
  clauses: string[],
  params: Array<string | number>,
  column: string,
  values: readonly (string | null)[],
): void {
  if (values.length === 0) {
    clauses.push('0')
    return
  }
  const concrete = values.filter((value): value is string => value !== null)
  const parts: string[] = []
  if (concrete.length > 0) {
    parts.push(`${column} IN (${appendListBindings(params, concrete)})`)
  }
  if (values.includes(null)) parts.push(`${column} IS NULL`)
  clauses.push(`(${parts.join(' OR ')})`)
}

function addRange(
  clauses: string[],
  params: Array<string | number>,
  column: string,
  range: { from?: number; to?: number },
): void {
  if (range.from !== undefined) {
    assertPortableBindingCount(params.length + 1)
    clauses.push(`CAST(${column} AS INTEGER) >= ?`)
    params.push(range.from)
  }
  if (range.to !== undefined) {
    assertPortableBindingCount(params.length + 1)
    clauses.push(`CAST(${column} AS INTEGER) <= ?`)
    params.push(range.to)
  }
}

function appendListBindings(
  params: Array<string | number>,
  values: readonly (string | number)[],
): string {
  assertPortableBindingCount(params.length + values.length)
  for (const value of values) params.push(value)
  return values.map(() => '?').join(', ')
}

function canonicalFilters(filters: readonly (SessionResultFilter | SessionEventMetadataFilter)[]): unknown[] {
  return filters.map((filter) => {
    if ('values' in filter) {
      return { ...filter, values: [...filter.values].sort(compareNullable) }
    }
    return {
      kind: filter.kind,
      from: filter.from ?? null,
      to: filter.to ?? null,
    }
  }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

function compareNullable(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return -1
  if (b === null) return 1
  return a.localeCompare(b)
}

function unknownAvailability(value: never): never {
  throw new SessionQueryError(
    `session availability filter contains unknown value "${String(value)}"`,
    'SESSION_QUERY_INVALID_FILTER',
  )
}

function unknownFilter(filter: never): never {
  const kind = (filter as { kind?: unknown }).kind
  throw new SessionQueryError(
    `session filter contains unknown kind ${typeof kind === 'string' ? `"${kind}"` : '(missing)'}`,
    'SESSION_QUERY_INVALID_FILTER',
  )
}
