import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import * as commandVePlugin from '../src/index.ts'
import { assignVeSessionRole } from '../src/session-role.ts'
import { ROLE_LESSONS_PEER_REVIEW_HEADER } from '../src/seeds.ts'

interface GuardDenial {
  readonly reason: string
  readonly info?: Readonly<Record<string, unknown>>
}

interface ToolExec {
  readonly callId: string
  readonly name: string
  readonly arguments?: unknown
  readonly agent?: { readonly session?: Session }
}

interface ToolResult {
  readonly isError: boolean
  readonly value?: unknown
  readonly content?: readonly unknown[]
  readonly error?: { readonly message?: string; readonly info?: Readonly<Record<string, unknown>> }
}

type GuardFn = (exec: ToolExec) => string | GuardDenial | undefined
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

const tempDirs: string[] = []
const contexts: Context[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(c => c.fiber.dispose()))
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createTestHost() {
  const ctx = new Context()
  contexts.push(ctx)
  const emit = (event: string, ...args: unknown[]) => {
    ;(ctx as DynamicEmitContext).emit(event, ...args)
  }
  const guards = new Set<GuardFn>()
  const registeredTools = new Map<string, unknown>()
  const registeredCommands = new Map<string, { handler: (...args: unknown[]) => unknown }>()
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

  const toolsService = {
    register(tool: { name: string }) {
      registeredTools.set(tool.name, tool)
      return () => {
        registeredTools.delete(tool.name)
      }
    },
    guard(fn: GuardFn) {
      guards.add(fn)
      return () => {
        guards.delete(fn)
      }
    },
    invokeTool(
      exec: ToolExec,
      result?: ToolResult,
    ): { denied: boolean; denial?: GuardDenial } {
      for (const fn of guards) {
        const out = fn(exec)
        if (out !== undefined) {
          const denial: GuardDenial = typeof out === 'string' ? { reason: out } : out
          emit('tools/result', exec, {
            isError: true,
            error: { message: denial.reason, info: denial.info },
          })
          return { denied: true, denial }
        }
      }
      if (result) {
        emit('tools/result', exec, result)
      }
      return { denied: false }
    },
  }

  const commandsService = {
    register(def: { name: string; handler: (...args: unknown[]) => unknown }) {
      registeredCommands.set(def.name, def)
      return () => {
        registeredCommands.delete(def.name)
      }
    },
  }

  ctx.plugin(SessionStore)
  ctx.provide('commands', commandsService as never)
  ctx.provide('tools', toolsService as never)
  ctx.plugin(commandVePlugin)
  await new Promise(resolve => setImmediate(resolve))

  const sessions = ctx.get('sessions') as SessionStore

  async function runPreStep(options: {
    readonly session: Session
    readonly messages?: readonly UserMessage[]
    readonly turn?: number
    readonly step?: number
    readonly signal?: AbortSignal
    readonly baseDecision?: PreStepDecision
  }): Promise<PreStepDecision> {
    const initialMessages = options.messages ?? [
      createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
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

  return {
    ctx,
    sessions,
    toolsService,
    registeredTools,
    registeredCommands,
    emit,
    runPreStep,
    get guardCount() {
      return guards.size
    },
  }
}

function makeExec(
  callId: string,
  name: string,
  session: Session,
  args?: unknown,
): ToolExec {
  return {
    callId,
    name,
    arguments: args,
    agent: { session },
  }
}

function makeSubagentSettledErrorMessage(senderSessionId: string, summary: string): UserMessage {
  const source = {
    kind: 'subagent-settled',
    form: 'notice',
    summary,
    stopReason: 'error',
    senderSessionId,
  } as UserMessage['source']
  return createUserMessage({
    content: [{ type: 'text', text: summary }],
    source,
  })
}

function getReminderMessages(decision: PreStepDecision): readonly UserMessage[] {
  if (decision.kind !== 'enter') return []
  return decision.messages.filter(m => m.source.kind === 've-subagent-failure-reminder')
}

function messageText(message: UserMessage): string {
  return message.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map(b => b.text)
    .join('\n')
}

describe('BUG_REPRO-1: Stateless runtime subagent failure reminder (zero tool guards, 3 tools, impl-lead & audit-lead)', () => {
  it('keeps plugin runtime exports strictly limited to [Config, apply, inject, name] and registers zero tool guards', async () => {
    expect(Object.keys(commandVePlugin).sort()).toEqual(['Config', 'apply', 'inject', 'name'])
    const host = await createTestHost()
    expect(host.guardCount).toBe(0)
  })

  it('injects one-shot <system-reminder> at agent/pre-step on 1 sync or async error for top-level impl-lead and audit-lead without blocking tools', async () => {
    const { sessions, toolsService, runPreStep } = await createTestHost()

    for (const role of ['impl-lead', 'audit-lead'] as const) {
      const session = sessions.create(SessionId(`sess-repro-${role}`), { meta: { createdAt: 1 } })
      assignVeSessionRole(session, role, `draft-${role}`)

      for (const toolName of ['subagent', 'subagent_fork', 'send_message'] as const) {
        const res = toolsService.invokeTool(
          makeExec(`sync-${role}-${toolName}`, toolName, session, {}),
          { isError: true, error: { message: `${toolName} failed\nwith details` } },
        )
        expect(res.denied).toBe(false)

        const firstStep = await runPreStep({ session })
        const reminders = getReminderMessages(firstStep)
        expect(reminders).toHaveLength(1)
        const text = messageText(reminders[0]!)
        expect(text).toContain('<system-reminder>')
        expect(text).toContain('</system-reminder>')
        expect(text).toContain(`[${toolName}]`)
        expect(text).not.toContain('VE_SUBAGENT_HALT:TRIPPED')
        expect(text).not.toContain('00_subagent_halt_progress.md')
        const source = reminders[0]!.source as { readonly form?: string; readonly summary?: string }
        expect(source.form).toBe('notice')
        expect(source.summary).toBeDefined()
        expect(source.summary!.includes('\n')).toBe(false)
        expect(source.summary!.length).toBeLessThanOrEqual(120)

        // One-shot consumption: next agent/pre-step without new error does NOT re-inject
        const secondStep = await runPreStep({ session })
        expect(getReminderMessages(secondStep)).toHaveLength(0)
      }

      // Async subagent-settled(stopReason: 'error') also injects once
      const settled = makeSubagentSettledErrorMessage(`child-${role}`, 'async worker crashed')
      const asyncStep = await runPreStep({ session, messages: [settled] })
      const asyncReminders = getReminderMessages(asyncStep)
      expect(asyncReminders).toHaveLength(1)
      expect(messageText(asyncReminders[0]!)).toContain('async worker crashed')
      expect(getReminderMessages(await runPreStep({ session }))).toHaveLength(0)
    }
  })

  it('excludes wait_agent and workflow errors, and never injects for foreman, subagent, or unassigned sessions', async () => {
    const { sessions, toolsService, runPreStep } = await createTestHost()
    const implSession = sessions.create(SessionId('sess-repro-impl-excl'), { meta: { createdAt: 2 } })
    const foremanSession = sessions.create(SessionId('sess-repro-foreman-excl'), { meta: { createdAt: 3 } })
    const plainSession = sessions.create(SessionId('sess-repro-plain-excl'), { meta: { createdAt: 4 } })
    const subagentSession = Session.fromRestore(
      SessionId('child-repro-sub-excl'),
      [],
      {
        ...implSession.header,
        id: SessionId('child-repro-sub-excl'),
        origin: 'subagent',
        parentSession: implSession.id,
      },
      SessionLogOffset(0),
      'shared-frozen',
    )
    assignVeSessionRole(implSession, 'impl-lead', 'draft-impl')
    assignVeSessionRole(foremanSession, 'foreman', 'draft-foreman')

    // wait_agent and workflow sync errors never inject (and workflow delivery: 'caller' never emits subagent-settled)
    for (const excludedTool of ['wait_agent', 'workflow', 'interrupt_agent', 'list_agents'] as const) {
      const res = toolsService.invokeTool(
        makeExec(`excl-${excludedTool}`, excludedTool, implSession, {}),
        { isError: true, error: { message: `${excludedTool} error` } },
      )
      expect(res.denied).toBe(false)
      expect(getReminderMessages(await runPreStep({ session: implSession }))).toHaveLength(0)
    }

    // Non-monitored sessions (foreman, child subagent, unassigned) never inject on sync or async error
    for (const session of [foremanSession, subagentSession, plainSession]) {
      toolsService.invokeTool(
        makeExec(`non-mon-${session.id}`, 'subagent', session, {}),
        { isError: true, error: { message: 'boom' } },
      )
      const settled = makeSubagentSettledErrorMessage('child-x', 'async boom')
      expect(getReminderMessages(await runPreStep({ session, messages: [settled] }))).toHaveLength(0)
    }
  })
})

describe('BUG_REPRO-2: ve_check_artifacts(stage_6_finalize) auto-promotion & read-only isolation', () => {
  async function writeValidFinalizedRun(repo: string, runId: string) {
    const sha = 'a'.repeat(64)
    const runDir = join(repo, '.memory/ve/runs', runId)
    const reportDir = join(repo, '.memory/ve/runs', runId)
    await mkdir(runDir, { recursive: true })
    await mkdir(reportDir, { recursive: true })
    const substantive = [
      '# Verification Report',
      '',
      '## Summary',
      'Verified full implementation against frozen task contract and dual-review findings across all target files.',
      'All local gates, typecheck, build, and static checks completed cleanly with recorded command output and evidence.',
      '',
      '## Evidence',
      '- Pass 1, Pass 2, and Pass 3 bidirectional cross-examination completed with 0/0/0 remaining defects.',
      '- All stage gates and artifact invariants verified with zero remaining blockers.',
    ].join('\n')
    await writeFile(join(runDir, 'task_contract.frozen.md'), substantive, 'utf8')
    await writeFile(join(runDir, 'compare_protocol.frozen.md'), substantive, 'utf8')
    for (const f of ['00_workflow_patch.md', '01_milestone_a_design.md', '02_team_pre_pass.md', '03_team_final_pass.md', '04_compare_team_vs_degraded.md', '06_finalize.md']) {
      await writeFile(join(reportDir, f), substantive, 'utf8')
    }
    await writeFile(
      join(runDir, 'manifest.json'),
      JSON.stringify({
        schema_version: 2,
        run_id: runId,
        repo_root: repo,
        draft_id: '2026-12-14_1500_draft',
        task_prompt: '.memory/ve/prompts/2026-12-14_1500_draft.md',
        task_prompt_sha256: sha,
        lifecycle_state: 'finalized',
        status: {
          implementation_status: 'LOCAL_PASS',
          runtime_verification: 'PASS',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'VALID',
        },
        final_outcome: 'PASS',
        selected_candidate: 'A',
        selected_attempt_id: 'att-a1',
        base_head: 'deadbeef',
        stage0_tmp_dir: '/tmp/stage0',
        base_tree_hash_algorithm: 'sha256-sorted-relpath-type-mode-hash',
        base_a_tree_manifest_sha256: sha,
        base_b_tree_manifest_sha256: sha,
        frozen_contracts: {
          task_contract_sha256: sha,
          effective_lessons_sha256: sha,
          compare_template_source: '~/.veh/ve/templates/compare-team-vs-degraded.template.md',
          compare_template_sha256: sha,
        },
        runtime_meta: { agents: [] },
        attempts: [{
          attempt_id: 'att-a1',
          candidate: 'A',
          parent_attempt_id: null,
          tree_sha256: sha,
          pre_pass_report: null,
          changes: [{ op: 'modify', path: 'src/a.ts', entry_type: 'file', mode: '0644', size_bytes: 10, sha256: sha }],
        }],
        comparisons: [{ comparison_id: 'cmp-1', verdict: 'ADOPT_A', evidence_gap: false }],
        verifications: [],
        applied_lessons: [],
        new_proposal_ids: [],
        stage_gates: [
          { stage: 'stage_0', passed: true, checked_at: '2026-12-14T15:00:00Z', required_artifacts: [`.memory/ve/runs/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
          { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-14T15:01:00Z', required_artifacts: [`.memory/ve/runs/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
          { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-14T15:02:00Z', required_artifacts: [], dual_review_ids: [] },
          { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-14T15:03:00Z', required_artifacts: [`.memory/ve/runs/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-1', 'dr-s3-2'] },
          { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-14T15:04:00Z', required_artifacts: [`.memory/ve/runs/${runId}/04_compare_team_vs_degraded.md`], dual_review_ids: ['dr-s4'] },
          { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-14T15:05:00Z', required_artifacts: [`.memory/ve/runs/${runId}/06_finalize.md`], dual_review_ids: [] },
        ],
        dual_reviews: [
          { review_round_id: 'dr-m1', phase: 'milestone_a', round: 1, reviewer_a: 'ma-a', reviewer_b: 'ma-b', focus_a: 'arch', focus_b: 'security', mode: 'swapped_focus', swapped_focus_completed: true, small_scope_exemption: null, p0_count: 0, p1_count: 0, p2_count: 0, cross_exam_completed: true, report_ref: `.memory/ve/runs/${runId}/01_milestone_a_design.md` },
          { review_round_id: 'dr-s3-1', phase: 'stage_3', round: 1, reviewer_a: 's3-a', reviewer_b: 's3-b', focus_a: 'arch', focus_b: 'security', mode: 'swapped_focus', swapped_focus_completed: true, small_scope_exemption: null, triggered_code_change: true, initial_p0_count: 0, initial_p1_count: 1, initial_p2_count: 0, p0_count: 0, p1_count: 0, p2_count: 0, cross_exam_completed: true, report_ref: `.memory/ve/runs/${runId}/02_team_pre_pass.md` },
          { review_round_id: 'dr-s3-2', phase: 'stage_3', round: 2, reviewer_a: 's3-c', reviewer_b: 's3-d', focus_a: 'arch', focus_b: 'security', mode: 'swapped_focus', swapped_focus_completed: true, small_scope_exemption: null, triggered_code_change: false, initial_p0_count: 0, initial_p1_count: 0, initial_p2_count: 0, p0_count: 0, p1_count: 0, p2_count: 0, cross_exam_completed: true, report_ref: `.memory/ve/runs/${runId}/02_team_pre_pass.md` },
          { review_round_id: 'dr-s4', phase: 'stage_4_compare', round: 1, reviewer_a: 's4-a', reviewer_b: 's4-b', focus_a: 'arch', focus_b: 'security', mode: 'swapped_focus', swapped_focus_completed: true, small_scope_exemption: null, p0_count: 0, p1_count: 0, p2_count: 0, cross_exam_completed: true, report_ref: `.memory/ve/runs/${runId}/04_compare_team_vs_degraded.md` },
        ],
      }, null, 2),
      'utf8',
    )
  }

  it('auto-promotes [同行同意: ...] across all 3 roles ONLY when ve_check_artifacts passes stage_6_finalize, narrows isConcurrencySafe, and stays read-only otherwise', async () => {
    const repo = await makeTempDir('ve-stage6-promote-')
    const runId = '2026-12-14_1500_stage6_promo'
    await writeValidFinalizedRun(repo, runId)

    const roles = ['foreman', 'audit-lead', 'impl-lead'] as const
    for (const role of roles) {
      const dir = join(repo, '.memory/ve/lessons/roles', role)
      await mkdir(dir, { recursive: true })
      await writeFile(
        join(dir, 'lessons.md'),
        [
          `# ${role} Lessons`,
          ROLE_LESSONS_PEER_REVIEW_HEADER,
          '',
          `1. [同行同意: peer-${role} @ 2026-12-14] ${role} 同行同意条目。`,
          '2. [待同行判定] 待判定条目保持不变。',
        ].join('\n'),
        'utf8',
      )
    }

    const { registeredTools } = await createTestHost()
    const tool = registeredTools.get('ve_check_artifacts') as {
      isConcurrencySafe: (args?: unknown) => boolean
      execute: (args: unknown) => Promise<{ ok: boolean; issues: unknown[] }>
      output: { render: (args: unknown, value: unknown) => { type: string; text: string }[] }
    }
    expect(tool).toBeDefined()
    expect(tool.isConcurrencySafe(undefined)).toBe(true)
    expect(tool.isConcurrencySafe({ stage: 'stage_3_pre_pass' })).toBe(true)
    expect(tool.isConcurrencySafe({ stage: 'stage_6_finalize' })).toBe(false)

    // Non-stage_6_finalize calls MUST stay strictly read-only (no promotion)
    const preCheck = await tool.execute({ cwd: repo })
    expect(preCheck.issues).toEqual([])
    expect(preCheck.ok).toBe(true)
    for (const role of roles) {
      const text = await readFile(join(repo, '.memory/ve/lessons/roles', role, 'lessons.md'), 'utf8')
      expect(text).toContain(`[同行同意: peer-${role} @ 2026-12-14]`)
    }

    // Passing stage_6_finalize MUST auto-promote all 3 roles and append concise summary in render()
    // even when the pipeline deep-clones/freezes the result value before calling render().
    const stage6Res = await tool.execute({ cwd: repo, run_id: runId, stage: 'stage_6_finalize' })
    expect(stage6Res.issues).toEqual([])
    expect(stage6Res.ok).toBe(true)
    const rendered = tool.output.render({ cwd: repo, run_id: runId, stage: 'stage_6_finalize' }, structuredClone(stage6Res))
    expect(rendered[0]?.text).toContain('Layer 2 role lessons auto-promoted (3):')

    for (const role of roles) {
      const text = await readFile(join(repo, '.memory/ve/lessons/roles', role, 'lessons.md'), 'utf8')
      expect(text).toContain(`[同行判定通过: peer-${role} @ 2026-12-14]`)
      expect(text).not.toContain('[同行同意:')
      expect(text).toContain('[待同行判定]')
    }
  })

  it('does NOT promote when ve_check_artifacts stage_6_finalize fails (ok === false) and warns on unsafe history target without flipping ok', async () => {
    const repo = await makeTempDir('ve-stage6-fail-')
    const roleDir = join(repo, '.memory/ve/lessons/roles/impl-lead')
    await mkdir(roleDir, { recursive: true })
    const lessonsPath = join(roleDir, 'lessons.md')
    await writeFile(
      lessonsPath,
      [
        '# Impl Lead Lessons',
        ROLE_LESSONS_PEER_REVIEW_HEADER,
        '',
        '1. [同行同意: peer-b @ 2026-12-14] 校验失败时绝不晋升。',
      ].join('\n'),
      'utf8',
    )

    const { registeredTools } = await createTestHost()
    const tool = registeredTools.get('ve_check_artifacts') as {
      execute: (args: unknown) => Promise<{ ok: boolean; issues: unknown[] }>
      output: { render: (args: unknown, value: unknown) => { type: string; text: string }[] }
    }
    const failedRes = await tool.execute({ cwd: repo, run_id: 'missing-run', stage: 'stage_6_finalize' })
    expect(failedRes.ok).toBe(false)

    const unchanged = await readFile(lessonsPath, 'utf8')
    expect(unchanged).toContain('[同行同意: peer-b @ 2026-12-14]')
    expect(unchanged).not.toContain('[同行判定通过:')

    // Passing stage_6_finalize with unsafe symlink .memory/ve/lessons/history appends warning while keeping ok === true
    const repo2 = await makeTempDir('ve-stage6-unsafe-warn-')
    const runId2 = '2026-12-14_1500_stage6_unsafe'
    await writeValidFinalizedRun(repo2, runId2)
    const roleDir2 = join(repo2, '.memory/ve/lessons/roles/foreman')
    await mkdir(roleDir2, { recursive: true })
    await writeFile(
      join(roleDir2, 'lessons.md'),
      [
        '# Foreman Lessons',
        ROLE_LESSONS_PEER_REVIEW_HEADER,
        '',
        '1. [同行同意: peer-u @ 2026-12-14] 当 history 异常时应告警但保持 ok === true。',
      ].join('\n'),
      'utf8',
    )
    const outsideTarget = join(repo2, 'outside-history-dir')
    await mkdir(outsideTarget, { recursive: true })
    await symlink(outsideTarget, join(repo2, '.memory/ve/lessons/history'))

    const warnRes = await tool.execute({ cwd: repo2, run_id: runId2, stage: 'stage_6_finalize' })
    expect(warnRes.ok).toBe(true)
    const warnRendered = tool.output.render({ cwd: repo2, run_id: runId2, stage: 'stage_6_finalize' }, structuredClone(warnRes))
    expect(warnRendered[0]?.text).toContain('Warning: Layer 2 role lessons auto-promotion skipped unsafe target(s):')
  })

  it('does NOT leak unrendered stage_6_finalize promotion note onto a subsequent failed stage_6_finalize check', async () => {
    const repo = await makeTempDir('ve-stage6-stale-note-')
    const runId = '2026-12-14_1600_stage6_stale'
    await writeValidFinalizedRun(repo, runId)
    const roleDir = join(repo, '.memory/ve/lessons/roles/foreman')
    await mkdir(roleDir, { recursive: true })
    await writeFile(
      join(roleDir, 'lessons.md'),
      [
        '# Foreman Lessons',
        ROLE_LESSONS_PEER_REVIEW_HEADER,
        '',
        '1. [同行同意: peer-s @ 2026-12-14] 未经 render 消费的晋升摘要不得污染后续失败校验。',
      ].join('\n'),
      'utf8',
    )

    const { registeredTools } = await createTestHost()
    const tool = registeredTools.get('ve_check_artifacts') as {
      execute: (args: unknown) => Promise<{ ok: boolean; checkedCount: number; issues: unknown[] }>
      output: { render: (args: unknown, value: unknown) => { type: string; text: string }[] }
    }

    // 1. Passing stage_6_finalize produces a pending promotion note, intentionally NOT rendered.
    const passRes = await tool.execute({ cwd: repo, run_id: runId, stage: 'stage_6_finalize' })
    expect(passRes.ok).toBe(true)

    // 2. Corrupt the same run's manifest so repoRoot/runId/stage/checkedCount match while ok flips to false.
    await writeFile(join(repo, '.memory/ve/runs', runId, 'manifest.json'), '{invalid-json', 'utf8')
    const failRes = await tool.execute({ cwd: repo, run_id: runId, stage: 'stage_6_finalize' })
    expect(failRes.ok).toBe(false)

    const failRendered = tool.output.render(
      { cwd: repo, run_id: runId, stage: 'stage_6_finalize' },
      structuredClone(failRes),
    )
    expect(failRendered[0]?.text).not.toContain('Layer 2 role lessons auto-promoted')
    expect(failRendered[0]?.text).not.toContain('Warning: Layer 2 role lessons auto-promotion')
  })

  it('preserves independent stage_6_finalize promotion notes across concurrent executions with structuredClone render', async () => {
    const repoA = await makeTempDir('ve-stage6-concurrent-a-')
    const repoB = await makeTempDir('ve-stage6-concurrent-b-')
    const runIdA = '2026-12-14_1700_stage6_conc_a'
    const runIdB = '2026-12-14_1701_stage6_conc_b'
    await writeValidFinalizedRun(repoA, runIdA)
    await writeValidFinalizedRun(repoB, runIdB)

    const roleDirA = join(repoA, '.memory/ve/lessons/roles/impl-lead')
    await mkdir(roleDirA, { recursive: true })
    await writeFile(
      join(roleDirA, 'lessons.md'),
      [
        '# Impl Lead Lessons A',
        ROLE_LESSONS_PEER_REVIEW_HEADER,
        '',
        '1. [同行同意: peer-a @ 2026-12-14] 会话 A 独立晋升条目。',
      ].join('\n'),
      'utf8',
    )

    const roleDirB = join(repoB, '.memory/ve/lessons/roles/audit-lead')
    await mkdir(roleDirB, { recursive: true })
    await writeFile(
      join(roleDirB, 'lessons.md'),
      [
        '# Audit Lead Lessons B',
        ROLE_LESSONS_PEER_REVIEW_HEADER,
        '',
        '1. [同行同意: peer-b1 @ 2026-12-14] 会话 B 独立晋升条目 1。',
        '2. [同行同意: peer-b2 @ 2026-12-14] 会话 B 独立晋升条目 2。',
      ].join('\n'),
      'utf8',
    )

    const { registeredTools } = await createTestHost()
    const tool = registeredTools.get('ve_check_artifacts') as {
      execute: (args: unknown) => Promise<{ ok: boolean; checkedCount: number; issues: unknown[] }>
      output: { render: (args: unknown, value: unknown) => { type: string; text: string }[] }
    }

    const [resA, resB] = await Promise.all([
      tool.execute({ cwd: repoA, run_id: runIdA, stage: 'stage_6_finalize' }),
      tool.execute({ cwd: repoB, run_id: runIdB, stage: 'stage_6_finalize' }),
    ])
    expect(resA.ok).toBe(true)
    expect(resB.ok).toBe(true)

    const renderedA = tool.output.render(
      { cwd: repoA, run_id: runIdA, stage: 'stage_6_finalize' },
      structuredClone(resA),
    )
    const renderedB = tool.output.render(
      { cwd: repoB, run_id: runIdB, stage: 'stage_6_finalize' },
      structuredClone(resB),
    )

    expect(renderedA[0]?.text).toContain('Layer 2 role lessons auto-promoted (1): impl-lead(1) -> [同行判定通过].')
    expect(renderedA[0]?.text).not.toContain('audit-lead(2)')
    expect(renderedB[0]?.text).toContain('Layer 2 role lessons auto-promoted (2): audit-lead(2) -> [同行判定通过].')
    expect(renderedB[0]?.text).not.toContain('impl-lead(1)')
  })
})
