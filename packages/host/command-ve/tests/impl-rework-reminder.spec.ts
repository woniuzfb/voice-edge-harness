import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  hasFinalizedRunForDraft,
  installImplReworkReminder,
  isVeImplStartupPromptMessage,
  resolveMemoryRepoRoot,
  VE_IMPL_REWORK_REMINDER_TEXT,
  VE_IMPL_STARTUP_PROMPT_MARKER,
} from '../src/impl-rework-reminder.ts'
import {
  buildLegacyForbiddenTermsRegex,
  buildMisleadingReviewScoreRegex,
} from '../src/review-protocol-ssot.ts'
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
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(c => c.fiber.dispose()))
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createTempRepoWithManifest(options: {
  readonly runId?: string
  readonly draftId?: string
  readonly lifecycleState?: 'active' | 'finalized'
  readonly rawManifestContent?: string
  readonly createDegradedReviewDir?: boolean
  readonly createGitMarker?: boolean
} = {}): Promise<string> {
  const repoDir = await mkdtemp(join(tmpdir(), 've-rework-reminder-'))
  tempDirs.push(repoDir)
  if (options.createGitMarker) {
    await mkdir(join(repoDir, '.git'), { recursive: true })
  }
  if (options.createDegradedReviewDir !== false) {
    const runId = options.runId ?? '2026-12-18_1200_test_run'
    const runDir = join(repoDir, '.memory', 've', 'runs', runId)
    await mkdir(runDir, { recursive: true })
    if (options.rawManifestContent !== undefined) {
      await writeFile(join(runDir, 'manifest.json'), options.rawManifestContent, 'utf8')
    } else if (options.draftId !== undefined) {
      await writeFile(
        join(runDir, 'manifest.json'),
        JSON.stringify({
          schema_version: 2,
          run_id: runId,
          draft_id: options.draftId,
          lifecycle_state: options.lifecycleState ?? 'finalized',
        }),
        'utf8',
      )
    }
  }
  return repoDir
}

function attachSessionCwd(session: Session, cwd: string): void {
  Object.defineProperty(session, 'header', {
    value: { ...session.header, cwd },
    configurable: true,
    writable: true,
  })
}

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
  it('builds a static 4-section protocol reminder with bidirectional write scope, hard gates, zero nested tags, and zero legacy jargon', () => {
    const msg = buildImplReworkReminderMessage()
    expect(msg.source.kind).toBe('ve-impl-rework-reminder')
    expect(msg.source.kind).not.toBe('ve-role-redline')
    if (msg.source.kind === 've-impl-rework-reminder') {
      expect(msg.source.form).toBe('notice')
      expect(msg.source.summary.length).toBeGreaterThan(0)
      expect(msg.source.summary.length).toBeLessThanOrEqual(CONTEXT_SUMMARY_MAX_CHARS)
      expect(msg.source.summary).not.toMatch(/[\r\n]/)
    }

    // Single outer <system-reminder> wrapper with zero nested <system-reminder> or </system-reminder> inside body
    const outerMatch = /^<system-reminder>\n([\s\S]*)\n<\/system-reminder>$/u.exec(VE_IMPL_REWORK_REMINDER_TEXT)
    expect(outerMatch).not.toBeNull()
    const body = outerMatch?.[1] ?? ''
    expect(body.toLowerCase()).not.toContain('<system-reminder>')
    expect(body.toLowerCase()).not.toContain('</system-reminder>')

    // Header and all 4 structured sections
    expect(body).toContain('[VE impl-lead Post-Finalize Rework Protocol]')
    expect(body).toContain('## 1. Write Scope')
    expect(body).toContain('## 2. Mandatory 5-Step Rework Sequence')
    expect(body).toContain('## 3. 3-Pass Dual Blind Review & Per-Batch Convergence Rules')
    expect(body).toContain('## 4. Closure & Verification')

    // Bidirectional write-scope boundary (positive control-plane paths + negative deliverable/frozen-original boundary)
    expect(body).toContain('Lead MUST directly write')
    expect(body).toContain('.memory/ve/runs/<run_id>/01_milestone_a_design_rework_r<k>.md')
    expect(body).toContain('.memory/ve/drafts/<draft_id>/decisions.jsonl')
    expect(body).toContain('STRICTLY FORBIDDEN (Permanently read-only — no authorization exception)')
    expect(body).toContain('.memory/architecture/*.md')
    expect(body).toContain('scoped Worker')

    // Anti-bypass, 5-step zero-exemption, and two explicit [HARD GATE — STOP] stops
    expect(body).toContain('Anti-bypass discipline')
    expect(body).toContain('zero exemptions')
    expect(body.match(/\[HARD GATE — STOP\]/gu)).toHaveLength(2)

    // 3-Pass physical separation, per-batch convergence, and zero legacy terms
    expect(body).toContain('<= 3` rounds')
    expect(body).toContain('NO total cap')
    expect(body).toContain('rework_batch')
    expect(body).toContain('stage_3')
    expect(body).toContain('Milestone A')
    expect(body).toContain('Initial Review (初审)')
    expect(body).toContain('Re-review (复审)')
    expect(body).toContain('NEVER dispatch a Worker or finalize right after Round 1/2 re-review')
    expect(body).not.toMatch(buildMisleadingReviewScoreRegex())
    expect(body).toContain('`Pass 1`')
    expect(body).toContain('`Pass 2`')
    expect(body).toContain('`Pass 3`')
    expect(body).toContain('round + 1')
    expect(body).toContain('round === 3')
    expect(body).toContain('ve_check_artifacts')
    expect(VE_IMPL_REWORK_REMINDER_TEXT).not.toMatch(buildLegacyForbiddenTermsRegex())

    // BUG_REPRO (2.36.0): scope governance, SCOPE_CONFLICT, SSOT dependency back-scan, and non-truncated summary <= 120 chars
    expect(body).toContain('Scope governance (orthogonal to gate/test baseline conflicts)')
    expect(body).toContain('temporary `no-touch` constrains Workers only')
    expect(body).toContain('MUST report `SCOPE_CONFLICT` (NEVER silently skip or ship half-fixes)')
    expect(body).toContain('SSOT dependency back-scan')
    expect(body).toContain('explicitly Overrides to expand `write_scopes`')
    if (msg.source.kind === 've-impl-rework-reminder') {
      expect(msg.source.summary).toContain('SCOPE_CONFLICT')
      expect(msg.source.summary.length).toBeLessThanOrEqual(120)
      expect(msg.source.summary.endsWith('...')).toBe(false)
    }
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

  it('BUG_REPRO: injects reminder on subsequent user turn (turn > 1, step === 1) and mid-turn steer (step > 1) when finalized run manifest matches draftId', async () => {
    const repoDir = await createTempRepoWithManifest({
      runId: '2026-12-18_1200_draft-rework-1',
      draftId: 'draft-rework-1',
      lifecycleState: 'finalized',
    })
    const nestedDir = join(repoDir, 'packages', 'sub')
    await mkdir(nestedDir, { recursive: true })

    const { sessions, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-impl-rework-1'), { meta: { createdAt: 1 } })
    attachSessionCwd(session, nestedDir)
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

  it('BUG_REPRO (Bug 1 post-finalize gate): fails closed on missing draftId, missing cwd, missing .memory dir, active run, mismatched draft_id, malformed JSON, and symlinks', async () => {
    const { sessions, runPreStep } = await createReminderHost()

    // 1. Missing draftId on impl-lead session
    const repoWithFinalized = await createTempRepoWithManifest({
      draftId: 'draft-other',
      lifecycleState: 'finalized',
    })
    const sNoDraft = sessions.create(SessionId('sess-no-draft'), { meta: { createdAt: 1 } })
    attachSessionCwd(sNoDraft, repoWithFinalized)
    assignVeSessionRole(sNoDraft, 'impl-lead')
    expect(getReworkReminders(await runPreStep({ session: sNoDraft, turn: 2, step: 1 }))).toHaveLength(0)

    // 2. Missing cwd (must NEVER fall back to process.cwd())
    const sNoCwd = sessions.create(SessionId('sess-no-cwd'), { meta: { createdAt: 2 } })
    assignVeSessionRole(sNoCwd, 'impl-lead', 'draft-other')
    expect(getReworkReminders(await runPreStep({ session: sNoCwd, turn: 2, step: 1 }))).toHaveLength(0)

    // 3. Missing .memory/ve/runs directory (stops at .git boundary)
    const repoNoMemory = await createTempRepoWithManifest({
      createDegradedReviewDir: false,
      createGitMarker: true,
    })
    expect(await resolveMemoryRepoRoot(repoNoMemory)).toBeUndefined()
    const sNoMem = sessions.create(SessionId('sess-no-mem'), { meta: { createdAt: 3 } })
    attachSessionCwd(sNoMem, repoNoMemory)
    assignVeSessionRole(sNoMem, 'impl-lead', 'draft-no-mem')
    expect(getReworkReminders(await runPreStep({ session: sNoMem, turn: 2, step: 1 }))).toHaveLength(0)

    // 4. Matching draft_id but lifecycle_state === 'active'
    const repoActive = await createTempRepoWithManifest({
      draftId: 'draft-active-1',
      lifecycleState: 'active',
    })
    expect(await hasFinalizedRunForDraft(repoActive, 'draft-active-1')).toBe(false)
    const sActive = sessions.create(SessionId('sess-active'), { meta: { createdAt: 4 } })
    attachSessionCwd(sActive, repoActive)
    assignVeSessionRole(sActive, 'impl-lead', 'draft-active-1')
    expect(getReworkReminders(await runPreStep({ session: sActive, turn: 2, step: 1 }))).toHaveLength(0)

    // 5. Finalized manifest exists, but draft_id does not match
    const sMismatch = sessions.create(SessionId('sess-mismatch'), { meta: { createdAt: 5 } })
    attachSessionCwd(sMismatch, repoWithFinalized)
    assignVeSessionRole(sMismatch, 'impl-lead', 'draft-different')
    expect(getReworkReminders(await runPreStep({ session: sMismatch, turn: 2, step: 1 }))).toHaveLength(0)

    // 6a. Malformed JSON manifest
    const repoMalformed = await createTempRepoWithManifest({
      rawManifestContent: '{ bad json',
    })
    const sMalformed = sessions.create(SessionId('sess-malformed'), { meta: { createdAt: 6 } })
    attachSessionCwd(sMalformed, repoMalformed)
    assignVeSessionRole(sMalformed, 'impl-lead', 'draft-malformed')
    expect(getReworkReminders(await runPreStep({ session: sMalformed, turn: 2, step: 1 }))).toHaveLength(0)

    // 6b. Symlinked manifest.json inside run dir
    const repoSymlink = await createTempRepoWithManifest({
      createDegradedReviewDir: false,
    })
    const realManifest = join(repoSymlink, 'external-manifest.json')
    await writeFile(
      realManifest,
      JSON.stringify({ schema_version: 2, draft_id: 'draft-symlink', lifecycle_state: 'finalized' }),
      'utf8',
    )
    const symRunDir = join(repoSymlink, '.memory', 've', 'runs', '2026-12-18_1200_draft-symlink')
    await mkdir(symRunDir, { recursive: true })
    await symlink(realManifest, join(symRunDir, 'manifest.json'))
    expect(await hasFinalizedRunForDraft(repoSymlink, 'draft-symlink')).toBe(false)
    const sSymlink = sessions.create(SessionId('sess-symlink'), { meta: { createdAt: 7 } })
    attachSessionCwd(sSymlink, repoSymlink)
    assignVeSessionRole(sSymlink, 'impl-lead', 'draft-symlink')
    expect(getReworkReminders(await runPreStep({ session: sSymlink, turn: 2, step: 1 }))).toHaveLength(0)

    // 6c. Symlinked .memory/ve intermediate directory fails closed
    const repoVeSymlink = await createTempRepoWithManifest({
      createDegradedReviewDir: false,
    })
    const externalVeDir = join(repoVeSymlink, 'external-ve')
    const externalRunDir = join(externalVeDir, 'runs', '2026-12-18_1200_draft-ve-symlink')
    await mkdir(externalRunDir, { recursive: true })
    await writeFile(
      join(externalRunDir, 'manifest.json'),
      JSON.stringify({ schema_version: 2, draft_id: 'draft-ve-symlink', lifecycle_state: 'finalized' }),
      'utf8',
    )
    await mkdir(join(repoVeSymlink, '.memory'), { recursive: true })
    await symlink(externalVeDir, join(repoVeSymlink, '.memory', 've'))
    expect(await hasFinalizedRunForDraft(repoVeSymlink, 'draft-ve-symlink')).toBe(false)
    const sVeSymlink = sessions.create(SessionId('sess-ve-symlink'), { meta: { createdAt: 8 } })
    attachSessionCwd(sVeSymlink, repoVeSymlink)
    assignVeSessionRole(sVeSymlink, 'impl-lead', 'draft-ve-symlink')
    expect(getReworkReminders(await runPreStep({ session: sVeSymlink, turn: 2, step: 1 }))).toHaveLength(0)
  })

  it('persists role binding across Session.fromRestore and still injects on subsequent turns for finalized runs', async () => {
    const repoDir = await createTempRepoWithManifest({
      draftId: 'draft-restore-1',
      lifecycleState: 'finalized',
    })
    const { sessions, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-impl-restore-1'), { meta: { createdAt: 1 } })
    attachSessionCwd(session, repoDir)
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
    const repoDir = await createTempRepoWithManifest({
      draftId: 'draft-guards',
      lifecycleState: 'finalized',
    })
    const { sessions, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-impl-guards'), { meta: { createdAt: 1 } })
    attachSessionCwd(session, repoDir)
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
    const repoDir = await createTempRepoWithManifest({
      draftId: 'draft-r',
      lifecycleState: 'finalized',
    })
    const { sessions, runPreStep } = await createReminderHost()

    // Unassigned
    const unassigned = sessions.create(SessionId('sess-unassigned'), { meta: { createdAt: 1 } })
    attachSessionCwd(unassigned, repoDir)
    expect(getReworkReminders(await runPreStep({ session: unassigned, turn: 2, step: 1 }))).toHaveLength(0)

    // Foreman
    const foreman = sessions.create(SessionId('sess-foreman'), { meta: { createdAt: 2 } })
    attachSessionCwd(foreman, repoDir)
    assignVeSessionRole(foreman, 'foreman', 'draft-r')
    expect(getReworkReminders(await runPreStep({ session: foreman, turn: 2, step: 1 }))).toHaveLength(0)

    // Audit-lead
    const audit = sessions.create(SessionId('sess-audit'), { meta: { createdAt: 3 } })
    attachSessionCwd(audit, repoDir)
    assignVeSessionRole(audit, 'audit-lead', 'draft-r')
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
    attachSessionCwd(subagent, repoDir)
    assignVeSessionRole(subagent, 'impl-lead', 'draft-r')
    expect(getReworkReminders(await runPreStep({ session: subagent, turn: 2, step: 1 }))).toHaveLength(0)

    // Reject decision
    const impl = sessions.create(SessionId('sess-impl-reject'), { meta: { createdAt: 5 } })
    attachSessionCwd(impl, repoDir)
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
    const repoDir = await createTempRepoWithManifest({
      draftId: 'draft-prio',
      lifecycleState: 'finalized',
    })
    const { sessions, emitToolResult, runPreStep } = await createReminderHost()
    const session = sessions.create(SessionId('sess-impl-priority'), { meta: { createdAt: 1 } })
    attachSessionCwd(session, repoDir)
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

  it('integrates via real CommandVePlugin registration: injects on turn > 1 for finalized runs and yields to ve-subagent-failure-reminder on sync/async errors', async () => {
    const repoDir = await createTempRepoWithManifest({
      draftId: 'draft-real-plugin',
      lifecycleState: 'finalized',
    })
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(CommandVePlugin)

    const sessions = ctx.get('sessions') as SessionStore
    const session = sessions.create(SessionId('sess-real-plugin-rework'), { meta: { createdAt: 1 } })
    attachSessionCwd(session, repoDir)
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
