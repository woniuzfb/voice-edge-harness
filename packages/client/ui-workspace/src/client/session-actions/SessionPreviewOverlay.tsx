/**
 * Unified read-only Session preview overlay mounted in `shell.overlay`.
 * Aligns pagination windows with `packages/api/session-controller/src/client/sessions/session.ts`
 * without touching `mainReference`, activating an Agent, or mutating archival state.
 */
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import type {
  SessionHistoryRecord, SessionPreviewValue, SessionSearchMatchRange,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { Button, Modal, UserMessageBubble } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  SessionPreviewOverlayProps, SessionPreviewTarget,
} from '../contract/slots.ts'
import css from './SessionPreviewOverlay.module.css'

/** Native history pagination window matching `session.ts:54`. */
export const PREVIEW_HISTORY_PAGE_OPTIONS = {
  maxMessages: 500,
  turnWindow: { minMessages: 50, minTurns: 2 },
} as const

/** Native deep-jump pagination window matching `session.ts:59-62`. */
export const PREVIEW_JUMP_PAGE_OPTIONS = {
  ...PREVIEW_HISTORY_PAGE_OPTIONS,
  turnWindow: { ...PREVIEW_HISTORY_PAGE_OPTIONS.turnWindow, minMessages: 200 },
} as const

const LOAD_OLDER_THRESHOLD_PX = 40

interface PreviewEntry {
  readonly seq: number
  readonly eventType: string
  readonly time: number
  readonly text: string
}

interface PrependAnchor {
  readonly prevScrollHeight: number
  readonly prevScrollTop: number
}

const PREVIEWABLE_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'voice-edge/sync',
  'voice-edge/model-event',
])

/** Only render user-facing conversation events; drop internal and system-injected records. */
function isPreviewableConversationRecord(record: SessionHistoryRecord): boolean {
  const { type, data } = record.event
  if (!PREVIEWABLE_EVENT_TYPES.has(type)) return false
  if (type === 'user/message' && data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const source = (data as Readonly<Record<string, unknown>>).source
    if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
      const kind = (source as Readonly<Record<string, unknown>>).kind
      if (kind !== undefined && kind !== 'user') return false
    }
  }
  return true
}

/** Extract plain text from a string or structured content blocks (text blocks only). */
function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.length > 0) parts.push(block)
    } else if (block !== null && typeof block === 'object' && !Array.isArray(block)) {
      const item = block as Readonly<Record<string, unknown>>
      if (item.type !== undefined && item.type !== 'text') continue
      if (typeof item.text === 'string' && item.text.length > 0) parts.push(item.text)
    }
  }
  return parts.join('\n')
}

/** Extract displayable text from a Session history record without mutating the record. */
function extractRecordText(record: SessionHistoryRecord): string {
  const { type, data } = record.event
  if (typeof data === 'string') return data
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return ''
  const recordData = data as Readonly<Record<string, unknown>>
  if (type === 'assistant/message') {
    const message = recordData.message
    if (message !== null && typeof message === 'object' && !Array.isArray(message)) {
      const fromMessage = extractContentText((message as Readonly<Record<string, unknown>>).content)
      if (fromMessage.length > 0) return fromMessage
    }
    const fromContent = extractContentText(recordData.content)
    if (fromContent.length > 0) return fromContent
    if (typeof recordData.text === 'string' && recordData.text.length > 0) return recordData.text
    if (typeof recordData.message === 'string' && recordData.message.length > 0) return recordData.message
    return ''
  }
  if (type === 'user/message') {
    const fromContent = extractContentText(recordData.content)
    if (fromContent.length > 0) return fromContent
    if (typeof recordData.text === 'string' && recordData.text.length > 0) return recordData.text
    return ''
  }
  if (type === 'voice-edge/sync') {
    const messages = recordData.messages
    if (Array.isArray(messages)) {
      const parts: string[] = []
      for (const item of messages) {
        if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
          const text = (item as Readonly<Record<string, unknown>>).text
          if (typeof text === 'string' && text.trim().length > 0) {
            parts.push(text.trim())
          }
        }
      }
      if (parts.length > 0) return parts.join('\n')
    }
    const fromContent = extractContentText(recordData.content)
    if (fromContent.length > 0) return fromContent
    if (typeof recordData.text === 'string' && recordData.text.length > 0) return recordData.text
    return ''
  }
  if (type === 'voice-edge/model-event') {
    if (typeof recordData.text === 'string' && recordData.text.length > 0) return recordData.text
    if (typeof recordData.transcript === 'string' && recordData.transcript.length > 0) return recordData.transcript
    const fromContent = extractContentText(recordData.content)
    if (fromContent.length > 0) return fromContent
    return ''
  }
  return ''
}

/** Merge incoming history records by `seq`, returning ascending chronological order. */
function mergeRecords(
  existing: readonly SessionHistoryRecord[],
  incoming: readonly SessionHistoryRecord[],
): SessionHistoryRecord[] {
  const bySeq = new Map<number, SessionHistoryRecord>()
  for (const record of existing) bySeq.set(record.event.seq, record)
  for (const record of incoming) bySeq.set(record.event.seq, record)
  return [...bySeq.values()].sort((a, b) => a.event.seq - b.event.seq)
}

/** Merge per-seq match ranges from multiple preview pages. */
function mergeMatchRanges(
  existing: Readonly<Record<number, readonly SessionSearchMatchRange[]>>,
  incoming: Readonly<Record<number, readonly SessionSearchMatchRange[]>> | undefined,
): Record<number, readonly SessionSearchMatchRange[]> {
  if (incoming === undefined) return { ...existing }
  return { ...existing, ...incoming }
}

/** Render text with UTF-16 `<mark>` highlight slices. */
function renderHighlightedText(
  text: string,
  ranges: readonly SessionSearchMatchRange[] | undefined,
): ReactNode {
  if (ranges === undefined || ranges.length === 0) return text
  const normalized = ranges
    .map(range => ({
      start: Math.max(0, Math.min(text.length, range.start)),
      end: Math.max(0, Math.min(text.length, range.end)),
    }))
    .filter(range => range.end > range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end)
  if (normalized.length === 0) return text
  const parts: ReactNode[] = []
  let cursor = 0
  for (const range of normalized) {
    if (range.start < cursor) continue
    if (range.start > cursor) parts.push(text.slice(cursor, range.start))
    parts.push(
      <mark key={`${range.start}-${range.end}`} className={css.highlight}>
        {text.slice(range.start, range.end)}
      </mark>,
    )
    cursor = range.end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

/** Role label for one previewed event. */
function roleLabel(eventType: string, t: SessionPreviewOverlayProps['t']): string {
  if (eventType === 'user/message' || eventType === 'voice-edge/sync') return t('preview.role.user')
  if (eventType === 'assistant/message' || eventType === 'voice-edge/model-event') return t('preview.role.assistant')
  return t('preview.role.event')
}

/**
 * The `shell.overlay` entry: renders nothing while closed, otherwise mounts a
 * keyed read-only preview modal that releases all loaded records on close or target switch.
 * @param props - overlay hooks, preview/search/unarchive/open actions, and locale seat.
 * @returns the open preview modal, or null.
 */
export function SessionPreviewOverlay(props: SessionPreviewOverlayProps) {
  const target = props.usePreviewTarget(pending => pending)
  if (target === null) return null
  const key = `${target.sessionId}:${target.focusSeq ?? ''}:${target.highlightQuery ?? ''}`
  return <SessionPreviewDialog key={key} target={target} {...props} />
}

function SessionPreviewDialog({
  target,
  useSessions,
  useArchived,
  useSessionAccess,
  closePreview,
  previewSession,
  searchSessionEvents,
  unarchiveSession,
  isSessionArchived,
  openSession,
  t,
}: SessionPreviewOverlayProps & { target: SessionPreviewTarget }) {
  const summary = useSessions(state => state.byId[target.sessionId])
  const exists = summary !== undefined
  const isArchivedFromStore = useArchived(set => set.has(target.sessionId))
  const canUnarchive = useSessionAccess(target.sessionId, 'workspace/unarchiveSession')

  const [records, setRecords] = useState<readonly SessionHistoryRecord[]>([])
  const [matchRangesBySeq, setMatchRangesBySeq] = useState<Readonly<Record<number, readonly SessionSearchMatchRange[]>>>({})
  const [hasMore, setHasMore] = useState(false)
  const [sourceKind, setSourceKind] = useState<string>('standard')
  const [loading, setLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [matchSeqs, setMatchSeqs] = useState<readonly number[]>([])
  const [activeMatchIndex, setActiveMatchIndex] = useState(0)
  const [focusedSeq, setFocusedSeq] = useState<number | undefined>(target.focusSeq)
  const [pendingScrollSeq, setPendingScrollSeq] = useState<number | null>(null)
  const [actionPending, setActionPending] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const prevScrollTopRef = useRef(0)
  const currentFocusSeqRef = useRef<number | undefined>(target.focusSeq)
  const pendingScrollSeqRef = useRef<number | null>(null)
  const pendingPrependAnchorRef = useRef<PrependAnchor | null>(null)
  const programmaticScrollGuardRef = useRef(false)
  const guardTimerRef = useRef<number | undefined>(undefined)
  const guardCleanupRef = useRef<(() => void) | null>(null)
  const olderAbortRef = useRef<AbortController | null>(null)

  const isArchived = exists ? isArchivedFromStore : false
  const title = summary?.title?.trim() || summary?.displayTitle || t('session.untitled')
  const highlightQuery = target.highlightQuery?.trim() || undefined

  const entries = useMemo<PreviewEntry[]>(() => {
    const result: PreviewEntry[] = []
    for (const record of records) {
      if (!isPreviewableConversationRecord(record)) continue
      const seq = record.event.seq
      const text = extractRecordText(record)
      if (text.trim() === '' && !(seq === focusedSeq && matchRangesBySeq[seq] !== undefined)) continue
      result.push({
        seq,
        eventType: record.event.type,
        time: record.event.time,
        text,
      })
    }
    return result
  }, [records, matchRangesBySeq, focusedSeq])

  const effectiveMatchSeqs = useMemo<readonly number[]>(() => {
    const loadedSeqs = new Set(records.map(record => record.event.seq))
    const visibleSeqs = new Set(entries.map(entry => entry.seq))
    const isDisplayableSeq = (seq: number): boolean => !loadedSeqs.has(seq) || visibleSeqs.has(seq)
    if (matchSeqs.length > 0) return matchSeqs.filter(isDisplayableSeq)
    const rangeSeqs = Object.keys(matchRangesBySeq)
      .map(key => Number(key))
      .filter(seq => Number.isFinite(seq) && isDisplayableSeq(seq))
      .sort((a, b) => a - b)
    return rangeSeqs
  }, [matchSeqs, matchRangesBySeq, records, entries])

  useEffect(() => {
    if (effectiveMatchSeqs.length === 0) {
      setActiveMatchIndex(0)
      return
    }
    const anchorSeq = currentFocusSeqRef.current ?? target.focusSeq
    if (anchorSeq !== undefined) {
      const idx = effectiveMatchSeqs.indexOf(anchorSeq)
      if (idx !== -1) {
        setActiveMatchIndex(idx)
        return
      }
    }
    setActiveMatchIndex(prev => (prev >= effectiveMatchSeqs.length ? effectiveMatchSeqs.length - 1 : prev))
  }, [effectiveMatchSeqs, target.focusSeq])

  const clearProgrammaticScrollGuard = useCallback((): void => {
    programmaticScrollGuardRef.current = false
    if (guardTimerRef.current !== undefined) {
      window.clearTimeout(guardTimerRef.current)
      guardTimerRef.current = undefined
    }
    if (guardCleanupRef.current !== null) {
      guardCleanupRef.current()
      guardCleanupRef.current = null
    }
  }, [])

  const activateProgrammaticScrollGuard = useCallback((): void => {
    clearProgrammaticScrollGuard()
    programmaticScrollGuardRef.current = true
    guardTimerRef.current = window.setTimeout(() => {
      clearProgrammaticScrollGuard()
    }, 150)
    const viewport = viewportRef.current
    if (viewport !== null && 'onscrollend' in viewport) {
      const onScrollEnd = (): void => {
        clearProgrammaticScrollGuard()
      }
      viewport.addEventListener('scrollend', onScrollEnd, { once: true })
      guardCleanupRef.current = () => {
        viewport.removeEventListener('scrollend', onScrollEnd)
      }
    }
  }, [clearProgrammaticScrollGuard])

  const scrollToSeqProgrammatically = useCallback((seq: number): void => {
    currentFocusSeqRef.current = seq
    setFocusedSeq(seq)
    pendingScrollSeqRef.current = seq
    setPendingScrollSeq(seq)
  }, [])

  useEffect(() => () => {
    clearProgrammaticScrollGuard()
    olderAbortRef.current?.abort()
  }, [clearProgrammaticScrollGuard])

  // Initial load (with JUMP_PAGE_OPTIONS loop when focusSeq is supplied) and optional event-hit list.
  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setRecords([])
    setMatchRangesBySeq({})
    setHasMore(false)
    pendingPrependAnchorRef.current = null
    pendingScrollSeqRef.current = null
    prevScrollTopRef.current = 0
    setPendingScrollSeq(null)

    const loadInitial = async (): Promise<void> => {
      try {
        let accRecords: SessionHistoryRecord[] = []
        let accRanges: Record<number, readonly SessionSearchMatchRange[]> = {}
        let nextHasMore = false
        let beforeSeq: number | undefined
        let lastPage: SessionPreviewValue | undefined

        if (target.focusSeq === undefined) {
          const page = await previewSession(
            {
              sessionId: target.sessionId,
              ...PREVIEW_HISTORY_PAGE_OPTIONS,
              ...(highlightQuery === undefined ? {} : { query: highlightQuery }),
            },
            controller.signal,
          )
          if (cancelled || controller.signal.aborted) return
          accRecords = mergeRecords(accRecords, page.records)
          accRanges = mergeMatchRanges(accRanges, page.matchRanges)
          nextHasMore = page.hasMore
          lastPage = page
        } else {
          // Loop backwards with JUMP_PAGE_OPTIONS until focusSeq is covered or history is exhausted.
          const isCancelled = (): boolean => cancelled || controller.signal.aborted
          while (!isCancelled()) {
            const page = await previewSession(
              {
                sessionId: target.sessionId,
                ...(beforeSeq === undefined ? {} : { beforeSeq }),
                ...PREVIEW_JUMP_PAGE_OPTIONS,
                ...(highlightQuery === undefined ? {} : { query: highlightQuery }),
              },
              controller.signal,
            )
            if (isCancelled()) return
            lastPage = page
            accRecords = mergeRecords(accRecords, page.records)
            accRanges = mergeMatchRanges(accRanges, page.matchRanges)
            nextHasMore = page.hasMore
            const earliest = accRecords[0]?.event.seq
            if (!nextHasMore || earliest === undefined || earliest <= target.focusSeq || earliest === beforeSeq) {
              break
            }
            beforeSeq = earliest
          }
        }

        if (cancelled || controller.signal.aborted) return
        setRecords(accRecords)
        setMatchRangesBySeq(accRanges)
        setHasMore(nextHasMore)
        if (lastPage !== undefined) {
          setSourceKind(lastPage.sourceKind)
        }
        setLoading(false)
        if (target.focusSeq !== undefined) {
          scrollToSeqProgrammatically(target.focusSeq)
        }
      } catch (error: unknown) {
        if (cancelled || controller.signal.aborted) return
        setLoading(false)
        setLoadError(error instanceof Error ? error.message : String(error))
      }
    }

    const loadHits = async (): Promise<void> => {
      if (highlightQuery === undefined || searchSessionEvents === undefined) return
      try {
        const result = await searchSessionEvents(
          { sessionId: target.sessionId, query: highlightQuery, queryMode: 'terms', limit: 50 },
          controller.signal,
        )
        if (cancelled || controller.signal.aborted) return
        const seqs = [...new Set(
          result.items
            .filter(item => PREVIEWABLE_EVENT_TYPES.has(item.eventType))
            .map(item => item.seq),
        )].sort((a, b) => a - b)
        setMatchSeqs(seqs)
        if (target.focusSeq !== undefined) {
          const idx = seqs.indexOf(target.focusSeq)
          if (idx !== -1) setActiveMatchIndex(idx)
        }
      } catch (error: unknown) {
        if (!cancelled && !controller.signal.aborted) {
          console.warn('session preview event search failed:', error)
        }
      }
    }

    void loadInitial()
    void loadHits()

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [target.sessionId, target.focusSeq, highlightQuery, previewSession, searchSessionEvents, scrollToSeqProgrammatically])

  const loadOlder = useCallback(async (): Promise<void> => {
    if (loading || loadingOlder || !hasMore) return
    const earliest = records[0]?.event.seq
    if (earliest === undefined) return
    olderAbortRef.current?.abort()
    const controller = new AbortController()
    olderAbortRef.current = controller
    setLoadingOlder(true)
    try {
      const page = await previewSession(
        {
          sessionId: target.sessionId,
          beforeSeq: earliest,
          ...PREVIEW_HISTORY_PAGE_OPTIONS,
          ...(highlightQuery === undefined ? {} : { query: highlightQuery }),
        },
        controller.signal,
      )
      if (controller.signal.aborted) return
      const viewport = viewportRef.current
      if (viewport !== null) {
        pendingPrependAnchorRef.current = {
          prevScrollHeight: viewport.scrollHeight,
          prevScrollTop: viewport.scrollTop,
        }
      }
      setRecords(prev => mergeRecords(prev, page.records))
      setMatchRangesBySeq(prev => mergeMatchRanges(prev, page.matchRanges))
      setHasMore(page.hasMore)
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        setLoadError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (olderAbortRef.current === controller) {
        olderAbortRef.current = null
        setLoadingOlder(false)
      }
    }
  }, [loading, loadingOlder, hasMore, records, previewSession, target.sessionId, highlightQuery])

  const jumpToMatch = useCallback(async (nextIndex: number): Promise<void> => {
    if (effectiveMatchSeqs.length === 0) return
    const wrapped = ((nextIndex % effectiveMatchSeqs.length) + effectiveMatchSeqs.length) % effectiveMatchSeqs.length
    const targetSeq = effectiveMatchSeqs[wrapped]
    if (targetSeq === undefined) return

    let currentRecords = records
    let currentHasMore = hasMore
    const earliest = currentRecords[0]?.event.seq

    if (earliest !== undefined && targetSeq < earliest && currentHasMore) {
      olderAbortRef.current?.abort()
      const controller = new AbortController()
      olderAbortRef.current = controller
      setLoadingOlder(true)
      setLoadError(null)
      try {
        let beforeSeq = earliest
        const isAborted = (): boolean => controller.signal.aborted
        while (!isAborted() && currentHasMore && targetSeq < beforeSeq) {
          const page = await previewSession(
            {
              sessionId: target.sessionId,
              beforeSeq,
              ...PREVIEW_JUMP_PAGE_OPTIONS,
              ...(highlightQuery === undefined ? {} : { query: highlightQuery }),
            },
            controller.signal,
          )
          if (isAborted()) return
          currentRecords = mergeRecords(currentRecords, page.records)
          currentHasMore = page.hasMore
          setRecords(currentRecords)
          setMatchRangesBySeq(prev => mergeMatchRanges(prev, page.matchRanges))
          setHasMore(currentHasMore)
          const nextEarliest = currentRecords[0]?.event.seq
          if (nextEarliest === undefined || nextEarliest === beforeSeq) break
          beforeSeq = nextEarliest
        }
        if (isAborted()) return
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          setLoadError(error instanceof Error ? error.message : String(error))
        }
        return
      } finally {
        if (olderAbortRef.current === controller) {
          olderAbortRef.current = null
          setLoadingOlder(false)
        }
      }
    }

    setActiveMatchIndex(wrapped)
    scrollToSeqProgrammatically(targetSeq)
  }, [effectiveMatchSeqs, records, hasMore, previewSession, target.sessionId, highlightQuery, scrollToSeqProgrammatically])

  const handleScroll = useCallback((): void => {
    const viewport = viewportRef.current
    if (viewport === null) return
    const currentScrollTop = viewport.scrollTop
    const prevScrollTop = prevScrollTopRef.current
    prevScrollTopRef.current = currentScrollTop
    if (programmaticScrollGuardRef.current || pendingScrollSeqRef.current !== null) {
      return
    }
    if (
      currentScrollTop < prevScrollTop
      && currentScrollTop <= LOAD_OLDER_THRESHOLD_PX
      && hasMore
      && !loadingOlder
      && !loading
    ) {
      void loadOlder()
    }
    const viewportRect = viewport.getBoundingClientRect()
    const rows = viewport.querySelectorAll<HTMLElement>('[data-preview-seq]')
    for (const row of rows) {
      const rect = row.getBoundingClientRect()
      if (rect.bottom > viewportRect.top) {
        const seq = Number(row.dataset.previewSeq)
        if (Number.isFinite(seq)) {
          currentFocusSeqRef.current = seq
          setFocusedSeq(seq)
        }
        break
      }
    }
  }, [hasMore, loadingOlder, loading, loadOlder])

  const handoffOpen = useCallback((): void => {
    const focusSeq = currentFocusSeqRef.current ?? target.focusSeq
    closePreview()
    openSession(
      target.sessionId,
      focusSeq !== undefined
        ? { focusSeq, ...(highlightQuery === undefined ? {} : { highlightQuery }) }
        : undefined,
    )
  }, [target.sessionId, target.focusSeq, highlightQuery, closePreview, openSession])

  const handlePrimaryAction = useCallback(async (): Promise<void> => {
    if (actionPending || !exists) return
    if (!isArchived) {
      handoffOpen()
      return
    }
    if (!canUnarchive) return
    setActionPending(true)
    setActionError(null)
    try {
      await unarchiveSession(target.sessionId)
      if (isSessionArchived(target.sessionId)) {
        // Concurrent archiveRequestSeq race or remote re-archive: keep overlay and scroll position intact.
        setActionError(t('preview.unarchiveRetry'))
        setActionPending(false)
        return
      }
      setActionPending(false)
      handoffOpen()
    } catch (error: unknown) {
      setActionPending(false)
      setActionError(error instanceof Error ? error.message : String(error))
    }
  }, [actionPending, exists, isArchived, canUnarchive, unarchiveSession, target.sessionId, isSessionArchived, handoffOpen, t])

  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current
    if (anchor === null) return
    pendingPrependAnchorRef.current = null
    const viewport = viewportRef.current
    if (viewport === null) return

    const delta = viewport.scrollHeight - anchor.prevScrollHeight
    if (delta > 0) {
      activateProgrammaticScrollGuard()
      viewport.scrollTop = anchor.prevScrollTop + delta
    }
    prevScrollTopRef.current = viewport.scrollTop
  }, [records, activateProgrammaticScrollGuard])

  useEffect(() => {
    if (pendingScrollSeq === null || loading) return
    const viewport = viewportRef.current
    if (viewport === null) return

    const row = viewport.querySelector<HTMLElement>(`[data-preview-seq="${String(pendingScrollSeq)}"]`)
    if (row !== null) {
      activateProgrammaticScrollGuard()
      const targetEl = row.querySelector<HTMLElement>('mark') ?? row
      if (typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({ block: 'center' })
      }
      prevScrollTopRef.current = viewport.scrollTop
    }

    pendingScrollSeqRef.current = null
    setPendingScrollSeq(null)
  }, [pendingScrollSeq, loading, entries, activateProgrammaticScrollGuard])

  const primaryDisabled = !exists || actionPending || (isArchived && !canUnarchive)
  const primaryLabel = actionPending
    ? t(isArchived ? 'preview.action.unarchiving' : 'preview.action.opening')
    : t(isArchived ? 'preview.action.unarchiveAndOpen' : 'preview.action.open')

  return (
    <Modal
      open
      onClose={closePreview}
      closeLabel={t('close')}
      title={title}
      {...(css.modal === undefined ? {} : { className: css.modal })}
      {...(css.modalContent === undefined ? {} : { contentClassName: css.modalContent })}
      footer={(
        <div className={css.footerBar}>
          <div className={css.footerBadges}>
            <span className={css.badge}>{t('preview.badge.readOnly')}</span>
            {sourceKind === 'voice-edge' && (
              <span className={clsx(css.badge, css.badgeMirror)}>{t('search.badge.mirror')}</span>
            )}
            {isArchived && exists && (
              <span className={clsx(css.badge, css.badgeArchived)}>{t('preview.badge.archived')}</span>
            )}
            {!exists && (
              <span className={clsx(css.badge, css.badgeDeleted)} role="status">{t('preview.badge.deleted')}</span>
            )}
          </div>
          <div className={css.footerActions}>
            <Button variant="outline" disabled={actionPending} onClick={closePreview}>
              {t('close')}
            </Button>
            {(!isArchived || canUnarchive || !exists) && (
              <Button
                variant="primary"
                disabled={primaryDisabled}
                onClick={() => { void handlePrimaryAction() }}
              >
                {primaryLabel}
              </Button>
            )}
          </div>
        </div>
      )}
    >

      {effectiveMatchSeqs.length > 0 && (
        <div className={css.matchBar}>
          <span>
            {t('preview.matches.status', {
              current: Math.min(activeMatchIndex + 1, effectiveMatchSeqs.length),
              total: effectiveMatchSeqs.length,
            })}
          </span>
          <span className={css.matchControls}>
            <Button
              variant="outline"
              size="sm"
              disabled={effectiveMatchSeqs.length <= 1}
              onClick={() => { void jumpToMatch(activeMatchIndex - 1) }}
            >
              {t('preview.matches.prev')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={effectiveMatchSeqs.length <= 1}
              onClick={() => { void jumpToMatch(activeMatchIndex + 1) }}
            >
              {t('preview.matches.next')}
            </Button>
          </span>
        </div>
      )}

      <div
        ref={viewportRef}
        className={css.viewport}
        data-testid="session-preview-viewport"
        onScroll={handleScroll}
      >
        {hasMore && !loading && (
          <div className={css.loadOlderRow}>
            <Button
              variant="outline"
              size="sm"
              disabled={loadingOlder}
              onClick={() => { void loadOlder() }}
            >
              {loadingOlder ? t('preview.loadingOlder') : t('preview.loadOlder')}
            </Button>
          </div>
        )}

        {loading && (
          <div className={css.status} role="status">{t('preview.loading')}</div>
        )}

        {!loading && loadError === null && entries.length === 0 && (
          <div className={css.status}>{t('preview.empty')}</div>
        )}

        {!loading && entries.map((entry) => {
          const isUser = entry.eventType === 'user/message' || entry.eventType === 'voice-edge/sync'
          return (
            <article
              key={entry.seq}
              data-preview-seq={entry.seq}
              data-preview-role={isUser ? 'user' : 'assistant'}
              aria-label={`${roleLabel(entry.eventType, t)} #${String(entry.seq)}`}
              className={isUser ? css.userRow : css.assistantRow}
              onClick={() => {
                currentFocusSeqRef.current = entry.seq
                setFocusedSeq(entry.seq)
              }}
            >
              {isUser
                ? (
                  <UserMessageBubble className={css.userBubble}>
                    <p className={css.messageParagraph}>
                      {renderHighlightedText(entry.text, matchRangesBySeq[entry.seq])}
                    </p>
                  </UserMessageBubble>
                )
                : (
                  <p className={css.assistantBody}>
                    {renderHighlightedText(entry.text, matchRangesBySeq[entry.seq])}
                  </p>
                )}
            </article>
          )
        })}
      </div>

      {loadError !== null && (
        <div className={css.error} role="alert">{t('preview.error', { message: loadError })}</div>
      )}
      {actionError !== null && (
        <div className={css.error} role="alert">{actionError}</div>
      )}
    </Modal>
  )
}
