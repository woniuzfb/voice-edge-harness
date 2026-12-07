// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  NodeKey, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionSearchEventItem } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import {
  Button, FenceCodeBlock, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
  IconCloseOutlineRegular, MarkdownDelegateProvider, Modal,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { hasAssistantReplyContent } from '../contract/assistant-content.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import { isAtOrOutside } from '../contract/group-tree.ts'
import type { ChatFlowHookContext, ChatViewSlotProps, OpenFileOptions } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { turnProcessAlwaysOpen } from '../contract/turn-process.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { turnProcessOpen } from '../stores.ts'
import { TurnNavigator } from './TurnNavigator.tsx'
import { mergeTurnRailItems } from './turn-rail-items.ts'
import { useTextInteraction } from './text-interaction.ts'
import type { SeqJumpTarget } from './use-chat-navigation.ts'
import { useChatScroll } from './use-chat-scroll.ts'
import { fileMediaUrl, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import css from './ChatView.module.css'

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
}

/**
 * Durable input identities suppress matching echoes in the same render.
 * The last input's Turn also distinguishes an empty opening control from
 * one whose human input or trigger notice is already present.
 */
function observedInputs(
  order: readonly string[],
  nodes: ChatSnapshot['nodes'],
): { readonly rpcIds: ReadonlySet<string>; readonly lastInputTurn: number | undefined } {
  const observed = new Set<string>()
  let lastInputTurn: number | undefined
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || !isAtOrOutside(node, 'input')) continue
    if (node.location.kind === 'turn' || node.location.kind === 'step') lastInputTurn = node.location.turn.turn
    const data: unknown = node.data
    const source = typeof data === 'object' && data !== null && 'source' in data ? data.source : undefined
    if (typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'user'
      && 'rpcId' in source && typeof source.rpcId === 'string') observed.add(source.rpcId)
  }
  return { rpcIds: observed, lastInputTurn }
}

type PendingInput = PendingSubmission | InboxState['next-step'][number]

/** How long fold transitions stay enabled after a Turn stops running. */
const MOTION_TAIL_MS = 800

/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView({
  useSession, useChat, useConversation, useSessions, useStore, actions, renderSlot,
  sessionId, openFile, openExternalLink, resolveFilePath, useContextMenu,
  loadOlder, consumeOlder, loadThrough, loadImage, inspectCall, chatScroll, forkAt,
  usePresentation, useProjection, useInteractionIds, usePendingFocus, consumeFocus, searchEvents,
  dispatchInteraction, t, fileDrag,
}: ChatViewSlotProps) {
  const { getTriggerProps } = useContextMenu()
  const getMarkdownTriggerProps = useCallback((target: MarkdownMenuTarget) => getTriggerProps(() => {
    switch (target.kind) {
      case 'file': return { kind: 'file', value: { sessionId, path: resolveFilePath(target.path),
        ...(target.line === undefined ? {} : { line: target.line }) } }
      case 'url': return { kind: 'url', value: { sessionId, url: target.url } }
      case 'image': return { kind: 'image', value: { sessionId, url: target.url,
        ...(target.name === undefined ? {} : { name: target.name }),
        ...(target.mediaType === undefined ? {} : { mediaType: target.mediaType }),
        ...(target.path === undefined ? {} : { path: resolveFilePath(target.path) }) } }
    }
  }), [getTriggerProps, resolveFilePath, sessionId])
  const order = useChat(s => s.order)
  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)
  const entries = useMemo<readonly RenderEntry[]>(() => groupedEntries
    ?? order.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, order])
  const nodeStore = useChat(s => s.nodes)
  const deferCompletedTurns = usePresentation(policy => policy.collapseTiming === 'next-input')
  const foldCompletedTurns = usePresentation(policy => policy.foldCompletedTurns)
  const foldedReplies = usePresentation(policy => policy.foldedReplies)
  const transcriptView = usePresentation(policy => policy.mode)
  const turnProcesses = useStore(state => state.turnProcesses)
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat(s => s.navigation.items())
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values).
  const turnOutline = useProjection('turnOutline')
  const railItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, turnOutline),
    [turnNavigationItems, turnOutline],
  )
  const inbox = useProjection('inbox') as InboxState | undefined
  // Workspace root off the session list row: path summaries display relative to it.
  const cwd = useSessions(s => s.byId[sessionId]?.cwd)
  const fileImages = useMemo(() => ({
    fileDrag,
    resolve: (path: string) => fileMediaUrl(document.baseURI, resolveWorkspacePath(cwd, path)),
    resourceAddress: (path: string) => sessionFileAddress(sessionId, resolveWorkspacePath(cwd, path)),
    labels: {
      open: t('image.open'), loading: t('image.loading'), failed: t('image.failed'),
      dialog: t('image.dialog'), close: t('image.close'),
    },
  }), [cwd, t, fileDrag, sessionId])
  const codeLabels = useMemo(() => markdownLabels(t).code, [t])
  // Every fence in the flow dispatches by language; the content is the plain
  // code block, so a language without a layer renders as code without diff rows.
  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => renderSlot('conversation.chat.markdown.fence', fence, {
    entryKey: fence.lang,
    children: (
      <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={codeLabels} diff={false} />
    ),
  }), [renderSlot, codeLabels])
  const running = useSession(s => s.running)
  // Fold transitions run while a Turn is live, while an input is pending, and briefly after settling.
  const [motionTail, setMotionTail] = useState(false)
  useEffect(() => {
    if (!deferCompletedTurns) {
      setMotionTail(false)
      return
    }
    if (running) {
      setMotionTail(true)
      return
    }
    const timer = setTimeout(() => { setMotionTail(false) }, MOTION_TAIL_MS)
    return () => { clearTimeout(timer) }
  }, [running, deferCompletedTurns])
  const openState = useSession(s => s.openState)
  const openError = useSession(s => s.openError)
  const hasMore = useSession(s => s.hasMore)
  const loadingOlder = useSession(s => s.loadingOlder)
  const historyLoadStatus = useSession(s => s.historyLoadStatus)
  const historyWasPartial = useSession(s => s.historyWasPartial)
  const [fileOpenError, setFileOpenError] = useState<{ path: string; message: string } | null>(null)
  const [fileOpenBusy, setFileOpenBusy] = useState(false)
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0)

  const requestOpenFile = useCallback((path: string, options?: OpenFileOptions) => {
    const id = ++fileOpenRequest.current
    setFileOpenBusy(true)
    void (options === undefined ? openFile(path) : openFile(path, options)).then(
      () => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError(null)
        setFileOpenBusy(false)
      },
      (error: unknown) => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError({
          path,
          message: openFailureMessage(
            error,
            t('fileOpen.unknown'),
          ),
        })
        setFileOpenBusy(false)
      },
    )
  }, [openFile, t])

  const closeFileOpenError = useCallback(() => {
    fileOpenRequest.current += 1
    setFileOpenError(null)
    setFileOpenBusy(false)
  }, [])

  const inboxSteering = useMemo(
    () => inbox?.['next-step'].filter(message => message.source.kind === 'user') ?? [],
    [inbox],
  )
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const [visibleSubmissions, lastInputTurn] = useMemo(() => {
    if (pendingSubmissions.length === 0) return [pendingSubmissions, undefined] as const
    const observed = observedInputs(order, nodeStore)
    return [pendingSubmissions.filter(submission => (
      submission.placement !== 'queued' && !observed.rpcIds.has(submission.requestId)
    )), observed.lastInputTurn] as const
  }, [pendingSubmissions, order, nodeStore])
  const pendingInputs = useMemo(() => {
    const local = new Map(visibleSubmissions.map(submission => [submission.requestId, submission]))
    // Admitted local identities outlive their bubbles until the Inbox claim watermark.
    const localIds = new Set(pendingSubmissions.filter(submission => submission.placement !== 'queued')
      .map(submission => submission.requestId))
    const pending = inboxSteering.flatMap<PendingInput>((item) => {
      const source = item.source
      if (source.kind !== 'user' || !('rpcId' in source)) return [item]
      const submission = local.get(source.rpcId)
      if (submission === undefined) return localIds.has(source.rpcId) ? [] : [item]
      local.delete(source.rpcId)
      return [submission]
    })
    return [...pending, ...local.values()]
  }, [inboxSteering, pendingSubmissions, visibleSubmissions])
  const deferCollapse = deferCompletedTurns
    && !pendingInputs.some(item => 'requestId' in item && item.placement === 'transcript')

  const resolveSeqTarget = useCallback((seq: SessionSeq): SeqJumpTarget | undefined => {
    let bestSeq = -Infinity
    let selected: ChatNode | undefined
    let selectedIsControl = true
    for (const key of order) {
      const node = nodeStore.get(key) as ChatNode | undefined
      if (node === undefined || node.visibility !== 'visible') continue
      if (node.anchorSeq > seq) continue
      const isControl = node.kind === 'turn-process' || node.kind === 'turn-tail'
      if (node.anchorSeq > bestSeq) {
        bestSeq = node.anchorSeq
        selected = node
        selectedIsControl = isControl
      } else if (node.anchorSeq === bestSeq && selectedIsControl && !isControl) {
        selected = node
        selectedIsControl = false
      }
    }
    if (selected === undefined) return undefined
    const processPresentation = nodeStore.processSource(selected.key).getSnapshot()
    const processSpec = processPresentation?.spec
    const liveProcess = processPresentation !== undefined && !processPresentation.turnClosed
    const interleavedInput = processPresentation?.hasInterleavedInput === true
    const alwaysOpen = liveProcess || interleavedInput || turnProcessAlwaysOpen(selected)
    const bottom = nodeStore.bottomSource(selected.key).getSnapshot()
    const storedOpen = processSpec !== undefined
      && turnProcessOpen({ turnProcesses }, processSpec, bottom && deferCollapse)
    const processOpen = alwaysOpen || storedOpen
    const processWindowReady = processSpec !== undefined
      && processPresentation !== undefined
      && foldCompletedTurns
      && processPresentation.turn === processSpec.turn
      && (processPresentation.turnStarted || processPresentation.turnClosed)
    const replyRow = foldedReplies === 'all'
      && selected.kind === 'assistant-step'
      && hasAssistantReplyContent(selected.data.blocks)
    const processMember = processWindowReady
      && !replyRow
      && !isAtOrOutside(selected, 'turn')
      && selected.anchorSeq >= processSpec.processStartSeq
      && (liveProcess || processSpec.answerAnchorSeq === null || selected.anchorSeq < processSpec.answerAnchorSeq)
    if (processMember && !processOpen) {
      return {
        nodeKey: selected.key,
        expandTurnProcess: { turn: processSpec.turn, answerStep: processSpec.answerStep ?? 0 },
      }
    }
    return { nodeKey: selected.key }
  }, [order, nodeStore, turnProcesses, deferCollapse, foldCompletedTurns, foldedReplies])

  const openTurnProcess = useCallback((turn: number, answerStep: number) => {
    actions.setTurnProcessOpen(turn, answerStep, true)
  }, [actions])

  const firstKey = order[0]
  const firstSeq = firstKey === undefined ? null : nodeStore.get(firstKey)?.anchorSeq ?? null
  const lastKey = order.at(-1) ?? null
  const latestSteering = pendingInputs.findLast(item => 'source' in item)
  const steeringId = latestSteering?.source.kind === 'user' && 'rpcId' in latestSteering.source
    ? latestSteering.source.rpcId : latestSteering?.id ?? null
  const scroll = useChatScroll({
    isOpen: openState === 'open',
    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll,
    loadOlder, consumeOlder, loadThrough, resolveSeqTarget, openTurnProcess, deferCompletedTurns,
    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    submissionSteers: visibleSubmissions.at(-1)?.placement === 'steering',
    loadedTurns: turnNavigationItems,
    transcriptView,
  })
  const pendingFocus = usePendingFocus(focus => focus?.sessionId === sessionId ? focus : null)
  const [matchJump, setMatchJump] = useState<{
    readonly query: string
    readonly hits: readonly SessionSearchEventItem[]
    readonly activeIndex: number
    readonly loading: boolean
  } | null>(null)
  const matchJumpFocusSeqRef = useRef<number | null>(null)
  const navigateToSeq = scroll.navigateToSeq

  useEffect(() => {
    setMatchJump(null)
    matchJumpFocusSeqRef.current = null
  }, [sessionId])

  useEffect(() => {
    if (openState !== 'open' || pendingFocus === null) return
    const consumed = consumeFocus()
    if (consumed === null || consumed.sessionId !== sessionId) return
    navigateToSeq(consumed.focusSeq)
    const query = consumed.highlightQuery?.trim() ?? ''
    if (query.length > 0 && searchEvents !== undefined) {
      matchJumpFocusSeqRef.current = consumed.focusSeq
      setMatchJump({ query, hits: [], activeIndex: 0, loading: true })
    }
  }, [openState, pendingFocus, consumeFocus, sessionId, navigateToSeq, searchEvents])

  const matchJumpQuery = matchJump?.query ?? null
  useEffect(() => {
    if (matchJumpQuery === null || searchEvents === undefined) return
    const controller = new AbortController()
    void searchEvents({
      sessionId,
      query: matchJumpQuery,
      queryMode: 'terms',
      limit: 50,
    }, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      if (!result.ok) {
        setMatchJump(current => current === null || current.query !== matchJumpQuery
          ? current : { ...current, hits: [], activeIndex: 0, loading: false })
        return
      }
      const sorted = [...result.value.items].sort((left, right) => left.seq - right.seq)
      const targetSeq = matchJumpFocusSeqRef.current
      const matchedIndex = targetSeq === null ? 0 : Math.max(0, sorted.findIndex(item => item.seq === targetSeq))
      setMatchJump(current => current === null || current.query !== matchJumpQuery
        ? current : { ...current, hits: sorted, activeIndex: matchedIndex, loading: false })
    }).catch(() => {
      if (controller.signal.aborted) return
      setMatchJump(current => current === null || current.query !== matchJumpQuery
        ? current : { ...current, hits: [], activeIndex: 0, loading: false })
    })
    return () => { controller.abort() }
  }, [sessionId, matchJumpQuery, searchEvents])

  const stepMatchJump = useCallback((delta: -1 | 1) => {
    setMatchJump((current) => {
      if (current === null || current.hits.length === 0) return current
      const nextIndex = (current.activeIndex + delta + current.hits.length) % current.hits.length
      const hit = current.hits[nextIndex]
      if (hit !== undefined) navigateToSeq(hit.seq)
      return { ...current, activeIndex: nextIndex }
    })
  }, [navigateToSeq])

  const closeMatchJump = useCallback(() => {
    matchJumpFocusSeqRef.current = null
    setMatchJump(null)
  }, [])

  const interactionSurfaceRef = useRef<HTMLDivElement>(null)
  const interactionIds = useInteractionIds(ids => ids)
  const textInteraction = useTextInteraction(scroll.columnRef, interactionSurfaceRef, dispatchInteraction, interactionIds)
  const flowContext = useMemo<ChatFlowHookContext>(() => ({ motion: scroll.motion }), [scroll.motion])

  return (
    <div className={css.frame}>
      {matchJump !== null && (
        <div className={css.searchJumpBar} role="region" aria-label={t('chat.searchJump.label')}>
          <span className={css.searchJumpQuery}>{matchJump.query}</span>
          <div className={css.searchJumpActions}>
            <span className={css.searchJumpCount}>
              {matchJump.loading
                ? t('chat.searchJump.searching')
                : matchJump.hits.length > 0
                  ? t('chat.searchJump.counter', {
                    current: matchJump.activeIndex + 1,
                    total: matchJump.hits.length,
                  })
                  : t('chat.searchJump.empty')}
            </span>
            <button
              type="button"
              className={css.searchJumpButton}
              aria-label={t('chat.searchJump.previous')}
              disabled={matchJump.loading || matchJump.hits.length <= 1}
              onClick={() => { stepMatchJump(-1) }}
            >
              <IconChevronUpOutlineRegular />
            </button>
            <button
              type="button"
              className={css.searchJumpButton}
              aria-label={t('chat.searchJump.next')}
              disabled={matchJump.loading || matchJump.hits.length <= 1}
              onClick={() => { stepMatchJump(1) }}
            >
              <IconChevronDownOutlineRegular />
            </button>
            <button
              type="button"
              className={css.searchJumpButton}
              aria-label={t('chat.searchJump.close')}
              onClick={closeMatchJump}
            >
              <IconCloseOutlineRegular />
            </button>
          </div>
        </div>
      )}
      {scroll.initialized && (
        <TurnNavigator
          items={railItems}
          activeTurn={scroll.activeTurn}
          busyTurn={scroll.busyTurn}
          onNavigate={scroll.navigateToTurn}
          t={t}
        />
      )}
      <div className={css.root} data-chat-following-tail={scroll.followingTail ? '' : undefined}>
        <div ref={scroll.listRef} className={css.scroll}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow=""
            data-chat-motion={deferCompletedTurns && scroll.initialized
              && (running || motionTail || pendingInputs.length > 0) ? '' : undefined}>
            {openState === 'loading' && <div className={css.hint}>{t('chat.loadingHistory')}</div>}
            {openState === 'error' && openError !== null && (
              <div className={css.openError}>
                {t('chat.loadError', { message: openError.message, code: openError.code })}
              </div>
            )}
            {(hasMore || historyWasPartial) && (
              <div className={css.older} ref={scroll.historyEdgeRef} data-chat-history={historyLoadStatus}>
                <button type="button" disabled={!hasMore}
                  onClick={scroll.loadEarlier}>
                  {([
                    ['more', t('chat.loadOlder')],
                    ['loading', t('chat.loadingOlder')],
                    ['processing', t('chat.processingOlder')],
                    ['error', t('chat.retryOlder')],
                    ['start', t('chat.historyStart')],
                  ] as const).map(([state, label]) => {
                    const current = !hasMore ? 'start' : loadingOlder ? 'loading'
                      : historyLoadStatus === 'error' ? 'error'
                        : scroll.historyInputHeld ? 'more'
                          : scroll.historyProcessing ? 'processing' : 'more'
                    return <span key={state} aria-hidden={state !== current}
                      className={state === current ? undefined : css.historyHidden}>{label}</span>
                  })}
                </button>
              </div>
            )}
            <MarkdownDelegateProvider
              getTriggerProps={getMarkdownTriggerProps}
              openFile={requestOpenFile}
              openExternalLink={openExternalLink}
              fileImages={fileImages}
              renderCode={renderCode}
            >
              {renderSlot('conversation.chat.flow', {
                entries, pendingInputs, lastInputTurn, deferCollapse,
                highlightNodeKey: scroll.highlightNodeKey,
                cwd, openFile: requestOpenFile, inspectCall, forkAt, loadImage,
              }, { hookContext: flowContext })}
            </MarkdownDelegateProvider>
            <div ref={interactionSurfaceRef} className={css.textInteraction} data-text-interaction-surface=""
              aria-hidden={textInteraction.active === null}>
              {textInteraction.active !== null && renderSlot('conversation.chat.text-interaction', {
                trigger: textInteraction.active.trigger, readText: textInteraction.readText,
                dismiss: textInteraction.dismiss, clearSelection: textInteraction.clearSelection,
              }, { entryKey: textInteraction.active.id })}
            </div>
            {/* No pending placeholders: questions (ui-user-questions) and approvals
                (ApprovalPanel) both take over the composer, so a flow card would
                double-render the same wait. */}
          </div>
          {/* Fold room is reclaimed by viewport scroll, content-growth, and display-mode policies. */}
          <div className={css.turnSpacer} data-chat-turn-spacer aria-hidden="true" />
        </div>
      </div>
      {!scroll.followingTail && (
        <div className={css.toBottomSlot}>
          <button
            type="button"
            className={css.toBottom}
            aria-label={t('chat.toBottom')}
            onClick={scroll.returnToBottom}
          >
            <IconChevronDownOutlineRegular />
          </button>
        </div>
      )}
      {fileOpenError !== null && (
        <FileOpenErrorDialog
          message={fileOpenError.message}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={() => { requestOpenFile(fileOpenError.path) }}
          t={t}
        />
      )}
    </div>
  )
}

/** In-page Host open-path refusal: the wire reason plus a retry of the same path. */
function FileOpenErrorDialog({
  message, busy, onClose, onRetry, t,
}: {
  message: string
  busy: boolean
  onClose: () => void
  onRetry: () => void
  t: ChatViewSlotProps['t']
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t('close')}
      title={t('fileOpen.title')}
      description={message}
      footer={(
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" className={css.modalAction} disabled={busy} onClick={onRetry}>{t('retry')}</Button>
        </>
      )}
    />
  )
}
