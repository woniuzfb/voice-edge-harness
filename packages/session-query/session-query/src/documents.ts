/** Shared event metadata and semantic-document projection. */

import { currentSessionMessageProjections } from '@deepseek-ai/dsh-session-format-catalog/message-projections'
import { foldSurface } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type {
  SessionEventExtractorDescriptor,
  SessionEventRecord,
  SessionEventSearchDocument,
  SessionEventSurface,
} from './types.ts'
import { SessionQueryError } from './config.ts'
import { extractSessionEventText } from './extraction.ts'

/** Optional filtering and custom extraction overrides for {@link buildSessionEventSearchDocuments}. */
export interface BuildSessionEventSearchDocumentsOptions {
  /**
   * Optional allowlist of built-in event types to extract via {@link extractSessionEventText}.
   * When omitted, every event type recognized by `extractSessionEventText` is extracted.
   */
  readonly allowedEventTypes?: ReadonlySet<string>
  /**
   * Optional custom event extractors keyed by event type. Matching entries take
   * precedence over built-in extraction and bypass `allowedEventTypes`.
   */
  readonly customExtractors?: ReadonlyMap<string, SessionEventExtractorDescriptor>
  /**
   * Optional per-event predicate deciding whether an event is eligible for indexing.
   * When omitted, all events proceed to extractor and `allowedEventTypes` checks.
   */
  readonly shouldIndexEvent?: (event: SessionEvent) => boolean
  /**
   * Optional built-in event text extractor override used for events without a matching
   * `customExtractors` entry. Defaults to {@link extractSessionEventText}.
   */
  readonly extractEventText?: (event: SessionEvent) => string
}

/**
 * Project a raw log into lightweight surface-aware event records.
 * @param sessionId - session that owns the log.
 * @param events - complete contiguous raw event log.
 * @returns one record per event in ascending seq order.
 */
export function buildSessionEventRecords(
  sessionId: SessionId,
  events: readonly SessionEvent[],
): SessionEventRecord[] {
  const surfaceBySeq = classifySurface(events)
  return events.map(event => ({
    sessionId,
    seq: event.seq,
    type: event.type,
    time: event.time,
    surface: surfaceBySeq.get(event.seq) ?? 'log-only',
  }))
}

/**
 * Build first-party semantic documents for one complete raw event log.
 * @param sessionId - session that owns the log.
 * @param events - complete contiguous raw event log.
 * @param options - optional event-type allowlist, custom extractors, and event filter/extractor callbacks.
 * @returns searchable documents in ascending seq order; structural events are omitted.
 */
export function buildSessionEventSearchDocuments(
  sessionId: SessionId,
  events: readonly SessionEvent[],
  options?: BuildSessionEventSearchDocumentsOptions,
): SessionEventSearchDocument[] {
  const surfaceBySeq = classifySurface(events)
  const documents: SessionEventSearchDocument[] = []
  const allowedEventTypes = options?.allowedEventTypes
  const customExtractors = options?.customExtractors
  const shouldIndexEvent = options?.shouldIndexEvent
  const extractEventText = options?.extractEventText ?? extractSessionEventText
  for (const event of events) {
    if (shouldIndexEvent !== undefined && !shouldIndexEvent(event)) continue
    const custom = customExtractors?.get(event.type)
    let text: string
    if (custom !== undefined) {
      text = custom.extract(event).trim()
    } else if (allowedEventTypes === undefined || allowedEventTypes.has(event.type)) {
      text = extractEventText(event)
    } else {
      continue
    }
    if (text.length === 0) continue
    documents.push({
      sessionId,
      seq: event.seq,
      type: event.type,
      time: event.time,
      surface: surfaceBySeq.get(event.seq) ?? 'log-only',
      text,
    })
  }
  return documents
}

function classifySurface(events: readonly SessionEvent[]): Map<SessionSeq, SessionEventSurface> {
  let folded: ReturnType<typeof foldSurface>
  try {
    folded = foldSurface(events, currentSessionMessageProjections)
  } catch (error: unknown) {
    throw new SessionQueryError(
      /* v8 ignore next -- foldSurface throws Error instances */
      `invalid session surface: ${error instanceof Error ? error.message : 'unknown error'}`,
      'SESSION_QUERY_INVALID_SURFACE',
      { cause: error },
    )
  }
  const result = new Map<SessionSeq, SessionEventSurface>()
  for (const seq of folded.nodes) result.set(seq, 'current')
  for (const replacement of folded.replacements) {
    for (const seq of replacement.shadowedSeqs) result.set(seq, 'shadowed')
  }
  return result
}
