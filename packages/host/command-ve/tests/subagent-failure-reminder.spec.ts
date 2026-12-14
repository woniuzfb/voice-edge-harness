import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { CONTEXT_SUMMARY_MAX_CHARS, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { assignVeSessionRole, recordFallbackVeSessionRoleEvent } from '../src/session-role.ts'
import {
  buildSubagentFailureReminderMessage,
  installSubagentFailureReminder,
  isMonitoredSubagentTool,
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

  ctx.plugin(SessionStore)
  ctx.on('session/event', (session, event) => {
    recordFallbackVeSessionRoleEvent(session, event)
  })
  installSubagentFailureReminder(ctx)
  await new Promise(resolve => setImmediate(resolve))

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
      createUserMessage({ content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } }),
    ]
    const baseDecision: PreStepDecision = options.baseDecision ?? {
      kind: 'enter',
      messages: [...initialMessages],
    }
    const controller = new AbortController()
    const payload = {
      agent: { session: options.session } as Agent,
      messages: initialMessages,
      turn: options.turn ?? 1,
      step: options.step ?? 2,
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

  return { ctx, sessions, emit, emitToolResult, runPreStep }
}

function makeSubagentSettledMessage(
  stopReason: string,
  options: { readonly senderSessionId?: string; readonly summary?: string; readonly text?: string } = {},
): UserMessage {
  const source = {
    kind: 'subagent-settled',
    form: 'notice',
    ...(options.summary !== undefined ? { summary: options.summary } : {}),
    stopReason,
    ...(options.senderSessionId !== undefined ? { senderSessionId: options.senderSessionId } : {}),
  } as UserMessage['source']
  return createUserMessage({
    content: options.text !== undefined ? [{ type: 'text', text: options.text }] : [],
    source,
  })
}

function getReminderMessages(decision: PreStepDecision): readonly UserMessage[] {
  if (decision.kind !== 'enter') return []
  return decision.messages.filter(m => m.source.kind === 've-subagent-failure-reminder')
}

function messageText(msg: UserMessage): string {
  return msg.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map(b => b.text)
    .join('\n')
}

describe('subagent-failure-reminder whitebox unit tests', () => {
  it('monitors strictly the 3 allowed subagent tools', () => {
    expect(isMonitoredSubagentTool('subagent')).toBe(true)
    expect(isMonitoredSubagentTool('subagent_fork')).toBe(true)
    expect(isMonitoredSubagentTool('send_message')).toBe(true)
    expect(isMonitoredSubagentTool('wait_agent')).toBe(false)
    expect(isMonitoredSubagentTool('workflow')).toBe(false)
    expect(isMonitoredSubagentTool('interrupt_agent')).toBe(false)
    expect(isMonitoredSubagentTool('list_agents')).toBe(false)
    expect(isMonitoredSubagentTool('list_subagent_models')).toBe(false)
  })

  it('extracts sync error summary via error.message -> content text block -> fallback, and collapses multiline text before bounding summary', async () => {
    const { sessions, emitToolResult, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-wb-extract'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'impl-lead', 'draft-extract')

    // 1. error.message with newlines and long text (> 120 chars)
    const longMultiline = `line1\nline2\t${'x'.repeat(160)}`
    emitToolResult(
      { callId: 'c1', name: 'subagent', agent: { session } },
      { isError: true, error: { message: longMultiline } },
    )
    const d1 = await runPreStep({ session })
    const r1 = getReminderMessages(d1)
    expect(r1).toHaveLength(1)
    const s1 = r1[0]!.source as { readonly form: string; readonly summary: string }
    expect(s1.form).toBe('notice')
    expect(s1.summary).not.toMatch(/[\r\n\t]/u)
    expect(s1.summary.length).toBeLessThanOrEqual(CONTEXT_SUMMARY_MAX_CHARS)
    expect(s1.summary.endsWith('…')).toBe(true)

    // 2. fallback to result.content first non-empty text block
    emitToolResult(
      { callId: 'c2', name: 'subagent_fork', agent: { session } },
      {
        isError: true,
        error: { message: '   ' },
        content: [
          { type: 'text', text: '  \n  ' },
          { type: 'text', text: 'content\nerror\tblock' },
        ],
      },
    )
    const d2 = await runPreStep({ session })
    const r2 = getReminderMessages(d2)
    expect(r2).toHaveLength(1)
    expect(messageText(r2[0]!)).toContain('[subagent_fork] content error block')

    // 3. fallback default message when both error.message and content are empty
    emitToolResult(
      { callId: 'c3', name: 'send_message', agent: { session } },
      { isError: true, content: [] },
    )
    const d3 = await runPreStep({ session })
    const r3 = getReminderMessages(d3)
    expect(r3).toHaveLength(1)
    expect(messageText(r3[0]!)).toContain('[send_message] send_message tool returned an error')
  })

  it('merges simultaneous sync + multiple async subagent-settled(error) items into a single <system-reminder> and ignores completed settlements', async () => {
    const { sessions, emitToolResult, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-wb-merge'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'audit-lead', 'draft-merge')

    emitToolResult(
      { callId: 'c-sync', name: 'send_message', agent: { session } },
      { isError: true, error: { message: 'sync send failed' } },
    )

    const settledErr1 = makeSubagentSettledMessage('error', {
      senderSessionId: 'child-a',
      summary: 'child-a\ncrashed',
    })
    const settledErr2 = makeSubagentSettledMessage('error', {
      senderSessionId: 'child-b',
      text: 'child-b fallback text',
    })
    const settledErr3 = makeSubagentSettledMessage('error', {
      senderSessionId: 'child-c',
    })
    const settledOk = makeSubagentSettledMessage('completed', {
      senderSessionId: 'child-ok',
      summary: 'all good',
    })

    const decision = await runPreStep({
      session,
      messages: [settledErr1, settledErr2, settledErr3, settledOk],
    })
    const reminders = getReminderMessages(decision)
    expect(reminders).toHaveLength(1)
    const text = messageText(reminders[0]!)
    expect(text).toContain('[VE Subagent Failure Redline (audit-lead)]')
    expect(text).toContain('[send_message] sync send failed')
    expect(text).toContain('[subagent-settled:child-a] child-a crashed')
    expect(text).toContain('[subagent-settled:child-b] child-b fallback text')
    expect(text).toContain('[subagent-settled:child-c] subagent "child-c" settled with stopReason="error"')
    expect(text).not.toContain('child-ok')
    expect(text).not.toContain('VE_SUBAGENT_HALT:TRIPPED')
    expect(text).not.toContain('00_subagent_halt_progress.md')
  })

  it('ignores ABORTED and ABORTED_BEFORE_DISPATCH tool errors', async () => {
    const { sessions, emitToolResult, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-wb-abort'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'impl-lead', 'draft-abort')

    for (const code of ['ABORTED', 'ABORTED_BEFORE_DISPATCH']) {
      emitToolResult(
        { callId: `c-${code}`, name: 'subagent', agent: { session } },
        { isError: true, error: { message: 'cancelled', info: { code } } },
      )
      expect(getReminderMessages(await runPreStep({ session }))).toHaveLength(0)
    }
  })

  it('preserves pending reminder on empty-step guard, reject decision, and aborted signal without consuming it', async () => {
    const { sessions, emitToolResult, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-wb-guard'), { meta: { createdAt: 1 } })
    assignVeSessionRole(session, 'impl-lead', 'draft-guard')

    emitToolResult(
      { callId: 'c1', name: 'subagent', agent: { session } },
      { isError: true, error: { message: 'preserved error' } },
    )

    // Empty initial step (step === 1 && decision.messages.length === 0) must NOT wake or consume
    const emptyStep1 = await runPreStep({
      session,
      step: 1,
      messages: [],
      baseDecision: { kind: 'enter', messages: [] },
    })
    expect(emptyStep1).toEqual({ kind: 'enter', messages: [] })

    // Rewritten-to-empty step (messages.length > 0 && decision.messages.length === 0) must NOT wake or consume
    const rewrittenEmpty = await runPreStep({
      session,
      step: 2,
      baseDecision: { kind: 'enter', messages: [] },
    })
    expect(rewrittenEmpty).toEqual({ kind: 'enter', messages: [] })

    // Reject decision must NOT consume
    const rejected = await runPreStep({
      session,
      baseDecision: { kind: 'reject' },
    })
    expect(rejected.kind).toBe('reject')

    // Aborted signal must NOT consume
    const abortCtrl = new AbortController()
    abortCtrl.abort()
    const aborted = await runPreStep({ session, signal: abortCtrl.signal })
    expect(getReminderMessages(aborted)).toHaveLength(0)

    // Real subsequent step in the same turn consumes the preserved pending reminder once
    const realStep = await runPreStep({ session })
    expect(getReminderMessages(realStep)).toHaveLength(1)
    expect(messageText(getReminderMessages(realStep)[0]!)).toContain('preserved error')
    expect(getReminderMessages(await runPreStep({ session }))).toHaveLength(0)
  })

  it('clears unconsumed pending reminder on turn/end, role switch, and session/disposed, and isolates sessions', async () => {
    const { sessions, emit, emitToolResult, runPreStep } = await createReminderHost()
    const sA = sessions.create(SessionId('sess-wb-a'), { meta: { createdAt: 1 } })
    const sB = sessions.create(SessionId('sess-wb-b'), { meta: { createdAt: 2 } })
    assignVeSessionRole(sA, 'impl-lead', 'draft-a')
    assignVeSessionRole(sB, 'audit-lead', 'draft-b')

    // turn/end clears unconsumed pending reminder so it never leaks to the next user turn
    emitToolResult(
      { callId: 'c-turn', name: 'subagent', agent: { session: sA } },
      { isError: true, error: { message: 'stale turn error' } },
    )
    sA.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(getReminderMessages(await runPreStep({ session: sA, turn: 2, step: 1 }))).toHaveLength(0)

    // Cross-session isolation: error on sA never leaks into sB
    emitToolResult(
      { callId: 'c-iso', name: 'subagent', agent: { session: sA } },
      { isError: true, error: { message: 'only on A' } },
    )
    expect(getReminderMessages(await runPreStep({ session: sB }))).toHaveLength(0)

    // Role switch (ve/role-assigned) clears pending reminder
    assignVeSessionRole(sA, 'foreman', 'draft-foreman')
    expect(getReminderMessages(await runPreStep({ session: sA }))).toHaveLength(0)

    // session/disposed clears pending reminder
    emitToolResult(
      { callId: 'c-disp', name: 'subagent', agent: { session: sB } },
      { isError: true, error: { message: 'before dispose' } },
    )
    emit('session/disposed', sB)
    expect(getReminderMessages(await runPreStep({ session: sB }))).toHaveLength(0)

    // Child subagent origin is excluded even if build helper is checked directly
    const child = Session.fromRestore(
      SessionId('sess-wb-child'),
      [],
      { ...sA.header, id: SessionId('sess-wb-child'), origin: 'subagent', parentSession: sA.id },
      SessionLogOffset(0),
      'shared-frozen',
    )
    emitToolResult(
      { callId: 'c-child', name: 'subagent', agent: { session: child } },
      { isError: true, error: { message: 'child err' } },
    )
    expect(getReminderMessages(await runPreStep({ session: child }))).toHaveLength(0)

    const built = buildSubagentFailureReminderMessage('impl-lead', [
      { kind: 'sync', sourceLabel: 'subagent', errorSummary: 'direct\nbuild' },
    ])
    expect(messageText(built)).toContain('[subagent] direct build')
  })
})
