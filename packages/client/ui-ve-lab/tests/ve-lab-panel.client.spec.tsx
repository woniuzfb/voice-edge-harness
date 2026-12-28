// @vitest-environment jsdom
/**
 * Unit and component tests for `@deepseek-ai/dsh-client-ui-ve-lab`:
 * - Node half no-op entrypoint (`src/index.ts`)
 * - 8-locale dictionary parity without disk/sidecar terminology (`src/client/locales.ts`)
 * - Root-scoped viewing store (`src/client/ve-lab-store.ts`)
 * - React-free data source, zero ordinary-session polling, and symmetric
 *   `SessionReference` retention/release (`src/client/ve-lab-source.ts`)
 * - Five-share UI components (`VeLabNavIcon`, `VeLabConversationHost`, `VeLabPage`, `VeLabPanel`)
 * - Standalone `main` + `sidebar.panellist` plugin registration and HMR disposal (`src/client/index.ts`)
 */
import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  ISessions,
  SessionBinding,
  SessionListState,
  SessionReference,
  SessionRetainOptions,
  SessionTarget,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationViewsProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { apply as applyNode } from '../src/index.ts'
import { apply as applyClient, inject as clientInject } from '../src/client/index.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh } from '../src/client/locales.ts'
import { createVeLabSource, type VeLabFetch } from '../src/client/ve-lab-source.ts'
import { createVeLabStore } from '../src/client/ve-lab-store.ts'
import {
  ChatOnlyView,
  TrajectoryOnlyView,
  VeLabConversationHost,
  type VeLabConversationHostProps,
} from '../src/client/VeLabConversationHost.tsx'
import { VeLabNavIcon } from '../src/client/VeLabNavIcon.tsx'
import { VeLabPage, type VeLabPageInjected, type VeLabPageProps } from '../src/client/VeLabPage.tsx'
import { VeLabPanel, type VeLabPanelProps } from '../src/client/VeLabPanel.tsx'
import type { VeLabSnapshot, VeLabStatePayload } from '../src/client/types.ts'

const ROOT_SESSION_ID = 've-lab-root-1' as SessionId
const ROOT_SESSION_ID_2 = 've-lab-root-2' as SessionId
const SUBAGENT_SESSION_ID = 've-lab-sub-1' as SessionId
const NORMAL_SESSION_ID = 'ordinary-session-1' as SessionId

function makeState(overrides: Partial<VeLabStatePayload> = {}): VeLabStatePayload {
  return {
    sessionId: ROOT_SESSION_ID,
    role: 'audit-lead',
    sliceId: 'L08',
    currentNodeId: 'audit_reviewing',
    currentStage: 'reviewing',
    round: 1,
    reworkBatch: 0,
    activeHalt: null,
    verdict: 'IDLE',
    paused: false,
    stepBudget: 0,
    seed: 1,
    faults: {
      skip_review_before_advance: false,
      disable_gate: false,
      strip_reminder: false,
      interrupt_pending_intent: false,
      subagent_leak: false,
    },
    missingChecks: [],
    availableSlices: [
      { id: 'L01', role: 'foreman', title: 'Foreman intake', startNodeId: 'foreman_intake' },
      { id: 'L08', role: 'audit-lead', title: 'Audit reviewing', startNodeId: 'audit_reviewing' },
      { id: 'L15', role: 'impl-lead', title: 'Impl executing', startNodeId: 'impl_executing' },
    ],
    subagents: [
      {
        sessionId: SUBAGENT_SESSION_ID,
        parentSessionId: ROOT_SESSION_ID,
        role: 'reviewer-a',
        isSeeded: false,
        delegationDepth: 1,
        status: 'idle',
      },
    ],
    manualQueue: [],
    findings: [],
    eventCount: 4,
    pendingIntent: false,
    diagnosticsJson: JSON.stringify({ sessionId: ROOT_SESSION_ID, verdict: 'IDLE', findings: [] }, null, 2),
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<VeLabSnapshot> = {}): VeLabSnapshot {
  return {
    status: 'ready',
    rootSessionId: ROOT_SESSION_ID,
    activeTargetSessionId: ROOT_SESSION_ID,
    activeReference: undefined,
    state: makeState(),
    error: undefined,
    pendingAction: false,
    ...overrides,
  }
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

interface RetainedRecord {
  readonly target: SessionTarget
  readonly options: SessionRetainOptions
  readonly reference: SessionReference
  readonly release: ReturnType<typeof vi.fn<() => void>>
  readonly emitSession: () => void
}

function createFakeSessions() {
  const listListeners = new Set<() => void>()
  const bindings = new Map<string, SessionBinding>()
  const sessionEmitters = new Map<string, () => void>()
  const retained: RetainedRecord[] = []

  const listState: SessionListState = {
    ids: [NORMAL_SESSION_ID],
    byId: {},
    phase: 'ready',
    projectionsBySession: {},
  }

  function ensureBinding(sessionId: SessionId): { binding: SessionBinding; emit: () => void } {
    const existing = bindings.get(sessionId)
    const existingEmit = sessionEmitters.get(sessionId)
    if (existing !== undefined && existingEmit !== undefined) {
      return { binding: existing, emit: existingEmit }
    }
    const listeners = new Set<() => void>()
    const sessionFace = {
      sessionId,
      getSnapshot: () => ({ openState: 'open' }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const binding = {
      sessionId,
      session: sessionFace,
    } as SessionBinding
    const emit = (): void => {
      for (const listener of listeners) listener()
    }
    bindings.set(sessionId, binding)
    sessionEmitters.set(sessionId, emit)
    return { binding, emit }
  }

  const retainMock = vi.fn((target: SessionTarget, options: SessionRetainOptions): SessionReference => {
    const sessionId = typeof target === 'string' ? target : target.childSessionId
    const { binding, emit } = ensureBinding(sessionId)
    const release = vi.fn<() => void>()
    const reference: SessionReference = {
      sessionId,
      binding,
      ready: Promise.resolve(binding),
      release,
      [Symbol.dispose]: release,
    }
    retained.push({ target, options, reference, release, emitSession: emit })
    return reference
  })

  function emitList(): void {
    for (const listener of listListeners) listener()
  }

  const sessions = {
    list: {
      getSnapshot: () => listState,
      subscribe: (listener: () => void) => {
        listListeners.add(listener)
        return () => { listListeners.delete(listener) }
      },
    },
    binding: (id: SessionId) => bindings.get(id),
    retain: retainMock,
  } as never as ISessions

  return {
    sessions,
    listListeners,
    retained,
    retainMock,
    emitList,
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ui-ve-lab node half, locales, and store', () => {
  it('exports a no-op node apply, symmetric 8-locale dictionaries without sidecar terms, and root-scoped view store', () => {
    expect(() => { applyNode() }).not.toThrow()
    const baseKeys = Object.keys(zh).sort()
    const expectedPlaceholder = '{"reviewer_id":"reviewer_a","verdict":"PASS","summary":"Reviewed"}'
    expect(zh['manual.argsPlaceholder']).toBe(expectedPlaceholder)
    expect(JSON.stringify(zh).toLowerCase()).not.toContain('sidecar')
    expect(JSON.stringify(en).toLowerCase()).not.toContain('sidecar')
    for (const dict of [en, ja, es, fr, de, ru, pt]) {
      expect(Object.keys(dict).sort()).toEqual(baseKeys)
      expect(dict['manual.argsPlaceholder']).toBe(expectedPlaceholder)
    }

    const store = createVeLabStore().create()
    expect(store.getSnapshot().view).toBe('chat')
    store.actions.setView('trajectory')
    expect(store.getSnapshot().view).toBe('trajectory')
    store.actions.setView('chat')
    expect(store.getSnapshot().view).toBe('chat')
  })
})

describe('createVeLabSource', () => {
  it('issues zero _ve_lab requests before subscribe and auto-creates once on first subscribe', async () => {
    const fake = createFakeSessions()
    const fetchMock = vi.fn<VeLabFetch>().mockResolvedValueOnce(
      makeJsonResponse({ sessionId: ROOT_SESSION_ID, state: makeState() }),
    )

    const source = createVeLabSource(fake.sessions, { fetch: fetchMock, debounceMs: 25 })
    expect(fake.listListeners.size).toBe(0)
    expect(source.observable.getSnapshot().status).toBe('idle')

    fake.emitList()
    await source.refresh()
    await source.updateConfig({ paused: true })
    await source.enqueueManualToolCall({ toolName: 've_submit_review', args: {} })
    await source.resetSession()
    source.selectPerspective(NORMAL_SESSION_ID)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(fake.retainMock).not.toHaveBeenCalled()

    // First subscribe from idle auto-triggers one default POST _ve_lab/sessions.
    const unsub = source.observable.subscribe(() => {})
    expect(source.observable.getSnapshot().status).toBe('loading')
    await vi.waitFor(() => {
      expect(source.observable.getSnapshot().status).toBe('ready')
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      '_ve_lab/sessions',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    )
    expect(fake.retainMock).toHaveBeenCalledWith(ROOT_SESSION_ID, { source: 'veLab', allowUnlisted: true })

    unsub()
    source.dispose()
  })

  it('deduplicates StrictMode remounts, skips refreshActive during in-flight replace, and avoids error retry loops', async () => {
    const fake = createFakeSessions()
    let resolveInitial!: (res: Response) => void
    let resolveReplace!: (res: Response) => void
    let resolveRetry!: (res: Response) => void
    const fetchMock = vi.fn<VeLabFetch>()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveInitial = resolve }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveReplace = resolve }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveRetry = resolve }))

    const source = createVeLabSource(fake.sessions, { fetch: fetchMock, debounceMs: 25 })

    // StrictMode double mount: subscribe -> unsubscribe -> subscribe while in-flight.
    const unsub1 = source.observable.subscribe(() => {})
    expect(fetchMock).toHaveBeenCalledTimes(1)
    unsub1()
    const unsub2 = source.observable.subscribe(() => {})
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fake.retainMock).not.toHaveBeenCalled()

    resolveInitial(makeJsonResponse({ sessionId: ROOT_SESSION_ID, state: makeState() }))
    await vi.waitFor(() => {
      expect(source.observable.getSnapshot().status).toBe('ready')
    })
    expect(fake.retainMock).toHaveBeenCalledTimes(1)

    // In-flight replaceSessionId while navigating away and returning:
    // must skip refreshActive on old rootSessionId; failure with no activeReference enters error state.
    const pendingReplace = source.createSession({ role: 'foreman' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    unsub2()
    expect(fake.retained[0]?.release).toHaveBeenCalledTimes(1)
    const unsub3 = source.observable.subscribe(() => {})
    expect(fetchMock).toHaveBeenCalledTimes(2)

    resolveReplace(makeJsonResponse({}, 500))
    await pendingReplace
    expect(source.observable.getSnapshot().status).toBe('error')
    expect(source.observable.getSnapshot().error).toBe('HTTP 500')

    // Re-subscribing after a failed initial create (rootSessionId === undefined, status === 'error')
    // must not auto-retry in a loop.
    const errFetch = vi.fn<VeLabFetch>()
      .mockResolvedValueOnce(makeJsonResponse({}, 503))
      .mockResolvedValueOnce(makeJsonResponse({ sessionId: ROOT_SESSION_ID, state: makeState() }))
    const errSource = createVeLabSource(fake.sessions, { fetch: errFetch, debounceMs: 25 })
    const errUnsub1 = errSource.observable.subscribe(() => {})
    await vi.waitFor(() => {
      expect(errSource.observable.getSnapshot().status).toBe('error')
    })
    expect(errFetch).toHaveBeenCalledTimes(1)
    errUnsub1()
    const errUnsub2 = errSource.observable.subscribe(() => {})
    expect(errFetch).toHaveBeenCalledTimes(1)
    const manualRetry = errSource.createSession()
    expect(errSource.observable.getSnapshot().status).toBe('loading')
    await manualRetry
    expect(errSource.observable.getSnapshot().status).toBe('ready')
    errUnsub2()
    errSource.dispose()

    // Explicit Retry (createSession) after failed replace transitions from error -> loading immediately.
    const retryPromise = source.createSession()
    expect(source.observable.getSnapshot().status).toBe('loading')
    resolveRetry(makeJsonResponse({
      sessionId: ROOT_SESSION_ID_2,
      state: makeState({ sessionId: ROOT_SESSION_ID_2 }),
    }))
    await retryPromise
    expect(source.observable.getSnapshot().status).toBe('ready')
    expect(source.observable.getSnapshot().rootSessionId).toBe(ROOT_SESSION_ID_2)

    unsub3()
    source.dispose()
  })

  it('creates sessions, retains with allowUnlisted, switches perspectives & slices with symmetric release, and parses locked payload', async () => {
    vi.useFakeTimers()
    const fake = createFakeSessions()
    const fetchMock = vi.fn<VeLabFetch>()
      // 1. POST _ve_lab/sessions (root 1)
      .mockResolvedValueOnce(makeJsonResponse({
        sessionId: ROOT_SESSION_ID,
        state: {
          sessionId: ROOT_SESSION_ID,
          role: 'audit-lead',
          sliceId: 'L08',
          currentNodeId: 'audit_reviewing',
          currentStage: 'reviewing',
          round: 2,
          reworkBatch: 1,
          activeHalt: null,
          verdict: 'FAIL_INVARIANT',
          paused: true,
          stepBudget: 1,
          seed: 42,
          faults: {
            skip_review_before_advance: true,
            disable_gate: true,
            subagent_leak: true,
          },
          missingChecks: ['required_reviews:dual_review'],
          availableSlices: [
            { id: 'L01', role: 'foreman', title: 'Foreman intake', startNodeId: 'foreman_intake', description: 'Entry' },
            { id: 'L08', role: 'audit-lead', title: 'Audit reviewing', startNodeId: 'audit_reviewing' },
          ],
          subagents: [
            {
              sessionId: SUBAGENT_SESSION_ID,
              parentSessionId: ROOT_SESSION_ID,
              role: 'reviewer-a',
              isSeeded: true,
              delegationDepth: 1,
              status: 'running',
            },
          ],
          manualQueue: [
            { toolName: 'subagent_fork', args: { prompt: 'review' }, targetSessionId: ROOT_SESSION_ID, triggerTurn: true },
            { name: 've_advance_stage', arguments: 'not-a-record' },
            'ignored',
          ],
          seq: 12,
          pendingIntent: { intentId: 'intent-1', recovered: false },
        },
        diagnostics: {
          findings: [
            {
              seq: 7,
              actor: 'host-gate',
              invariant_id: 'INV_GATE_ENFORCEMENT',
              expected: 'blocked',
              actual: 'advanced',
              plan_anchor: 'P4.1',
              minimal_repro_events: [{ seq: 7 }],
            },
          ],
        },
      }))
      // 2. Debounced GET _ve_lab/state triggered by retained session binding
      .mockResolvedValueOnce(makeJsonResponse({
        state: {
          sessionId: ROOT_SESSION_ID,
          role: 'audit-lead',
          sliceId: 'L08',
          currentNodeId: 'audit_reviewing',
          currentStage: 'reviewing',
          verdict: 'RUNNING',
          subagents: [
            {
              sessionId: SUBAGENT_SESSION_ID,
              parentSessionId: ROOT_SESSION_ID,
              role: 'reviewer-a',
              isSeeded: true,
              delegationDepth: 1,
              status: 'idle',
            },
          ],
        },
      }))
      // 3. POST _ve_lab/sessions (switch slice -> root 2 with replaceSessionId)
      .mockResolvedValueOnce(makeJsonResponse({
        sessionId: ROOT_SESSION_ID_2,
        state: {
          sessionId: ROOT_SESSION_ID_2,
          role: 'foreman',
          sliceId: 'L01',
          currentNodeId: 'foreman_intake',
          currentStage: 'intake',
          verdict: 'IDLE',
          subagents: [],
        },
      }))
      // 4. Re-subscribe GET _ve_lab/state
      .mockResolvedValueOnce(makeJsonResponse({
        state: {
          sessionId: ROOT_SESSION_ID_2,
          role: 'foreman',
          sliceId: 'L01',
          currentNodeId: 'foreman_intake',
          currentStage: 'intake',
          verdict: 'PASS',
        },
      }))

    const source = createVeLabSource(fake.sessions, { fetch: fetchMock, debounceMs: 50 })
    const initialCreate = source.createSession({ role: 'audit-lead', sliceId: 'L08', seed: 42 })
    const unsub = source.observable.subscribe(() => {})
    await initialCreate
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '_ve_lab/sessions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ role: 'audit-lead', sliceId: 'L08', seed: 42 }),
      }),
    )
    expect(fake.retainMock).toHaveBeenCalledWith(ROOT_SESSION_ID, { source: 'veLab', allowUnlisted: true })

    const snap = source.observable.getSnapshot()
    expect(snap.status).toBe('ready')
    expect(snap.activeReference?.sessionId).toBe(ROOT_SESSION_ID)
    expect(snap.state?.faults.subagent_leak).toBe(true)
    expect(snap.state?.missingChecks).toEqual(['required_reviews:dual_review'])
    expect(snap.state?.availableSlices).toHaveLength(2)
    expect(snap.state?.subagents).toHaveLength(1)
    expect(snap.state?.manualQueue).toHaveLength(2)
    expect(snap.state?.manualQueue[0]?.toolName).toBe('subagent_fork')
    expect(snap.state?.findings).toHaveLength(1)

    // Switch perspective to subagent -> retains SubagentAddress and releases root reference symmetrically.
    source.selectPerspective(SUBAGENT_SESSION_ID)
    expect(fake.retainMock).toHaveBeenLastCalledWith(
      { parentSessionId: ROOT_SESSION_ID, childSessionId: SUBAGENT_SESSION_ID, mode: 'continuable' },
      { source: 'veLab', allowUnlisted: true },
    )
    expect(fake.retained[0]?.release).toHaveBeenCalledTimes(1)
    expect(source.observable.getSnapshot().activeTargetSessionId).toBe(SUBAGENT_SESSION_ID)

    // Retained session emission schedules a debounced GET _ve_lab/state.
    fake.retained[1]?.emitSession()
    await vi.advanceTimersByTimeAsync(50)
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `_ve_lab/state?sessionId=${encodeURIComponent(ROOT_SESSION_ID)}`,
      expect.objectContaining({ method: 'GET' }),
    )

    // Switch slice -> sends replaceSessionId and releases previous subagent reference.
    await source.createSession({ role: 'foreman', sliceId: 'L01', startNodeId: 'foreman_intake' })
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '_ve_lab/sessions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          role: 'foreman',
          sliceId: 'L01',
          startNodeId: 'foreman_intake',
          replaceSessionId: ROOT_SESSION_ID,
        }),
      }),
    )
    expect(fake.retained[1]?.release).toHaveBeenCalledTimes(1)
    expect(source.observable.getSnapshot().rootSessionId).toBe(ROOT_SESSION_ID_2)

    // Unmounting last subscriber releases the active reference symmetrically; re-subscribing re-retains.
    unsub()
    expect(fake.retained[2]?.release).toHaveBeenCalledTimes(1)
    expect(source.observable.getSnapshot().activeReference).toBeUndefined()

    const unsub2 = source.observable.subscribe(() => {})
    await vi.runOnlyPendingTimersAsync()
    expect(fake.retained).toHaveLength(4)
    expect(source.observable.getSnapshot().state?.verdict).toBe('PASS')

    // Dispose releases the active reference symmetrically and ignores further calls.
    source.dispose()
    expect(fake.retained[3]?.release).toHaveBeenCalledTimes(1)
    source.dispose()
    unsub2()
  })

  it('sends step: true, 5 faults, manual-tool-call with targetSessionId/triggerTurn, handles errors, and keeps isDisposed guards', async () => {
    const fake = createFakeSessions()
    const fetchMock = vi.fn<VeLabFetch>()
      // 1. createSession
      .mockResolvedValueOnce(makeJsonResponse({
        sessionId: ROOT_SESSION_ID,
        state: makeState(),
      }))
      // 2. updateConfig (returns { state } directly)
      .mockResolvedValueOnce(makeJsonResponse({
        state: makeState({ paused: true, stepBudget: 1, faults: { ...makeState().faults, subagent_leak: true } }),
      }))
      // 3. enqueueManualToolCall (returns { ok: true } -> triggers follow-up refresh)
      .mockResolvedValueOnce(makeJsonResponse({ ok: true }))
      // 4. follow-up GET _ve_lab/state
      .mockResolvedValueOnce(makeJsonResponse({
        state: makeState({ manualQueue: [{ toolName: 'subagent_fork', args: { prompt: 'x' } }] }),
      }))
      // 5. resetSession (drops subagent -> reconciles back to root)
      .mockResolvedValueOnce(makeJsonResponse({
        state: makeState({ subagents: [], eventCount: 0 }),
      }))
      // 6. HTTP 500 on POST
      .mockResolvedValueOnce(makeJsonResponse({}, 500))
      // 7. Non-Error rejection on POST
      .mockRejectedValueOnce('network-down')
      // 8. HTTP 403 on GET
      .mockResolvedValueOnce(makeJsonResponse({}, 403))
      // 9. AbortError on GET
      .mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }))

    const source = createVeLabSource(fake.sessions, { fetch: fetchMock })
    await source.createSession({ role: 'audit-lead' })
    source.selectPerspective(SUBAGENT_SESSION_ID)

    await source.updateConfig({ paused: true, step: true, stepBudget: 1, faults: { subagent_leak: true } })
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '_ve_lab/config',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          sessionId: ROOT_SESSION_ID,
          paused: true,
          step: true,
          stepBudget: 1,
          faults: { subagent_leak: true },
        }),
      }),
    )
    expect(source.observable.getSnapshot().state?.faults.subagent_leak).toBe(true)

    await source.enqueueManualToolCall({
      toolName: 'subagent_fork',
      args: { prompt: 'x' },
      targetSessionId: SUBAGENT_SESSION_ID,
      triggerTurn: true,
    })
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '_ve_lab/manual-tool-call',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          sessionId: ROOT_SESSION_ID,
          targetSessionId: SUBAGENT_SESSION_ID,
          toolName: 'subagent_fork',
          args: { prompt: 'x' },
          triggerTurn: true,
        }),
      }),
    )

    await source.resetSession()
    expect(source.observable.getSnapshot().activeTargetSessionId).toBe(ROOT_SESSION_ID)
    expect(source.observable.getSnapshot().state?.eventCount).toBe(0)

    await source.updateConfig({ paused: false })
    expect(source.observable.getSnapshot().error).toBe('HTTP 500')

    await source.resetSession()
    expect(source.observable.getSnapshot().error).toBe('network-down')

    await source.refresh()
    expect(source.observable.getSnapshot().status).toBe('error')
    expect(source.observable.getSnapshot().error).toBe('HTTP 403')

    await source.refresh()
    expect(source.observable.getSnapshot().error).toBe('HTTP 403')

    // Mid-flight dispose suppresses post-await publication.
    let resolveCreate!: (res: Response) => void
    const deferredFetch = vi.fn<VeLabFetch>(() => new Promise<Response>((resolve) => { resolveCreate = resolve }))
    const midSource = createVeLabSource(fake.sessions, { fetch: deferredFetch })
    const pending = midSource.createSession({ role: 'foreman' })
    midSource.dispose()
    resolveCreate(makeJsonResponse({ sessionId: ROOT_SESSION_ID, state: makeState() }))
    await pending
    expect(midSource.observable.getSnapshot().rootSessionId).toBeUndefined()

    // Missing sessionId surfaces error cleanly.
    const badSource = createVeLabSource(fake.sessions, {
      fetch: vi.fn<VeLabFetch>().mockResolvedValueOnce(makeJsonResponse({ ok: true })),
    })
    await badSource.createSession()
    expect(badSource.observable.getSnapshot().status).toBe('error')
    badSource.dispose()

    source.dispose()
  })

  it('does not retain references while unmounted and discards stale concurrent createSession and postMutation responses', async () => {
    const fake = createFakeSessions()
    let resolveFirstCreate!: (res: Response) => void
    let resolveSecondCreate!: (res: Response) => void
    let resolveFirstMutation!: (res: Response) => void
    let resolveSecondMutation!: (res: Response) => void
    const fetchMock = vi.fn<VeLabFetch>()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirstCreate = resolve }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSecondCreate = resolve }))
      .mockResolvedValueOnce(makeJsonResponse({ state: makeState({ sessionId: 'lab-second' }) }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirstMutation = resolve }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSecondMutation = resolve }))

    const source = createVeLabSource(fake.sessions, { fetch: fetchMock })

    // Unmounted concurrent createSession calls: stale first response is discarded and
    // no SessionReference is retained while listeners.size === 0.
    const firstCreate = source.createSession({ role: 'audit-lead' })
    const secondCreate = source.createSession({ role: 'foreman' })
    resolveSecondCreate(makeJsonResponse({
      sessionId: 'lab-second',
      state: makeState({ sessionId: 'lab-second', role: 'foreman' }),
    }))
    await secondCreate
    resolveFirstCreate(makeJsonResponse({
      sessionId: 'lab-first',
      state: makeState({ sessionId: 'lab-first', role: 'audit-lead' }),
    }))
    await firstCreate

    expect(source.observable.getSnapshot().rootSessionId).toBe('lab-second')
    expect(source.observable.getSnapshot().activeReference).toBeUndefined()
    expect(fake.retainMock).not.toHaveBeenCalled()

    // Mounting subscribes and retains the cached target symmetrically.
    const unsubscribe = source.observable.subscribe(() => {})
    expect(fake.retainMock).toHaveBeenCalledTimes(1)
    expect(source.observable.getSnapshot().activeReference?.sessionId).toBe('lab-second')

    // Concurrent out-of-order postMutation responses: stale first mutation is ignored.
    const firstMut = source.updateConfig({ paused: true })
    const secondMut = source.updateConfig({ paused: false })
    resolveSecondMutation(makeJsonResponse({
      ok: true,
      state: makeState({ sessionId: 'lab-second', paused: false }),
    }))
    await secondMut
    resolveFirstMutation(makeJsonResponse({
      ok: true,
      state: makeState({ sessionId: 'lab-second', paused: true }),
    }))
    await firstMut

    expect(source.observable.getSnapshot().state?.paused).toBe(false)

    unsubscribe()
    expect(fake.retained[0]?.release).toHaveBeenCalledTimes(1)
    source.dispose()
  })

  it('covers parser fallbacks, debounce reset, superseded refreshes, fallback binding, and post-dispose calls', async () => {
    vi.useFakeTimers()
    const fake = createFakeSessions()
    let resolveSlowRefresh!: (res: Response) => void
    let rejectStaleMutation!: (err: unknown) => void
    let rejectStaleCreate!: (err: unknown) => void
    const fetchMock = vi.fn<VeLabFetch>()
      // 1. createSession with nested state.sessionId, unknown role/verdict, invalid list items, recentEvents, diagnosticsJson
      .mockResolvedValueOnce(makeJsonResponse({
        state: {
          sessionId: ROOT_SESSION_ID,
          role: 'unknown-role',
          verdict: 'UNKNOWN',
          activeHalt: 'HALTED',
          missingChecks: [123, '', 'check-1'],
          availableSlices: ['bad', { id: '' }, { id: 'L99', role: 'foreman' }],
          subagents: ['bad', { sessionId: '' }, { sessionId: SUBAGENT_SESSION_ID, parentSessionId: '' }],
          manualQueue: [{ args: {} }, { name: 've_run_verification', arguments: { target: 'all' } }],
          findings: ['bad', { seq: 1, actor: 'a', invariant_id: 'INV', expected: 'e', actual: 'a', plan_anchor: 'p' }],
          recentEvents: [{}, {}],
          diagnosticsJson: '{"custom":true}',
        },
      }))
      // 2. Slow refresh superseded by a newer refresh
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSlowRefresh = resolve }))
      // 3. Newer refresh succeeds with flat payload (no nested `state`)
      .mockResolvedValueOnce(makeJsonResponse({ sessionId: ROOT_SESSION_ID, eventCount: 9 }))
      // 4. Refresh with non-record JSON (null) falls back cleanly
      .mockResolvedValueOnce(makeJsonResponse(null))
      // 5. Stale mutation rejected after a newer createSession fails while mounted (activeReference !== undefined -> keeps status)
      .mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { rejectStaleMutation = reject }))
      // 6. Mounted createSession fails with HTTP 500 -> keeps status 'ready' since activeReference is still defined
      .mockResolvedValueOnce(makeJsonResponse({}, 500))
      // 7. Stale createSession rejected after dispose
      .mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { rejectStaleCreate = reject }))

    // Force sessions.binding() to return undefined once to cover fallback to reference.binding.session
    vi.spyOn(fake.sessions, 'binding').mockReturnValueOnce(undefined)
    const source = createVeLabSource(fake.sessions, { fetch: fetchMock, debounceMs: 40 })
    const initialCreate = source.createSession()
    const unsubA = source.observable.subscribe(() => {})
    const unsubB = source.observable.subscribe(() => {})
    await initialCreate

    const snap = source.observable.getSnapshot()
    expect(snap.state?.role).toBe('audit-lead')
    expect(snap.state?.verdict).toBe('IDLE')
    expect(snap.state?.missingChecks).toEqual(['check-1'])
    expect(snap.state?.availableSlices).toHaveLength(1)
    expect(snap.state?.subagents).toHaveLength(1)
    expect(snap.state?.findings).toHaveLength(1)
    expect(snap.state?.eventCount).toBe(2)
    expect(snap.state?.diagnosticsJson).toBe('{"custom":true}')

    // Select unknown perspective (not in subagents with parentSessionId) -> buildTarget falls back to targetId.
    source.selectPerspective('unknown-target' as SessionId)
    expect(fake.retainMock).toHaveBeenLastCalledWith('unknown-target', { source: 'veLab', allowUnlisted: true })

    // Unsubscribing one of two listeners keeps activeReference alive.
    unsubB()
    expect(source.observable.getSnapshot().activeReference).toBeDefined()

    // Two rapid emissions reset the pending debounce timer (clearDebounce branch).
    fake.retained[1]?.emitSession()
    fake.retained[1]?.emitSession()

    // Superseded refreshActive: first slow refresh resolves after second refresh finishes.
    const slowRefresh = source.refresh()
    const fastRefresh = source.refresh()
    await fastRefresh
    resolveSlowRefresh(makeJsonResponse({ state: makeState({ eventCount: 99 }) }))
    await slowRefresh
    expect(source.observable.getSnapshot().state?.eventCount).toBe(9)

    // Non-record JSON payload on refresh falls back cleanly.
    await source.refresh()
    expect(source.observable.getSnapshot().state?.sessionId).toBe(ROOT_SESSION_ID)

    // Stale mutation rejection ignored after createSession; mounted createSession failure keeps status 'ready'.
    const staleMut = source.updateConfig({ paused: true })
    const failedCreate = source.createSession({ role: 'foreman' })
    await failedCreate
    rejectStaleMutation(new Error('stale-mut-error'))
    await staleMut
    expect(source.observable.getSnapshot().status).toBe('ready')
    expect(source.observable.getSnapshot().error).toBe('HTTP 500')

    // Stale createSession rejection ignored after dispose, and post-dispose calls are no-ops.
    const disposedCreate = source.createSession()
    source.dispose()
    rejectStaleCreate(new Error('after-dispose'))
    await disposedCreate
    await source.createSession()
    const noopUnsub = source.observable.subscribe(() => {})
    noopUnsub()
    unsubA()

    // Non-record JSON response on createSession surfaces missing sessionId error.
    const nullSource = createVeLabSource(fake.sessions, {
      fetch: vi.fn<VeLabFetch>().mockResolvedValueOnce(makeJsonResponse(null)),
    })
    await nullSource.createSession()
    expect(nullSource.observable.getSnapshot().status).toBe('error')
    nullSource.dispose()
  })
})

describe('VeLabNavIcon, VeLabConversationHost, VeLabPage, and VeLabPanel', () => {
  function staticObservable<T>(value: T) {
    return {
      getSnapshot: () => value,
      subscribe: () => () => {},
    }
  }

  function renderPanel(snapshot: VeLabSnapshot, overrides: Partial<VeLabPanelProps> = {}) {
    const onCreateSession = vi.fn(async () => {})
    const onSelectPerspective = vi.fn()
    const onRefresh = vi.fn(async () => {})
    const onUpdateConfig = vi.fn(async () => {})
    const onEnqueueManualToolCall = vi.fn(async () => {})
    const onResetSession = vi.fn(async () => {})
    const t = makeTranslate(en)
    const view = render(
      <VeLabPanel
        snapshot={snapshot}
        onCreateSession={overrides.onCreateSession ?? onCreateSession}
        onSelectPerspective={overrides.onSelectPerspective ?? onSelectPerspective}
        onRefresh={overrides.onRefresh ?? onRefresh}
        onUpdateConfig={overrides.onUpdateConfig ?? onUpdateConfig}
        onEnqueueManualToolCall={overrides.onEnqueueManualToolCall ?? onEnqueueManualToolCall}
        onResetSession={overrides.onResetSession ?? onResetSession}
        t={t}
      />,
    )
    return {
      ...view,
      onCreateSession,
      onSelectPerspective,
      onRefresh,
      onUpdateConfig,
      onEnqueueManualToolCall,
      onResetSession,
    }
  }

  it('renders VeLabNavIcon and VeLabConversationHost with ChatOnlyView and TrajectoryOnlyView', () => {
    const icon = render(<VeLabNavIcon {...({ size: 16, active: false } as never as Parameters<typeof VeLabNavIcon>[0])} />)
    expect(icon.container.querySelector('svg')).toBeTruthy()
    cleanup()

    const renderSlot = vi.fn(() => <span>slot-rendered</span>)
    render(<ChatOnlyView {...({ renderSlot } as never as ConversationViewsProps)} />)
    expect(renderSlot).toHaveBeenCalledWith('conversation.session', { view: 'chat' })
    cleanup()

    renderSlot.mockClear()
    render(<TrajectoryOnlyView {...({ renderSlot } as never as ConversationViewsProps)} />)
    expect(renderSlot).toHaveBeenCalledWith('conversation.session', { view: 'trajectory' })
    cleanup()

    const renderFactorySlot = vi.fn(
      (_name: string, _input: unknown, _options?: { readonly slots?: unknown }) => <div>factory-rendered</div>,
    )
    const openSessionProps: Partial<VeLabConversationHostProps> = {
      view: 'trajectory',
      useSession: bindSnapshotSelector(staticObservable({
        openState: 'open',
      } as never)),
      renderFactorySlot: renderFactorySlot as never,
    }
    const { container, rerender } = render(<VeLabConversationHost {...(openSessionProps as VeLabConversationHostProps)} />)
    expect(container.querySelector('[data-ve-lab-open-state="open"]')).toBeTruthy()
    expect(renderFactorySlot).toHaveBeenCalledWith(
      'conversation.content',
      { variant: 'embedded', phase: 'active', hero: false, hideModelSelector: true },
      { slots: { views: TrajectoryOnlyView } },
    )
    const firstTrajectoryOptions = renderFactorySlot.mock.calls[0]?.[2]
    rerender(<VeLabConversationHost {...(openSessionProps as VeLabConversationHostProps)} />)
    const secondTrajectoryOptions = renderFactorySlot.mock.calls[1]?.[2]
    expect(secondTrajectoryOptions).toBe(firstTrajectoryOptions)
    expect(secondTrajectoryOptions?.slots).toBe(firstTrajectoryOptions?.slots)

    renderFactorySlot.mockClear()
    const loadingChatProps: Partial<VeLabConversationHostProps> = {
      view: 'chat',
      useSession: bindSnapshotSelector(staticObservable({
        openState: 'loading',
      } as never)),
      renderFactorySlot: renderFactorySlot as never,
    }
    rerender(<VeLabConversationHost {...(loadingChatProps as VeLabConversationHostProps)} />)
    expect(container.querySelector('[data-ve-lab-open-state="loading"]')).toBeTruthy()
    expect(renderFactorySlot).toHaveBeenCalledWith(
      'conversation.content',
      { variant: 'embedded', phase: 'settling', hero: false, hideModelSelector: true },
      { slots: { views: ChatOnlyView } },
    )
    const firstChatOptions = renderFactorySlot.mock.calls[0]?.[2]
    rerender(<VeLabConversationHost {...(loadingChatProps as VeLabConversationHostProps)} />)
    const secondChatOptions = renderFactorySlot.mock.calls[1]?.[2]
    expect(secondChatOptions).toBe(firstChatOptions)
    expect(secondChatOptions?.slots).toBe(firstChatOptions?.slots)
  })

  it('renders VeLabPage loading and error retry states without launcher card, embeds SessionProvider, and switches Chat/Trajectory view', () => {
    const t = makeTranslate(en)
    const store = createVeLabStore().create()
    const onCreateSession = vi.fn(async () => {})
    const renderSlot = vi.fn((_name: string, owner: { view: string }) => <div data-view={owner.view} />)
    const SessionProvider = vi.fn(({ children }: { session: SessionReference; children?: ReactNode }) => <>{children}</>)

    const baseProps: Partial<VeLabPageProps> = {
      useStore: bindSnapshotSelector(store),
      actions: store.actions,
      SessionProvider: SessionProvider as never,
      renderSlot: renderSlot as never,
      onCreateSession,
      onSelectPerspective: vi.fn(),
      onRefresh: vi.fn(async () => {}),
      onUpdateConfig: vi.fn(async () => {}),
      onEnqueueManualToolCall: vi.fn(async () => {}),
      onResetSession: vi.fn(async () => {}),
      t,
    }

    // Idle / loading states render centered loading status with zero launcher card.
    const idleView = render(
      <VeLabPage
        {...({
          ...baseProps,
          useLabState: bindSnapshotSelector(staticObservable(makeSnapshot({
            status: 'idle',
            rootSessionId: undefined,
            activeTargetSessionId: undefined,
            activeReference: undefined,
            state: undefined,
          }))),
        } as VeLabPageProps)}
      />,
    )
    expect(idleView.container.querySelector('[data-ve-lab-launcher]')).toBeNull()
    expect(screen.getAllByText('Loading VE Lab state…')).toHaveLength(2)
    cleanup()

    // Error state renders centered alert + Retry button in both conversation pane and side rail.
    const errorView = render(
      <VeLabPage
        {...({
          ...baseProps,
          useLabState: bindSnapshotSelector(staticObservable(makeSnapshot({
            status: 'error',
            rootSessionId: undefined,
            activeTargetSessionId: undefined,
            activeReference: undefined,
            state: undefined,
            error: 'HTTP 503',
          }))),
        } as VeLabPageProps)}
      />,
    )
    expect(errorView.container.querySelector('[data-ve-lab-launcher]')).toBeNull()
    const retryButtons = screen.getAllByRole('button', { name: 'Retry' })
    expect(retryButtons).toHaveLength(2)
    fireEvent.click(retryButtons[0]!)
    fireEvent.click(retryButtons[1]!)
    expect(onCreateSession).toHaveBeenCalledTimes(2)
    expect(onCreateSession).toHaveBeenNthCalledWith(1)
    expect(onCreateSession).toHaveBeenNthCalledWith(2)
    cleanup()

    const fakeRef = { sessionId: ROOT_SESSION_ID } as SessionReference
    const activeProps: Partial<VeLabPageProps> = {
      ...baseProps,
      useLabState: bindSnapshotSelector(staticObservable(makeSnapshot({ activeReference: fakeRef }))),
    }
    const { rerender } = render(<VeLabPage {...(activeProps as VeLabPageProps)} />)
    expect(SessionProvider).toHaveBeenCalledWith(expect.objectContaining({ session: fakeRef }), {})
    expect(renderSlot).toHaveBeenCalledWith('ve-lab.conversation', { view: 'chat' })

    fireEvent.click(screen.getByRole('button', { name: 'Trajectory' }))
    rerender(<VeLabPage {...(activeProps as VeLabPageProps)} />)
    expect(renderSlot).toHaveBeenLastCalledWith('ve-lab.conversation', { view: 'trajectory' })

    fireEvent.click(screen.getByRole('button', { name: 'Chat' }))
    rerender(<VeLabPage {...(activeProps as VeLabPageProps)} />)
    expect(renderSlot).toHaveBeenLastCalledWith('ve-lab.conversation', { view: 'chat' })
  })

  it('renders VeLabPanel controls, 5 fault switches, missingChecks, perspectives, manual subagent_fork, copy, and two-step reset', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const state = makeState({
      verdict: 'FAIL_INVARIANT',
      paused: false,
      activeHalt: 'GATE_BLOCKED',
      pendingIntent: true,
      missingChecks: ['required_artifacts:plan'],
      manualQueue: [{ toolName: 've_submit_review', args: { verdict: 'pass' } }],
      findings: [{
        seq: 5,
        actor: 'audit-lead',
        invariant_id: 'INV_GATE_ENFORCEMENT',
        expected: 'STAGE_GATE_MISSING_REVIEW',
        actual: 'advanced_without_review',
        plan_anchor: 'P4.1',
      }],
    })
    const {
      onCreateSession,
      onSelectPerspective,
      onRefresh,
      onUpdateConfig,
      onEnqueueManualToolCall,
      onResetSession,
    } = renderPanel(makeSnapshot({ state, error: 'HTTP 500' }))

    expect(screen.getByText('L08 · audit_reviewing')).toBeTruthy()
    expect(screen.getByText('FAIL_INVARIANT')).toBeTruthy()
    expect(screen.getByText('Active halt: GATE_BLOCKED')).toBeTruthy()
    expect(screen.getByText('required_artifacts:plan')).toBeTruthy()
    expect(screen.getByText('PENDING intent awaiting recovery')).toBeTruthy()

    // Switch role & perspective.
    fireEvent.click(screen.getByRole('button', { name: 'Impl lead' }))
    expect(onCreateSession).toHaveBeenCalledWith({ role: 'impl-lead' })
    fireEvent.click(screen.getByRole('button', { name: /Subagent · reviewer-a/ }))
    expect(onSelectPerspective).toHaveBeenCalledWith(SUBAGENT_SESSION_ID)

    // Refresh, Pause, Step.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(onUpdateConfig).toHaveBeenCalledWith({ paused: true })
    fireEvent.click(screen.getByRole('button', { name: 'Step' }))
    expect(onUpdateConfig).toHaveBeenCalledWith({ paused: true, step: true, stepBudget: 1 })

    // 5th fault toggle: subagent_leak.
    fireEvent.click(screen.getByRole('switch', { name: 'Subagent orchestration leak' }))
    expect(onUpdateConfig).toHaveBeenCalledWith({ faults: { subagent_leak: true } })

    // Manual composer with subagent_fork & invalid/valid JSON.
    const toolSelect = screen.getByLabelText('Tool name')
    fireEvent.click(toolSelect)
    fireEvent.click(screen.getByRole('menuitem', { name: 'subagent_fork' }))
    const argsBox = screen.getByLabelText('Arguments (JSON)')
    fireEvent.change(argsBox, { target: { value: '{broken' } })
    fireEvent.click(screen.getByRole('button', { name: 'Queue tool call' }))
    expect(screen.getByText('Arguments must be a valid JSON object.')).toBeTruthy()

    fireEvent.change(argsBox, { target: { value: '{"prompt":"check"}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Queue tool call' }))
    expect(onEnqueueManualToolCall).toHaveBeenCalledWith({
      toolName: 'subagent_fork',
      args: { prompt: 'check' },
      targetSessionId: ROOT_SESSION_ID,
      triggerTurn: true,
    })

    // Copy diagnostics.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics.json' }))
    })
    expect(writeText).toHaveBeenCalledWith(state.diagnosticsJson)
    expect(screen.getByRole('button', { name: 'Copied diagnostics.json' })).toBeTruthy()

    // Two-step in-memory reset.
    fireEvent.click(screen.getByRole('button', { name: 'Reset lab state' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onResetSession).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Reset lab state' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reset' }))
    expect(onResetSession).toHaveBeenCalledTimes(1)
  })

  it('covers VeLabPanel paused/PASS/RUNNING verdicts, slice/tool menus, root perspective, seeded/unnamed subagent, and copy failure', async () => {
    const writeText = vi.fn(async () => { throw new Error('clipboard-denied') })
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const pausedState = makeState({
      verdict: 'PASS',
      paused: true,
      sliceId: 'CUSTOM_SLICE',
      subagents: [
        {
          sessionId: SUBAGENT_SESSION_ID,
          parentSessionId: ROOT_SESSION_ID,
          isSeeded: true,
          delegationDepth: 2,
          status: 'idle',
        },
      ],
    })
    const {
      rerender,
      onCreateSession,
      onSelectPerspective,
      onRefresh,
      onUpdateConfig,
      onEnqueueManualToolCall,
    } = renderPanel(makeSnapshot({
      state: pausedState,
      activeTargetSessionId: undefined,
      pendingAction: true,
      error: 'action-boom',
    }))

    expect(screen.getByText('PASS')).toBeTruthy()
    expect(screen.getByText('Paused at step gate')).toBeTruthy()
    expect(screen.getByText('Refreshing…')).toBeTruthy()
    expect(screen.getByText(`Subagent · ${SUBAGENT_SESSION_ID}`)).toBeTruthy()
    expect(screen.getByText('Forked (seeded)')).toBeTruthy()

    // Error banner Retry button calls onRefresh.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    // Re-render with pendingAction: false and RUNNING verdict to exercise Resume, menus, root perspective, and non-object JSON.
    const runningState = makeState({ verdict: 'RUNNING', paused: true })
    rerender(
      <VeLabPanel
        snapshot={makeSnapshot({
          state: runningState,
          activeTargetSessionId: undefined,
          pendingAction: false,
        })}
        onCreateSession={onCreateSession}
        onSelectPerspective={onSelectPerspective}
        onRefresh={onRefresh}
        onUpdateConfig={onUpdateConfig}
        onEnqueueManualToolCall={onEnqueueManualToolCall}
        onResetSession={vi.fn(async () => {})}
        t={makeTranslate(en)}
      />,
    )
    expect(screen.getByText('Running')).toBeTruthy()

    // Resume button.
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    expect(onUpdateConfig).toHaveBeenCalledWith({ paused: false })

    // Root perspective click.
    fireEvent.click(screen.getByRole('button', { name: /Lead \(Audit lead\)/ }))
    expect(onSelectPerspective).toHaveBeenCalledWith(ROOT_SESSION_ID)

    // Slice menu open -> close (Escape) -> reopen -> select slice.
    const sliceBtn = screen.getByLabelText('Scenario slice')
    fireEvent.click(sliceBtn)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(sliceBtn)
    fireEvent.click(screen.getByRole('menuitem', { name: /L01 \(foreman\)/ }))
    expect(onCreateSession).toHaveBeenCalledWith({
      sliceId: 'L01',
      role: 'foreman',
      startNodeId: 'foreman_intake',
    })

    // Tool menu open -> close (Escape).
    const toolBtn = screen.getByLabelText('Tool name')
    fireEvent.click(toolBtn)
    fireEvent.keyDown(document, { key: 'Escape' })

    // Non-object JSON array triggers inline error; valid JSON without activeTargetSessionId omits targetSessionId.
    const argsBox = screen.getByLabelText('Arguments (JSON)')
    fireEvent.change(argsBox, { target: { value: '[1,2]' } })
    fireEvent.click(screen.getByRole('button', { name: 'Queue tool call' }))
    expect(screen.getByText('Arguments must be a valid JSON object.')).toBeTruthy()
    fireEvent.change(argsBox, { target: { value: '{"ok":true}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Queue tool call' }))
    expect(onEnqueueManualToolCall).toHaveBeenCalledWith({
      toolName: 've_submit_review',
      args: { ok: true },
      triggerTurn: true,
    })

    // Clipboard write failure surfaces Copy failed.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics.json' }))
    })
    expect(screen.getByRole('button', { name: 'Copy failed' })).toBeTruthy()
  })
})

describe('ui-ve-lab client plugin apply and HMR disposal', () => {
  it('registers sidebar.panellist, main(ve-lab), and ve-lab.conversation without any legacy right-sidebar or header utility slots', async () => {
    expect(clientInject).toEqual(['slots', 'locale', 'sessions'])

    const fake = createFakeSessions()
    const disposers: (() => void)[] = []
    const slotRegistrations: Array<{
      name: string
      id?: string
      key?: string
      order?: number
      label?: () => string
      children?: Record<string, unknown>
      inject?: () => unknown
    }> = []
    const registerLocale = vi.fn(() => vi.fn())
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      makeJsonResponse({ sessionId: ROOT_SESSION_ID, state: makeState() }),
    )

    const ctx = {
      effect: vi.fn((fn: () => (() => void) | undefined) => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return () => {}
      }),
      locale: {
        register: registerLocale,
        bind: () => makeTranslate(en),
      },
      sessions: fake.sessions,
      slots: {
        inject: vi.fn((_slotName: string, factory: () => () => void) => factory()),
        register: vi.fn((meta: {
          name: string
          id?: string
          key?: string
          order?: number
          label?: () => string
          children?: Record<string, unknown>
          inject?: () => unknown
        }) => {
          slotRegistrations.push(meta)
          return vi.fn()
        }),
      },
    }

    applyClient(ctx as never)

    expect(registerLocale).toHaveBeenCalledWith(NS, { zh, en, ja, es, fr, de, ru, pt })
    expect(slotRegistrations.map(item => item.name)).toEqual([
      'sidebar.panellist',
      'main',
      've-lab.conversation',
    ])
    expect(slotRegistrations[0]?.id).toBe('ve-lab')
    expect(slotRegistrations[0]?.order).toBe(20)
    expect(slotRegistrations[0]?.label?.()).toBe(en.panelTitle)
    expect(slotRegistrations[1]?.key).toBe('ve-lab')
    expect(slotRegistrations[1]?.children).toEqual({
      've-lab.conversation': { kind: 'single', scope: 'session' },
    })

    // Ordinary sessions receive zero _ve_lab/state fetches after plugin apply.
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(fake.listListeners.size).toBe(0)

    // Exercise main panel injected callbacks while mounted and verify HMR dispose releases retained SessionReference.
    const mainInject = (slotRegistrations[1]?.inject as () => VeLabPageInjected)()
    const unsubMounted = mainInject.hooks.labState.subscribe(() => {})
    await vi.waitFor(() => {
      expect(mainInject.hooks.labState.getSnapshot().status).toBe('ready')
    })
    expect(fake.retained).toHaveLength(1)
    await mainInject.onCreateSession({ role: 'audit-lead' })
    expect(fake.retained).toHaveLength(1)
    await mainInject.onRefresh()
    await mainInject.onUpdateConfig({ paused: true, step: true })
    await mainInject.onEnqueueManualToolCall({ toolName: 've_submit_review', args: {} })
    await mainInject.onResetSession()
    mainInject.onSelectPerspective(ROOT_SESSION_ID)

    for (const dispose of disposers) dispose()
    unsubMounted()
    expect(fake.retained[0]?.release).toHaveBeenCalledTimes(1)
  })
})
