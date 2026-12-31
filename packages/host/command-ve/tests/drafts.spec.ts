import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkRepoArtifacts } from '../src/artifacts.ts'
import {
  checkDraftGates,
  closeDraft,
  computeBasisHashes,
  createDraft,
  DRAFT_ONLY_HEADER,
  evaluateFreezeGates,
  extractStructuredSectionHeadings,
  findForbiddenFrozenProofMarkers,
  findUnresolvedPlaceholders,
  formatFrozenExport,
  formatFrozenProof,
  freezeDraft,
  generateAuditPrompt,
  getDraftDir,
  loadFrozenDraftForRun,
  normalizeDraftContent,
  parseFrozenExport,
  readDraftReviews,
  readDraftState,
  readIntentAnnotations,
  resolveEffectivePromptHash,
  resumeDraft,
  slugifyTask,
  splitFrozenBodyAndSummary,
  stripDraftHeaderLines,
  stripFrozenProof,
  syncManualEdit,
  unwrapDraftContractFence,
  validateExternalReviewRecord,
  validateFrozenSummaryTail,
} from '../src/drafts.ts'
import { formatNextExecutableCommands, getNextExecutableCommands } from '../src/next-commands.ts'
import { sha256Hex } from '../src/path-safety.ts'
import { ensureSeeds, ROLE_LESSON_SEED_FILES } from '../src/seeds.ts'
import { loadDraftStateSchema } from '../src/state-machine.ts'
import type { DraftState, ExternalReviewRecord } from '../src/types.ts'

const tempDirs: string[] = []
const HASH_A = sha256Hex('basis-a')
const HASH_B = sha256Hex('basis-b')
const HASH_C = sha256Hex('basis-c')
const LESSONS_HASH = sha256Hex('effective-lessons')
const TEMPLATE_HASH = sha256Hex('template-content')

const CLEAN_PROMPT = [
  '# Task Prompt: Auth Middleware',
  '',
  '## 目标',
  '- Implement deterministic middleware validation.',
  '',
  '## 非目标',
  '- No database schema changes.',
  '',
  '## 写入白名单',
  '- packages/auth/**',
  '',
  '## Oracle',
  '- Invalid token returns 401.',
  '',
  '## DoD',
  '- 100% unit test coverage and zero lint errors.',
  '',
].join('\n')

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 've-drafts-repo-'))
  tempDirs.push(dir)
  return dir
}

async function makeIsolatedEnv(): Promise<NodeJS.ProcessEnv> {
  const vehHome = await mkdtemp(join(tmpdir(), 've-drafts-home-'))
  tempDirs.push(vehHome)
  return { ...process.env, VEH_HOME: vehHome }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Durable foreman drafts, audit loops & freeze gates (Oracle 1 & 4)', () => {
  it('slugifies requirements, creates immutable versions, handles ID collisions, and captures manual edits', async () => {
    expect(slugifyTask('Review Auth Middleware!')).toBe('review_auth_middleware')
    expect(slugifyTask('中文需求')).toBe('task')

    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const fixedNow = new Date('2026-11-28T12:00:00Z')
    const d1 = await createDraft(repo, 'auth fix', { now: fixedNow, env })
    const d2 = await createDraft(repo, 'auth fix', { now: fixedNow, env })
    const d3 = await createDraft(repo, 'auth fix', { now: fixedNow, env })
    expect(d1.draft_id).toBe('2026-11-28_1200_auth_fix')
    expect(d2.draft_id).toBe('2026-11-28_1200_auth_fix_a2')
    expect(d3.draft_id).toBe('2026-11-28_1200_auth_fix_a3')

    expect(await readDraftState(repo, 'nonexistent')).toBeNull()
    expect(await syncManualEdit(repo, 'nonexistent')).toBeNull()
    expect(await readDraftReviews(join(repo, 'missing-dir'))).toEqual([])

    // No manual edit -> no new version
    const unchanged = await syncManualEdit(repo, d1.draft_id)
    expect(unchanged?.capturedManualEdit).toBe(false)

    // User manually edits v001.md -> ingested as immutable v002.md
    const draftDir = getDraftDir(repo, d1.draft_id)
    await writeFile(join(draftDir, 'versions/v001.md'), `${CLEAN_PROMPT}\n# Manual edit\n`, 'utf8')
    const resumed = await resumeDraft(repo, d1.draft_id, {
      attachmentHashes: [sha256Hex('att-1')],
    })
    expect(resumed.ok).toBe(true)
    if (resumed.ok) {
      expect(resumed.capturedManualEdit).toBe(true)
      expect(resumed.state.revision).toBe(2)
      expect(resumed.state.current_version_file).toBe('versions/v002.md')
      expect(resumed.state.attachment_hashes).toEqual([sha256Hex('att-1')])
    }

    // Resume without attachments preserves state cleanly
    const resumedNoAtt = await resumeDraft(repo, d1.draft_id)
    expect(resumedNoAtt.ok).toBe(true)

    // Missing draft resume fails
    expect((await resumeDraft(repo, 'missing')).ok).toBe(false)
  })

  it('generates read-only and revisable audit prompts for mutable drafts, and rejects audit on terminal drafts', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'audit target', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    // Read-only audit for mutable draft (orthogonal with maxRounds)
    const readOnlyRes = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true, maxRounds: 2 })
    expect(readOnlyRes.ok).toBe(true)
    if (readOnlyRes.ok) {
      expect(readOnlyRes.readOnly).toBe(true)
      expect(readOnlyRes.maxRounds).toBe(2)
      expect(readOnlyRes.promptPath).toContain('reviews/audit_prompt_v001.md')
      expect(readOnlyRes.promptPath.startsWith('.memory/ve/prompts/')).toBe(false)
      const content = await readFile(join(repo, readOnlyRes.promptPath), 'utf8')
      expect(readOnlyRes.content).toBe(content)
      expect(content).toContain(draft.current_version_sha256)
      expect(content).toContain('audit_batch_id')
      expect(content).toContain('audit_mode: "read_only"')
      expect(content).toContain('max_rounds: 2')
      expect(content).toContain('review_kind: "read_only_dual"')
      expect(content).toContain('stop_reason: "read_only_report"')
      expect(content).toContain('is_final_handoff: true')
      expect(content).toContain(`/ve freeze ${draft.draft_id}`)
      expect(content).toContain(`/ve run impl ${draft.draft_id}`)
    }

    // Default revisable multi-round audit for mutable draft with custom maxRounds
    const revisable = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 3 })
    expect(revisable.ok).toBe(true)
    if (revisable.ok) {
      expect(revisable.readOnly).toBe(false)
      expect(revisable.maxRounds).toBe(3)
      expect(revisable.promptPath).toContain('reviews/audit_prompt_v001.md')
      const content = await readFile(join(repo, revisable.promptPath), 'utf8')
      expect(revisable.content).toBe(content)
      expect(content).toContain('max_rounds: `3`')
      expect(content).toContain('PROMPT_HASH_MISMATCH')
      expect(content).toContain('concurrent cross-examination')
      expect(content).toContain('Re-review (复审) vs. next-round blind review')
      expect(content).toContain('REJECTED / DEFERRED')
      expect(content).toContain('ve_check_draft')
      expect(content).toContain(`draft_id: "${draft.draft_id}"`)
      expect(content).toContain('Intermediate rounds')
      expect(content).toContain('versions/v(NNN+1).md')
      expect(content).toContain('Historical reviews on older versions never block a newer draft version.')
      expect(content).toContain('Final closure')
      expect(content).toContain('verdict: "READY"')
      expect(content).toContain('current_version_sha256')
      expect(content).toContain('ok: true')
      expect(content).toContain('NEEDS_RECONFIRM')
      expect(content).toContain('Draft Execution Guard')
      expect(content).toContain('re-running `ve_check_draft`')
      expect(content).toContain("NEVER overwrite any historical completed round's `reviews/*.json`")
      expect(content).toContain('NEVER forge `basis_override_ack`')
      expect(content).toContain('acknowledged_by: "user"')
      expect(content).toContain('Gate 7 (BASIS_STALE)')
      expect(content).toContain('open_blockers')
      expect(content).toContain(`/ve freeze ${draft.draft_id}`)
      expect(content).toContain(`/ve run impl ${draft.draft_id}`)
    }

    // Freeze draft, then both default revisable and --read-only audit are rejected with /ve resume guidance
    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)

    const frozenDefault = await generateAuditPrompt(repo, draft.draft_id)
    expect(frozenDefault.ok).toBe(false)
    if (!frozenDefault.ok) {
      expect(frozenDefault.error).toContain('FROZEN')
      expect(frozenDefault.error).toContain(`/ve resume ${draft.draft_id} [instruction]`)
      expect(frozenDefault.error).not.toContain('review_json_path')
      expect(frozenDefault.error).not.toContain('/ve revise')
    }

    const frozenReadOnly = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true, maxRounds: 3 })
    expect(frozenReadOnly.ok).toBe(false)
    if (!frozenReadOnly.ok) {
      expect(frozenReadOnly.error).toContain('FROZEN')
      expect(frozenReadOnly.error).toContain(`/ve resume ${draft.draft_id} [instruction]`)
      expect(frozenReadOnly.error).not.toContain('review_json_path')
      expect(frozenReadOnly.error).not.toContain('/ve revise')
    }

    // Frozen draft cannot be frozen again; resuming it supersedes it, and terminal SUPERSEDED cannot be resumed
    expect((await freezeDraft(repo, draft.draft_id, { env })).ok).toBe(false)
    const supersededOnResume = await resumeDraft(repo, draft.draft_id, { env })
    expect(supersededOnResume.ok).toBe(true)
    expect((await resumeDraft(repo, draft.draft_id, { env })).ok).toBe(false)

    // Missing draft fails audit and freeze
    expect((await generateAuditPrompt(repo, 'no-such-draft')).ok).toBe(false)
    expect((await freezeDraft(repo, 'no-such-draft', { env })).ok).toBe(false)
  })

  it('enforces all 7 freeze gates including placeholders, P0/P1 findings, NEEDS_RECONFIRM, and basis_override_ack hash equality', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'freeze gate check', {
      initialContent: '# Incomplete <placeholder>',
      basisHashes: { 'AGENTS.md': HASH_A },
      effectiveLessonsSha256: null,
      templateSha256: null,
    })

    const badState: DraftState = {
      ...draft,
      basis_status: 'BASIS_STALE',
      open_blockers: ['Need sign-off'],
      basis_override_ack: {
        acknowledged: true,
        acknowledged_by: 'user',
        acknowledged_at: '2026-11-28T12:00:00Z',
        frozen_basis_hashes: { 'AGENTS.md': HASH_A },
        current_basis_hashes: { 'AGENTS.md': HASH_B },
      },
    }

    const reviews: ExternalReviewRecord[] = [
      {
        review_id: 'rev-1',
        draft_id: draft.draft_id,
        target_state: 'DRAFT',
        prompt_sha256: draft.current_version_sha256,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        findings: [
          {
            finding_id: 'F-01',
            severity: 'P0',
            location: 'v001.md:1',
            summary: 'Blocking issue',
            evidence: 'proof',
            suggestion: 'fix it',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
          {
            finding_id: 'F-02',
            severity: 'P2',
            location: 'v001.md:2',
            summary: 'Reconfirm needed',
            evidence: 'proof',
            suggestion: 'recheck',
            status: 'NEEDS_RECONFIRM',
            fixed_in_version: null,
            rationale: '',
          },
          {
            finding_id: 'F-03',
            severity: 'P2',
            location: 'v001.md:3',
            summary: 'Non-blocking minor polish',
            evidence: 'proof',
            suggestion: 'optional',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
          {
            finding_id: 'F-04',
            severity: 'P1',
            location: 'v001.md:4',
            summary: 'Already fixed issue',
            evidence: 'proof',
            suggestion: 'done',
            status: 'FIXED',
            fixed_in_version: 'v002.md',
            rationale: 'fixed',
          },
        ],
      },
    ]

    // Measured basis hash changed to HASH_C -> ack (HASH_B) is stale!
    const gate = evaluateFreezeGates(badState, 'tampered <placeholder>', reviews, { 'AGENTS.md': HASH_C })
    expect(gate.ok).toBe(false)
    expect(gate.failures.some(f => f.includes('Gate 1'))).toBe(true)
    expect(gate.failures.some(f => f.includes('Gate 2'))).toBe(true)
    expect(gate.failures.some(f => f.includes('Gate 3') && f.includes('F-01'))).toBe(true)
    expect(gate.failures.some(f => f.includes('Gate 3') && f.includes('F-02'))).toBe(true)
    expect(gate.failures.some(f => f.includes('Gate 4'))).toBe(true)
    expect(gate.failures.some(f => f.includes('Gate 5'))).toBe(true)
    expect(gate.failures.some(f => f.includes('Gate 6'))).toBe(true)
    expect(gate.failures.some(f => f.includes('Gate 7'))).toBe(true)

    // Also test basis map key-length mismatch in Gate 7
    const gateKeyMismatch = evaluateFreezeGates(
      {
        ...draft,
        current_version_sha256: sha256Hex(CLEAN_PROMPT),
        effective_lessons_sha256: LESSONS_HASH,
        template_sha256: TEMPLATE_HASH,
      },
      CLEAN_PROMPT,
      [],
      { 'AGENTS.md': HASH_A, 'extra.md': HASH_B },
    )
    expect(gateKeyMismatch.ok).toBe(false)
    expect(gateKeyMismatch.failures.some(f => f.includes('Gate 7'))).toBe(true)

    // Matching basis_override_ack passes Gate 7
    const goodStaleDraft = await createDraft(repo, 'stale ok', {
      initialContent: CLEAN_PROMPT,
      basisHashes: { 'AGENTS.md': HASH_A },
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
    })
    const staleDir = getDraftDir(repo, goodStaleDraft.draft_id)
    const ackedState: DraftState = {
      ...goodStaleDraft,
      basis_status: 'BASIS_STALE',
      basis_override_ack: {
        acknowledged: true,
        acknowledged_by: 'user',
        acknowledged_at: '2026-11-28T12:05:00Z',
        frozen_basis_hashes: { 'AGENTS.md': HASH_A },
        current_basis_hashes: { 'AGENTS.md': HASH_B },
      },
    }
    await writeFile(join(staleDir, 'state.json'), JSON.stringify(ackedState, null, 2))
    const frozenOk = await freezeDraft(repo, goodStaleDraft.draft_id, {
      currentBasisHashes: { 'AGENTS.md': HASH_B },
    })
    expect(frozenOk.ok).toBe(true)
    if (frozenOk.ok) {
      expect(existsSync(join(repo, frozenOk.exportPath))).toBe(true)
    }

    // Freeze fails cleanly when draft still has placeholders
    const failFreeze = await freezeDraft(repo, draft.draft_id, { env })
    expect(failFreeze.ok).toBe(false)
  })

  it('rejects PROMPT_HASH_MISMATCH and performs FROZEN -> SUPERSEDED archival and derivation on SUPERSEDE_AND_REVISE', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'supersede flow', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      now: new Date('2026-11-28T13:00:00Z'),
      env,
    })

    // Direct text revision on mutable draft
    const textRev = await resumeDraft(repo, draft.draft_id, { instruction: 'add edge case details' })
    expect(textRev.ok).toBe(true)
    if (textRev.ok) {
      expect(textRev.state.revision).toBe(2)
      expect(textRev.capturedManualEdit).toBe(false)
    }

    // Import valid READY review on mutable draft with newContent and attachmentHashes
    const draftDir = getDraftDir(repo, draft.draft_id)
    const currentAfterRev = (await readDraftState(repo, draft.draft_id))!
    const readyReviewPath = join(draftDir, 'reviews', 'rev-ready.json')
    const readyReview: ExternalReviewRecord = {
      review_id: 'rev-ready',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: currentAfterRev.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
    }
    await writeFile(readyReviewPath, JSON.stringify(readyReview, null, 2))
    const reviewAttHash = sha256Hex('mutable-review-attachment')
    const importedMutable = await resumeDraft(repo, draft.draft_id, {
      instruction: readyReviewPath,
      newContent: CLEAN_PROMPT,
      attachmentHashes: [reviewAttHash, reviewAttHash],
    })
    expect(importedMutable.ok).toBe(true)
    if (importedMutable.ok) {
      expect(importedMutable.state.status).toBe('EXTERNAL_REVIEW')
      expect(importedMutable.importedReviewId).toBe('rev-ready')
      expect(importedMutable.capturedManualEdit).toBe(false)
      expect(importedMutable.state.attachment_hashes).toEqual([reviewAttHash])
    }

    // Import FIX_BEFORE_FREEZE review without newContent sets EXTERNAL_REVIEW and deduplicates attachments
    const afterReady = (await readDraftState(repo, draft.draft_id))!
    const fixReviewRel = 'reviews/rev-fix.json'
    const fixReview: ExternalReviewRecord = {
      review_id: 'rev-fix',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: afterReady.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [],
    }
    await writeFile(join(draftDir, fixReviewRel), JSON.stringify(fixReview, null, 2))
    const fixAttHash = sha256Hex('mutable-fix-review-attachment')
    const importedFix = await resumeDraft(repo, draft.draft_id, {
      instruction: fixReviewRel,
      attachmentHashes: [reviewAttHash, fixAttHash],
    })
    expect(importedFix.ok).toBe(true)
    if (importedFix.ok) {
      expect(importedFix.state.status).toBe('EXTERNAL_REVIEW')
      expect(importedFix.capturedManualEdit).toBe(false)
      expect(importedFix.state.attachment_hashes).toEqual([reviewAttHash, fixAttHash])
    }

    // Freeze the draft
    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    const frozenState = (await readDraftState(repo, draft.draft_id))!
    const shortSha = frozenState.frozen_export_sha256!.slice(0, 8)

    // Reject PROMPT_HASH_MISMATCH review on FROZEN draft
    const badHashReviewPath = join(draftDir, 'reviews', 'rev-mismatch.json')
    await writeFile(badHashReviewPath, JSON.stringify({
      review_id: 'rev-mismatch',
      draft_id: draft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: sha256Hex('wrong-content'),
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))
    const mismatchRes = await resumeDraft(repo, draft.draft_id, { instruction: badHashReviewPath, env })
    expect(mismatchRes.ok).toBe(false)
    if (!mismatchRes.ok) {
      expect(mismatchRes.error).toContain('PROMPT_HASH_MISMATCH')
    }

    // Accept valid SUPERSEDE_AND_REVISE review -> archive old export, mark SUPERSEDED, derive new DRAFTING draft (PRESERVATION)
    const supersedePath = join(draftDir, 'reviews', 'rev-supersede.json')
    await writeFile(supersedePath, JSON.stringify({
      review_id: 'rev-supersede',
      draft_id: draft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: frozenState.frozen_export_sha256!,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))

    const superseded = await resumeDraft(repo, draft.draft_id, {
      instruction: supersedePath,
      now: new Date('2026-11-28T13:05:00Z'),
      env,
    })
    expect(superseded.ok).toBe(true)
    if (superseded.ok) {
      expect(superseded.capturedManualEdit).toBe(false)
      expect(superseded.supersededFrom).toBe(draft.draft_id)
      expect(superseded.archivedExportPath).toBe(`.memory/ve/prompts/archive/${draft.draft_id}_superseded_${shortSha}.md`)
      expect(existsSync(join(repo, superseded.archivedExportPath!))).toBe(true)
      expect(existsSync(join(repo, frozenState.frozen_export_path!))).toBe(false)
      expect(superseded.state.status).toBe('DRAFTING')
      expect(superseded.state.parent_draft_id).toBe(draft.draft_id)

      const oldAfter = (await readDraftState(repo, draft.draft_id))!
      expect(oldAfter.status).toBe('SUPERSEDED')
      expect(oldAfter.superseded_by).toBe(superseded.state.draft_id)
    }

    // Importing a review against SUPERSEDED draft fails with terminal status error
    const supersededTerminalReviewPath = join(draftDir, 'reviews', 'rev-superseded-terminal.json')
    await writeFile(supersededTerminalReviewPath, JSON.stringify({
      review_id: 'rev-superseded-terminal',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: frozenState.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))
    const terminalRev = await resumeDraft(repo, draft.draft_id, { instruction: supersededTerminalReviewPath })
    expect(terminalRev.ok).toBe(false)
    if (!terminalRev.ok) {
      expect(terminalRev.error).toContain('terminal status SUPERSEDED')
    }
    // Missing draft fails resume
    expect((await resumeDraft(repo, 'missing-draft', { instruction: 'note' })).ok).toBe(false)
    // Missing .json path fails on SUPERSEDED
    expect((await resumeDraft(repo, draft.draft_id, { instruction: 'missing.json' })).ok).toBe(false)
  })

  it('enforces getDraftDir safety, live computeBasisHashes drift detection, Gate 7 ack runtime guard, and null-export supersede', async () => {
    const repo = await makeRepo()
    const vehHome = await makeRepo()
    const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome }

    // Defense-in-depth getDraftDir rejects unsafe draftId
    expect(() => getDraftDir(repo, '../escape')).toThrow(/Invalid draft_id/)

    // Populate basis files on disk and verify computeBasisHashes reads them and skips missing ones
    const archPath = join(repo, '.memory', 'architecture', 've-command-backprop-architecture.md')
    await mkdir(join(repo, '.memory', 'architecture'), { recursive: true })
    await writeFile(archPath, '# Arch v1\n', 'utf8')
    const specPath = join(vehHome, 've', '01-prompt-spec.md')
    await mkdir(join(vehHome, 've'), { recursive: true })
    await writeFile(specPath, '# Spec v1\n', 'utf8')

    const initialHashes = await computeBasisHashes(repo, env)
    expect(initialHashes['.memory/architecture/ve-command-backprop-architecture.md']).toBe(sha256Hex('# Arch v1\n'))
    expect(initialHashes['$VEH_HOME/ve/01-prompt-spec.md']).toBe(sha256Hex('# Spec v1\n'))
    expect(initialHashes['$VEH_HOME/ve/02-team-workflow.md']).toBeUndefined()

    const draft = await createDraft(repo, 'basis drift test', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const normalizedClean = normalizeDraftContent(CLEAN_PROMPT)
    expect(draft.frozen_basis_hashes).toEqual(initialHashes)
    // Calling evaluateFreezeGates without explicit currentBasisHashes defaults to frozen_basis_hashes
    expect(evaluateFreezeGates(draft, normalizedClean, []).ok).toBe(true)

    // Mutate basis file on disk -> freezeDraft detects drift and rejects with Gate 7 BASIS_STALE
    await writeFile(specPath, '# Spec v2 mutated\n', 'utf8')
    const staleFreeze = await freezeDraft(repo, draft.draft_id, { env })
    expect(staleFreeze.ok).toBe(false)
    if (!staleFreeze.ok) {
      expect(staleFreeze.failures.some(f => f.includes('Gate 7'))).toBe(true)
    }

    // Gate 7 runtime guard rejects basis_override_ack when acknowledged !== true or acknowledged_by !== 'user'
    const driftedHashes = await computeBasisHashes(repo, env)
    const ackFalseState: DraftState = {
      ...draft,
      basis_status: 'BASIS_STALE',
      basis_override_ack: {
        acknowledged: false as never,
        acknowledged_by: 'user',
        acknowledged_at: '2026-11-28T12:00:00Z',
        frozen_basis_hashes: initialHashes,
        current_basis_hashes: driftedHashes,
      },
    }
    expect(evaluateFreezeGates(ackFalseState, normalizedClean, [], driftedHashes).ok).toBe(false)

    const ackNonUserState: DraftState = {
      ...draft,
      basis_status: 'BASIS_STALE',
      basis_override_ack: {
        acknowledged: true,
        acknowledged_by: 'agent' as never,
        acknowledged_at: '2026-11-28T12:00:00Z',
        frozen_basis_hashes: initialHashes,
        current_basis_hashes: driftedHashes,
      },
    }
    expect(evaluateFreezeGates(ackNonUserState, normalizedClean, [], driftedHashes).ok).toBe(false)

    // Supersede a FROZEN draft whose frozen_export_path is null (covers null branch cleanly)
    const draftDir = getDraftDir(repo, draft.draft_id)
    const frozenNullExport: DraftState = {
      ...draft,
      status: 'FROZEN',
      frozen_export_path: null,
      frozen_at: '2026-11-28T12:00:00Z',
    }
    await writeFile(join(draftDir, 'state.json'), `${JSON.stringify(frozenNullExport, null, 2)}\n`, 'utf8')
    const revPath = join(draftDir, 'reviews', 'rev-null-export.json')
    await writeFile(revPath, JSON.stringify({
      review_id: 'rev-null-export',
      draft_id: draft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: draft.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))
    const supNull = await resumeDraft(repo, draft.draft_id, { instruction: revPath, env })
    expect(supNull.ok).toBe(true)
    if (supNull.ok) {
      const expectedArchivePath = `.memory/ve/prompts/archive/${draft.draft_id}_superseded_${draft.current_version_sha256.slice(0, 8)}.md`
      expect(supNull.archivedExportPath).toBe(expectedArchivePath)
      const v1Content = await readFile(join(draftDir, 'versions/v001.md'), 'utf8')
      expect(await readFile(join(repo, supNull.archivedExportPath!), 'utf8')).toBe(v1Content)
    }
  })
})

describe('Oracle-1: DRAFT_ONLY header injection & copy-paste heading normalization', () => {
  it('injects DRAFT_ONLY_HEADER on default and custom drafts, stays idempotent with BOM/blank/indent, and rewrites copy-paste ATX headings orthogonally', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const defaultDraft = await createDraft(repo, 'header check', {
      now: new Date('2026-11-28T14:00:00Z'),
      env,
    })
    const defaultDir = getDraftDir(repo, defaultDraft.draft_id)
    const defaultV1 = await readFile(join(defaultDir, 'versions/v001.md'), 'utf8')
    expect(defaultV1.startsWith(`${DRAFT_ONLY_HEADER}\n\n# Draft: ${defaultDraft.draft_id}`)).toBe(true)
    expect(defaultDraft.current_version_sha256).toBe(sha256Hex(defaultV1))
    expect(defaultDraft.final_prompt_sha256).toBeNull()
    expect(defaultDraft.frozen_export_sha256).toBeNull()

    // Already has header with BOM, leading blank lines, and horizontal whitespace before ⛔ + copy-paste ATX headings
    const preHeaderInput = [
      '\uFEFF',
      '   ',
      `  \t${DRAFT_ONLY_HEADER}`,
      '',
      '## 一、可直接复制使用的 Prompt',
      '### 直接复制使用',
      '#### 可复制使用Prompt',
      '## 直接复制使用 指南',
      '### 可复制使用 手册',
      '## Direct Copy-Paste Prompt',
      '### Ready to Copy',
      '',
      '正文说明：严禁直接复制使用此草稿，也不要 Direct Copy-Paste。',
    ].join('\n')

    const normalized = normalizeDraftContent(preHeaderInput)
    expect(normalized.startsWith('⛔ [DRAFT_ONLY / NOT_FROZEN]')).toBe(true)
    expect(normalized.match(/⛔ \[DRAFT_ONLY \/ NOT_FROZEN\]/gu)).toHaveLength(1)
    expect(normalized).toContain('## 一、Team Lead 执行任务契约')
    expect(normalized).toContain('### Team Lead 执行任务契约')
    expect(normalized).toContain('#### Team Lead 执行任务契约')
    expect(normalized).toContain('## Team Lead 执行任务契约 指南')
    expect(normalized).toContain('### Team Lead 执行任务契约 手册')
    expect(normalized).toContain('## Team Lead 执行任务契约')
    expect(normalized).not.toMatch(/^#.*(?:直接复制使用|可复制使用|Direct\s+Copy-?Paste|Ready\s+to\s+Copy)/gmu)
    // Body prose is preserved untouched
    expect(normalized).toContain('正文说明：严禁直接复制使用此草稿，也不要 Direct Copy-Paste。')

    // Calling normalizeDraftContent a second time is strictly idempotent
    expect(normalizeDraftContent(normalized)).toBe(normalized)

    // End-to-end persistence via createDraft with preHeaderInput
    const customDraft = await createDraft(repo, 'custom header check', {
      initialContent: preHeaderInput,
      now: new Date('2026-11-28T14:05:00Z'),
      env,
    })
    const customDir = getDraftDir(repo, customDraft.draft_id)
    const customV1 = await readFile(join(customDir, 'versions/v001.md'), 'utf8')
    expect(customV1).toBe(normalized)
    expect(customDraft.current_version_sha256).toBe(sha256Hex(customV1))
  })
})

describe('Oracle-2 & Oracle-3: freezeDraft export, FROZEN_PROOF, hash consistency, re-freeze & legacy fallbacks', () => {
  it('strips top draft headers preserving CRLF/LF and in-body DRAFT_ONLY references, and handles header-only/empty inputs', () => {
    // Empty and pure-header inputs (with and without trailing newline)
    expect(stripDraftHeaderLines('')).toBe('')
    expect(stripDraftHeaderLines(`\uFEFF${DRAFT_ONLY_HEADER}`)).toBe('')
    expect(stripDraftHeaderLines(`${DRAFT_ONLY_HEADER}\n\n# Draft: 2026-11-28_1400_only\n   \n`)).toBe('')

    // CRLF preservation + in-body DRAFT_ONLY / NOT_FROZEN reference preservation
    const crlfDraft = [
      `\uFEFF${DRAFT_ONLY_HEADER}`,
      '',
      '# Draft: 2026-11-28_1400_crlf',
      '',
      '## 阶段 0.0 Preflight',
      '禁止执行带 `DRAFT_ONLY / NOT_FROZEN` 标记的文件。',
      '⛔ [DRAFT_ONLY / NOT_FROZEN] 正文示例行不得被误删。',
    ].join('\r\n')
    const stripped = stripDraftHeaderLines(crlfDraft)
    expect(stripped).toBe([
      '## 阶段 0.0 Preflight',
      '禁止执行带 `DRAFT_ONLY / NOT_FROZEN` 标记的文件。',
      '⛔ [DRAFT_ONLY / NOT_FROZEN] 正文示例行不得被误删。',
    ].join('\r\n'))
  })

  it('produces non-self-referential FROZEN_PROOF, keeps vNNN.md immutable, validates schema, and re-freezes with a single proof block', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const bodyWithDocRef = [
      '# Draft: 2026-11-28_1500_proof_test',
      '',
      '## 一、可直接复制使用的 Prompt',
      '## 目标',
      '- 阶段 0.0 检查 `DRAFT_ONLY / NOT_FROZEN` 与 `<!-- VE_FROZEN_PROOF:END -->` 说明。',
      '',
      '## 非目标',
      '- 不修改外部目录。',
      '',
      '## 写入白名单',
      '- packages/host/command-ve/src/drafts.ts',
      '',
      '## Oracle',
      '- 三方哈希一致。',
      '',
      '## DoD',
      '- 100% 覆盖率。',
      '',
    ].join('\n')

    const draft = await createDraft(repo, 'proof test', {
      initialContent: bodyWithDocRef,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      now: new Date('2026-11-28T15:00:00Z'),
      env,
    })
    const draftDir = getDraftDir(repo, draft.draft_id)
    const v1BeforeFreeze = await readFile(join(draftDir, 'versions/v001.md'), 'utf8')

    // Freeze
    const freezeTime = new Date('2026-11-28T15:05:00Z')
    const frozen = await freezeDraft(repo, draft.draft_id, { now: freezeTime, env })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return

    // Export path uses draft_id, and v001.md is byte-for-byte immutable
    expect(frozen.exportPath).toBe(`.memory/ve/prompts/${draft.draft_id}.md`)
    expect(await readFile(join(draftDir, 'versions/v001.md'), 'utf8')).toBe(v1BeforeFreeze)

    const exported = await readFile(join(repo, frozen.exportPath), 'utf8')
    expect(exported.startsWith('> 可直接复制使用的 Prompt\n\n````markdown\n<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toBe(true)
    expect(exported).toContain(`> - \`draft_id\`: \`${draft.draft_id}\``)
    expect(exported).toContain(`> - \`task_slug\`: \`${draft.task_slug}\``)
    expect(exported).toContain(`> - \`final_prompt_path\`: \`${frozen.exportPath}\``)
    expect(exported).toContain(`> - \`final_prompt_sha256\`: \`${frozen.state.final_prompt_sha256}\``)
    expect(exported).toContain(`> - \`frozen_at\`: \`${freezeTime.toISOString()}\``)
    expect(exported).not.toContain(DRAFT_ONLY_HEADER)
    expect(exported).not.toContain('# Draft:')
    // In-body reference to DRAFT_ONLY / NOT_FROZEN and literal <!-- VE_FROZEN_PROOF:END --> preserved
    expect(exported).toContain('`DRAFT_ONLY / NOT_FROZEN`')

    // Non-self-referential 3-way hash verification
    const stripped = stripFrozenProof(exported)
    expect(stripped).toContain('`<!-- VE_FROZEN_PROOF:END -->`')
    expect(sha256Hex(stripped)).toBe(frozen.state.final_prompt_sha256)
    expect(sha256Hex(exported)).toBe(frozen.state.frozen_export_sha256)
    expect(frozen.state.final_prompt_sha256).toBe(sha256Hex(stripDraftHeaderLines(v1BeforeFreeze)))

    // stripFrozenProof is a no-op when no leading proof block exists
    expect(stripFrozenProof('plain body\n')).toBe('plain body\n')

    // formatFrozenProof deterministic formatting check
    const renderedProof = formatFrozenProof({
      draftId: draft.draft_id,
      taskSlug: draft.task_slug,
      finalPromptPath: frozen.exportPath,
      finalPromptSha256: frozen.state.final_prompt_sha256!,
      frozenAt: freezeTime.toISOString(),
    })
    expect(exported.startsWith(`> 可直接复制使用的 Prompt\n\n\`\`\`\`markdown\n${renderedProof}\n\n`)).toBe(true)

    // Schema validation against draft-state.schema.json
    const schema = loadDraftStateSchema()
    const requiredKeys = schema.required as string[]
    const allowedProps = schema.properties as Record<string, { pattern?: string }>
    for (const key of requiredKeys) {
      expect(key in frozen.state).toBe(true)
    }
    for (const key of Object.keys(frozen.state)) {
      expect(key in allowedProps).toBe(true)
    }
    expect(new RegExp(allowedProps.final_prompt_sha256!.pattern!).test(frozen.state.final_prompt_sha256!)).toBe(true)
    expect(new RegExp(allowedProps.frozen_export_sha256!.pattern!).test(frozen.state.frozen_export_sha256!)).toBe(true)

    // Old current_version_sha256 is rejected on new FROZEN draft; frozen_export_sha256 is accepted
    const badOldHashRev = join(draftDir, 'reviews', 'rev-old-v1-hash.json')
    await writeFile(badOldHashRev, JSON.stringify({
      review_id: 'rev-old-v1-hash',
      draft_id: draft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: frozen.state.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))
    expect((await resumeDraft(repo, draft.draft_id, { instruction: badOldHashRev, env })).ok).toBe(false)

    // Supersede with frozen_export_sha256 -> derived child draft has no old FROZEN_PROOF
    const okSupRev = join(draftDir, 'reviews', 'rev-ok-sup.json')
    await writeFile(okSupRev, JSON.stringify({
      review_id: 'rev-ok-sup',
      draft_id: draft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: frozen.state.frozen_export_sha256!,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))
    const supRes = await resumeDraft(repo, draft.draft_id, {
      instruction: okSupRev,
      now: new Date('2026-11-28T15:10:00Z'),
      env,
    })
    expect(supRes.ok).toBe(true)
    if (!supRes.ok) return

    // Archived file keeps full exported content including original FROZEN_PROOF
    const archivedText = await readFile(join(repo, supRes.archivedExportPath!), 'utf8')
    expect(archivedText).toBe(exported)

    // Child draft v001 has DRAFT_ONLY_HEADER and zero leading VE_FROZEN_PROOF:BEGIN
    const childDir = getDraftDir(repo, supRes.state.draft_id)
    const childV1 = await readFile(join(childDir, 'versions/v001.md'), 'utf8')
    expect(childV1.startsWith(`${DRAFT_ONLY_HEADER}\n\n`)).toBe(true)
    expect(childV1).not.toContain('<!-- VE_FROZEN_PROOF:BEGIN -->')

    // Re-freeze derived child draft -> exactly one FROZEN_PROOF block
    const refrozen = await freezeDraft(repo, supRes.state.draft_id, {
      now: new Date('2026-11-28T15:15:00Z'),
      env,
    })
    expect(refrozen.ok).toBe(true)
    if (!refrozen.ok) return
    const refrozenText = await readFile(join(repo, refrozen.exportPath), 'utf8')
    expect(refrozenText.match(/<!-- VE_FROZEN_PROOF:BEGIN -->/gu)).toHaveLength(1)
    expect(refrozenText).toContain(`> - \`draft_id\`: \`${supRes.state.draft_id}\``)
    expect(sha256Hex(stripFrozenProof(refrozenText))).toBe(refrozen.state.final_prompt_sha256)
  })

  it('handles legacy FROZEN fallback when frozen_export_sha256 is missing or frozen export file is deleted from disk', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'legacy fallback', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      now: new Date('2026-11-28T16:00:00Z'),
      env,
    })

    // Mutable draft -> current_version_sha256
    expect(resolveEffectivePromptHash(draft)).toBe(draft.current_version_sha256)

    // Legacy FROZEN draft without frozen_export_sha256 -> falls back to current_version_sha256
    const legacyState: DraftState = {
      ...draft,
      status: 'FROZEN',
      frozen_export_path: `.memory/ve/prompts/${draft.draft_id}.md`,
      frozen_at: '2026-11-28T16:01:00Z',
    }
    delete (legacyState as { frozen_export_sha256?: string | null }).frozen_export_sha256
    expect(resolveEffectivePromptHash(legacyState)).toBe(draft.current_version_sha256)

    // Persist legacy state WITHOUT writing the export file on disk (missing file fallback)
    const draftDir = getDraftDir(repo, draft.draft_id)
    await writeFile(join(draftDir, 'state.json'), `${JSON.stringify(legacyState, null, 2)}\n`, 'utf8')

    const auditLegacy = await generateAuditPrompt(repo, draft.draft_id)
    expect(auditLegacy.ok).toBe(false)
    if (!auditLegacy.ok) {
      expect(auditLegacy.error).toContain('FROZEN')
      expect(auditLegacy.error).toContain(`/ve resume ${draft.draft_id}`)
    }

    const revPath = join(draftDir, 'reviews', 'rev-missing-export.json')
    await writeFile(revPath, JSON.stringify({
      review_id: 'rev-missing-export',
      draft_id: draft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: draft.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))

    const supMissing = await resumeDraft(repo, draft.draft_id, {
      instruction: revPath,
      now: new Date('2026-11-28T16:05:00Z'),
      env,
    })
    expect(supMissing.ok).toBe(true)
    if (supMissing.ok) {
      const expectedArchivePath = `.memory/ve/prompts/archive/${draft.draft_id}_superseded_${draft.current_version_sha256.slice(0, 8)}.md`
      expect(supMissing.archivedExportPath).toBe(expectedArchivePath)
      expect(existsSync(join(repo, supMissing.archivedExportPath!))).toBe(true)
      const v1Content = await readFile(join(draftDir, 'versions/v001.md'), 'utf8')
      expect(await readFile(join(repo, supMissing.archivedExportPath!), 'utf8')).toBe(v1Content)
    }
  })
})

describe('Oracle-4 & Oracle-5: Gate 4 structured Markdown section heading validation', () => {
  function makeValidState(content: string): DraftState {
    return {
      schema_version: 2,
      draft_id: '2026-11-28_1700_gate4',
      task_slug: 'gate4',
      status: 'DRAFTING',
      basis_status: 'FRESH',
      revision: 1,
      current_version_file: 'versions/v001.md',
      current_version_sha256: sha256Hex(content),
      requirement: 'gate4 test',
      requirement_sha256: sha256Hex('gate4 test'),
      attachment_hashes: [],
      frozen_basis_hashes: {},
      basis_override_ack: null,
      effective_lessons_sha256: LESSONS_HASH,
      template_sha256: TEMPLATE_HASH,
      open_blockers: [],
      head_sha: null,
      created_at: '2026-11-28T17:00:00Z',
      updated_at: '2026-11-28T17:00:00Z',
      frozen_export_path: null,
      final_prompt_sha256: null,
      frozen_export_sha256: null,
      frozen_at: null,
      superseded_by: null,
      archived_export_path: null,
      parent_draft_id: null,
    }
  }

  it('Oracle-4 (PRESERVATION): passes Gate 4 for template-style headings inside 3+/4+ backtick markdown/md fences and ignores nested non-markdown blocks', () => {
    const content = [
      '## 一、Team Lead 执行任务契约',
      '',
      '````markdown',
      '### 1. 任务目标与范围',
      '- **非目标**：不触碰全局配置。',
      '1. **写入白名单**：仅 `packages/host/command-ve/`',
      '2. Oracle：全部单测通过。',
      '```ts',
      '## 假标题：不应出现在提取结果中',
      'const ignored = true',
      '```',
      '- **DoD / 验收**：100% 覆盖率。',
      '````',
      '',
      '```md',
      '### 附加说明',
      '```',
      '',
      '内联反引号示例 ```inline``` 不应开启围栏。',
      '',
    ].join('\n')

    const headings = extractStructuredSectionHeadings(content)
    expect(headings).toContain('1. 任务目标与范围')
    expect(headings).toContain('非目标')
    expect(headings).toContain('写入白名单')
    expect(headings).toContain('Oracle')
    expect(headings).toContain('DoD / 验收')
    expect(headings).toContain('附加说明')
    expect(headings).not.toContain('假标题：不应出现在提取结果中')

    const gate = evaluateFreezeGates(makeValidState(content), content, [])
    expect(gate.ok).toBe(true)
    expect(gate.failures).toEqual([])
  })

  it('Oracle-5 (BUG_REPRO): blocks prose words, blockquotes, Non-Goals-only headings, and non-Markdown code fences', () => {
    // 1. Prose scattered words & numbered sentences without colon & blockquotes
    const proseOnly = [
      '本任务的目标仓库位于 packages/host，非目标范围包括外部服务，写入白名单已约定，Oracle 与验收契约见说明。',
      '1. 我们的目标仓库需要重构，但这里没有冒号。',
      '> ## 目标',
      '> - **非目标**：引用块内不算',
      '> ## 写入白名单',
      '> ## Oracle',
      '> ## DoD',
    ].join('\n')
    const proseGate = evaluateFreezeGates(makeValidState(proseOnly), proseOnly, [])
    expect(proseGate.ok).toBe(false)
    expect(proseGate.failures.filter(f => f.startsWith('Gate 4 failed'))).toHaveLength(5)

    // 2. Non-Goals / 非目标 alone must NOT satisfy 目标 / Goals
    const nonGoalsOnly = [
      '## 非目标',
      '- 不做重构。',
      '## Non Goals',
      '- No breaking changes.',
      '## Non-Goal',
      '- None.',
      '## Write Scope',
      '- src/drafts.ts',
      '## Oracle',
      '- Deterministic check.',
      '## Definition of Done',
      '- All tests pass.',
    ].join('\n')
    const nonGoalsGate = evaluateFreezeGates(makeValidState(nonGoalsOnly), nonGoalsOnly, [])
    expect(nonGoalsGate.ok).toBe(false)
    expect(nonGoalsGate.failures).toHaveLength(1)
    expect(nonGoalsGate.failures[0]).toContain('Gate 4 failed: missing required section (目标 / Goals')
    expect(nonGoalsGate.failures[0]).toContain('detected headings:')

    // 3. Non-Markdown fences (ts, json, bash, bare, and 4-backtick with inner 3-backtick) must be ignored
    const codeFencesOnly = [
      '```ts',
      '## 目标',
      '```',
      '```json',
      '## 非目标',
      '```',
      '```bash',
      '## 写入白名单',
      '```',
      '```',
      '## Oracle',
      '```',
      '````ts',
      '```',
      '## DoD',
      '````',
    ].join('\n')
    const codeGate = evaluateFreezeGates(makeValidState(codeFencesOnly), codeFencesOnly, [])
    expect(codeGate.ok).toBe(false)
    expect(codeGate.failures.filter(f => f.startsWith('Gate 4 failed'))).toHaveLength(5)
  })
})

describe('Oracle-2 & Oracle-3: /ve audit hash drift ingestion, version conflict protection & terminal integrity', () => {
  it('Oracle-2 (BUG_REPRO): ingests mutable draft disk hash drift in read-only and revisable audit, and enforces version conflict & missing file guards', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'audit drift repro', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      now: new Date('2026-11-29T01:00:00Z'),
      env,
    })
    const draftDir = getDraftDir(repo, draft.draft_id)

    // 1. Mutate v001.md on disk -> read-only audit captures into immutable v002.md
    const editedV1 = `${CLEAN_PROMPT}\n<!-- manual edit 1 -->\n`
    await writeFile(join(draftDir, 'versions/v001.md'), editedV1, 'utf8')
    const single = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(single.ok).toBe(true)
    if (!single.ok) return
    expect(single.capturedManualEdit).toBe(true)
    expect(single.promptPath).toBe(`.memory/ve/drafts/${draft.draft_id}/reviews/audit_prompt_v002.md`)
    expect(single.promptSha256).toBe(sha256Hex(editedV1))
    const singleText = await readFile(join(repo, single.promptPath), 'utf8')
    expect(singleText).toContain(`target_prompt_path: \`.memory/ve/drafts/${draft.draft_id}/versions/v002.md\``)
    expect(singleText).toContain(`prompt_sha256: \`${sha256Hex(editedV1)}\``)
    const afterSingle = (await readDraftState(repo, draft.draft_id))!
    expect(afterSingle.revision).toBe(2)
    expect(afterSingle.current_version_file).toBe('versions/v002.md')
    expect(afterSingle.current_version_sha256).toBe(sha256Hex(editedV1))

    // 2. Mutate v002.md on disk -> default revisable audit captures into immutable v003.md
    const editedV2 = `${CLEAN_PROMPT}\n<!-- manual edit 2 -->\n`
    await writeFile(join(draftDir, 'versions/v002.md'), editedV2, 'utf8')
    const loop = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 4 })
    expect(loop.ok).toBe(true)
    if (!loop.ok) return
    expect(loop.capturedManualEdit).toBe(true)
    expect(loop.promptPath).toBe(`.memory/ve/drafts/${draft.draft_id}/reviews/audit_prompt_v003.md`)
    expect(loop.promptSha256).toBe(sha256Hex(editedV2))
    const loopText = await readFile(join(repo, loop.promptPath), 'utf8')
    expect(loopText).toContain('target_version: `versions/v003.md`')
    expect(loopText).toContain(`prompt_sha256: \`${sha256Hex(editedV2)}\``)

    // 3. Version conflict: pre-create versions/v004.md on disk -> refuse overwrite or skip across all entry points
    const conflictingV4 = '# Pre-existing v004 must NOT be overwritten\n'
    await writeFile(join(draftDir, 'versions/v004.md'), conflictingV4, 'utf8')
    const editedV3 = `${CLEAN_PROMPT}\n<!-- manual edit 3 -->\n`
    await writeFile(join(draftDir, 'versions/v003.md'), editedV3, 'utf8')

    const conflictSingle = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(conflictSingle.ok).toBe(false)
    if (!conflictSingle.ok) expect(conflictSingle.error).toContain('Version file conflict: versions/v004.md')

    const conflictLoop = await generateAuditPrompt(repo, draft.draft_id)
    expect(conflictLoop.ok).toBe(false)
    if (!conflictLoop.ok) expect(conflictLoop.error).toContain('Version file conflict: versions/v004.md')

    const conflictResume = await resumeDraft(repo, draft.draft_id)
    expect(conflictResume.ok).toBe(false)
    if (!conflictResume.ok) expect(conflictResume.error).toContain('Version file conflict: versions/v004.md')

    expect(await syncManualEdit(repo, draft.draft_id)).toBeNull()

    const conflictTextRevise = await resumeDraft(repo, draft.draft_id, { instruction: 'direct revise hits conflict' })
    expect(conflictTextRevise.ok).toBe(false)
    if (!conflictTextRevise.ok) expect(conflictTextRevise.error).toContain('Version file conflict: versions/v004.md')

    // Restore v003.md so syncManualEdit succeeds, then direct text resume & review+newContent hit v004 conflict
    await writeFile(join(draftDir, 'versions/v003.md'), editedV2, 'utf8')
    const conflictDirectAfterRestore = await resumeDraft(repo, draft.draft_id, { instruction: 'direct revise hits v004' })
    expect(conflictDirectAfterRestore.ok).toBe(false)
    if (!conflictDirectAfterRestore.ok) expect(conflictDirectAfterRestore.error).toContain('Version file conflict: versions/v004.md')

    const validRevPath = join(draftDir, 'reviews', 'rev-conflict-check.json')
    await writeFile(validRevPath, JSON.stringify({
      review_id: 'rev-conflict-check',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: sha256Hex(editedV2),
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))
    const conflictReviewNewContent = await resumeDraft(repo, draft.draft_id, {
      instruction: validRevPath,
      newContent: CLEAN_PROMPT,
    })
    expect(conflictReviewNewContent.ok).toBe(false)
    if (!conflictReviewNewContent.ok) expect(conflictReviewNewContent.error).toContain('Version file conflict: versions/v004.md')

    // Pre-existing v004.md remains completely untouched
    expect(await readFile(join(draftDir, 'versions/v004.md'), 'utf8')).toBe(conflictingV4)

    // 4. Missing current_version_file on disk -> structured errors, never uncaught ENOENT
    await rm(join(draftDir, 'versions/v003.md'))
    const missingSingle = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(missingSingle.ok).toBe(false)
    if (!missingSingle.ok) expect(missingSingle.error).toContain('versions/v003.md')

    const missingLoop = await generateAuditPrompt(repo, draft.draft_id)
    expect(missingLoop.ok).toBe(false)
    if (!missingLoop.ok) expect(missingLoop.error).toContain('versions/v003.md')

    const missingReviewSync = await resumeDraft(repo, draft.draft_id, { instruction: validRevPath })
    expect(missingReviewSync.ok).toBe(false)
    if (!missingReviewSync.ok) expect(missingReviewSync.error).toContain('versions/v003.md')

    const missingFreeze = await freezeDraft(repo, draft.draft_id, { env })
    expect(missingFreeze.ok).toBe(false)
    if (!missingFreeze.ok) expect(missingFreeze.failures[0]).toContain('versions/v003.md')
  })

  it('Oracle-3 (BUG_REPRO & PRESERVATION): enforces terminal audit rejection, FROZEN disk integrity, legacy FROZEN fallback, and resumeDraft terminal guard', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'terminal audit checks', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      now: new Date('2026-11-29T02:00:00Z'),
      env,
    })
    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return
    const draftDir = getDraftDir(repo, draft.draft_id)

    // 1. Direct syncManualEdit on FROZEN returns untouched without writing disk
    const frozenSync = await syncManualEdit(repo, draft.draft_id)
    expect(frozenSync?.capturedManualEdit).toBe(false)

    // 2. Tamper v001.md on terminal CLOSED draft -> resumeDraft rejects BEFORE writing v002.md or updating state.json
    const originalV1 = await readFile(join(draftDir, 'versions/v001.md'), 'utf8')
    const stateBeforeClosed = await readFile(join(draftDir, 'state.json'), 'utf8')
    const closedState: DraftState = { ...frozen.state, status: 'CLOSED' }
    await writeFile(join(draftDir, 'state.json'), `${JSON.stringify(closedState, null, 2)}\n`, 'utf8')
    const closedStateRaw = await readFile(join(draftDir, 'state.json'), 'utf8')
    await writeFile(join(draftDir, 'versions/v001.md'), '# Tampered on CLOSED\n', 'utf8')
    const closedResume = await resumeDraft(repo, draft.draft_id)
    expect(closedResume.ok).toBe(false)
    expect(existsSync(join(draftDir, 'versions/v002.md'))).toBe(false)
    expect(await readFile(join(draftDir, 'state.json'), 'utf8')).toBe(closedStateRaw)
    await writeFile(join(draftDir, 'versions/v001.md'), originalV1, 'utf8')
    await writeFile(join(draftDir, 'state.json'), stateBeforeClosed, 'utf8')

    // 3. FROZEN rejects both revisable and --read-only audit with /ve resume guidance (v2 and legacy)
    const exportAbs = join(repo, frozen.exportPath)
    const frozenSingleReject = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(frozenSingleReject.ok).toBe(false)
    if (!frozenSingleReject.ok) {
      expect(frozenSingleReject.error).toContain('FROZEN')
      expect(frozenSingleReject.error).toContain(`/ve resume ${draft.draft_id}`)
    }
    const frozenLoopReject = await generateAuditPrompt(repo, draft.draft_id)
    expect(frozenLoopReject.ok).toBe(false)
    if (!frozenLoopReject.ok) {
      expect(frozenLoopReject.error).toContain('FROZEN')
      expect(frozenLoopReject.error).toContain(`/ve resume ${draft.draft_id}`)
    }

    // Remove export and v001 to verify resumeDraft FROZEN archive fallback rejects cleanly when both are missing
    await rm(exportAbs)
    const legacyState: DraftState = { ...frozen.state }
    delete (legacyState as { frozen_export_sha256?: string | null }).frozen_export_sha256
    await writeFile(join(draftDir, 'state.json'), `${JSON.stringify(legacyState, null, 2)}\n`, 'utf8')
    await rm(join(draftDir, 'versions/v001.md'))

    // resumeDraft FROZEN archive fallback rejects cleanly when both export and current_version_file are missing
    const supMissingRevPath = join(draftDir, 'reviews', 'rev-sup-missing-v1.json')
    await writeFile(supMissingRevPath, JSON.stringify({
      review_id: 'rev-sup-missing-v1',
      draft_id: draft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: legacyState.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    } satisfies ExternalReviewRecord, null, 2))
    const supMissingRes = await resumeDraft(repo, draft.draft_id, { instruction: supMissingRevPath, env })
    expect(supMissingRes.ok).toBe(false)
    if (!supMissingRes.ok) expect(supMissingRes.error).toContain('Draft version file missing')

    // 7. SUPERSEDED and CLOSED reject both revisable and --read-only audit
    for (const terminalStatus of ['SUPERSEDED', 'CLOSED'] as const) {
      const termState: DraftState = { ...frozen.state, status: terminalStatus }
      await writeFile(join(draftDir, 'state.json'), `${JSON.stringify(termState, null, 2)}\n`, 'utf8')
      const termSingle = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
      expect(termSingle.ok).toBe(false)
      if (!termSingle.ok) expect(termSingle.error).toContain(`terminal status ${terminalStatus}`)
      const termLoop = await generateAuditPrompt(repo, draft.draft_id)
      expect(termLoop.ok).toBe(false)
      if (!termLoop.ok) expect(termLoop.error).toContain(`terminal status ${terminalStatus}`)
    }
  })
})

describe('Oracle-4, Oracle-5 & Oracle-6: revisable audit Schema lock, validateExternalReviewRecord & Gate 3 multi-round closure', () => {
  function makeValidReview(
    overrides: Partial<ExternalReviewRecord> & Pick<ExternalReviewRecord, 'review_id' | 'draft_id' | 'prompt_sha256'>,
  ): ExternalReviewRecord {
    return {
      target_state: 'DRAFT',
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
      ...overrides,
    }
  }

  it('Oracle-4 (BUG_REPRO): default revisable audit prompt locks full ExternalReviewRecord JSON Schema and embeds a schema-valid example', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'loop schema lock', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const loop = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 5 })
    expect(loop.ok).toBe(true)
    if (!loop.ok) return
    const text = await readFile(join(repo, loop.promptPath), 'utf8')

    // All 8 top-level required fields & all 9 finding fields & enums locked
    for (const token of [
      '`review_id`', '`draft_id`', '`target_state`', '`prompt_sha256`',
      '`start_sha256_verified`', '`end_sha256_verified`', '`verdict`', '`findings`',
      '`finding_id`', '`severity`', '`location`', '`summary`', '`evidence`',
      '`suggestion`', '`status`', '`fixed_in_version`', '`rationale`',
      '"P0"', '"P1"', '"P2"',
      '"OPEN"', '"ACCEPTED"', '"REJECTED"', '"DEFERRED"', '"FIXED"', '"NEEDS_RECONFIRM"',
      '"READY"', '"FIX_BEFORE_FREEZE"', '"SUPERSEDE_AND_REVISE"', '"PROMPT_HASH_MISMATCH"',
      '"id"', '"FIXED_IN_V002"', 'status: "FIXED"', 'fixed_in_version: "versions/vNNN.md"',
    ]) {
      expect(text).toContain(token)
    }

    // Embedded JSON example itself passes validateExternalReviewRecord
    const jsonMatch = /```json\n([\s\S]*?)\n```/u.exec(text)
    expect(jsonMatch).not.toBeNull()
    const parsedExample: unknown = JSON.parse(jsonMatch![1]!)
    expect(validateExternalReviewRecord(parsedExample, 'example.json').ok).toBe(true)
  })

  it('Oracle-5 (BUG_REPRO & PRESERVATION): Gate 3 scopes blocking to current version so historical v001 OPEN P0/P1 never blocks revised v002 while current-version OPEN P0/P1 still blocks', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'multi round closure', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const draftDir = getDraftDir(repo, draft.draft_id)
    const v1Hash = draft.current_version_sha256

    // Round 1 review on v001 reports OPEN P0 and ACCEPTED P1
    const r1 = makeValidReview({
      review_id: 'rev-20261129-0100-r1',
      draft_id: draft.draft_id,
      prompt_sha256: v1Hash,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [
        {
          finding_id: 'F-01',
          severity: 'P0',
          location: 'versions/v001.md:10',
          summary: 'Missing edge check',
          evidence: 'src/drafts.ts:1',
          suggestion: 'Add edge check',
          status: 'OPEN',
          fixed_in_version: null,
          rationale: '',
        },
        {
          finding_id: 'F-02',
          severity: 'P1',
          location: 'versions/v001.md:20',
          summary: 'Ambiguous wording',
          evidence: 'src/drafts.ts:2',
          suggestion: 'Clarify',
          status: 'ACCEPTED',
          fixed_in_version: null,
          rationale: '',
        },
      ],
    })
    await writeFile(join(draftDir, 'reviews', `${r1.review_id}.json`), JSON.stringify(r1, null, 2))

    // Direct non-empty readDraftReviews coverage check
    const loadedDirectly = await readDraftReviews(draftDir)
    expect(loadedDirectly).toHaveLength(1)
    expect(loadedDirectly[0]?.review_id).toBe(r1.review_id)

    // While still on v001, current-version OPEN P0 and ACCEPTED P1 MUST block freeze
    const blockedOnV1 = await freezeDraft(repo, draft.draft_id, { env })
    expect(blockedOnV1.ok).toBe(false)
    if (!blockedOnV1.ok) {
      expect(blockedOnV1.failures.some(f => f.includes('blocking P0 finding F-01'))).toBe(true)
      expect(blockedOnV1.failures.some(f => f.includes('blocking P1 finding F-02'))).toBe(true)
    }

    // Revise to v002: historical v001 OPEN P0/P1 MUST NOT block v002 even without a new READY review
    const revised = await resumeDraft(repo, draft.draft_id, {
      instruction: 'fix r1 findings',
      newContent: `${CLEAN_PROMPT}\n<!-- fixed r1 -->\n`,
    })
    expect(revised.ok).toBe(true)
    if (!revised.ok) return
    const v2Hash = revised.state.current_version_sha256

    expect((await checkDraftGates(repo, draft.draft_id, { env })).ok).toBe(true)

    // Current-version review with findings: [] also passes without requiring READY verdict
    const r2FixOnly = makeValidReview({
      review_id: 'rev-20261129-0110-r2',
      draft_id: draft.draft_id,
      prompt_sha256: v2Hash,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [],
    })
    await writeFile(join(draftDir, 'reviews', `${r2FixOnly.review_id}.json`), JSON.stringify(r2FixOnly, null, 2))
    expect((await checkDraftGates(repo, draft.draft_id, { env })).ok).toBe(true)

    // Add valid current-version READY review -> Gate 3 passes and freezes cleanly
    const r3Ready = makeValidReview({
      review_id: 'rev-20261129-0120-r3',
      draft_id: draft.draft_id,
      prompt_sha256: v2Hash,
      verdict: 'READY',
      findings: [
        {
          finding_id: 'F-01',
          severity: 'P0',
          location: 'versions/v001.md:10',
          summary: 'Verified fixed in v002',
          evidence: 'versions/v002.md:10',
          suggestion: 'None',
          status: 'FIXED',
          fixed_in_version: 'versions/v002.md',
          rationale: 'Closed in round 3',
        },
      ],
    })
    await writeFile(join(draftDir, 'reviews', `${r3Ready.review_id}.json`), JSON.stringify(r3Ready, null, 2))
    const frozenOk = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozenOk.ok).toBe(true)

    // Preservation: historical review with FIXED/REJECTED P0/P1 and OPEN P2 does NOT block even without current READY
    const normalizedV2 = await readFile(join(draftDir, revised.state.current_version_file), 'utf8')
    const histClosedOnly = makeValidReview({
      review_id: 'rev-hist-closed',
      draft_id: draft.draft_id,
      prompt_sha256: v1Hash,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [
        {
          finding_id: 'F-10',
          severity: 'P0',
          location: 'versions/v001.md:1',
          summary: 'Fixed P0',
          evidence: 'ev',
          suggestion: 'fix',
          status: 'FIXED',
          fixed_in_version: 'versions/v002.md',
          rationale: 'fixed',
        },
        {
          finding_id: 'F-11',
          severity: 'P1',
          location: 'versions/v001.md:2',
          summary: 'Rejected P1',
          evidence: 'ev',
          suggestion: 'fix',
          status: 'REJECTED',
          fixed_in_version: null,
          rationale: 'not applicable',
        },
        {
          finding_id: 'F-12',
          severity: 'P2',
          location: 'versions/v001.md:3',
          summary: 'Minor P2',
          evidence: 'ev',
          suggestion: 'polish',
          status: 'OPEN',
          fixed_in_version: null,
          rationale: '',
        },
      ],
    })
    expect(evaluateFreezeGates(revised.state, normalizedV2, [histClosedOnly, r2FixOnly]).ok).toBe(true)
  })

  it('Oracle-6 (BUG_REPRO): enforces malformed JSON/Schema fail-fast, NEEDS_RECONFIRM persistence, current-version conservative union, and resumeDraft schema guards', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'gate3 strict priority', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const draftDir = getDraftDir(repo, draft.draft_id)
    const v1Hash = draft.current_version_sha256

    // 1. Table-driven validateExternalReviewRecord coverage across every field and branch
    expect(validateExternalReviewRecord(null, 'null.json').ok).toBe(false)
    expect(validateExternalReviewRecord([], 'arr.json').ok).toBe(false)
    const badAll = validateExternalReviewRecord({
      review_id: '   ',
      draft_id: 123,
      target_state: 'UNKNOWN',
      prompt_sha256: 'not-a-sha',
      start_sha256_verified: 'true',
      end_sha256_verified: 1,
      verdict: 'BOGUS',
      findings: 'not-an-array',
    }, 'bad-top.json')
    expect(badAll.ok).toBe(false)
    if (!badAll.ok) {
      expect(badAll.errors).toHaveLength(8)
    }

    const badFindings = validateExternalReviewRecord({
      review_id: 'rev-bad-findings',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: v1Hash,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [
        null,
        {
          id: 'F-01',
          severity: 'P9',
          location: 1,
          summary: 2,
          evidence: 3,
          suggestion: 4,
          status: 'FIXED_IN_V002',
          fixed_in_version: 99,
          rationale: 5,
        },
      ],
    }, 'bad-findings.json')
    expect(badFindings.ok).toBe(false)
    if (!badFindings.ok) {
      expect(badFindings.errors.some(e => e.includes('findings[0] must be an object'))).toBe(true)
      expect(badFindings.errors.some(e => e.includes('findings[1].finding_id'))).toBe(true)
      expect(badFindings.errors.some(e => e.includes('findings[1].severity'))).toBe(true)
      expect(badFindings.errors.some(e => e.includes('findings[1].status'))).toBe(true)
      expect(badFindings.errors.some(e => e.includes('findings[1].fixed_in_version'))).toBe(true)
      expect(badFindings.errors.some(e => e.includes('findings[1].rationale'))).toBe(true)
    }

    // Direct evaluateFreezeGates with malformed records uses review_id or reviews[i] fallback and NEVER prints "finding undefined"
    const normalizedV1 = await readFile(join(draftDir, 'versions/v001.md'), 'utf8')
    const directMalformed = evaluateFreezeGates(draft, normalizedV1, [
      null as never,
      { review_id: 'rev-custom-key', draft_id: draft.draft_id, findings: [{ id: 'F-01', status: 'FIXED_IN_V002' }] } as never,
    ])
    expect(directMalformed.ok).toBe(false)
    expect(directMalformed.failures.some(f => f.includes('reviews[0]'))).toBe(true)
    expect(directMalformed.failures.some(f => f.includes('rev-custom-key'))).toBe(true)
    expect(directMalformed.failures.join('\n')).not.toContain('finding undefined')

    // 2. Historical NEEDS_RECONFIRM on an older version does NOT block a newer version,
    //    while NEEDS_RECONFIRM on the current version MUST block unconditionally.
    const oldHash = sha256Hex('historical-v0')
    const histNeedsReconfirm = makeValidReview({
      review_id: 'rev-hist-reconfirm',
      draft_id: draft.draft_id,
      prompt_sha256: oldHash,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [{
        finding_id: 'F-RC-HIST',
        severity: 'P2',
        location: 'versions/v000.md:1',
        summary: 'Historical reconfirm on old version',
        evidence: 'docs',
        suggestion: 'confirm',
        status: 'NEEDS_RECONFIRM',
        fixed_in_version: null,
        rationale: '',
      }],
    })
    const currentReady = makeValidReview({
      review_id: 'rev-cur-ready',
      draft_id: draft.draft_id,
      prompt_sha256: v1Hash,
      verdict: 'READY',
      findings: [],
    })
    expect(evaluateFreezeGates(draft, normalizedV1, [histNeedsReconfirm]).ok).toBe(true)
    expect(evaluateFreezeGates(draft, normalizedV1, [histNeedsReconfirm, currentReady]).ok).toBe(true)

    const curNeedsReconfirm = makeValidReview({
      review_id: 'rev-cur-reconfirm',
      draft_id: draft.draft_id,
      prompt_sha256: v1Hash,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [{
        finding_id: 'F-RC',
        severity: 'P2',
        location: 'versions/v001.md:1',
        summary: 'Needs human reconfirm on current version',
        evidence: 'docs',
        suggestion: 'confirm',
        status: 'NEEDS_RECONFIRM',
        fixed_in_version: null,
        rationale: '',
      }],
    })
    const reconfirmGate = evaluateFreezeGates(draft, normalizedV1, [curNeedsReconfirm, currentReady])
    expect(reconfirmGate.ok).toBe(false)
    expect(reconfirmGate.failures.some(f => f.includes('F-RC') && f.includes('NEEDS_RECONFIRM'))).toBe(true)

    // 3. Priority 3: Conservative union on current version (READY + bad review on same current version MUST block)
    const badCurrentVariants: ExternalReviewRecord[] = [
      makeValidReview({ review_id: 'rev-cur-mismatch', draft_id: draft.draft_id, prompt_sha256: v1Hash, verdict: 'PROMPT_HASH_MISMATCH' }),
      makeValidReview({ review_id: 'rev-cur-start-false', draft_id: draft.draft_id, prompt_sha256: v1Hash, start_sha256_verified: false }),
      makeValidReview({ review_id: 'rev-cur-end-false', draft_id: draft.draft_id, prompt_sha256: v1Hash, end_sha256_verified: false }),
      makeValidReview({
        review_id: 'rev-cur-open-p1',
        draft_id: draft.draft_id,
        prompt_sha256: v1Hash,
        verdict: 'FIX_BEFORE_FREEZE',
        findings: [{
          finding_id: 'F-CUR-1',
          severity: 'P1',
          location: 'versions/v001.md:5',
          summary: 'Open P1 on current',
          evidence: 'code',
          suggestion: 'fix',
          status: 'OPEN',
          fixed_in_version: null,
          rationale: '',
        }],
      }),
    ]
    for (const badCur of badCurrentVariants) {
      const unionGate = evaluateFreezeGates(draft, normalizedV1, [currentReady, badCur])
      expect(unionGate.ok).toBe(false)
    }

    // 4. Malformed JSON syntax & custom-key JSON in reviews/ fail freezeDraft even alongside a valid READY review
    await writeFile(join(draftDir, 'reviews', '01-ready.json'), JSON.stringify(currentReady, null, 2))
    await writeFile(join(draftDir, 'reviews', '02-broken.json'), '{not valid json', 'utf8')
    await writeFile(join(draftDir, 'reviews', '03-custom.json'), JSON.stringify({
      review_id: 'rev-custom',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: v1Hash,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [{
        id: 'F-99',
        severity: 'P1',
        location: 'v001.md:1',
        summary: 'custom',
        evidence: 'ev',
        suggestion: 'fix',
        status: 'FIXED_IN_V002',
        fixed_in_version: null,
        rationale: '',
      }],
    }), 'utf8')
    const malformedFreeze = await freezeDraft(repo, draft.draft_id, { env })
    expect(malformedFreeze.ok).toBe(false)
    if (!malformedFreeze.ok) {
      const joined = malformedFreeze.failures.join('\n')
      expect(joined).toContain('reviews/02-broken.json: invalid JSON syntax')
      expect(joined).toContain('reviews/03-custom.json')
      expect(joined).toContain('finding_id')
      expect(joined).not.toContain('finding undefined')
    }

    // 5. resumeDraft rejects malformed JSON, invalid schema, draft_id mismatch, and unsafe review_id
    const revBadJson = await resumeDraft(repo, draft.draft_id, { instruction: 'reviews/02-broken.json' })
    expect(revBadJson.ok).toBe(false)
    if (!revBadJson.ok) expect(revBadJson.error).toContain('Invalid review JSON syntax')

    const revBadSchema = await resumeDraft(repo, draft.draft_id, { instruction: 'reviews/03-custom.json' })
    expect(revBadSchema.ok).toBe(false)
    if (!revBadSchema.ok) expect(revBadSchema.error).toContain('Invalid review schema')

    const wrongDraftPath = join(draftDir, 'reviews', '04-wrong-draft.json')
    await writeFile(wrongDraftPath, JSON.stringify(makeValidReview({
      review_id: 'rev-wrong-draft',
      draft_id: 'other-draft-id',
      prompt_sha256: v1Hash,
    })))
    const revWrongDraft = await resumeDraft(repo, draft.draft_id, { instruction: wrongDraftPath })
    expect(revWrongDraft.ok).toBe(false)
    if (!revWrongDraft.ok) expect(revWrongDraft.error).toContain('draft_id mismatch')

    const unsafeReviewIdPath = join(draftDir, 'reviews', '05-unsafe-id.json')
    await writeFile(unsafeReviewIdPath, JSON.stringify(makeValidReview({
      review_id: '../escape',
      draft_id: draft.draft_id,
      prompt_sha256: v1Hash,
    })))
    const revUnsafeId = await resumeDraft(repo, draft.draft_id, { instruction: unsafeReviewIdPath })
    expect(revUnsafeId.ok).toBe(false)
    if (!revUnsafeId.ok) expect(revUnsafeId.error).toContain('Invalid review_id')

    // 6. freezeDraft succeeds cleanly when reviews/ directory is absent
    await rm(join(draftDir, 'reviews'), { recursive: true, force: true })
    const freezeNoReviewsDir = await freezeDraft(repo, draft.draft_id, { env })
    expect(freezeNoReviewsDir.ok).toBe(true)
  })

  it('BUG_REPRO & PRESERVATION (Oracle-1): Fail-Closes all readDraftStateUnlocked callers and readDraftState/readDraftReviews on corrupted JSON/schema', async () => {
    const repo = await mkdtemp(join(tmpdir(), 've-draft-corrupt-state-'))
    tempDirs.push(repo)
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'corrupt state defense', { env })
    const draftDir = getDraftDir(repo, draft.draft_id)
    const statePath = join(draftDir, 'state.json')

    // Corrupted JSON syntax in state.json
    await writeFile(statePath, '{not-valid-json', 'utf8')
    expect(await readDraftState(repo, draft.draft_id)).toBeNull()
    expect(await syncManualEdit(repo, draft.draft_id)).toBeNull()
    expect((await resumeDraft(repo, draft.draft_id)).ok).toBe(false)
    expect((await generateAuditPrompt(repo, draft.draft_id)).ok).toBe(false)
    expect((await resumeDraft(repo, draft.draft_id, { instruction: 'fix' })).ok).toBe(false)
    expect((await freezeDraft(repo, draft.draft_id, { env })).ok).toBe(false)

    // Schema-invalid state.json (missing/bad fields)
    await writeFile(statePath, JSON.stringify({ schema_version: 2, draft_id: draft.draft_id, status: 'UNKNOWN' }), 'utf8')
    expect(await readDraftState(repo, draft.draft_id)).toBeNull()
    const badResume = await resumeDraft(repo, draft.draft_id)
    expect(badResume.ok).toBe(false)
    if (!badResume.ok) expect(badResume.error).toContain('Invalid draft state')

    // readDraftReviews Fail-Soft skips malformed JSON & schema-invalid reviews while returning valid ones
    await writeFile(join(draftDir, 'reviews', '01-bad-json.json'), '{bad', 'utf8')
    await writeFile(join(draftDir, 'reviews', '02-bad-schema.json'), JSON.stringify({ review_id: '' }), 'utf8')
    await writeFile(join(draftDir, 'reviews', '03-valid.json'), JSON.stringify({
      review_id: 'rev-valid-soft',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: draft.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
    }), 'utf8')
    const reviews = await readDraftReviews(draftDir)
    expect(reviews).toHaveLength(1)
    expect(reviews[0]?.review_id).toBe('rev-valid-soft')

    // Gate 7 rejects basis_override_ack when current_basis_hashes is not a string map
    const cleanBody = normalizeDraftContent([
      '# Clean',
      '## 目标\n- ok',
      '## 非目标\n- none',
      '## 写入白名单\n- src/**',
      '## Oracle\n- pass',
      '## DoD\n- green',
    ].join('\n'))
    const malformedAckState: DraftState = {
      ...draft,
      current_version_sha256: sha256Hex(cleanBody),
      effective_lessons_sha256: sha256Hex('l'),
      template_sha256: sha256Hex('t'),
      basis_status: 'BASIS_STALE',
      basis_override_ack: {
        acknowledged: true,
        acknowledged_by: 'user',
        acknowledged_at: '2026-11-29T00:00:00Z',
        frozen_basis_hashes: {},
        current_basis_hashes: null as never,
      },
    }
    const gateRes = evaluateFreezeGates(malformedAckState, cleanBody, [], { a: '1' })
    expect(gateRes.ok).toBe(false)
    expect(gateRes.failures.some(f => f.includes('Gate 7'))).toBe(true)
  })

  it('BUG_REPRO & PRESERVATION (Oracle-3 & Oracle-4): wraps frozen export in dynamic copyable fence, stays bijective, supports standalone inner copy Preflight, and enforces swapped-focus blind review without zero-defect exemption in revisable audit', async () => {
    const repo = await mkdtemp(join(tmpdir(), 've-oracle34-frozen-'))
    tempDirs.push(repo)
    const bodyWithFourTicks = [
      '# Task Title',
      '## 目标',
      '- Ship feature',
      '## 非目标',
      '- None',
      '## 写入白名单',
      '- src/**',
      '## Oracle',
      '````markdown',
      'nested 4-tick block',
      '````',
      '## DoD',
      '- Green',
    ].join('\n') // intentionally NO trailing newline

    const draft = await createDraft(repo, 'oracle34 test', {
      initialContent: bodyWithFourTicks,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
      basisHashes: {},
    })

    // Oracle 7: default revisable audit enforces cross-examination and swapped-focus blind review
    const loopAudit = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 3 })
    expect(loopAudit.ok).toBe(true)
    if (loopAudit.ok) {
      const loopText = await readFile(join(repo, loopAudit.promptPath), 'utf8')
      expect(loopText).toContain('concurrent cross-examination')
      expect(loopText).toContain('BOTH original-focus and swapped-focus blind reviews finish with zero P0/P1/P2')
      expect(loopText).not.toContain('skip cross-examination and converge immediately')
    }

    // Oracle-4: freezeDraft wraps in 5-backtick dynamic fence because body contains 4-backtick run
    const frozen = await freezeDraft(repo, draft.draft_id, { currentBasisHashes: {} })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return

    const exported = await readFile(join(repo, frozen.exportPath), 'utf8')
    expect(exported.startsWith('> 可直接复制使用的 Prompt\n\n`````markdown\n<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toBe(true)
    expect(exported.endsWith('\n`````\n')).toBe(true)
    expect(sha256Hex(exported)).toBe(frozen.state.frozen_export_sha256)

    // Bijective stripFrozenProof even without trailing newline in canonicalBody
    const canonicalNoTrailingNl = stripDraftHeaderLines(await readFile(join(getDraftDir(repo, draft.draft_id), 'versions/v001.md'), 'utf8'))
    expect(canonicalNoTrailingNl.endsWith('\n')).toBe(false)
    expect(stripFrozenProof(exported)).toBe(canonicalNoTrailingNl)
    expect(sha256Hex(stripFrozenProof(exported))).toBe(frozen.state.final_prompt_sha256)

    // Standalone inner fenced block copied by user natively carries FROZEN_PROOF and passes Stage 0.0 hash check
    const innerCopy = exported
      .replace(/^> 可直接复制使用的 Prompt\n\n`{5}markdown\n/u, '')
      .replace(/\n`{5}\n$/u, '')
    expect(innerCopy.startsWith('<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toBe(true)
    expect(sha256Hex(stripFrozenProof(innerCopy))).toBe(frozen.state.final_prompt_sha256)

    // Bijective stripFrozenProof WITH trailing newline in canonicalBody + default 4-backtick fence
    const proof = formatFrozenProof({
      draftId: 'd-nl',
      taskSlug: 'nl_test',
      finalPromptPath: '.memory/ve/prompts/d-nl.md',
      finalPromptSha256: sha256Hex('# Body\n'),
      frozenAt: '2026-11-29T00:00:00Z',
    })
    const wrappedWithNl = formatFrozenExport(proof, '# Body\n')
    expect(wrappedWithNl.startsWith('> 可直接复制使用的 Prompt\n\n````markdown\n')).toBe(true)
    expect(stripFrozenProof(wrappedWithNl)).toBe('# Body\n')

    // Bijective stripFrozenProof with multiple trailing newlines and CRLF body / CRLF full wrapper
    expect(stripFrozenProof(formatFrozenExport(proof, '# Body\n\n'))).toBe('# Body\n\n')
    const crlfBody = '# Line1\r\nLine2\r\n'
    const wrappedCrlfBody = formatFrozenExport(proof, crlfBody)
    expect(stripFrozenProof(wrappedCrlfBody)).toBe(crlfBody)
    const wrappedAllCrlf = wrappedCrlfBody.replace(/\r?\n/gu, '\r\n')
    expect(stripFrozenProof(wrappedAllCrlf)).toBe(crlfBody)

    // PRESERVATION: legacy unwrapped export still strips cleanly
    const legacyExport = `${proof}\n\n# Legacy Body\n`
    expect(stripFrozenProof(legacyExport)).toBe('# Legacy Body\n')

    // PRESERVATION: plain markdown starting with same heading but WITHOUT VE_FROZEN_PROOF:BEGIN is untouched
    const plainWithSameHeading = '## 可直接复制使用的 Prompt\n\n````markdown\n# Plain User Text\n````\n'
    expect(stripFrozenProof(plainWithSameHeading)).toBe(plainWithSameHeading)
    const plainWithNewHeader = '> 可直接复制使用的 Prompt\n\n````markdown\n# Plain User Text\n````\n'
    expect(stripFrozenProof(plainWithNewHeader)).toBe(plainWithNewHeader)

    // FROZEN -> SUPERSEDED round-trip leaves zero copy-paste heading or frozen wrapper in derived v001.md
    const supReview = join(getDraftDir(repo, draft.draft_id), 'reviews', 'rev-sup-o4.json')
    await writeFile(supReview, JSON.stringify({
      review_id: 'rev-sup-o4',
      draft_id: draft.draft_id,
      target_state: 'FROZEN',
      prompt_sha256: frozen.state.frozen_export_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'SUPERSEDE_AND_REVISE',
      findings: [],
    }), 'utf8')
    const derived = await resumeDraft(repo, draft.draft_id, { instruction: supReview })
    expect(derived.ok).toBe(true)
    if (derived.ok) {
      const derivedV1 = await readFile(join(getDraftDir(repo, derived.state.draft_id), 'versions/v001.md'), 'utf8')
      expect(derivedV1.startsWith(DRAFT_ONLY_HEADER)).toBe(true)
      expect(derivedV1).not.toContain('可直接复制使用的 Prompt')
      expect(derivedV1).not.toContain('VE_FROZEN_PROOF:BEGIN')
    }
  })

  it('BUG_REPRO & PRESERVATION (Oracle-1/2/3): splits trailing design summary outside fence, enforces dual-hash binding, preserves legacy compatibility & Fail-Closed tail/proof guards, and blocks top-level blockquote copy-paste headers', async () => {
    // 1. splitFrozenBodyAndSummary: trailing summary with preceding standalone ---
    const withHrAndSummary = [
      '# Task Title',
      '## 目标',
      '- Ship export format',
      '',
      '---',
      '',
      '## 二、本版 Prompt 设计要点摘要',
      '',
      '1. 要点一：锁定导出格式',
      '2. 要点二：双层哈希一致',
      '   ',
      '',
    ].join('\n')
    const splitWithHr = splitFrozenBodyAndSummary(withHrAndSummary)
    expect(splitWithHr.executableBody).toBe('# Task Title\n## 目标\n- Ship export format\n')
    expect(splitWithHr.executableBody).not.toContain('---')
    expect(splitWithHr.designSummary).toBe('1. 要点一：锁定导出格式\n2. 要点二：双层哈希一致')

    // Optional parenthesized suffix, no preceding ---
    const withParenNoHr = '# Title\n\n## 二、本版 Prompt 设计要点摘要（供快速审阅）\n\n- Alpha\n- Beta'
    const splitParen = splitFrozenBodyAndSummary(withParenNoHr)
    expect(splitParen.executableBody).toBe('# Title\n')
    expect(splitParen.designSummary).toBe('- Alpha\n- Beta')

    // Empty summary body -> strips heading + preceding ---, designSummary is null
    const emptySummary = '# Title\n\n---\n\n## 二、本版 Prompt 设计要点摘要\n   \n'
    const splitEmpty = splitFrozenBodyAndSummary(emptySummary)
    expect(splitEmpty.executableBody).toBe('# Title\n')
    expect(splitEmpty.designSummary).toBeNull()

    // Summary-only body (nothing before --- and summary) -> executableBody is ''
    const summaryOnly = '---\n\n## 二、本版 Prompt 设计要点摘要\n\n1. Only item\n'
    expect(splitFrozenBodyAndSummary(summaryOnly)).toEqual({
      executableBody: '',
      designSummary: '1. Only item',
    })

    // Inside code fence -> NOT split (byte-for-byte lossless)
    const fencedSummary = '# Title\n\n```markdown\n---\n\n## 二、本版 Prompt 设计要点摘要\n\n1. Example\n```\n'
    expect(splitFrozenBodyAndSummary(fencedSummary)).toEqual({
      executableBody: fencedSummary,
      designSummary: null,
    })

    // Followed by another top-level ATX heading -> NOT split (byte-for-byte lossless)
    const midSummary = '# Title\n\n## 二、本版 Prompt 设计要点摘要\n\n1. Mid\n\n## 三、后续章节\n- Keep\n'
    expect(splitFrozenBodyAndSummary(midSummary)).toEqual({
      executableBody: midSummary,
      designSummary: null,
    })

    // Absent -> byte-for-byte lossless including CRLF & no trailing newline
    const noSummaryCrlf = '# Title\r\nBody line'
    expect(splitFrozenBodyAndSummary(noSummaryCrlf)).toEqual({
      executableBody: noSummaryCrlf,
      designSummary: null,
    })

    // 2. formatFrozenExport is pure (2-arg call does NOT implicitly split canonicalBody)
    const proof = formatFrozenProof({
      draftId: 'd-sum',
      taskSlug: 'sum_test',
      finalPromptPath: '.memory/ve/prompts/d-sum.md',
      finalPromptSha256: sha256Hex('# Body\n'),
      frozenAt: '2026-11-29T12:00:00Z',
    })
    const twoArgExport = formatFrozenExport(proof, withHrAndSummary)
    expect(twoArgExport).toContain('## 二、本版 Prompt 设计要点摘要')
    expect(twoArgExport).not.toContain('> 本版 Prompt 设计要点摘要')
    expect(stripFrozenProof(twoArgExport)).toBe(withHrAndSummary)

    // 3-arg call renders summary outside closing fence without adding > prefix to items
    const threeArgExport = formatFrozenExport(proof, '# Body\n', '\n  1. Indented item\n2. Plain item\n\n')
    expect(threeArgExport).toBe(
      `> 可直接复制使用的 Prompt\n\n\`\`\`\`markdown\n${proof}\n\n# Body\n\n\`\`\`\`\n\n> 本版 Prompt 设计要点摘要\n\n  1. Indented item\n2. Plain item\n`,
    )
    expect(stripFrozenProof(threeArgExport)).toBe('# Body\n')

    // 3-arg call with whitespace-only / null summary adds no extra blank lines
    expect(formatFrozenExport(proof, '# Body\n', '   \n  ')).toBe(formatFrozenExport(proof, '# Body\n', null))

    // 3. End-to-end freezeDraft with trailing summary & preceding ---
    const repo = await makeRepo()
    const draftWithSummary = [
      '# Task Prompt',
      '',
      '## 目标',
      '- Update frozen export format.',
      '',
      '## 非目标',
      '- Do not touch CONSTITUTION.md.',
      '',
      '## 写入白名单',
      '- packages/host/command-ve/**',
      '',
      '## Oracle',
      '- Summary sits outside closing fence.',
      '',
      '## DoD',
      '- 100% coverage.',
      '',
      '---',
      '',
      '## 二、本版 Prompt 设计要点摘要',
      '',
      '1. 顶部改为引用块',
      '2. 尾部摘要拆至围栏外',
      '',
    ].join('\n')

    const created = await createDraft(repo, 'summary freeze test', {
      initialContent: draftWithSummary,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      basisHashes: {},
    })
    const frozen = await freezeDraft(repo, created.draft_id, { currentBasisHashes: {} })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return

    const exported = await readFile(join(repo, frozen.exportPath), 'utf8')
    expect(exported.startsWith('> 可直接复制使用的 Prompt\n\n````markdown\n<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toBe(true)
    expect(exported.endsWith('\n````\n\n> 本版 Prompt 设计要点摘要\n\n1. 顶部改为引用块\n2. 尾部摘要拆至围栏外\n')).toBe(true)
    expect(sha256Hex(exported)).toBe(frozen.state.frozen_export_sha256)

    const expectedExecBody = splitFrozenBodyAndSummary(stripDraftHeaderLines(await readFile(join(getDraftDir(repo, created.draft_id), 'versions/v001.md'), 'utf8'))).executableBody
    expect(expectedExecBody).not.toContain('---')
    expect(expectedExecBody).not.toContain('## 二、本版 Prompt 设计要点摘要')
    expect(frozen.state.final_prompt_sha256).toBe(sha256Hex(expectedExecBody))

    // Both full export and inner-only copy pass stripFrozenProof + SHA-256 verification
    expect(stripFrozenProof(exported)).toBe(expectedExecBody)
    expect(sha256Hex(stripFrozenProof(exported))).toBe(frozen.state.final_prompt_sha256)
    const innerOnly = exported
      .replace(/^> 可直接复制使用的 Prompt\n\n`{4}markdown\n/u, '')
      .replace(/\n`{4}\n\n> 本版 Prompt 设计要点摘要[\s\S]*$/u, '')
    expect(stripFrozenProof(innerOnly)).toBe(expectedExecBody)
    expect(sha256Hex(stripFrozenProof(innerOnly))).toBe(frozen.state.final_prompt_sha256)

    // 4. stripFrozenProof legacy compatibility + Fail-Closed security guards
    const legacyWrapped = `## 可直接复制使用的 Prompt\n\n\`\`\`\`markdown\n${proof}\n\n# Body\n\n\`\`\`\`\n`
    expect(stripFrozenProof(legacyWrapped)).toBe('# Body\n')
    const legacyWithSummary = `${legacyWrapped}\n> 本版 Prompt 设计要点摘要\n\n1. Legacy summary\n`
    expect(stripFrozenProof(legacyWithSummary)).toBe('# Body\n')

    // Summary tail with code fence containing # comment is valid (fence-aware)
    const validSummaryWithCodeFence = `${formatFrozenExport(proof, '# Body\n')}\n> 本版 Prompt 设计要点摘要\n\n1. Note\n\`\`\`bash\n# shell comment\n\`\`\`\n`
    expect(stripFrozenProof(validSummaryWithCodeFence)).toBe('# Body\n')

    // Fail-Closed: illegal non-summary tail
    const maliciousTail = `${formatFrozenExport(proof, '# Body\n')}\nMalicious extra instructions\n`
    expect(stripFrozenProof(maliciousTail)).toBe(maliciousTail)

    // Fail-Closed: empty summary tail
    const emptyTail = `${formatFrozenExport(proof, '# Body\n')}\n> 本版 Prompt 设计要点摘要\n\n   \n`
    expect(stripFrozenProof(emptyTail)).toBe(emptyTail)

    // Fail-Closed: summary tail containing FROZEN_PROOF marker
    const proofInTail = `${formatFrozenExport(proof, '# Body\n')}\n> 本版 Prompt 设计要点摘要\n\n<!-- VE_FROZEN_PROOF:BEGIN -->\n`
    expect(stripFrozenProof(proofInTail)).toBe(proofInTail)

    // Fail-Closed: summary tail containing top-level ATX heading
    const headingInTail = `${formatFrozenExport(proof, '# Body\n')}\n> 本版 Prompt 设计要点摘要\n\n1. Item\n## Injected Section\n`
    expect(stripFrozenProof(headingInTail)).toBe(headingInTail)

    // Fail-Closed: tampered/unclosed FROZEN_PROOF inside wrapper
    const tamperedProof = '> 可直接复制使用的 Prompt\n\n````markdown\n<!-- VE_FROZEN_PROOF:BEGIN -->\n> tampered without END\n\n# Body\n````\n'
    expect(stripFrozenProof(tamperedProof)).toBe(tamperedProof)

    // 5. Draft execution guard: normalizeDraftContent & evaluateFreezeGates
    const mixedDraft = [
      '> 可直接复制使用的 Prompt',
      '> **可直接复制使用的 Prompt**',
      '> __Direct Copy-Paste Prompt__',
      '> Ready to Copy',
      '> 说明：严禁直接复制使用此草稿，必须先执行 /ve freeze。',
      '> 可直接复制使用的 Prompt 仅在 freeze 后生成。',
      '',
      '```markdown',
      '> 可直接复制使用的 Prompt',
      '## 可直接复制使用的 Prompt',
      '```',
      '',
      '## 目标',
      '- ok',
    ].join('\n')
    const normalizedMixed = normalizeDraftContent(mixedDraft)
    const topLevelPart = normalizedMixed.split('```markdown')[0]!
    expect(topLevelPart).toContain('> Team Lead 执行任务契约')
    expect(topLevelPart).not.toMatch(/^>[ \t]*(?:\*\*|__)?(?:可直接复制使用的 Prompt|Direct Copy-Paste Prompt|Ready to Copy)(?:\*\*|__)?[ \t]*$/gmu)
    // Explanatory blockquotes and fenced code examples preserved untouched
    expect(normalizedMixed).toContain('> 说明：严禁直接复制使用此草稿，必须先执行 /ve freeze。')
    expect(normalizedMixed).toContain('> 可直接复制使用的 Prompt 仅在 freeze 后生成。')
    expect(normalizedMixed).toContain('```markdown\n> 可直接复制使用的 Prompt\n## 可直接复制使用的 Prompt\n```')
    expect(normalizeDraftContent(normalizedMixed)).toBe(normalizedMixed)

    // evaluateFreezeGates rejects top-level > and ## copy-paste headers, allows explanatory > and fenced examples
    const baseCleanState = (body: string): DraftState => ({
      ...created,
      current_version_sha256: sha256Hex(body),
    })

    const badQuoteDraft = `> 可直接复制使用的 Prompt\n\n${CLEAN_PROMPT}`
    const badQuoteGate = evaluateFreezeGates(baseCleanState(badQuoteDraft), badQuoteDraft, [], {})
    expect(badQuoteGate.ok).toBe(false)
    expect(badQuoteGate.failures.some(f => f.includes('copy-paste header'))).toBe(true)

    const badAtxDraft = `## 可直接复制使用的 Prompt\n\n${CLEAN_PROMPT}`
    const badAtxGate = evaluateFreezeGates(baseCleanState(badAtxDraft), badAtxDraft, [], {})
    expect(badAtxGate.ok).toBe(false)
    expect(badAtxGate.failures.some(f => f.includes('copy-paste header'))).toBe(true)

    const safeExplanatoryDraft = `> 说明：严禁直接复制使用此草稿。\n\n\`\`\`markdown\n> 可直接复制使用的 Prompt\n\`\`\`\n\n${CLEAN_PROMPT}`
    const safeGate = evaluateFreezeGates(baseCleanState(safeExplanatoryDraft), safeExplanatoryDraft, [], {})
    expect(safeGate.ok).toBe(true)
  })
})

describe('unwrapDraftContractFence & single-layer frozen export (BUG_REPRO, PRESERVATION, FORMAT_ROUNDTRIP_SENTINEL)', () => {
  it('BUG_REPRO: unwraps legacy template markdown shell in freezeDraft with single outer fence, immutable vNNN.md, split summary, and dual-hash closure', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const legacyTemplateDraft = [
      '# voiceedge-harness 测试环境隔离修复 Prompt（同构模板草稿）',
      '',
      '> **核心原则**：安全底线受宪法硬守门。',
      '> **写入边界**：仅允许修改白名单路径。',
      '> **规范基准**：`~/.veh/ve/CONSTITUTION.md`。',
      '',
      '---',
      '',
      '## 一、Team Lead 执行任务契约',
      '',
      '```markdown',
      '你现在担任本次任务的 **Team Lead**。',
      '',
      '### 1.1 目标（Goals）',
      '- 查明根因并完成修复。',
      '',
      '### 1.2 非目标（Non-Goals）',
      '- 不触碰全局 `~/.veh/ve/`。',
      '',
      '### 1.3 写入白名单（Write Whitelist）',
      '- `packages/host/command-ve/src/drafts.ts`',
      '',
      '### 1.4 Oracle',
      '- 冻结导出仅保留单层外层围栏。',
      '',
      '### 1.5 DoD',
      '- per-file 100% 覆盖率且 typecheck 全绿。',
      '```',
      '',
      '---',
      '',
      '## 二、本版 Prompt 设计要点摘要',
      '',
      '1. 移除导出中冗余的内层 `markdown` 壳。',
      '2. 保持 `versions/vNNN.md` 不可变与双向哈希闭环。',
      '',
    ].join('\n')

    const created = await createDraft(repo, 'single fence freeze repro', {
      initialContent: legacyTemplateDraft,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      now: new Date('2026-11-30T06:00:00Z'),
      env,
    })
    const draftDir = getDraftDir(repo, created.draft_id)
    const v1BeforeFreeze = await readFile(join(draftDir, 'versions/v001.md'), 'utf8')
    expect(v1BeforeFreeze).toContain('## 一、Team Lead 执行任务契约\n\n```markdown\n')

    const frozen = await freezeDraft(repo, created.draft_id, {
      now: new Date('2026-11-30T06:05:00Z'),
      env,
    })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return

    // versions/v001.md remains byte-for-byte immutable on disk
    expect(await readFile(join(draftDir, 'versions/v001.md'), 'utf8')).toBe(v1BeforeFreeze)

    const exported = await readFile(join(repo, frozen.exportPath), 'utf8')
    // Single outer 4-backtick markdown fence and zero redundant inner markdown shell
    expect(exported.startsWith('> 可直接复制使用的 Prompt\n\n````markdown\n<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toBe(true)
    expect(exported).toContain('## 一、Team Lead 执行任务契约\n\n你现在担任本次任务的 **Team Lead**。')
    expect(exported).not.toContain('## 一、Team Lead 执行任务契约\n\n```markdown')
    expect(exported.match(/^`{3,}markdown$/gmu)).toEqual(['````markdown'])
    // Bottom summary split cleanly outside closing fence
    expect(exported.endsWith('\n````\n\n> 本版 Prompt 设计要点摘要\n\n1. 移除导出中冗余的内层 `markdown` 壳。\n2. 保持 `versions/vNNN.md` 不可变与双向哈希闭环。\n')).toBe(true)

    // Full export and standalone inner-fenced copy both satisfy stripFrozenProof SHA-256 === FROZEN_PROOF & state.json
    const proofHashMatch = /^> - `final_prompt_sha256`: `([a-f0-9]{64})`$/mu.exec(exported)
    expect(proofHashMatch).not.toBeNull()
    const proofSha = proofHashMatch![1]!
    expect(proofSha).toBe(frozen.state.final_prompt_sha256)
    expect(sha256Hex(exported)).toBe(frozen.state.frozen_export_sha256)

    const strippedFull = stripFrozenProof(exported)
    expect(strippedFull).not.toContain('```markdown')
    expect(strippedFull).toContain('# voiceedge-harness 测试环境隔离修复 Prompt（同构模板草稿）')
    expect(strippedFull).toContain('## 一、Team Lead 执行任务契约')
    expect(sha256Hex(strippedFull)).toBe(proofSha)

    const innerCopy = exported
      .replace(/^> 可直接复制使用的 Prompt\n\n`{4}markdown\n/u, '')
      .replace(/\n`{4}\n\n> 本版 Prompt 设计要点摘要[\s\S]*$/u, '')
    expect(innerCopy.startsWith('<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toBe(true)
    expect(stripFrozenProof(innerCopy)).toBe(strippedFull)
    expect(sha256Hex(stripFrozenProof(innerCopy))).toBe(proofSha)
  })

  it('PRESERVATION & FORMAT_ROUNDTRIP_SENTINEL: covers every branch of unwrapDraftContractFence, idempotency, nested code fences, CRLF/LF, and historical double-fenced export compatibility', () => {
    // 1. 0 anchor headings -> unchanged
    const noAnchor = '# Title\n\n## 目标\n- Keep\n'
    expect(unwrapDraftContractFence(noAnchor)).toBe(noAnchor)

    // 2. Fake anchor heading inside a code fence -> unchanged
    const fencedAnchor = [
      '# Title',
      '```markdown',
      '## 一、Team Lead 执行任务契约',
      '',
      '```markdown',
      'inner',
      '```',
      '```',
      '',
    ].join('\n')
    expect(unwrapDraftContractFence(fencedAnchor)).toBe(fencedAnchor)

    // 3. >= 2 top-level anchor headings -> unchanged
    const duplicateAnchors = [
      '## 一、Team Lead 执行任务契约',
      '',
      '```markdown',
      'first',
      '```',
      '',
      '## 一、Team Lead 执行任务契约',
      '',
      '```markdown',
      'second',
      '```',
      '',
    ].join('\n')
    expect(unwrapDraftContractFence(duplicateAnchors)).toBe(duplicateAnchors)

    // 4. Anchor followed only by blank lines to EOF / anchor at EOF -> unchanged
    const anchorOnlyEof = '## 一、Team Lead 执行任务契约'
    expect(unwrapDraftContractFence(anchorOnlyEof)).toBe(anchorOnlyEof)
    const anchorBlanksEof = '## 一、Team Lead 执行任务契约\n   \n\t\n'
    expect(unwrapDraftContractFence(anchorBlanksEof)).toBe(anchorBlanksEof)

    // 5. Anchor followed by plain prose / heading -> unchanged
    const anchorPlainBody = '## 一、Team Lead 执行任务契约\n\n你现在担任 Team Lead。\n'
    expect(unwrapDraftContractFence(anchorPlainBody)).toBe(anchorPlainBody)

    // 6. Anchor followed by non-markdown/md fence (json, bash, bare) -> unchanged
    for (const lang of ['json', 'bash', '']) {
      const nonMd = `## 一、Team Lead 执行任务契约\n\n\`\`\`${lang}\ncontent\n\`\`\`\n`
      expect(unwrapDraftContractFence(nonMd)).toBe(nonMd)
    }

    // 7. `md` and mixed-case `Markdown` -> unwrapped cleanly + idempotent
    const mdTag = '# Header\n\n## 一、Team Lead 执行任务契约\n\n```md\nBody A\n```\n'
    const mdUnwrapped = unwrapDraftContractFence(mdTag)
    expect(mdUnwrapped).toBe('# Header\n\n## 一、Team Lead 执行任务契约\n\nBody A\n')
    expect(unwrapDraftContractFence(mdUnwrapped)).toBe(mdUnwrapped)

    const mixedCaseTag = '## 一、Team Lead 执行任务契约\n\n```Markdown\nBody B\n```\n'
    expect(unwrapDraftContractFence(mixedCaseTag)).toBe('## 一、Team Lead 执行任务契约\n\nBody B\n')

    // 8. 4-backtick shell containing nested 3-backtick bash/ts blocks -> nested blocks preserved 100%
    const nestedFourTick = [
      '# Top',
      '---',
      '## 一、Team Lead 执行任务契约',
      '',
      '````markdown',
      '执行命令：',
      '```bash',
      'pnpm test',
      '```',
      '示例类型：',
      '```ts',
      'export const ok = true',
      '```',
      '````',
      '',
    ].join('\n')
    const nestedExpected = [
      '# Top',
      '---',
      '## 一、Team Lead 执行任务契约',
      '',
      '执行命令：',
      '```bash',
      'pnpm test',
      '```',
      '示例类型：',
      '```ts',
      'export const ok = true',
      '```',
      '',
    ].join('\n')
    expect(unwrapDraftContractFence(nestedFourTick)).toBe(nestedExpected)
    expect(unwrapDraftContractFence(nestedExpected)).toBe(nestedExpected)

    // 9. Unclosed fence -> unchanged
    const unclosed = '## 一、Team Lead 执行任务契约\n\n```markdown\nBody without close\n'
    expect(unwrapDraftContractFence(unclosed)).toBe(unclosed)

    // 10. Non-blank trailing content after closing fence (subsequent section or second code block) -> unchanged
    const trailingSection = '## 一、Team Lead 执行任务契约\n\n```markdown\nBody\n```\n\n## 补充说明\nKeep\n'
    expect(unwrapDraftContractFence(trailingSection)).toBe(trailingSection)
    const secondBlock = '## 一、Team Lead 执行任务契约\n\n```markdown\nFirst\n```\n\n```markdown\nSecond\n```\n'
    expect(unwrapDraftContractFence(secondBlock)).toBe(secondBlock)

    // 11. Only trailing blank lines after closing fence -> unwrapped cleanly, trailing blanks preserved
    const trailingBlanks = '## 一、Team Lead 执行任务契约\n\n```markdown\nBody\n```\n  \n\t\n'
    expect(unwrapDraftContractFence(trailingBlanks)).toBe('## 一、Team Lead 执行任务契约\n\nBody\n  \n\t\n')

    // 12. Pure CRLF preservation
    const crlfShell = [
      '# Title',
      '## 一、Team Lead 执行任务契约',
      '',
      '```markdown',
      'Line 1',
      'Line 2',
      '```',
      '',
    ].join('\r\n')
    expect(unwrapDraftContractFence(crlfShell)).toBe([
      '# Title',
      '## 一、Team Lead 执行任务契约',
      '',
      'Line 1',
      'Line 2',
      '',
    ].join('\r\n'))

    // 13. Closing fence without trailing newline
    const noTrailingNl = '## 一、Team Lead 执行任务契约\n\n```markdown\nLine 1\n```'
    expect(unwrapDraftContractFence(noTrailingNl)).toBe('## 一、Team Lead 执行任务契约\n\nLine 1\n')

    // 14. Empty shell fence
    const emptyShell = '## 一、Team Lead 执行任务契约\n\n```markdown\n```\n'
    expect(unwrapDraftContractFence(emptyShell)).toBe('## 一、Team Lead 执行任务契约\n\n')

    // 15. Legitimate inline example markdown block in contract body is NEVER stripped
    const bodyWithExampleMd = [
      '## 一、Team Lead 执行任务契约',
      '',
      '请参考以下示例：',
      '```markdown',
      '# Example',
      '```',
      '',
    ].join('\n')
    expect(unwrapDraftContractFence(bodyWithExampleMd)).toBe(bodyWithExampleMd)

    // 16. Historical double-fenced export compatibility (stripFrozenProof does NOT unwrap inner shell)
    const legacyDoubleInnerBody = [
      '# Legacy Historical Prompt',
      '',
      '## 一、Team Lead 执行任务契约',
      '',
      '```markdown',
      'Historical contract body',
      '```',
      '',
    ].join('\n')
    const legacyProof = formatFrozenProof({
      draftId: '2026-11-29_2300_historical_double_fence',
      taskSlug: 'historical_double_fence',
      finalPromptPath: '.memory/ve/prompts/2026-11-29_2300_historical_double_fence.md',
      finalPromptSha256: sha256Hex(legacyDoubleInnerBody),
      frozenAt: '2026-11-29T23:18:35.387Z',
    })
    const historicalDoubleExport = formatFrozenExport(legacyProof, legacyDoubleInnerBody, '1. Historical summary')
    expect(historicalDoubleExport).toContain('````markdown\n<!-- VE_FROZEN_PROOF:BEGIN -->')
    expect(historicalDoubleExport).toContain('## 一、Team Lead 执行任务契约\n\n```markdown\nHistorical contract body\n```')
    expect(stripFrozenProof(historicalDoubleExport)).toBe(legacyDoubleInnerBody)
    expect(sha256Hex(stripFrozenProof(historicalDoubleExport))).toBe(sha256Hex(legacyDoubleInnerBody))

    // Historical export with legacy `## 可直接复制使用的 Prompt` header also stays 100% compatible
    const legacyHeadingDoubleExport = historicalDoubleExport.replace(
      '> 可直接复制使用的 Prompt',
      '## 可直接复制使用的 Prompt',
    )
    expect(stripFrozenProof(legacyHeadingDoubleExport)).toBe(legacyDoubleInnerBody)
    expect(sha256Hex(stripFrozenProof(legacyHeadingDoubleExport))).toBe(sha256Hex(legacyDoubleInnerBody))
  })
})

describe('Gate 1 precision placeholder detection, diagnostic details & read-only checkDraftGates', () => {
  it('BUG_REPRO: allows VE protocol variables, TS generics, HTML tags, autolinks, CLI examples, and fenced code blocks while reporting exact 1-based line numbers on hits', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const richTechnicalDraft = [
      '# Task Prompt: Technical Protocol & Generics',
      '',
      '## 目标',
      '- Write report to `.memory/ve/runs/<run_id>/00_workflow_patch.md` and `.memory/ve/lessons/history/YYYYMMDD_HHMMSS_<rand4>_<file>`.',
      '- Dispatch `worker-<scope>` and `reviewer-arch-r<k>` bound to <a_attempt_id> / <b_attempt_id> and <run_id>.',
      '- Keep Promise<DraftState> and Record<string, unknown> signatures unchanged.',
      '- Support <br> line breaks, <details open><summary>Notes</summary></details>, and <https://example.com/docs> or <mailto:ve@example.com>.',
      '- Run `/ve freeze <draft_id>` after `/ve check <draft_id>`.',
      '- Verify comparison operators `a < b` 与 `c > d` across separate inline code spans are not misread as a placeholder.',
      '',
      '```ts',
      'const raw = "<placeholder>"',
      'const zh = "<待替换代码块示例>"',
      'type MapResult = Promise<DraftState>',
      '```',
      '',
      '~~~bash',
      'echo "<TODO: inside tilde fence>"',
      '~~~',
      '',
      '## 非目标',
      '- No changes outside whitelist.',
      '',
      '## 写入白名单',
      '- packages/host/command-ve/src/drafts.ts',
      '',
      '## Oracle',
      '- Deterministic check for <scope>, <k>, <rand4>, <file>, <YYYY-MM-DD>, <YYYYMMDD_HHMMSS>.',
      '',
      '## DoD',
      '- All tests pass.',
      '',
    ].join('\n')

    expect(findUnresolvedPlaceholders(richTechnicalDraft)).toEqual([])

    const created = await createDraft(repo, 'technical protocol', {
      initialContent: richTechnicalDraft,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const check = await checkDraftGates(repo, created.draft_id, { env })
    expect(check.ok).toBe(true)
    expect(check.failures).toEqual([])

    // Verify Gate 1 reports exact 1-based line numbers and truncates past 5 hits with (+N more)
    const manyPlaceholders = [
      '# Title',
      'Line 2 <p1>',
      'Line 3 <p2>',
      'Line 4 <p3>',
      'Line 5 <p4>',
      'Line 6 <p5>',
      'Line 7 <p6>',
      'Line 8 <p7>',
      '## 目标',
      '- ok',
      '## 非目标',
      '- ok',
      '## 写入白名单',
      '- ok',
      '## Oracle',
      '- ok',
      '## DoD',
      '- ok',
    ].join('\n')
    const hits = findUnresolvedPlaceholders(manyPlaceholders)
    expect(hits.map(h => `${h.line}:${h.token}`)).toEqual([
      '2:<p1>',
      '3:<p2>',
      '4:<p3>',
      '5:<p4>',
      '6:<p5>',
      '7:<p6>',
      '8:<p7>',
    ])
    const gate = evaluateFreezeGates(
      { ...created, current_version_sha256: sha256Hex(manyPlaceholders) },
      manyPlaceholders,
      [],
      created.frozen_basis_hashes,
    )
    expect(gate.ok).toBe(false)
    expect(gate.failures).toEqual([
      'Gate 1 failed: unresolved <...> placeholder remains in draft (L2: <p1>; L3: <p2>; L4: <p3>; L5: <p4>; L6: <p5> (+2 more)).',
    ])

    // Verify enhanced diagnostic feedback for Draft Execution Guard, Gate 2, Gate 4, Gate 6, Gate 7
    const diagBody = '> 可直接复制使用的 Prompt\n\n## 目标\n- only goals\n'
    const diagState: DraftState = {
      ...created,
      current_version_sha256: HASH_A,
      open_blockers: ['Need API sign-off', 'Clarify migration window'],
      basis_status: 'FRESH',
      frozen_basis_hashes: { '$VEH_HOME/ve/01-prompt-spec.md': HASH_A },
      basis_override_ack: null,
    }
    const diagGate = evaluateFreezeGates(
      diagState,
      diagBody,
      [],
      { '$VEH_HOME/ve/01-prompt-spec.md': HASH_B },
    )
    expect(diagGate.ok).toBe(false)
    expect(diagGate.failures.some(f => f.startsWith('Draft execution guard failed:') && f.includes('L1:'))).toBe(true)
    expect(diagGate.failures.some(f => f.startsWith('Gate 2 failed: 2 open blocker(s) remain') && f.includes('Need API sign-off'))).toBe(true)
    expect(diagGate.failures.some(f => f.startsWith('Gate 4 failed: missing required section') && f.includes('detected headings: 目标'))).toBe(true)
    expect(diagGate.failures.some(f => f.startsWith('Gate 6 failed:') && f.includes(`expected ${HASH_A.slice(0, 12)}`))).toBe(true)
    expect(diagGate.failures.some(f => f.startsWith('Gate 7 failed:') && f.includes('$VEH_HOME/ve/01-prompt-spec.md'))).toBe(true)
  })

  it('PRESERVATION: blocks prose placeholders, inline-code wrapped template slots, and legacy contract shell + summary placeholders with exact 1-based lines', () => {
    const proseAndInlineCases = [
      '# Draft',
      'Line 2: <placeholder>',
      'Line 3: <待与用户确认非目标>',
      'Line 4: ID<待补充> and v1<待确认>',
      'Line 5: Task<placeholder> and Array<TODO>',
      'Line 6: <summary_todo>',
      'Line 7: `<允许修改的文件/目录白名单>`',
      'Line 8: `<global:L-xxx / repo:L-xxx / NONE>`',
      'Line 9: `<00..04 / templates>` and `<sha256>`',
      'Line 10: `<输入/场景 1>` -> `<精确期望输出/行为 1>`',
      'Line 11: `<TODO: fix>` and `<TBD - confirm>`',
    ].join('\n')

    const hits = findUnresolvedPlaceholders(proseAndInlineCases)
    expect(hits.map(h => `L${h.line}:${h.token}`)).toEqual([
      'L2:<placeholder>',
      'L3:<待与用户确认非目标>',
      'L4:<待补充>',
      'L4:<待确认>',
      'L5:<placeholder>',
      'L5:<TODO>',
      'L6:<summary_todo>',
      'L7:<允许修改的文件/目录白名单>',
      'L8:<global:L-xxx / repo:L-xxx / NONE>',
      'L9:<00..04 / templates>',
      'L9:<sha256>',
      'L10:<输入/场景 1>',
      'L10:<精确期望输出/行为 1>',
      'L11:<TODO: fix>',
      'L11:<TBD - confirm>',
    ])

    // Legacy template with outer markdown shell AND trailing summary section:
    // both inner contract placeholders and trailing summary placeholders must be caught with exact 1-based line numbers,
    // while nested code fences inside the shell remain skipped.
    const legacyWithSummary = [
      '⛔ [DRAFT_ONLY / NOT_FROZEN] header',
      '',
      '## 一、Team Lead 执行任务契约',
      '',
      '````markdown',
      '### 1. 目标',
      '- 内层占位符：<待确认核心目标>',
      '- 行内代码壳占位符：`<白名单路径>`',
      '```ts',
      'const ignored = "<代码块内忽略>"',
      '```',
      '````',
      '',
      '---',
      '',
      '## 二、本版 Prompt 设计要点摘要',
      '',
      '1. <要点 1：锁定核心 Oracle 与对称 `task_contract.frozen.md` 边界>',
      '2. <要点 2：四层 `lstat` 路径/symlink 安全校验与可独立复核的 `base_a/b_tree_manifest_sha256`>',
      '3. <要点 3：`EVIDENCE_UNAVAILABLE` 裁决闭环、规则正文与 `03-lessons.stats.json` 统计解耦及阶段 6B 永不阻塞落盘>',
    ].join('\n')

    const legacyHits = findUnresolvedPlaceholders(legacyWithSummary)
    expect(legacyHits.map(h => `L${h.line}:${h.token}`)).toEqual([
      'L7:<待确认核心目标>',
      'L8:<白名单路径>',
      'L18:<要点 1：锁定核心 Oracle 与对称 `task_contract.frozen.md` 边界>',
      'L19:<要点 2：四层 `lstat` 路径/symlink 安全校验与可独立复核的 `base_a/b_tree_manifest_sha256`>',
      'L20:<要点 3：`EVIDENCE_UNAVAILABLE` 裁决闭环、规则正文与 `03-lessons.stats.json` 统计解耦及阶段 6B 永不阻塞落盘>',
    ])
  })

  it('GATE_SELF_CHECK: checkDraftGates matches freezeDraft SSOT, performs zero disk writes/locks, and handles missing, corrupt, and terminal drafts', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()

    // 1. Invalid draft_id & missing draft
    const invalidIdCheck = await checkDraftGates(repo, '../escape', { env })
    expect(invalidIdCheck.ok).toBe(false)
    expect(invalidIdCheck.failures[0]).toContain('Invalid draft_id:')

    const missingCheck = await checkDraftGates(repo, 'nonexistent-draft', { env })
    expect(missingCheck.ok).toBe(false)
    expect(missingCheck.failures[0]).toContain('Draft not found:')

    // 2. Draft with failing gates: checkDraftGates & freezeDraft return identical failures, with zero writes/locks
    const failingDraft = await createDraft(repo, 'self check failing', {
      env,
      effectiveLessonsSha256: null,
      templateSha256: null,
    })
    const failingDir = getDraftDir(repo, failingDraft.draft_id)
    const stateBefore = await readFile(join(failingDir, 'state.json'), 'utf8')
    const v1Before = await readFile(join(failingDir, 'versions/v001.md'), 'utf8')

    // Remove any leftover lock file created by createDraft before checking strict read-only behavior
    await rm(join(failingDir, '.draft.lock'), { force: true })
    await rm(join(failingDir, '.draft'), { force: true })

    const checkFail = await checkDraftGates(repo, failingDraft.draft_id, { env })
    expect(checkFail.ok).toBe(false)
    expect(checkFail.draft_id).toBe(failingDraft.draft_id)
    expect(checkFail.status).toBe('DRAFTING')
    expect(checkFail.revision).toBe(1)
    expect(checkFail.current_version_file).toBe('versions/v001.md')
    expect(checkFail.current_version_sha256).toBe(failingDraft.current_version_sha256)
    expect(checkFail.failures.some(f => f.startsWith('Gate 1 failed:') && f.includes('<待与用户确认非目标>'))).toBe(true)

    // Strict zero-write verification: no lock file, no state/version mutation, no .memory/ve/prompts/
    expect(existsSync(join(failingDir, '.draft.lock'))).toBe(false)
    expect(existsSync(join(failingDir, '.draft'))).toBe(false)
    expect(existsSync(join(repo, '.memory/ve/prompts'))).toBe(false)
    expect(await readFile(join(failingDir, 'state.json'), 'utf8')).toBe(stateBefore)
    expect(await readFile(join(failingDir, 'versions/v001.md'), 'utf8')).toBe(v1Before)

    // SSOT equivalence with freezeDraft
    const freezeFail = await freezeDraft(repo, failingDraft.draft_id, { env })
    expect(freezeFail.ok).toBe(false)
    if (!freezeFail.ok) {
      expect(checkFail.failures).toEqual(freezeFail.failures)
    }

    // 3. Manual disk drift without syncing -> checkDraftGates reports Gate 6 failure and does NOT create v002.md
    await writeFile(join(failingDir, 'versions/v001.md'), `${CLEAN_PROMPT}\n# drifted\n`, 'utf8')
    const driftCheck = await checkDraftGates(repo, failingDraft.draft_id, { env })
    expect(driftCheck.ok).toBe(false)
    expect(driftCheck.failures.some(f => f.startsWith('Gate 6 failed:'))).toBe(true)
    expect(existsSync(join(failingDir, 'versions/v002.md'))).toBe(false)

    // 4. Clean draft -> checkDraftGates passes without mutating disk, then freezeDraft succeeds, then terminal check fails
    const cleanDraft = await createDraft(repo, 'self check clean', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const cleanDir = getDraftDir(repo, cleanDraft.draft_id)
    await rm(join(cleanDir, '.draft.lock'), { force: true })
    await rm(join(cleanDir, '.draft'), { force: true })

    const cleanCheck = await checkDraftGates(repo, cleanDraft.draft_id, { env })
    expect(cleanCheck.ok).toBe(true)
    expect(cleanCheck.failures).toEqual([])
    expect(existsSync(join(cleanDir, '.draft.lock'))).toBe(false)
    expect(existsSync(join(repo, '.memory/ve/prompts', `${cleanDraft.draft_id}.md`))).toBe(false)

    const frozen = await freezeDraft(repo, cleanDraft.draft_id, { env })
    expect(frozen.ok).toBe(true)

    const terminalCheck = await checkDraftGates(repo, cleanDraft.draft_id, { env })
    expect(terminalCheck.ok).toBe(false)
    expect(terminalCheck.status).toBe('FROZEN')
    expect(terminalCheck.failures[0]).toContain('terminal status FROZEN')

    // 5. Missing version file & corrupt state.json
    const missingVerDraft = await createDraft(repo, 'missing version', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    await rm(join(getDraftDir(repo, missingVerDraft.draft_id), missingVerDraft.current_version_file))
    const missingVerCheck = await checkDraftGates(repo, missingVerDraft.draft_id, { env })
    expect(missingVerCheck.ok).toBe(false)
    expect(missingVerCheck.failures[0]).toContain('Gate 6 failed: draft version file missing on disk')

    const corruptDir = getDraftDir(repo, 'corrupt-state-draft')
    await mkdir(corruptDir, { recursive: true })
    await writeFile(join(corruptDir, 'state.json'), '{not-valid-json', 'utf8')
    const corruptCheck = await checkDraftGates(repo, 'corrupt-state-draft', { env })
    expect(corruptCheck.ok).toBe(false)
    expect(corruptCheck.status).toBeUndefined()
    expect(corruptCheck.failures[0]).toContain('Invalid draft state:')
  })
})

describe('Oracle 3/6/7: unified resumeDraft, archive collision safety, path security & blind-review/wait_agent guardrails', () => {
  it('BUG_REPRO (Oracle 3): allows direct text resumeDraft on FROZEN draft with atomic archive, stripped FROZEN_PROOF, revision note, env forwarding, and collision-safe archive naming', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'frozen direct text resume', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      now: new Date('2026-12-04T01:00:00Z'),
      env,
    })

    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return
    const shortSha = frozen.state.frozen_export_sha256!.slice(0, 8)
    const firstArchiveRel = `.memory/ve/prompts/archive/${draft.draft_id}_superseded_${shortSha}.md`

    // Pre-seed an existing archive file at the base name to verify collision-safe _2.md allocation without overwriting history
    await mkdir(join(repo, '.memory', 've', 'prompts', 'archive'), { recursive: true })
    await writeFile(join(repo, firstArchiveRel), '# Prior archived history\n', 'utf8')

    const revised = await resumeDraft(repo, draft.draft_id, {
      instruction: 'add rollback boundary and update package.json',
      now: new Date('2026-12-04T01:05:00Z'),
      env,
    })
    expect(revised.ok).toBe(true)
    if (!revised.ok) return

    const expectedSecondArchive = `.memory/ve/prompts/archive/${draft.draft_id}_superseded_${shortSha}_2.md`
    expect(revised.capturedManualEdit).toBe(false)
    expect(revised.supersededFrom).toBe(draft.draft_id)
    expect(revised.archivedExportPath).toBe(expectedSecondArchive)
    expect(revised.importedReviewId).toBeUndefined()
    expect(await readFile(join(repo, firstArchiveRel), 'utf8')).toBe('# Prior archived history\n')
    expect(existsSync(join(repo, expectedSecondArchive))).toBe(true)
    expect(existsSync(join(repo, frozen.exportPath))).toBe(false)

    const oldState = (await readDraftState(repo, draft.draft_id))!
    expect(oldState.status).toBe('SUPERSEDED')
    expect(oldState.superseded_by).toBe(revised.state.draft_id)
    expect(oldState.archived_export_path).toBe(expectedSecondArchive)

    expect(revised.state.status).toBe('DRAFTING')
    expect(revised.state.parent_draft_id).toBe(draft.draft_id)
    const derivedV1 = await readFile(join(getDraftDir(repo, revised.state.draft_id), 'versions/v001.md'), 'utf8')
    expect(derivedV1.startsWith(DRAFT_ONLY_HEADER)).toBe(true)
    expect(derivedV1).not.toContain('VE_FROZEN_PROOF:BEGIN')
    expect(derivedV1).toContain('<!-- Revision note: add rollback boundary and update package.json -->')
  })

  it('BUG_REPRO & PRESERVATION (Oracle 3): accepts READY and FIX_BEFORE_FREEZE review JSON on FROZEN resumeDraft, rejects missing single-token .json paths Fail-Closed before archiving, and preserves PROMPT_HASH_MISMATCH guards', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()

    for (const verdict of ['READY', 'FIX_BEFORE_FREEZE'] as const) {
      const draft = await createDraft(repo, `frozen json ${verdict.toLowerCase()}`, {
        initialContent: CLEAN_PROMPT,
        effectiveLessonsSha256: LESSONS_HASH,
        templateSha256: TEMPLATE_HASH,
        env,
      })
      const frozen = await freezeDraft(repo, draft.draft_id, { env })
      expect(frozen.ok).toBe(true)
      if (!frozen.ok) return

      // Missing single-token .json fails closed without superseding or creating archive
      const missingRes = await resumeDraft(repo, draft.draft_id, {
        instruction: 'reviews/does-not-exist.json',
        env,
      })
      expect(missingRes.ok).toBe(false)
      if (!missingRes.ok) {
        expect(missingRes.error).toContain('Review JSON file not found')
      }
      expect((await readDraftState(repo, draft.draft_id))?.status).toBe('FROZEN')
      expect(existsSync(join(repo, frozen.exportPath))).toBe(true)

      const draftDir = getDraftDir(repo, draft.draft_id)
      const revPath = join(draftDir, 'reviews', `rev-${verdict.toLowerCase()}.json`)
      await writeFile(revPath, JSON.stringify({
        review_id: `rev-${verdict.toLowerCase()}`,
        draft_id: draft.draft_id,
        target_state: 'FROZEN',
        prompt_sha256: frozen.state.frozen_export_sha256!,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict,
        findings: [],
      } satisfies ExternalReviewRecord, null, 2), 'utf8')

      const sup = await resumeDraft(repo, draft.draft_id, { instruction: revPath, env })
      expect(sup.ok).toBe(true)
      if (sup.ok) {
        expect(sup.capturedManualEdit).toBe(false)
        expect(sup.supersededFrom).toBe(draft.draft_id)
        expect(sup.importedReviewId).toBe(`rev-${verdict.toLowerCase()}`)
        expect(existsSync(join(getDraftDir(repo, sup.state.draft_id), 'reviews', `rev-${verdict.toLowerCase()}.json`))).toBe(true)
      }
    }

    // Mutable draft also fails closed on missing single-token .json path, while multi-word instruction ending with .json succeeds as text
    const mutable = await createDraft(repo, 'mutable missing json guard', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const mutableMissing = await resumeDraft(repo, mutable.draft_id, { instruction: 'nonexistent.json' })
    expect(mutableMissing.ok).toBe(false)
    if (!mutableMissing.ok) {
      expect(mutableMissing.error).toContain('Review JSON file not found')
    }
    const naturalLang = await resumeDraft(repo, mutable.draft_id, { instruction: 'please update package.json' })
    expect(naturalLang.ok).toBe(true)
    if (naturalLang.ok) {
      expect(naturalLang.capturedManualEdit).toBe(false)
    }
  })

  it('BUG_REPRO & PRESERVATION (Oracle 3 path security): blocks escaping paths, NUL bytes, symlink leaf, symlink parent dir, and non-regular files while supporting canonical and lexical repo paths', async () => {
    const outer = await makeRepo()
    const repo = join(outer, 'repo')
    await mkdir(repo, { recursive: true })
    const env = await makeIsolatedEnv()

    const draft = await createDraft(repo, 'path security test', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const draftDir = getDraftDir(repo, draft.draft_id)
    const validRecord: ExternalReviewRecord = {
      review_id: 'rev-sec-ok',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: draft.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
    }

    // 1. Outside absolute path & relative escape rejected Fail-Closed in resumeDraft
    const outsideFile = join(outer, 'outside-review.json')
    await writeFile(outsideFile, JSON.stringify(validRecord), 'utf8')
    const absEscape = await resumeDraft(repo, draft.draft_id, { instruction: outsideFile })
    expect(absEscape.ok).toBe(false)
    if (!absEscape.ok) expect(absEscape.error).toContain('escapes repository root')

    const relEscape = await resumeDraft(repo, draft.draft_id, { instruction: '../../../../../outside-review.json' })
    expect(relEscape.ok).toBe(false)
    if (!relEscape.ok) expect(relEscape.error).toContain('escapes repository root')

    // 2. NUL byte rejected Fail-Closed
    const nulRes = await resumeDraft(repo, draft.draft_id, { instruction: 'reviews/evil\0.json' })
    expect(nulRes.ok).toBe(false)
    if (!nulRes.ok) expect(nulRes.error).toContain('NUL byte')

    // 3. Symlink leaf (both pointing outside and inside repo) rejected Fail-Closed
    const realInsideFile = join(draftDir, 'reviews', 'real-target.json')
    await writeFile(realInsideFile, JSON.stringify(validRecord), 'utf8')
    const symlinkOutsideLeaf = join(draftDir, 'reviews', 'link-outside.json')
    await symlink(outsideFile, symlinkOutsideLeaf)
    const symOutRes = await resumeDraft(repo, draft.draft_id, { instruction: 'reviews/link-outside.json' })
    expect(symOutRes.ok).toBe(false)
    if (!symOutRes.ok) expect(symOutRes.error).toContain('symlink')

    const symlinkInsideLeaf = join(draftDir, 'reviews', 'link-inside.json')
    await symlink(realInsideFile, symlinkInsideLeaf)
    const symInRes = await resumeDraft(repo, draft.draft_id, { instruction: 'reviews/link-inside.json' })
    expect(symInRes.ok).toBe(false)
    if (!symInRes.ok) expect(symInRes.error).toContain('symlink')

    // 4. Symlink intermediate directory rejected Fail-Closed
    const outsideSubdir = join(outer, 'outside-sub')
    await mkdir(outsideSubdir, { recursive: true })
    await writeFile(join(outsideSubdir, 'nested.json'), JSON.stringify(validRecord), 'utf8')
    await symlink(outsideSubdir, join(draftDir, 'reviews', 'link-dir'))
    const symDirRes = await resumeDraft(repo, draft.draft_id, { instruction: 'reviews/link-dir/nested.json' })
    expect(symDirRes.ok).toBe(false)
    if (!symDirRes.ok) expect(symDirRes.error).toContain('symlink')

    // 5. Directory ending in .json rejected as non-regular file
    await mkdir(join(draftDir, 'reviews', 'not-a-file.json'), { recursive: true })
    const dirRes = await resumeDraft(repo, draft.draft_id, { instruction: 'reviews/not-a-file.json' })
    expect(dirRes.ok).toBe(false)
    if (!dirRes.ok) expect(dirRes.error).toContain('regular file')

    // 6. PRESERVATION: canonicalized absolute path (macOS /var vs /private/var) succeeds against lexical repoRoot
    const canonicalLeaf = await realpath(realInsideFile)
    const canonicalImport = await resumeDraft(repo, draft.draft_id, { instruction: canonicalLeaf })
    expect(canonicalImport.ok).toBe(true)
    const lexicalImport = await resumeDraft(repo, draft.draft_id, { instruction: realInsideFile })
    expect(lexicalImport.ok).toBe(true)
  })

  it('BUG_REPRO (Oracle 6 & 7): read-only and revisable audit prompts enforce wait_agent discipline, mandatory swapped-focus blind review, cross-examination, original-2-reviewer re-review, and zero-defect clean Initial Review / terminal-round closure', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'blind review protocol check', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const single = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(single.ok).toBe(true)
    if (!single.ok) return
    const singleText = await readFile(join(repo, single.promptPath), 'utf8')
    expect(single.content).toBe(singleText)

    const loop = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 4 })
    expect(loop.ok).toBe(true)
    if (!loop.ok) return
    const loopText = await readFile(join(repo, loop.promptPath), 'utf8')
    expect(loop.content).toBe(loopText)
    // Revisable mode positive sentinels
    expect(loopText).toContain('wait_agent')
    expect(loopText).toContain('MUST NEVER exit the current turn')
    expect(loopText).toContain('严禁主动退出当前轮次或中断对话')
    expect(loopText).toContain('无论首轮是否审出问题')
    expect(loopText).toContain('交叉互换 Focus')
    expect(loopText).toContain('交叉盲审')
    expect(loopText).toContain('交叉盘问')
    expect(loopText).toContain('交叉确认')
    expect(loopText).toContain('original 2 reviewers')
    expect(loopText).toContain('zero prior-findings context')
    expect(loopText).toContain('严禁注入任何此前审查出的问题上下文')
    expect(loopText).toContain('Initial Review (初审)')
    expect(loopText).toContain('zero defects, triggers zero draft edits')
    // Preserve Gate 3 machine gate description (v3: historical reviews never block newer versions)
    expect(loopText).toContain('Historical reviews on older versions never block a newer draft version.')
    expect(loopText).toContain('Gate 3 with all P0/P1 closed and zero `NEEDS_RECONFIRM`')
    // Mode A negative sentinels (no weakened closure or removed /ve revise)
    expect(loopText).not.toContain('light re-check')
    expect(loopText).not.toContain('skip cross-examination')
    expect(loopText).not.toContain('singleton findings only')
    expect(loopText).not.toContain('/ve revise')

    const singleHeaderEnd = singleText.indexOf('\n# ')
    const singleGuardrails = singleHeaderEnd > 0 ? singleText.slice(0, singleHeaderEnd) : singleText
    // Mode B positive sentinels
    expect(singleGuardrails).toContain('wait_agent')
    expect(singleGuardrails).toContain('MUST NEVER exit the current turn')
    expect(singleGuardrails).toContain('严禁主动退出当前轮次或中断对话')
    expect(singleGuardrails).toContain('无论首轮是否审出问题')
    expect(singleGuardrails).toContain('交叉互换 Focus')
    expect(singleGuardrails).toContain('交叉盲审')
    expect(singleGuardrails).toContain('交叉盘问')
    expect(singleGuardrails).toContain('交叉确认')
    expect(singleGuardrails).toContain('STRICTLY READ-ONLY')
    expect(singleGuardrails).toContain('原 2 位审员复审')
    expect(singleGuardrails).toContain('clean Initial Review with zero defects and zero draft edits')
    expect(singleGuardrails).toContain('严禁注入任何此前审查出的问题上下文')
    expect(singleGuardrails).toContain('/ve resume')
    expect(singleGuardrails).toContain(`/ve run audit ${draft.draft_id}`)
    // Mode B negative sentinels on guardrail section
    expect(singleGuardrails).not.toContain('light re-check')
    expect(singleGuardrails).not.toContain('only singleton findings')
    expect(singleGuardrails).not.toContain('/ve revise')
    expect(singleGuardrails).not.toContain('--loop')
  })

  it('BUG_REPRO (Oracle 3): resumeDraft without instruction syncs manual edits & merges attachments without empty version bump on mutable drafts, supersedes cleanly without empty Revision note on FROZEN, and rejects terminal drafts', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'resume optional instruction', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      now: new Date('2026-12-04T02:00:00Z'),
      env,
    })

    // 1. Mutable draft without instruction and no manual edits -> no empty v002 created, attachment hashes merged
    const attHash1 = sha256Hex('att-1')
    const noInstClean = await resumeDraft(repo, draft.draft_id, {
      attachmentHashes: [attHash1],
      now: new Date('2026-12-04T02:01:00Z'),
    })
    expect(noInstClean.ok).toBe(true)
    if (noInstClean.ok) {
      expect(noInstClean.state.revision).toBe(1)
      expect(noInstClean.capturedManualEdit).toBe(false)
      expect(noInstClean.state.attachment_hashes).toContain(attHash1)
    }

    // 2. Mutable draft with disk manual edit and whitespace-only instruction -> captures manual edit into v002
    const draftDir = getDraftDir(repo, draft.draft_id)
    const manualBody = `${CLEAN_PROMPT}\n- Manual tweak\n`
    await writeFile(join(draftDir, 'versions/v001.md'), manualBody, 'utf8')
    const noInstEdited = await resumeDraft(repo, draft.draft_id, {
      instruction: '   ',
      now: new Date('2026-12-04T02:02:00Z'),
    })
    expect(noInstEdited.ok).toBe(true)
    if (noInstEdited.ok) {
      expect(noInstEdited.state.revision).toBe(2)
      expect(noInstEdited.capturedManualEdit).toBe(true)
    }

    // 3. FROZEN draft without instruction -> supersedes to new draft with zero empty Revision note & preserves attachments
    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return
    const attHash2 = sha256Hex('att-2')
    const frozenNoInst = await resumeDraft(repo, draft.draft_id, {
      attachmentHashes: [attHash2],
      now: new Date('2026-12-04T02:05:00Z'),
      env,
    })
    expect(frozenNoInst.ok).toBe(true)
    if (!frozenNoInst.ok) return
    expect(frozenNoInst.capturedManualEdit).toBe(false)
    expect(frozenNoInst.supersededFrom).toBe(draft.draft_id)
    expect(frozenNoInst.state.parent_draft_id).toBe(draft.draft_id)
    expect(frozenNoInst.state.attachment_hashes).toContain(attHash1)
    expect(frozenNoInst.state.attachment_hashes).toContain(attHash2)
    const derivedV1 = await readFile(join(getDraftDir(repo, frozenNoInst.state.draft_id), 'versions/v001.md'), 'utf8')
    expect(derivedV1.startsWith(DRAFT_ONLY_HEADER)).toBe(true)
    expect(derivedV1).not.toContain('VE_FROZEN_PROOF:BEGIN')
    expect(derivedV1).not.toContain('<!-- Revision note:')

    // 4. SUPERSEDED terminal draft without instruction -> Fail-Closed rejected
    const termNoInst = await resumeDraft(repo, draft.draft_id)
    expect(termNoInst.ok).toBe(false)
    if (!termNoInst.ok) {
      expect(termNoInst.error).toContain('SUPERSEDED')
    }
  })
})

describe('BUG_REPRO (R2, R3, R4): Audit prompt lessons whitelist, post-completion rework, and next-round dual review / small-change discipline', () => {
  it('BUG_REPRO (R2): read-only and revisable audit prompts whitelist repo-local 03-lessons.md (+ history backup) while keeping other .memory/ve/ files forbidden', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'audit r2 lessons whitelist', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const single = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(single.ok).toBe(true)
    if (!single.ok) return
    const singleText = single.content
    const loop = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 4 })
    expect(loop.ok).toBe(true)
    if (!loop.ok) return

    const singleHeaderEnd = singleText.indexOf('\n# ')
    const singleGuardrails = singleHeaderEnd > 0 ? singleText.slice(0, singleHeaderEnd) : singleText
    const loopText = loop.content

    for (const [label, content] of [
      ['read-only guardrail', singleGuardrails],
      ['revisable prompt', loopText],
    ] as const) {
      // Whitelisted repo-local lessons + pre-write history backup
      expect(content, `${label} must whitelist .memory/ve/lessons/03-lessons.md`).toContain('.memory/ve/lessons/03-lessons.md')
      expect(content, `${label} must require pre-write backup to .memory/ve/lessons/history/`).toContain('.memory/ve/lessons/history/')

      // Must NOT blanket-forbid all of .memory/ve/
      expect(content, `${label} must not blanket-forbid all of .memory/ve/`).not.toContain('never modify repository source code, `.memory/ve/`')

      // Must still strictly forbid other .memory/ve/ files and global ~/.veh/ve/
      expect(content, `${label} must still forbid .memory/ve/lessons/pending_global_backprop.jsonl`).toContain('pending_global_backprop.jsonl')
      expect(content, `${label} must still forbid 03-lessons.stats.json`).toContain('03-lessons.stats.json')
      expect(content, `${label} must still forbid ARCHIVE.md`).toContain('ARCHIVE.md')
      expect(content, `${label} must still forbid ~/.veh/ve/`).toContain('~/.veh/ve/')

      // Regular closure (excluding Post-completion rework section) must mandate detailed repo-local lessons on confirmed defects
      const reworkIdx = content.indexOf('Post-completion rework protocol')
      expect(reworkIdx, `${label} must contain Post-completion rework protocol section`).toBeGreaterThan(0)
      const regularSection = content.slice(0, reworkIdx)
      expect(regularSection, `${label} regular closure must require appending detailed lessons to .memory/ve/lessons/03-lessons.md`).toMatch(
        /(?:MUST|必须)[\s\S]{0,360}\.memory\/ve\/lessons\/03-lessons\.md/,
      )
      expect(regularSection, `${label} regular closure lessons must include context and review/version links`).toMatch(
        /reviews\/<review_id>\.md[\s\S]{0,80}versions\/vNNN\.md/,
      )
    }
  })

  it('BUG_REPRO (R3): read-only and revisable audit prompts define post-completion rework workflow (independent verification, FROZEN hard block, False Positive .md-only, mandatory lesson)', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'audit r3 post-completion rework', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const single = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(single.ok).toBe(true)
    if (!single.ok) return
    const singleText = single.content
    const loop = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 4 })
    expect(loop.ok).toBe(true)
    if (!loop.ok) return

    const singleHeaderEnd = singleText.indexOf('\n# ')
    const singleGuardrails = singleHeaderEnd > 0 ? singleText.slice(0, singleHeaderEnd) : singleText
    const loopText = loop.content

    for (const [label, content] of [
      ['read-only guardrail', singleGuardrails],
      ['revisable prompt', loopText],
    ] as const) {
      const reworkIdx = content.indexOf('Post-completion rework protocol')
      expect(reworkIdx, `${label} must contain Post-completion rework protocol section`).toBeGreaterThan(0)
      const reworkSection = content.slice(reworkIdx)

      expect(reworkSection, `${label} rework must distinguish Confirmed vs False Positive`).toMatch(/Confirmed/)
      expect(reworkSection, `${label} rework must distinguish False Positive`).toMatch(/False Positive/)
      expect(reworkSection, `${label} rework must hard-block FROZEN drafts and direct user to /ve resume`).toMatch(/FROZEN[\s\S]{0,260}\/ve resume/)
      expect(reworkSection, `${label} rework must specify False Positive writes only .md and forbids new .json`).toMatch(/False Positive[\s\S]{0,240}\.md[\s\S]{0,160}\.json/)
      expect(reworkSection, `${label} rework must mandate appending post-rework lesson to .memory/ve/lessons/03-lessons.md`).toContain('.memory/ve/lessons/03-lessons.md')
      expect(reworkSection, `${label} rework lesson must include review/version doc links`).toMatch(/reviews\/<review_id>\.md[\s\S]{0,80}versions\/vNNN\.md/)
    }
  })

  it('BUG_REPRO (R4): read-only and revisable audit prompts forbid leaking Lead edits to next-round dual review, forbid extra focus restrictions, and define <= 120-line Fail-Closed single-round criteria', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'audit r4 next-round dual review and small-change', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const single = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(single.ok).toBe(true)
    if (!single.ok) return
    const singleText = single.content
    const loop = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 4 })
    expect(loop.ok).toBe(true)
    if (!loop.ok) return

    const singleHeaderEnd = singleText.indexOf('\n# ')
    const singleGuardrails = singleHeaderEnd > 0 ? singleText.slice(0, singleHeaderEnd) : singleText
    const loopText = loop.content

    for (const [label, content] of [
      ['read-only guardrail', singleGuardrails],
      ['revisable prompt', loopText],
    ] as const) {
      expect(content, `${label} must forbid mentioning Lead edits or edit history to next-round dual review`).toMatch(
        /(修正过的内容|历史修改脉络|Lead.*修正|what.*Lead.*edited|edit history)/i,
      )
      expect(content, `${label} must forbid restricting next-round dual review review scope beyond Focus split`).toMatch(
        /(除\s*Focus.*外.*严禁|beyond.*Focus.*split|严禁额外限制)/i,
      )
      expect(content, `${label} must specify <= 120 lines full target document threshold for small-doc review`).toMatch(
        /(?:≤|<=)\s*120\s*(?:行|lines)/i,
      )
      expect(content, `${label} must specify Fail-Closed small-doc review criteria`).toMatch(
        /Fail-Closed/i,
      )
    }
  })

  it('CONTRACT_REGRESSION (R3): appending a read-only rework review with OPEN P1 after an existing READY review blocks checkDraftGates and freezeDraft', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'single round rework gate3 block', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const draftDir = getDraftDir(repo, draft.draft_id)
    const reviewsDir = join(draftDir, 'reviews')
    await mkdir(reviewsDir, { recursive: true })

    // Initial READY review bound to v001 sha256 -> passes all gates
    const readyReview: ExternalReviewRecord = {
      review_id: 'rev-20261206-1800-r1',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: draft.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
    }
    await writeFile(join(reviewsDir, 'rev-20261206-1800-r1.json'), JSON.stringify(readyReview, null, 2), 'utf8')
    const beforeRework = await checkDraftGates(repo, draft.draft_id, { env })
    expect(beforeRework.ok).toBe(true)

    // Single-round post-completion rework appends non-overwriting FIX_BEFORE_FREEZE review with OPEN P1
    const reworkReview: ExternalReviewRecord = {
      review_id: 'rev-20261206-1800-r1-rework-1',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: draft.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      findings: [
        {
          finding_id: 'F-RW-01',
          severity: 'P1',
          location: 'versions/v001.md:10-12',
          summary: 'Confirmed post-audit gap from external review',
          evidence: 'Missing explicit edge-case contract',
          suggestion: 'Add edge-case contract in next version via /ve resume',
          status: 'OPEN',
          fixed_in_version: null,
          rationale: '',
        },
      ],
    }
    await writeFile(
      join(reviewsDir, 'rev-20261206-1800-r1-rework-1.json'),
      JSON.stringify(reworkReview, null, 2),
      'utf8',
    )

    const afterRework = await checkDraftGates(repo, draft.draft_id, { env })
    expect(afterRework.ok).toBe(false)
    if (!afterRework.ok) {
      expect(afterRework.failures.some(f => f.includes('Gate 3'))).toBe(true)
    }

    const freezeBlocked = await freezeDraft(repo, draft.draft_id, { env })
    expect(freezeBlocked.ok).toBe(false)
  })

  it('BUG_REPRO (Two-layer lessons & rework interrogation): read-only and revisable audit prompts grant Layer 2 audit-lead autonomy, forbid cross-role overreach, and mandate interrogating original 2 reviewers first on Confirmed rework', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'audit two-layer lessons and rework interrogation', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const single = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(single.ok).toBe(true)
    if (!single.ok) return
    const singleText = single.content
    const loop = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 4 })
    expect(loop.ok).toBe(true)
    if (!loop.ok) return

    const singleHeaderEnd = singleText.indexOf('\n# ')
    const singleGuardrails = singleHeaderEnd > 0 ? singleText.slice(0, singleHeaderEnd) : singleText
    const loopText = loop.content

    // Read-only guardrails must not introduce any extra `# ` heading before the template
    expect(singleGuardrails.split('\n').filter(line => line.startsWith('# ')).length).toBe(1)

    for (const [label, content] of [
      ['read-only guardrail', singleGuardrails],
      ['revisable prompt', loopText],
    ] as const) {
      const reworkIdx = content.indexOf('Post-completion rework protocol')
      expect(reworkIdx, `${label} must contain Post-completion rework protocol`).toBeGreaterThan(0)
      const regularSection = content.slice(0, reworkIdx)
      const reworkSection = content.slice(reworkIdx)

      // Regular section: Layer 2 audit-lead autonomy + anti-overreach + Layer 1 03-lessons.md preserved
      expect(regularSection, `${label} must grant Layer 2 audit-lead autonomy`).toContain('.memory/ve/lessons/roles/audit-lead/')
      expect(regularSection, `${label} must forbid overreaching into foreman lessons`).toContain('.memory/ve/lessons/roles/foreman/')
      expect(regularSection, `${label} must forbid overreaching into impl-lead lessons`).toContain('.memory/ve/lessons/roles/impl-lead/')
      expect(regularSection, `${label} must forbid editing/deleting/archiving other roles lessons`).toMatch(
        /NEVER overreach to edit, delete, or archive/,
      )
      expect(regularSection, `${label} must preserve Layer 1 .memory/ve/lessons/03-lessons.md channel`).toContain('.memory/ve/lessons/03-lessons.md')
      expect(regularSection, `${label} must keep Layer 1 ARCHIVE.md forbidden`).toContain('ARCHIVE.md')

      // Rework section (b) FROZEN branch: on Confirmed defects also mandates interrogating original 2 reviewers first
      const frozenBranchStart = reworkSection.indexOf('(b)')
      const frozenBranchEnd = reworkSection.indexOf('(c)')
      expect(frozenBranchStart, `${label} rework must have (b) FROZEN branch`).toBeGreaterThan(0)
      expect(frozenBranchEnd, `${label} rework must have (c) mutable branch`).toBeGreaterThan(frozenBranchStart)
      const frozenBranch = reworkSection.slice(frozenBranchStart, frozenBranchEnd)
      expect(frozenBranch, `${label} FROZEN branch must interrogate original 2 reviewers first on Confirmed defects`).toContain(
        '先质问此前通过审查的原双审子代理排查漏检根因',
      )
      expect(frozenBranch, `${label} FROZEN branch must forbid spawning replacement reviewers`).toContain(
        '禁止此步新开审查子代理替代质问',
      )

      // Rework section: Confirmed branch mandates interrogating original 2 reviewers first & forbids spawning replacement reviewers
      expect(reworkSection, `${label} rework must interrogate original 2 reviewers first`).toContain(
        '先质问此前通过审查的原双审子代理排查漏检根因',
      )
      expect(reworkSection, `${label} rework must forbid spawning replacement reviewers during root-cause interrogation`).toContain(
        '禁止此步新开审查子代理替代质问',
      )
      expect(reworkSection, `${label} rework must distill Audit miss-cause lesson to Layer 2 audit-lead/lessons.md`).toContain(
        '.memory/ve/lessons/roles/audit-lead/lessons.md',
      )
      expect(reworkSection, `${label} rework must keep Layer 1 .memory/ve/lessons/03-lessons.md cross-role feedback`).toContain(
        '.memory/ve/lessons/03-lessons.md',
      )
    }
  })

  it('BUG_REPRO (Oracle 2): loadFrozenDraftForRun validates frozen exports fail-closed (lstat symlinks, hashes, FROZEN_PROOF, and stripFrozenProof)', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const outside = await mkdtemp(join(tmpdir(), 've-outside-run-'))
    tempDirs.push(outside)
    const outsideFile = join(outside, 'secret.md')
    await writeFile(outsideFile, '# Secret Outside File\n', 'utf8')

    // 1. Invalid draft_id & missing draft
    expect(await loadFrozenDraftForRun(repo, '../escape')).toEqual({
      ok: false,
      error: 'Invalid draft_id: ../escape',
    })
    const missingRes = await loadFrozenDraftForRun(repo, 'missing-draft')
    expect(missingRes.ok).toBe(false)

    // 2. Non-frozen draft rejected
    const cleanPrompt = [
      '# Clean Prompt for Run',
      '## 目标\n- Ship safely',
      '## 非目标\n- None',
      '## 写入白名单\n- packages/host/command-ve/src/**',
      '## Oracle\n- Pass',
      '## DoD\n- Green',
    ].join('\n')
    const draft = await createDraft(repo, 'run test task', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const notFrozen = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(notFrozen.ok).toBe(false)
    if (!notFrozen.ok) {
      expect(notFrozen.error).toContain('FROZEN')
    }

    // 3. Freeze draft -> happy path succeeds
    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    const loaded = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.state.draft_id).toBe(draft.draft_id)
      expect(loaded.exportRelPath).toBe(`.memory/ve/prompts/${draft.draft_id}.md`)
      expect(loaded.rawExport).toContain('<!-- VE_FROZEN_PROOF:BEGIN -->')
      expect(loaded.canonicalBody).not.toContain('<!-- VE_FROZEN_PROOF:BEGIN -->')
    }

    // 4. Tampered export file -> hash mismatch rejected
    const exportAbs = join(repo, `.memory/ve/prompts/${draft.draft_id}.md`)
    const originalExport = await readFile(exportAbs, 'utf8')
    await writeFile(exportAbs, `${originalExport}\nTAMPERED\n`, 'utf8')
    const tamperedExport = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(tamperedExport.ok).toBe(false)
    if (!tamperedExport.ok) {
      expect(tamperedExport.error).toContain('hash mismatch')
    }

    // 5. Symlink export file -> rejected via non-following lstat
    await rm(exportAbs)
    await symlink(outsideFile, exportAbs)
    const symlinkExport = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(symlinkExport.ok).toBe(false)
    if (!symlinkExport.ok) {
      expect(symlinkExport.error).toContain('Symlink')
    }
    await rm(exportAbs)
    await writeFile(exportAbs, originalExport, 'utf8')

    // 6. Missing/invalid state hashes & FROZEN_PROOF tampering
    const stateAbs = join(getDraftDir(repo, draft.draft_id), 'state.json')
    const origStateRaw = await readFile(stateAbs, 'utf8')
    const origState = JSON.parse(origStateRaw) as DraftState

    // Missing frozen_export_sha256
    await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_sha256: null }, null, 2))
    const missingExportSha = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(missingExportSha.ok).toBe(false)

    // Missing final_prompt_sha256
    await writeFile(stateAbs, JSON.stringify({ ...origState, final_prompt_sha256: null }, null, 2))
    const missingFinalSha = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(missingFinalSha.ok).toBe(false)

    // Missing frozen_export_path & invalid frozen_export_path variants (NUL, backslash, absolute, traversal)
    await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_path: null }, null, 2))
    expect((await loadFrozenDraftForRun(repo, draft.draft_id)).ok).toBe(false)
    for (const badPath of ['../escape.md', 'bad\0path.md', 'bad\\path.md', '/abs/path.md']) {
      await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_path: badPath }, null, 2))
      expect((await loadFrozenDraftForRun(repo, draft.draft_id)).ok).toBe(false)
    }

    // Missing VE_FROZEN_PROOF block even when frozen_export_sha256 matches
    const noProofExport = '# No proof block\n'
    await writeFile(exportAbs, noProofExport, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_sha256: sha256Hex(noProofExport) }, null, 2))
    const noProofRes = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(noProofRes.ok).toBe(false)
    if (!noProofRes.ok) {
      expect(noProofRes.error).toContain('VE_FROZEN_PROOF')
    }

    // Mismatched & missing draft_id inside VE_FROZEN_PROOF
    const wrongDraftProof = originalExport.replace(`\`${draft.draft_id}\``, '`other-draft-id`')
    await writeFile(exportAbs, wrongDraftProof, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_sha256: sha256Hex(wrongDraftProof) }, null, 2))
    const wrongDraftRes = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(wrongDraftRes.ok).toBe(false)
    if (!wrongDraftRes.ok) {
      expect(wrongDraftRes.error).toContain('draft_id mismatch')
    }
    const missingDraftLineProof = originalExport.replace(/^> - `draft_id`:.*\n/mu, '')
    await writeFile(exportAbs, missingDraftLineProof, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_sha256: sha256Hex(missingDraftLineProof) }, null, 2))
    expect((await loadFrozenDraftForRun(repo, draft.draft_id)).ok).toBe(false)

    // Mismatched & missing final_prompt_sha256 inside VE_FROZEN_PROOF
    const wrongFinalProof = originalExport.replace(origState.final_prompt_sha256!, 'b'.repeat(64))
    await writeFile(exportAbs, wrongFinalProof, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_sha256: sha256Hex(wrongFinalProof) }, null, 2))
    const wrongFinalRes = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(wrongFinalRes.ok).toBe(false)
    if (!wrongFinalRes.ok) {
      expect(wrongFinalRes.error).toContain('final_prompt_sha256 mismatch')
    }
    const missingFinalLineProof = originalExport.replace(/^> - `final_prompt_sha256`:.*\n/mu, '')
    await writeFile(exportAbs, missingFinalLineProof, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_sha256: sha256Hex(missingFinalLineProof) }, null, 2))
    expect((await loadFrozenDraftForRun(repo, draft.draft_id)).ok).toBe(false)

    // Tampered trailing content causing stripFrozenProof to fail-closed
    const badTailExport = `${originalExport}\n# Injected Trailing Heading\n`
    await writeFile(exportAbs, badTailExport, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...origState, frozen_export_sha256: sha256Hex(badTailExport) }, null, 2))
    const badTailRes = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(badTailRes.ok).toBe(false)
    if (!badTailRes.ok) {
      expect(badTailRes.error).toContain('stripFrozenProof')
    }

    // Invalid JSON & schema-invalid state.json rejected
    await writeFile(stateAbs, '{not-json', 'utf8')
    expect((await loadFrozenDraftForRun(repo, draft.draft_id)).ok).toBe(false)
    await writeFile(stateAbs, JSON.stringify({ schema_version: 2 }), 'utf8')
    expect((await loadFrozenDraftForRun(repo, draft.draft_id)).ok).toBe(false)

    // Non-regular state.json (directory) & non-directory parent rejected
    await rm(stateAbs)
    await mkdir(stateAbs, { recursive: true })
    expect((await loadFrozenDraftForRun(repo, draft.draft_id)).ok).toBe(false)
    await rm(stateAbs, { recursive: true })
    await symlink(outsideFile, stateAbs)
    const symlinkState = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(symlinkState.ok).toBe(false)
    if (!symlinkState.ok) {
      expect(symlinkState.error).toContain('Symlink')
    }
    await writeFile(join(repo, '.memory', 've', 'drafts', 'not-a-dir'), 'file', 'utf8')
    expect((await loadFrozenDraftForRun(repo, 'not-a-dir')).ok).toBe(false)
  })

  it('BUG_REPRO (Oracle 3 & 4): generateAuditPrompt initializes Layer 2 role lessons on success (never on error) and injects custom audit-lead lessons into both single and loop prompts', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'audit layer 2 lesson test', {
      initialContent: '# Draft\n## 目标\n- ok\n## 非目标\n- ok\n## 写入白名单\n- ok\n## Oracle\n- ok\n## DoD\n- ok\n',
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    // Missing draft fails without creating .memory/ve/lessons/roles
    expect((await generateAuditPrompt(repo, 'nonexistent')).ok).toBe(false)
    expect(existsSync(join(repo, '.memory', 've', 'lessons', 'roles'))).toBe(false)

    // Read-only audit initializes all 6 Layer 2 role lesson files
    const singleRes = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(singleRes.ok).toBe(true)
    for (const rel of ROLE_LESSON_SEED_FILES) {
      expect(existsSync(join(repo, '.memory', 've', 'lessons', rel))).toBe(true)
    }

    // Write a non-default custom lesson for audit-lead and verify both read-only & default revisable prompts absorb it
    const customAuditSentinel = 'AUDIT_LEAD_CUSTOM_SENTINEL_20261208: Always verify non-following lstat on frozen exports.'
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead', 'lessons.md'), `# Custom Audit Lessons\n- ${customAuditSentinel}\n`, 'utf8')

    const singleWithCustom = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(singleWithCustom.ok).toBe(true)
    if (singleWithCustom.ok) {
      const content = await readFile(join(repo, singleWithCustom.promptPath), 'utf8')
      expect(content).toContain('[Layer 2 audit-lead Lessons (.memory/ve/lessons/roles/audit-lead/lessons.md)]')
      expect(content).toContain(customAuditSentinel)
    }

    const loopWithCustom = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 3 })
    expect(loopWithCustom.ok).toBe(true)
    if (loopWithCustom.ok) {
      const content = await readFile(join(repo, loopWithCustom.promptPath), 'utf8')
      expect(content).toContain('[Layer 2 audit-lead Lessons (.memory/ve/lessons/roles/audit-lead/lessons.md)]')
      expect(content).toContain(customAuditSentinel)
    }
  })

  it('BUG_REPRO (rev-a-arch-r1 P2 & 100% coverage): loadFrozenDraftForRun rejects state.draft_id mismatch and drafts.ts covers all placeholder, resume, archive-collision, and gate truncation edges', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const cleanPrompt = [
      '# Clean Prompt',
      '## 目标\n- Ship',
      '## 非目标\n- None',
      '## 写入白名单\n- src/**',
      '## Oracle\n- Pass',
      '## DoD\n- Green',
    ].join('\n')

    // 1. P2: state.draft_id !== draftId rejected fail-closed by loadFrozenDraftForRun
    const d1 = await createDraft(repo, 'mismatch draft id', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    expect((await freezeDraft(repo, d1.draft_id, { env })).ok).toBe(true)
    const d1StateAbs = join(getDraftDir(repo, d1.draft_id), 'state.json')
    const d1State = JSON.parse(await readFile(d1StateAbs, 'utf8')) as DraftState
    await writeFile(d1StateAbs, JSON.stringify({ ...d1State, draft_id: 'forged-other-id' }, null, 2))
    const mismatchRes = await loadFrozenDraftForRun(repo, d1.draft_id)
    expect(mismatchRes).toEqual({
      ok: false,
      error: `Draft state draft_id mismatch: expected "${d1.draft_id}", got "forged-other-id".`,
    })

    // 2. Placeholder & legacy contract shell edge cases (L288, 294, 295, 340-405, 509)
    expect(findUnresolvedPlaceholders('<placeholder> at col 0\n`<placeholder>` at col 0\n``nested ` tick`` and `unclosed')).toEqual([
      { line: 1, token: '<placeholder>', context: '<placeholder> at col 0' },
      { line: 2, token: '<placeholder>', context: '`<placeholder>` at col 0' },
    ])
    // Summary followed by another heading + summary at line 0 + no HR + duplicate contract + EOF + non-md + unclosed
    for (const sample of [
      '## 二、本版 Prompt 设计要点摘要\n- only summary at line 0\n',
      '## 二、本版 Prompt 设计要点摘要\n- a\n# Later Heading\n',
      '## 一、Team Lead 执行任务契约\n````markdown\n# Body\n````\n## 二、本版 Prompt 设计要点摘要\n- item\n',
      '## 一、Team Lead 执行任务契约\n## 一、Team Lead 执行任务契约\n',
      '## 一、Team Lead 执行任务契约\n\n',
      '## 一、Team Lead 执行任务契约\n````ts\nconst x = 1\n````\n',
      '## 一、Team Lead 执行任务契约\n````markdown\n# Unclosed fence\n',
    ]) {
      expect(findUnresolvedPlaceholders(sample)).toEqual([])
    }

    // 3. Gate truncation (>3 copy-paste/blockers, >8 headings), empty content, BASIS_STALE, and hashMapsEqual mismatch
    const manyBad = [
      '> 可直接复制使用的 Prompt',
      '> 可直接复制使用的 Prompt',
      '> 可直接复制使用的 Prompt',
      '> 可直接复制使用的 Prompt',
      '## H1', '## H2', '## H3', '## H4', '## H5', '## H6', '## H7', '## H8', '## H9',
    ].join('\n')
    const baseDraft = await createDraft(repo, 'gate edges', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const truncGate = evaluateFreezeGates(
      {
        ...baseDraft,
        open_blockers: ['b1', 'b2', 'b3', 'b4'],
        basis_status: 'BASIS_STALE',
        basis_override_ack: {
          acknowledged: true,
          acknowledged_by: 'user',
          acknowledged_at: '2026-12-08T00:00:00.000Z',
          frozen_basis_hashes: baseDraft.frozen_basis_hashes,
          current_basis_hashes: { ...baseDraft.frozen_basis_hashes, extra_key: HASH_A },
        },
      },
      manyBad,
      [],
      baseDraft.frozen_basis_hashes,
    )
    expect(truncGate.ok).toBe(false)
    expect(truncGate.failures.some(f => f.includes('(+1 more)'))).toBe(true)
    expect(truncGate.failures.some(f => f.includes('status=BASIS_STALE'))).toBe(true)

    const emptyContentGate = evaluateFreezeGates(baseDraft, '   \n', [], baseDraft.frozen_basis_hashes)
    expect(emptyContentGate.ok).toBe(false)
    expect(emptyContentGate.failures.some(f => f.includes('content is empty'))).toBe(true)

    // 4. resumeDraft edges: non-dir review parent, empty+newContent (+ collision), FROZEN+newContent, archive _3.md
    await writeFile(join(repo, 'file-parent'), 'not-a-dir', 'utf8')
    const nonDirReview = await resumeDraft(repo, baseDraft.draft_id, { instruction: 'file-parent/rev.json', env })
    expect(nonDirReview.ok).toBe(false)

    const withNewContent = await resumeDraft(repo, baseDraft.draft_id, { newContent: `${cleanPrompt}\n- updated\n`, env })
    expect(withNewContent.ok).toBe(true)
    // Pre-create next version file to trigger writeNextVersionUnlocked collision branch inside empty-instruction + newContent
    if (withNewContent.ok) {
      const collideFile = join(getDraftDir(repo, baseDraft.draft_id), `versions/v${String(withNewContent.state.revision + 1).padStart(3, '0')}.md`)
      await writeFile(collideFile, 'preexisting', 'utf8')
      const collided = await resumeDraft(repo, baseDraft.draft_id, { newContent: `${cleanPrompt}\n- collide\n`, env })
      expect(collided.ok).toBe(false)
      await rm(collideFile)
    }

    // FROZEN draft supersede with newContent across empty instruction, text instruction, and review JSON + archive collision _3.md
    const f1 = await createDraft(repo, 'frozen newContent empty', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const f1Frozen = await freezeDraft(repo, f1.draft_id, { env })
    expect(f1Frozen.ok).toBe(true)
    if (f1Frozen.ok) {
      const shortSha = sha256Hex(await readFile(join(repo, f1Frozen.exportPath), 'utf8')).slice(0, 8)
      await mkdir(join(repo, '.memory/ve/prompts/archive'), { recursive: true })
      await writeFile(join(repo, `.memory/ve/prompts/archive/${f1.draft_id}_superseded_${shortSha}.md`), '1', 'utf8')
      await writeFile(join(repo, `.memory/ve/prompts/archive/${f1.draft_id}_superseded_${shortSha}_2.md`), '2', 'utf8')
      const supEmpty = await resumeDraft(repo, f1.draft_id, { newContent: `${cleanPrompt}\n- empty-new\n` })
      expect(supEmpty.ok).toBe(true)
      if (supEmpty.ok) {
        expect(supEmpty.archivedExportPath).toContain('_3.md')
      }
    }

    const f2 = await createDraft(repo, 'frozen newContent text', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    expect((await freezeDraft(repo, f2.draft_id, { env })).ok).toBe(true)
    const supText = await resumeDraft(repo, f2.draft_id, {
      instruction: 'apply override',
      newContent: `${cleanPrompt}\n- text-new\n`,
    })
    expect(supText.ok).toBe(true)

    const f3 = await createDraft(repo, 'frozen newContent review', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const f3Frozen = await freezeDraft(repo, f3.draft_id, { env })
    expect(f3Frozen.ok).toBe(true)
    if (f3Frozen.ok) {
      const reviewPath = join(repo, 'rev-f3.json')
      const rev: ExternalReviewRecord = {
        review_id: 'rev-f3',
        draft_id: f3.draft_id,
        target_state: 'FROZEN',
        prompt_sha256: f3Frozen.state.frozen_export_sha256!,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'SUPERSEDE_AND_REVISE',
        findings: [],
      }
      await writeFile(reviewPath, JSON.stringify(rev, null, 2), 'utf8')
      const supRev = await resumeDraft(repo, f3.draft_id, {
        instruction: 'rev-f3.json',
        newContent: `${cleanPrompt}\n- rev-new\n`,
        env,
      })
      expect(supRev.ok).toBe(true)
    }
  })

  it('BUG_REPRO (e): next-commands.ts expands concrete copy-pasteable commands with explicit session ownership and zero bracket placeholders across all three roles', async () => {
    const { formatNextExecutableCommands, getNextExecutableCommands } = await import('../src/next-commands.ts')
    const draftId = '2026-12-08_2104_demo_draft'
    const scenarios = [
      'foreman_idle',
      'foreman_draft_ready',
      'foreman_frozen',
      'audit_ready',
      'audit_read_only_fix',
      'audit_escalated',
      'audit_frozen_blocked',
      'impl_pass',
      'impl_local_pass_only',
      'impl_human_decision',
      'impl_post_rework_closed',
    ] as const

    for (const scenario of scenarios) {
      const itemsEn = getNextExecutableCommands(scenario, { draftId, includeReview: true })
      expect(itemsEn.length, `scenario ${scenario} must emit at least one command`).toBeGreaterThan(0)
      const renderedEn = formatNextExecutableCommands(scenario, { draftId, includeReview: true })
      const renderedZh = formatNextExecutableCommands(scenario, { draftId, locale: 'zh', includeReview: true })

      for (const rendered of [renderedEn, renderedZh]) {
        expect(rendered).toContain('```text')
        expect(rendered).not.toContain('[--read-only]')
        expect(rendered).not.toContain('[--max-rounds')
      }
      expect(renderedEn).toMatch(/\[(?:Current session|Separate new session)\]/u)
      expect(renderedZh).toMatch(/\[(?:当前会话|独立新会话)\]/u)
    }

    // Default foreman_draft_ready emits exactly 2 audit commands (--max-rounds 3 and --read-only)
    const defaultAuditItems = getNextExecutableCommands('foreman_draft_ready', { draftId })
      .filter(item => item.command.startsWith('/ve run audit '))
    expect(defaultAuditItems.map(item => item.command)).toEqual([
      `/ve run audit ${draftId} --max-rounds 3`,
      `/ve run audit ${draftId} --read-only`,
    ])

    // Custom maxRounds: 2 updates the first command in place without adding a 3rd audit command
    const customAuditItems = getNextExecutableCommands('foreman_draft_ready', { draftId, maxRounds: 2 })
      .filter(item => item.command.startsWith('/ve run audit '))
    expect(customAuditItems.map(item => item.command)).toEqual([
      `/ve run audit ${draftId} --max-rounds 2`,
      `/ve run audit ${draftId} --read-only`,
    ])

    // Invalid maxRounds safely fall back to 3
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      const fallbackAuditItems = getNextExecutableCommands('foreman_draft_ready', { draftId, maxRounds: invalid })
        .filter(item => item.command.startsWith('/ve run audit '))
      expect(fallbackAuditItems.map(item => item.command)).toEqual([
        `/ve run audit ${draftId} --max-rounds 3`,
        `/ve run audit ${draftId} --read-only`,
      ])
    }

    const foremanReady = formatNextExecutableCommands('foreman_draft_ready', {
      draftId,
      includeReview: true,
      maxRounds: 2,
    })
    expect(foremanReady).toContain(`/ve run audit ${draftId} --max-rounds 2\n`)
    expect(foremanReady).toContain(`/ve run audit ${draftId} --read-only\n`)
    expect(foremanReady).not.toContain(`/ve run audit ${draftId}\n`)
    expect(foremanReady).toContain(`/ve check ${draftId}`)
    expect(foremanReady).toContain(`/ve resume ${draftId}`)
    expect(foremanReady).toContain(`/ve freeze ${draftId}`)
    expect(foremanReady).toContain('/ve review')

    // audit_read_only_fix and audit_escalated expand --max-rounds 3 by default
    const roFixAuditCmd = getNextExecutableCommands('audit_read_only_fix', { draftId })
      .find(item => item.command.startsWith('/ve run audit '))
    expect(roFixAuditCmd?.command).toBe(`/ve run audit ${draftId} --max-rounds 3`)
    const escalatedAuditCmd = getNextExecutableCommands('audit_escalated', { draftId })
      .find(item => item.command.startsWith('/ve run audit '))
    expect(escalatedAuditCmd?.command).toBe(`/ve run audit ${draftId} --max-rounds 3`)

    const auditReady = formatNextExecutableCommands('audit_ready', { draftId })
    expect(auditReady).toContain('[Current session]')
    expect(auditReady).toContain(`/ve freeze ${draftId}`)
    expect(auditReady).toContain('[Separate new session]')
    expect(auditReady).toContain(`/ve run impl ${draftId}`)
  })

  it('BUG_REPRO (f) & (g): Gate 3 enforces --max-rounds batch invariants while never letting historical v001 OPEN P1 or v002 READY block a new v003 draft', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'gate3 v3 semantics', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const draftDir = getDraftDir(repo, draft.draft_id)
    const v1Hash = draft.current_version_sha256

    // Round 1 on v001: revisable intermediate FIX_BEFORE_FREEZE with OPEN P1 (is_final_handoff: false)
    const r1: ExternalReviewRecord = {
      review_id: 'rev-b1-r1',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: v1Hash,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      audit_batch_id: 'batch-1',
      audit_mode: 'revisable',
      round: 1,
      max_rounds: 3,
      review_kind: 'dual_review',
      is_final_handoff: false,
      findings: [{
        finding_id: 'F-01',
        severity: 'P1',
        location: 'versions/v001.md:10',
        summary: 'Missing detail',
        evidence: 'code',
        suggestion: 'Add detail',
        status: 'OPEN',
        fixed_in_version: null,
        rationale: '',
      }],
    }
    await writeFile(join(draftDir, 'reviews', `${r1.review_id}.json`), JSON.stringify(r1, null, 2))

    // Revise to v002: historical v001 OPEN P1 + intermediate round must NOT deadlock v002
    const v2 = await resumeDraft(repo, draft.draft_id, {
      instruction: 'fix F-01',
      newContent: `${CLEAN_PROMPT}\n<!-- v2 -->\n`,
    })
    expect(v2.ok).toBe(true)
    if (!v2.ok) return
    const v2Hash = v2.state.current_version_sha256

    const checkV2BeforeFresh = await checkDraftGates(repo, draft.draft_id, { env })
    expect(checkV2BeforeFresh.ok).toBe(true)

    // Round 2 on v002: next-round dual review READY converges cleanly
    const r2: ExternalReviewRecord = {
      review_id: 'rev-b1-r2',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: v2Hash,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-1',
      audit_mode: 'revisable',
      round: 2,
      max_rounds: 3,
      review_kind: 'dual_review',
      stop_reason: 'converged_zero_defects',
      is_final_handoff: true,
      findings: [],
    }
    await writeFile(join(draftDir, 'reviews', `${r2.review_id}.json`), JSON.stringify(r2, null, 2))
    expect((await checkDraftGates(repo, draft.draft_id, { env })).ok).toBe(true)

    // Minor tweak produces v003 -> Gate 3 & freezeDraft still pass without requiring a new READY on v003
    const v3 = await resumeDraft(repo, draft.draft_id, {
      instruction: 'minor typo polish',
      newContent: `${CLEAN_PROMPT}\n<!-- v3 -->\n`,
    })
    expect(v3.ok).toBe(true)
    if (!v3.ok) return
    const v3Hash = v3.state.current_version_sha256
    expect((await checkDraftGates(repo, draft.draft_id, { env })).ok).toBe(true)

    // Anti-bypass: premature revisable FIX_BEFORE_FREEZE on current v003 omitting is_final_handoff MUST block
    const prematureV3: ExternalReviewRecord = {
      review_id: 'rev-b2-r1',
      draft_id: draft.draft_id,
      target_state: 'DRAFT',
      prompt_sha256: v3Hash,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      audit_batch_id: 'batch-2',
      audit_mode: 'revisable',
      round: 1,
      max_rounds: 3,
      review_kind: 'dual_review',
      findings: [],
    }
    const normalizedV3 = await readFile(join(draftDir, v3.state.current_version_file), 'utf8')
    const blockedPremature = evaluateFreezeGates(v3.state, normalizedV3, [r1, r2, prematureV3])
    expect(blockedPremature.ok).toBe(false)
    expect(blockedPremature.failures.some(f => f.includes('FIX_BEFORE_FREEZE at round 1 < max_rounds=3'))).toBe(true)

    // Freezing v003 without the invalid premature review succeeds
    const frozenV3 = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozenV3.ok).toBe(true)
  })

  it('BUG_REPRO (Stage 3 next-round dual review P1/P2): audit-lead /ve resume uses Separate new session, revisable Step 5 scopes next-round dual review to max_rounds >= 2, and loadFrozenDraftForRun rejects Windows drive-prefixed frozen_export_path', async () => {
    const { getNextExecutableCommands } = await import('../src/next-commands.ts')
    const draftId = '2026-12-08_2104_scope_check'
    for (const scenario of ['audit_read_only_fix', 'audit_escalated', 'audit_frozen_blocked'] as const) {
      const resumeCmd = getNextExecutableCommands(scenario, { draftId }).find(c => c.command.startsWith('/ve resume '))
      expect(resumeCmd, `${scenario} must include /ve resume`).toBeDefined()
      expect(resumeCmd?.sessionScope, `${scenario} /ve resume must use new session to avoid role conflict`).toBe('new')
    }

    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'stage3 rework prompt and drive check', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const auditPrompt = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 1 })
    expect(auditPrompt.ok).toBe(true)
    if (auditPrompt.ok) {
      expect(auditPrompt.content).toContain('when `max_rounds >= 2`, Audit Lead MUST dispatch two brand-new mutually disjoint strictly read-only reviewers')
    }

    // Tamper frozen_export_path with Windows drive prefix and verify loadFrozenDraftForRun rejects it
    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return
    const draftDir = getDraftDir(repo, draft.draft_id)
    const tamperedState = { ...frozen.state, frozen_export_path: 'C:/Windows/System32/evil.md' }
    await writeFile(join(draftDir, 'state.json'), JSON.stringify(tamperedState, null, 2), 'utf8')
    const driveBlocked = await loadFrozenDraftForRun(repo, draft.draft_id)
    expect(driveBlocked.ok).toBe(false)
    if (!driveBlocked.ok) {
      expect(driveBlocked.error).toContain('Absolute paths are forbidden')
    }
  })

  it('BUG_REPRO (Oracle 2, 3, 5): generateAuditPrompt defaults max_rounds=3, enforces startup Layer 2 gate + /tmp report link on both revisable and read-only paths, and injects Layer 2 budget warning without leaking Layer 1', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    await mkdir(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead'), { recursive: true })
    await writeFile(join(repo, '.memory', 've', 'lessons', '03-lessons.md'), `# Layer 1\n${'- repo:L-item detail '.repeat(1200)}\n`, 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead', 'lessons.md'), `# Audit\n${'A'.repeat(10440)}\n`, 'utf8')

    const draft = await createDraft(repo, 'oracle 2 3 5 audit prompt check', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    // 1. Default revisable audit prompt
    const revisable = await generateAuditPrompt(repo, draft.draft_id)
    expect(revisable.ok).toBe(true)
    if (!revisable.ok) return
    expect(revisable.maxRounds).toBe(3)
    expect(revisable.content).toContain('- max_rounds: `3`')
    expect(revisable.content).toContain('Startup mandatory Layer 2 lessons self-check & curation gate (STRICT)')
    expect(revisable.content).toContain('10 KiB')
    expect(revisable.content).toContain('Tool-call-level Pass 1 / Pass 2 physical separation (STRICT)')
    expect(revisable.content).toContain('Pass 3 mandatory bidirectional concurrent cross-examination (STRICT)')
    expect(revisable.content).toContain(`/tmp/ve-audit-report-${draft.draft_id}.md`)
    expect(revisable.content).toContain('NEVER use `file://`')
    expect(revisable.content).toContain('[Layer 2 audit-lead Lessons (.memory/ve/lessons/roles/audit-lead/lessons.md)]')
    expect(revisable.content).toContain('[Layer 2 audit-lead Lessons Budget Warning]')
    expect(revisable.content).not.toMatch(/before closure/iu)
    expect(revisable.content).not.toContain('CURATION REQUIRED')
    expect(revisable.content).not.toContain('CURATION RECOMMENDED')
    expect(revisable.content).toContain(`/ve run audit ${draft.draft_id} --max-rounds 3`)

    // Isolated Step 5c next-round dual review & Step 9c post-completion rework next-round dual review 2.22.0 assertions
    const step5cStart = revisable.content.indexOf('(c) While `round < max_rounds`')
    const step5cEnd = revisable.content.indexOf('(d) On intermediate rounds', step5cStart)
    expect(step5cStart).toBeGreaterThan(-1)
    expect(step5cEnd).toBeGreaterThan(step5cStart)
    const step5c = revisable.content.slice(step5cStart, step5cEnd)
    expect(step5c).toContain('tool-call-level physically separated Pass 1 / Pass 2 swapped-focus re-audit')
    expect(step5c).toContain('Pass 1 首次并发 `subagent` 仅含各自首轮单一 Focus、严禁合并/夹带/预告 Pass 2')
    expect(step5c).toContain('`wait_agent` 收齐双方 Pass 1 报告')
    expect(step5c).toContain('并发 `send_message` 下发 Pass 2 互换单一 Focus')
    expect(step5c).toContain('并发向 A/B 双向 `send_message` 互发对方完整发现清单交叉质询、严禁单向抽查')

    const step9cStart = revisable.content.indexOf('(c) On mutable drafts')
    const step9cEnd = revisable.content.indexOf('(d) Mandatory two-layer post-rework lessons', step9cStart)
    expect(step9cStart).toBeGreaterThan(-1)
    expect(step9cEnd).toBeGreaterThan(step9cStart)
    const step9c = revisable.content.slice(step9cStart, step9cEnd)
    expect(step9c).toContain('Pass 1 single-Focus `subagent` without Pass 2 preview')
    expect(step9c).toContain('`wait_agent` -> concurrent `send_message` Pass 2 swapped Focus')
    expect(step9c).toContain('Pass 3 bidirectional concurrent `send_message` to both A and B on any defect/disagreement, never one-sided spot-check')

    // 2. Read-only audit prompt with custom maxRounds=2 still recommends default --max-rounds 3 for revisable handoff
    const readOnly = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true, maxRounds: 2 })
    expect(readOnly.ok).toBe(true)
    if (!readOnly.ok) return
    expect(readOnly.maxRounds).toBe(2)
    expect(readOnly.content).toContain('- max_rounds: `2`')
    expect(readOnly.content).toContain('Startup mandatory Layer 2 lessons self-check & curation gate (STRICT)')
    expect(readOnly.content).toContain('10 KiB')
    expect(readOnly.content).toContain('Tool-call-level Pass 1 / Pass 2 physical separation (STRICT)')
    expect(readOnly.content).toContain('initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer\'s single Pass 1 Focus')
    expect(readOnly.content).toContain('first collect BOTH reviewers\' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms), THEN concurrently call `send_message` to the same 2 reviewers to dispatch Pass 2')
    expect(readOnly.content).toContain('Pass 3 mandatory bidirectional concurrent cross-examination for confirmed findings (STRICT)')
    expect(readOnly.content).toContain('concurrently call `send_message` to BOTH reviewer A and reviewer B')
    expect(readOnly.content).toContain('STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking')
    expect(readOnly.content).toContain(`/tmp/ve-audit-report-${draft.draft_id}.md`)
    expect(readOnly.content).toContain('NEVER use `file://`')
    expect(readOnly.content).toContain('[Layer 2 audit-lead Lessons (.memory/ve/lessons/roles/audit-lead/lessons.md)]')
    expect(readOnly.content).toContain('[Layer 2 audit-lead Lessons Budget Warning]')
    expect(readOnly.content).not.toMatch(/before closure/iu)
    expect(readOnly.content).not.toContain('CURATION REQUIRED')
    expect(readOnly.content).not.toContain('CURATION RECOMMENDED')
    expect(readOnly.content).toContain(`/ve run audit ${draft.draft_id} --max-rounds 3`)
  })

  it('BUG_REPRO (Oracle 8 & 10): generateAuditPrompt enforces no-self-investigation and read-only baseline pre-check with revisable Gate 2 open_blockers vs read-only Gate 3 OPEN P1 routing', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'oracle 8 and 10 baseline failure closure', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    // 1. Revisable audit prompt: Goal 6 + Goal 4 (safe read-only filtering, NOT_RUN_SIDE_EFFECT, Gate 2 open_blockers escalation)
    const revisable = await generateAuditPrompt(repo, draft.draft_id)
    expect(revisable.ok).toBe(true)
    if (!revisable.ok) return
    expect(revisable.content).toContain('Audit Team Lead MUST NEVER self-investigate root causes without delegating to subagents in either regular audit or rework phases')
    expect(revisable.content).toContain('pre-run non-mutating read-only baseline checks locked in the draft DoD')
    expect(revisable.content).toContain('does NOT violate anti-recursion')
    expect(revisable.content).toContain('NOT_RUN_SIDE_EFFECT')
    expect(revisable.content).toContain('NEVER write `state.json -> open_blockers` or halt to ask the user')
    expect(revisable.content).toContain('lock targeted-gate and explicit baseline-delta/exemption criteria')
    expect(revisable.content).toContain('For Gate 1 placeholder compliance, fill or remove every real template placeholder')
    expect(revisable.content).toContain('NEVER halt or write `open_blockers` to ask the user about whitelist/gate conflicts')
    expect(revisable.content).not.toContain('human_architecture_decision')
    expect(revisable.content).toContain('is_final_handoff: true')
    expect(revisable.content).not.toMatch(/before closure/iu)
    expect(revisable.content).not.toContain('CURATION REQUIRED')

    // 2. Read-only audit prompt: Goal 6 + Goal 4 (never edit state.json, OPEN P1 + read_only_report Gate 3 block)
    const readOnly = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(readOnly.ok).toBe(true)
    if (!readOnly.ok) return
    expect(readOnly.content).toContain('Audit Team Lead MUST NEVER self-investigate root causes without delegating to subagents in either regular audit or rework phases')
    expect(readOnly.content).toContain('pre-run non-mutating read-only baseline checks locked in the draft DoD')
    expect(readOnly.content).toContain('NOT_RUN_SIDE_EFFECT')
    expect(readOnly.content).toContain('`--read-only` mode MUST NEVER modify `state.json`')
    expect(readOnly.content).toContain('P1 (status: "OPEN")')
    expect(readOnly.content).toContain('stop_reason: "read_only_report"')
    expect(readOnly.content).toContain('Gate 3')
    expect(readOnly.content).not.toMatch(/before closure/iu)
    expect(readOnly.content).not.toContain('CURATION REQUIRED')

    // 3. Programmatic Gate 2 enforcement: out-of-whitelist baseline failure recorded in state.json -> open_blockers blocks /ve freeze
    const blockedState: DraftState = {
      ...draft,
      open_blockers: ['Out-of-whitelist pre-existing test failure in verify-type-equiv requires user decision'],
    }
    const gate2Blocked = evaluateFreezeGates(blockedState, CLEAN_PROMPT, [], draft.frozen_basis_hashes)
    expect(gate2Blocked.ok).toBe(false)
    expect(gate2Blocked.failures.some(f => f.includes('Gate 2 failed:') && f.includes('open blocker'))).toBe(true)
  })

  it('BUG_REPRO (Oracle 1, 2, 3, 4): parseFrozenExport, loadFrozenDraftForRun, and checkDraftGates/freezeDraft strip presentation wrappers consistently and unify VE_FROZEN_PROOF validation fail-closed', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()

    // 1. Standard draft with trailing design summary + embedded 3-backtick code block + inline & fenced VE_FROZEN_PROOF mentions
    const bodySentinel = 'VE_EXEC_BODY_SENTINEL_20261209'
    const summarySentinel = 'VE_DESIGN_SUMMARY_SENTINEL_20261209'
    const richDraftContent = [
      '# Rich Frozen Prompt Contract',
      '## 目标',
      `- ${bodySentinel}`,
      '- 行内反引号提及 `<!-- VE_FROZEN_PROOF:BEGIN -->` 与 `<!-- VE_FROZEN_PROOF:END -->` 应合法放行。',
      '```markdown',
      '<!-- VE_FROZEN_PROOF:BEGIN -->',
      '> Example fenced proof block inside body',
      '<!-- VE_FROZEN_PROOF:END -->',
      '```',
      '~~~markdown',
      '<!-- VE_FROZEN_PROOF:BEGIN -->',
      '> Example tilde-fenced proof block inside body',
      '<!-- VE_FROZEN_PROOF:END -->',
      '~~~',
      '## 非目标',
      '- 不修改磁盘导出格式',
      '## 写入白名单',
      '- packages/host/command-ve/src/drafts.ts',
      '## Oracle',
      '- executablePrompt 剥离展示外壳与尾部摘要',
      '## DoD',
      '- vitest 全绿',
      '',
      '---',
      '',
      '## 二、本版 Prompt 设计要点摘要',
      '',
      `- ${summarySentinel}`,
      '- 摘要内闭合代码块中的 `# not-a-heading` 允许保留：',
      '```sh',
      '# shell comment inside summary fence',
      '```',
      '',
    ].join('\n')

    const richDraft = await createDraft(repo, 'rich frozen export unwrap', {
      initialContent: richDraftContent,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    // checkDraftGates -> freezeDraft -> loadFrozenDraftForRun must all succeed consistently
    const checked = await checkDraftGates(repo, richDraft.draft_id, { env })
    expect(checked.ok).toBe(true)
    expect(checked.failures).toEqual([])

    const frozen = await freezeDraft(repo, richDraft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return

    // Disk export keeps presentation wrapper and summary tail
    const diskExport = await readFile(join(repo, frozen.exportPath), 'utf8')
    expect(diskExport).toContain('> 可直接复制使用的 Prompt')
    expect(diskExport).toContain('> 本版 Prompt 设计要点摘要')
    expect(diskExport).toContain(summarySentinel)

    // loadFrozenDraftForRun returns unwrapped executablePrompt (proof + body, no shell/fence/summary)
    const loaded = await loadFrozenDraftForRun(repo, richDraft.draft_id)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.executablePrompt.startsWith('<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toBe(true)
    expect(loaded.executablePrompt).toContain(bodySentinel)
    expect(loaded.executablePrompt).toContain('`<!-- VE_FROZEN_PROOF:BEGIN -->`')
    expect(loaded.executablePrompt).toContain('~~~markdown')
    expect(loaded.executablePrompt).not.toContain('可直接复制使用的 Prompt')
    expect(loaded.executablePrompt).not.toContain('````markdown')
    expect(loaded.executablePrompt).not.toContain('本版 Prompt 设计要点摘要')
    expect(loaded.executablePrompt).not.toContain(summarySentinel)
    expect(loaded.canonicalBody).toContain('`<!-- VE_FROZEN_PROOF:BEGIN -->`')
    expect(sha256Hex(loaded.canonicalBody)).toBe(loaded.state.final_prompt_sha256)

    // 2. Legacy ## wrapper, no-summary export, and legacy unwrapped export all yield clean executablePrompt
    const stateAbs = join(repo, '.memory', 've', 'drafts', richDraft.draft_id, 'state.json')
    const exportAbs = join(repo, frozen.exportPath)
    const baseState = JSON.parse(await readFile(stateAbs, 'utf8')) as DraftState

    const legacyHeadingExport = diskExport.replace('> 可直接复制使用的 Prompt', '## 可直接复制使用的 Prompt')
    await writeFile(exportAbs, legacyHeadingExport, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...baseState, frozen_export_sha256: sha256Hex(legacyHeadingExport) }, null, 2))
    const loadedLegacyHeading = await loadFrozenDraftForRun(repo, richDraft.draft_id)
    expect(loadedLegacyHeading.ok).toBe(true)
    if (loadedLegacyHeading.ok) {
      expect(loadedLegacyHeading.executablePrompt).toBe(loaded.executablePrompt)
      expect(loadedLegacyHeading.executablePrompt).not.toContain('## 可直接复制使用的 Prompt')
    }

    const noSummaryExport = formatFrozenExport(
      loaded.executablePrompt.slice(0, loaded.executablePrompt.indexOf('<!-- VE_FROZEN_PROOF:END -->') + '<!-- VE_FROZEN_PROOF:END -->'.length),
      loaded.canonicalBody,
    )
    await writeFile(exportAbs, noSummaryExport, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...baseState, frozen_export_sha256: sha256Hex(noSummaryExport) }, null, 2))
    const loadedNoSummary = await loadFrozenDraftForRun(repo, richDraft.draft_id)
    expect(loadedNoSummary.ok).toBe(true)
    if (loadedNoSummary.ok) {
      expect(loadedNoSummary.executablePrompt).toBe(loaded.executablePrompt)
    }

    const legacyUnwrappedExport = loaded.executablePrompt
    await writeFile(exportAbs, legacyUnwrappedExport, 'utf8')
    await writeFile(stateAbs, JSON.stringify({ ...baseState, frozen_export_sha256: sha256Hex(legacyUnwrappedExport) }, null, 2))
    const loadedUnwrapped = await loadFrozenDraftForRun(repo, richDraft.draft_id)
    expect(loadedUnwrapped.ok).toBe(true)
    if (loadedUnwrapped.ok) {
      expect(loadedUnwrapped.executablePrompt).toBe(loaded.executablePrompt)
    }

    // 3. Fail-Closed guards: prose VE_FROZEN_PROOF, unclosed fence injection, nested proof markers, invalid summary tail
    expect(findForbiddenFrozenProofMarkers('prose <!-- VE_FROZEN_PROOF:BEGIN --> here')).toHaveLength(1)
    expect(findForbiddenFrozenProofMarkers('prose <!-- VE_FROZEN_PROOF:END --> here')).toHaveLength(1)
    expect(findForbiddenFrozenProofMarkers('```md\n<!-- VE_FROZEN_PROOF:BEGIN -->\n')).toHaveLength(1)
    expect(findForbiddenFrozenProofMarkers('    ```\n<!-- VE_FROZEN_PROOF:BEGIN -->\n    ```')).toHaveLength(1)
    expect(findForbiddenFrozenProofMarkers('```md\n<!-- VE_FROZEN_PROOF:BEGIN -->\n```')).toHaveLength(0)

    expect(validateFrozenSummaryTail('').ok).toBe(false)
    expect(validateFrozenSummaryTail('- ok `<!-- VE_FROZEN_PROOF:BEGIN -->`').ok).toBe(false)
    expect(validateFrozenSummaryTail('- ok `<!-- VE_FROZEN_PROOF:END -->`').ok).toBe(false)
    expect(validateFrozenSummaryTail('```sh\n# unclosed fence\n# Top Heading\n').ok).toBe(false)
    expect(validateFrozenSummaryTail('```sh\n# closed fence comment\n```\n- ok\n').ok).toBe(true)

    const nestedProofRaw = [
      '<!-- VE_FROZEN_PROOF:BEGIN -->',
      '> **FROZEN_PROOF**',
      '<!-- VE_FROZEN_PROOF:BEGIN -->',
      '> nested',
      '<!-- VE_FROZEN_PROOF:END -->',
      '',
      '# Body',
    ].join('\n')
    const nestedParsed = parseFrozenExport(nestedProofRaw)
    expect(nestedParsed.ok).toBe(false)
    if (!nestedParsed.ok) {
      expect(nestedParsed.code).toBe('malformed_proof')
    }

    // Gate rejection for prose VE_FROZEN_PROOF and bad summary tail
    const proseMarkerDraft = await createDraft(repo, 'prose marker rejected', {
      initialContent: `${CLEAN_PROMPT}\n<!-- VE_FROZEN_PROOF:BEGIN -->\n`,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const proseCheck = await checkDraftGates(repo, proseMarkerDraft.draft_id, { env })
    expect(proseCheck.ok).toBe(false)
    expect(proseCheck.failures.some(f => f.includes('VE_FROZEN_PROOF'))).toBe(true)
    const proseFreeze = await freezeDraft(repo, proseMarkerDraft.draft_id, { env })
    expect(proseFreeze.ok).toBe(false)

    const badSummaryDraft = await createDraft(repo, 'bad summary rejected', {
      initialContent: `${CLEAN_PROMPT}\n---\n## 二、本版 Prompt 设计要点摘要\n\n- <!-- VE_FROZEN_PROOF:END -->\n`,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const badSummaryCheck = await checkDraftGates(repo, badSummaryDraft.draft_id, { env })
    expect(badSummaryCheck.ok).toBe(false)
    expect(badSummaryCheck.failures.some(f => f.includes('design summary'))).toBe(true)

    // Tampered export injecting duplicate VE_FROZEN_PROOF in prose (with recomputed frozen_export_sha256) fails closed
    const tamperedDupBody = `${loaded.canonicalBody}\n<!-- VE_FROZEN_PROOF:BEGIN -->\n> forged\n<!-- VE_FROZEN_PROOF:END -->\n`
    const tamperedDupExport = formatFrozenExport(
      formatFrozenProof({
        draftId: baseState.draft_id,
        taskSlug: baseState.task_slug,
        finalPromptPath: frozen.exportPath,
        finalPromptSha256: sha256Hex(tamperedDupBody),
        frozenAt: '2026-12-09T00:00:00.000Z',
      }),
      tamperedDupBody,
    )
    await writeFile(exportAbs, tamperedDupExport, 'utf8')
    await writeFile(
      stateAbs,
      JSON.stringify({
        ...baseState,
        final_prompt_sha256: sha256Hex(tamperedDupBody),
        frozen_export_sha256: sha256Hex(tamperedDupExport),
      }, null, 2),
    )
    const dupRes = await loadFrozenDraftForRun(repo, richDraft.draft_id)
    expect(dupRes.ok).toBe(false)
    if (!dupRes.ok) {
      expect(dupRes.error).toContain('stripFrozenProof')
    }
  })

  it('BUG_REPRO (Oracle 5): foreman_draft_ready places /ve run impl <draft_id> after /ve freeze and before /ve review as a standalone fenced code block', () => {
    const draftId = '2026-12-09_0900_standalone_impl'
    const enItems = getNextExecutableCommands('foreman_draft_ready', { draftId, includeReview: true, locale: 'en' })
    const freezeIdx = enItems.findIndex(item => item.command === `/ve freeze ${draftId}`)
    const implIdx = enItems.findIndex(item => item.command === `/ve run impl ${draftId}`)
    const reviewIdx = enItems.findIndex(item => item.command === '/ve review')

    expect(freezeIdx).toBeGreaterThanOrEqual(0)
    expect(implIdx).toBe(freezeIdx + 1)
    expect(reviewIdx).toBe(implIdx + 1)
    expect(enItems[implIdx]?.sessionScope).toBe('new')
    expect(enItems[implIdx]?.description).toContain('/ve freeze')

    const zhItems = getNextExecutableCommands('foreman_draft_ready', { draftId, includeReview: true, locale: 'zh' })
    const zhImpl = zhItems.find(item => item.command === `/ve run impl ${draftId}`)
    expect(zhImpl?.sessionScope).toBe('new')
    expect(zhImpl?.description).toContain('/ve freeze')

    const renderedEn = formatNextExecutableCommands('foreman_draft_ready', { draftId, includeReview: true, locale: 'en' })
    expect(renderedEn).toContain('[Separate new session]')
    expect(renderedEn).toContain(`\`\`\`text\n/ve run impl ${draftId}\n\`\`\``)

    const renderedZh = formatNextExecutableCommands('foreman_draft_ready', { draftId, includeReview: true, locale: 'zh' })
    expect(renderedZh).toContain('[独立新会话]')
    expect(renderedZh).toContain(`\`\`\`text\n/ve run impl ${draftId}\n\`\`\``)
  })

  it('BUG_REPRO & PRESERVATION (2.18.0 Oracle 1): resumeDraft detects drifted & status-only BASIS_STALE read-only, validates human basis_override_ack, and preserves BASIS_STALE on superseded frozen drafts', async () => {
    const ceiling = await mkdtemp(join(tmpdir(), 've-drafts-v218-oracle1-'))
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    tempDirs.push(ceiling)
    const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome, GIT_CEILING_DIRECTORIES: ceiling }
    await ensureSeeds(join(vehHome, 've'))

    const draft = await createDraft(repo, 'basis stale resume detection', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    // 1. FRESH draft -> basisStale: false, driftedBasisFiles: []
    const freshRes = await resumeDraft(repo, draft.draft_id, { env })
    expect(freshRes.ok).toBe(true)
    if (freshRes.ok) {
      expect(freshRes.basisStale).toBe(false)
      expect(freshRes.driftedBasisFiles).toEqual([])
      expect(Object.keys(freshRes.currentBasisHashes ?? {}).length).toBeGreaterThan(0)
    }

    // 2. Live basis hash drift -> basisStale: true without mutating state.json on disk
    const stateAbs = join(repo, '.memory/ve/drafts', draft.draft_id, 'state.json')
    const beforeStateRaw = await readFile(stateAbs, 'utf8')
    await writeFile(join(vehHome, 've', '01-prompt-spec.md'), '# Drifted 01-prompt-spec\n', 'utf8')
    const driftedHashes = await computeBasisHashes(repo, env)

    const driftedRes = await resumeDraft(repo, draft.draft_id, { env })
    expect(driftedRes.ok).toBe(true)
    if (driftedRes.ok) {
      expect(driftedRes.basisStale).toBe(true)
      expect(driftedRes.driftedBasisFiles).toContain('$VEH_HOME/ve/01-prompt-spec.md')
      expect(driftedRes.currentBasisHashes?.['$VEH_HOME/ve/01-prompt-spec.md']).toBe(driftedHashes['$VEH_HOME/ve/01-prompt-spec.md'])
    }
    const afterDriftedState = JSON.parse(await readFile(stateAbs, 'utf8')) as typeof draft
    const beforeDriftedState = JSON.parse(beforeStateRaw) as typeof draft
    expect(afterDriftedState.frozen_basis_hashes).toEqual(beforeDriftedState.frozen_basis_hashes)
    expect(afterDriftedState.basis_status).toBe('FRESH')
    expect(afterDriftedState.basis_override_ack).toBeNull()

    // 3. Valid human basis_override_ack matching live hashes clears basisStale; mismatched hashes stay stale
    await writeFile(
      stateAbs,
      JSON.stringify({
        ...afterDriftedState,
        basis_override_ack: {
          acknowledged: true,
          acknowledged_by: 'user',
          acknowledged_at: '2026-12-09T00:00:00.000Z',
          frozen_basis_hashes: afterDriftedState.frozen_basis_hashes,
          current_basis_hashes: { '$VEH_HOME/ve/01-prompt-spec.md': sha256Hex('stale-mismatch') },
        },
      }, null, 2),
      'utf8',
    )
    const mismatchedAckRes = await resumeDraft(repo, draft.draft_id, { env })
    expect(mismatchedAckRes.ok).toBe(true)
    if (mismatchedAckRes.ok) {
      expect(mismatchedAckRes.basisStale).toBe(true)
    }

    await writeFile(
      stateAbs,
      JSON.stringify({
        ...afterDriftedState,
        basis_override_ack: {
          acknowledged: true,
          acknowledged_by: 'user',
          acknowledged_at: '2026-12-09T00:00:00.000Z',
          frozen_basis_hashes: afterDriftedState.frozen_basis_hashes,
          current_basis_hashes: driftedHashes,
        },
      }, null, 2),
      'utf8',
    )
    const validAckRes = await resumeDraft(repo, draft.draft_id, { env })
    expect(validAckRes.ok).toBe(true)
    if (validAckRes.ok) {
      expect(validAckRes.basisStale).toBe(false)
      expect(validAckRes.driftedBasisFiles).toContain('$VEH_HOME/ve/01-prompt-spec.md')
    }

    // 4. Status-only BASIS_STALE (frozen_basis_hashes matches live hashes, basis_status: 'BASIS_STALE', ack: null)
    const statusOnlyDraft = await createDraft(repo, 'status only basis stale', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      basisStatus: 'BASIS_STALE',
      env,
    })
    const statusOnlyRes = await resumeDraft(repo, statusOnlyDraft.draft_id, { env })
    expect(statusOnlyRes.ok).toBe(true)
    if (statusOnlyRes.ok) {
      expect(statusOnlyRes.basisStale).toBe(true)
      expect(statusOnlyRes.driftedBasisFiles).toEqual([])
    }

    // 5. Superseding a FROZEN draft with status-only BASIS_STALE preserves basis_status: 'BASIS_STALE' (Gate 7 fail-closed)
    const frozenDraft = await createDraft(repo, 'frozen status only basis stale', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const freezeRes = await freezeDraft(repo, frozenDraft.draft_id, { env })
    expect(freezeRes.ok).toBe(true)
    const frozenStateAbs = join(repo, '.memory/ve/drafts', frozenDraft.draft_id, 'state.json')
    const frozenState = JSON.parse(await readFile(frozenStateAbs, 'utf8')) as typeof frozenDraft
    await writeFile(
      frozenStateAbs,
      JSON.stringify({ ...frozenState, basis_status: 'BASIS_STALE', basis_override_ack: null }, null, 2),
      'utf8',
    )

    const supersededRes = await resumeDraft(repo, frozenDraft.draft_id, { env })
    expect(supersededRes.ok).toBe(true)
    if (supersededRes.ok) {
      expect(supersededRes.supersededFrom).toBe(frozenDraft.draft_id)
      expect(supersededRes.state.basis_status).toBe('BASIS_STALE')
      expect(supersededRes.state.basis_override_ack).toBeNull()
      expect(supersededRes.basisStale).toBe(true)
      const gateCheck = await checkDraftGates(repo, supersededRes.state.draft_id, { env })
      expect(gateCheck.ok).toBe(false)
      expect(gateCheck.failures.some(f => f.includes('BASIS_STALE'))).toBe(true)
    }
  })

  it('BUG_REPRO & PRESERVATION (2.18.0 Oracles 2 & 3): audit prompts enforce wait_agent <= 45_000 ms loop, READY /ve freeze + /ve run impl, maxRounds forwarding, and zero [instruction] placeholders', async () => {
    const ceiling = await mkdtemp(join(tmpdir(), 've-drafts-v218-oracle23-'))
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    tempDirs.push(ceiling)
    const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome, GIT_CEILING_DIRECTORIES: ceiling }
    await ensureSeeds(join(vehHome, 've'))

    const draft = await createDraft(repo, 'audit prompt oracle 2 and 3', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const revisable = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 4 })
    expect(revisable.ok).toBe(true)
    if (revisable.ok) {
      expect(revisable.content).toContain('timeout_ms <= 45_000')
      expect(revisable.content).toContain('30_000')
      expect(revisable.content).toContain('{ timedOut: true }')
      expect(revisable.content).toContain(`\`\`\`text\n/ve freeze ${draft.draft_id}\n\`\`\``)
      expect(revisable.content).toContain(`\`\`\`text\n/ve run impl ${draft.draft_id}\n\`\`\``)
      expect(revisable.content).toContain(`/ve run audit ${draft.draft_id} --max-rounds 4`)
      expect(revisable.content).toContain(`\`\`\`text\n/ve resume ${draft.draft_id}\n\`\`\``)
      expect(revisable.content).not.toContain('[instruction]')
    }

    const readOnly = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(readOnly.ok).toBe(true)
    if (readOnly.ok) {
      expect(readOnly.content).toContain('timeout_ms <= 45_000')
      expect(readOnly.content).toContain('{ timedOut: true }')
      expect(readOnly.content).toContain(`\`\`\`text\n/ve freeze ${draft.draft_id}\n\`\`\``)
      expect(readOnly.content).toContain(`\`\`\`text\n/ve run impl ${draft.draft_id}\n\`\`\``)
      expect(readOnly.content).toContain(`/ve run audit ${draft.draft_id} --max-rounds 3`)
      const readOnlyHeaderAndCommands = readOnly.content.split('# 任务 Prompt 独立多角色深度审查模版')[0] ?? ''
      expect(readOnlyHeaderAndCommands).not.toContain('[instruction]')
    }
  })

  it('BUG_REPRO & PRESERVATION (2.19.0): terminal-round recheck-closed READY passes all 7 freeze gates, fake-green READY and P0/P1 DEFERRED remain blocked, and revisable prompt requires terminal READY + /ve freeze + /ve run impl', async () => {
    const ceiling = await mkdtemp(join(tmpdir(), 've-drafts-v219-terminal-'))
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    tempDirs.push(ceiling)
    const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome, GIT_CEILING_DIRECTORIES: ceiling }
    await ensureSeeds(join(vehHome, 've'))

    const draft = await createDraft(repo, 'terminal round recheck closed', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    // Prompt SSOT check
    const revisablePrompt = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 3 })
    expect(revisablePrompt.ok).toBe(true)
    if (revisablePrompt.ok) {
      expect(revisablePrompt.content).toContain('terminal_round_recheck_closed')
      expect(revisablePrompt.content).toContain('NEVER downgrade a closed terminal round to `FIX_BEFORE_FREEZE` / `max_rounds_reached`')
      expect(revisablePrompt.content).toContain(`\`\`\`text\n/ve freeze ${draft.draft_id}\n\`\`\``)
      expect(revisablePrompt.content).toContain(`\`\`\`text\n/ve run impl ${draft.draft_id}\n\`\`\``)
      expect(revisablePrompt.content).not.toMatch(/before closure/iu)
    }

    // Simulate v001 -> v002 -> v003 -> v004 across rounds 1, 2, 3 (max_rounds = 3)
    const draftDir = join(repo, '.memory', 've', 'drafts', draft.draft_id)
    const versionsDir = join(draftDir, 'versions')
    const v1Sha = draft.current_version_sha256
    const v2Content = normalizeDraftContent(`${CLEAN_PROMPT}\n- v2 fix\n`)
    const v3Content = normalizeDraftContent(`${CLEAN_PROMPT}\n- v3 fix\n`)
    const v4Content = normalizeDraftContent(`${CLEAN_PROMPT}\n- v4 terminal fix\n`)
    const v2Sha = sha256Hex(v2Content)
    const v4Sha = sha256Hex(v4Content)
    await writeFile(join(versionsDir, 'v002.md'), v2Content, 'utf8')
    await writeFile(join(versionsDir, 'v003.md'), v3Content, 'utf8')
    await writeFile(join(versionsDir, 'v004.md'), v4Content, 'utf8')
    await writeFile(
      join(draftDir, 'state.json'),
      JSON.stringify({
        ...draft,
        revision: 4,
        current_version_file: 'versions/v004.md',
        current_version_sha256: v4Sha,
      }, null, 2),
      'utf8',
    )
    const v2State = { current_version_sha256: v2Sha }
    const v3State = { revision: 3 }
    const v4State = { current_version_sha256: v4Sha }

    const reviewsDir = join(repo, '.memory', 've', 'drafts', draft.draft_id, 'reviews')
    await mkdir(reviewsDir, { recursive: true })

    await writeFile(
      join(reviewsDir, 'rev-20261210-0301-r1.json'),
      JSON.stringify({
        review_id: 'rev-20261210-0301-r1',
        draft_id: draft.draft_id,
        target_state: 'DRAFT',
        prompt_sha256: v1Sha,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        audit_batch_id: 'batch-term-e2e',
        audit_mode: 'revisable',
        round: 1,
        max_rounds: 3,
        review_kind: 'dual_review',
        is_final_handoff: false,
        findings: [
          {
            finding_id: 'F-01',
            severity: 'P1',
            location: 'versions/v001.md:1',
            summary: 'Round 1 issue',
            evidence: 'v001',
            suggestion: 'Fix in v002',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
        ],
      }, null, 2),
      'utf8',
    )

    await writeFile(
      join(reviewsDir, 'rev-20261210-0302-r2.json'),
      JSON.stringify({
        review_id: 'rev-20261210-0302-r2',
        draft_id: draft.draft_id,
        target_state: 'DRAFT',
        prompt_sha256: v2State.current_version_sha256,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        audit_batch_id: 'batch-term-e2e',
        audit_mode: 'revisable',
        round: 2,
        max_rounds: 3,
        review_kind: 'dual_review',
        is_final_handoff: false,
        findings: [
          {
            finding_id: 'F-02',
            severity: 'P1',
            location: 'versions/v002.md:1',
            summary: 'Round 2 issue',
            evidence: 'v002',
            suggestion: 'Fix in v003',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
        ],
      }, null, 2),
      'utf8',
    )

    // Terminal round 3: 2 findings found on v003, fixed into v004, re-reviewed CLOSED by original 2 reviewers
    const r3Path = join(reviewsDir, 'rev-20261210-0303-r3.json')
    await writeFile(
      r3Path,
      JSON.stringify({
        review_id: 'rev-20261210-0303-r3',
        draft_id: draft.draft_id,
        target_state: 'DRAFT',
        prompt_sha256: v4State.current_version_sha256,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-term-e2e',
        audit_mode: 'revisable',
        round: 3,
        max_rounds: 3,
        review_kind: 'dual_review',
        stop_reason: 'terminal_round_recheck_closed',
        is_final_handoff: true,
        findings: [
          {
            finding_id: 'F-03',
            severity: 'P1',
            location: 'versions/v003.md:1',
            summary: 'Terminal issue 1',
            evidence: 'v003',
            suggestion: 'Fix in v004',
            status: 'FIXED',
            fixed_in_version: 'versions/v004.md',
            rationale: 'Re-reviewed CLOSED by original 2 reviewers',
          },
          {
            finding_id: 'F-04',
            severity: 'P2',
            location: 'versions/v003.md:2',
            summary: 'Terminal issue 2',
            evidence: 'v003',
            suggestion: 'Fix in v004',
            status: 'FIXED',
            fixed_in_version: 'versions/v004.md',
            rationale: 'Re-reviewed CLOSED by original 2 reviewers',
          },
        ],
      }, null, 2),
      'utf8',
    )

    // All 7 freeze gates must pass
    const passCheck = await checkDraftGates(repo, draft.draft_id, { env })
    expect(passCheck.ok).toBe(true)
    expect(passCheck.failures).toEqual([])

    // PRESERVATION: P1 DEFERRED on current version READY is still blocked by Gate 3
    await writeFile(
      r3Path,
      JSON.stringify({
        review_id: 'rev-20261210-0303-r3',
        draft_id: draft.draft_id,
        target_state: 'DRAFT',
        prompt_sha256: v4State.current_version_sha256,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-term-e2e',
        audit_mode: 'revisable',
        round: 3,
        max_rounds: 3,
        review_kind: 'dual_review',
        stop_reason: 'terminal_round_recheck_closed',
        is_final_handoff: true,
        findings: [
          {
            finding_id: 'F-03',
            severity: 'P1',
            location: 'versions/v003.md:1',
            summary: 'Deferred P1',
            evidence: 'v003',
            suggestion: 'Must not defer P1',
            status: 'DEFERRED',
            fixed_in_version: null,
            rationale: 'Deferred P1 should still fail Gate 3',
          },
        ],
      }, null, 2),
      'utf8',
    )
    const deferredP1Check = await checkDraftGates(repo, draft.draft_id, { env })
    expect(deferredP1Check.ok).toBe(false)
    expect(deferredP1Check.failures.some(f => f.includes('Gate 3 failed'))).toBe(true)

    // BUG_REPRO: active OPEN P1 on current version READY is rejected by Gate 3 schema check
    await writeFile(
      r3Path,
      JSON.stringify({
        review_id: 'rev-20261210-0303-r3',
        draft_id: draft.draft_id,
        target_state: 'DRAFT',
        prompt_sha256: v4State.current_version_sha256,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-term-e2e',
        audit_mode: 'revisable',
        round: 3,
        max_rounds: 3,
        review_kind: 'dual_review',
        stop_reason: 'terminal_round_recheck_closed',
        is_final_handoff: true,
        findings: [
          {
            finding_id: 'F-03',
            severity: 'P1',
            location: 'versions/v003.md:1',
            summary: 'Open P1',
            evidence: 'v003',
            suggestion: 'Still open',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
        ],
      }, null, 2),
      'utf8',
    )
    const fakeGreenCheck = await checkDraftGates(repo, draft.draft_id, { env })
    expect(fakeGreenCheck.ok).toBe(false)
    expect(fakeGreenCheck.failures.some(f => f.includes('forbids active finding status "OPEN"'))).toBe(true)

    // Suppress unused variable warning for v3State
    expect(v3State.revision).toBe(3)
  })

  it('BUG_REPRO & PRESERVATION (Gate 1 precision): handles backslash escapes, inline ellipsis, bilateral numeric comparisons, HTML5/protocol tokens, and fail-closed unclosed fences', () => {
    // 1. Odd backslash escape passes; even backslash escape fails closed
    const oddEscaped = String.raw`Prose literal \<placeholder> and \<示例槽位> and \\\<escaped> are allowed.`
    expect(findUnresolvedPlaceholders(oddEscaped)).toEqual([])

    const evenEscaped = String.raw`Double backslash \\<placeholder> and \\\\<待定目标> remain blocked.`
    expect(findUnresolvedPlaceholders(evenEscaped).map(h => h.token)).toEqual(['<placeholder>', '<待定目标>'])

    // 2. Inline code literal ellipsis passes while real range/enum slots remain blocked
    const inlineEllipsis = 'Gate 1 error format is `Gate 1 failed: unresolved <...> placeholder remains in draft`.'
    expect(findUnresolvedPlaceholders(inlineEllipsis)).toEqual([])

    const inlineRangeSlots = 'Keep blocking `<00..04 / templates>`, `<1..5>`, and `<stage_1..stage_2>`.'
    expect(findUnresolvedPlaceholders(inlineRangeSlots).map(h => h.token)).toEqual([
      '<00..04 / templates>',
      '<1..5>',
      '<stage_1..stage_2>',
    ])

    // 3. Strict bilateral spaceless numeric comparisons pass (including Chinese connectors);
    //    numeric-looking placeholders and placeholder keywords remain fail-closed
    const bilateralComparisons = [
      '当 x<10 且 y>5 时触发告警，或在 a[0]<10.5 && b(1)>=-2 时回退。',
      '范围条件 count<100 或 limit>20 且 x<10 && todoList>0 合法，返回 Promise<UnresolvedPlaceholderHit> 也合法。',
    ].join('\n')
    expect(findUnresolvedPlaceholders(bilateralComparisons)).toEqual([])

    const blockedNumericLike = [
      '未定目标：<1. 未定目标>',
      '混入占位词：x<10 待定 y>5',
      '英文占位词：<100ms timeout placeholder>',
      '英文 TODO：x<10 TODO y>5',
      '英文 TBD：x<10 TBD y>5',
    ].join('\n')
    expect(findUnresolvedPlaceholders(blockedNumericLike).map(h => h.token)).toEqual([
      '<1. 未定目标>',
      '<10 待定 y>',
      '<100ms timeout placeholder>',
      '<10 TODO y>',
      '<10 TBD y>',
    ])

    // 4. Expanded safe HTML5 tags & high-specificity VE runtime protocol tokens pass;
    //    short ambiguous tokens (<N>, <n>, <ts>, <repo>) remain blocked
    const allowedTokens = [
      '<section><header><nav><main><article><aside><footer><form><label><input type="text"><button><select><option><textarea>',
      'Protocol vars: <review_id> <task_slug> <draft_dir>',
    ].join('\n')
    expect(findUnresolvedPlaceholders(allowedTokens)).toEqual([])

    const blockedShortTokens = 'Short tokens in prose: <N> <n> <ts> <repo>'
    expect(findUnresolvedPlaceholders(blockedShortTokens).map(h => h.token)).toEqual([
      '<N>',
      '<n>',
      '<ts>',
      '<repo>',
    ])

    // 5. Unclosed fenced code block fails closed (both standalone and inside legacy contract shell)
    const unclosedFence = [
      '```ts',
      'const example = 1',
      '<待定实现细节>',
    ].join('\n')
    expect(findUnresolvedPlaceholders(unclosedFence).map(h => h.token)).toEqual(['<待定实现细节>'])

    const legacyShellWithUnclosedInnerFence = [
      '## 一、Team Lead 执行任务契约',
      '````markdown',
      '正文内容',
      '```ts',
      '<壳内未闭合围栏后的待定槽位>',
      '````',
    ].join('\n')
    expect(findUnresolvedPlaceholders(legacyShellWithUnclosedInnerFence).map(h => h.token)).toEqual([
      '<壳内未闭合围栏后的待定槽位>',
    ])

    // I1-T3: Nested placeholder words inside generic type syntax are intercepted by Gate 1
    const nestedGenericPlaceholders = [
      'Type signature in prose: Array<Foo | TBD>',
      'Map type in prose: Record<string, TODO>',
      'Valid generic remains allowed: Promise<string>',
    ].join('\n')
    expect(findUnresolvedPlaceholders(nestedGenericPlaceholders).map(h => h.token)).toEqual([
      '<Foo | TBD>',
      '<string, TODO>',
    ])
  })

  it('VE 2.25.0: revisable and read-only audit startup gates enforce four-tier precedence, no self-signing peer review, and session-end Layer 2 lesson reporting', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'audit v225 startup gate check', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const revisable = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 3 })
    expect(revisable.ok).toBe(true)
    if (!revisable.ok) return
    expect(revisable.content).toContain('CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md')
    expect(revisable.content).toContain('NEVER self-sign `[同行同意]` or `[同行判定通过]`')
    expect(revisable.content).toContain('report every agreed/deleted Layer 2 lesson with rationale to the user at session end')
    const categoriesRe = new RegExp([
      'hardcoding[\\s\\S]{0,60}constants[\\s\\S]{0,60}magic numbers',
      '[\\s\\S]{0,60}AST any[\\s\\S]{0,60}network-environment assumptions',
    ].join(''), 'iu')
    expect(revisable.content).toMatch(categoriesRe)
    expect(revisable.content).toMatch(/unguided blind dual review with zero preset redlines, constraints, or hints/iu)
    expect(revisable.content).toMatch(/code correctness takes priority over existing-test compatibility/iu)
    expect(revisable.content).toMatch(/never let existing tests constrain or distort/iu)
    expect(revisable.content).toMatch(/evaluate the feasibility of updating existing tests/iu)
    expect(revisable.content).toContain('调用命令格式/参数校验类同步错误不触发提醒')

    const readOnly = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(readOnly.ok).toBe(true)
    if (!readOnly.ok) return
    expect(readOnly.content).toContain('CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md')
    expect(readOnly.content).toContain('NEVER self-sign `[同行同意]` or `[同行判定通过]`')
    expect(readOnly.content).toContain('report every agreed/deleted Layer 2 lesson with rationale to the user at session end')
    expect(readOnly.content).toMatch(categoriesRe)
    expect(readOnly.content).toMatch(/unguided blind dual review with zero preset redlines, constraints, or hints/iu)
    expect(readOnly.content).toMatch(/code correctness takes priority over existing-test compatibility/iu)
    expect(readOnly.content).toMatch(/never let existing tests constrain or distort/iu)
    expect(readOnly.content).toMatch(/evaluate the feasibility of updating existing tests/iu)
    expect(readOnly.content).toContain('调用命令格式/参数校验类同步错误不触发提醒')
  })

  it('VE 2.26.0 Problem C: passes through authoritative user intent & annotations in both audit modes, Fail-Soft reads malformed decisions.jsonl, blocks Gate 3 with blocking wording on user_intent_deviation, and migrates intent annotations on supersede', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const requirement = 'Original user requirement: keep full scope intact without silent narrowing'
    const draft = await createDraft(repo, requirement, {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const draftDir = getDraftDir(repo, draft.draft_id)
    await mkdir(join(draftDir, 'reviews'), { recursive: true })

    // 1) Fail-Soft readIntentAnnotations on malformed JSONL + valid decisions + reviews/*-intent-clarification.md
    await writeFile(
      join(draftDir, 'decisions.jsonl'),
      [
        '{not valid json',
        JSON.stringify({ id: 'dec-1', timestamp: '2026-12-14T10:00:00Z', category: 'intent_change', actor: 'foreman', summary: 'User approved adding dark mode' }),
        JSON.stringify({ id: 'dec-2', timestamp: '2026-12-14T10:05:00Z', category: 'other_note', actor: 'foreman', summary: 'Unrelated note' }),
      ].join('\n') + '\n',
      'utf8',
    )
    await writeFile(
      join(draftDir, 'reviews', 'rev-001-intent-clarification.md'),
      '# Intent Clarification\nUser clarified that dark mode is optional.\n',
      'utf8',
    )

    const annotations = await readIntentAnnotations(draftDir)
    expect(annotations.some(a => a.category === 'intent_change' && a.summary.includes('dark mode'))).toBe(true)
    expect(annotations.some(a => a.category === 'intent_clarification' && a.summary.includes('dark mode is optional'))).toBe(true)
    expect(annotations.some(a => a.summary.includes('Unrelated note'))).toBe(false)

    // 2) generateAuditPrompt (both revisable and --read-only) physically passes through requirement, sha256, and annotations
    const revisable = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 3 })
    expect(revisable.ok).toBe(true)
    if (!revisable.ok) return
    expect(revisable.content).toContain('[Authoritative User Intent & Prior Intent Annotations]')
    expect(revisable.content).toContain(requirement)
    expect(revisable.content).toContain(draft.requirement_sha256)
    expect(revisable.content).toContain('User approved adding dark mode')
    expect(revisable.content).toContain('user_intent_deviation')

    const readOnly = await generateAuditPrompt(repo, draft.draft_id, { readOnly: true })
    expect(readOnly.ok).toBe(true)
    if (!readOnly.ok) return
    expect(readOnly.content).toContain('[Authoritative User Intent & Prior Intent Annotations]')
    expect(readOnly.content).toContain(requirement)
    expect(readOnly.content).toContain(draft.requirement_sha256)
    expect(readOnly.content).toContain('reviews/<review_id>-intent-clarification.md')

    // 3) Gate 3 blocks user_intent_deviation with 'blocking ' wording
    await writeFile(
      join(draftDir, 'reviews', 'rev-intent-dev.json'),
      JSON.stringify({
        review_id: 'rev-intent-dev',
        draft_id: draft.draft_id,
        target_state: 'DRAFT',
        prompt_sha256: draft.current_version_sha256,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        audit_batch_id: 'batch-intent-dev',
        audit_mode: 'revisable',
        round: 1,
        max_rounds: 3,
        review_kind: 'dual_review',
        stop_reason: 'user_intent_deviation',
        is_final_handoff: true,
        findings: [
          {
            finding_id: 'F-INTENT-1',
            severity: 'P1',
            location: 'v001.md:1',
            summary: 'Unauthorized intent deviation',
            evidence: 'requirement mismatch',
            suggestion: 'Ask user',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
        ],
      }, null, 2),
      'utf8',
    )
    const gateCheck = await checkDraftGates(repo, draft.draft_id, { env })
    expect(gateCheck.ok).toBe(false)
    expect(gateCheck.failures.some(f => f.includes('user_intent_deviation') && f.includes('blocking '))).toBe(true)

    // Remove blocking review so we can freeze and test supersedeFrozenDraftUnlocked migration
    await rm(join(draftDir, 'reviews', 'rev-intent-dev.json'))
    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)

    const fixedNow = new Date('2026-12-14T15:00:00.000Z')
    const resumed = await resumeDraft(repo, draft.draft_id, { env, now: fixedNow })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) return
    expect(resumed.supersededFrom).toBe(draft.draft_id)
    const derivedDir = getDraftDir(repo, resumed.state.draft_id)
    const derivedDecisionsRaw = await readFile(join(derivedDir, 'decisions.jsonl'), 'utf8')
    expect(derivedDecisionsRaw).toContain('dec-1')
    expect(derivedDecisionsRaw).toContain('migrated-rev-001-intent-clarification.md')
    expect(derivedDecisionsRaw).toContain('2026-12-14T15:00:00.000Z')
    // Deterministic deduplication: exactly one migrated entry for rev-001-intent-clarification.md
    expect(derivedDecisionsRaw.split('migrated-rev-001-intent-clarification.md').length - 1).toBe(1)
  })

  it('uses a dynamic backtick fence when original_user_requirement contains triple backticks', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const requirementWithFence = [
      'Preserve fenced snippet verbatim:',
      '```ts',
      'const x = 1',
      '```',
    ].join('\n')
    const draft = await createDraft(repo, requirementWithFence, {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })

    const revisable = await generateAuditPrompt(repo, draft.draft_id, { maxRounds: 3 })
    expect(revisable.ok).toBe(true)
    if (!revisable.ok) return
    expect(revisable.content).toContain('````text\n' + requirementWithFence + '\n````')
  })

  it('PRESERVATION ([A-P2-1]): readIntentAnnotations and supersedeFrozenDraftUnlocked fail-soft on expected FS errors and rethrow unexpected errors', async () => {
    const repo = await makeRepo()
    const env = await makeIsolatedEnv()
    const draft = await createDraft(repo, 'fail-soft fs error handling', {
      initialContent: CLEAN_PROMPT,
      effectiveLessonsSha256: LESSONS_HASH,
      templateSha256: TEMPLATE_HASH,
      env,
    })
    const draftDir = getDraftDir(repo, draft.draft_id)

    // 1. Missing decisions.jsonl and reviews/ (ENOENT) -> Fail-Soft empty array
    await rm(join(draftDir, 'decisions.jsonl'), { force: true })
    await rm(join(draftDir, 'reviews'), { recursive: true, force: true })
    expect(await readIntentAnnotations(draftDir)).toEqual([])

    // 2. Passing a regular file as draftDir triggers ENOTDIR -> Fail-Soft empty array
    const regularFile = join(draftDir, 'state.json')
    expect(await readIntentAnnotations(regularFile)).toEqual([])

    // 3. Non-regular-file decisions.jsonl (directory) and symlink clarification file -> Fail-Soft skipped
    await mkdir(join(draftDir, 'decisions.jsonl'), { recursive: true })
    await mkdir(join(draftDir, 'reviews'), { recursive: true })
    await symlink(join(draftDir, 'state.json'), join(draftDir, 'reviews', 'rev-link-intent-clarification.md'))
    expect(await readIntentAnnotations(draftDir)).toEqual([])

    // 4. Unreadable decisions.jsonl (EACCES) -> Fail-Soft skipped (when not running as root)
    await rm(join(draftDir, 'decisions.jsonl'), { recursive: true, force: true })
    const unreadableFile = join(draftDir, 'decisions.jsonl')
    await writeFile(
      unreadableFile,
      `${JSON.stringify({ id: 'dec-unreadable', category: 'intent_change', summary: 'hidden' })}\n`,
      'utf8',
    )
    if (process.getuid?.() !== 0) {
      await chmod(unreadableFile, 0o000)
      try {
        expect(await readIntentAnnotations(draftDir)).toEqual([])
      } finally {
        await chmod(unreadableFile, 0o600)
      }
    }

    // 5. supersedeFrozenDraftUnlocked (via resumeDraft) remains Fail-Soft when decisions.jsonl is missing or non-regular
    await rm(unreadableFile, { force: true })
    await rm(join(draftDir, 'reviews', 'rev-link-intent-clarification.md'), { force: true })
    const frozen = await freezeDraft(repo, draft.draft_id, { env })
    expect(frozen.ok).toBe(true)
    await mkdir(join(draftDir, 'decisions.jsonl'), { recursive: true })
    const resumed = await resumeDraft(repo, draft.draft_id, { env })
    expect(resumed.ok).toBe(true)

    // 6. Unexpected non-FS error (e.g. ERR_INVALID_ARG_VALUE from NUL byte in path) MUST rethrow rather than being swallowed
    await expect(readIntentAnnotations(`${draftDir}\0unexpected`)).rejects.toThrow()
  })

  it('closeDraft: closes all 4 mutable statuses atomically preserving disk history, rejects all 3 terminal statuses & invalid/corrupt/mismatch/symlink with zero writes/locks, blocks downstream ops, and passes checkRepoArtifacts', async () => {
    const repo = await mkdtemp(join(tmpdir(), 've-close-draft-'))
    const vehHome = await mkdtemp(join(tmpdir(), 've-close-veh-'))
    tempDirs.push(repo, vehHome)
    const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: vehHome }

    // 1. All 4 mutable statuses transition cleanly to CLOSED preserving versions/reviews/decisions
    for (const mutableStatus of ['DRAFTING', 'WAITING_USER', 'EXTERNAL_REVIEW', 'READY_TO_FREEZE'] as const) {
      const draft = await createDraft(repo, `close ${mutableStatus}`, {
        draftId: `draft-${mutableStatus.toLowerCase()}`,
        basisHashes: { a: HASH_A },
        env,
      })
      const draftDir = getDraftDir(repo, draft.draft_id)
      const v1Before = await readFile(join(draftDir, 'versions/v001.md'), 'utf8')
      const stateMut: DraftState = { ...draft, status: mutableStatus }
      await writeFile(join(draftDir, 'state.json'), `${JSON.stringify(stateMut, null, 2)}\n`, 'utf8')
      const reviewBefore = `# External review for ${mutableStatus}\n`
      await writeFile(join(draftDir, 'reviews/r001-a.md'), reviewBefore, 'utf8')
      await writeFile(join(draftDir, 'decisions.jsonl'), '{"id":"d1"}\n', 'utf8')

      const closedAt = new Date('2026-12-14T12:00:00.000Z')
      const res = await closeDraft(repo, draft.draft_id, { now: closedAt })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.draftId).toBe(draft.draft_id)
        expect(res.previousStatus).toBe(mutableStatus)
        expect(res.state.status).toBe('CLOSED')
        expect(res.state.updated_at).toBe(closedAt.toISOString())
      }
      expect(await readFile(join(draftDir, 'versions/v001.md'), 'utf8')).toBe(v1Before)
      expect(await readFile(join(draftDir, 'reviews/r001-a.md'), 'utf8')).toBe(reviewBefore)
      expect(await readFile(join(draftDir, 'decisions.jsonl'), 'utf8')).toBe('{"id":"d1"}\n')
      expect(existsSync(join(repo, '.memory/ve/prompts'))).toBe(false)
    }

    // Downstream commands reject CLOSED draft
    const closedId = 'draft-drafting'
    expect((await checkDraftGates(repo, closedId, { env })).ok).toBe(false)
    expect((await freezeDraft(repo, closedId, { env })).ok).toBe(false)
    expect((await resumeDraft(repo, closedId, { env })).ok).toBe(false)
    expect((await generateAuditPrompt(repo, closedId)).ok).toBe(false)
    expect((await loadFrozenDraftForRun(repo, closedId)).ok).toBe(false)

    // checkRepoArtifacts passes with 0 issues on closed drafts
    const artCheck = await checkRepoArtifacts(repo)
    expect(artCheck.ok).toBe(true)
    expect(artCheck.issues).toEqual([])

    // 2. All 3 terminal statuses reject with zero writes and zero .draft.lock creation
    for (const terminalStatus of ['FROZEN', 'SUPERSEDED', 'CLOSED'] as const) {
      const draft = await createDraft(repo, `terminal ${terminalStatus}`, {
        draftId: `term-${terminalStatus.toLowerCase()}`,
        basisHashes: { a: HASH_A },
        env,
      })
      const draftDir = getDraftDir(repo, draft.draft_id)
      const lockPath = join(draftDir, '.draft.lock')
      await rm(lockPath, { force: true })
      const termState: DraftState = { ...draft, status: terminalStatus }
      const rawBefore = `${JSON.stringify(termState, null, 2)}\n`
      await writeFile(join(draftDir, 'state.json'), rawBefore, 'utf8')

      const res = await closeDraft(repo, draft.draft_id)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error).toContain(`already in terminal status ${terminalStatus}`)
      expect(existsSync(lockPath)).toBe(false)
      expect(await readFile(join(draftDir, 'state.json'), 'utf8')).toBe(rawBefore)
    }

    // 3. Invalid ID, missing draft, corrupt state.json, draft_id mismatch, symlink state.json -> zero writes / zero lock
    expect((await closeDraft(repo, '../escape')).ok).toBe(false)
    const missingDir = getDraftDir(repo, 'does-not-exist')
    expect((await closeDraft(repo, 'does-not-exist')).ok).toBe(false)
    expect(existsSync(missingDir)).toBe(false)

    const corruptDir = getDraftDir(repo, 'corrupt-draft')
    await mkdir(corruptDir, { recursive: true })
    await writeFile(join(corruptDir, 'state.json'), '{not-json', 'utf8')
    expect((await closeDraft(repo, 'corrupt-draft')).ok).toBe(false)
    expect(existsSync(join(corruptDir, '.draft.lock'))).toBe(false)

    const mismatchBase = await createDraft(repo, 'mismatch', { draftId: 'mismatch-draft', basisHashes: { a: HASH_A }, env })
    const mismatchDir = getDraftDir(repo, 'mismatch-draft')
    await rm(join(mismatchDir, '.draft.lock'), { force: true })
    await writeFile(join(mismatchDir, 'state.json'), `${JSON.stringify({ ...mismatchBase, draft_id: 'other-id' }, null, 2)}\n`, 'utf8')
    const mismatchRes = await closeDraft(repo, 'mismatch-draft')
    expect(mismatchRes.ok).toBe(false)
    if (!mismatchRes.ok) expect(mismatchRes.error).toContain('draft_id mismatch')
    expect(existsSync(join(mismatchDir, '.draft.lock'))).toBe(false)

    const symDir = getDraftDir(repo, 'symlink-draft')
    await mkdir(symDir, { recursive: true })
    await symlink(join(getDraftDir(repo, closedId), 'state.json'), join(symDir, 'state.json'))
    const symRes = await closeDraft(repo, 'symlink-draft')
    expect(symRes.ok).toBe(false)
    if (!symRes.ok) expect(symRes.error).toContain('Symlink')
    expect(existsSync(join(symDir, '.draft.lock'))).toBe(false)

    // Draft directory itself is a symlink pointing outside the repo -> fail-closed, zero writes, no lock
    const outsideDir = await mkdtemp(join(tmpdir(), 've-close-outside-'))
    tempDirs.push(outsideDir)
    const outsideStateRaw = `${JSON.stringify({ ...mismatchBase, draft_id: 'symlink-dir-draft', status: 'DRAFTING' }, null, 2)}\n`
    await writeFile(join(outsideDir, 'state.json'), outsideStateRaw, 'utf8')
    const symDraftDir = getDraftDir(repo, 'symlink-dir-draft')
    await symlink(outsideDir, symDraftDir)
    const symDirRes = await closeDraft(repo, 'symlink-dir-draft')
    expect(symDirRes.ok).toBe(false)
    if (!symDirRes.ok) expect(symDirRes.error).toContain('Symlink')
    expect(await readFile(join(outsideDir, 'state.json'), 'utf8')).toBe(outsideStateRaw)
    expect(existsSync(join(outsideDir, '.draft.lock'))).toBe(false)
  })
})
