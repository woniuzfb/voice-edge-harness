/** Cold-safe Session list and search projection. */

import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type {
  Session,
  SessionEvent,
  SessionEventType,
  SessionHeader,
  SessionId,
} from '@deepseek-ai/dsh-session'
import type { ProjectionHandle, ProjectionSnapshot, SessionProjectionMap } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import {
  SessionQueryError,
  type SessionEventSurface,
  type SessionRecord,
  type SessionSearchCursor,
} from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from './types.ts'
import type {
  ListActivityContributor,
  SearchScopeContributor,
  SessionListMetadata,
  SessionProjectionHints,
  SessionSearchEventsRequest,
  SessionSearchEventsValue,
  SessionSearchItem,
  SessionSearchQueryMode,
  SessionSearchRequest,
  SessionSearchScope,
  SessionSearchValue,
  SessionSummary,
} from './types.ts'

const SEARCH_PROVIDER_CALL_LIMIT = 100
const SESSION_SEARCH_QUERY_MAX_CHARS = 500
const SESSION_SEARCH_MAX_LIMIT = 100
const SESSION_SEARCH_EVENTS_DEFAULT_LIMIT = 50
const SESSION_SEARCH_EVENTS_MAX_LIMIT = 100
const BASE_MESSAGE_TYPES: readonly SessionEventType[] = ['user/message', 'assistant/message']
const BASE_SURFACES: readonly SessionEventSurface[] = ['current']

const sessionListMetadataSchema: z.ZodType<SessionListMetadata> = z.object({
  blank: z.boolean(),
  lastPromptAt: z.number().nullable(),
})

const imageLimitsSchema = z.object({
  maxImageBytes: z.number().int().positive(),
  maxImagesPerMessage: z.number().int().positive(),
  maxMessageImageBytes: z.number().int().positive(),
  maxImagePixels: z.number().int().positive(),
  maxImageDimension: z.number().int().positive(),
  mediaTypes: z.array(z.string()),
}) as unknown as z.ZodType<ImageAttachmentLimits>

const CONVERSATION_START_EVENTS: ReadonlySet<string> = new Set([
  'turn/start',
])

interface OuterSearchCursorEnvelope {
  readonly v: 1
  readonly q: string
  readonly a: string
  readonly c: string
}

/**
 * Test whether a committed Session event type marks the start of a conversation.
 * @param type - Session event type.
 * @returns whether the event clears a Session's blank state.
 */
export function isConversationStartEvent(type: string): boolean {
  return CONVERSATION_START_EVENTS.has(type)
}

/**
 * Advance the Session-list metadata projection by one committed event.
 * @param state - metadata before the event.
 * @param event - next committed Session event.
 * @returns the original or advanced metadata value.
 */
export function applySessionListMetadata(
  state: SessionListMetadata,
  event: SessionEvent,
): SessionListMetadata {
  const blank = state.blank && !isConversationStartEvent(event.type)
  const lastPromptAt = event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.time
    : state.lastPromptAt
  return blank === state.blank && lastPromptAt === state.lastPromptAt
    ? state
    : { blank, lastPromptAt }
}

/**
 * Return the longest prefix containing at most `maximum` Unicode code points.
 * @param value - source text.
 * @param maximum - maximum number of Unicode code points.
 * @returns the source text or its longest allowed prefix.
 */
export function truncateUnicodeCodePoints(value: string, maximum: number): string {
  let count = 0
  let end = 0
  for (const codePoint of value) {
    if (count === maximum) return value.slice(0, end)
    count++
    end += codePoint.length
  }
  return value
}

/** Activity and blankness evaluator exposed to `ApiSessionAgentController`. */
export interface ListActivityEvaluator {
  isConversationStart(event: SessionEvent): boolean
  isBlankByContributors(session: Session): boolean
}

/** Owns list projection registration, bounded cold summaries, and authorized search. */
export class ApiSessionList implements ListActivityEvaluator {
  private listMetadata!: ProjectionHandle<SessionListMetadata>
  private readonly searchScopeContributors = new Set<SearchScopeContributor>()
  private readonly listActivityContributors = new Set<ListActivityContributor>()

  /**
   * @param ctx - Host context carrying Session, query, persistence, and projection services.
   * @param workSliceMs - Resolved positive integral list-work budget in milliseconds.
   */
  constructor(private readonly ctx: Context, private readonly workSliceMs: number) {}

  /**
   * Register a domain search-scope contributor (extra event types, surfaces, sourceKind).
   * @param contributor - contributor descriptor.
   * @returns idempotent disposer removing the registration.
   */
  registerSearchScopeContributor(contributor: SearchScopeContributor): () => void {
    this.searchScopeContributors.add(contributor)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.searchScopeContributors.delete(contributor)
    }
  }

  /**
   * Register a domain list-activity contributor (independent projection & event activity).
   * @param contributor - contributor descriptor.
   * @returns idempotent disposer removing the registration.
   */
  registerListActivityContributor(contributor: ListActivityContributor): () => void {
    this.listActivityContributors.add(contributor)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.listActivityContributors.delete(contributor)
    }
  }

  /**
   * Test whether an event starts a conversation under core rules or any registered contributor.
   * @param event - committed Session event.
   * @returns true if the event marks the Session non-blank.
   */
  isConversationStart(event: SessionEvent): boolean {
    if (isConversationStartEvent(event.type)) return true
    for (const contributor of this.listActivityContributors) {
      if (contributor.isConversationStartEvent?.(event) === true) return true
    }
    return false
  }

  /**
   * Test whether all registered list-activity contributors consider a live Session blank.
   * @param session - attached live Session.
   * @returns false if any contributor marks the Session non-blank.
   */
  isBlankByContributors(session: Session): boolean {
    if (!this.listMetadata.stateOf(session).blank) return false
    for (const contributor of this.listActivityContributors) {
      if (contributor.readActivity !== undefined) {
        const values = contributor.projectionKey === undefined
          ? undefined
          : this.readSingleProjectionValues(session, contributor.projectionKey)
        if (contributor.readActivity(values, session.header)?.blank === false) return false
      }
    }
    return true
  }

  /**
   * Resolve an activity timestamp from registered contributors for a live `session/event`.
   * @param event - committed Session event.
   * @returns activity timestamp in Unix ms, or undefined when no contributor claims it.
   */
  activityTimeForEvent(event: SessionEvent): number | undefined {
    for (const contributor of this.listActivityContributors) {
      const time = contributor.activityTimeOf?.(event)
      if (time !== undefined) return time
    }
    return undefined
  }

  /**
   * Classify a Session's open-string `sourceKind` via registered search-scope contributors.
   * @param header - Session header to classify.
   * @returns matched contributor `sourceKind`, or `'standard'` by default.
   */
  classifySourceKind(header: SessionHeader): string {
    for (const contributor of this.searchScopeContributors) {
      if (contributor.sourceKind !== undefined && contributor.matchesSession?.(header) === true) {
        return contributor.sourceKind
      }
    }
    return 'standard'
  }

  /**
   * Test whether a Session header is visible to search and preview surfaces.
   * @param header - Session header.
   * @returns true when the header carries a cwd or a search-scope contributor admits it.
   */
  isSearchVisible(header: SessionHeader): boolean {
    if (this.ctx.sessions.isEphemeral(header)) return false
    if (header.cwd !== undefined) return true
    for (const contributor of this.searchScopeContributors) {
      if (contributor.isVisibleInSearch?.(header) === true) return true
    }
    return false
  }

  /**
   * Return the merged set of searchable event types from core defaults and registered contributors.
   * @returns read-only set of searchable event type discriminants.
   */
  searchEventTypeSet(): ReadonlySet<string> {
    return this.mergedSearchScope().eventTypeSet
  }

  /**
   * Acquire projection readers before exposing dependent operations.
   * @returns when all required registrations are ready.
   */
  async initialize(): Promise<void> {
    this.listMetadata = await this.ctx.sessionProjections.register<'sessionListMetadata', SessionListMetadata>({
      key: 'sessionListMetadata',
      stateSchema: sessionListMetadataSchema,
      init: () => ({ blank: true, lastPromptAt: null }),
      apply: applySessionListMetadata,
      wire: { viewSchema: sessionListMetadataSchema, view: state => state },
      stateVersion: 1,
    })
    await this.ctx.sessionProjections.register<'imageLimits', null>({
      key: 'imageLimits',
      stateSchema: z.null(),
      init: () => null,
      apply: state => state,
      wire: {
        viewSchema: imageLimitsSchema,
        view: () => this.ctx.attachments.imageLimits,
        summary: false,
      },
      stateVersion: 1,
    })
  }

  /**
   * Build one current attached-Session summary.
   * Blankness and recency come from the `sessionListMetadata` handle merged with
   * any registered `ListActivityContributor`; projection hints carry every summary
   * key computed through `snapshot`.
   * @param session - attached Session to summarize.
   * @returns current list metadata and available projections.
   */
  summaryFor(session: Session): SessionSummary {
    const metadata = this.listMetadata.stateOf(session)
    const projections = this.projectionsFor(session.header, session)
    const merged = this.mergeListActivity(session.header, metadata, projections, session)
    return {
      sessionId: session.id,
      updatedAt: updatedAt(session.header, merged),
      agentAvailable: this.ctx.agents.get(session.id)?.session === session,
      formatStatus: 'current',
      running: this.ctx.agents.get(session.id)?.status === 'running',
      blank: merged.blank,
      ...listFields(session.header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  /**
   * Read every visible attached and persisted Session without activating an Agent.
   * @param signal - optional cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  async list(signal?: AbortSignal): Promise<SessionSummary[]> {
    signal?.throwIfAborted()
    const records = await this.ctx.sessionQuery.listSessions(signal)
    signal?.throwIfAborted()
    const items: SessionSummary[] = []
    const cold: SessionRecord[] = []
    let yieldDeadline = performance.now() + this.workSliceMs
    for (const record of records) {
      signal?.throwIfAborted()
      if (this.ctx.sessions.isEphemeral(record.header)) continue
      const live = this.ctx.sessions.get(record.header.id)
      if (live !== undefined) {
        items.push(this.summaryFor(live))
      } else if (record.header.cwd !== undefined) {
        cold.push(record)
      }
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    for (const record of cold) {
      signal?.throwIfAborted()
      items.push(this.summarizeCold(record))
      if (performance.now() >= yieldDeadline) {
        await scheduler.yield()
        signal?.throwIfAborted()
        yieldDeadline = performance.now() + this.workSliceMs
      }
    }
    signal?.throwIfAborted()
    items.sort((left, right) => right.updatedAt - left.updatedAt)
    return items
  }

  private summarizeCold({ header, formatStatus }: SessionRecord): SessionSummary {
    const projections = this.projectionsFor(header, undefined)
    const metadata = projections?.values.sessionListMetadata
    const merged = this.mergeListActivity(header, metadata, projections, undefined)
    return {
      sessionId: header.id,
      updatedAt: updatedAt(header, merged),
      agentAvailable: false,
      ...(formatStatus === undefined ? {} : { formatStatus }),
      running: false,
      // A large, metadata-less, or inaccessible cache miss remains unknown and visible.
      blank: merged.blank,
      ...listFields(header),
      ...(projections === undefined ? {} : { projections }),
    }
  }

  private mergeListActivity(
    header: SessionHeader,
    base: SessionListMetadata | undefined,
    projections: SessionProjectionHints | undefined,
    session: Session | undefined,
  ): SessionListMetadata {
    let blank = session !== undefined ? (base?.blank ?? true) : (base?.blank ?? false)
    let lastPromptAt: number | null = base?.lastPromptAt ?? null
    const baseValues = projections?.values as Readonly<Record<string, unknown>> | undefined
    for (const contributor of this.listActivityContributors) {
      if (contributor.readActivity !== undefined) {
        let values = baseValues
        if (
          session !== undefined
          && contributor.projectionKey !== undefined
          && (values === undefined || !(contributor.projectionKey in values))
        ) {
          values = this.readSingleProjectionValues(session, contributor.projectionKey)
        }
        const contributed = contributor.readActivity(values, header)
        if (contributed?.blank === false) blank = false
        if (typeof contributed?.lastPromptAt === 'number') {
          lastPromptAt = lastPromptAt === null
            ? contributed.lastPromptAt
            : Math.max(lastPromptAt, contributed.lastPromptAt)
        }
      }
    }
    return { blank, lastPromptAt }
  }

  private readSingleProjectionValues(
    session: Session,
    projectionKey: string,
  ): Readonly<Record<string, unknown>> | undefined {
    try {
      const projections = this.ctx.get('sessionProjections')
      if (projections === undefined) return undefined
      return projections.snapshot(session, [projectionKey as keyof SessionProjectionMap]).values
    } catch {
      return undefined
    }
  }

  /**
   * Search visible message content without activating any matching Session.
   * Validates the outer stateless dual-fingerprint cursor before invoking the
   * query provider and pushes down the full authorized `allowedIds` set without truncation.
   * @param request - search query, queryMode, scope, workspace, sourceKind, limit, and cursor.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  async search(request: string | SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    const req: SessionSearchRequest = typeof request === 'string' ? { query: request } : request
    const normalizedQuery = normalizeSearchQuery(req.query)
    const queryMode = normalizeQueryMode(req.queryMode)
    const scope = normalizeSearchScope(req.scope)
    const effectiveLimit = normalizeSearchLimit(
      req.limit,
      SESSION_SEARCH_RESULT_LIMIT,
      SESSION_SEARCH_MAX_LIMIT,
    )
    const workspaceId = req.workspaceId
    const sourceKind = req.sourceKind
    signal.throwIfAborted()

    const provider = this.ctx.get('sessionQuery')
    if (provider === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'session search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
        {},
      )
    }

    const queryFingerprint = hashString(JSON.stringify({
      query: normalizedQuery,
      queryMode,
      scope,
      workspaceId: workspaceId ?? null,
      sourceKind: sourceKind ?? 'all',
    }))

    let decodedCursor: OuterSearchCursorEnvelope | undefined
    if (req.cursor !== undefined) {
      decodedCursor = decodeSearchCursor(req.cursor)
      if (decodedCursor === undefined || decodedCursor.q !== queryFingerprint) {
        throw new RemoteError(
          'gateway/bad-request',
          'session search cursor does not match the normalized request',
          {},
        )
      }
    }

    try {
      const visible = await provider.listSessions(signal)
      signal.throwIfAborted()

      const workspaceRegistry: Partial<WorkspaceRegistry> | undefined = this.ctx.get('workspaceRegistry')
      const remoteAccess = this.ctx.get('remoteAccess')
      const archivedSet = new Set(workspaceRegistry?.archivedSessionIds ?? [])
      const workspaceSessionSet = workspaceId === undefined
        ? undefined
        : new Set(workspaceRegistry?.get?.(workspaceId)?.sessionIds ?? [])

      const allowedIds: SessionId[] = []
      const sourceKinds = new Map<SessionId, string>()
      for (const record of visible) {
        const id = record.header.id
        if (!this.isSearchVisible(record.header)) continue
        if (workspaceRegistry?.getSessionDeleteState?.(id) !== undefined) continue
        if (remoteAccess !== undefined && !remoteAccess.allows({ kind: 'session', id })) continue
        const archiveState = workspaceRegistry?.getSessionArchiveState?.(id)
        const isArchived = archiveState === 'archived' || archivedSet.has(id)
        if (scope === 'active' && isArchived) continue
        if (scope === 'archived' && !isArchived) continue
        if (workspaceSessionSet !== undefined && !workspaceSessionSet.has(id)) continue
        const kind = this.classifySourceKind(record.header)
        if (sourceKind !== undefined && sourceKind !== 'all' && kind !== sourceKind) continue
        allowedIds.push(id)
        sourceKinds.set(id, kind)
      }
      allowedIds.sort()
      const allowedSet = new Set(allowedIds)
      const allowedIdsFingerprint = hashString(allowedIds.join('\n'))

      if (decodedCursor !== undefined && decodedCursor.a !== allowedIdsFingerprint) {
        throw new RemoteError(
          'session/search-cursor-stale',
          'session search scope changed since cursor was issued',
          {},
        )
      }

      if (allowedIds.length === 0) return { items: [], hasMore: false }

      const { eventTypes, eventTypeSet, surfaces, surfaceSet } = this.mergedSearchScope()
      const trustsExactPageNextCursor = 'exactPageHasMore' in provider && provider.exactPageHasMore === true
      const hasCallerCursor = decodedCursor !== undefined
      const authorized: SessionSearchItem[] = []
      const acceptedIds = new Set<SessionId>()
      const seenCursors = new Set<SessionSearchCursor>()
      let cursor: SessionSearchCursor | undefined = decodedCursor?.c as SessionSearchCursor | undefined
      let cursorAtBoundary: SessionSearchCursor | undefined
      let exactHasMore = false
      let providerCalls = 0
      let pageLimit = effectiveLimit

      while (authorized.length <= effectiveLimit) {
        signal.throwIfAborted()
        if (providerCalls >= SEARCH_PROVIDER_CALL_LIMIT) {
          throw new Error(`session search provider exceeded the ${SEARCH_PROVIDER_CALL_LIMIT}-call work budget`)
        }
        providerCalls++
        const requestedCursor = cursor
        const requestedLimit = pageLimit
        let page
        try {
          page = await provider.searchSessions({
            query: normalizedQuery,
            queryMode,
            sessionFilters: [{ kind: 'id', values: allowedIds }],
            eventFilters: [
              { kind: 'type', values: eventTypes },
              { kind: 'surface', values: surfaces },
            ],
            limit: requestedLimit,
            ...(requestedCursor === undefined ? {} : { cursor: requestedCursor }),
          }, { signal })
          signal.throwIfAborted()
        } catch (error: unknown) {
          signal.throwIfAborted()
          if (requestedCursor === undefined
            && error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_INVALID_LIMIT'
            && requestedLimit > 1) {
            pageLimit = Math.max(1, Math.floor(requestedLimit / 2))
            continue
          }
          if (requestedCursor !== undefined
            && error instanceof SessionQueryError
            && error.code === 'SESSION_QUERY_STALE_CURSOR') {
            if (hasCallerCursor) {
              throw new RemoteError(
                'session/search-cursor-stale',
                'session search index generation changed since cursor was issued',
                {},
              )
            }
            authorized.length = 0
            acceptedIds.clear()
            seenCursors.clear()
            cursor = undefined
            cursorAtBoundary = undefined
            exactHasMore = false
            continue
          }
          throw error
        }

        if (page.items.length > requestedLimit) {
          throw new Error(`session search provider returned ${String(page.items.length)} items; maximum is ${String(requestedLimit)}`)
        }
        if (page.nextCursor !== undefined) {
          if (seenCursors.has(page.nextCursor)) {
            throw new Error('session search provider repeated a continuation cursor')
          }
          seenCursors.add(page.nextCursor)
        }

        const beforeCount = authorized.length
        for (const hit of page.items) {
          if (authorized.length > effectiveLimit) continue
          if (!allowedSet.has(hit.header.id)
            || hit.bestMatch.sessionId !== hit.header.id
            || !surfaceSet.has(hit.bestMatch.surface)
            || !eventTypeSet.has(hit.bestMatch.type)
            || acceptedIds.has(hit.header.id)) continue
          acceptedIds.add(hit.header.id)
          const snippet = truncateUnicodeCodePoints(
            hit.bestMatch.snippet,
            SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
          )
          const matchRanges = hit.bestMatch.matchRanges?.filter(
            range => range.start >= 0 && range.start < range.end && range.end <= snippet.length,
          )
          authorized.push({
            sessionId: hit.header.id,
            snippet,
            bestMatch: {
              seq: hit.bestMatch.seq,
              eventType: hit.bestMatch.type,
              time: hit.bestMatch.time,
              snippet,
              ...(matchRanges === undefined ? {} : { matchRanges: [...matchRanges] }),
            },
            ...(hit.matchCount === undefined ? {} : { matchCount: hit.matchCount }),
            ...(matchRanges === undefined ? {} : { matchRanges: [...matchRanges] }),
            sourceKind: sourceKinds.get(hit.header.id) ?? 'standard',
          })
        }

        if (page.indexing !== undefined) {
          return {
            items: authorized.slice(0, effectiveLimit),
            hasMore: false,
            indexing: page.indexing,
          }
        }

        const acceptedInPage = authorized.length - beforeCount
        if (
          trustsExactPageNextCursor
          && authorized.length === effectiveLimit
          && page.nextCursor !== undefined
          && acceptedInPage === page.items.length
        ) {
          cursorAtBoundary = page.nextCursor
          exactHasMore = true
          break
        }

        if (authorized.length === effectiveLimit && page.nextCursor !== undefined) {
          if (beforeCount < effectiveLimit || authorized.length === beforeCount) {
            cursorAtBoundary = page.nextCursor
          }
        }
        if (authorized.length > effectiveLimit || page.nextCursor === undefined) break
        cursor = page.nextCursor
      }

      const hasMore = exactHasMore || authorized.length > effectiveLimit
      const nextCursor = hasMore && cursorAtBoundary !== undefined
        ? encodeSearchCursor({
          v: 1,
          q: queryFingerprint,
          a: allowedIdsFingerprint,
          c: cursorAtBoundary,
        })
        : undefined
      return {
        items: authorized.slice(0, effectiveLimit),
        hasMore,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof RemoteError) throw error
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'session search was aborted', {})
      }
      throw new RemoteError('gateway/internal', `session search failed: ${String(error)}`, {})
    }
  }

  /**
   * Search matching body events within one Session without activating an Agent.
   * @param request - target session, query, queryMode, limit, and cursor.
   * @param signal - cancellation for search reads.
   * @returns bounded matching event page.
   */
  async searchEvents(
    request: SessionSearchEventsRequest,
    signal: AbortSignal,
  ): Promise<SessionSearchEventsValue> {
    const normalizedQuery = normalizeSearchQuery(request.query)
    const queryMode = normalizeQueryMode(request.queryMode)
    const limit = normalizeSearchLimit(
      request.limit,
      SESSION_SEARCH_EVENTS_DEFAULT_LIMIT,
      SESSION_SEARCH_EVENTS_MAX_LIMIT,
    )
    signal.throwIfAborted()

    const workspaceRegistry: Partial<WorkspaceRegistry> | undefined = this.ctx.get('workspaceRegistry')
    const deleteState = workspaceRegistry?.getSessionDeleteState?.(request.sessionId)
    if (deleteState !== undefined) {
      throw new RemoteError(
        'workspace/session-deleting',
        `session "${request.sessionId}" is currently under delete state "${deleteState}"`,
        { sessionId: request.sessionId, state: deleteState },
      )
    }

    const provider = this.ctx.get('sessionQuery')
    if (provider === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'session event search is unavailable: this deployment does not mount @deepseek-ai/dsh-session-query',
        {},
      )
    }

    const { eventTypes, surfaces } = this.mergedSearchScope()
    try {
      const page = await provider.searchEvents({
        sessionId: request.sessionId,
        query: normalizedQuery,
        queryMode,
        filters: [
          { kind: 'type', values: eventTypes },
          { kind: 'surface', values: surfaces },
        ],
        limit,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor as SessionSearchCursor }),
      }, { signal })
      signal.throwIfAborted()
      return {
        items: page.items.map((hit) => {
          const snippet = truncateUnicodeCodePoints(hit.snippet, SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS)
          const matchRanges = (hit.matchRanges ?? []).filter(
            range => range.start >= 0 && range.start < range.end && range.end <= snippet.length,
          )
          return {
            seq: hit.seq,
            eventType: hit.type,
            time: hit.time,
            snippet,
            matchRanges: [...matchRanges],
          }
        }),
        hasMore: page.nextCursor !== undefined,
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof RemoteError) throw error
      if (error instanceof SessionQueryError) {
        if (error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
          throw new RemoteError('session/not-found', error.message, { sessionId: request.sessionId })
        }
        if (error.code === 'SESSION_QUERY_STALE_CURSOR') {
          throw new RemoteError('session/search-cursor-stale', error.message, {})
        }
        if (
          error.code === 'SESSION_QUERY_INVALID_CURSOR'
          || error.code === 'SESSION_QUERY_INVALID_LIMIT'
          || error.code === 'SESSION_QUERY_INVALID_QUERY'
        ) {
          throw new RemoteError('gateway/bad-request', error.message, {})
        }
        if (error.code === 'SESSION_QUERY_ABORTED') {
          throw new RemoteError('gateway/cancelled', 'session event search was aborted', {})
        }
      }
      throw new RemoteError('gateway/internal', `session event search failed: ${String(error)}`, {})
    }
  }

  private mergedSearchScope(): {
    readonly eventTypes: SessionEventType[]
    readonly eventTypeSet: ReadonlySet<string>
    readonly surfaces: SessionEventSurface[]
    readonly surfaceSet: ReadonlySet<SessionEventSurface>
  } {
    const typeSet = new Set<string>(BASE_MESSAGE_TYPES)
    const surfaceSet = new Set<SessionEventSurface>(BASE_SURFACES)
    for (const contributor of this.searchScopeContributors) {
      if (contributor.eventTypes !== undefined) {
        for (const eventType of contributor.eventTypes) typeSet.add(eventType)
      }
      if (contributor.surfaces !== undefined) {
        for (const surface of contributor.surfaces) surfaceSet.add(surface)
      }
    }
    return {
      eventTypes: [...typeSet] as SessionEventType[],
      eventTypeSet: typeSet,
      surfaces: [...surfaceSet],
      surfaceSet,
    }
  }

  private projectionsFor(
    header: SessionHeader,
    session: Session | undefined,
  ): SessionProjectionHints | undefined {
    try {
      // The registry derives the summary key set from its registrations and
      // hands back one stable set until the key table changes; both faces below
      // serve only those keys, so a list row cannot carry a unit that declares
      // itself summary-excluded.
      const keys = this.ctx.sessionProjections.summaryKeys()
      if (session !== undefined) {
        // The live registry computes the block for this Session: its watermark
        // shares the sequence space of the Session's baselines and frames.
        return hintsOf('sequenced', this.ctx.sessionProjections.snapshot(session, keys))
      }
      // A cold row reads the persisted cache by header alone; the cache serves
      // seeded and unseeded lifecycles alike because a listing never seeds a
      // fold. The watermark is the stored record's own.
      const cache = this.ctx.get('sessionProjectionCache')
      return hintsOf('cached', cache?.cachedSnapshot(header, keys) ?? cache?.cachedPredecessorTitle(header))
    } catch (error) {
      this.ctx.logger.warn(
        `api-session.list: projection column for "${header.id}" failed; serving the row without it: ${String(error)}`,
      )
      return undefined
    }
  }
}

/**
 * Wrap one summary projection block as Session-list hints of the named sequence space.
 * The block is the summary key set's values, not every value the source holds.
 * @param kind - which sequence space the block's watermark belongs to.
 * @param block - the block, or `undefined` when no source served one.
 * @returns the hints, or `undefined` when the block is absent or carries no value.
 */
function hintsOf(
  kind: SessionProjectionHints['kind'],
  block: ProjectionSnapshot | undefined,
): SessionProjectionHints | undefined {
  if (block === undefined || Object.keys(block.values).length === 0) return undefined
  // Listing hints contain every summary wire value the source holds; cached
  // hints remain partial because missing cache rows are never folded here.
  return { kind, asOfSeq: block.asOfSeq, values: block.values }
}

function hashString(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function encodeSearchCursor(envelope: OuterSearchCursorEnvelope): string {
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')
}

function decodeSearchCursor(cursor: string): OuterSearchCursorEnvelope | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const candidate = parsed as Record<string, unknown>
    if (
      candidate.v !== 1
      || typeof candidate.q !== 'string'
      || typeof candidate.a !== 'string'
      || typeof candidate.c !== 'string'
      || candidate.c.length === 0
    ) {
      return undefined
    }
    return { v: 1, q: candidate.q, a: candidate.a, c: candidate.c }
  } catch {
    return undefined
  }
}

function normalizeSearchQuery(query: string): string {
  const normalized = query.trim()
  if (normalized.length === 0) {
    throw new RemoteError('gateway/bad-request', 'session search query must not be empty', {})
  }
  if (normalized.length > SESSION_SEARCH_QUERY_MAX_CHARS) {
    throw new RemoteError(
      'gateway/bad-request',
      `session search query must contain at most ${SESSION_SEARCH_QUERY_MAX_CHARS} UTF-16 code units`,
      {},
    )
  }
  if (normalized.includes('\0')) {
    throw new RemoteError('gateway/bad-request', 'session search query must not contain NUL', {})
  }
  return normalized
}

function normalizeQueryMode(mode: string | undefined): SessionSearchQueryMode {
  if (mode === undefined) return 'phrase'
  if (mode === 'phrase' || mode === 'terms') return mode
  throw new RemoteError('gateway/bad-request', `invalid session search queryMode: ${mode}`, {})
}

function normalizeSearchScope(scope: string | undefined): SessionSearchScope {
  if (scope === undefined) return 'active'
  if (scope === 'active' || scope === 'archived' || scope === 'all') return scope
  throw new RemoteError('gateway/bad-request', `invalid session search scope: ${scope}`, {})
}

function normalizeSearchLimit(limit: number | undefined, fallback: number, maximum: number): number {
  if (limit === undefined) return fallback
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new RemoteError(
      'gateway/bad-request',
      `session search limit must be an integer between 1 and ${String(maximum)}`,
      {},
    )
  }
  return limit
}

function updatedAt(header: SessionHeader, metadata: SessionListMetadata | undefined): number {
  return Math.max(header.createdAt, metadata?.lastPromptAt ?? 0)
}

function listFields(header: SessionHeader): {
  readonly parentSessionId?: SessionId
  readonly origin?: 'subagent'
  readonly cwd?: string
} {
  return {
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
  }
}
