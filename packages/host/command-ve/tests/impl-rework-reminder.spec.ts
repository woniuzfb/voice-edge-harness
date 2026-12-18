import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { CONTEXT_SUMMARY_MAX_CHARS, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { afterEach, describe, expect, it } from 'vitest'
import * as CommandVePlugin from '../src/index.ts'
import {
  buildImplReworkReminderMessage,
  installImplReworkReminder,
  isVeImplStartupPromptMessage,
  VE_IMPL_REWORK_REMINDER_TEXT,
  VE_IMPL_STARTUP_PROMPT_MARKER,
} from '../src/impl-rework-reminder.ts'
import { assignVeSessionRole, recordFallbackVeSessionRoleEvent } from '../src/session-role.ts'
import {
  installSubagentFailureReminder,
  type MinimalToolExecution,
  type MinimalToolExecutionResult,
} from '../src/subagent-failure-reminder.ts'

type PreStepHandler = (
  ctx: {
    readonly agent: Agent
    readonly messages: readonly UserMessage[]
    readonly turn: number
    readonly step: number
    readonly signal: AbortSignal
  },
  next: () => Promise<PreStepDecision>,
) => Promise<PreStepDecision>

type DynamicEmitContext = Context & { emit(event: string, ...args: unknown[]): void }

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(c => c.fiber.dispose()))
})

async function createReminderHost() {
  const ctx = new Context()
  contexts.push(ctx)
  const preStepHandlers: PreStepHandler[] = []
  const origOn = ctx.on.bind(ctx)
  ctx.on = ((event: string, listener: unknown, options?: { prepend?: boolean }) => {
    if (event === 'agent/pre-step') {
      const handler = listener as PreStepHandler
      if (options?.prepend) {
        preStepHandlers.unshift(handler)
      } else {
        preStepHandlers.push(handler)
      }
      return () => {
        const idx = preStepHandlers.indexOf(handler)
        if (idx >= 0) preStepHandlers.splice(idx, 1)
      }
    }
    return origOn(event as never, listener as never, options as never)
  }) as typeof ctx.on

  await ctx.plugin(SessionStore)
  ctx.on('session/event', (session, event) => {
    recordFallbackVeSessionRoleEvent(session, event)
  })
  // Mirror src/index.ts registration order: subagent-failure-reminder first, then impl-rework-reminder.
  installSubagentFailureReminder(ctx)
  installImplReworkReminder(ctx)

  const sessions = ctx.get('sessions') as SessionStore
  const emit = (event: string, ...args: unknown[]) => {
    ;(ctx as DynamicEmitContext).emit(event, ...args)
  }

  function emitToolResult(exec: MinimalToolExecution, result: MinimalToolExecutionResult): void {
    emit('tools/result', exec, result)
  }

  async function runPreStep(options: {
    readonly session: Session
    readonly messages?: readonly UserMessage[]
    readonly turn?: number
    readonly step?: number
    readonly signal?: AbortSignal
    readonly baseDecision?: PreStepDecision
  }): Promise<PreStepDecision> {
    const initialMessages = options.messages ?? [
      createUserMessage({ content: [{ type: 'text', text: '请返工修复' }], source: { kind: 'user' } }),
    ]
    const baseDecision: PreStepDecision = options.baseDecision ?? {
      kind: 'enter',
      messages: [...initialMessages],
    }
    const controller = new AbortController()
    const payload = {
      agent: { session: options.session } as Agent,
      messages: initialMessages,
      turn: options.turn ?? 2,
      step: options.step ?? 1,
      signal: options.signal ?? controller.signal,
    }
    let idx = 0
    const next = async (): Promise<PreStepDecision> => {
      if (idx < preStepHandlers.length) {
        const current = preStepHandlers[idx++]!
        return current(payload, next)
      }
      return baseDecision
    }
    return next()
  }

  return { ctx, sessions, emitToolResult, runPreStep }
}

function getReworkReminders(decision: PreStepDecision): readonly UserMessage[] {
  if (decision.kind !== 'enter') return []
  return decision.messages.filter(m => m.source.kind === 've-impl-rework-reminder')
}

function makeSubagentSettledMessage(stopReason: string, summary = 'done'): UserMessage {
  const source = {
    kind: 'subagent-settled',
    form: 'notice',
    summary,
    stopReason,
  } as UserMessage['source']
  return createUserMessage({
    content: [{ type: 'text', text: summary }],
    source,
  })
}

describe('impl-rework-reminder', () => {
  it('keeps reminder text compact (<= 1228 UTF-8 bytes) with notice source metadata and never ve-role-redline', () => {
    expect(Buffer.byteLength(VE_IMPL_REWORK_REMINDER_TEXT, 'utf8')).toBeLessThanOrEqual(1228)
    const msg = buildImplReworkReminderMessage()
    expect(msg.source.kind).toBe('ve-impl-rework-reminder')
    expect(msg.source.kind).not.toBe('ve-role-redline')
    if (msg.source.kind === 've-impl-rework-reminder') {
      expect(msg.source.form).toBe('notice')
      expect(msg.source.summary.length).toBeGreaterThan(0)
      expect(msg.source.summary.length).toBeLessThanOrEqual(CONTEXT_SUMMARY_MAX_CHARS)
      expect(msg.source.summary).not.toMatch(/[\r\n]/)
    }
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('<system-reminder>')
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('</system-reminder>')
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('<= 3 rounds')
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('5-step sequence')
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('ve_check_artifacts')
  })

  it('detects startup prompt marker across all text content blocks', () => {
    const singleBlock = createUserMessage({
      content: [{ type: 'text', text: `prefix ${VE_IMPL_STARTUP_PROMPT_MARKER} suffix` }],
      source: { kind: 'user' },
    })
    const multiBlockSecond = createUserMessage({
      content: [
        { type: 'text', text: 'first text block without marker' },
        { type: 'text', text: `second block ${VE_IMPL_STARTUP_PROMPT_MARKER}` },
      ],
      source: { kind: 'user' },
    })
    const normalUser = createUserMessage({
      content: [{ type: 'text', text: '请帮我返工修复这个问题' }],
      source: { kind: 'user' },
    })
    expect(isVeImplStartupPromptMessage(singleBlock)).toBe(true)
    expect(isVeImplStartupPromptMessage(multiBlockSecond)).toBe(true)
    expect(isVeImplStartupPromptMessage(normalUser)).toBe(false)
  })

  it('BUG_REPRO: injects reminder on subsequent user turn (turn > 1, step === 1) and mid-turn steer (step > 1) for top-level impl-lead', async () => {
    const { sessions, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-impl-rework-1'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'impl-lead', 'draft-rework-1')

    // Subsequent turn (turn = 2, step = 1)
    const dTurn2 = await runPreStep({ session, turn: 2, step: 1 })
    expect(dTurn2.kind).toBe('enter')
    expect(getReworkReminders(dTurn2)).toHaveLength(1)

    // Mid-turn steer in turn = 1, step = 2
    const dSteer1 = await runPreStep({ session, turn: 1, step: 2 })
    expect(dSteer1.kind).toBe('enter')
    expect(getReworkReminders(dSteer1)).toHaveLength(1)

    // Mid-turn steer in turn = 3, step = 4
    const dSteer3 = await runPreStep({ session, turn: 3, step: 4 })
    expect(dSteer3.kind).toBe('enter')
    expect(getReworkReminders(dSteer3)).toHaveLength(1)
  })

  it('persists role binding across Session.fromRestore and still injects on subsequent turns', async () => {
    const { sessions, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-impl-restore-1'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'impl-lead', 'draft-restore-1')

    const persistedEvents = session.snapshotEvents()
    const restored = Session.fromRestore(
      SessionId('sess-impl-restore-2'),
      persistedEvents,
      { ...session.header, id: SessionId('sess-impl-restore-2') },
      SessionLogOffset(0),
      'shared-frozen',
    )
    for (const ev of persistedEvents) {
      recordFallbackVeSessionRoleEvent(restored, ev)
    }
    const decision = await runPreStep({ session: restored, turn: 2, step: 1 })
    expect(decision.kind).toBe('enter')
    expect(getReworkReminders(decision)).toHaveLength(1)
  })

  it('does NOT inject on turn=1 step=1, tool-loop steps without user messages, subagent-settled wakeups, or startup prompt messages', async () => {
    const { sessions, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-impl-guards'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'impl-lead', 'draft-guards')

    // 1. turn=1, step=1
    const dFirst = await runPreStep({ session, turn: 1, step: 1 })
    expect(getReworkReminders(dFirst)).toHaveLength(0)

    // 2. Normal tool-loop step with empty decision.messages
    const dEmpty = await runPreStep({ session, turn: 2, step: 2, messages: [] })
    expect(getReworkReminders(dEmpty)).toHaveLength(0)

    // 3. subagent-settled wakeup step without user message
    const dSettled = await runPreStep({
      session,
      turn: 2,
      step: 2,
      messages: [makeSubagentSettledMessage('completed', 'worker done')],
    })
    expect(getReworkReminders(dSettled)).toHaveLength(0)

    // 4. Non-first-turn /ve run impl startup prompt (including marker in 2nd text block)
    const startupMsg = createUserMessage({
      content: [
        { type: 'text', text: 'header' },
        { type: 'text', text: `body\n${VE_IMPL_STARTUP_PROMPT_MARKER}\nfooter` },
      ],
      source: { kind: 'user' },
    })
    const dStartup = await runPreStep({ session, turn: 2, step: 1, messages: [startupMsg] })
    expect(getReworkReminders(dStartup)).toHaveLength(0)
  })

  it('does NOT inject for subagent origin, non-impl-lead roles, unassigned sessions, reject decisions, or aborted signals', async () => {
    const { sessions, runPreStep } = await createReminderHost()

    // Unassigned
    const unassigned = sessions.create(SessionId('sess-unassigned'), { meta: { createdAt: 1 } })
    expect(getReworkReminders(await runPreStep({ session: unassigned, turn: 2, step: 1 }))).toHaveLength(0)

    // Foreman
    const foreman = sessions.create(SessionId('sess-foreman'), { meta: { createdAt: 2 } })
    assignVeSessionRole(foreman, 'foreman', 'draft-f')
    expect(getReworkReminders(await runPreStep({ session: foreman, turn: 2, step: 1 }))).toHaveLength(0)

    // Audit-lead
    const audit = sessions.create(SessionId('sess-audit'), { meta: { createdAt: 3 } })
    assignVeSessionRole(audit, 'audit-lead', 'draft-a')
    expect(getReworkReminders(await runPreStep({ session: audit, turn: 2, step: 1 }))).toHaveLength(0)

    // Subagent origin even if role event exists
    const parent = sessions.create(SessionId('sess-parent-sub'), { meta: { createdAt: 4 } })
    const subagent = Session.fromRestore(
      SessionId('sess-subagent'),
      parent.snapshotEvents(),
      { ...parent.header, id: SessionId('sess-subagent'), origin: 'subagent', parentSession: parent.id },
      SessionLogOffset(0),
      'shared-frozen',
    )
    assignVeSessionRole(subagent, 'impl-lead', 'draft-sub')
    expect(getReworkReminders(await runPreStep({ session: subagent, turn: 2, step: 1 }))).toHaveLength(0)

    // Reject decision
    const impl = sessions.create(SessionId('sess-impl-reject'), { meta: { createdAt: 5 } })
    assignVeSessionRole(impl, 'impl-lead', 'draft-r')
    const dReject = await runPreStep({
      session: impl,
      turn: 2,
      step: 1,
      baseDecision: { kind: 'reject' },
    })
    expect(dReject.kind).toBe('reject')

    // Aborted signal
    const ac = new AbortController()
    ac.abort()
    const dAborted = await runPreStep({ session: impl, turn: 2, step: 1, signal: ac.signal })
    expect(getReworkReminders(dAborted)).toHaveLength(0)
  })

  it('deduplicates idempotently and yields to ve-subagent-failure-reminder halt priority', async () => {
    const { sessions, emitToolResult, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-impl-priority'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'impl-lead', 'draft-prio')

    // Idempotent deduplication when reminder already present
    const existing = buildImplReworkReminderMessage()
    const userMsg = createUserMessage({ content: [{ type: 'text', text: 'rework' }], source: { kind: 'user' } })
    const dDedupe = await runPreStep({ session, turn: 2, step: 1, messages: [userMsg, existing] })
    expect(getReworkReminders(dDedupe)).toHaveLength(1)

    // Yield when a synchronous monitored subagent error triggers ve-subagent-failure-reminder in the same step
    emitToolResult(
      { callId: 'call-fail-1', name: 'subagent', agent: { session } },
      { isError: true, error: { message: 'worker crashed' } },
    )
    const dFail = await runPreStep({ session, turn: 2, step: 2, messages: [userMsg] })
    expect(dFail.kind).toBe('enter')
    if (dFail.kind === 'enter') {
      expect(dFail.messages.some(m => m.source.kind === 've-subagent-failure-reminder')).toBe(true)
      expect(dFail.messages.some(m => m.source.kind === 've-impl-rework-reminder')).toBe(false)
    }

    // Yield when an async subagent-settled error arrives alongside a user steer message
    const dAsyncFail = await runPreStep({
      session,
      turn: 2,
      step: 3,
      messages: [makeSubagentSettledMessage('error', 'async crash'), userMsg],
    })
    expect(dAsyncFail.kind).toBe('enter')
    if (dAsyncFail.kind === 'enter') {
      expect(dAsyncFail.messages.some(m => m.source.kind === 've-subagent-failure-reminder')).toBe(true)
      expect(dAsyncFail.messages.some(m => m.source.kind === 've-impl-rework-reminder')).toBe(false)
    }
  })

  it('integrates via real CommandVePlugin registration: injects on turn > 1 and yields to ve-subagent-failure-reminder on sync/async errors', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(CommandVePlugin)

    const sessions = ctx.get('sessions') as SessionStore
    const session = sessions.create(SessionId('sess-real-plugin-rework'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'impl-lead', 'draft-real-plugin')

    const runWaterfall = async (
      messages: UserMessage[],
      turn: number,
      step: number,
    ): Promise<PreStepDecision> => {
      const agent: Agent = { session, status: 'idle', options: {} } as never
      const baseDecision: PreStepDecision = { kind: 'enter', messages: [...messages] }
      return ctx.waterfall(
        'agent/pre-step',
        {
          agent,
          messages,
          turn,
          step,
          signal: new AbortController().signal,
          modelSelection: { provider: 'mock', model: 'mock' },
        },
        async () => baseDecision,
      )
    }

    const userMsg = createUserMessage({ content: [{ type: 'text', text: '请按反馈返工' }], source: { kind: 'user' } })

    // 1. Subsequent user turn (turn > 1) injects ve-impl-rework-reminder
    const dTurn2 = await runWaterfall([userMsg], 2, 1)
    expect(dTurn2.kind).toBe('enter')
    expect(getReworkReminders(dTurn2)).toHaveLength(1)

    // 2. Sync monitored subagent error triggers ve-subagent-failure-reminder and rework reminder yields
    ;(ctx as DynamicEmitContext).emit(
      'tools/result',
      { callId: 'call-real-fail', name: 'subagent', agent: { session } },
      { isError: true, error: { message: 'real plugin sync failure' } },
    )
    const dSyncFail = await runWaterfall([userMsg], 2, 2)
    expect(dSyncFail.kind).toBe('enter')
    if (dSyncFail.kind === 'enter') {
      expect(dSyncFail.messages.some(m => m.source.kind === 've-subagent-failure-reminder')).toBe(true)
      expect(dSyncFail.messages.some(m => m.source.kind === 've-impl-rework-reminder')).toBe(false)
    }

    // 3. Async subagent-settled error alongside user steer triggers ve-subagent-failure-reminder and rework reminder yields
    const dAsyncFail = await runWaterfall(
      [makeSubagentSettledMessage('error', 'real plugin async failure'), userMsg],
      2,
      3,
    )
    expect(dAsyncFail.kind).toBe('enter')
    if (dAsyncFail.kind === 'enter') {
      expect(dAsyncFail.messages.some(m => m.source.kind === 've-subagent-failure-reminder')).toBe(true)
      expect(dAsyncFail.messages.some(m => m.source.kind === 've-impl-rework-reminder')).toBe(false)
    }
  })
})
