/**
 * React-free VE Lab data source and `SessionReference` lifecycle manager.
 *
 * Never subscribes to `ctx.sessions.list` and never polls `_ve_lab/state` for
 * ordinary sessions. Only after an explicit lab session is created via
 * `POST _ve_lab/sessions` does it retain the active root or subagent target
 * with `{ source: 'veLab', allowUnlisted: true }`, subscribe to that retained
 * session's updates for debounced refreshes, and release previous references
 * symmetrically on slice switch, perspective switch, unmount, or HMR disposal.
 */
import type {
  ISessions,
  SessionReference,
  SessionTarget,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type {
  VeLabConfigPatch,
  VeLabCreateSessionRequest,
  VeLabDiagnosticFinding,
  VeLabFaultConfig,
  VeLabManualToolCallOverride,
  VeLabSliceOption,
  VeLabSnapshot,
  VeLabStatePayload,
  VeLabSubagentEntry,
  VeLabVerdict,
  VeLabWorkflowRole,
} from './types.ts'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    veLab: unknown
  }
}

/** Minimal `fetch`-compatible signature accepted by {@link createVeLabSource}. */
export type VeLabFetch = (input: string, init?: RequestInit) => Promise<Response>

/** Options for tuning {@link createVeLabSource} in production or tests. */
export interface VeLabSourceOptions {
  /** Custom HTTP fetch implementation (defaults to `globalThis.fetch`). */
  readonly fetch?: VeLabFetch
  /** Debounce delay in milliseconds for retained-session refreshes (defaults to `120`). */
  readonly debounceMs?: number
}

/** Public surface returned by {@link createVeLabSource}. */
export interface VeLabSource {
  /** Identity-stable observable snapshot for the standalone VE Lab page. */
  readonly observable: HostObservable<VeLabSnapshot>
  /**
   * Create a new in-memory VE Lab experiment session (replacing any previous one).
   * @param request - optional role, slice, start node, and deterministic seed.
   * @returns promise settling once the session is created and retained.
   */
  createSession(request?: VeLabCreateSessionRequest): Promise<void>
  /**
   * Switch the active embedded conversation perspective between the root lab
   * session and one of its spawned subagents, releasing the previous reference.
   * @param targetSessionId - root or subagent session id to focus.
   */
  selectPerspective(targetSessionId: SessionId): void
  /**
   * Immediately fetch the latest Host state for the active VE Lab session.
   * @returns promise settling once the refresh completes or is superseded.
   */
  refresh(): Promise<void>
  /**
   * Update fault flags, pause/resume, or single-step controls on the Host.
   * @param patch - partial configuration update.
   * @returns promise settling after the write and state synchronization.
   */
  updateConfig(patch: VeLabConfigPatch): Promise<void>
  /**
   * Enqueue a manual act-as-model tool-call override on the Host.
   * @param override - tool name, JSON arguments, optional target perspective, and turn trigger.
   * @returns promise settling after the write and state synchronization.
   */
  enqueueManualToolCall(override: VeLabManualToolCallOverride): Promise<void>
  /**
   * Reset the active in-memory VE Lab session state on the Host.
   * @returns promise settling after the reset and state synchronization.
   */
  resetSession(): Promise<void>
  /**
   * Release the active `SessionReference`, subscriptions, debounce timer, and in-flight requests.
   */
  dispose(): void
}

const DEFAULT_DEBOUNCE_MS = 120

const DEFAULT_FAULTS: VeLabFaultConfig = {
  skip_review_before_advance: false,
  disable_gate: false,
  strip_reminder: false,
  interrupt_pending_intent: false,
  subagent_leak: false,
}

const INITIAL_SNAPSHOT: VeLabSnapshot = {
  status: 'idle',
  rootSessionId: undefined,
  activeTargetSessionId: undefined,
  activeReference: undefined,
  state: undefined,
  error: undefined,
  pendingAction: false,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(obj: Record<string, unknown>, key: string, fallback: string): string {
  const value = obj[key]
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function readOptionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readBoolean(obj: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = obj[key]
  return typeof value === 'boolean' ? value : fallback
}

function readNumber(obj: Record<string, unknown>, key: string, fallback: number): number {
  const value = obj[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function parseRole(value: unknown): VeLabWorkflowRole {
  if (value === 'foreman' || value === 'audit-lead' || value === 'impl-lead') {
    return value
  }
  return 'audit-lead'
}

function parseVerdict(value: unknown): VeLabVerdict {
  if (value === 'PASS' || value === 'FAIL_INVARIANT' || value === 'RUNNING' || value === 'IDLE') {
    return value
  }
  return 'IDLE'
}

function parseFaults(value: unknown): VeLabFaultConfig {
  if (!isRecord(value)) return DEFAULT_FAULTS
  return {
    skip_review_before_advance: readBoolean(value, 'skip_review_before_advance', false),
    disable_gate: readBoolean(value, 'disable_gate', false),
    strip_reminder: readBoolean(value, 'strip_reminder', false),
    interrupt_pending_intent: readBoolean(value, 'interrupt_pending_intent', false),
    subagent_leak: readBoolean(value, 'subagent_leak', false),
  }
}

function parseStringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const items: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) {
      items.push(item)
    }
  }
  return items
}

function parseSlices(value: unknown): readonly VeLabSliceOption[] {
  if (!Array.isArray(value)) return []
  const slices: VeLabSliceOption[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) continue
    const description = readOptionalString(item, 'description')
    slices.push({
      id: item.id,
      role: parseRole(item.role),
      title: readString(item, 'title', item.id),
      startNodeId: readString(item, 'startNodeId', ''),
      ...(description !== undefined ? { description } : {}),
    })
  }
  return slices
}

function parseSubagents(value: unknown): readonly VeLabSubagentEntry[] {
  if (!Array.isArray(value)) return []
  const entries: VeLabSubagentEntry[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.sessionId !== 'string' || item.sessionId.length === 0) continue
    const rawStatus = item.status
    const status: 'running' | 'idle' | 'disposed' =
      rawStatus === 'running' || rawStatus === 'disposed' ? rawStatus : 'idle'
    const role = readOptionalString(item, 'role')
    entries.push({
      sessionId: item.sessionId,
      parentSessionId: readString(item, 'parentSessionId', ''),
      ...(role !== undefined ? { role } : {}),
      isSeeded: readBoolean(item, 'isSeeded', false),
      delegationDepth: readNumber(item, 'delegationDepth', 1),
      status,
    })
  }
  return entries
}

function parseFindings(value: unknown): readonly VeLabDiagnosticFinding[] {
  if (!Array.isArray(value)) return []
  const findings: VeLabDiagnosticFinding[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const finding: VeLabDiagnosticFinding = {
      seq: readNumber(item, 'seq', 0),
      actor: readString(item, 'actor', 'host'),
      invariant_id: readString(item, 'invariant_id', 'UNKNOWN_INVARIANT'),
      expected: readString(item, 'expected', ''),
      actual: readString(item, 'actual', ''),
      plan_anchor: readString(item, 'plan_anchor', ''),
      ...(Array.isArray(item.minimal_repro_events) ? { minimal_repro_events: item.minimal_repro_events } : {}),
    }
    findings.push(finding)
  }
  return findings
}

function parseManualQueue(value: unknown): readonly VeLabManualToolCallOverride[] {
  if (!Array.isArray(value)) return []
  const overrides: VeLabManualToolCallOverride[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const toolName = readOptionalString(item, 'toolName') ?? readOptionalString(item, 'name')
    if (toolName === undefined) continue
    const rawArgs = isRecord(item.args)
      ? item.args
      : isRecord(item.arguments)
        ? item.arguments
        : {}
    const targetSessionId = readOptionalString(item, 'targetSessionId')
    const triggerTurn = typeof item.triggerTurn === 'boolean' ? item.triggerTurn : undefined
    overrides.push({
      toolName,
      args: rawArgs,
      ...(targetSessionId !== undefined ? { targetSessionId } : {}),
      ...(triggerTurn !== undefined ? { triggerTurn } : {}),
    })
  }
  return overrides
}

function parseStatePayload(raw: unknown, fallbackSessionId: string): VeLabStatePayload {
  const root = isRecord(raw) ? raw : {}
  const obj = isRecord(root.state) ? root.state : root
  const report = isRecord(root.diagnostics) ? root.diagnostics : undefined
  const sessionId = readString(obj, 'sessionId', readString(root, 'sessionId', fallbackSessionId))
  const role = parseRole(obj.role)
  const sliceId = readString(obj, 'sliceId', readString(obj, 'levelCode', 'L08'))
  const currentNodeId = readString(obj, 'currentNodeId', sliceId)
  const currentStage = readString(
    obj,
    'currentStage',
    readString(obj, 'stage', readString(obj, 'levelTitle', currentNodeId)),
  )
  const round = readNumber(obj, 'round', 1)
  const reworkBatch = readNumber(obj, 'reworkBatch', 0)
  const activeHalt = typeof obj.activeHalt === 'string' && obj.activeHalt.length > 0 ? obj.activeHalt : null
  const verdict = parseVerdict(obj.verdict)
  const paused = readBoolean(obj, 'paused', false)
  const stepBudget = readNumber(obj, 'stepBudget', 0)
  const seed = readNumber(obj, 'seed', 1)
  const faults = parseFaults(obj.faults)
  const missingChecks = parseStringList(obj.missingChecks)
  const availableSlices = parseSlices(obj.availableSlices)
  const subagents = parseSubagents(obj.subagents)
  const manualQueue = parseManualQueue(obj.manualQueue)
  const findingsSource = Array.isArray(report?.findings)
    ? report.findings
    : Array.isArray(obj.findings)
      ? obj.findings
      : obj.diagnostics
  const findings = parseFindings(findingsSource)
  const fallbackEvents = Array.isArray(obj.recentEvents) ? obj.recentEvents.length : 0
  const eventCount = readNumber(obj, 'eventCount', readNumber(obj, 'seq', fallbackEvents))
  const pendingIntent = typeof obj.pendingIntent === 'boolean'
    ? obj.pendingIntent
    : isRecord(obj.pendingIntent) && obj.pendingIntent.recovered !== true
  const diagnosticsJson = typeof obj.diagnosticsJson === 'string' && obj.diagnosticsJson.length > 0
    ? obj.diagnosticsJson
    : report !== undefined
      ? JSON.stringify(report, null, 2)
      : JSON.stringify({ sessionId, role, sliceId, currentNodeId, currentStage, verdict, findings }, null, 2)

  return {
    sessionId,
    role,
    sliceId,
    currentNodeId,
    currentStage,
    round,
    reworkBatch,
    activeHalt,
    verdict,
    paused,
    stepBudget,
    seed,
    faults,
    missingChecks,
    availableSlices,
    subagents,
    manualQueue,
    findings,
    eventCount,
    pendingIntent,
    diagnosticsJson,
  }
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  return String(error)
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/**
 * Create the React-free VE Lab data source and `SessionReference` owner.
 * @param sessions - client sessions service (`ctx.sessions`).
 * @param options - optional fetch implementation and debounce interval.
 * @returns the VE Lab source with a single page observable, mutations, and symmetric disposal.
 */
export function createVeLabSource(sessions: ISessions, options: VeLabSourceOptions = {}): VeLabSource {
  const fetchFn: VeLabFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const listeners = new Set<() => void>()
  let disposed = false
  const isDisposed = (): boolean => disposed

  let snapshot: VeLabSnapshot = INITIAL_SNAPSHOT
  let rootSessionId: SessionId | undefined
  let activeTargetSessionId: SessionId | undefined
  let activeReference: SessionReference | undefined
  let bindingUnsubscribe: (() => void) | undefined
  let inFlight: AbortController | undefined
  let inFlightCreate: Promise<void> | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let createSeq = 0
  let mutationSeq = 0

  function publish(next: VeLabSnapshot): void {
    snapshot = next
    for (const listener of listeners) {
      listener()
    }
  }

  function clearDebounce(): void {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  function detachBinding(): void {
    bindingUnsubscribe?.()
    bindingUnsubscribe = undefined
  }

  function releaseActiveReference(): void {
    detachBinding()
    const prev = activeReference
    activeReference = undefined
    prev?.release()
  }

  function subscribeToReference(reference: SessionReference): void {
    detachBinding()
    const sessionFace = sessions.binding(reference.sessionId)?.session ?? reference.binding.session
    bindingUnsubscribe = sessionFace.subscribe(() => {
      scheduleRefresh()
    })
  }

  function buildTarget(targetId: SessionId, state: VeLabStatePayload | undefined): SessionTarget {
    if (targetId === rootSessionId) return targetId
    const sub = state?.subagents.find(entry => entry.sessionId === targetId)
    if (sub !== undefined && sub.parentSessionId.length > 0) {
      const address: SubagentAddress = {
        parentSessionId: sub.parentSessionId as SessionId,
        childSessionId: targetId,
        mode: 'continuable',
      }
      return address
    }
    return targetId
  }

  function retainTarget(targetId: SessionId, state: VeLabStatePayload | undefined): SessionReference {
    if (activeReference !== undefined && activeReference.sessionId === targetId) {
      return activeReference
    }
    const target = buildTarget(targetId, state)
    const nextRef = sessions.retain(target, { source: 'veLab', allowUnlisted: true })
    const prevRef = activeReference
    detachBinding()
    activeReference = nextRef
    activeTargetSessionId = targetId
    subscribeToReference(nextRef)
    prevRef?.release()
    return nextRef
  }

  function reconcilePerspective(targetRoot: SessionId, payload: VeLabStatePayload): void {
    /* v8 ignore next -- activeTargetSessionId is always initialized alongside rootSessionId */
    const desired = activeTargetSessionId ?? targetRoot
    const stillValid = desired === targetRoot
      || payload.subagents.some(entry => entry.sessionId === desired)
    const nextTarget = stillValid ? desired : targetRoot
    activeTargetSessionId = nextTarget
    if (listeners.size > 0 || activeReference !== undefined) {
      retainTarget(nextTarget, payload)
    }
  }

  function scheduleRefresh(): void {
    clearDebounce()
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void refreshActive()
    }, debounceMs)
  }

  async function refreshActive(): Promise<void> {
    if (isDisposed() || rootSessionId === undefined) return
    const targetRoot = rootSessionId
    inFlight?.abort()
    const controller = new AbortController()
    inFlight = controller
    const url = `_ve_lab/state?sessionId=${encodeURIComponent(targetRoot)}`
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`)
      }
      const data: unknown = await response.json()
      if (isDisposed() || controller.signal.aborted || rootSessionId !== targetRoot) return
      const payload = parseStatePayload(data, targetRoot)
      reconcilePerspective(targetRoot, payload)
      publish({
        status: 'ready',
        rootSessionId,
        activeTargetSessionId,
        activeReference,
        state: payload,
        error: undefined,
        pendingAction: snapshot.pendingAction,
      })
    } catch (error: unknown) {
      if (isDisposed() || controller.signal.aborted || isAbortError(error)) return
      publish({
        ...snapshot,
        status: 'error',
        error: formatError(error),
      })
    } finally {
      if (inFlight === controller) {
        inFlight = undefined
      }
    }
  }

  async function postMutation(targetRoot: SessionId, path: string, body: Record<string, unknown>): Promise<void> {
    const seq = ++mutationSeq
    const activeCreate = createSeq
    publish({ ...snapshot, pendingAction: true, error: undefined })
    try {
      const response = await fetchFn(path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`)
      }
      const data: unknown = await response.json()
      if (isDisposed() || seq !== mutationSeq || activeCreate !== createSeq || rootSessionId !== targetRoot) return
      if (isRecord(data) && isRecord(data.state)) {
        const payload = parseStatePayload(data, targetRoot)
        reconcilePerspective(targetRoot, payload)
        publish({
          status: 'ready',
          rootSessionId,
          activeTargetSessionId,
          activeReference,
          state: payload,
          error: undefined,
          pendingAction: false,
        })
        return
      }
      publish({ ...snapshot, pendingAction: false, error: undefined })
      await refreshActive()
    } catch (error: unknown) {
      if (isDisposed() || seq !== mutationSeq || activeCreate !== createSeq || rootSessionId !== targetRoot) return
      publish({
        ...snapshot,
        pendingAction: false,
        error: formatError(error),
      })
    }
  }

  function createSession(request: VeLabCreateSessionRequest = {}): Promise<void> {
    if (isDisposed()) return Promise.resolve()
    const seq = ++createSeq
    mutationSeq += 1
    inFlight?.abort()
    inFlight = undefined
    clearDebounce()
    const replaceSessionId = rootSessionId

    let resolveTask!: () => void
    const currentPromise = new Promise<void>((resolve) => {
      resolveTask = resolve
    })
    inFlightCreate = currentPromise

    publish({
      ...snapshot,
      status: snapshot.state === undefined || snapshot.status === 'error' ? 'loading' : snapshot.status,
      pendingAction: true,
      error: undefined,
    })

    const body: Record<string, unknown> = {
      ...(request.role !== undefined ? { role: request.role } : {}),
      ...(request.sliceId !== undefined ? { sliceId: request.sliceId } : {}),
      ...(request.startNodeId !== undefined ? { startNodeId: request.startNodeId } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(replaceSessionId !== undefined ? { replaceSessionId } : {}),
    }

    void (async () => {
      try {
        const response = await fetchFn('_ve_lab/sessions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(body),
        })
        if (!response.ok) {
          throw new Error(`HTTP ${String(response.status)}`)
        }
        const data: unknown = await response.json()
        if (isDisposed() || seq !== createSeq) return
        const createdId = isRecord(data)
          ? readOptionalString(data, 'sessionId') ?? (isRecord(data.state) ? readOptionalString(data.state, 'sessionId') : undefined)
          : undefined
        if (createdId === undefined) {
          throw new Error('VE Lab session response missing sessionId')
        }
        const payload = parseStatePayload(data, createdId)
        const nextRoot = payload.sessionId as SessionId
        rootSessionId = nextRoot
        activeTargetSessionId = nextRoot
        let ref: SessionReference | undefined
        if (listeners.size > 0) {
          ref = retainTarget(nextRoot, payload)
        } else {
          releaseActiveReference()
        }
        publish({
          status: 'ready',
          rootSessionId: nextRoot,
          activeTargetSessionId: nextRoot,
          activeReference: ref,
          state: payload,
          error: undefined,
          pendingAction: false,
        })
      } catch (error: unknown) {
        if (isDisposed() || seq !== createSeq) return
        const shouldError = snapshot.state === undefined || (listeners.size > 0 && activeReference === undefined)
        publish({
          ...snapshot,
          status: shouldError ? 'error' : snapshot.status,
          pendingAction: false,
          error: formatError(error),
        })
      } finally {
        if (inFlightCreate === currentPromise) {
          inFlightCreate = undefined
        }
        resolveTask()
      }
    })()

    return currentPromise
  }

  const observable: HostObservable<VeLabSnapshot> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      if (isDisposed()) return () => {}
      const wasEmpty = listeners.size === 0
      listeners.add(listener)
      if (wasEmpty && inFlightCreate === undefined) {
        if (rootSessionId !== undefined) {
          /* v8 ignore next -- activeTargetSessionId is always initialized alongside rootSessionId */
          const target = activeTargetSessionId ?? rootSessionId
          retainTarget(target, snapshot.state)
          publish({
            ...snapshot,
            activeTargetSessionId: target,
            activeReference,
          })
          void refreshActive()
        } else if (snapshot.status === 'idle') {
          void createSession()
        }
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          clearDebounce()
          inFlight?.abort()
          inFlight = undefined
          releaseActiveReference()
          snapshot = {
            ...snapshot,
            activeReference: undefined,
          }
        }
      }
    },
  }

  return {
    observable,
    createSession,

    selectPerspective(targetSessionId: SessionId): void {
      if (isDisposed() || rootSessionId === undefined) return
      activeTargetSessionId = targetSessionId
      const ref = listeners.size > 0 ? retainTarget(targetSessionId, snapshot.state) : undefined
      if (listeners.size === 0) {
        releaseActiveReference()
      }
      publish({
        ...snapshot,
        activeTargetSessionId: targetSessionId,
        activeReference: ref,
      })
    },

    async refresh(): Promise<void> {
      await refreshActive()
    },

    async updateConfig(patch: VeLabConfigPatch): Promise<void> {
      if (rootSessionId === undefined) return
      await postMutation(rootSessionId, '_ve_lab/config', { sessionId: rootSessionId, ...patch })
    },

    async enqueueManualToolCall(override: VeLabManualToolCallOverride): Promise<void> {
      if (rootSessionId === undefined) return
      await postMutation(rootSessionId, '_ve_lab/manual-tool-call', {
        sessionId: rootSessionId,
        ...(override.targetSessionId !== undefined ? { targetSessionId: override.targetSessionId } : {}),
        toolName: override.toolName,
        args: override.args,
        ...(override.triggerTurn !== undefined ? { triggerTurn: override.triggerTurn } : {}),
      })
    },

    async resetSession(): Promise<void> {
      if (rootSessionId === undefined) return
      await postMutation(rootSessionId, '_ve_lab/reset', { sessionId: rootSessionId })
    },

    dispose(): void {
      if (isDisposed()) return
      disposed = true
      createSeq += 1
      mutationSeq += 1
      inFlightCreate = undefined
      clearDebounce()
      inFlight?.abort()
      inFlight = undefined
      releaseActiveReference()
      listeners.clear()
      rootSessionId = undefined
      activeTargetSessionId = undefined
      snapshot = INITIAL_SNAPSHOT
    },
  }
}
