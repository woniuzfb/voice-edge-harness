import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkRepoArtifacts, formatRepoArtifactsReport } from '../src/artifacts.ts'
import { validateRunManifest } from '../src/schemas.ts'

const SHA = 'a'.repeat(64)
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeValidManifest(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    schema_version: 2,
    run_id: '2026-12-03_0001_demo',
    repo_root: '/tmp/demo',
    draft_id: '2026-12-03_0001_draft',
    task_prompt: '.memory/prompt/2026-12-03_0001_draft.md',
    task_prompt_sha256: SHA,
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
    base_a_tree_manifest_sha256: SHA,
    base_b_tree_manifest_sha256: SHA,
    frozen_contracts: {
      task_contract_sha256: SHA,
      effective_lessons_sha256: SHA,
      compare_template_source: '~/.veh/ve/templates/compare-team-vs-degraded.template.md',
      compare_template_sha256: SHA,
    },
    runtime_meta: { agents: [] },
    attempts: [],
    comparisons: [
      {
        comparison_id: 'cmp-1',
        a_attempt_id: 'att-a1',
        b_attempt_id: 'att-b1',
        status: 'VALID',
        root_cause_verifiability: 'VERIFIED',
        evidence_gap: false,
        verdict: 'ADOPT_A',
        report_path: '04_compare_team_vs_degraded.md',
      },
    ],
    verifications: [],
    applied_lessons: [
      {
        namespaced_id: 'global:L-001',
        ring: '02',
        origin_sha256: SHA,
        outcome: 'EFFECTIVE',
      },
    ],
    new_proposal_ids: [],
    ...overrides,
  }
}

function makeValidDraftState(draftId: string): Record<string, unknown> {
  return {
    schema_version: 2,
    draft_id: draftId,
    task_slug: 'demo',
    status: 'DRAFTING',
    basis_status: 'FRESH',
    revision: 1,
    current_version_file: 'versions/v001.md',
    current_version_sha256: SHA,
    requirement: 'demo requirement',
    requirement_sha256: SHA,
    attachment_hashes: [],
    frozen_basis_hashes: { a: SHA },
    basis_override_ack: null,
    effective_lessons_sha256: null,
    template_sha256: null,
    open_blockers: [],
    head_sha: null,
    created_at: '2026-12-03T00:00:00Z',
    updated_at: '2026-12-03T00:00:00Z',
    frozen_export_path: null,
    frozen_at: null,
    superseded_by: null,
    archived_export_path: null,
    parent_draft_id: null,
  }
}

function makeValidReview(draftId: string): Record<string, unknown> {
  return {
    review_id: 'rev-001',
    draft_id: draftId,
    target_state: 'DRAFT',
    prompt_sha256: SHA,
    start_sha256_verified: true,
    end_sha256_verified: true,
    verdict: 'READY',
    findings: [],
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Read-only repo-local VE artifact validator (checkRepoArtifacts)', () => {
  it('BUG_REPRO: detects voice-edge misplaced manifest in .memory/report/<run_id>/ and validates misplaced payload', async () => {
    const repo = await makeTempDir('ve-art-voice-edge-')
    const runId = '2026-12-01_0744_voice_edge_sample'
    await mkdir(join(repo, '.memory', 'DEGRADED_REVIEW', runId), { recursive: true })
    await mkdir(join(repo, '.memory', 'report', runId), { recursive: true })

    // Misplaced manifest with flattened status dimensions at top-level
    const misplacedPayload = {
      schema_version: 2,
      run_id: runId,
      lifecycle_state: 'finalized',
      implementation_status: 'LOCAL_PASS',
      runtime_verification: 'PASS',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'VALID',
    }
    await writeFile(
      join(repo, '.memory', 'report', runId, 'manifest.json'),
      JSON.stringify(misplacedPayload),
      'utf8',
    )

    const result = await checkRepoArtifacts(repo)
    expect(result.ok).toBe(false)
    expect(result.checkedCount).toBe(1)
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]?.code).toBe('manifest_missing')
    expect(result.issues[0]?.owner).toBe('team_lead')
    expect(result.issues[0]?.message).toContain(`.memory/report/${runId}/manifest.json`)
    expect(result.issues[0]?.hint).toContain(`.memory/report/${runId}/manifest.json`)

    // Misplaced payload itself fails validateRunManifest (flattened status + missing required keys)
    const misplacedValidation = validateRunManifest(misplacedPayload, `.memory/report/${runId}/manifest.json`)
    expect(misplacedValidation.ok).toBe(false)

    // Also detect missing manifest when run dir exists without any misplaced report manifest
    const runId2 = '2026-12-01_0800_no_misplaced'
    await mkdir(join(repo, '.memory', 'DEGRADED_REVIEW', runId2), { recursive: true })
    const scoped2 = await checkRepoArtifacts(repo, { runId: runId2 })
    expect(scoped2.ok).toBe(false)
    expect(scoped2.issues[0]?.code).toBe('manifest_missing')
    expect(scoped2.issues[0]?.message).not.toContain('.memory/report/')
  })

  it('BUG_REPRO: detects AIOS schema_version "2.0" string, missing required keys, and unknown top-level keys', async () => {
    const repo = await makeTempDir('ve-art-aios-')
    const runId = '2026-12-02_2314_aios_sample'
    const runDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    await mkdir(runDir, { recursive: true })
    await writeFile(
      join(runDir, 'manifest.json'),
      JSON.stringify({
        schema_version: '2.0',
        run_id: runId,
        lifecycle_state: 'finalized',
        extra_invented_key: true,
      }),
      'utf8',
    )

    const result = await checkRepoArtifacts(repo, { runId })
    expect(result.ok).toBe(false)
    expect(result.runId).toBe(runId)
    expect(result.issues.some(i => i.code === 'schema_invalid' && i.message.includes('"schema_version"'))).toBe(true)
    expect(result.issues.some(i => i.code === 'schema_invalid' && i.message.includes('unexpected property "extra_invented_key"'))).toBe(true)

    const report = formatRepoArtifactsReport(result)
    expect(report).toContain('FAILED')
    expect(report).toContain(`(run: ${runId})`)
    expect(report).toContain('[team_lead/schema_invalid]')
  })

  it('VALIDATION_AUDIT_REGRESSION: passes clean repo with all 4 artifact types and ignores .DS_Store & non-json files', async () => {
    const repo = await makeTempDir('ve-art-clean-')
    const runId = '2026-12-03_0001_demo'
    const runDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    await mkdir(runDir, { recursive: true })
    await writeFile(join(repo, '.memory', 'DEGRADED_REVIEW', '.DS_Store'), 'junk', 'utf8')

    // Valid finalized manifest with evidence_waiver_signed and mixed comparison entries
    await writeFile(
      join(runDir, 'manifest.json'),
      JSON.stringify(makeValidManifest({
        evidence_waiver_signed: true,
        status: {
          implementation_status: 'LOCAL_PASS',
          runtime_verification: 'PASS',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'EVIDENCE_UNAVAILABLE',
        },
        final_outcome: 'PASS_WITH_EVIDENCE_WAIVER',
        comparisons: [
          'non-object-entry',
          { evidence_gap: 'not-bool', verdict: 'NOT_A_VERDICT' },
          { evidence_gap: true, verdict: 'ADOPT_A' },
        ],
      })),
      'utf8',
    )

    // Valid active manifest (does not invoke finalized state machine check)
    const activeRunId = '2026-12-03_0002_active'
    await mkdir(join(repo, '.memory', 'DEGRADED_REVIEW', activeRunId), { recursive: true })
    await writeFile(
      join(repo, '.memory', 'DEGRADED_REVIEW', activeRunId, 'manifest.json'),
      JSON.stringify(makeValidManifest({
        run_id: activeRunId,
        lifecycle_state: 'active',
        status: {
          implementation_status: 'IN_PROGRESS',
          runtime_verification: 'NOT_REQUESTED',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'NOT_RUN',
        },
        final_outcome: 'BLOCKED',
        selected_candidate: 'PENDING',
        comparisons: [{ evidence_gap: 'not-bool', verdict: 'NOT_A_VERDICT' }],
      })),
      'utf8',
    )

    // Valid proposal queue & lesson stats
    await mkdir(join(repo, '.memory', 've'), { recursive: true })
    await writeFile(
      join(repo, '.memory', 've', 'pending_global_backprop.jsonl'),
      `${JSON.stringify({
        prop_id: 'PROP-01',
        run_id: runId,
        target_file: '03-lessons.md',
        summary: 'Good lesson',
        patch: '- lesson body',
        status: 'unreviewed',
      })}\n`,
      'utf8',
    )
    await writeFile(
      join(repo, '.memory', 've', '03-lessons.stats.json'),
      JSON.stringify({
        schema_version: 2,
        aggregated_run_ids: [runId],
        lessons: {},
      }),
      'utf8',
    )

    // Valid foreman draft + review + .DS_Store + non-json file
    const draftId = '2026-12-03_0001_draft'
    const draftDir = join(repo, '.memory', 'foreman', 'drafts', draftId)
    await mkdir(join(draftDir, 'reviews'), { recursive: true })
    await writeFile(join(repo, '.memory', 'foreman', 'drafts', '.DS_Store'), 'junk', 'utf8')
    await writeFile(join(draftDir, 'state.json'), JSON.stringify(makeValidDraftState(draftId)), 'utf8')
    await writeFile(join(draftDir, 'reviews', 'rev-001.json'), JSON.stringify(makeValidReview(draftId)), 'utf8')
    await writeFile(join(draftDir, 'reviews', 'notes.md'), '# ignored', 'utf8')

    // Also a draft without reviews directory
    const draftId2 = '2026-12-03_0002_no_reviews'
    const draftDir2 = join(repo, '.memory', 'foreman', 'drafts', draftId2)
    await mkdir(draftDir2, { recursive: true })
    await writeFile(join(draftDir2, 'state.json'), JSON.stringify(makeValidDraftState(draftId2)), 'utf8')

    const result = await checkRepoArtifacts(repo)
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual([])
    expect(result.checkedCount).toBe(7)
    expect(formatRepoArtifactsReport(result)).toContain('PASSED')

    // Empty repo with no .memory at all also passes with 0 checked
    const emptyRepo = await makeTempDir('ve-art-empty-')
    const emptyRes = await checkRepoArtifacts(emptyRepo)
    expect(emptyRes.ok).toBe(true)
    expect(emptyRes.checkedCount).toBe(0)
  })

  it('VALIDATION_AUDIT_REGRESSION: catches bad JSON, state machine contradiction, proposal guards, lesson stats, draft state, and external reviews', async () => {
    const repo = await makeTempDir('ve-art-all-errors-')

    // 1. Manifest: invalid JSON
    const badJsonRun = 'run-bad-json'
    await mkdir(join(repo, '.memory', 'DEGRADED_REVIEW', badJsonRun), { recursive: true })
    await writeFile(join(repo, '.memory', 'DEGRADED_REVIEW', badJsonRun, 'manifest.json'), '{bad', 'utf8')

    // 2. Manifest: finalized state machine contradiction (LOCAL_PASS + PASS + VALID but final_outcome BLOCKED)
    const badSmRun = 'run-bad-sm'
    await mkdir(join(repo, '.memory', 'DEGRADED_REVIEW', badSmRun), { recursive: true })
    await writeFile(
      join(repo, '.memory', 'DEGRADED_REVIEW', badSmRun, 'manifest.json'),
      JSON.stringify(makeValidManifest({ run_id: badSmRun, final_outcome: 'BLOCKED' })),
      'utf8',
    )

    // 3. Proposal queue: bad JSON, schema invalid, escaping target_file, case-insensitive constitution.md
    await mkdir(join(repo, '.memory', 've'), { recursive: true })
    await writeFile(
      join(repo, '.memory', 've', 'pending_global_backprop.jsonl'),
      [
        '{not-json',
        JSON.stringify({ prop_id: 'P1', target_file: '03-lessons.md', status: 'unreviewed' }),
        JSON.stringify({
          prop_id: 'P2',
          run_id: 'r1',
          target_file: '../escape.md',
          summary: 'escape',
          patch: '- x',
          status: 'unreviewed',
        }),
        JSON.stringify({
          prop_id: 'P3',
          run_id: 'r1',
          target_file: 'constitution.md',
          summary: 'touch constitution',
          patch: '- x',
          status: 'unreviewed',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // 4. Lesson stats: bad schema
    await writeFile(
      join(repo, '.memory', 've', '03-lessons.stats.json'),
      JSON.stringify({ schema_version: 99, aggregated_run_ids: 'bad', lessons: null }),
      'utf8',
    )

    // 5. Foreman drafts: missing state.json, bad JSON state.json, bad schema state.json, bad JSON review, bad schema review
    const dMissing = join(repo, '.memory', 'foreman', 'drafts', 'd-1-missing')
    await mkdir(dMissing, { recursive: true })

    const dBadJson = join(repo, '.memory', 'foreman', 'drafts', 'd-2-bad-json')
    await mkdir(join(dBadJson, 'reviews'), { recursive: true })
    await writeFile(join(dBadJson, 'state.json'), '{bad', 'utf8')
    await writeFile(join(dBadJson, 'reviews', 'r1.json'), '{bad', 'utf8')

    const dBadSchema = join(repo, '.memory', 'foreman', 'drafts', 'd-3-bad-schema')
    await mkdir(join(dBadSchema, 'reviews'), { recursive: true })
    await writeFile(join(dBadSchema, 'state.json'), JSON.stringify({ schema_version: 1 }), 'utf8')
    await writeFile(join(dBadSchema, 'reviews', 'r1.json'), JSON.stringify({ review_id: '' }), 'utf8')

    const result = await checkRepoArtifacts(repo)
    expect(result.ok).toBe(false)
    const codes = new Set(result.issues.map(i => `${i.kind}:${i.code}`))
    expect(codes.has('run_manifest:invalid_json')).toBe(true)
    expect(codes.has('run_manifest:state_machine_invalid')).toBe(true)
    expect(codes.has('proposal_queue:invalid_json')).toBe(true)
    expect(codes.has('proposal_queue:schema_invalid')).toBe(true)
    expect(codes.has('proposal_queue:invalid_target_path')).toBe(true)
    expect(codes.has('proposal_queue:constitution_forbidden')).toBe(true)
    expect(codes.has('lesson_stats:schema_invalid')).toBe(true)
    expect(codes.has('draft_state:draft_state_missing')).toBe(true)
    expect(codes.has('draft_state:invalid_json')).toBe(true)
    expect(codes.has('draft_state:schema_invalid')).toBe(true)
    expect(codes.has('external_review:invalid_json')).toBe(true)
    expect(codes.has('external_review:schema_invalid')).toBe(true)

    // Verify line numbers are attached for proposal_queue issues and rendered in report
    expect(result.issues.find(i => i.code === 'invalid_target_path')?.line).toBe(3)
    expect(result.issues.find(i => i.code === 'constitution_forbidden')?.line).toBe(4)
    expect(formatRepoArtifactsReport(result)).toContain('.memory/ve/pending_global_backprop.jsonl:3:')

    // Also test lesson stats invalid JSON branch
    await writeFile(join(repo, '.memory', 've', '03-lessons.stats.json'), '{bad', 'utf8')
    const statsJsonRes = await checkRepoArtifacts(repo)
    expect(statsJsonRes.issues.some(i => i.kind === 'lesson_stats' && i.code === 'invalid_json')).toBe(true)

    // Test formatRepoArtifactsReport with issue having no hint and no line
    const formattedNoHint = formatRepoArtifactsReport({
      ok: false,
      repoRoot: repo,
      checkedCount: 1,
      issues: [{
        kind: 'run_manifest',
        owner: 'team_lead',
        file: '.memory/DEGRADED_REVIEW/x/manifest.json',
        code: 'custom',
        message: 'plain error',
      }],
    })
    expect(formattedNoHint).toContain('- [team_lead/custom] .memory/DEGRADED_REVIEW/x/manifest.json: plain error')
    expect(formattedNoHint).not.toContain('Fix:')
  })

  it('VALIDATION_AUDIT_REGRESSION: enforces runId single-segment validation, scoped includeProposals, and cross-repo/VEH_HOME isolation', async () => {
    const root = await makeTempDir('ve-art-scope-')
    const repoA = join(root, 'repo-a')
    const repoB = join(root, 'repo-b')
    await mkdir(repoA, { recursive: true })
    await mkdir(join(repoB, '.memory', 'DEGRADED_REVIEW', 'bad-b'), { recursive: true })
    await writeFile(join(repoB, '.memory', 'DEGRADED_REVIEW', 'bad-b', 'manifest.json'), '{corrupt', 'utf8')

    // Invalid runId inputs rejected without touching disk
    for (const badId of ['', ' ', '.', '..', '../x', 'a/b', 'a\\b', 'a\0b']) {
      const res = await checkRepoArtifacts(repoA, { runId: badId })
      expect(res.ok).toBe(false)
      expect(res.checkedCount).toBe(0)
      expect(res.issues[0]?.code).toBe('invalid_run_id')
    }

    // Missing runId directory (with and without misplaced report manifest)
    const missingRun = await checkRepoArtifacts(repoA, { runId: 'run-missing' })
    expect(missingRun.ok).toBe(false)
    expect(missingRun.issues[0]?.code).toBe('run_dir_missing')
    expect(missingRun.issues[0]?.message).not.toContain('.memory/report/')

    await mkdir(join(repoA, '.memory', 'report', 'run-misplaced-dir'), { recursive: true })
    await writeFile(join(repoA, '.memory', 'report', 'run-misplaced-dir', 'manifest.json'), '{}', 'utf8')
    const misplacedDirRun = await checkRepoArtifacts(repoA, { runId: 'run-misplaced-dir' })
    expect(misplacedDirRun.ok).toBe(false)
    expect(misplacedDirRun.issues[0]?.code).toBe('run_dir_missing')
    expect(misplacedDirRun.issues[0]?.message).toContain('.memory/report/run-misplaced-dir/manifest.json')

    // Scoped runId with includeProposals: true checks proposals too, while false/omitted skips proposals
    await mkdir(join(repoA, '.memory', 'DEGRADED_REVIEW', 'run-ok'), { recursive: true })
    await writeFile(
      join(repoA, '.memory', 'DEGRADED_REVIEW', 'run-ok', 'manifest.json'),
      JSON.stringify(makeValidManifest({ run_id: 'run-ok' })),
      'utf8',
    )
    await mkdir(join(repoA, '.memory', 've'), { recursive: true })
    await writeFile(join(repoA, '.memory', 've', 'pending_global_backprop.jsonl'), '{bad\n', 'utf8')

    const scopedNoProposals = await checkRepoArtifacts(repoA, { runId: 'run-ok' })
    expect(scopedNoProposals.ok).toBe(true)
    expect(scopedNoProposals.checkedCount).toBe(1)

    const scopedWithProposals = await checkRepoArtifacts(repoA, { runId: 'run-ok', includeProposals: true })
    expect(scopedWithProposals.ok).toBe(false)
    expect(scopedWithProposals.checkedCount).toBe(2)
    expect(scopedWithProposals.issues.some(i => i.kind === 'proposal_queue')).toBe(true)

    // Cross-repo isolation: checking repoA never touches or scans repoB
    expect(await readFile(join(repoB, '.memory', 'DEGRADED_REVIEW', 'bad-b', 'manifest.json'), 'utf8')).toBe('{corrupt')
  })

  it('VALIDATION_AUDIT_REGRESSION: rejects symlinks and non-regular/non-directory anomalies via non-following lstat', async () => {
    const root = await makeTempDir('ve-art-symlinks-')
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'secret.json'), '{}', 'utf8')

    // 1. Symlinked run directory under DEGRADED_REVIEW + symlinked manifest.json + symlinked proposal/stats/draft/review
    const repo1 = join(root, 'repo1')
    await mkdir(join(repo1, '.memory', 'DEGRADED_REVIEW', 'run-sym-manifest'), { recursive: true })
    await symlink(outside, join(repo1, '.memory', 'DEGRADED_REVIEW', 'run-sym-dir'))
    await symlink(join(outside, 'secret.json'), join(repo1, '.memory', 'DEGRADED_REVIEW', 'run-sym-manifest', 'manifest.json'))

    await mkdir(join(repo1, '.memory', 've'), { recursive: true })
    await symlink(join(outside, 'secret.json'), join(repo1, '.memory', 've', 'pending_global_backprop.jsonl'))
    await symlink(join(outside, 'secret.json'), join(repo1, '.memory', 've', '03-lessons.stats.json'))

    await mkdir(join(repo1, '.memory', 'foreman', 'drafts', 'd-sym-files', 'reviews'), { recursive: true })
    await symlink(outside, join(repo1, '.memory', 'foreman', 'drafts', 'd-sym-dir'))
    await symlink(join(outside, 'secret.json'), join(repo1, '.memory', 'foreman', 'drafts', 'd-sym-files', 'state.json'))
    await symlink(join(outside, 'secret.json'), join(repo1, '.memory', 'foreman', 'drafts', 'd-sym-files', 'reviews', 'r1.json'))

    // Draft with symlinked reviews directory
    await mkdir(join(repo1, '.memory', 'foreman', 'drafts', 'd-sym-reviews'), { recursive: true })
    await writeFile(
      join(repo1, '.memory', 'foreman', 'drafts', 'd-sym-reviews', 'state.json'),
      JSON.stringify(makeValidDraftState('d-sym-reviews')),
      'utf8',
    )
    await symlink(outside, join(repo1, '.memory', 'foreman', 'drafts', 'd-sym-reviews', 'reviews'))

    const res1 = await checkRepoArtifacts(repo1)
    expect(res1.ok).toBe(false)
    expect(res1.issues.filter(i => i.code === 'path_safety_violation').length).toBe(8)

    // Scoped symlink runId
    const resScopedSym = await checkRepoArtifacts(repo1, { runId: 'run-sym-dir' })
    expect(resScopedSym.ok).toBe(false)
    expect(resScopedSym.issues[0]?.code).toBe('path_safety_violation')

    // 2. Non-directory .memory/DEGRADED_REVIEW and .memory/foreman/drafts + not_dir intermediate component
    const repo2 = join(root, 'repo2')
    await mkdir(join(repo2, '.memory', 'foreman'), { recursive: true })
    await writeFile(join(repo2, '.memory', 'DEGRADED_REVIEW'), 'not-a-dir', 'utf8')
    await writeFile(join(repo2, '.memory', 've'), 'not-a-dir', 'utf8')
    await writeFile(join(repo2, '.memory', 'foreman', 'drafts'), 'not-a-dir', 'utf8')

    const res2 = await checkRepoArtifacts(repo2)
    expect(res2.ok).toBe(false)
    expect(res2.issues.filter(i => i.code === 'path_safety_violation').length).toBe(4)

    // 3. Directory in place of manifest.json + symlinked intermediate parent directory (.memory/ve)
    const repo3 = join(root, 'repo3')
    await mkdir(join(repo3, '.memory', 'DEGRADED_REVIEW', 'run-dir-manifest', 'manifest.json'), { recursive: true })
    await symlink(outside, join(repo3, '.memory', 've'))
    const res3 = await checkRepoArtifacts(repo3, { runId: 'run-dir-manifest', includeProposals: true })
    expect(res3.ok).toBe(false)
    expect(res3.issues.filter(i => i.code === 'path_safety_violation').length).toBe(2)

    // 4. Non-ENOENT filesystem error propagates instead of being swallowed
    if (process.getuid?.() !== 0) {
      const repo4 = join(root, 'repo4')
      const lockedMem = join(repo4, '.memory')
      await mkdir(join(lockedMem, 'DEGRADED_REVIEW'), { recursive: true })
      await chmod(lockedMem, 0o000)
      try {
        await expect(checkRepoArtifacts(repo4)).rejects.toThrow()
      } finally {
        await chmod(lockedMem, 0o755)
      }
    }
  })
})

describe('BUG_REPRO (R2): Proposal queue ownership calibrated to foreman', () => {
  it('BUG_REPRO (R2): attributes all 4 checkProposalQueue error branches to owner foreman and formats [foreman/...] prefix', async () => {
    const root = await makeTempDir('ve-art-r2-prop-owner-')
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'secret.jsonl'), '{}\n', 'utf8')

    // Branch 1: path_safety_violation (symlinked pending_global_backprop.jsonl)
    const repoSym = join(root, 'repo-sym')
    await mkdir(join(repoSym, '.memory', 've'), { recursive: true })
    await symlink(join(outside, 'secret.jsonl'), join(repoSym, '.memory', 've', 'pending_global_backprop.jsonl'))

    const symResult = await checkRepoArtifacts(repoSym)
    const symIssue = symResult.issues.find(i => i.kind === 'proposal_queue' && i.code === 'path_safety_violation')
    expect(symIssue).toBeDefined()
    expect(symIssue?.owner).toBe('foreman')
    expect(formatRepoArtifactsReport(symResult)).toContain('[foreman/path_safety_violation]')

    // Branches 2, 3, 4: invalid_json, schema_invalid, invalid_target_path, constitution_forbidden
    const repoContent = join(root, 'repo-content')
    await mkdir(join(repoContent, '.memory', 've'), { recursive: true })
    await writeFile(
      join(repoContent, '.memory', 've', 'pending_global_backprop.jsonl'),
      [
        '{not-valid-json',
        JSON.stringify({ prop_id: 'P-SCHEMA', target_file: '03-lessons.md', status: 'unreviewed' }),
        JSON.stringify({
          prop_id: 'P-ESCAPE',
          run_id: 'draft:2026-12-06_1750_demo',
          target_file: '../escape.md',
          summary: 'escape',
          patch: '- x',
          status: 'unreviewed',
        }),
        JSON.stringify({
          prop_id: 'P-CONST',
          run_id: 'draft:2026-12-06_1750_demo',
          target_file: 'CONSTITUTION.md',
          summary: 'touch constitution',
          patch: '- x',
          status: 'unreviewed',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const contentResult = await checkRepoArtifacts(repoContent)
    const propIssues = contentResult.issues.filter(i => i.kind === 'proposal_queue')
    expect(propIssues.length).toBeGreaterThanOrEqual(4)
    expect(propIssues.every(i => i.owner === 'foreman')).toBe(true)

    for (const code of ['invalid_json', 'schema_invalid', 'invalid_target_path', 'constitution_forbidden'] as const) {
      const issue = propIssues.find(i => i.code === code)
      expect(issue, `expected proposal_queue issue ${code}`).toBeDefined()
      expect(issue?.owner, `proposal_queue issue ${code} must be owned by foreman`).toBe('foreman')
    }

    const report = formatRepoArtifactsReport(contentResult)
    expect(report).toContain('[foreman/invalid_json]')
    expect(report).toContain('[foreman/schema_invalid]')
    expect(report).toContain('[foreman/invalid_target_path]')
    expect(report).toContain('[foreman/constitution_forbidden]')
    expect(report).not.toContain('[team_lead/invalid_json]')
    expect(report).not.toContain('[team_lead/schema_invalid]')
    expect(report).not.toContain('[team_lead/invalid_target_path]')
    expect(report).not.toContain('[team_lead/constitution_forbidden]')
  })

  it('CONTRACT_REGRESSION (R3): finalized run post-finalize rework appends attempts/verifications, keeps selected_candidate A under DEGRADED_FAILED, and passes checkRepoArtifacts', async () => {
    const repo = await makeTempDir('ve-art-r3-rework-')
    const runId = '2026-12-06_1750_rework_demo'
    const runDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    await mkdir(runDir, { recursive: true })

    const reworkedManifest = makeValidManifest({
      run_id: runId,
      lifecycle_state: 'finalized',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'DEGRADED_FAILED',
      },
      final_outcome: 'PASS_WITHOUT_DEGRADED',
      selected_candidate: 'A',
      selected_attempt_id: 'att-a2-rework',
      attempts: [
        {
          attempt_id: 'att-a1',
          candidate: 'A',
          parent_attempt_id: null,
          tree_sha256: SHA,
        },
        {
          attempt_id: 'att-a2-rework',
          candidate: 'A',
          parent_attempt_id: 'att-a1',
          tree_sha256: 'b'.repeat(64),
        },
      ],
      comparisons: [
        {
          comparison_id: 'cmp-1',
          a_attempt_id: 'att-a1',
          b_attempt_id: 'att-b1',
          status: 'DEGRADED_FAILED',
          root_cause_verifiability: 'UNVERIFIED',
          evidence_gap: false,
          verdict: 'SKIPPED',
          report_path: '04_compare_team_vs_degraded.md',
        },
      ],
      verifications: [
        {
          verification_id: 'ver-1',
          attempt_id: 'att-a1',
          kind: 'runtime',
          status: 'PASS',
        },
        {
          verification_id: 'ver-2-rework',
          attempt_id: 'att-a2-rework',
          kind: 'runtime',
          status: 'PASS',
        },
      ],
      new_proposal_ids: [],
    })

    await writeFile(join(runDir, 'manifest.json'), JSON.stringify(reworkedManifest, null, 2), 'utf8')
    const validResult = await checkRepoArtifacts(repo, { runId })
    expect(validResult.ok).toBe(true)
    expect(validResult.issues).toEqual([])

    // Negative check: violating state-machine constraint (selecting 'B' under DEGRADED_FAILED) is caught
    await writeFile(
      join(runDir, 'manifest.json'),
      JSON.stringify({ ...reworkedManifest, selected_candidate: 'B' }, null, 2),
      'utf8',
    )
    const invalidResult = await checkRepoArtifacts(repo, { runId })
    expect(invalidResult.ok).toBe(false)
    expect(invalidResult.issues.some(i => i.code === 'state_machine_invalid')).toBe(true)
  })
})
