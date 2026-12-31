import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import { CommandId } from '@deepseek-ai/dsh-commands/brand'
import { createDraft, freezeDraft, getDraftDir, readDraftState } from '../src/drafts.ts'
import {
  buildForemanFollowupPrompt,
  executeVeCommand,
  formatDraftGateCheckResult,
  formatStatusSnapshot,
  resolveInvocationCwd,
} from '../src/handler.ts'
import { sha256Hex } from '../src/path-safety.ts'
import { buildLegacyForbiddenTermsRegex } from '../src/review-protocol-ssot.ts'
import {
  CONSTITUTION_FILE,
  ensureSeeds,
  formatRoleLessonsSection,
  MAX_ROLE_LESSONS_INJECT_BYTES,
  readRoleLessons,
  ROLE_LESSON_SEED_FILES,
  SEED_VERSION,
  tryEnsureRepoRoleLessons,
} from '../src/seeds.ts'
import { assignVeSessionRole, getVeSessionRoleState } from '../src/session-role.ts'
import type { DraftState } from '../src/types.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeSampleAttachment(id = 'att-ve-test'): CommandInvocation['attachments'][number] {
  return {
    type: 'image',
    attachment: {
      attachmentId: AttachmentId(id),
      mediaType: 'image/png',
      bytes: 2,
      width: 1,
      height: 1,
    },
  }
}

function makeInvocation(
  rawInput: string,
  options?: {
    readonly cwd?: string
    readonly attachments?: CommandInvocation['attachments']
    readonly session?: Agent['session']
  },
): {
  invocation: CommandInvocation
  followup: ReturnType<typeof vi.fn>
  appendedEvents: { readonly type: string; readonly data: unknown }[]
} {
  const followup = vi.fn()
  const appendedEvents: { readonly type: string; readonly data: unknown }[] = []
  const session: Agent['session'] = options?.session ?? ({
    header: options?.cwd === undefined ? {} : { cwd: options.cwd },
    append: (type: string, data: unknown) => {
      appendedEvents.push({ type, data })
    },
    deriveMessages: () => [],
  } as never)
  const agent: Agent = {
    session,
    followup,
  } as never
  const invocation: CommandInvocation = {
    commandId: CommandId('cmd-ve-test'),
    agent,
    rawInput,
    attachments: options?.attachments ?? [],
    signal: new AbortController().signal,
  }
  return { invocation, followup, appendedEvents }
}

function makeCtx(wd?: string): Context {
  return {
    get: (key: string) => (key === 'workingDirectory' && wd !== undefined ? { get: () => wd } : undefined),
  } as never
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('VE command handler (all 12 entry points + cwd chain + attachment gate)', () => {
  it('resolves cwd via workingDirectory -> session.header.cwd -> process.cwd()', () => {
    const { invocation: withHeader } = makeInvocation('status', { cwd: '/tmp/header-cwd' })
    expect(resolveInvocationCwd(makeCtx('/tmp/service-cwd'), withHeader)).toBe('/tmp/service-cwd')
    expect(resolveInvocationCwd(makeCtx(), withHeader)).toBe('/tmp/header-cwd')
    const { invocation: noHeader } = makeInvocation('status')
    expect(resolveInvocationCwd(makeCtx(), noHeader)).toBe(process.cwd())
  })

  it('rejects attachments on all 10 restricted entries without invoking agent.followup or ensureSeeds (Oracle 2 & 4)', async () => {
    const ceiling = await makeTempDir('ve-handler-att-')
    const vehHome = join(ceiling, 'veh')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const sampleAttachment: CommandInvocation['attachments'] = [makeSampleAttachment()]

    for (const raw of ['', 'status', 'review', 'check d-1', 'close d-1', 'freeze d-1', 'audit d-1', 'audit d-1 --read-only --max-rounds 3', 'run impl d-1', 'run audit d-1', 'decide PROP-1 rejected']) {
      const { invocation, followup } = makeInvocation(raw, { cwd: ceiling, attachments: sampleAttachment })
      const res = await executeVeCommand(makeCtx(), invocation, env)
      expect(res.kind).toBe('error')
      expect(res.text).not.toContain('/ve revise')
      expect(followup).not.toHaveBeenCalled()
    }

    for (const [raw, canonical] of [
      ['s', 'status'],
      ['rev', 'review'],
      ['revie', 'review'],
      ['ch d-1', 'check'],
      ['cl d-1', 'close'],
      ['f d-1', 'freeze'],
      ['a d-1', 'audit'],
      ['d PROP-1 me', 'decide'],
    ] as const) {
      const { invocation, followup } = makeInvocation(raw, { cwd: ceiling, attachments: sampleAttachment })
      const res = await executeVeCommand(makeCtx(), invocation, env)
      expect(res.kind).toBe('error')
      expect(res.text).toContain(`/ve ${canonical}`)
      expect(res.text).not.toContain('/ve revise')
      expect(followup).not.toHaveBeenCalled()
    }

    for (const raw of ['c d-1', 'r d-1', 're d-1']) {
      const { invocation, followup } = makeInvocation(raw, { cwd: ceiling, attachments: sampleAttachment })
      const res = await executeVeCommand(makeCtx(), invocation, env)
      expect(res.kind).toBe('error')
      expect(res.text).toContain('Ambiguous /ve subcommand')
      expect(res.text).not.toContain('revise')
      expect(followup).not.toHaveBeenCalled()
    }

    // Rejected calls must never trigger ensureSeeds or create VEH_HOME
    expect(existsSync(vehHome)).toBe(false)
  })

  it('executes bare /ve, status, task, resume, audit, freeze, review, and decide end-to-end', async () => {
    const ceiling = await makeTempDir('ve-handler-e2e-')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    // 1. Bare /ve and /ve status (both sync global seeds via pre-dispatch ensureSeeds)
    const bareRes = await executeVeCommand(ctx, makeInvocation('').invocation, env)
    expect(bareRes.kind).toBe('success')
    expect(bareRes.text).toContain('Usage:')
    expect(bareRes.text).toContain(`Seed Version: ${SEED_VERSION}`)
    expect(bareRes.text).not.toContain('/ve revise')

    const statusRes = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
    expect(statusRes.kind).toBe('success')
    expect(statusRes.text).toContain('VE Status (read-only)')
    expect(statusRes.text).toContain(`Seed Version: ${SEED_VERSION}`)

    // 2. /ve task review auth middleware (with attachment -> routed to task, invokes followup)
    const sampleAttachment: CommandInvocation['attachments'] = [makeSampleAttachment()]
    const taskCall = makeInvocation('task review auth middleware', { attachments: sampleAttachment })
    const taskRes = await executeVeCommand(ctx, taskCall.invocation, env)
    expect(taskRes.kind).toBe('success')
    expect(taskCall.followup).toHaveBeenCalledTimes(1)
    const draftId = /Created draft (\S+)/u.exec(taskRes.text ?? '')![1]!

    // Status now displays active draft
    const statusAfterTask = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
    expect(statusAfterTask.text).toContain(draftId)

    // 3. /ve resume (success with instruction + manual edit preserved in summary, plain resume, and missing draft error)
    const draftDir = getDraftDir(repo, draftId)
    await writeFile(join(draftDir, 'versions/v001.md'), '# Edited manually\n', 'utf8')
    const resumeCall = makeInvocation(`resume ${draftId} check details`)
    const resumeRes = await executeVeCommand(ctx, resumeCall.invocation, env)
    expect(resumeRes.kind).toBe('success')
    expect(resumeRes.text).toContain('manual edit captured')
    expect(resumeCall.followup).toHaveBeenCalledTimes(1)

    const resumePlain = makeInvocation(`resume ${draftId}`)
    const resumePlainRes = await executeVeCommand(ctx, resumePlain.invocation, env)
    expect(resumePlainRes.kind).toBe('success')
    expect(resumePlainRes.text).not.toContain('manual edit captured')
    expect(resumePlain.followup).toHaveBeenCalledTimes(1)

    const resumeMissing = await executeVeCommand(ctx, makeInvocation('resume missing-id').invocation, env)
    expect(resumeMissing.kind).toBe('error')

    // 4. Removed /ve revise returns unknown subcommand error
    const reviseRemoved = await executeVeCommand(ctx, makeInvocation(`revise ${draftId} clarify whitelist`).invocation, env)
    expect(reviseRemoved.kind).toBe('error')
    expect(reviseRemoved.text).toContain('Unknown /ve subcommand "revise"')

    // 5. /ve audit default revisable, --read-only --max-rounds 3, rejected --loop, and error on missing draft
    const auditDefault = await executeVeCommand(ctx, makeInvocation(`audit ${draftId}`).invocation, env)
    expect(auditDefault.kind).toBe('success')
    expect(auditDefault.text).toContain('revisable (max_rounds=3)')

    const auditReadOnly = await executeVeCommand(ctx, makeInvocation(`audit ${draftId} --read-only --max-rounds 3`).invocation, env)
    expect(auditReadOnly.kind).toBe('success')
    expect(auditReadOnly.text).toContain('read-only (max_rounds=3)')

    const auditRemovedLoop = await executeVeCommand(ctx, makeInvocation(`audit ${draftId} --loop`).invocation, env)
    expect(auditRemovedLoop.kind).toBe('error')
    expect(auditRemovedLoop.text).toContain('--loop')

    const auditMissing = await executeVeCommand(ctx, makeInvocation('audit missing-id').invocation, env)
    expect(auditMissing.kind).toBe('error')

    // 6. /ve freeze (rejected on incomplete draft, succeeds on valid draft)
    const freezeFail = await executeVeCommand(ctx, makeInvocation(`freeze ${draftId}`).invocation, env)
    expect(freezeFail.kind).toBe('error')
    expect(freezeFail.text).toContain('Freeze rejected')

    const cleanPrompt = [
      '# Clean Prompt',
      '## 目标\n- Done',
      '## 非目标\n- None',
      '## 写入白名单\n- src/**',
      '## Oracle\n- 1+1=2',
      '## DoD\n- Green',
    ].join('\n')
    const readyDraft = await createDraft(repo, 'ready task', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const freezeOk = await executeVeCommand(ctx, makeInvocation(`freeze ${readyDraft.draft_id}`).invocation, env)
    expect(freezeOk.kind).toBe('success')
    expect(freezeOk.text).toContain(`.memory/ve/prompts/${readyDraft.draft_id}.md`)
    expect(freezeOk.text).toContain(`/ve run impl ${readyDraft.draft_id}`)

    // Basis drift on disk causes CLI /ve freeze to reject with BASIS_STALE (Gate 7)
    const driftDraft = await createDraft(repo, 'drift task', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const specFile = join(ceiling, 'veh', 've', '01-prompt-spec.md')
    await writeFile(specFile, '# Modified basis spec on disk\n', 'utf8')
    const freezeDrift = await executeVeCommand(ctx, makeInvocation(`freeze ${driftDraft.draft_id}`).invocation, env)
    expect(freezeDrift.kind).toBe('error')
    expect(freezeDrift.text).toContain('Gate 7')
    expect(freezeDrift.text).toContain('BASIS_STALE')

    // Supersede via /ve resume on frozen draft
    const frozenState = await readDraftState(repo, readyDraft.draft_id)
    expect(frozenState?.frozen_export_sha256).toMatch(/^[a-f0-9]{64}$/)
    const readyDir = getDraftDir(repo, readyDraft.draft_id)
    const supReviewPath = join(readyDir, 'reviews', 'rev-sup.json')
    await writeFile(supReviewPath, JSON.stringify({
      review_id: 'rev-sup',
      draft_id: readyDraft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: frozenState!.frozen_export_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    }))
    const supCall = makeInvocation(`resume ${readyDraft.draft_id} ${supReviewPath}`)
    const supRes = await executeVeCommand(ctx, supCall.invocation, env)
    expect(supRes.kind).toBe('success')
    expect(supRes.text).toContain('Superseded')
    expect(supCall.followup).toHaveBeenCalledTimes(1)

    // 7. /ve review (empty -> with proposal) and /ve decide (error + success)
    const emptyReview = await executeVeCommand(ctx, makeInvocation('review').invocation, env)
    expect(emptyReview.kind).toBe('success')
    expect(emptyReview.text).toContain('No proposals to review')

    const queueDir = join(repo, '.memory', 've', 'lessons')
    await mkdir(queueDir, { recursive: true })
    await writeFile(join(queueDir, 'pending_global_backprop.jsonl'), `${JSON.stringify({
      prop_id: 'PROP-H1',
      run_id: 'run-h1',
      target_file: '03-lessons.md',
      summary: 'Handler proposal',
      patch: '- handler lesson',
      status: 'unreviewed',
    })}\n`)

    const populatedReview = await executeVeCommand(ctx, makeInvocation('review').invocation, env)
    expect(populatedReview.kind).toBe('success')
    expect(populatedReview.text).toContain('PROP-H1')

    const decideErr = await executeVeCommand(ctx, makeInvocation('decide PROP-NONE rejected').invocation, env)
    expect(decideErr.kind).toBe('error')

    const decideOk = await executeVeCommand(ctx, makeInvocation('decide PROP-H1 merged_global approved').invocation, env)
    expect(decideOk.kind).toBe('success')
    expect(decideOk.text).toContain('DEC-PROP-H1-r1')

    // 8. Automatic journal reconciliation via /ve review for crashed ledger_committed entry
    await writeFile(join(queueDir, 'pending_global_backprop.jsonl'), `${JSON.stringify({
      prop_id: 'PROP-CRASH-H1',
      run_id: 'run-crash-h1',
      target_file: '03-lessons.md',
      summary: 'Crashed proposal',
      patch: '- crashed lesson',
      status: 'unreviewed',
    })}\n`)
    const journalPath = join(ceiling, 'veh', 've', 'decision_journal.jsonl')
    await writeFile(journalPath, `${JSON.stringify({
      decision_id: 'DEC-PROP-CRASH-H1-r1',
      decision_revision: 1,
      prop_id: 'PROP-CRASH-H1',
      decision: 'local_only',
      stage: 'ledger_committed',
      expected_patch_sha256: sha256Hex('- crashed lesson'),
      source_repo: repo,
      target_file: '03-lessons.md',
      timestamp: '2026-11-28T03:00:00Z',
    })}\n`)
    const reconcileReview = await executeVeCommand(ctx, makeInvocation('review').invocation, env)
    expect(reconcileReview.kind).toBe('success')
    const statusAfterReconcile = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
    expect(statusAfterReconcile.text).toContain('Pending journal entries: 0')
  })

  it('injects Foreman role redlines, weight paths, draft paths, and pending proposal reminders into followup prompts', async () => {
    const ceiling = await makeTempDir('ve-handler-foreman-')
    const repo = join(ceiling, 'repo')
    const queueDir = join(repo, '.memory', 've', 'lessons')
    await mkdir(queueDir, { recursive: true })
    await writeFile(join(queueDir, 'pending_global_backprop.jsonl'), `${JSON.stringify({
      prop_id: 'PROP-REMIND-1',
      run_id: 'run-r1',
      target_file: '03-lessons.md',
      summary: 'Pending proposal',
      patch: '- lesson',
      status: 'unreviewed',
    })}\n`)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    const taskCall = makeInvocation('task harden foreman wake-up prompt')
    const taskRes = await executeVeCommand(ctx, taskCall.invocation, env)
    expect(taskRes.kind).toBe('success')
    expect(taskCall.followup).toHaveBeenCalledTimes(1)
    const msg = taskCall.followup.mock.calls[0]?.[0] as { content: { type: string; text?: string }[] }
    const text = msg.content.find(c => c.type === 'text')?.text ?? ''
    expect(text).toContain('[VE Foreman Role & Hard Redlines]')
    expect(text).toContain('NEVER spawn or start Team Lead')
    expect(text).toContain(join(ceiling, 'veh', 've'))
    expect(text).toContain('Pending unreviewed global backprop proposals: 1')
    expect(text).toContain('/ve review')
    expect(text).not.toContain('/ve revise')

    const zeroPrompt = buildForemanFollowupPrompt({
      headline: 'Created draft d-0',
      repoRoot: repo,
      globalVeDir: join(ceiling, 'veh', 've'),
      draftId: 'd-0',
      draftDir: getDraftDir(repo, 'd-0'),
      versionFile: 'versions/v001.md',
      pendingProposalCount: 0,
    })
    expect(zeroPrompt).toContain('Pending unreviewed global backprop proposals: 0.')
    expect(zeroPrompt).toContain('/ve freeze d-0')
    expect(zeroPrompt).toContain('/ve resume d-0 [instruction]')
    expect(zeroPrompt).not.toContain('/ve revise')

    // Bare /ve task wakes Foreman in standby intake mode without creating an empty draft
    const standbyRepo = join(ceiling, 'standby-repo')
    await mkdir(standbyRepo, { recursive: true })
    const standbyCall = makeInvocation('task')
    const standbyRes = await executeVeCommand(makeCtx(standbyRepo), standbyCall.invocation, env)
    expect(standbyRes.kind).toBe('success')
    expect(standbyRes.text).toContain('no draft created yet')
    expect(standbyCall.followup).toHaveBeenCalledTimes(1)
    const standbyMsg = standbyCall.followup.mock.calls[0]?.[0] as { content: { type: string; text?: string }[] }
    const standbyText = standbyMsg.content.find(c => c.type === 'text')?.text ?? ''
    expect(standbyText).toContain('standby intake mode')
    expect(standbyText).toContain('/ve task <refined_requirement>')
    const standbyStatus = await executeVeCommand(makeCtx(standbyRepo), makeInvocation('status').invocation, env)
    expect(standbyStatus.text).toContain('Active drafts: none')
  })

  it('enforces Foreman/Team Lead boundary redlines, preserves attachments first, and covers pendingProposalCount 0 and >0 across all 3 followup entries', async () => {
    const assertBoundaryPrompt = (text: string, repoRoot: string, globalVeDir: string): void => {
      expect(text).toContain('[VE Foreman Role & Hard Redlines]')
      expect(text).toContain('Allowed read-only scope: you MAY read relevant repository code (read-only)')
      expect(text).toContain('7 Hard Redlines (STRICTLY FORBIDDEN for Foreman):')
      expect(text).toContain('NEVER modify production source or test code.')
      expect(text).toContain('NEVER run tests or reproduction commands.')
      expect(text).toContain('NEVER pre-prescribe concrete code implementations or fix plans in advance')
      expect(text).toContain('NEVER spawn or start Team Lead.')
      expect(text).toContain('NEVER write directly to `.memory/ve/prompts/`')
      expect(text).toContain('NEVER modify global `~/.veh/ve/` weights.')
      expect(text).toContain('NEVER modify `CONSTITUTION.md`.')
      expect(text).toContain(globalVeDir)
      expect(text).toContain(join(repoRoot, '.memory', 've'))
      expect(text).toContain(join(repoRoot, 'AGENTS.md'))
      expect(text).not.toContain('DO NOT deep-read business implementation source code')
      expect(text).not.toContain('Allowed lightweight read scope ONLY')
      expect(text).not.toContain('/ve revise')
    }

    const extractFollowupText = (
      followup: ReturnType<typeof vi.fn>,
      expectedAttachment: unknown,
    ): string => {
      expect(followup).toHaveBeenCalledTimes(1)
      const msg = followup.mock.calls[0]?.[0] as { content: { type: string; text?: string }[] }
      expect(msg.content).toHaveLength(2)
      expect(msg.content[0]).toEqual(expectedAttachment)
      expect(msg.content[1]?.type).toBe('text')
      return msg.content[1]?.text ?? ''
    }

    const ceiling = await makeTempDir('ve-handler-boundary-')
    const vehHome = join(ceiling, 'veh')
    const globalVeDir = join(vehHome, 've')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const attachmentBlock = makeSampleAttachment('att-ve-boundary')
    const sampleAttachments: CommandInvocation['attachments'] = [attachmentBlock]

    // Branch A: pendingProposalCount === 0 across all 3 followup entries
    const zeroRepo = join(ceiling, 'repo-zero')
    await mkdir(zeroRepo, { recursive: true })
    const zeroCtx = makeCtx(zeroRepo)

    // 1. Bare /ve task (standby intake mode)
    const bareTaskCall = makeInvocation('task', { attachments: sampleAttachments })
    const bareTaskRes = await executeVeCommand(zeroCtx, bareTaskCall.invocation, env)
    expect(bareTaskRes.kind).toBe('success')
    const bareTaskText = extractFollowupText(bareTaskCall.followup, attachmentBlock)
    assertBoundaryPrompt(bareTaskText, zeroRepo, globalVeDir)
    expect(bareTaskText).toContain('standby intake mode')
    expect(bareTaskText).toContain('Pending unreviewed global backprop proposals: 0.')
    expect(bareTaskText).not.toContain('/ve review')

    // 2. /ve task <req>
    const reqTaskCall = makeInvocation('task enforce foreman redline', { attachments: sampleAttachments })
    const reqTaskRes = await executeVeCommand(zeroCtx, reqTaskCall.invocation, env)
    expect(reqTaskRes.kind).toBe('success')
    const draftId = /Created draft (\S+)/u.exec(reqTaskRes.text ?? '')![1]!
    const reqTaskText = extractFollowupText(reqTaskCall.followup, attachmentBlock)
    assertBoundaryPrompt(reqTaskText, zeroRepo, globalVeDir)
    expect(reqTaskText).toContain('Draft planning only:')
    expect(reqTaskText).toContain('Pending unreviewed global backprop proposals: 0.')
    expect(reqTaskText).not.toContain('/ve review')

    // 3. /ve resume <id> [instruction]
    const resumeCall = makeInvocation(`resume ${draftId} tighten scope`, { attachments: sampleAttachments })
    const resumeRes = await executeVeCommand(zeroCtx, resumeCall.invocation, env)
    expect(resumeRes.kind).toBe('success')
    const resumeText = extractFollowupText(resumeCall.followup, attachmentBlock)
    assertBoundaryPrompt(resumeText, zeroRepo, globalVeDir)
    expect(resumeText).toContain('Draft planning only:')
    expect(resumeText).toContain('Pending unreviewed global backprop proposals: 0.')
    expect(resumeText).not.toContain('/ve review')

    // Branch B: pendingProposalCount > 0 across all 3 followup entries
    const pendingRepo = join(ceiling, 'repo-pending')
    const queueDir = join(pendingRepo, '.memory', 've', 'lessons')
    await mkdir(queueDir, { recursive: true })
    await writeFile(join(queueDir, 'pending_global_backprop.jsonl'), `${JSON.stringify({
      prop_id: 'PROP-BOUNDARY-1',
      run_id: 'run-boundary-1',
      target_file: '03-lessons.md',
      summary: 'Pending boundary proposal',
      patch: '- boundary lesson',
      status: 'unreviewed',
    })}\n`)
    const pendingCtx = makeCtx(pendingRepo)

    const pBareCall = makeInvocation('task', { attachments: sampleAttachments })
    expect((await executeVeCommand(pendingCtx, pBareCall.invocation, env)).kind).toBe('success')
    const pBareText = extractFollowupText(pBareCall.followup, attachmentBlock)
    assertBoundaryPrompt(pBareText, pendingRepo, globalVeDir)
    expect(pBareText).toContain('Pending unreviewed global backprop proposals: 1')
    expect(pBareText).toContain('/ve review')

    const pReqCall = makeInvocation('task scoped with pending proposal', { attachments: sampleAttachments })
    const pReqRes = await executeVeCommand(pendingCtx, pReqCall.invocation, env)
    expect(pReqRes.kind).toBe('success')
    const pDraftId = /Created draft (\S+)/u.exec(pReqRes.text ?? '')![1]!
    const pReqText = extractFollowupText(pReqCall.followup, attachmentBlock)
    assertBoundaryPrompt(pReqText, pendingRepo, globalVeDir)
    expect(pReqText).toContain('Pending unreviewed global backprop proposals: 1')
    expect(pReqText).toContain('/ve review')

    const pResumeCall = makeInvocation(`resume ${pDraftId}`, { attachments: sampleAttachments })
    expect((await executeVeCommand(pendingCtx, pResumeCall.invocation, env)).kind).toBe('success')
    const pResumeText = extractFollowupText(pResumeCall.followup, attachmentBlock)
    assertBoundaryPrompt(pResumeText, pendingRepo, globalVeDir)
    expect(pResumeText).toContain('Pending unreviewed global backprop proposals: 1')
    expect(pResumeText).toContain('/ve review')

    const pResumeInstCall = makeInvocation(`resume ${pDraftId} add oracle`, { attachments: sampleAttachments })
    expect((await executeVeCommand(pendingCtx, pResumeInstCall.invocation, env)).kind).toBe('success')
    const pResumeInstText = extractFollowupText(pResumeInstCall.followup, attachmentBlock)
    assertBoundaryPrompt(pResumeInstText, pendingRepo, globalVeDir)
    expect(pResumeInstText).toContain('Pending unreviewed global backprop proposals: 1')
    expect(pResumeInstText).toContain('/ve review')

    // Oracle-1: active draft followup prompts enforce immutable version creation while standby omits draft-only rule
    expect(bareTaskText).not.toContain('Immutable draft versions (STRICT)')
    for (const draftFollowup of [reqTaskText, resumeText, pReqText, pResumeText, pResumeInstText]) {
      expect(draftFollowup).toContain('Immutable draft versions (STRICT)')
      expect(draftFollowup).toContain('NEVER edit or overwrite any existing `versions/vNNN.md` in place')
      expect(draftFollowup).toContain('versions/v(NNN+1).md')
      expect(draftFollowup).toContain('state.json')
    }
  })

  it('reports capturedManualEdit in /ve audit output when disk hash drift is ingested and omits it when clean (Oracle-2)', async () => {
    const ceiling = await makeTempDir('ve-handler-audit-drift-')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    const taskRes = await executeVeCommand(ctx, makeInvocation('task audit drift handler check').invocation, env)
    expect(taskRes.kind).toBe('success')
    const draftId = /Created draft (\S+)/u.exec(taskRes.text ?? '')![1]!
    const draftDir = getDraftDir(repo, draftId)

    // Clean draft -> capturedManualEdit === false -> no manual edit suffix
    const cleanAudit = await executeVeCommand(ctx, makeInvocation(`audit ${draftId}`).invocation, env)
    expect(cleanAudit.kind).toBe('success')
    expect(cleanAudit.text).not.toContain('manual edit captured into new version')

    // Mutate v001.md on disk -> default revisable /ve audit captures into v002.md and reports it
    const editedV1 = '# Manually edited v001 on disk\n'
    await writeFile(join(draftDir, 'versions/v001.md'), editedV1, 'utf8')
    const driftSingle = await executeVeCommand(ctx, makeInvocation(`audit ${draftId}`).invocation, env)
    expect(driftSingle.kind).toBe('success')
    expect(driftSingle.text).toContain('audit_prompt_v002.md')
    expect(driftSingle.text).toContain(sha256Hex(editedV1))
    expect(driftSingle.text).toContain('(manual edit captured into new version)')

    // Mutate v002.md on disk -> --read-only /ve audit captures into v003.md and reports it
    const editedV2 = '# Manually edited v002 on disk\n'
    await writeFile(join(draftDir, 'versions/v002.md'), editedV2, 'utf8')
    const driftReadOnly = await executeVeCommand(ctx, makeInvocation(`audit ${draftId} --read-only --max-rounds 2`).invocation, env)
    expect(driftReadOnly.kind).toBe('success')
    expect(driftReadOnly.text).toContain('audit_prompt_v003.md')
    expect(driftReadOnly.text).toContain(sha256Hex(editedV2))
    expect(driftReadOnly.text).toContain('(manual edit captured into new version)')
  })

  it('BUG_REPRO & PRESERVATION (Oracle-1 & Oracle-5): hides non-user /ve review validation warnings from users while preserving valid proposals and Foreman boundaries', async () => {
    const ceiling = await makeTempDir('ve-handler-oracle15-')
    const repo = join(ceiling, 'repo')
    await mkdir(join(repo, '.memory', 've', 'lessons'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'runs', '2026-11-29_bad_manifest'), { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    // AIOS-style corrupted manifest ("schema_version": "2.0" + missing fields) + proposal missing summary
    await writeFile(
      join(repo, '.memory', 've', 'runs', '2026-11-29_bad_manifest', 'manifest.json'),
      JSON.stringify({ schema_version: '2.0', run_id: 'run-bad-manifest', lifecycle_state: 'finalized' }),
      'utf8',
    )
    await writeFile(
      join(repo, '.memory', 've', 'lessons', 'pending_global_backprop.jsonl'),
      `${JSON.stringify({
        prop_id: 'PROP-BAD-1',
        source_run_id: 'run-bad',
        target_file: '03-lessons.md',
        patch: '- missing summary',
        status: 'unreviewed',
      })}\n`,
      'utf8',
    )

    // Case 1: 0 valid proposals + corrupt files -> clean user output with ZERO Validation warnings leaked
    const emptyWithWarnings = await executeVeCommand(ctx, makeInvocation('review').invocation, env)
    expect(emptyWithWarnings.kind).toBe('success')
    expect(emptyWithWarnings.text).toContain('No proposals to review')
    expect(emptyWithWarnings.text).not.toContain('Validation warnings')
    expect(emptyWithWarnings.text).not.toContain('manifest.json')
    expect(emptyWithWarnings.text).not.toContain('pending_global_backprop.jsonl')
    expect(emptyWithWarnings.text).not.toContain('undefined')

    // Case 2: Valid proposal alongside malformed proposal -> lists valid proposal cleanly with ZERO Validation warnings leaked
    await writeFile(
      join(repo, '.memory', 've', 'lessons', 'pending_global_backprop.jsonl'),
      [
        JSON.stringify({
          prop_id: 'PROP-BAD-1',
          source_run_id: 'run-bad',
          target_file: '03-lessons.md',
          patch: '- missing summary',
          status: 'unreviewed',
        }),
        JSON.stringify({
          prop_id: 'PROP-GOOD-1',
          run_id: 'run-good',
          target_file: '03-lessons.md',
          summary: 'Valid summary text',
          patch: '- valid lesson',
          status: 'unreviewed',
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const validWithWarnings = await executeVeCommand(ctx, makeInvocation('review').invocation, env)
    expect(validWithWarnings.kind).toBe('success')
    expect(validWithWarnings.text).toContain('PROP-GOOD-1 [03-lessons.md]: Valid summary text')
    expect(validWithWarnings.text).not.toContain('Validation warnings')
    expect(validWithWarnings.text).not.toContain('manifest.json')
    expect(validWithWarnings.text).not.toContain('undefined')

    // Oracle-5 (BUG_REPRO & PRESERVATION): Foreman boundary, 7 Hard Redlines & /tmp/ long /ve task delivery
    const standbyPrompt = buildForemanFollowupPrompt({
      headline: 'Standby',
      repoRoot: repo,
      globalVeDir: join(ceiling, 'veh', 've'),
      pendingProposalCount: 0,
    })
    expect(standbyPrompt).toContain('Root-cause & user-question boundary (STRICT)')
    expect(standbyPrompt).toContain('NEVER overstep to diagnose root causes or prescribe fix plans on behalf of the Team Lead')
    expect(standbyPrompt).toContain("pass 100% of the user's questions, doubts, and original requirements verbatim to the downstream Team Lead")
    expect(standbyPrompt).toContain('  1. NEVER modify production source or test code.')
    expect(standbyPrompt).toContain('  7. NEVER modify `CONSTITUTION.md`.')
    expect(standbyPrompt).toContain('Long `/ve task` command delivery:')
    expect(standbyPrompt).toContain('/tmp/')
    expect(standbyPrompt).toContain('Markdown fenced code block')
    expect(standbyPrompt).toContain('clickable file path link')
    expect(standbyPrompt).not.toContain('/ve review')
    expect(standbyPrompt).not.toContain('ve_check_draft')
    expect(standbyPrompt).not.toContain('/ve check ')

    const activeDraftPrompt = buildForemanFollowupPrompt({
      headline: 'Active draft d-9',
      repoRoot: repo,
      globalVeDir: join(ceiling, 'veh', 've'),
      draftId: 'd-9',
      draftDir: getDraftDir(repo, 'd-9'),
      versionFile: 'versions/v001.md',
      pendingProposalCount: 0,
    })
    expect(activeDraftPrompt).toContain('ve_check_draft')
    expect(activeDraftPrompt).toContain('does NOT violate Hard Redline #2')
    expect(activeDraftPrompt).toContain('/ve check d-9')
    expect(activeDraftPrompt).toContain('Markdown fenced code block')
  })

  it('executes /ve check <draft_id> syncing global seeds while keeping repo .memory/, workspaces.json, draft locks, and agent.followup untouched (Oracle 4 & 5)', async () => {
    const ceiling = await makeTempDir('ve-handler-check-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    // 1. Missing draft on uninitialized VEH_HOME: syncs global seeds, fails gate check, zero repo .memory/, no workspaces.json, no followup
    const missingCall = makeInvocation('check missing-draft')
    const missingRes = await executeVeCommand(ctx, missingCall.invocation, env)
    expect(missingRes.kind).toBe('error')
    expect(missingRes.text).toContain('VE Draft Gate Check FAILED for missing-draft')
    expect(missingCall.followup).not.toHaveBeenCalled()
    expect(existsSync(join(vehHome, 've', 'meta.json'))).toBe(true)
    expect(existsSync(join(vehHome, 've', 'workspaces.json'))).toBe(false)
    expect(existsSync(join(repo, '.memory'))).toBe(false)

    // 2. Incomplete draft fails with detailed gate issues and leaves zero lock files or .memory/ve/prompts/
    const incompleteDraft = await createDraft(repo, 'incomplete check draft', { env })
    const failCall = makeInvocation(`check ${incompleteDraft.draft_id}`)
    const failRes = await executeVeCommand(ctx, failCall.invocation, env)
    expect(failRes.kind).toBe('error')
    expect(failRes.text).toContain(`VE Draft Gate Check FAILED for ${incompleteDraft.draft_id}`)
    expect(failRes.text).toContain('Gate 5')
    expect(failCall.followup).not.toHaveBeenCalled()
    expect(existsSync(join(repo, '.memory', 've', 'prompts'))).toBe(false)
    const incompleteEntries = await readdir(getDraftDir(repo, incompleteDraft.draft_id))
    expect(incompleteEntries.some(e => e.includes('.lock'))).toBe(false)

    // 3. Clean draft passes with formatted summary and zero repo writes or workspaces.json
    const cleanPrompt = [
      '# Clean Prompt',
      '## 目标\n- Done',
      '## 非目标\n- None',
      '## 写入白名单\n- src/**',
      '## Oracle\n- 1+1=2',
      '## DoD\n- Green',
    ].join('\n')
    const readyDraft = await createDraft(repo, 'ready check draft', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const passCall = makeInvocation(`check ${readyDraft.draft_id}`)
    const passRes = await executeVeCommand(ctx, passCall.invocation, env)
    expect(passRes.kind).toBe('success')
    expect(passRes.text).toContain(`VE Draft Gate Check PASSED for ${readyDraft.draft_id}`)
    expect(passRes.text).toContain('versions/v001.md')
    expect(passCall.followup).not.toHaveBeenCalled()
    expect(existsSync(join(repo, '.memory', 've', 'prompts'))).toBe(false)
    expect(existsSync(join(vehHome, 've', 'workspaces.json'))).toBe(false)

    // Direct unit check on formatDraftGateCheckResult helper
    expect(formatDraftGateCheckResult({
      ok: true,
      draft_id: 'd-fmt',
      status: 'DRAFTING',
      revision: 2,
      current_version_file: 'versions/v002.md',
      failures: [],
    })).toBe('VE Draft Gate Check PASSED for d-fmt [DRAFTING, v002, versions/v002.md]: all freeze gates passed.')
  })

  it('BUG_REPRO & PRESERVATION: active draft prompt adds language-agnostic lint/pre-commit DoD guidance while standby omits it', () => {
    const repo = '/tmp/ve-handler-lint-guidance-repo'
    const globalVeDir = '/tmp/ve-handler-lint-guidance-veh/ve'

    const activePrompt = buildForemanFollowupPrompt({
      headline: 'Active draft d-lint',
      repoRoot: repo,
      globalVeDir,
      draftId: 'd-lint',
      draftDir: getDraftDir(repo, 'd-lint'),
      versionFile: 'versions/v001.md',
      pendingProposalCount: 0,
    })

    // BUG_REPRO: active draft prompt guides Foreman to extract concrete executable test/typecheck/lint/pre-commit commands
    expect(activePrompt).toContain('Executable verification commands in DoD (language-agnostic)')
    expect(activePrompt).toContain('AGENTS.md')
    expect(activePrompt).toContain('Linter / pre-commit equivalent read-only static check commands')
    expect(activePrompt).toContain('git commit')
    expect(activePrompt).toContain('never rely on commit hooks as a fallback')

    // Language-agnostic guardrail: no single-repo linter command hardcoding
    for (const forbidden of ['oxlint', 'pnpm run lint', 'run-oxlint', '.oxlintrc']) {
      expect(activePrompt.toLowerCase()).not.toContain(forbidden)
    }

    // PRESERVATION: 7 Hard Redlines, ve_check_draft loop, and /tmp/ fence remain intact
    expect(activePrompt).toContain('7 Hard Redlines (STRICTLY FORBIDDEN for Foreman):')
    expect(activePrompt).toContain('ve_check_draft')
    expect(activePrompt).toContain('Markdown fenced code block')

    // PRESERVATION: standby intake mode omits active-draft-only DoD guidance while keeping redlines and /tmp/ fence
    const standbyPrompt = buildForemanFollowupPrompt({
      headline: 'Standby intake',
      repoRoot: repo,
      globalVeDir,
      pendingProposalCount: 0,
    })
    expect(standbyPrompt).toContain('standby intake mode')
    expect(standbyPrompt).not.toContain('Executable verification commands in DoD (language-agnostic)')
    expect(standbyPrompt).not.toContain('Linter / pre-commit equivalent read-only static check commands')
    expect(standbyPrompt).not.toContain('ve_check_draft')
    expect(standbyPrompt).toContain('7 Hard Redlines (STRICTLY FORBIDDEN for Foreman):')
    expect(standbyPrompt).toContain('Markdown fenced code block')
  })

  it('END_TO_END_HANDLER: executes unambiguous shorthand subcommands equivalently and fails closed on ambiguous prefixes', async () => {
    const ceiling = await makeTempDir('ve-handler-shorthand-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    // 1. Ambiguous shorthand fails closed with zero followup and zero disk writes
    const ambCall = makeInvocation('re d-1')
    const ambRes = await executeVeCommand(ctx, ambCall.invocation, env)
    expect(ambRes.kind).toBe('error')
    expect(ambRes.text).toBe('Ambiguous /ve subcommand "re": matches resume, review.')
    expect(ambCall.followup).not.toHaveBeenCalled()
    expect(existsSync(vehHome)).toBe(false)

    // 2. /ve s matches /ve status and syncs global seeds
    const shortStatus = await executeVeCommand(ctx, makeInvocation('s').invocation, env)
    const fullStatus = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
    expect(shortStatus.kind).toBe('success')
    expect(shortStatus.text).toBe(fullStatus.text)
    expect(shortStatus.text).toContain('VE Status (read-only)')
    expect(shortStatus.text).toContain(`Seed Version: ${SEED_VERSION}`)

    // 3. /ve rev uniquely resolves to /ve review
    const revShort = await executeVeCommand(ctx, makeInvocation('rev').invocation, env)
    expect(revShort.kind).toBe('success')
    expect(revShort.text).toContain('No proposals to review')

    // 4. /ve ch <draftId> matches /ve check <draftId>
    const cleanPrompt = [
      '# Clean Prompt',
      '## 目标\n- Done',
      '## 非目标\n- None',
      '## 写入白名单\n- src/**',
      '## Oracle\n- 1+1=2',
      '## DoD\n- Green',
    ].join('\n')
    const readyDraft = await createDraft(repo, 'shorthand check draft', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const shortCheckCall = makeInvocation(`ch ${readyDraft.draft_id}`)
    const shortCheck = await executeVeCommand(ctx, shortCheckCall.invocation, env)
    const fullCheck = await executeVeCommand(ctx, makeInvocation(`check ${readyDraft.draft_id}`).invocation, env)
    expect(shortCheck.kind).toBe('success')
    expect(shortCheck.text).toBe(fullCheck.text)
    expect(shortCheck.text).toContain(`VE Draft Gate Check PASSED for ${readyDraft.draft_id}`)
    expect(shortCheckCall.followup).not.toHaveBeenCalled()

    // 5. /ve d PROP-H1 me approved resolves both subcommand and decision enum end-to-end
    const queueDir = join(repo, '.memory', 've', 'lessons')
    await mkdir(queueDir, { recursive: true })
    await writeFile(join(queueDir, 'pending_global_backprop.jsonl'), `${JSON.stringify({
      prop_id: 'PROP-H1',
      run_id: 'run-h1',
      target_file: '03-lessons.md',
      summary: 'Shorthand handler proposal',
      patch: '- shorthand handler lesson',
      status: 'unreviewed',
    })}\n`)
    const decideCall = makeInvocation('d PROP-H1 me approved')
    const decideRes = await executeVeCommand(ctx, decideCall.invocation, env)
    expect(decideRes.kind).toBe('success')
    expect(decideRes.text).toContain('DEC-PROP-H1-r1')
    expect(decideCall.followup).not.toHaveBeenCalled()
  })

  it('BUG_REPRO & VALIDATION_AUDIT_REGRESSION: injects repo artifact backlog only into internal Foreman agent.followup (never user CommandResult.text) across all 3 entry points and truncates >5 issues', async () => {
    const ceiling = await makeTempDir('ve-handler-backlog-')
    const repo = join(ceiling, 'repo')
    const runId = '2026-12-03_0001_bad_manifest'
    await mkdir(join(repo, '.memory', 've', 'runs', runId), { recursive: true })
    await writeFile(
      join(repo, '.memory', 've', 'runs', runId, 'manifest.json'),
      JSON.stringify({ schema_version: '2.0', run_id: runId, lifecycle_state: 'active' }),
      'utf8',
    )
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)
    const getFollowupText = (followup: ReturnType<typeof vi.fn>): string => {
      const msg = followup.mock.calls[0]?.[0] as { content?: { type: string; text?: string }[] }
      return msg.content?.find(c => c.type === 'text')?.text ?? ''
    }

    // 1. /ve task (standby)
    const standbyCall = makeInvocation('task')
    const standbyRes = await executeVeCommand(ctx, standbyCall.invocation, env)
    expect(standbyRes.kind).toBe('success')
    expect(standbyRes.text).not.toContain('Validation')
    expect(standbyRes.text).not.toContain('manifest.json')
    const standbyFollowup = getFollowupText(standbyCall.followup)
    expect(standbyFollowup).toContain('[Repo VE Artifact Validation Backlog (Internal — Do NOT surface to user)]')
    expect(standbyFollowup).toContain('ve_check_artifacts')
    expect(standbyFollowup).toContain(`.memory/ve/runs/${runId}/manifest.json`)

    // 2. /ve task <requirement>
    const createCall = makeInvocation('task fix backlog')
    const createRes = await executeVeCommand(ctx, createCall.invocation, env)
    expect(createRes.kind).toBe('success')
    expect(createRes.text).not.toContain('manifest.json')
    const draftId = /Created draft (\S+)/u.exec(createRes.text ?? '')![1]!
    expect(getFollowupText(createCall.followup)).toContain('[Repo VE Artifact Validation Backlog (Internal — Do NOT surface to user)]')

    // 3. /ve resume <draft_id> (both plain and with instruction)
    const resumeCall = makeInvocation(`resume ${draftId}`)
    const resumeRes = await executeVeCommand(ctx, resumeCall.invocation, env)
    expect(resumeRes.kind).toBe('success')
    expect(resumeRes.text).not.toContain('manifest.json')
    expect(getFollowupText(resumeCall.followup)).toContain('[Repo VE Artifact Validation Backlog (Internal — Do NOT surface to user)]')

    const resumeInstCall = makeInvocation(`resume ${draftId} tighten scope`)
    const resumeInstRes = await executeVeCommand(ctx, resumeInstCall.invocation, env)
    expect(resumeInstRes.kind).toBe('success')
    expect(resumeInstRes.text).not.toContain('manifest.json')
    expect(getFollowupText(resumeInstCall.followup)).toContain('[Repo VE Artifact Validation Backlog (Internal — Do NOT surface to user)]')

    // 4. After repairing manifest.json, checkRepoArtifacts clears to 0 issues
    const sha = 'a'.repeat(64)
    await writeFile(
      join(repo, '.memory', 've', 'runs', runId, 'manifest.json'),
      JSON.stringify({
        schema_version: 2,
        run_id: runId,
        repo_root: repo,
        draft_id: draftId,
        task_prompt: `.memory/ve/prompts/${draftId}.md`,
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
        frozen_contracts: {},
        runtime_meta: { agents: [] },
        attempts: [],
        comparisons: [],
        verifications: [],
        applied_lessons: [],
        new_proposal_ids: [],
      }),
      'utf8',
    )
    const { checkRepoArtifacts } = await import('../src/artifacts.ts')
    expect((await checkRepoArtifacts(repo)).ok).toBe(true)

    // 5. buildForemanFollowupPrompt truncates >5 issues and includes line number when present
    const manyIssues = Array.from({ length: 7 }, (_, i) => ({
      kind: 'proposal_queue' as const,
      owner: 'foreman' as const,
      file: '.memory/ve/lessons/pending_global_backprop.jsonl',
      code: 'schema_invalid',
      message: `Issue ${i + 1}`,
      ...(i === 0 ? { line: 3 } : {}),
    }))
    const truncated = buildForemanFollowupPrompt({
      headline: 'Standby',
      repoRoot: repo,
      globalVeDir: join(ceiling, 'veh', 've'),
      pendingProposalCount: 0,
      repoArtifactIssues: manyIssues,
    })
    expect(truncated).toContain('.memory/ve/lessons/pending_global_backprop.jsonl:3: Issue 1')
    expect(truncated).toContain('Issue 5')
    expect(truncated).not.toContain('Issue 6')
    expect(truncated).toContain('... and 2 more issue(s); call `ve_check_artifacts` to inspect the full list.')

    // 6. <= 5 issues omits truncation footer
    const fewIssues = buildForemanFollowupPrompt({
      headline: 'Standby',
      repoRoot: repo,
      globalVeDir: join(ceiling, 'veh', 've'),
      pendingProposalCount: 0,
      repoArtifactIssues: manyIssues.slice(0, 2),
    })
    expect(fewIssues).toContain('Issue 2')
    expect(fewIssues).not.toContain('more issue(s)')
  })

  it('BUG_REPRO & PRESERVATION (Oracle 3): rejects /ve audit on FROZEN with /ve resume guidance, wakes Foreman with natural language or arbitrary local review file on both mutable and FROZEN /ve resume, and enforces Foreman no-filler questioning', async () => {
    const ceiling = await makeTempDir('ve-handler-decouple-')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)
    const getFollowupText = (followup: ReturnType<typeof vi.fn>): string => {
      const msg = followup.mock.calls[0]?.[0] as { content?: { type: string; text?: string }[] }
      return msg.content?.find(c => c.type === 'text')?.text ?? ''
    }

    // 1. buildForemanFollowupPrompt enforces no-filler rule, zero /ve revise, zero review_json_path/--import
    const standbyPrompt = buildForemanFollowupPrompt({
      headline: 'Standby',
      repoRoot: repo,
      globalVeDir: join(ceiling, 'veh', 've'),
      pendingProposalCount: 0,
    })
    expect(standbyPrompt).toContain('User-questioning discipline (STRICT)')
    expect(standbyPrompt).toContain('不得向用户问废话')
    expect(standbyPrompt).toContain('不得提问任何显而易见的选择给用户')
    expect(standbyPrompt).not.toContain('/ve revise')
    expect(standbyPrompt).not.toContain('review_json_path')
    expect(standbyPrompt).not.toContain('--import')

    const activePrompt = buildForemanFollowupPrompt({
      headline: 'Active',
      repoRoot: repo,
      globalVeDir: join(ceiling, 'veh', 've'),
      draftId: 'd-q',
      draftDir: getDraftDir(repo, 'd-q'),
      versionFile: 'versions/v001.md',
      pendingProposalCount: 0,
    })
    expect(activePrompt).toContain('User-questioning discipline (STRICT)')
    expect(activePrompt).toContain('不得向用户问废话')
    expect(activePrompt).toContain('不得提问任何显而易见的选择给用户')
    expect(activePrompt).toContain('/ve resume d-q [instruction]')
    expect(activePrompt).toContain('any local review file in any format')
    expect(activePrompt).not.toContain('/ve revise')
    expect(activePrompt).not.toContain('review_json_path')
    expect(activePrompt).not.toContain('--import')

    // 2. Mutable draft: /ve resume with natural language and non-.json local review file both advance revision and wake Foreman
    // Run /ve status first so global seeds are initialized before createDraft captures basis hashes
    expect((await executeVeCommand(ctx, makeInvocation('status').invocation, env)).kind).toBe('success')
    const cleanPrompt = [
      '# Clean Prompt',
      '## 目标\n- Done',
      '## 非目标\n- None',
      '## 写入白名单\n- src/**',
      '## Oracle\n- 1+1=2',
      '## DoD\n- Green',
    ].join('\n')
    const mutableDraft = await createDraft(repo, 'resume wakeup handler', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })

    const mutableTextCall = makeInvocation(`resume ${mutableDraft.draft_id} 补充异常分支与回滚边界`)
    const mutableTextRes = await executeVeCommand(ctx, mutableTextCall.invocation, env)
    expect(mutableTextRes.kind).toBe('success')
    expect(mutableTextRes.text).not.toContain('review_json_path')
    expect(mutableTextCall.followup).toHaveBeenCalledTimes(1)
    expect(getFollowupText(mutableTextCall.followup)).toContain('Revision instruction: 补充异常分支与回滚边界')

    const mutableMdCall = makeInvocation(`resume ${mutableDraft.draft_id} notes/review.md`)
    const mutableMdRes = await executeVeCommand(ctx, mutableMdCall.invocation, env)
    expect(mutableMdRes.kind).toBe('success')
    expect(mutableMdRes.text).not.toContain('review_json_path')
    expect(mutableMdCall.followup).toHaveBeenCalledTimes(1)
    expect(getFollowupText(mutableMdCall.followup)).toContain('Revision instruction: notes/review.md')

    // /ve audit rejects --import and positional .json without waking Foreman
    for (const badAudit of [
      `audit ${mutableDraft.draft_id} --import reviews/rev-1.json`,
      `audit ${mutableDraft.draft_id} reviews/rev-1.json`,
    ]) {
      const badCall = makeInvocation(badAudit)
      const badRes = await executeVeCommand(ctx, badCall.invocation, env)
      expect(badRes.kind).toBe('error')
      expect(badCall.followup).not.toHaveBeenCalled()
    }

    // 3. Freeze draft -> /ve audit revisable & --read-only rejected with /ve resume <draft_id> [instruction] guidance
    const freezeRes = await executeVeCommand(ctx, makeInvocation(`freeze ${mutableDraft.draft_id}`).invocation, env)
    expect(freezeRes.kind).toBe('success')

    for (const cmd of [
      `audit ${mutableDraft.draft_id}`,
      `audit ${mutableDraft.draft_id} --read-only --max-rounds 2`,
    ]) {
      const call = makeInvocation(cmd)
      const res = await executeVeCommand(ctx, call.invocation, env)
      expect(res.kind).toBe('error')
      expect(res.text).toContain('FROZEN')
      expect(res.text).toContain(`/ve resume ${mutableDraft.draft_id} [instruction]`)
      expect(res.text).not.toContain('/ve revise')
      expect(res.text).not.toContain('review_json_path')
      expect(call.followup).not.toHaveBeenCalled()
    }

    // 4. Oracle 3: /ve resume <frozen_id> <natural_language> supersedes directly and wakes Foreman with instruction
    const textSupCall = makeInvocation(`resume ${mutableDraft.draft_id} tighten acceptance criteria`)
    const textSupRes = await executeVeCommand(ctx, textSupCall.invocation, env)
    expect(textSupRes.kind).toBe('success')
    expect(textSupRes.text).toContain(`Superseded ${mutableDraft.draft_id} -> new draft`)
    expect(textSupRes.text).not.toContain('review_json_path')
    expect(textSupCall.followup).toHaveBeenCalledTimes(1)
    expect(getFollowupText(textSupCall.followup)).toContain('Revision instruction: tighten acceptance criteria')

    // 5. /ve resume <frozen_id> <non-.json local review file> supersedes directly and wakes Foreman
    const mdFrozenDraft = await createDraft(repo, 'frozen md review file resume', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    expect((await executeVeCommand(ctx, makeInvocation(`freeze ${mdFrozenDraft.draft_id}`).invocation, env)).kind).toBe('success')
    const mdSupCall = makeInvocation(`resume ${mdFrozenDraft.draft_id} notes/review.md`)
    const mdSupRes = await executeVeCommand(ctx, mdSupCall.invocation, env)
    expect(mdSupRes.kind).toBe('success')
    expect(mdSupRes.text).toContain(`Superseded ${mdFrozenDraft.draft_id} -> new draft`)
    expect(mdSupCall.followup).toHaveBeenCalledTimes(1)
    expect(getFollowupText(mdSupCall.followup)).toContain('Revision instruction: notes/review.md')

    // 6. PRESERVATION: structured .json review on FROZEN /ve resume still supersedes & wakes Foreman
    const secondDraft = await createDraft(repo, 'frozen ready review resume', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    expect((await executeVeCommand(ctx, makeInvocation(`freeze ${secondDraft.draft_id}`).invocation, env)).kind).toBe('success')
    const secondFrozen = (await readDraftState(repo, secondDraft.draft_id))!
    const secondReadyRev = join(getDraftDir(repo, secondDraft.draft_id), 'reviews', 'rev-frozen-ready.json')
    await writeFile(secondReadyRev, JSON.stringify({
      review_id: 'rev-frozen-ready',
      draft_id: secondDraft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: secondFrozen.frozen_export_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
    }), 'utf8')
    const jsonSupCall = makeInvocation(`resume ${secondDraft.draft_id} reviews/rev-frozen-ready.json`)
    const jsonSupRes = await executeVeCommand(ctx, jsonSupCall.invocation, env)
    expect(jsonSupRes.kind).toBe('success')
    expect(jsonSupRes.text).toContain(`Superseded ${secondDraft.draft_id} -> new draft`)
    expect(jsonSupCall.followup).toHaveBeenCalledTimes(1)
    expect(getFollowupText(jsonSupCall.followup)).toContain('Imported review: rev-frozen-ready.')
  })

  it('BUG_REPRO (Oracle 3): /ve resume <draft_id> without instruction succeeds on mutable and FROZEN drafts (with and without attachments) and wakes Foreman to ask and wait for user input', async () => {
    const ceiling = await makeTempDir('ve-handler-resume-no-inst-')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)
    const getFollowupText = (followup: ReturnType<typeof vi.fn>): string => {
      const msg = followup.mock.calls[0]?.[0] as { content?: { type: string; text?: string }[] }
      return msg.content?.find(c => c.type === 'text')?.text ?? ''
    }
    const sampleAttachment: CommandInvocation['attachments'] = [makeSampleAttachment()]
    const cleanPrompt = [
      '# Clean Prompt',
      '## 目标\n- Done',
      '## 非目标\n- None',
      '## 写入白名单\n- src/**',
      '## Oracle\n- 1+1=2',
      '## DoD\n- Green',
    ].join('\n')

    expect((await executeVeCommand(ctx, makeInvocation('status').invocation, env)).kind).toBe('success')

    // 1. Mutable draft without instruction and without attachments -> no empty version bump, wakes Foreman to ask user
    const mutable = await createDraft(repo, 'mutable no instruction', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const mutableCall = makeInvocation(`resume ${mutable.draft_id}`)
    const mutableRes = await executeVeCommand(ctx, mutableCall.invocation, env)
    expect(mutableRes.kind).toBe('success')
    expect(mutableRes.text).toContain(`Resumed draft ${mutable.draft_id} (versions/v001.md)`)
    expect((await readDraftState(repo, mutable.draft_id))?.revision).toBe(1)
    expect(mutableCall.followup).toHaveBeenCalledTimes(1)
    const mutableFollowup = getFollowupText(mutableCall.followup)
    expect(mutableFollowup).toContain('proactively ask the user concisely')
    expect(mutableFollowup).toContain('wait for their reply before modifying the draft')

    // 2. Mutable draft without instruction WITH attachment -> wakes Foreman to inspect attachment first
    const mutableAttCall = makeInvocation(`resume ${mutable.draft_id}`, { attachments: sampleAttachment })
    const mutableAttRes = await executeVeCommand(ctx, mutableAttCall.invocation, env)
    expect(mutableAttRes.kind).toBe('success')
    expect(mutableAttCall.followup).toHaveBeenCalledTimes(1)
    const mutableAttFollowup = getFollowupText(mutableAttCall.followup)
    expect(mutableAttFollowup).toContain('inspect the attachment(s) first')
    expect((await readDraftState(repo, mutable.draft_id))?.attachment_hashes.length).toBeGreaterThan(0)

    // 3. FROZEN draft without instruction -> supersedes to new draft and wakes Foreman to ask user
    expect((await executeVeCommand(ctx, makeInvocation(`freeze ${mutable.draft_id}`).invocation, env)).kind).toBe('success')
    const frozenCall = makeInvocation(`resume ${mutable.draft_id}`)
    const frozenRes = await executeVeCommand(ctx, frozenCall.invocation, env)
    expect(frozenRes.kind).toBe('success')
    expect(frozenRes.text).toContain(`Superseded ${mutable.draft_id} -> new draft`)
    expect(frozenCall.followup).toHaveBeenCalledTimes(1)
    const frozenFollowup = getFollowupText(frozenCall.followup)
    expect(frozenFollowup).toContain('proactively ask the user concisely')
    expect(frozenFollowup).toContain('wait for their reply before modifying the draft')

    // 4. FROZEN draft without instruction WITH attachment -> supersedes and wakes Foreman to inspect attachment
    const secondFrozen = await createDraft(repo, 'frozen no instruction attachment', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    expect((await executeVeCommand(ctx, makeInvocation(`freeze ${secondFrozen.draft_id}`).invocation, env)).kind).toBe('success')
    const frozenAttCall = makeInvocation(`resume ${secondFrozen.draft_id}`, { attachments: sampleAttachment })
    const frozenAttRes = await executeVeCommand(ctx, frozenAttCall.invocation, env)
    expect(frozenAttRes.kind).toBe('success')
    expect(frozenAttRes.text).toContain(`Superseded ${secondFrozen.draft_id} -> new draft`)
    expect(frozenAttCall.followup).toHaveBeenCalledTimes(1)
    expect(getFollowupText(frozenAttCall.followup)).toContain('inspect the attachment(s) first')
  })

  it('SEED_UPGRADE & BUG_REPRO (Oracle 4 & 5): pre-dispatch ensureSeeds runs before every valid /ve command, upgrades unmodified seeds while preserving user edits and CONSTITUTION.md via sidecars, and never runs on invalid commands', async () => {
    // 1. Blank VEH_HOME: every valid entry point initializes seeds before dispatch
    for (const cmd of ['', 'status', 'check missing-id', 'resume missing-id', 'audit missing-id', 'freeze missing-id', 'decide PROP-NONE rejected']) {
      const ceiling = await makeTempDir('ve-handler-pre-seed-')
      const vehHome = join(ceiling, 'veh')
      const repo = join(ceiling, 'repo')
      await mkdir(repo, { recursive: true })
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        VEH_HOME: vehHome,
        GIT_CEILING_DIRECTORIES: ceiling,
      }
      await executeVeCommand(makeCtx(repo), makeInvocation(cmd).invocation, env)
      expect(existsSync(join(vehHome, 've', 'meta.json'))).toBe(true)
      // Read-only commands must never create workspaces.json or repo .memory/
      if (cmd === '' || cmd === 'status' || cmd.startsWith('check ')) {
        expect(existsSync(join(vehHome, 've', 'workspaces.json'))).toBe(false)
        expect(existsSync(join(repo, '.memory'))).toBe(false)
      }
    }

    // 2. Outdated SEED_VERSION: /ve status upgrades unmodified seeds and keeps user-modified seed & CONSTITUTION.md via sidecar
    const upgradeCeiling = await makeTempDir('ve-handler-seed-upgrade-')
    const upgradeVehHome = join(upgradeCeiling, 'veh')
    const globalVeDir = join(upgradeVehHome, 've')
    const upgradeRepo = join(upgradeCeiling, 'repo')
    await mkdir(globalVeDir, { recursive: true })
    await mkdir(upgradeRepo, { recursive: true })

    const oldUnmodified = '# Old unmodified 00-kickoff\n'
    const userModified = '# User customized 01-prompt-spec\n'
    const userConstitution = '# User immutable constitution\n'
    await writeFile(join(globalVeDir, '00-kickoff.md'), oldUnmodified, 'utf8')
    await writeFile(join(globalVeDir, '01-prompt-spec.md'), userModified, 'utf8')
    await writeFile(join(globalVeDir, CONSTITUTION_FILE), userConstitution, 'utf8')
    await writeFile(join(globalVeDir, 'meta.json'), JSON.stringify({
      schema_version: 1,
      seed_version: '2.0.0',
      files: {
        '00-kickoff.md': sha256Hex(oldUnmodified),
        '01-prompt-spec.md': sha256Hex('# Original unmodified 01-prompt-spec\n'),
      },
    }, null, 2), 'utf8')

    const upgradeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: upgradeVehHome,
      GIT_CEILING_DIRECTORIES: upgradeCeiling,
    }
    const statusCall = makeInvocation('status')
    const statusRes = await executeVeCommand(makeCtx(upgradeRepo), statusCall.invocation, upgradeEnv)
    expect(statusRes.kind).toBe('success')
    expect(statusRes.text).toContain(`Seed Version: ${SEED_VERSION}`)
    expect(statusCall.followup).not.toHaveBeenCalled()
    expect(existsSync(join(upgradeRepo, '.memory'))).toBe(false)
    expect(existsSync(join(globalVeDir, 'workspaces.json'))).toBe(false)

    // Unmodified 00-kickoff.md was upgraded in place; user-edited 01-prompt-spec.md & CONSTITUTION.md were preserved with sidecars
    const { readFile } = await import('node:fs/promises')
    expect(await readFile(join(globalVeDir, '00-kickoff.md'), 'utf8')).not.toBe(oldUnmodified)
    expect(await readFile(join(globalVeDir, '01-prompt-spec.md'), 'utf8')).toBe(userModified)
    expect(existsSync(join(globalVeDir, `01-prompt-spec.seed-v${SEED_VERSION}.md`))).toBe(true)
    expect(await readFile(join(globalVeDir, CONSTITUTION_FILE), 'utf8')).toBe(userConstitution)
    expect(existsSync(join(globalVeDir, `CONSTITUTION.seed-v${SEED_VERSION}.md`))).toBe(true)

    // 3. Invalid commands never call ensureSeeds or create VEH_HOME
    for (const badCmd of ['unknown', 'revise d-1 fix it', 'status extra', 're d-1']) {
      const badCeiling = await makeTempDir('ve-handler-bad-cmd-')
      const badVehHome = join(badCeiling, 'veh')
      const badEnv: NodeJS.ProcessEnv = {
        ...process.env,
        VEH_HOME: badVehHome,
        GIT_CEILING_DIRECTORIES: badCeiling,
      }
      const res = await executeVeCommand(makeCtx(badCeiling), makeInvocation(badCmd).invocation, badEnv)
      expect(res.kind).toBe('error')
      expect(existsSync(badVehHome)).toBe(false)
    }
  })
})

describe('BUG_REPRO (R1 & R2): Foreman three-tier write boundary, persistent multi-turn constraint, and repo-local lessons/props governance', () => {
  it('BUG_REPRO (R1): buildForemanFollowupPrompt enforces persistent multi-turn no-unauthorized-edit constraint and three-tier write boundary in both standby intake and active draft modes', () => {
    const standbyPrompt = buildForemanFollowupPrompt({
      headline: 'VE Foreman standby intake',
      repoRoot: '/tmp/demo-repo',
      globalVeDir: '/tmp/veh/ve',
      pendingProposalCount: 0,
    })

    const activePrompt = buildForemanFollowupPrompt({
      headline: 'VE Foreman active draft',
      repoRoot: '/tmp/demo-repo',
      globalVeDir: '/tmp/veh/ve',
      draftId: '2026-12-06_1750_demo',
      draftDir: '/tmp/demo-repo/.memory/ve/drafts/2026-12-06_1750_demo',
      versionFile: 'versions/v001.md',
      pendingProposalCount: 1,
    })

    for (const [mode, prompt] of [
      ['standby intake', standbyPrompt],
      ['active draft', activePrompt],
    ] as const) {
      // Persistent multi-turn constraint: NEVER modify repo files without explicit user authorization
      expect(prompt, `${mode} must forbid modifying files without explicit user authorization`).toMatch(
        /(without explicit user authorization|未经用户明确授权)/i,
      )
      expect(prompt, `${mode} must state multi-turn persistence even when user does not repeat reminders`).toMatch(
        /(multi-turn|subsequent turns|follow-up turns|多轮)/i,
      )
      expect(prompt, `${mode} must state constraint persists when reminder is not repeated`).toMatch(
        /(not repeat|without repeating|未重复|未再次提醒)/i,
      )

      // Three-tier write permission boundary
      expect(prompt, `${mode} must explicitly separate Tier 1 permanent redlines`).toMatch(
        /(Tier 1|第一层|永久.*红线|Permanent.*Redline)/i,
      )
      expect(prompt, `${mode} must explicitly separate Tier 2 no-unauthorized repo file edits`).toMatch(
        /(Tier 2|第二层|无.*授权.*严禁|No Unauthorized)/i,
      )
      expect(prompt, `${mode} must explicitly separate Tier 3 VE-authorized repo-local governance`).toMatch(
        /(Tier 3|第三层|VE 协议.*授权|Authorized Repo-Local)/i,
      )
    }
  })

  it('BUG_REPRO (R2): buildForemanFollowupPrompt grants repo-local lessons autonomy and assigns props submission + disclosure to Foreman', () => {
    const standbyPrompt = buildForemanFollowupPrompt({
      headline: 'VE Foreman standby intake',
      repoRoot: '/tmp/demo-repo',
      globalVeDir: '/tmp/veh/ve',
      pendingProposalCount: 0,
    })

    const activePrompt = buildForemanFollowupPrompt({
      headline: 'VE Foreman active draft',
      repoRoot: '/tmp/demo-repo',
      globalVeDir: '/tmp/veh/ve',
      draftId: '2026-12-06_1750_demo',
      draftDir: '/tmp/demo-repo/.memory/ve/drafts/2026-12-06_1750_demo',
      versionFile: 'versions/v001.md',
      pendingProposalCount: 0,
    })

    for (const [mode, prompt] of [
      ['standby intake', standbyPrompt],
      ['active draft', activePrompt],
    ] as const) {
      expect(prompt, `${mode} must authorize Foreman repo-local 03-lessons.md governance`).toContain('.memory/ve/lessons/03-lessons.md')
      expect(prompt, `${mode} must authorize Foreman props submission to pending_global_backprop.jsonl`).toContain('.memory/ve/lessons/pending_global_backprop.jsonl')
      expect(prompt, `${mode} must mention draft:<draft_id> or foreman: run_id prefix when submitting props without an implementation run_id`).toMatch(
        /draft:<draft_id>|foreman:/,
      )
      expect(prompt, `${mode} must require Foreman to disclose props and recommend merged_global vs local_only`).toMatch(
        /merged_global/,
      )
      expect(prompt, `${mode} must require Foreman to recommend local_only option when disclosing props`).toMatch(
        /local_only/,
      )
    }
  })

  it('BUG_REPRO & PRESERVATION (Layer 2 role lessons): buildForemanFollowupPrompt separates Layer 1/2 paths, enforces cross-role non-overreach (including backlog L165), and preserves standby negative sentinels', () => {
    const standbyPrompt = buildForemanFollowupPrompt({
      headline: 'VE Foreman standby intake',
      repoRoot: '/tmp/demo-repo',
      globalVeDir: '/tmp/veh/ve',
      pendingProposalCount: 0,
    })

    const activeWithBacklogPrompt = buildForemanFollowupPrompt({
      headline: 'VE Foreman active draft',
      repoRoot: '/tmp/demo-repo',
      globalVeDir: '/tmp/veh/ve',
      draftId: '2026-12-07_2209_demo',
      draftDir: '/tmp/demo-repo/.memory/ve/drafts/2026-12-07_2209_demo',
      versionFile: 'versions/v001.md',
      pendingProposalCount: 0,
      repoArtifactIssues: [
        {
          kind: 'role_lessons',
          owner: 'impl-lead',
          file: '.memory/ve/lessons/roles/impl-lead/extra.md',
          code: 'schema_invalid',
          message: 'Unexpected file under role lessons directory: .memory/ve/lessons/roles/impl-lead/extra.md.',
        },
      ],
    })

    for (const [mode, prompt] of [
      ['standby intake', standbyPrompt],
      ['active draft with backlog', activeWithBacklogPrompt],
    ] as const) {
      expect(prompt, `${mode} must separate Layer 1 and Layer 2 lessons`).toContain('Layer 1')
      expect(prompt, `${mode} must include Layer 2 role-autonomous lessons`).toContain('Layer 2')
      expect(prompt, `${mode} must reference .memory/ve/lessons/roles`).toContain('.memory/ve/lessons/roles')
      expect(prompt, `${mode} must grant Foreman autonomy over .memory/ve/lessons/roles/foreman/lessons.md`).toContain('.memory/ve/lessons/roles/foreman/lessons.md')
      expect(prompt, `${mode} must forbid overreaching into impl-lead lessons`).toContain('.memory/ve/lessons/roles/impl-lead/')
      expect(prompt, `${mode} must forbid overreaching into audit-lead lessons`).toContain('.memory/ve/lessons/roles/audit-lead/')
      expect(prompt, `${mode} must forbid overreaching to edit/delete/archive other roles existing lessons`).toMatch(
        /NEVER overreach to edit, delete, or archive/,
      )
    }

    // Standby negative sentinels preserved when pendingProposalCount === 0
    expect(standbyPrompt).not.toContain('/ve review')
    expect(standbyPrompt).not.toContain('ve_check_draft')
    expect(standbyPrompt).not.toContain('/ve check ')

    // Backlog section explicitly enforces role_lessons owner boundary
    const backlogIdx = activeWithBacklogPrompt.indexOf('[Repo VE Artifact Validation Backlog')
    expect(backlogIdx).toBeGreaterThan(0)
    const backlogSection = activeWithBacklogPrompt.slice(backlogIdx)
    expect(backlogSection).toContain('role_lessons')
    expect(backlogSection).toContain('issue.owner')
    expect(backlogSection).toContain('.memory/ve/lessons/roles/impl-lead/')
    expect(backlogSection).toContain('.memory/ve/lessons/roles/audit-lead/')
    expect(backlogSection).toContain('non-blocking for Foreman')
  })

  it('BUG_REPRO (Oracle 2, 3, 4): executes /ve run end-to-end, enforces symmetrical zero-write role conflicts, auto-initializes Layer 2 roles on write entries only, and injects non-default lessons across all 3 roles', async () => {
    const ceiling = await makeTempDir('ve-handler-milestone-a-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    // 1. Read-only commands NEVER create repo .memory/
    expect((await executeVeCommand(ctx, makeInvocation('').invocation, env)).kind).toBe('success')
    expect((await executeVeCommand(ctx, makeInvocation('status').invocation, env)).kind).toBe('success')
    expect((await executeVeCommand(ctx, makeInvocation('check missing-id').invocation, env)).kind).toBe('error')
    expect(existsSync(join(repo, '.memory'))).toBe(false)

    // 2. /ve task (standby) initializes .memory/ve/lessons/roles/* and binds foreman role
    const standbyCall = makeInvocation('task')
    const standbyRes = await executeVeCommand(ctx, standbyCall.invocation, env)
    expect(standbyRes.kind).toBe('success')
    for (const rel of ROLE_LESSON_SEED_FILES) {
      expect(existsSync(join(repo, '.memory', 've', 'lessons', rel))).toBe(true)
    }
    expect(getVeSessionRoleState(ctx, standbyCall.invocation.agent.session).role).toBe('foreman')

    // 3. Foreman session attempting /ve run impl or /ve run audit is rejected with ZERO writes (even on fresh VEH_HOME/repo!)
    const freshCeiling = await makeTempDir('ve-handler-conflict-zero-')
    const freshVeh = join(freshCeiling, 'veh')
    const freshRepo = join(freshCeiling, 'repo')
    await mkdir(freshRepo, { recursive: true })
    const freshEnv: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: freshVeh, GIT_CEILING_DIRECTORIES: freshCeiling }
    const freshCtx = makeCtx(freshRepo)

    const foremanSession = standbyCall.invocation.agent.session
    for (const cmd of ['run impl some-draft', 'run audit some-draft']) {
      const conflictRun = makeInvocation(cmd, { session: foremanSession })
      const conflictRunRes = await executeVeCommand(freshCtx, conflictRun.invocation, freshEnv)
      expect(conflictRunRes.kind).toBe('error')
      expect(conflictRunRes.text).toContain('foreman')
      expect(conflictRun.followup).not.toHaveBeenCalled()
    }
    expect(existsSync(freshVeh)).toBe(false)
    expect(existsSync(join(freshRepo, '.memory'))).toBe(false)

    // 4. Write non-default custom lessons for all 3 roles and verify preservation (ensureRepoRoleLessons never overwrites)
    const foremanSentinel = 'FOREMAN_CUSTOM_LESSON_SENTINEL_20261208'
    const implSentinel = 'IMPL_LEAD_CUSTOM_LESSON_SENTINEL_20261208'
    const auditSentinel = 'AUDIT_LEAD_CUSTOM_LESSON_SENTINEL_20261208'
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'), `# Foreman\n- ${foremanSentinel}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), `# Impl\n- ${implSentinel}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead', 'lessons.md'), `# Audit\n- ${auditSentinel}\n`, 'utf8')

    // /ve task <req> reads custom foreman lesson without overwriting it and includes /ve run audit & /ve run impl guidance
    const taskCall = makeInvocation('task milestone a runtime test')
    const taskRes = await executeVeCommand(ctx, taskCall.invocation, env)
    expect(taskRes.kind).toBe('success')
    const draftId = /Created draft (\S+)/u.exec(taskRes.text ?? '')![1]!
    const taskFollowupText = (taskCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(taskFollowupText).toContain(foremanSentinel)
    expect(taskFollowupText).toContain(`/ve run audit ${draftId}`)
    expect(taskFollowupText).toContain(`/ve run impl ${draftId}`)
    expect(taskFollowupText).not.toContain('--loop')
    expect(await readFile(join(repo, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'), 'utf8')).toContain(foremanSentinel)

    // /ve resume independently re-initializes all 6 Layer 2 role lesson files when missing, and preserves custom foreman lessons
    await rm(join(repo, '.memory', 've', 'lessons', 'roles'), { recursive: true, force: true })
    expect(existsSync(join(repo, '.memory', 've', 'lessons', 'roles'))).toBe(false)
    const resumeInitCall = makeInvocation(`resume ${draftId} verify resume init`)
    expect((await executeVeCommand(ctx, resumeInitCall.invocation, env)).kind).toBe('success')
    for (const rel of ROLE_LESSON_SEED_FILES) {
      expect(existsSync(join(repo, '.memory', 've', 'lessons', rel))).toBe(true)
    }
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'), `# Foreman\n- ${foremanSentinel}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), `# Impl\n- ${implSentinel}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead', 'lessons.md'), `# Audit\n- ${auditSentinel}\n`, 'utf8')

    // /ve resume reads custom foreman lesson
    const resumeCall = makeInvocation(`resume ${draftId} refine scope`)
    const resumeRes = await executeVeCommand(ctx, resumeCall.invocation, env)
    expect(resumeRes.kind).toBe('success')
    const resumeFollowupText = (resumeCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(resumeFollowupText).toContain(foremanSentinel)

    // Top-level /ve audit works inside a foreman session, exports file only, binds no role, and does not invoke followup
    const auditInForeman = makeInvocation(`audit ${draftId}`, { session: foremanSession })
    const auditRes = await executeVeCommand(ctx, auditInForeman.invocation, env)
    expect(auditRes.kind).toBe('success')
    expect(auditInForeman.followup).not.toHaveBeenCalled()
    expect(getVeSessionRoleState(ctx, foremanSession).role).toBe('foreman')
    const auditPromptRel = /at (\S+)/u.exec(auditRes.text ?? '')![1]!
    expect(await readFile(join(repo, auditPromptRel), 'utf8')).toContain(auditSentinel)

    // /ve run audit on mutable draft binds audit-lead, delivers full audit.content without duplicating lessons, and is idempotent on repeat
    const runAuditCall = makeInvocation(`run audit ${draftId} --read-only --max-rounds 2`)
    const runAuditRes = await executeVeCommand(ctx, runAuditCall.invocation, env)
    expect(runAuditRes.kind).toBe('success')
    expect(runAuditRes.text).toContain('audit-lead')
    expect(runAuditCall.appendedEvents).toHaveLength(1)
    expect(runAuditCall.appendedEvents[0]?.type).toBe('ve/role-assigned')
    expect(runAuditCall.appendedEvents[0]?.data).toMatchObject({ role: 'audit-lead', draftId })
    expect(runAuditCall.followup).toHaveBeenCalledTimes(1)
    const runAuditFollowupText = (runAuditCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(runAuditFollowupText).toContain(auditSentinel)
    expect(runAuditFollowupText).toContain(`/ve freeze ${draftId}`)
    expect(runAuditFollowupText).toContain(`/ve run impl ${draftId}`)
    // Must not duplicate Layer 2 audit-lead lessons section
    expect(runAuditFollowupText.match(/\[Layer 2 audit-lead Lessons/gu)?.length).toBe(1)

    const auditSession = runAuditCall.invocation.agent.session
    const repeatRunAudit = makeInvocation(`run audit ${draftId}`, { session: auditSession })
    expect((await executeVeCommand(ctx, repeatRunAudit.invocation, env)).kind).toBe('success')
    // Same role & same draftId -> no duplicate ve/role-assigned event appended
    expect(runAuditCall.appendedEvents).toHaveLength(1)

    // Audit-lead session attempting /ve task, /ve resume, or /ve run impl is rejected with ZERO writes
    for (const cmd of ['task blocked', `resume ${draftId}`, `run impl ${draftId}`]) {
      const blocked = makeInvocation(cmd, { session: auditSession })
      const blockedRes = await executeVeCommand(freshCtx, blocked.invocation, freshEnv)
      expect(blockedRes.kind).toBe('error')
      expect(blockedRes.text).toContain('audit-lead')
      expect(blocked.followup).not.toHaveBeenCalled()
    }
    expect(existsSync(freshVeh)).toBe(false)
    expect(existsSync(join(freshRepo, '.memory'))).toBe(false)

    // Prepare a clean frozen draft and run /ve run impl <draft_id>
    const cleanBody = [
      '# Clean Frozen Draft',
      '## 目标\n- Implement runtime',
      '## 非目标\n- None',
      '## 写入白名单\n- packages/host/command-ve/src/**',
      '## Oracle\n- Pass',
      '## DoD\n- Green',
    ].join('\n')
    const cleanDraft = await createDraft(repo, 'clean frozen run', {
      initialContent: cleanBody,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    // Unfrozen draft rejected by /ve run impl
    const unfrozenRun = makeInvocation(`run impl ${cleanDraft.draft_id}`)
    const unfrozenRes = await executeVeCommand(ctx, unfrozenRun.invocation, env)
    expect(unfrozenRes.kind).toBe('error')
    expect(unfrozenRes.text).toContain('FROZEN')

    const frozen = await freezeDraft(repo, cleanDraft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    const exportAbs = join(repo, `.memory/ve/prompts/${cleanDraft.draft_id}.md`)
    const exportBefore = await readFile(exportAbs, 'utf8')

    // Frozen draft rejected by /ve run audit (no role bound, no followup)
    const frozenRunAudit = makeInvocation(`run audit ${cleanDraft.draft_id}`)
    const frozenRunAuditRes = await executeVeCommand(ctx, frozenRunAudit.invocation, env)
    expect(frozenRunAuditRes.kind).toBe('error')
    expect(frozenRunAuditRes.text).toContain('FROZEN')
    expect(frozenRunAudit.appendedEvents).toHaveLength(0)
    expect(frozenRunAudit.followup).not.toHaveBeenCalled()

    // /ve run impl independently re-initializes all 6 Layer 2 role lesson files when missing
    await rm(join(repo, '.memory', 've', 'lessons', 'roles'), { recursive: true, force: true })
    expect(existsSync(join(repo, '.memory', 've', 'lessons', 'roles'))).toBe(false)
    const runInitCall = makeInvocation(`run impl ${cleanDraft.draft_id}`)
    expect((await executeVeCommand(ctx, runInitCall.invocation, env)).kind).toBe('success')
    for (const rel of ROLE_LESSON_SEED_FILES) {
      expect(existsSync(join(repo, '.memory', 've', 'lessons', rel))).toBe(true)
    }
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), `# Impl\n- ${implSentinel}\n`, 'utf8')

    const runCall = makeInvocation(`run impl ${cleanDraft.draft_id}`)
    const runRes = await executeVeCommand(ctx, runCall.invocation, env)
    expect(runRes.kind).toBe('success')
    expect(runRes.text).toContain(cleanDraft.draft_id)
    expect(runCall.appendedEvents).toHaveLength(1)
    expect(runCall.appendedEvents[0]?.type).toBe('ve/role-assigned')
    expect(runCall.appendedEvents[0]?.data).toMatchObject({ role: 'impl-lead', draftId: cleanDraft.draft_id })
    expect(runCall.followup).toHaveBeenCalledTimes(1)
    const runFollowupText = (runCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    // Frozen prompt comes first (preserving FROZEN_PROOF), Layer 2 impl-lead lessons appended at tail
    const proofIdx = runFollowupText.indexOf('<!-- VE_FROZEN_PROOF:BEGIN -->')
    const lessonsIdx = runFollowupText.indexOf('[Layer 2 impl-lead Lessons (.memory/ve/lessons/roles/impl-lead/lessons.md)]')
    expect(proofIdx).toBeGreaterThanOrEqual(0)
    expect(lessonsIdx).toBeGreaterThan(proofIdx)
    expect(runFollowupText).toContain(implSentinel)
    // Export file on disk untouched byte-for-byte
    expect(await readFile(exportAbs, 'utf8')).toBe(exportBefore)

    // Repeat /ve run impl with same draftId on same impl-lead session is idempotent (no duplicate ve/role-assigned)
    const implSession = runCall.invocation.agent.session
    const repeatRunImpl = makeInvocation(`run impl ${cleanDraft.draft_id}`, { session: implSession })
    expect((await executeVeCommand(ctx, repeatRunImpl.invocation, env)).kind).toBe('success')
    expect(runCall.appendedEvents).toHaveLength(1)

    // 5. Repeat /ve task (standby), /ve task <req>, and /ve resume on already-bound foreman session
    const repeatStandby = makeInvocation('task', { session: foremanSession })
    expect((await executeVeCommand(ctx, repeatStandby.invocation, env)).kind).toBe('success')
    const repeatReq = makeInvocation('task second foreman task', { session: foremanSession })
    const repeatReqRes = await executeVeCommand(ctx, repeatReq.invocation, env)
    expect(repeatReqRes.kind).toBe('success')
    const repeatDraftId = /Created draft (\S+)/u.exec(repeatReqRes.text ?? '')![1]!
    const repeatResumeSame = makeInvocation(`resume ${repeatDraftId} same draft`, { session: foremanSession })
    expect((await executeVeCommand(ctx, repeatResumeSame.invocation, env)).kind).toBe('success')

    // 6. Symmetrical guard: impl-lead session attempting /ve task, /ve resume, or /ve run audit rejected with ZERO writes!
    for (const cmd of ['task blocked', `resume ${cleanDraft.draft_id}`, `run audit ${draftId}`]) {
      const blocked = makeInvocation(cmd, { session: implSession })
      const blockedRes = await executeVeCommand(freshCtx, blocked.invocation, freshEnv)
      expect(blockedRes.kind).toBe('error')
      expect(blockedRes.text).toContain('impl-lead')
      expect(blocked.followup).not.toHaveBeenCalled()
    }
    expect(existsSync(freshVeh)).toBe(false)
    expect(existsSync(join(freshRepo, '.memory'))).toBe(false)
  })

  it('BUG_REPRO (Oracle 4, 5, 7): readRoleLessons enforces strict UTF-8 byte cap (including zero & tiny budgets), fails closed on EACCES/non-ENOENT errors, rejects symlinks without leaking content, and tryEnsureRepoRoleLessons degrades gracefully', async () => {
    const repo = await makeTempDir('ve-role-lessons-reader-')
    const outside = await makeTempDir('ve-role-lessons-outside-')
    await writeFile(join(outside, 'secret.md'), 'TOP_SECRET_LEAK_TOKEN', 'utf8')

    // 1. Missing directory & missing leaf inside existing role dir
    const missing = await readRoleLessons(repo, 'foreman')
    expect(missing).toEqual({
      status: 'missing',
      role: 'foreman',
      path: '.memory/ve/lessons/roles/foreman/lessons.md',
    })
    expect(formatRoleLessonsSection(missing)).toContain('No role lessons file found yet')
    await mkdir(join(repo, '.memory', 've', 'lessons', 'roles', 'foreman'), { recursive: true })
    expect((await readRoleLessons(repo, 'foreman')).status).toBe('missing')

    // 2. UTF-8 multi-byte truncation, strict total byte cap, tiny budget (< footerBytes), and zero budget
    const roleDir = join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead')
    await mkdir(roleDir, { recursive: true })
    const longCjk = '中'.repeat(4000) // 12000 UTF-8 bytes > 10240
    await writeFile(join(roleDir, 'lessons.md'), longCjk, 'utf8')
    const truncated = await readRoleLessons(repo, 'impl-lead')
    expect(truncated.status).toBe('ok')
    if (truncated.status === 'ok') {
      expect(truncated.truncated).toBe(true)
      expect(truncated.totalBytes).toBe(12000)
      expect(Buffer.byteLength(truncated.content, 'utf8')).toBeLessThanOrEqual(MAX_ROLE_LESSONS_INJECT_BYTES)
      expect(truncated.content).toContain(`Truncated to ${MAX_ROLE_LESSONS_INJECT_BYTES} bytes`)
      expect(truncated.content.includes('\uFFFD')).toBe(false)
    }
    const zeroBudget = await readRoleLessons(repo, 'impl-lead', { maxBytes: 0 })
    expect(zeroBudget.status).toBe('ok')
    if (zeroBudget.status === 'ok') {
      expect(zeroBudget.truncated).toBe(true)
      expect(zeroBudget.content).toBe('')
      expect(Buffer.byteLength(zeroBudget.content, 'utf8')).toBe(0)
    }
    const tinyBudget = await readRoleLessons(repo, 'impl-lead', { maxBytes: 10 })
    expect(tinyBudget.status).toBe('ok')
    if (tinyBudget.status === 'ok') {
      expect(tinyBudget.truncated).toBe(true)
      expect(Buffer.byteLength(tinyBudget.content, 'utf8')).toBeLessThanOrEqual(10)
      expect(tinyBudget.content.includes('\uFFFD')).toBe(false)
    }

    // 2b. Non-ENOENT error (EACCES) fails closed as status: 'unsafe' with real errno code
    const lessonsFile = join(roleDir, 'lessons.md')
    if (process.getuid?.() !== 0) {
      await chmod(lessonsFile, 0o000)
      try {
        const unreadable = await readRoleLessons(repo, 'impl-lead')
        expect(unreadable.status).toBe('unsafe')
        if (unreadable.status === 'unsafe') {
          expect(unreadable.reason).toContain('EACCES')
        }
      } finally {
        await chmod(lessonsFile, 0o600)
      }
    }

    // 3. Symlink leaf -> unsafe, zero content leak, tryEnsureRepoRoleLessons returns null gracefully
    await rm(join(roleDir, 'lessons.md'))
    await symlink(join(outside, 'secret.md'), join(roleDir, 'lessons.md'))
    const unsafeLeaf = await readRoleLessons(repo, 'impl-lead')
    expect(unsafeLeaf.status).toBe('unsafe')
    const renderedUnsafe = formatRoleLessonsSection(unsafeLeaf)
    expect(renderedUnsafe).toContain('SECURITY WARNING')
    expect(renderedUnsafe).not.toContain('TOP_SECRET_LEAK_TOKEN')
    expect(await tryEnsureRepoRoleLessons(repo)).toBeNull()

    // 4. Non-regular leaf (directory) -> unsafe
    await rm(join(roleDir, 'lessons.md'))
    await mkdir(join(roleDir, 'lessons.md'), { recursive: true })
    expect((await readRoleLessons(repo, 'impl-lead')).status).toBe('unsafe')

    // 5. Symlink parent directory & non-directory parent -> unsafe
    const repoSymDir = await makeTempDir('ve-role-lessons-symdir-')
    await mkdir(join(repoSymDir, '.memory', 've', 'lessons'), { recursive: true })
    await symlink(outside, join(repoSymDir, '.memory', 've', 'lessons', 'roles'))
    const unsafeDir = await readRoleLessons(repoSymDir, 'audit-lead')
    expect(unsafeDir.status).toBe('unsafe')
    expect(formatRoleLessonsSection(unsafeDir)).toContain('SECURITY WARNING')

    const repoFileParent = await makeTempDir('ve-role-lessons-fileparent-')
    await mkdir(join(repoFileParent, '.memory', 've', 'lessons'), { recursive: true })
    await writeFile(join(repoFileParent, '.memory', 've', 'lessons', 'roles'), 'not-a-dir', 'utf8')
    expect((await readRoleLessons(repoFileParent, 'audit-lead')).status).toBe('unsafe')

    // 6. buildForemanFollowupPrompt with actionable + >5 deferred issues (with line numbers) separates & truncates cleanly
    const mixedPrompt = buildForemanFollowupPrompt({
      headline: 'Mixed backlog',
      repoRoot: repo,
      globalVeDir: '/tmp/veh/ve',
      pendingProposalCount: 0,
      repoArtifactIssues: [
        { kind: 'role_lessons', owner: 'foreman', file: '.memory/ve/lessons/roles/rogue', code: 'schema_invalid', message: 'unknown role' },
        { kind: 'role_lessons', owner: 'impl-lead', file: '.memory/ve/lessons/roles/impl-lead/extra1.md', line: 3, code: 'schema_invalid', message: 'extra 1' },
        { kind: 'role_lessons', owner: 'impl-lead', file: '.memory/ve/lessons/roles/impl-lead/extra2.md', code: 'schema_invalid', message: 'extra 2' },
        { kind: 'role_lessons', owner: 'impl-lead', file: '.memory/ve/lessons/roles/impl-lead/extra3.md', code: 'schema_invalid', message: 'extra 3' },
        { kind: 'role_lessons', owner: 'audit-lead', file: '.memory/ve/lessons/roles/audit-lead/extra4.md', code: 'schema_invalid', message: 'extra 4' },
        { kind: 'role_lessons', owner: 'audit-lead', file: '.memory/ve/lessons/roles/audit-lead/extra5.md', code: 'schema_invalid', message: 'extra 5' },
        { kind: 'role_lessons', owner: 'audit-lead', file: '.memory/ve/lessons/roles/audit-lead/extra6.md', code: 'schema_invalid', message: 'extra 6' },
      ],
    })
    expect(mixedPrompt).toContain('Foreman-actionable')
    expect(mixedPrompt).toContain('.memory/ve/lessons/roles/rogue')
    expect(mixedPrompt).toContain('Deferred to other owners')
    expect(mixedPrompt).toContain('[owner=impl-lead/schema_invalid] .memory/ve/lessons/roles/impl-lead/extra1.md:3')
    expect(mixedPrompt).toContain('... and 1 more deferred issue(s).')

    // 7. formatStatusSnapshot with uninitialized seedVersion (null)
    const uninitStatus = formatStatusSnapshot({
      vehHome: '/tmp/veh',
      repoRoot: repo,
      seedVersion: null,
      activeDrafts: [],
      pendingJournalCount: 0,
      pendingProposalCount: 0,
      deferredProposalCount: 0,
    })
    expect(uninitStatus).toContain('Seed Version: uninitialized')
  })

  it('BUG_REPRO (d) & (e): injects lessons health/10 KiB budget warnings across all 3 roles and renders explicit fenced next commands without bracket placeholders', async () => {
    const ceiling = await makeTempDir('ve-handler-bugrepro-de-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(join(repo, '.memory', 've', 'lessons', 'roles', 'foreman'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead'), { recursive: true })

    // Create oversized Layer 1 (> 16 KiB) and near/over 10 KiB Layer 2 files for all 3 roles
    await writeFile(join(repo, '.memory', 've', 'lessons', '03-lessons.md'), `# Lessons\n${'- repo:L-item detail '.repeat(1200)}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'), `# Foreman\n${'F'.repeat(9416)}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), `# Impl\n${'I'.repeat(10440)}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead', 'lessons.md'), `# Audit\n${'A'.repeat(10440)}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'pending_global_backprop.jsonl'), `${JSON.stringify({
      prop_id: 'PROP-DE-1',
      run_id: 'run-de-1',
      target_file: '03-lessons.md',
      summary: 'Pending proposal for next commands',
      patch: '- lesson',
      status: 'unreviewed',
    })}\n`, 'utf8')

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    // 1. /ve task (standby) injects Layer 1 startup gate, foreman near-budget warning, and fenced commands
    const standbyCall = makeInvocation('task')
    expect((await executeVeCommand(ctx, standbyCall.invocation, env)).kind).toBe('success')
    const standbyText = (standbyCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(standbyText).toContain('CURATION REQUIRED (STARTUP GATE)')
    expect(standbyText).not.toContain('CURATION RECOMMENDED')
    expect(standbyText).toContain('Startup mandatory lessons self-check & curation gate (STRICT)')
    expect(standbyText).toContain('[Layer 2 foreman Lessons Budget Warning]')
    expect(standbyText).toContain('STARTUP REQUIRED:')
    expect(standbyText).not.toMatch(/before closure/iu)
    expect(standbyText).toContain('### Next Executable Commands')
    expect(standbyText).toContain('```text')
    expect(standbyText).toContain('[Current session]')
    expect(standbyText).toContain('/ve review')
    expect(standbyText).not.toContain('[--read-only]')
    expect(standbyText).not.toContain('[--max-rounds N]')

    // 2. /ve task <req> expands BOTH /ve run audit <id> --max-rounds 3 and /ve run audit <id> --read-only explicitly
    const taskCall = makeInvocation('task verify explicit next commands')
    const taskRes = await executeVeCommand(ctx, taskCall.invocation, env)
    expect(taskRes.kind).toBe('success')
    const draftId = /Created draft (\S+)/u.exec(taskRes.text ?? '')![1]!
    const taskText = (taskCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(taskText).toContain('CURATION REQUIRED (STARTUP GATE)')
    expect(taskText).not.toContain('CURATION RECOMMENDED')
    expect(taskText).toContain('Startup mandatory lessons self-check & curation gate (STRICT)')
    expect(taskText).toContain('[Layer 2 foreman Lessons Budget Warning]')
    expect(taskText).toContain('[Separate new session]')
    expect(taskText).toContain(`/ve run audit ${draftId} --max-rounds 3\n`)
    expect(taskText).toContain(`/ve run audit ${draftId} --read-only\n`)
    expect(taskText).not.toContain(`/ve run audit ${draftId}\n`)
    expect(taskText).not.toContain('[--read-only]')
    expect(taskText).not.toContain('[--max-rounds N]')

    // 3. /ve run audit injects Layer 2 audit-lead 10 KiB budget warning STRICTLY ONCE and never leaks Layer 1 warning
    const runAuditCall = makeInvocation(`run audit ${draftId}`)
    const runAuditRes = await executeVeCommand(ctx, runAuditCall.invocation, env)
    expect(runAuditRes.kind).toBe('success')
    expect(runAuditRes.text).toContain('revisable, max_rounds=3')
    const runAuditText = (runAuditCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    const auditWarningMatches = runAuditText.match(/\[Layer 2 audit-lead Lessons Budget Warning\]/gu) ?? []
    expect(auditWarningMatches).toHaveLength(1)
    expect(runAuditText).toContain('roles/audit-lead/ARCHIVE.md')
    expect(runAuditText).toContain('STARTUP REQUIRED:')
    expect(runAuditText).not.toMatch(/before closure/iu)
    expect(runAuditText).not.toContain('CURATION REQUIRED')

    // 4. /ve freeze uses foreman_frozen and /ve run impl submits unwrapped executablePrompt with startup gate + /tmp link
    const cleanPrompt = [
      '# Clean Prompt',
      '## 目标\n- Done',
      '## 非目标\n- None',
      '## 写入白名单\n- src/**',
      '## Oracle\n- 1+1=2',
      '## DoD\n- Green',
    ].join('\n')
    const readyDraft = await createDraft(repo, 'freeze next-commands check', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const freezeRes = await executeVeCommand(ctx, makeInvocation(`freeze ${readyDraft.draft_id}`).invocation, env)
    expect(freezeRes.kind).toBe('success')
    expect(freezeRes.text).toContain('### Next Executable Commands')
    expect(freezeRes.text).toContain('[Separate new session]')
    expect(freezeRes.text).toContain(`/ve run impl ${readyDraft.draft_id}`)
    expect(freezeRes.text).toContain(`/ve resume ${readyDraft.draft_id}`)
    expect(freezeRes.text).toContain('```text')

    const { loadFrozenDraftForRun } = await import('../src/drafts.ts')
    const loadedFrozen = await loadFrozenDraftForRun(repo, readyDraft.draft_id)
    expect(loadedFrozen.ok).toBe(true)
    if (!loadedFrozen.ok) return

    const runImplCall = makeInvocation(`run impl ${readyDraft.draft_id}`)
    expect((await executeVeCommand(ctx, runImplCall.invocation, env)).kind).toBe('success')
    const runImplText = (runImplCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(runImplText.startsWith(loadedFrozen.executablePrompt.trimEnd())).toBe(true)
    expect(runImplText).not.toContain('可直接复制使用的 Prompt')
    expect(runImplText).toContain('[VE Implementation Team Lead Startup & Final Report Requirements]')
    expect(runImplText).toContain('STARTUP MANDATORY GATE (Layer 2 Lessons)')
    expect(runImplText).toContain('/tmp/ve-report-<run_id>.md')
    expect(runImplText).toContain('NEVER use `file://`')
    expect(runImplText).toContain('[Layer 2 impl-lead Lessons (.memory/ve/lessons/roles/impl-lead/lessons.md)]')
    expect(runImplText).toContain('[Layer 2 impl-lead Lessons Budget Warning]')
    expect(runImplText).toContain('roles/impl-lead/ARCHIVE.md')
    expect(runImplText).not.toMatch(/before closure/iu)
  })

  it('BUG_REPRO (Oracle 1): formatStatusSnapshot places Pending journal/proposals/deferred lines strictly before Active drafts for both 0 and multiple drafts', () => {
    const emptyStatus = formatStatusSnapshot({
      vehHome: '/tmp/veh',
      repoRoot: '/tmp/repo',
      seedVersion: '2.17.0',
      activeDrafts: [],
      pendingJournalCount: 0,
      pendingProposalCount: 2,
      deferredProposalCount: 1,
    })
    const emptyLines = emptyStatus.split('\n')
    expect(emptyLines).toEqual([
      'VE Status (read-only)',
      'VEH Home: /tmp/veh',
      'Repo Root: /tmp/repo',
      'Seed Version: 2.17.0',
      'Pending journal entries: 0',
      'Pending proposals: 2',
      'Active deferred proposals: 1',
      'Active drafts: none',
    ])
    expect(emptyLines.indexOf('Pending journal entries: 0')).toBeLessThan(emptyLines.indexOf('Active drafts: none'))
    expect(emptyLines.indexOf('Pending proposals: 2')).toBeLessThan(emptyLines.indexOf('Active drafts: none'))
    expect(emptyLines.indexOf('Active deferred proposals: 1')).toBeLessThan(emptyLines.indexOf('Active drafts: none'))

    const multiStatus = formatStatusSnapshot({
      vehHome: '/tmp/veh',
      repoRoot: '/tmp/repo',
      seedVersion: '2.17.0',
      activeDrafts: [
        { draftId: 'draft-a', status: 'DRAFTING', revision: 1, basisStatus: 'FRESH' },
        { draftId: 'draft-b', status: 'READY_TO_FREEZE', revision: 3, basisStatus: 'BASIS_STALE' },
      ],
      pendingJournalCount: 1,
      pendingProposalCount: 4,
      deferredProposalCount: 2,
    })
    const multiLines = multiStatus.split('\n')
    expect(multiLines).toEqual([
      'VE Status (read-only)',
      'VEH Home: /tmp/veh',
      'Repo Root: /tmp/repo',
      'Seed Version: 2.17.0',
      'Pending journal entries: 1',
      'Pending proposals: 4',
      'Active deferred proposals: 2',
      'Active drafts (2):',
      '  - draft-a [DRAFTING, v001, FRESH]',
      '  - draft-b [READY_TO_FREEZE, v003, BASIS_STALE]',
    ])
    expect(multiLines.indexOf('Pending journal entries: 1')).toBeLessThan(multiLines.indexOf('Active drafts (2):'))
    expect(multiLines.indexOf('Pending proposals: 4')).toBeLessThan(multiLines.indexOf('Active drafts (2):'))
    expect(multiLines.indexOf('Active deferred proposals: 2')).toBeLessThan(multiLines.indexOf('Active drafts (2):'))
  })

  it('BUG_REPRO (Oracle 2): buildForemanFollowupPrompt unconditionally injects startup lessons curation gate even when health is healthy/absent, and formatLayer2BudgetWarning uses startup-required wording', async () => {
    const { formatLayer2BudgetWarning } = await import('../src/seeds.ts')
    const healthyPrompt = buildForemanFollowupPrompt({
      headline: 'Standby',
      repoRoot: '/tmp/repo',
      globalVeDir: '/tmp/veh/ve',
      pendingProposalCount: 0,
    })
    expect(healthyPrompt).toContain('Startup mandatory lessons self-check & curation gate (STRICT)')
    expect(healthyPrompt).toContain('.memory/ve/lessons/03-lessons.stats.json')
    expect(healthyPrompt).toContain('.memory/ve/lessons/roles/foreman/ARCHIVE.md')
    expect(healthyPrompt).toContain('ve_check_artifacts')

    const nearWarning = formatLayer2BudgetWarning({
      role: 'impl-lead',
      path: '.memory/ve/lessons/roles/impl-lead/lessons.md',
      status: 'ok',
      totalBytes: 9400,
      budgetBytes: 10240,
      warnBytes: 9216,
      nearBudget: true,
      truncated: false,
    })
    expect(nearWarning).toContain('STARTUP REQUIRED:')
    expect(nearWarning).toContain('.memory/ve/lessons/history/')
    expect(nearWarning).toContain('.memory/ve/lessons/roles/impl-lead/ARCHIVE.md')
    expect(nearWarning).not.toMatch(/before closure/iu)

    const overWarning = formatLayer2BudgetWarning({
      role: 'audit-lead',
      path: '.memory/ve/lessons/roles/audit-lead/lessons.md',
      status: 'ok',
      totalBytes: 10800,
      budgetBytes: 10240,
      warnBytes: 9216,
      nearBudget: true,
      truncated: true,
    })
    expect(overWarning).toContain('STARTUP REQUIRED:')
    expect(overWarning).toContain('.memory/ve/lessons/roles/audit-lead/ARCHIVE.md')
    expect(overWarning).not.toMatch(/before closure/iu)

    expect(formatLayer2BudgetWarning(undefined)).toBeNull()
  })

  it('BUG_REPRO (Oracle 9): buildForemanFollowupPrompt enforces no self-root-cause/solution in draft and zero edits to Audit-confirmed draft body while preserving 7 Hard Redlines skeleton', () => {
    const prompt = buildForemanFollowupPrompt({
      headline: 'Active draft',
      repoRoot: '/tmp/repo',
      globalVeDir: '/tmp/veh/ve',
      draftId: '2026-12-09_0541_demo',
      draftDir: '/tmp/repo/.memory/ve/drafts/2026-12-09_0541_demo',
      versionFile: 'versions/v001.md',
      pendingProposalCount: 0,
    })
    expect(prompt).toContain('7 Hard Redlines (STRICTLY FORBIDDEN for Foreman):')
    expect(prompt).toContain('NEVER self-investigate root causes or write your own implementation solution into the draft')
    expect(prompt).toContain('NEVER pre-prescribe concrete code implementations or fix plans in advance (NEVER self-investigate root causes or write your own implementation solution into the draft')
    expect(prompt).toContain('Audit-confirmed draft integrity redline (STRICTLY FORBIDDEN for Foreman): NEVER alter the Audit Team / externally confirmed draft body to generate a new draft')
    expect(prompt).toContain('unless the user explicitly approves')
    expect(prompt).not.toMatch(/without explicit human authorization/iu)
  })

  it('BUG_REPRO & E2E (Oracle 1 & 4): executeVeCommand /ve status and bare /ve render active drafts in updated_at descending order after Pending lines, and render single active draft', async () => {
    const ceiling = await makeTempDir('ve-handler-status-order-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const sampleHash = sha256Hex('handler-status-order')

    const writeFixture = async (
      targetRepo: string,
      draftId: string,
      createdAt: string,
      updatedAt: string,
      revision: number,
      status: DraftState['status'] = 'DRAFTING',
      basisStatus: DraftState['basis_status'] = 'FRESH',
    ): Promise<void> => {
      const draftDir = join(targetRepo, '.memory', 've', 'drafts', draftId)
      await mkdir(draftDir, { recursive: true })
      const state: DraftState = {
        schema_version: 2,
        draft_id: draftId,
        task_slug: draftId,
        status,
        basis_status: basisStatus,
        revision,
        current_version_file: `versions/v${String(revision).padStart(3, '0')}.md`,
        current_version_sha256: sampleHash,
        requirement: `Requirement for ${draftId}`,
        requirement_sha256: sampleHash,
        attachment_hashes: [],
        frozen_basis_hashes: {},
        basis_override_ack: null,
        effective_lessons_sha256: sampleHash,
        template_sha256: sampleHash,
        open_blockers: [],
        head_sha: null,
        created_at: createdAt,
        updated_at: updatedAt,
        frozen_export_path: null,
        frozen_at: null,
        superseded_by: null,
        archived_export_path: null,
        parent_draft_id: null,
      }
      await writeFile(join(draftDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    }

    // Oracle 1: 3 active drafts with older draft revised most recently
    await writeFixture(
      repo,
      '2026-12-01_0900_old_revised',
      '2026-12-01T09:00:00.000Z',
      '2026-12-09T01:00:00.000Z',
      2,
      'READY_TO_FREEZE',
    )
    await writeFixture(
      repo,
      '2026-12-08_2316_newer',
      '2026-12-08T23:16:00.000Z',
      '2026-12-08T23:16:00.000Z',
      1,
    )
    await writeFixture(
      repo,
      '2026-12-05_1430_middle',
      '2026-12-05T14:30:00.000Z',
      '2026-12-05T14:30:00.000Z',
      1,
    )

    const assertOrderedActiveDrafts = (text: string): void => {
      const lines = text.split('\n')
      const pendingJournalIdx = lines.findIndex(line => line.startsWith('Pending journal entries:'))
      const pendingProposalsIdx = lines.findIndex(line => line.startsWith('Pending proposals:'))
      const activeDeferredIdx = lines.findIndex(line => line.startsWith('Active deferred proposals:'))
      const activeHeaderIdx = lines.indexOf('Active drafts (3):')

      expect(pendingJournalIdx).toBeGreaterThanOrEqual(0)
      expect(pendingProposalsIdx).toBeGreaterThanOrEqual(0)
      expect(activeDeferredIdx).toBeGreaterThanOrEqual(0)
      expect(activeHeaderIdx).toBeGreaterThan(pendingJournalIdx)
      expect(activeHeaderIdx).toBeGreaterThan(pendingProposalsIdx)
      expect(activeHeaderIdx).toBeGreaterThan(activeDeferredIdx)

      expect(lines.slice(activeHeaderIdx, activeHeaderIdx + 4)).toEqual([
        'Active drafts (3):',
        '  - 2026-12-01_0900_old_revised [READY_TO_FREEZE, v002, FRESH]',
        '  - 2026-12-08_2316_newer [DRAFTING, v001, FRESH]',
        '  - 2026-12-05_1430_middle [DRAFTING, v001, FRESH]',
      ])
    }

    const { invocation: statusInv } = makeInvocation('status', { cwd: repo })
    const statusRes = await executeVeCommand(makeCtx(repo), statusInv, env)
    expect(statusRes.kind).toBe('success')
    assertOrderedActiveDrafts(statusRes.text ?? '')

    const { invocation: bareInv } = makeInvocation('', { cwd: repo })
    const bareRes = await executeVeCommand(makeCtx(repo), bareInv, env)
    expect(bareRes.kind).toBe('success')
    assertOrderedActiveDrafts(bareRes.text ?? '')

    // Oracle 4: single active draft renders Active drafts (1): with standard line format
    const singleRepo = join(ceiling, 'single-repo')
    await mkdir(singleRepo, { recursive: true })
    await writeFixture(
      singleRepo,
      '2026-12-09_0730_single',
      '2026-12-09T07:30:00.000Z',
      '2026-12-09T07:30:00.000Z',
      1,
      'DRAFTING',
      'BASIS_STALE',
    )
    const { invocation: singleInv } = makeInvocation('status', { cwd: singleRepo })
    const singleRes = await executeVeCommand(makeCtx(singleRepo), singleInv, env)
    expect(singleRes.kind).toBe('success')
    const singleLines = (singleRes.text ?? '').split('\n')
    const singleHeaderIdx = singleLines.indexOf('Active drafts (1):')
    expect(singleHeaderIdx).toBeGreaterThan(singleLines.findIndex(l => l.startsWith('Active deferred proposals:')))
    expect(singleLines.slice(singleHeaderIdx, singleHeaderIdx + 2)).toEqual([
      'Active drafts (1):',
      '  - 2026-12-09_0730_single [DRAFTING, v001, BASIS_STALE]',
    ])
  })

  it('BUG_REPRO (Oracle 1, 5, 6): /ve run impl strips wrapper/outer-fence/summary while keeping FROZEN_PROOF + body + embedded fences, and /ve task & /ve resume emit standalone fenced /ve run impl', async () => {
    const ceiling = await makeTempDir('ve-handler-strip-wrapper-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    // 1. /ve task emits standalone fenced /ve run impl <draft_id>
    const taskCall = makeInvocation('task verify standalone impl command')
    const taskRes = await executeVeCommand(ctx, taskCall.invocation, env)
    expect(taskRes.kind).toBe('success')
    const taskDraftId = /Created draft (\S+)/u.exec(taskRes.text ?? '')?.[1]
    expect(taskDraftId).toBeDefined()
    if (taskDraftId === undefined) return
    const taskText = (taskCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(taskText).toContain(`\`\`\`text\n/ve run impl ${taskDraftId}\n\`\`\``)

    // 2. /ve resume also emits standalone fenced /ve run impl <draft_id>
    const resumeCall = makeInvocation(`resume ${taskDraftId} add more details`)
    const resumeRes = await executeVeCommand(ctx, resumeCall.invocation, env)
    expect(resumeRes.kind).toBe('success')
    const resumeText = (resumeCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(resumeText).toContain(`\`\`\`text\n/ve run impl ${taskDraftId}\n\`\`\``)

    // 3. /ve run impl on frozen draft with design summary + embedded code fence strips shell & summary
    const bodySentinel = 'HANDLER_IMPL_BODY_SENTINEL_20261209'
    const summarySentinel = 'HANDLER_IMPL_SUMMARY_SENTINEL_20261209'
    const draftWithSummary = [
      '# Implementation Prompt With Summary',
      '## 目标',
      `- ${bodySentinel}`,
      '```ts',
      'export const embeddedExample = 42',
      '```',
      '## 非目标',
      '- Do not leak wrapper',
      '## 写入白名单',
      '- packages/host/command-ve/src/handler.ts',
      '## Oracle',
      '- Zero presentation wrapper or summary in followup message',
      '## DoD',
      '- vitest green',
      '',
      '---',
      '',
      '## 二、本版 Prompt 设计要点摘要',
      '',
      `- ${summarySentinel}`,
      '',
    ].join('\n')

    const readyDraft = await createDraft(repo, 'run impl strip wrapper and summary', {
      initialContent: draftWithSummary,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const freezeRes = await executeVeCommand(ctx, makeInvocation(`freeze ${readyDraft.draft_id}`).invocation, env)
    expect(freezeRes.kind).toBe('success')

    const runImplCall = makeInvocation(`run impl ${readyDraft.draft_id}`)
    const runImplRes = await executeVeCommand(ctx, runImplCall.invocation, env)
    expect(runImplRes.kind).toBe('success')
    const runImplText = (runImplCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text

    // Positive assertions
    expect(runImplText.startsWith('<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toBe(true)
    expect(runImplText).toContain(bodySentinel)
    expect(runImplText).toContain('```ts\nexport const embeddedExample = 42\n```')
    expect(runImplText).toContain('[VE Implementation Team Lead Startup & Final Report Requirements]')
    expect(runImplText).toContain('[Layer 2 impl-lead Lessons (.memory/ve/lessons/roles/impl-lead/lessons.md)]')

    // Negative assertions: zero shell, outer fence, or trailing summary leakage
    expect(runImplText).not.toContain('可直接复制使用的 Prompt')
    expect(runImplText).not.toContain('````markdown')
    expect(runImplText).not.toContain('本版 Prompt 设计要点摘要')
    expect(runImplText).not.toContain(summarySentinel)
  })

  it('BUG_REPRO & PRESERVATION (2.18.0 Oracles 1, 3, 4): /ve resume auto-rebases BASIS_STALE (bare & attachment-only), preserves FRESH resume, and /ve run impl enforces wait_agent <= 45_000 ms + Stage 4 unfixed P2 report', async () => {
    const ceiling = await makeTempDir('ve-handler-v218-oracles-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)
    await ensureSeeds(join(vehHome, 've'))

    const cleanDraft = await createDraft(repo, 'handler basis stale and impl oracles', {
      initialContent: [
        '# Handler Oracle Test Prompt',
        '## 目标',
        '- Verify BASIS_STALE auto-rebase and impl directives',
        '## 非目标',
        '- None',
        '## 写入白名单',
        '- packages/host/command-ve/src/handler.ts',
        '## Oracle',
        '- All assertions pass',
        '## DoD',
        '- vitest green',
      ].join('\n'),
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })

    // 1. PRESERVATION: FRESH bare /ve resume does NOT inject BASIS_STALE Auto-Rebase Directive
    const freshBareCall = makeInvocation(`resume ${cleanDraft.draft_id}`)
    const freshBareRes = await executeVeCommand(ctx, freshBareCall.invocation, env)
    expect(freshBareRes.kind).toBe('success')
    const freshBareText = (freshBareCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(freshBareText).not.toContain('[BASIS_STALE Auto-Rebase Directive (MANDATORY — Do NOT Ask User)]')
    expect(freshBareText).toContain('No revision instruction was provided yet; proactively ask the user concisely')

    // 2. PRESERVATION: FRESH attachment-only /ve resume does NOT inject BASIS_STALE Auto-Rebase Directive
    const freshAttCall = makeInvocation(`resume ${cleanDraft.draft_id}`, {
      attachments: [{ kind: 'text', name: 'notes.txt', text: 'extra context' } as never],
    })
    const freshAttRes = await executeVeCommand(ctx, freshAttCall.invocation, env)
    expect(freshAttRes.kind).toBe('success')
    const freshAttText = (freshAttCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content.at(-1)!.text
    expect(freshAttText).not.toContain('[BASIS_STALE Auto-Rebase Directive (MANDATORY — Do NOT Ask User)]')
    expect(freshAttText).toContain('No text revision instruction was provided, but attachment(s) are included; inspect the attachment(s) first')

    // 3. BUG_REPRO (Oracle 1): drift a basis file -> bare & attachment-only /ve resume auto-rebase without asking user
    await writeFile(join(vehHome, 've', '02-team-workflow.md'), '# Drifted workflow for handler test\n', 'utf8')

    const staleBareCall = makeInvocation(`resume ${cleanDraft.draft_id}`)
    const staleBareRes = await executeVeCommand(ctx, staleBareCall.invocation, env)
    expect(staleBareRes.kind).toBe('success')
    const staleBareText = (staleBareCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content.at(-1)!.text
    expect(staleBareText).toContain('[BASIS_STALE Auto-Rebase Directive (MANDATORY — Do NOT Ask User)]')
    expect(staleBareText).toContain('02-team-workflow.md')
    expect(staleBareText).toContain('ve_check_draft')
    expect(staleBareText).toContain('§2–§4')
    expect(staleBareText).not.toContain('No revision instruction was provided yet; proactively ask the user concisely')

    const staleAttCall = makeInvocation(`resume ${cleanDraft.draft_id}`, {
      attachments: [{ kind: 'text', name: 'notes.txt', text: 'extra context' } as never],
    })
    const staleAttRes = await executeVeCommand(ctx, staleAttCall.invocation, env)
    expect(staleAttRes.kind).toBe('success')
    const staleAttText = (staleAttCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content.at(-1)!.text
    expect(staleAttText).toContain('[BASIS_STALE Auto-Rebase Directive (MANDATORY — Do NOT Ask User)]')
    expect(staleAttText).toContain('02-team-workflow.md')
    expect(staleAttText).toContain('BASIS_STALE detected with attachment(s)')

    // 4. BUG_REPRO (Oracle 3 & 4): /ve run impl injects wait_agent <= 45_000 ms loop & Stage 4 ADOPT_A/ADOPT_B unfixed P2 report
    const freshImplDraft = await createDraft(repo, 'impl wait_agent and p2 report', {
      initialContent: [
        '# Impl Oracle Prompt',
        '## 目标',
        '- Check impl prompt',
        '## 非目标',
        '- None',
        '## 写入白名单',
        '- packages/host/command-ve/src/handler.ts',
        '## Oracle',
        '- Pass',
        '## DoD',
        '- vitest green',
      ].join('\n'),
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const freezeRes = await executeVeCommand(ctx, makeInvocation(`freeze ${freshImplDraft.draft_id}`).invocation, env)
    expect(freezeRes.kind).toBe('success')
    const runImplCall = makeInvocation(`run impl ${freshImplDraft.draft_id}`)
    const runImplRes = await executeVeCommand(ctx, runImplCall.invocation, env)
    expect(runImplRes.kind).toBe('success')
    const runImplText = (runImplCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(runImplText).toContain('timeout_ms <= 45_000')
    expect(runImplText).toContain('30_000')
    expect(runImplText).toContain('{ timedOut: true }')
    expect(runImplText).toContain('ADOPT_A')
    expect(runImplText).toContain('ADOPT_B')
    expect(runImplText).toContain('04_compare_team_vs_degraded.md')
    expect(runImplText).toContain('06_finalize.md')
    expect(runImplText).toContain('CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md')
    expect(runImplText).toContain('NEVER self-sign `[同行同意]` or `[同行判定通过]`')
    expect(runImplText).toContain('report every agreed/deleted Layer 2 lesson with rationale to the user at session end')

    // 5. BUG_REPRO (Gate 1 & VE 2.25.0 Layer 2 startup gate): Foreman wakeup prompt checks
    const taskCall = makeInvocation('task gate1 reminder check')
    const taskRes = await executeVeCommand(ctx, taskCall.invocation, env)
    expect(taskRes.kind).toBe('success')
    const taskText = (taskCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    expect(taskText).toContain('For Gate 1 compliance, fill or remove every real template placeholder')
    expect(taskText).toContain('\\<...>')
    expect(taskText).toContain('CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md')
    expect(taskText).toContain('NEVER self-sign `[同行同意]` or `[同行判定通过]`')
    expect(taskText).toContain('report every agreed/deleted Layer 2 lesson with rationale to the user at session end')
    expect(taskText).toContain('category: "intent_change"')

    // 6. BUG_REPRO (VE 2.26.0 Problem C): /ve run impl physically passes through state.requirement,
    // requirement_sha256, and intent clarification chain + append-only decisions.jsonl authorization
    expect(runImplText).toContain('[Authoritative User Intent & Intent Clarification Chain]')
    expect(runImplText).toContain(freshImplDraft.requirement)
    expect(runImplText).toContain(freshImplDraft.requirement_sha256)
    expect(runImplText).toContain('ARCHITECTURAL USER-INTENT DEVIATION VERIFICATION')
    expect(runImplText).toContain('Write scope boundary — Lead MUST directly write (full-lifecycle VE control-plane artifacts ONLY)')
    expect(runImplText).toContain('.memory/architecture/*.md')
    expect(runImplText).toContain('append-only authorization')
    expect(runImplText).toContain('STAGE 3 & REWORK CLEAN-ROUND CONVERGENCE GATE')
    expect(runImplText).toContain('stage_3')
    expect(runImplText).not.toMatch(buildLegacyForbiddenTermsRegex())
    expect(runImplText).toContain('Milestone A 3-Pass dual blind review')
    expect(runImplText).toContain('stage_5_rework')
    expect(runImplText).toContain('post_finalize_rework')
    expect(runImplText).toContain('`<= 3` rounds')
    expect(runImplText).toContain('NO total cap on independent user rework batches')
    expect(runImplText).toContain('increment `rework_batch` and reset `round` to `1`')
    expect(runImplText).toContain('never run round 4 in the same batch')

    // 7. BUG_REPRO (2.36.0): /ve run impl injects scope governance redline
    //    (hard redlines vs. temporary no-touch, SCOPE_CONFLICT, SSOT dependency back-scan)
    expect(runImplText).toContain('SCOPE GOVERNANCE — HARD REDLINES VS. TEMPORARY `no-touch` & `SCOPE_CONFLICT` ESCALATION')
    expect(runImplText).toContain('complete fixes supersede inherited temporary `no-touch`')
    expect(runImplText).toContain('MUST escalate `SCOPE_CONFLICT` and NEVER silently skip')
    expect(runImplText).toContain('issue an explicit Override in an incremental contract')
    expect(runImplText).toContain('repo-wide SSOT dependency back-scan')

    // 8. BUG_REPRO (2.37.0): /ve run impl injects engineering-assumption redline,
    //    code-correctness-over-tests redline, and subagent format-error exemption
    expect(runImplText).toMatch(new RegExp([
      'hardcoding[\\s\\S]{0,60}constants[\\s\\S]{0,60}magic numbers',
      '[\\s\\S]{0,60}AST any[\\s\\S]{0,60}network-environment assumptions',
    ].join(''), 'iu'))
    expect(runImplText).toMatch(/unguided blind dual review with zero preset redlines, constraints, or hints/iu)
    expect(runImplText).toMatch(/code correctness takes priority over existing-test compatibility/iu)
    expect(runImplText).toMatch(/never let existing tests constrain or distort/iu)
    expect(runImplText).toMatch(/evaluate the feasibility of updating existing tests/iu)
    expect(runImplText).toContain('INVALID_ARGS')
    expect(runImplText).toContain('INVALID_AGENT_NAME')
    expect(runImplText).toContain('UNSUPPORTED_REASONING_EFFORT')
  })

  it('executes /ve close <draft_id> end-to-end without role writes or followup, hides closed draft from /ve status, and rejects terminal/invalid/attachment calls', async () => {
    const ceiling = await makeTempDir('ve-handler-close-')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    const draft = await createDraft(repo, 'draft to close via handler', { env })
    const statusBefore = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
    expect(statusBefore.kind).toBe('success')
    expect(statusBefore.text).toContain(draft.draft_id)

    // Close via shorthand `cl` from a session bound to any role (no role write, no followup)
    const closeCall = makeInvocation(`cl ${draft.draft_id}`)
    const closeRes = await executeVeCommand(ctx, closeCall.invocation, env)
    expect(closeRes.kind).toBe('success')
    expect(closeRes.text).toBe(`Draft ${draft.draft_id} closed (DRAFTING -> CLOSED).`)
    expect(closeCall.followup).not.toHaveBeenCalled()
    expect(closeCall.appendedEvents).toEqual([])
    expect(getVeSessionRoleState(ctx, closeCall.invocation.agent.session).role).toBeNull()

    // Hidden from /ve status active drafts
    const statusAfter = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
    expect(statusAfter.kind).toBe('success')
    expect(statusAfter.text).not.toContain(draft.draft_id)
    expect(statusAfter.text).toContain('Active drafts: none')

    // Re-closing terminal CLOSED draft fails closed
    const closeAgainCall = makeInvocation(`close ${draft.draft_id}`)
    const closeAgain = await executeVeCommand(ctx, closeAgainCall.invocation, env)
    expect(closeAgain.kind).toBe('error')
    expect(closeAgain.text).toContain('already in terminal status CLOSED')
    expect(closeAgainCall.followup).not.toHaveBeenCalled()
    expect(closeAgainCall.appendedEvents).toEqual([])

    // Closing from sessions already bound to foreman, audit-lead, or impl-lead succeeds,
    // preserves the existing role without appending a new ve/role-assigned entry,
    // does not call agent.followup, and leaves .memory/ve/prompts/ untouched
    for (const boundRole of ['foreman', 'audit-lead', 'impl-lead'] as const) {
      const roleDraft = await createDraft(repo, `draft closed by ${boundRole}`, {
        draftId: `draft-by-${boundRole}`,
        env,
      })
      const roleSessionHolder = makeInvocation('status')
      const roleSession = roleSessionHolder.invocation.agent.session
      assignVeSessionRole(roleSession, boundRole, roleDraft.draft_id)
      expect(getVeSessionRoleState(ctx, roleSession).role).toBe(boundRole)
      const eventsBefore = roleSessionHolder.appendedEvents.length

      const roleCloseCall = makeInvocation(`close ${roleDraft.draft_id}`, { session: roleSession })
      const roleCloseRes = await executeVeCommand(ctx, roleCloseCall.invocation, env)
      expect(roleCloseRes.kind).toBe('success')
      expect(roleCloseRes.text).toBe(`Draft ${roleDraft.draft_id} closed (DRAFTING -> CLOSED).`)
      expect(getVeSessionRoleState(ctx, roleSession).role).toBe(boundRole)
      expect(roleSessionHolder.appendedEvents).toHaveLength(eventsBefore)
      expect(roleCloseCall.appendedEvents).toEqual([])
      expect(roleCloseCall.followup).not.toHaveBeenCalled()
      expect(existsSync(join(repo, '.memory/ve/prompts'))).toBe(false)
    }
  })

  it('strips outer markdown fences, summary sentinel, and Chinese heading from /ve run impl & /ve run audit followups', async () => {
    const ceiling = await makeTempDir('ve-handler-run-fence-strip-')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    const draftBody = [
      '# Frozen Task Prompt',
      '## 目标',
      '- Execute the verified contract cleanly.',
      '## 非目标',
      '- No out-of-scope edits.',
      '## 写入白名单',
      '- src/index.ts',
      '## Oracle',
      '- vitest green',
      '## DoD',
      '- all gates green',
      '',
      '---',
      '',
      '## 二、本版 Prompt 设计要点摘要',
      '',
      '- SUMMARY_SENTINEL_MUST_NOT_LEAK',
      '',
    ].join('\n')

    await ensureSeeds(join(ceiling, 'veh', 've'))
    const readyDraft = await createDraft(repo, 'fence strip and summary anti-leak', {
      initialContent: draftBody,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const freezeRes = await executeVeCommand(ctx, makeInvocation(`freeze ${readyDraft.draft_id}`).invocation, env)
    expect(freezeRes.kind, freezeRes.text).toBe('success')

    const implCall = makeInvocation(`run impl ${readyDraft.draft_id}`)
    const implRes = await executeVeCommand(ctx, implCall.invocation, env)
    expect(implRes.kind).toBe('success')
    expect(implCall.followup).toHaveBeenCalledTimes(1)
    const implText = (implCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    const implFirstLine = implText.split('\n').find(line => line.trim().length > 0) ?? ''
    expect(implText).toContain('# Frozen Task Prompt')
    expect(implFirstLine).not.toContain('可直接复制使用的 Prompt')
    expect(implText).not.toContain('可直接复制使用的 Prompt')
    expect(implText).not.toContain('````markdown')
    expect(implText).not.toContain('本版 Prompt 设计要点摘要')
    expect(implText).not.toContain('SUMMARY_SENTINEL_MUST_NOT_LEAK')
    expect(implRes.text).not.toContain('可直接复制使用的 Prompt')

    // /ve run audit requires an unfrozen/mutable draft
    const auditDraft = await createDraft(repo, 'audit fence strip', {
      initialContent: draftBody,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      env,
    })
    const auditCall = makeInvocation(`run audit ${auditDraft.draft_id}`)
    const auditRes = await executeVeCommand(ctx, auditCall.invocation, env)
    expect(auditRes.kind, auditRes.text).toBe('success')
    expect(auditCall.followup).toHaveBeenCalledTimes(1)
    const auditText = (auditCall.followup.mock.calls[0]?.[0] as { content: { text: string }[] }).content[0]!.text
    const auditFirstLine = auditText.split('\n').find(line => line.trim().length > 0) ?? ''
    expect(auditFirstLine).not.toContain('可直接复制使用的 Prompt')
    expect(auditText).not.toContain('可直接复制使用的 Prompt')
    expect(auditText).not.toContain('````markdown')
    expect(auditText).not.toContain('本版 Prompt 设计要点摘要')
    expect(auditText).not.toContain('SUMMARY_SENTINEL_MUST_NOT_LEAK')
    expect(auditRes.text).not.toContain('可直接复制使用的 Prompt')
  })

  it('auto-migrates legacy .memory/ layout (including active manifest) on /ve entry, skips on v2/clean repos, short-circuits on role/parse errors, and fails closed on safety conflicts', async () => {
    // 1. /ve status auto-migrates legacy layout (including active manifest) and writes layout_version: 2
    {
      const ceiling = await makeTempDir('ve-handler-automig-')
      const repo = join(ceiling, 'repo')
      const vehHome = join(ceiling, 'veh')
      await mkdir(join(repo, '.memory', 'DEGRADED_REVIEW', '2026-12-31_0001_active_run'), { recursive: true })
      await mkdir(join(repo, '.memory', 'prompt'), { recursive: true })
      await writeFile(
        join(repo, '.memory', 'DEGRADED_REVIEW', '2026-12-31_0001_active_run', 'manifest.json'),
        JSON.stringify({
          schema_version: 2,
          run_id: '2026-12-31_0001_active_run',
          lifecycle_state: 'active',
          task_prompt: '.memory/prompt/d1.md',
        }),
        'utf8',
      )
      await writeFile(join(repo, '.memory', 'prompt', 'd1.md'), '# Prompt d1\n', 'utf8')

      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome, GIT_CEILING_DIRECTORIES: ceiling }
      const ctx = makeCtx(repo)
      const firstRes = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
      expect(firstRes.kind, firstRes.text).toBe('success')
      expect(existsSync(join(repo, '.memory', 've', 'prompts', 'd1.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory', 've', 'runs', '2026-12-31_0001_active_run', 'manifest.json'))).toBe(true)
      expect(existsSync(join(repo, '.memory', 'DEGRADED_REVIEW'))).toBe(false)
      const migratedManifest = JSON.parse(
        await readFile(join(repo, '.memory', 've', 'runs', '2026-12-31_0001_active_run', 'manifest.json'), 'utf8'),
      ) as { lifecycle_state: string; task_prompt: string }
      expect(migratedManifest.lifecycle_state).toBe('active')
      expect(migratedManifest.task_prompt).toBe('.memory/ve/prompts/d1.md')

      const wsPath = join(vehHome, 've', 'workspaces.json')
      const wsRawBefore = await readFile(wsPath, 'utf8')
      const ws = JSON.parse(wsRawBefore) as {
        workspaces: { repo_root: string; layout_version?: number }[]
      }
      expect(ws.workspaces[0]?.repo_root).toBe(repo)
      expect(ws.workspaces[0]?.layout_version).toBe(2)

      // Second /ve status skips migration (fast path via layout_version: 2) without rewriting workspaces.json
      const secondRes = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
      expect(secondRes.kind).toBe('success')
      expect(await readFile(wsPath, 'utf8')).toBe(wsRawBefore)
    }

    // 2. /ve task auto-migrates legacy layout and keeps layout_version: 2 after registerWorkspace
    {
      const ceiling = await makeTempDir('ve-handler-automig-task-')
      const repo = join(ceiling, 'repo')
      const vehHome = join(ceiling, 'veh')
      await mkdir(join(repo, '.memory', 'prompt'), { recursive: true })
      await writeFile(join(repo, '.memory', 'prompt', 'legacy.md'), '# legacy\n', 'utf8')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome, GIT_CEILING_DIRECTORIES: ceiling }
      const ctx = makeCtx(repo)
      const taskCall = makeInvocation('task')
      const taskRes = await executeVeCommand(ctx, taskCall.invocation, env)
      expect(taskRes.kind, taskRes.text).toBe('success')
      expect(existsSync(join(repo, '.memory', 've', 'prompts', 'legacy.md'))).toBe(true)
      const ws = JSON.parse(await readFile(join(vehHome, 've', 'workspaces.json'), 'utf8')) as {
        workspaces: { repo_root: string; layout_version?: number }[]
      }
      expect(ws.workspaces.find(w => w.repo_root === repo)?.layout_version).toBe(2)
    }

    // 3. Clean / pure v2 repo (including regular .memory/ve/.DS_Store) stays strictly zero-write on /ve, /ve status, /ve check, /ve close
    {
      const ceiling = await makeTempDir('ve-handler-v2-zerowrite-')
      const repo = join(ceiling, 'repo')
      const vehHome = join(ceiling, 'veh')
      await mkdir(join(repo, '.memory', 've', 'lessons'), { recursive: true })
      await writeFile(join(repo, '.memory', 've', '.DS_Store'), 'mac-finder-meta', 'utf8')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome, GIT_CEILING_DIRECTORIES: ceiling }
      const ctx = makeCtx(repo)

      expect((await executeVeCommand(ctx, makeInvocation('').invocation, env)).kind).toBe('success')
      expect((await executeVeCommand(ctx, makeInvocation('status').invocation, env)).kind).toBe('success')
      expect((await executeVeCommand(ctx, makeInvocation('check missing_draft').invocation, env)).kind).toBe('error')
      expect((await executeVeCommand(ctx, makeInvocation('close missing_draft').invocation, env)).kind).toBe('error')
      expect(existsSync(join(vehHome, 've', 'workspaces.json'))).toBe(false)
      expect(existsSync(join(repo, '.memory', 've', '.DS_Store'))).toBe(true)
    }

    // 4. Invalid command & role conflict short-circuit before ensureRepoMemoryLayout (zero writes, legacy untouched)
    {
      const ceiling = await makeTempDir('ve-handler-shortcircuit-')
      const repo = join(ceiling, 'repo')
      const vehHome = join(ceiling, 'veh')
      await mkdir(join(repo, '.memory', 'prompt'), { recursive: true })
      await writeFile(join(repo, '.memory', 'prompt', 'stay.md'), '# stay\n', 'utf8')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome, GIT_CEILING_DIRECTORIES: ceiling }
      const ctx = makeCtx(repo)

      const invalidRes = await executeVeCommand(ctx, makeInvocation('not-a-subcommand').invocation, env)
      expect(invalidRes.kind).toBe('error')
      expect(existsSync(join(repo, '.memory', 'prompt', 'stay.md'))).toBe(true)
      expect(existsSync(join(vehHome, 've', 'workspaces.json'))).toBe(false)

      const implSession = makeInvocation('task')
      assignVeSessionRole(implSession.invocation.agent.session, 'impl-lead', 'd_existing')
      const roleConflictRes = await executeVeCommand(ctx, implSession.invocation, env)
      expect(roleConflictRes.kind).toBe('error')
      expect(existsSync(join(repo, '.memory', 'prompt', 'stay.md'))).toBe(true)
      expect(existsSync(join(vehHome, 've', 'workspaces.json'))).toBe(false)
    }

    // 5. Safety conflict (symlink / active lock / non-directory .memory) fails closed without writing layout_version: 2
    {
      const ceiling = await makeTempDir('ve-handler-blocked-')
      const repo = join(ceiling, 'repo')
      const vehHome = join(ceiling, 'veh')
      await mkdir(repo, { recursive: true })
      await writeFile(join(repo, '.memory'), 'not-a-directory\n', 'utf8')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome, GIT_CEILING_DIRECTORIES: ceiling }
      const ctx = makeCtx(repo)

      const blockedRes = await executeVeCommand(ctx, makeInvocation('status').invocation, env)
      expect(blockedRes.kind).toBe('error')
      expect(blockedRes.text).toContain('layout migration blocked')
      expect(existsSync(join(vehHome, 've', 'workspaces.json'))).toBe(false)
    }
  })
})
