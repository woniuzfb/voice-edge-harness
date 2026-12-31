import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry, { type ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as CommandVePlugin from '../src/index.ts'
import { buildLegacyForbiddenTermsRegex, REVIEW_PROTOCOL_INVARIANTS } from '../src/review-protocol-ssot.ts'
import {
  applyVeSessionRoleEvent,
  assignVeSessionRole,
  buildVeRoleSystemPromptSection,
  EMPTY_VE_SESSION_ROLE_STATE,
  getVeSessionRoleState,
  registerFallbackVeRoleProjectionHandle,
  registerVeRoleProjectionHandle,
  veRoleProjectionDefinition,
  veSessionRoleStateSchema,
  type VeSessionRoleState,
} from '../src/session-role.ts'

let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
})

async function assembleSystemPromptText(ctx: Context, session: Session): Promise<string> {
  const systemPrompt = ctx.get('systemPrompt') as SystemPrompt
  const agent: Agent = { session, status: 'idle', options: {} } as never
  const assembly = await systemPrompt.assemble({ agent })
  return assembly.sections.map(section => section.text).filter(text => text.length > 0).join('\n\n')
}

async function runPreStep(
  ctx: Context,
  session: Session,
  messages: UserMessage[],
): Promise<PreStepDecision> {
  const agent: Agent = { session, status: 'idle', options: {} } as never
  const baseDecision: PreStepDecision = { kind: 'enter', messages: [...messages] }
  return ctx.waterfall(
    'agent/pre-step',
    {
      agent,
      messages,
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: { provider: 'mock', model: 'mock' },
    },
    async () => baseDecision,
  )
}

describe('VE session-role projection & System Prompt runtime redline guard (Oracle 1, 2, 3, 6)', () => {
  it('builds compact, non-conflicting System Prompt redline sections for all 3 VE roles', () => {
    const conflictPatterns: readonly RegExp[] = [
      /除非[^\n]{0,20}(?:人类|用户)[^\n]{0,12}授权/u,
      /即使获得人类[^\n]{0,12}授权/u,
      /without explicit human authorization/iu,
    ]

    const foreman = buildVeRoleSystemPromptSection('foreman')
    expect(foreman).toContain('[VE Foreman Runtime Redlines]')
    expect(foreman).toContain('Foreman is strictly read-only on production source, tests, and non-VE repository files across all turns.')
    expect(foreman).toContain('NEVER modify production source or test code')
    expect(foreman).toContain('NEVER run tests')
    expect(foreman).toContain('spawn/start Team Lead')
    expect(foreman).toContain('.memory/ve/prompts/')
    expect(foreman).toContain('CONSTITUTION.md')
    expect(foreman).toContain('versions/v(NNN+1).md')
    expect(foreman).toContain('ve_check_draft')
    expect(foreman).toContain('.memory/ve/lessons/03-lessons.md')
    expect(foreman).toContain('STARTUP MANDATORY GATE')
    expect(foreman).toContain('03-lessons.stats.json')
    expect(foreman).toContain('ve_check_artifacts')
    expect(foreman).toContain('10 KiB')
    expect(foreman).toContain('/ve review')
    expect(foreman).toContain('/ve run audit <draft_id> --max-rounds 3')
    expect(foreman).toContain('/ve run audit <draft_id> --read-only')
    expect(foreman).toContain('/ve freeze <draft_id>')
    expect(foreman).toContain('/ve run impl <draft_id>')
    expect(foreman).toContain('standalone fenced code blocks')

    expect(foreman).toContain('NEVER self-investigate root causes, write your own implementation solution into the draft')
    expect(foreman).toContain('NEVER alter the Audit Team / externally confirmed draft body to generate a new draft')
    expect(foreman).toContain('unless the user explicitly approves')
    expect(foreman).toContain('Gate 1 compliance: replace or remove all real template placeholders')
    expect(foreman).toContain('\\<...>')

    const auditLead = buildVeRoleSystemPromptSection('audit-lead')
    expect(auditLead).toContain('[VE Audit Team Lead Runtime Redlines]')
    expect(auditLead).toContain('anti-recursion')
    expect(auditLead).toContain('NEVER self-investigate root causes without delegating to subagents in either regular audit or rework phases')
    expect(auditLead).toContain('pre-run non-mutating read-only baseline verification commands')
    expect(auditLead).toContain('NOT_RUN_SIDE_EFFECT')
    expect(auditLead).toContain('NEVER write `state.json -> open_blockers` or halt to ask the user')
    expect(auditLead).toContain('read_only_report')
    expect(auditLead).toContain('pending_global_backprop.jsonl')
    expect(auditLead).toContain('.memory/ve/lessons/roles/audit-lead/')
    expect(auditLead).toContain('Initial Review (初审) vs. Re-review (复审)')
    expect(auditLead).toContain('2 brand-new mutually disjoint reviewers')
    expect(auditLead).not.toMatch(buildLegacyForbiddenTermsRegex())
    expect(auditLead).toContain('--max-rounds N')
    expect(auditLead).toContain('NEVER hand back `FIX_BEFORE_FREEZE` while `round < max_rounds`')
    expect(auditLead).toContain('NEVER halt or write `open_blockers` to ask the user about whitelist/gate conflicts')
    expect(auditLead).not.toContain('human_architecture_decision')
    expect(auditLead).toContain('Gate 1 compliance: fill or remove all real template placeholders')
    expect(auditLead).toContain('completed historical `reviews/*.json`')
    expect(auditLead).toContain('Tool-call-level Pass 1 / Pass 2 physical separation (STRICT)')
    expect(auditLead).toContain('initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer\'s single Pass 1 Focus')
    expect(auditLead).toContain('STRICTLY FORBIDDEN to merge, append, embed, or preview Pass 2 (swapped-focus) instructions inside the Pass 1 `subagent` prompt')
    expect(auditLead).toContain('First collect BOTH reviewers\' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms, recommended `30_000` ms), THEN regardless of whether Pass 1 found defects, concurrently call `send_message` to the same two reviewers to dispatch Pass 2')
    expect(auditLead).toContain('Pass 3 mandatory bidirectional concurrent cross-examination (STRICT)')
    expect(auditLead).toContain('concurrently call `send_message` to BOTH reviewer A and reviewer B')
    expect(auditLead).toContain('STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking')
    expect(auditLead).toContain('STARTUP MANDATORY GATE')
    expect(auditLead).not.toMatch(/before closure/iu)
    expect(auditLead).toContain('/tmp/')
    expect(auditLead).toContain('NEVER use `file://`')
    expect(auditLead).toContain('10 KiB')
    expect(auditLead).toContain('fenced code blocks')

    const implLead = buildVeRoleSystemPromptSection('impl-lead')
    expect(implLead).toContain('[VE Implementation Team Lead Runtime Redlines]')
    expect(implLead).toContain('Permanently read-only')
    expect(implLead).toContain('no authorization exception')
    expect(implLead).toContain('scoped Worker')
    expect(implLead).toContain('Balance Worker count and wall-clock time (minimize Worker count, maximize time utilization)')
    expect(implLead).toContain('keep strongly dependent, small-scope, or simple tasks in a single Worker (NEVER force-split into multi-wave serial Workers)')
    expect(implLead).toContain('ALWAYS parallelize extra-long or independent disjoint-scope tasks across multiple Workers')
    expect(implLead).not.toContain('Minimize Worker count along true independent parallel boundaries')
    expect(implLead).not.toContain('regular stages 2/3/5')
    expect(implLead).not.toContain('prefer returning to original Worker')
    expect(implLead).toContain('Stage 3')
    expect(implLead).toContain('Tool-call-level Pass 1 / Pass 2 physical separation (STRICT')
    expect(implLead).toContain('initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer\'s single Pass 1 Focus')
    expect(implLead).toContain('STRICTLY FORBIDDEN to merge, append, embed, or preview Pass 2 (swapped-focus) instructions inside the Pass 1 `subagent` prompt')
    expect(implLead).toContain('First collect BOTH reviewers\' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms, recommended `30_000` ms), THEN regardless of whether Pass 1 found defects, concurrently call `send_message` to the same two reviewers to dispatch Pass 2')
    expect(implLead).toContain('Pass 3 mandatory bidirectional concurrent cross-examination (STRICT')
    expect(implLead).toContain('concurrently call `send_message` to BOTH reviewer A and reviewer B')
    expect(implLead).toContain('STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking')
    expect(implLead).toContain('NEVER self-investigate root causes without delegating to subagents across all regular workflow and rework phases')
    expect(implLead).toContain('rework root causes')
    expect(implLead).toContain('ve_check_artifacts(run_id, stage)')
    expect(implLead).toContain('stage_gates')
    expect(implLead).toContain('dual_reviews')
    expect(implLead).toContain('07_post_finalize_rework_r<k>.md')
    expect(implLead).toContain('STARTUP MANDATORY GATE')
    expect(implLead).toContain('/tmp/')
    expect(implLead).toContain('NEVER use `file://`')
    expect(implLead).toContain('10 KiB')
    expect(implLead).toContain('new_proposal_ids: []')
    expect(implLead).toContain('fenced code blocks')

    for (const text of [foreman, auditLead, implLead]) {
      for (const pattern of conflictPatterns) {
        expect(text).not.toMatch(pattern)
      }
    }
  })

  it('folds all 3 roles in applyVeSessionRoleEvent and validates state schema', () => {
    const initial = EMPTY_VE_SESSION_ROLE_STATE
    expect(veSessionRoleStateSchema.parse(initial)).toEqual({ role: null })

    const unrelated = applyVeSessionRoleEvent(initial, {
      seq: SessionSeq(1),
      time: 1,
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }),
    })
    expect(Object.is(unrelated, initial)).toBe(true)

    const assignedForeman = applyVeSessionRoleEvent(initial, {
      seq: SessionSeq(2),
      time: 2,
      type: 've/role-assigned',
      data: { role: 'foreman', assignedAt: '2026-12-08T00:00:00.000Z' },
    })
    expect(assignedForeman).toEqual({
      role: 'foreman',
      assignedAt: '2026-12-08T00:00:00.000Z',
    })
    expect(veSessionRoleStateSchema.parse(assignedForeman)).toEqual(assignedForeman)

    const assignedAudit = applyVeSessionRoleEvent(assignedForeman, {
      seq: SessionSeq(3),
      time: 3,
      type: 've/role-assigned',
      data: { role: 'audit-lead', draftId: 'draft-audit-7', assignedAt: '2026-12-08T00:00:30.000Z' },
    })
    expect(assignedAudit).toEqual({
      role: 'audit-lead',
      draftId: 'draft-audit-7',
      assignedAt: '2026-12-08T00:00:30.000Z',
    })
    expect(veSessionRoleStateSchema.parse(assignedAudit)).toEqual(assignedAudit)

    const assignedImpl = applyVeSessionRoleEvent(assignedAudit, {
      seq: SessionSeq(4),
      time: 4,
      type: 've/role-assigned',
      data: { role: 'impl-lead', draftId: 'draft-42', assignedAt: '2026-12-08T00:01:00.000Z' },
    })
    expect(assignedImpl).toEqual({
      role: 'impl-lead',
      draftId: 'draft-42',
      assignedAt: '2026-12-08T00:01:00.000Z',
    })
    expect(veSessionRoleStateSchema.parse(assignedImpl)).toEqual(assignedImpl)

    expect(veRoleProjectionDefinition.init({
      version: 4,
      id: SessionId('ve-init-test'),
      createdAt: 1,
      isSeeded: false,
    }, SessionLogOffset(0))).toEqual(EMPTY_VE_SESSION_ROLE_STATE)
  })

  it('BUG_REPRO (Oracle 1, 2, 3): injects role-specific redlines into System Prompt across all 3 roles, compaction, restore, and user fork while isolating subagents and keeping user messages clean', async () => {
    context = new Context()
    await context.plugin(SessionStore)
    await context.plugin(SessionProjectionRegistry)
    await context.plugin(SystemPrompt)
    await context.plugin(CommandRuntime)
    await context.plugin(CommandVePlugin)

    const sessions = context.get('sessions') as SessionStore
    const userTurn1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })

    // 1. Unassigned plain session -> zero System Prompt injection
    const plainSession = sessions.create(SessionId('ve-plain-session'), { meta: { createdAt: 1 } })
    expect(await assembleSystemPromptText(context, plainSession)).not.toContain('[VE ')

    // 2. Foreman session -> Foreman System Prompt redline injected
    const foremanSession = sessions.create(SessionId('ve-foreman-session'), { meta: { createdAt: 2 } })
    assignVeSessionRole(foremanSession, 'foreman', 'draft-foreman', new Date('2026-12-08T00:00:00.000Z'))
    const foremanPrompt = await assembleSystemPromptText(context, foremanSession)
    expect(foremanPrompt).toContain('[VE Foreman Runtime Redlines]')
    expect(foremanPrompt).not.toContain('[VE Implementation Team Lead Runtime Redlines]')

    // 3. Audit-lead session -> Audit Team Lead System Prompt redline injected
    const auditSession = sessions.create(SessionId('ve-audit-session'), { meta: { createdAt: 3 } })
    assignVeSessionRole(auditSession, 'audit-lead', 'draft-audit', new Date('2026-12-08T00:02:00.000Z'))
    const auditPrompt = await assembleSystemPromptText(context, auditSession)
    expect(auditPrompt).toContain('[VE Audit Team Lead Runtime Redlines]')
    expect(auditPrompt).not.toContain('[VE Foreman Runtime Redlines]')

    // 4. Impl-lead session -> System Prompt redline injected, and agent/pre-step NEVER appends user messages
    const implSession = sessions.create(SessionId('ve-impl-session'), { meta: { createdAt: 4 } })
    expect(await assembleSystemPromptText(context, implSession)).not.toContain('[VE ')

    assignVeSessionRole(implSession, 'impl-lead', 'draft-impl-1', new Date('2026-12-08T00:05:00.000Z'))
    const implPrompt = await assembleSystemPromptText(context, implSession)
    expect(implPrompt).toContain('[VE Implementation Team Lead Runtime Redlines]')
    expect(implPrompt).toContain('Permanently read-only')
    expect(implPrompt).toContain('Strict post-finalize rework sequence')
    expect(implPrompt).toContain('`stage_3`, `stage_5_rework`, and `post_finalize_rework`')
    expect(implPrompt).not.toMatch(buildLegacyForbiddenTermsRegex())
    expect(implPrompt).toContain('`<= 3` round cap')

    // Zero user-message pollution via agent/pre-step on turn=1 step=1
    const preStepDecision = await runPreStep(context, implSession, [userTurn1])
    expect(preStepDecision.kind).toBe('enter')
    if (preStepDecision.kind === 'enter') {
      expect(preStepDecision.messages).toHaveLength(1)
      expect(preStepDecision.messages[0]).toBe(userTurn1)
    }

    // 5. Persists across compaction
    const msgEvent1 = implSession.append('user/message', userTurn1, { surfaceOp: 'append' })
    implSession.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'Compacted prior turns.' }],
        source: { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: msgEvent1.seq, endSeq: msgEvent1.seq },
        sourceEventSeqs: [msgEvent1.seq],
      },
    )
    expect(await assembleSystemPromptText(context, implSession)).toContain('[VE Implementation Team Lead Runtime Redlines]')

    // 6. Persists across Session.fromRestore
    const persistedEvents = implSession.snapshotEvents()
    const restoredSession = Session.fromRestore(
      implSession.id,
      persistedEvents,
      implSession.header,
      SessionLogOffset(0),
      'shared-frozen',
    )
    expect(await assembleSystemPromptText(context, restoredSession)).toContain('[VE Implementation Team Lead Runtime Redlines]')

    // 7. User fork (no origin: 'subagent') retains parent role redline
    const userFork = sessions.fork(implSession, undefined, SessionId('ve-user-fork-session'))
    expect(userFork.header.origin).toBeUndefined()
    expect(await assembleSystemPromptText(context, userFork)).toContain('[VE Implementation Team Lead Runtime Redlines]')

    // 8. Subagent / subagent_fork (origin: 'subagent') NEVER inherits lead redlines even when log carries ve/role-assigned
    const subagentFork = Session.fromRestore(
      SessionId('ve-subagent-fork-session'),
      persistedEvents,
      {
        ...implSession.header,
        id: SessionId('ve-subagent-fork-session'),
        isSeeded: true,
        origin: 'subagent',
        parentSession: implSession.id,
      },
      SessionLogOffset(persistedEvents.length),
      'shared-frozen',
    )
    expect(getVeSessionRoleState(context, subagentFork).role).toBe('impl-lead')
    expect(await assembleSystemPromptText(context, subagentFork)).not.toContain('[VE ')
  })

  it('BUG_REPRO (Oracle 6): preserves role across Session.fromRestore and seeded fork in minimal hosts without sessionProjections', async () => {
    context = new Context()
    await context.plugin(SessionStore)
    await context.plugin(SystemPrompt)
    await context.plugin(CommandRuntime)
    await context.plugin(CommandVePlugin)

    const sessions = context.get('sessions') as SessionStore
    const original = sessions.create(SessionId('ve-minimal-origin'), { meta: { createdAt: 10 } })
    expect(getVeSessionRoleState(context, original)).toEqual({ role: null })

    assignVeSessionRole(original, 'audit-lead', 'draft-min-1', new Date('2026-12-08T01:00:00.000Z'))
    expect(getVeSessionRoleState(context, original)).toEqual({
      role: 'audit-lead',
      draftId: 'draft-min-1',
      assignedAt: '2026-12-08T01:00:00.000Z',
    })

    // 1. Session.fromRestore without sessionProjections service
    const restored = Session.fromRestore(
      SessionId('ve-minimal-restored'),
      original.snapshotEvents(),
      { ...original.header, id: SessionId('ve-minimal-restored') },
      SessionLogOffset(0),
      'shared-frozen',
    )
    expect(getVeSessionRoleState(context, restored)).toEqual({
      role: 'audit-lead',
      draftId: 'draft-min-1',
      assignedAt: '2026-12-08T01:00:00.000Z',
    })
    expect(await assembleSystemPromptText(context, restored)).toContain('[VE Audit Team Lead Runtime Redlines]')

    // 2. Seeded user fork without sessionProjections service
    const forked = sessions.fork(original, undefined, SessionId('ve-minimal-forked'))
    expect(getVeSessionRoleState(context, forked)).toEqual({
      role: 'audit-lead',
      draftId: 'draft-min-1',
      assignedAt: '2026-12-08T01:00:00.000Z',
    })
    expect(await assembleSystemPromptText(context, forked)).toContain('[VE Audit Team Lead Runtime Redlines]')

    // 3. Stale host/fallback handle disposers do not detach newer handles
    const h1: ProjectionHandle<VeSessionRoleState> = {
      stateOf: () => ({ role: 'foreman' }),
      readerFor: () => () => ({ role: 'foreman' }),
      dispose: async () => {},
    }
    const h2: ProjectionHandle<VeSessionRoleState> = {
      stateOf: () => ({ role: 'impl-lead' }),
      readerFor: () => () => ({ role: 'impl-lead' }),
      dispose: async () => {},
    }
    const detachHost1 = registerVeRoleProjectionHandle(context, h1)
    const detachHost2 = registerVeRoleProjectionHandle(context, h2)
    detachHost1()
    expect(getVeSessionRoleState(context, original)).toEqual({ role: 'impl-lead' })
    detachHost2()

    const detachFallback1 = registerFallbackVeRoleProjectionHandle(context, h1)
    const detachFallback2 = registerFallbackVeRoleProjectionHandle(context, h2)
    detachFallback1()
    expect(getVeSessionRoleState(context, original)).toEqual({ role: 'impl-lead' })
    detachFallback2()
  })

  it('BUG_REPRO (Oracle 6): safely handles plugin disposal while async sessionProjections.register is in flight without leaking handles', async () => {
    let resolveRegister: ((handle: ProjectionHandle<VeSessionRoleState>) => void) | undefined
    let rejectRegister: ((error: Error) => void) | undefined
    let registerStarted: (() => void) | undefined

    // Case 1: resolves while plugin disposal is in flight -> handle must not leak onto ctx
    context = new Context()
    await context.plugin(SessionStore)
    await context.plugin(CommandRuntime)
    const started1 = new Promise<void>((resolve) => {
      registerStarted = resolve
    })
    context.provide('sessionProjections', {
      register: () => {
        registerStarted?.()
        return new Promise<ProjectionHandle<VeSessionRoleState>>((resolve) => {
          resolveRegister = resolve
        })
      },
    } as never)

    const sessions = context.get('sessions') as SessionStore
    const session = sessions.create(SessionId('ve-race-session'), { meta: { createdAt: 20 } })
    const fiber = context.plugin(CommandVePlugin)
    await started1
    const disposePromise1 = fiber.dispose()

    const lateHandle: ProjectionHandle<VeSessionRoleState> = {
      stateOf: () => ({ role: 'impl-lead' }),
      readerFor: () => () => ({ role: 'impl-lead' }),
      dispose: async () => {},
    }
    resolveRegister?.(lateHandle)
    await disposePromise1
    expect(getVeSessionRoleState(context, session)).toEqual({ role: null })

    await context.fiber.dispose()

    // Case 2: rejects while plugin disposal is in flight -> unload rejection is cleanly absorbed
    context = new Context()
    await context.plugin(SessionStore)
    await context.plugin(CommandRuntime)
    const started2 = new Promise<void>((resolve) => {
      registerStarted = resolve
    })
    context.provide('sessionProjections', {
      register: () => {
        registerStarted?.()
        return new Promise<ProjectionHandle<VeSessionRoleState>>((_resolve, reject) => {
          rejectRegister = reject
        })
      },
    } as never)

    const fiber2 = context.plugin(CommandVePlugin)
    await started2
    const disposePromise2 = fiber2.dispose()
    rejectRegister?.(new Error('fiber disposed during register'))
    await disposePromise2
  })

  it('BUG_REPRO (2.18.0 Oracles 1, 2, 3, 4): enforces BASIS_STALE §2-§4 carve-out, Audit READY /ve freeze + /ve run impl, wait_agent <= 45_000 ms loop, and Stage 4 ADOPT_A/ADOPT_B unfixed P2 report across role redlines', () => {
    const foreman = buildVeRoleSystemPromptSection('foreman')
    expect(foreman).toContain('BASIS_STALE')
    expect(foreman).toContain('§2–§4')
    expect(foreman).toContain('§0/§1')

    const auditLead = buildVeRoleSystemPromptSection('audit-lead')
    expect(auditLead).toContain('timeout_ms <= 45_000')
    expect(auditLead).toContain('30_000')
    expect(auditLead).toContain('{ timedOut: true }')
    expect(auditLead).toContain('/ve freeze <draft_id>')
    expect(auditLead).toContain('/ve run impl <draft_id>')
    expect(auditLead).toContain('/ve resume <draft_id>')

    const implLead = buildVeRoleSystemPromptSection('impl-lead')
    expect(implLead).toContain('timeout_ms <= 45_000')
    expect(implLead).toContain('30_000')
    expect(implLead).toContain('{ timedOut: true }')
    expect(implLead).toContain('ADOPT_A')
    expect(implLead).toContain('ADOPT_B')
    expect(implLead).toContain('04_compare_team_vs_degraded.md')
    expect(implLead).toContain('06_finalize.md')
  })

  it('BUG_REPRO (2.19.0): enforces terminal-round recheck READY closure (terminal_round_recheck_closed) and mandatory /ve freeze + /ve run impl commands in audit-lead redlines without forbidden phrasing', () => {
    const auditLead = buildVeRoleSystemPromptSection('audit-lead')
    expect(auditLead).toContain('terminal_round_recheck_closed')
    expect(auditLead).toContain('round === max_rounds')
    expect(auditLead).toContain('NEVER downgrade to `FIX_BEFORE_FREEZE` / `max_rounds_reached`')
    expect(auditLead).toContain('NEVER hand back `FIX_BEFORE_FREEZE` while `round < max_rounds`')
    expect(auditLead).toContain('/ve freeze <draft_id>')
    expect(auditLead).toContain('/ve run impl <draft_id>')
    expect(auditLead).not.toMatch(/before closure/iu)
  })

  it('BUG_REPRO & PRESERVATION (2.20.0): removes misleading regular stages 2/3/5 parenthetical from impl-lead redlines while preserving Worker economy', () => {
    const implLead = buildVeRoleSystemPromptSection('impl-lead')
    expect(implLead).not.toContain('regular stages 2/3/5')
    expect(implLead).not.toContain('prefer returning to original Worker')
    expect(implLead).toContain(
      '- Balance Worker count and wall-clock time (minimize Worker count, maximize time utilization): keep strongly dependent, small-scope, or simple tasks in a single Worker (NEVER force-split into multi-wave serial Workers), and ALWAYS parallelize extra-long or independent disjoint-scope tasks across multiple Workers instead of degenerating into a single serial Worker.',
    )
  })

  it('BUG_REPRO & PRESERVATION (2.21.0): enforces dual-objective Worker balance and strict 4-rule post-finalize rework sequence in impl-lead redlines', () => {
    const implLead = buildVeRoleSystemPromptSection('impl-lead')

    // Oracle 1: dual-objective Worker balance + old one-sided phrasing negative sentinel
    expect(implLead).not.toContain('Minimize Worker count along true independent parallel boundaries')
    expect(implLead).toContain('minimize Worker count, maximize time utilization')
    expect(implLead).toContain('keep strongly dependent, small-scope, or simple tasks in a single Worker (NEVER force-split into multi-wave serial Workers)')
    expect(implLead).toContain('ALWAYS parallelize extra-long or independent disjoint-scope tasks across multiple Workers instead of degenerating into a single serial Worker')

    // Oracle 2 (2.1): 100% unguided blind 3-Pass dual review identical to pre-rework (legacy jargon removed)
    expect(implLead).toContain('100% unguided blind 3-Pass dual review with two brand-new mutually disjoint reviewers')
    expect(implLead).not.toMatch(buildLegacyForbiddenTermsRegex())
    expect(implLead).toContain('Milestone A 3-Pass dual blind review')
    expect(implLead).toContain('NEVER disclose fix checklists, change focus, or edit history')
    expect(implLead).toContain('Pass 1 + Swapped-Focus Pass 2 + Pass 3 cross-examination on findings/disagreements, identical to pre-rework')

    // Oracle 3 (2.2): strict pre-gate forbidding premature new blind reviewers + lifecycle write-scope boundary
    expect(implLead).toContain('Write scope boundary — Lead MUST directly write (full-lifecycle VE control-plane artifacts ONLY)')
    expect(implLead).toContain('.memory/architecture/*.md')
    expect(implLead).toContain('NEVER spawn new blind reviewers prematurely')
    expect(implLead).toContain('pre-rework Stage 3 original 2 reviewers diagnose root causes and record omission/error lessons')
    expect(implLead).toContain('ONLY AFTER Milestone A dual blind review completes, route fixes to the pre-rework owning Worker')
    expect(implLead).toContain('have the pre-rework Stage 3 original 2 reviewers re-review and confirm all fixes are closed; (5) ONLY AFTER step (4) confirms closure, launch a 100% unguided blind 3-Pass dual review')

    // Oracle 4 (2.3): upstream defects reconvene Milestone A + separate user-plan copy without overwriting original
    expect(implLead).toContain('defects in the task contract, design ledger/finalized design, engineering blueprint, or user-provided initial plan')
    expect(implLead).toContain('reconvene Milestone A subagents to produce new rework contract/design/blueprint (never overwriting frozen docs)')
    expect(implLead).toContain('save a separate revised copy of the user-provided plan (NEVER overwrite the original)')

    // Oracle 5 (2.4): repeated identically across every rework batch + BUG_REPRO (2.31.0) batch vs per-batch cap
    expect(implLead).toContain('repeated identically across every rework batch')
    expect(implLead).toContain('no total cap on independent user rework batches')
    expect(implLead).toContain('increment `rework_batch` and reset `round` to `1`')
    expect(implLead).toContain('per-batch blind dual-review cap `<= 3` rounds')
    expect(implLead).toContain('never run round 4 within the same batch')

    // PRESERVATION: zero conflicting authorization exception patterns
    expect(implLead).not.toMatch(/without explicit human authorization/iu)
    expect(implLead).not.toMatch(/除非[^\n]{0,20}(?:人类|用户)[^\n]{0,12}授权/u)
    expect(implLead).not.toMatch(/即使获得人类[^\n]{0,12}授权/u)
  })

  it('BUG_REPRO (2.36.0): enforces hard redlines vs. temporary no-touch stratification, SCOPE_CONFLICT escalation, and pre-contract SSOT dependency back-scan in impl-lead redlines', () => {
    expect(REVIEW_PROTOCOL_INVARIANTS.scopeConflictSignal).toBe('SCOPE_CONFLICT')

    const implLead = buildVeRoleSystemPromptSection('impl-lead')
    expect(implLead).toContain('Scope governance — hard redlines vs. temporary `no-touch` & `SCOPE_CONFLICT` escalation')
    expect(implLead).toContain('orthogonal to full-repo gate/test baseline conflicts')
    expect(implLead).toContain('complete fixes supersede inherited temporary `no-touch`')
    expect(implLead).toContain('MUST escalate `SCOPE_CONFLICT` and NEVER silently skip')
    expect(implLead).toContain('issue an explicit Override in an incremental contract to lift outdated `no-touch` and expand `write_scopes`')
    expect(implLead).toContain('halt and ask the user ONLY when touching extreme high-risk boundaries that cannot be unilaterally overridden')
    expect(implLead).toContain('repo-wide SSOT dependency back-scan')
    expect(implLead).not.toMatch(buildLegacyForbiddenTermsRegex())

    // Cross-role negative isolation: foreman and audit-lead MUST NOT inherit impl-lead's SCOPE_CONFLICT redline
    const foreman = buildVeRoleSystemPromptSection('foreman')
    const auditLead = buildVeRoleSystemPromptSection('audit-lead')
    expect(foreman).not.toContain(REVIEW_PROTOCOL_INVARIANTS.scopeConflictSignal)
    expect(auditLead).not.toContain(REVIEW_PROTOCOL_INVARIANTS.scopeConflictSignal)
  })
})
