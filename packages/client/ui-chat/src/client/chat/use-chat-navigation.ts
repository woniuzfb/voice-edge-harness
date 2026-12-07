/** Turn and sequence jumps and history-prepend anchoring, independent of DOM measurement. */
import { useLayoutEffect, useState } from 'react'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ChatNode } from '../contract/chat-nodes.ts'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import type { TurnRailItem } from './turn-rail-items.ts'
import type { ChatReading, ReadingSample } from './use-chat-reading.ts'
import type { ChatViewport } from './use-chat-viewport.ts'

/** Resolved visible node target for a sequence jump, plus optional folded turn-process disclosure to open first. */
export interface SeqJumpTarget {
  readonly nodeKey: string
  readonly expandTurnProcess?: { readonly turn: number; readonly answerStep: number }
}

/** History availability and loading operations for the committed Chat window. */
export interface ChatNavigationInput extends Pick<ChatViewSlotProps, 'loadOlder' | 'loadThrough' | 'consumeOlder'> {
  readonly firstSeq: ChatNode['anchorSeq'] | null
  readonly hasMore: boolean
  readonly loadingOlder: boolean
  readonly historyLoadStatus: SessionSnapshot['historyLoadStatus']
  readonly isOpen: boolean
  /** Resolve the best visible node for a target sequence within the committed window. */
  readonly resolveSeqTarget?: (seq: SessionSeq) => SeqJumpTarget | undefined
  /** Open a folded turn-process disclosure before scrolling to a member node. */
  readonly openTurnProcess?: (turn: number, answerStep: number) => void
}

interface TurnJump {
  readonly kind: 'turn'
  readonly turn: number
  readonly seq: SessionSeq
  phase: 'loading' | 'settled'
  landing: 'pending' | 'landed' | 'interrupted'
  repageHead: ChatNavigationInput['firstSeq']
}

interface SeqJump {
  readonly kind: 'seq'
  readonly seq: SessionSeq
  phase: 'loading' | 'settled'
  landing: 'pending' | 'landed' | 'interrupted'
  repageHead: ChatNavigationInput['firstSeq']
  expandedKey: string | null
  awaitingExpand: boolean
}

type ActiveJump = TurnJump | SeqJump
type HistoryIntent = 'none' | 'auto' | 'manual'

const HIGHLIGHT_DURATION_MS = 2_400

/** Owns one replaceable turn or sequence jump and the anchor retained while history loads. */
export class ChatNavigation {
  private jump: ActiveJump | null = null
  private settleFrame: number | null = null
  private historyFrame: number | null = null
  private highlightTimer: ReturnType<typeof setTimeout> | null = null
  private historyIntent: HistoryIntent = 'none'
  private historyRequested = false

  constructor(
    private readonly viewport: ChatViewport,
    private readonly reading: ChatReading,
    private input: ChatNavigationInput,
    private readonly onBusyTurn: (turn: number | null) => void,
    private readonly onHistoryIntent: (intent: HistoryIntent) => void = () => {},
    private readonly onHighlightNode: (nodeKey: string | null) => void = () => {},
  ) {}

  /**
   * Adopt committed history availability without starting a request.
   * @param input - history state from the latest committed render.
   */
  setInput(input: ChatNavigationInput): void {
    this.input = input
    this.historyRequested = false
    if (!input.isOpen || input.historyLoadStatus === 'error' || !input.hasMore) this.setHistoryIntent('none')
  }

  /** Cancel navigation when opening or switching a Chat view. */
  reset(): void {
    this.cancel()
  }

  /** Cancel local callbacks and highlight timers; late history completions cannot revive a task. */
  dispose(): void {
    this.clearTask()
    this.clearHighlight()
    if (this.historyFrame !== null) cancelAnimationFrame(this.historyFrame)
    this.historyFrame = null
  }

  /** Release the jump, paging anchor, busy indicator, and temporary highlight without cancelling shared history I/O. */
  cancel(): void {
    this.setHistoryIntent('none')
    this.clearTask()
    this.clearHighlight()
    this.onBusyTurn(null)
  }

  /** Release a jump and temporary highlight after reader input without cancelling an accepted history click. */
  readerInteracted(): void {
    this.clearTask()
    this.clearHighlight()
    this.onBusyTurn(null)
  }

  private clearTask(): void {
    this.cancelFrame()
    this.jump = null
    this.viewport.stopPreserving()
    this.viewport.cancelHistoryPrepend()
  }

  private clearHighlight(): void {
    if (this.highlightTimer !== null) {
      clearTimeout(this.highlightTimer)
      this.highlightTimer = null
    }
    this.onHighlightNode(null)
  }

  private triggerHighlight(nodeKey: string): void {
    if (this.highlightTimer !== null) {
      clearTimeout(this.highlightTimer)
      this.highlightTimer = null
    }
    this.onHighlightNode(nodeKey)
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null
      this.onHighlightNode(null)
    }, HIGHLIGHT_DURATION_MS)
  }

  /**
   * Replace the current jump with an explicit turn selection.
   * @param item - loaded anchor or unloaded turn to fetch before landing.
   */
  readonly navigateToTurn = (item: TurnRailItem): void => {
    if (item.anchor.kind === 'loaded') {
      this.cancel()
      const landing = this.viewport.scrollToTurn(item.turn)
      if (landing === null) return
      this.reading.acceptNavigation(landing)
      if (this.input.loadingOlder) this.viewport.beginPreserving(landing.position)
      return
    }
    this.cancel()
    this.viewport.beginPreserving()
    this.reading.pauseFollowing()
    const jump: TurnJump = {
      kind: 'turn',
      turn: item.turn,
      seq: item.anchor.seq,
      phase: 'loading',
      landing: 'pending',
      repageHead: null,
    }
    this.jump = jump
    this.onBusyTurn(jump.turn)
    this.request(jump)
  }

  /**
   * Replace the current jump with a sequence-addressed focus jump.
   * Expands folded turn-process disclosures before scrolling, pages history back when needed,
   * and falls back to `scrollToSeqAtOrAfter(seq)` on history exhaustion or load error.
   * @param seq - target event sequence number.
   */
  readonly navigateToSeq = (seq: number): void => {
    this.cancel()
    const targetSeq = SessionSeq(seq)
    const covered = this.input.firstSeq !== null && this.input.firstSeq <= targetSeq
    if (covered || !this.input.hasMore || this.input.historyLoadStatus === 'error') {
      const target = this.input.resolveSeqTarget?.(targetSeq)
      if (target !== undefined) {
        if (target.expandTurnProcess !== undefined && this.input.openTurnProcess !== undefined) {
          this.viewport.beginPreserving()
          this.reading.pauseFollowing()
          const jump: SeqJump = {
            kind: 'seq',
            seq: targetSeq,
            phase: 'settled',
            landing: 'pending',
            repageHead: this.input.firstSeq,
            expandedKey: target.nodeKey,
            awaitingExpand: true,
          }
          this.jump = jump
          this.input.openTurnProcess(target.expandTurnProcess.turn, target.expandTurnProcess.answerStep)
          return
        }
        const landing = this.viewport.scrollToNodeKey(target.nodeKey)
        if (landing !== null) {
          this.reading.acceptNavigation(landing)
          this.triggerHighlight(target.nodeKey)
          if (this.input.loadingOlder) this.viewport.beginPreserving(landing.position)
          return
        }
      }
      const fallback = this.viewport.scrollToSeqAtOrAfter(targetSeq)
      if (fallback !== null) {
        this.reading.acceptNavigation(fallback)
        const key = fallback.position?.anchorKey
        if (key !== undefined) this.triggerHighlight(key)
      }
      return
    }
    this.viewport.beginPreserving()
    this.reading.pauseFollowing()
    const jump: SeqJump = {
      kind: 'seq',
      seq: targetSeq,
      phase: 'loading',
      landing: 'pending',
      repageHead: null,
      expandedKey: null,
      awaitingExpand: false,
    }
    this.jump = jump
    this.request(jump)
  }

  /** Request and consume one page, retaining the click until success, exhaustion, or failure. */
  readonly loadEarlier = (): void => {
    this.cancel()
    this.setHistoryIntent('manual')
    this.reading.pauseFollowing()
    if (this.input.historyLoadStatus === 'error') {
      this.historyRequested = true
      this.input.loadOlder()
    } else this.requestHistoryCheck()
  }

  private setHistoryIntent(intent: HistoryIntent): void {
    if (intent === this.historyIntent) return
    this.historyIntent = intent
    this.onHistoryIntent(intent)
  }

  /** Coalesce event-driven checks; waiting never schedules its own next frame. */
  requestHistoryCheck(): void {
    if (!this.input.isOpen || this.input.historyLoadStatus === 'error') return
    if (this.historyIntent === 'none' && (this.input.historyLoadStatus !== 'idle'
      || !this.input.hasMore || this.reading.followingTail)) return
    if (this.historyFrame !== null || typeof requestAnimationFrame !== 'function') return
    this.historyFrame = requestAnimationFrame(() => {
      this.historyFrame = null
      this.checkHistory()
    })
  }

  private checkHistory(): void {
    const input = this.input
    if (!input.isOpen || this.jump !== null || this.historyRequested || input.loadingOlder) return
    if (input.historyLoadStatus === 'error') return
    if (input.historyLoadStatus === 'pendingConsumption') {
      if (this.historyIntent === 'none') return
      if (this.reading.followingTail && this.historyIntent === 'auto') {
        this.setHistoryIntent('none')
        return
      }
      if (this.historyIntent === 'manual') {
        this.viewport.beginManualPaging()
        this.reading.pauseFollowing()
        this.consumeHistory('preserve')
        return
      }
      const mode = this.viewport.historyConsumption()
      switch (mode) {
        case 'touch':
        case 'inner-scroll':
          return
        case 'motion':
        case 'pointer':
        case 'unavailable':
          this.setHistoryIntent('none')
          return
        case 'prepend':
          if (!this.viewport.beginHistoryPrepend() && input.firstSeq !== null) {
            this.setHistoryIntent('none')
            return
          }
          break
        case 'preserve':
        case 'native':
          break
      }
      if (mode === 'preserve') {
        this.viewport.beginPreserving()
        if (!this.viewport.preserving) this.viewport.beginPaging()
        if (!this.viewport.preserving && input.firstSeq !== null) {
          this.setHistoryIntent('none')
          return
        }
        this.reading.pauseFollowing()
      }
      this.consumeHistory(mode)
      return
    }
    if (!input.hasMore || this.historyIntent !== 'manual' && (this.reading.followingTail
      || !this.viewport.confirmHistoryStart())) return
    if (this.historyIntent === 'none') this.setHistoryIntent('auto')
    this.historyRequested = true
    input.loadOlder()
  }

  private consumeHistory(mode: 'native' | 'preserve' | 'prepend'): void {
    this.historyRequested = true
    if (this.input.consumeOlder()) this.setHistoryIntent('none')
    else {
      this.historyRequested = false
      if (mode === 'preserve') this.viewport.stopPreserving()
      if (mode === 'prepend') this.viewport.cancelHistoryPrepend()
    }
  }

  /**
   * Preserve reader ownership across pending history work.
   * @param sample - settled reader movement that can update or interrupt an anchor.
   */
  readerSampled(sample: ReadingSample): void {
    if (sample.movedByReader && this.jump?.landing === 'landed') this.jump.landing = 'interrupted'
    if (sample.followingTail || sample.movedByReader) this.viewport.stopPreserving()
  }

  /**
   * Preserve one paging anchor after a commit or a later size change, regardless of head identity.
   * @returns whether the retained anchor handled the layout change.
   */
  contentCommitted(): boolean {
    if (!this.viewport.preserving || this.reading.pending) return false
    if (this.jump?.kind === 'seq' && this.jump.awaitingExpand) {
      this.jump.awaitingExpand = false
      if (this.landJump(true)) return true
    } else if (this.landJump(false)) return true
    const landing = this.viewport.preserve()
    if (landing === null) return false
    this.reading.preservePosition(landing)
    return true
  }

  /** Land, retry, or complete the current jump against the committed window. */
  reconcile(): void {
    const jump = this.jump
    if (jump === null || this.reading.pending) return
    if (jump.kind === 'seq' && jump.awaitingExpand) {
      jump.awaitingExpand = false
      if (this.landJump(true)) return
    }
    if (jump.phase === 'loading') {
      if (jump.landing === 'pending') this.landJump(false)
      return
    }
    if (this.input.loadingOlder) return
    const uncovered = this.input.firstSeq === null || this.input.firstSeq > jump.seq
    if (jump.kind === 'turn') {
      if (this.landJump(true)) return
      if (uncovered && this.input.hasMore && jump.repageHead !== this.input.firstSeq) {
        jump.repageHead = this.input.firstSeq
        this.viewport.beginPreserving()
        this.request(jump)
        return
      }
      const fallback = this.viewport.scrollToTurnAtOrAfter(jump.turn)
      this.cancel()
      if (fallback !== null) this.reading.acceptNavigation(fallback)
      return
    }
    if (!uncovered && this.landJump(true)) return
    if (uncovered && this.input.hasMore && this.input.historyLoadStatus !== 'error'
      && jump.repageHead !== this.input.firstSeq) {
      jump.repageHead = this.input.firstSeq
      this.viewport.beginPreserving()
      this.request(jump)
      return
    }
    if (this.landJump(true)) return
    const fallback = this.viewport.scrollToSeqAtOrAfter(jump.seq)
    this.cancel()
    if (fallback !== null) {
      this.reading.acceptNavigation(fallback)
      const key = fallback.position?.anchorKey
      if (key !== undefined) this.triggerHighlight(key)
    }
  }

  private landJump(settle: boolean): boolean {
    const jump = this.jump
    if (jump === null) return false
    if (jump.landing === 'interrupted') {
      if (settle) { this.cancel(); return true }
      return false
    }
    if (jump.kind === 'turn') {
      const landing = this.viewport.scrollToTurn(jump.turn)
      if (landing === null) return false
      this.reading.acceptNavigation(landing)
      if (settle) this.cancel()
      else {
        this.viewport.beginPreserving(landing.position)
        jump.landing = 'landed'
      }
      return true
    }
    const covered = this.input.firstSeq !== null && this.input.firstSeq <= jump.seq
    if (!settle && !covered) return false
    const target = this.input.resolveSeqTarget?.(jump.seq)
    if (target === undefined) return false
    if (target.expandTurnProcess !== undefined && this.input.openTurnProcess !== undefined
      && jump.expandedKey !== target.nodeKey) {
      jump.expandedKey = target.nodeKey
      jump.awaitingExpand = true
      this.input.openTurnProcess(target.expandTurnProcess.turn, target.expandTurnProcess.answerStep)
      return true
    }
    const landing = this.viewport.scrollToNodeKey(target.nodeKey)
    if (landing === null) return false
    this.reading.acceptNavigation(landing)
    if (settle) {
      this.cancel()
      this.triggerHighlight(target.nodeKey)
    } else {
      this.viewport.beginPreserving(landing.position)
      jump.landing = 'landed'
      this.triggerHighlight(target.nodeKey)
    }
    return true
  }

  private request(jump: ActiveJump): void {
    jump.phase = 'loading'
    const settled = (): void => {
      if (this.jump !== jump) return
      jump.phase = 'settled'
      this.cancelFrame()
      if (typeof requestAnimationFrame !== 'function') this.reconcile()
      else this.settleFrame = requestAnimationFrame(() => {
        this.settleFrame = null
        if (this.jump === jump) this.reconcile()
      })
    }
    void this.input.loadThrough(jump.seq).then(settled, settled)
  }

  private cancelFrame(): void {
    if (this.settleFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.settleFrame)
    this.settleFrame = null
  }
}

/**
 * Retain one navigation owner for the component's lifetime.
 * @param viewport - turn-aware DOM operations.
 * @param reading - reading and follow policy receiving navigation landings.
 * @param input - committed history state and load operations.
 * @returns the navigation owner, visible busy turn, history intent flags, and temporary highlight key.
 */
export function useChatNavigation(
  viewport: ChatViewport, reading: ChatReading, input: ChatNavigationInput,
): {
  navigation: ChatNavigation
  busyTurn: number | null
  historyPending: boolean
  historyProcessing: boolean
  highlightNodeKey: string | null
} {
  const [busyTurn, setBusyTurn] = useState<number | null>(null)
  const [historyIntent, setHistoryIntent] = useState<HistoryIntent>('none')
  const [highlightNodeKey, setHighlightNodeKey] = useState<string | null>(null)
  const [navigation] = useState(() => new ChatNavigation(
    viewport, reading, input, setBusyTurn, setHistoryIntent, setHighlightNodeKey,
  ))
  useLayoutEffect(() => { navigation.setInput(input) }, [navigation, input])
  useLayoutEffect(() => () => { navigation.dispose() }, [navigation])
  return {
    navigation,
    busyTurn,
    historyPending: historyIntent === 'manual',
    historyProcessing: historyIntent !== 'none',
    highlightNodeKey,
  }
}
