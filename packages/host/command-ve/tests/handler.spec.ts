import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import { CommandId } from '@deepseek-ai/dsh-commands/brand'
import { createDraft, getDraftDir, readDraftState } from '../src/drafts.ts'
import {
  buildForemanFollowupPrompt,
  executeVeCommand,
  formatDraftGateCheckResult,
  resolveInvocationCwd,
} from '../src/handler.ts'
import { sha256Hex } from '../src/path-safety.ts'
import { CONSTITUTION_FILE, SEED_VERSION } from '../src/seeds.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeInvocation(
  rawInput: string,
  options?: {
    readonly cwd?: string
    readonly attachments?: CommandInvocation['attachments']
  },
): { invocation: CommandInvocation; followup: ReturnType<typeof vi.fn> } {
  const followup = vi.fn()
  const agent = {
    session: {
      header: options?.cwd === undefined ? {} : { cwd: options.cwd },
    },
    followup,
  } as unknown as Agent
  const invocation: CommandInvocation = {
    commandId: CommandId('cmd-ve-test'),
    agent,
    rawInput,
    attachments: options?.attachments ?? [],
    signal: new AbortController().signal,
  }
  return { invocation, followup }
}

function makeCtx(wd?: string): Context {
  return {
    get: (key: string) => (key === 'workingDirectory' && wd !== undefined ? { get: () => wd } : undefined),
  } as unknown as Context
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('VE command handler (all 9 entry points + cwd chain + attachment gate)', () => {
  it('resolves cwd via workingDirectory -> session.header.cwd -> process.cwd()', () => {
    const { invocation: withHeader } = makeInvocation('status', { cwd: '/tmp/header-cwd' })
    expect(resolveInvocationCwd(makeCtx('/tmp/service-cwd'), withHeader)).toBe('/tmp/service-cwd')
    expect(resolveInvocationCwd(makeCtx(), withHeader)).toBe('/tmp/header-cwd')
    const { invocation: noHeader } = makeInvocation('status')
    expect(resolveInvocationCwd(makeCtx(), noHeader)).toBe(process.cwd())
  })

  it('rejects attachments on all 7 restricted entries without invoking agent.followup or ensureSeeds (Oracle 2 & 4)', async () => {
    const ceiling = await makeTempDir('ve-handler-att-')
    const vehHome = join(ceiling, 'veh')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const sampleAttachment = [{ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'AA==' } }] as unknown as CommandInvocation['attachments']

    for (const raw of ['', 'status', 'review', 'check d-1', 'freeze d-1', 'audit d-1', 'audit d-1 --loop --max-rounds 3', 'decide PROP-1 rejected']) {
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
      ['c d-1', 'check'],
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

    for (const raw of ['r d-1', 're d-1']) {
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
    const sampleAttachment = [{ type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'AA==' } }] as unknown as CommandInvocation['attachments']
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

    // 5. /ve audit single-round, --loop, and error on missing draft
    const auditSingle = await executeVeCommand(ctx, makeInvocation(`audit ${draftId}`).invocation, env)
    expect(auditSingle.kind).toBe('success')
    expect(auditSingle.text).toContain('single-round')

    const auditLoop = await executeVeCommand(ctx, makeInvocation(`audit ${draftId} --loop --max-rounds 3`).invocation, env)
    expect(auditLoop.kind).toBe('success')
    expect(auditLoop.text).toContain('loop (max_rounds=3)')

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
    expect(freezeOk.text).toContain(`.memory/prompt/${readyDraft.draft_id}.md`)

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

    const queueDir = join(repo, '.memory', 've')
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
    const queueDir = join(repo, '.memory', 've')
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
      expect(text).toContain('NEVER write directly to `.memory/prompt/`')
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
    const attachmentBlock = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png', data: 'AQID' },
    }
    const sampleAttachments = [attachmentBlock] as unknown as CommandInvocation['attachments']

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
    const queueDir = join(pendingRepo, '.memory', 've')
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

    // Mutate v001.md on disk -> single-round /ve audit captures into v002.md and reports it
    const editedV1 = '# Manually edited v001 on disk\n'
    await writeFile(join(draftDir, 'versions/v001.md'), editedV1, 'utf8')
    const driftSingle = await executeVeCommand(ctx, makeInvocation(`audit ${draftId}`).invocation, env)
    expect(driftSingle.kind).toBe('success')
    expect(driftSingle.text).toContain('audit_prompt_v002.md')
    expect(driftSingle.text).toContain(sha256Hex(editedV1))
    expect(driftSingle.text).toContain('(manual edit captured into new version)')

    // Mutate v002.md on disk -> --loop /ve audit captures into v003.md and reports it
    const editedV2 = '# Manually edited v002 on disk\n'
    await writeFile(join(draftDir, 'versions/v002.md'), editedV2, 'utf8')
    const driftLoop = await executeVeCommand(ctx, makeInvocation(`audit ${draftId} --loop --max-rounds 2`).invocation, env)
    expect(driftLoop.kind).toBe('success')
    expect(driftLoop.text).toContain('audit_loop_prompt_v003.md')
    expect(driftLoop.text).toContain(sha256Hex(editedV2))
    expect(driftLoop.text).toContain('(manual edit captured into new version)')
  })

  it('BUG_REPRO & PRESERVATION (Oracle-1 & Oracle-5): hides non-user /ve review validation warnings from users while preserving valid proposals and Foreman boundaries', async () => {
    const ceiling = await makeTempDir('ve-handler-oracle15-')
    const repo = join(ceiling, 'repo')
    await mkdir(join(repo, '.memory', 've'), { recursive: true })
    await mkdir(join(repo, '.memory', 'DEGRADED_REVIEW', '2026-11-29_bad_manifest'), { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const ctx = makeCtx(repo)

    // AIOS-style corrupted manifest ("schema_version": "2.0" + missing fields) + proposal missing summary
    await writeFile(
      join(repo, '.memory', 'DEGRADED_REVIEW', '2026-11-29_bad_manifest', 'manifest.json'),
      JSON.stringify({ schema_version: '2.0', run_id: 'run-bad-manifest', lifecycle_state: 'finalized' }),
      'utf8',
    )
    await writeFile(
      join(repo, '.memory', 've', 'pending_global_backprop.jsonl'),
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
      join(repo, '.memory', 've', 'pending_global_backprop.jsonl'),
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

    // 2. Incomplete draft fails with detailed gate issues and leaves zero lock files or .memory/prompt/
    const incompleteDraft = await createDraft(repo, 'incomplete check draft', { env })
    const failCall = makeInvocation(`check ${incompleteDraft.draft_id}`)
    const failRes = await executeVeCommand(ctx, failCall.invocation, env)
    expect(failRes.kind).toBe('error')
    expect(failRes.text).toContain(`VE Draft Gate Check FAILED for ${incompleteDraft.draft_id}`)
    expect(failRes.text).toContain('Gate 5')
    expect(failCall.followup).not.toHaveBeenCalled()
    expect(existsSync(join(repo, '.memory', 'prompt'))).toBe(false)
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
    expect(existsSync(join(repo, '.memory', 'prompt'))).toBe(false)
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

    // 4. /ve c <draftId> matches /ve check <draftId>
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
    const shortCheckCall = makeInvocation(`c ${readyDraft.draft_id}`)
    const shortCheck = await executeVeCommand(ctx, shortCheckCall.invocation, env)
    const fullCheck = await executeVeCommand(ctx, makeInvocation(`check ${readyDraft.draft_id}`).invocation, env)
    expect(shortCheck.kind).toBe('success')
    expect(shortCheck.text).toBe(fullCheck.text)
    expect(shortCheck.text).toContain(`VE Draft Gate Check PASSED for ${readyDraft.draft_id}`)
    expect(shortCheckCall.followup).not.toHaveBeenCalled()

    // 5. /ve d PROP-H1 me approved resolves both subcommand and decision enum end-to-end
    const queueDir = join(repo, '.memory', 've')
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
    await mkdir(join(repo, '.memory', 'DEGRADED_REVIEW', runId), { recursive: true })
    await writeFile(
      join(repo, '.memory', 'DEGRADED_REVIEW', runId, 'manifest.json'),
      JSON.stringify({ schema_version: '2.0', run_id: runId, lifecycle_state: 'finalized' }),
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
    expect(standbyFollowup).toContain(`.memory/DEGRADED_REVIEW/${runId}/manifest.json`)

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
      join(repo, '.memory', 'DEGRADED_REVIEW', runId, 'manifest.json'),
      JSON.stringify({
        schema_version: 2,
        run_id: runId,
        repo_root: repo,
        draft_id: draftId,
        task_prompt: `.memory/prompt/${draftId}.md`,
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
      file: '.memory/ve/pending_global_backprop.jsonl',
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
    expect(truncated).toContain('.memory/ve/pending_global_backprop.jsonl:3: Issue 1')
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

    // 3. Freeze draft -> /ve audit single & --loop rejected with /ve resume <draft_id> [instruction] guidance
    const freezeRes = await executeVeCommand(ctx, makeInvocation(`freeze ${mutableDraft.draft_id}`).invocation, env)
    expect(freezeRes.kind).toBe('success')

    for (const cmd of [
      `audit ${mutableDraft.draft_id}`,
      `audit ${mutableDraft.draft_id} --loop --max-rounds 2`,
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
    const sampleAttachment = [{
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png', data: 'AA==' },
    }] as unknown as CommandInvocation['attachments']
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
      draftDir: '/tmp/demo-repo/.memory/foreman/drafts/2026-12-06_1750_demo',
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
      draftDir: '/tmp/demo-repo/.memory/foreman/drafts/2026-12-06_1750_demo',
      versionFile: 'versions/v001.md',
      pendingProposalCount: 0,
    })

    for (const [mode, prompt] of [
      ['standby intake', standbyPrompt],
      ['active draft', activePrompt],
    ] as const) {
      expect(prompt, `${mode} must authorize Foreman repo-local 03-lessons.md governance`).toContain('.memory/ve/03-lessons.md')
      expect(prompt, `${mode} must authorize Foreman props submission to pending_global_backprop.jsonl`).toContain('.memory/ve/pending_global_backprop.jsonl')
      expect(prompt, `${mode} must mention draft:<draft_id> or foreman: provenance when submitting props without an implementation run_id`).toMatch(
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
})
