import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkRepoArtifacts, formatRepoArtifactsReport, partitionArtifactIssuesForRole, TERMINAL_DRAFT_STATUSES } from '../src/artifacts.ts'
import { checkDraftGates } from '../src/drafts.ts'
import { validateRunManifest } from '../src/schemas.ts'
import { SEED_VERSION } from '../src/seeds.ts'
import { DRAFT_STATUSES } from '../src/validation-hints.ts'
import { buildVeRoleSystemPromptSection } from '../src/session-role.ts'
import { validateManifestTransition } from '../src/state-machine.ts'
import type { ArtifactValidationIssue, ManifestDualReviewRecord, ManifestTransitionInput, SubagentFailureGuard, WorkflowStageId } from '../src/types.ts'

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
    expect(result.issues[0]?.owner).toBe('impl-lead')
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
    expect(report).toContain('[impl-lead/schema_invalid]')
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
    expect(result.checkedCount).toBe(6)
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
    const badSmRes = await checkRepoArtifacts(repo, { runId: badSmRun })
    expect(badSmRes.ok).toBe(false)
    expect(badSmRes.issues.some(i => i.kind === 'run_manifest' && i.code === 'state_machine_invalid')).toBe(true)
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
        owner: 'impl-lead',
        file: '.memory/DEGRADED_REVIEW/x/manifest.json',
        code: 'custom',
        message: 'plain error',
      }],
    })
    expect(formattedNoHint).toContain('- [impl-lead/custom] .memory/DEGRADED_REVIEW/x/manifest.json: plain error')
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

    // 4. Non-ENOENT filesystem error (e.g. EACCES on chmod 0o000 .memory) fails closed with structured path_safety_violation
    if (process.getuid?.() !== 0) {
      const repo4 = join(root, 'repo4')
      const lockedMem = join(repo4, '.memory')
      await mkdir(join(lockedMem, 'DEGRADED_REVIEW'), { recursive: true })
      await chmod(lockedMem, 0o000)
      try {
        const res4 = await checkRepoArtifacts(repo4)
        expect(res4.ok).toBe(false)
        expect(res4.issues.length).toBeGreaterThan(0)
        expect(res4.issues.every(i => i.code === 'path_safety_violation')).toBe(true)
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
    expect(report).not.toContain('[impl-lead/invalid_json]')
    expect(report).not.toContain('[impl-lead/schema_invalid]')
    expect(report).not.toContain('[impl-lead/invalid_target_path]')
    expect(report).not.toContain('[impl-lead/constitution_forbidden]')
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

describe('BUG_REPRO & PRESERVATION (Layer 2 role_lessons): checkRepoArtifacts validates .memory/ve/roles/*', () => {
  it('accepts valid Layer 2 role directories (lessons.md and ARCHIVE.md both optional), ignores regular .DS_Store, and keeps legacy repos without roles/ at checkedCount 0', async () => {
    // Legacy repo with only Layer 1 03-lessons.md and no roles/ directory
    const legacyRepo = await makeTempDir('ve-art-role-legacy-')
    await mkdir(join(legacyRepo, '.memory', 've'), { recursive: true })
    await writeFile(join(legacyRepo, '.memory', 've', '03-lessons.md'), '# Layer 1\n', 'utf8')
    const legacyRes = await checkRepoArtifacts(legacyRepo)
    expect(legacyRes.ok).toBe(true)
    expect(legacyRes.checkedCount).toBe(0)
    expect(legacyRes.issues).toEqual([])

    // Repo with Layer 2 roles/: foreman has both files, impl-lead has only lessons.md, audit-lead has only ARCHIVE.md
    const repo = await makeTempDir('ve-art-role-valid-')
    await mkdir(join(repo, '.memory', 've', 'roles', 'foreman'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'roles', 'impl-lead'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'roles', 'audit-lead'), { recursive: true })
    await writeFile(join(repo, '.memory', 've', 'roles', '.DS_Store'), 'mac', 'utf8')
    await writeFile(join(repo, '.memory', 've', 'roles', 'foreman', '.DS_Store'), 'mac', 'utf8')
    await writeFile(join(repo, '.memory', 've', 'roles', 'foreman', 'lessons.md'), '# Foreman\n', 'utf8')
    await writeFile(join(repo, '.memory', 've', 'roles', 'foreman', 'ARCHIVE.md'), '# Foreman Archive\n', 'utf8')
    await writeFile(join(repo, '.memory', 've', 'roles', 'impl-lead', 'lessons.md'), '# Impl Lead\n', 'utf8')
    await writeFile(join(repo, '.memory', 've', 'roles', 'audit-lead', 'ARCHIVE.md'), '# Audit Lead Archive\n', 'utf8')

    const res = await checkRepoArtifacts(repo)
    expect(res.ok).toBe(true)
    expect(res.checkedCount).toBe(4)
    expect(res.issues).toEqual([])
  })

  it('rejects symlink/non-directory .memory/ve/roles, top-level anomalies, unknown roles, symlink .DS_Store, and role-dir anomalies with accurate owner mapping', async () => {
    const root = await makeTempDir('ve-art-role-bad-')
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'secret.md'), '# secret\n', 'utf8')

    // 1. .memory/ve/roles is a symlink
    const repoRolesSym = join(root, 'repo-roles-sym')
    await mkdir(join(repoRolesSym, '.memory', 've'), { recursive: true })
    await symlink(outside, join(repoRolesSym, '.memory', 've', 'roles'))
    const resRolesSym = await checkRepoArtifacts(repoRolesSym)
    expect(resRolesSym.ok).toBe(false)
    expect(resRolesSym.checkedCount).toBe(1)
    expect(resRolesSym.issues[0]).toMatchObject({
      kind: 'role_lessons',
      owner: 'foreman',
      file: '.memory/ve/roles',
      code: 'path_safety_violation',
    })

    // 2. .memory/ve/roles is a regular file
    const repoRolesFile = join(root, 'repo-roles-file')
    await mkdir(join(repoRolesFile, '.memory', 've'), { recursive: true })
    await writeFile(join(repoRolesFile, '.memory', 've', 'roles'), 'not-a-dir', 'utf8')
    const resRolesFile = await checkRepoArtifacts(repoRolesFile)
    expect(resRolesFile.ok).toBe(false)
    expect(resRolesFile.checkedCount).toBe(1)
    expect(resRolesFile.issues[0]).toMatchObject({
      kind: 'role_lessons',
      owner: 'foreman',
      file: '.memory/ve/roles',
      code: 'path_safety_violation',
    })

    // 3. Top-level symlink, top-level regular file, symlink .DS_Store, unknown/prototype-key role dirs, and per-role anomalies
    const repoAnomalies = join(root, 'repo-anomalies')
    await mkdir(join(repoAnomalies, '.memory', 've', 'roles', 'foreman', 'nested-dir'), { recursive: true })
    await mkdir(join(repoAnomalies, '.memory', 've', 'roles', 'impl-lead'), { recursive: true })
    await mkdir(join(repoAnomalies, '.memory', 've', 'roles', 'audit-lead'), { recursive: true })
    await mkdir(join(repoAnomalies, '.memory', 've', 'roles', 'rogue-role'), { recursive: true })
    await mkdir(join(repoAnomalies, '.memory', 've', 'roles', 'toString'), { recursive: true })
    await mkdir(join(repoAnomalies, '.memory', 've', 'roles', 'constructor'), { recursive: true })

    await symlink(join(outside, 'secret.md'), join(repoAnomalies, '.memory', 've', 'roles', '.DS_Store'))
    await symlink(outside, join(repoAnomalies, '.memory', 've', 'roles', 'sym-role'))
    await writeFile(join(repoAnomalies, '.memory', 've', 'roles', 'stray.md'), 'stray', 'utf8')

    await writeFile(join(repoAnomalies, '.memory', 've', 'roles', 'foreman', 'extra.md'), 'extra', 'utf8')
    await symlink(join(outside, 'secret.md'), join(repoAnomalies, '.memory', 've', 'roles', 'impl-lead', '.DS_Store'))
    await symlink(join(outside, 'secret.md'), join(repoAnomalies, '.memory', 've', 'roles', 'impl-lead', 'lessons.md'))
    await writeFile(join(repoAnomalies, '.memory', 've', 'roles', 'audit-lead', 'unexpected.txt'), 'bad', 'utf8')

    const resAnom = await checkRepoArtifacts(repoAnomalies)
    expect(resAnom.ok).toBe(false)
    expect(resAnom.checkedCount).toBe(11)

    const issues = resAnom.issues.filter(i => i.kind === 'role_lessons')
    expect(issues).toHaveLength(11)
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ owner: 'foreman', file: '.memory/ve/roles/.DS_Store', code: 'path_safety_violation' }),
      expect.objectContaining({ owner: 'foreman', file: '.memory/ve/roles/sym-role', code: 'path_safety_violation' }),
      expect.objectContaining({ owner: 'foreman', file: '.memory/ve/roles/stray.md', code: 'path_safety_violation' }),
      expect.objectContaining({ owner: 'foreman', file: '.memory/ve/roles/rogue-role', code: 'schema_invalid' }),
      expect.objectContaining({ owner: 'foreman', file: '.memory/ve/roles/toString', code: 'schema_invalid' }),
      expect.objectContaining({ owner: 'foreman', file: '.memory/ve/roles/constructor', code: 'schema_invalid' }),
      expect.objectContaining({ owner: 'foreman', file: '.memory/ve/roles/foreman/nested-dir', code: 'path_safety_violation' }),
      expect.objectContaining({ owner: 'foreman', file: '.memory/ve/roles/foreman/extra.md', code: 'schema_invalid' }),
      expect.objectContaining({ owner: 'impl-lead', file: '.memory/ve/roles/impl-lead/.DS_Store', code: 'path_safety_violation' }),
      expect.objectContaining({ owner: 'impl-lead', file: '.memory/ve/roles/impl-lead/lessons.md', code: 'path_safety_violation' }),
      expect.objectContaining({ owner: 'audit-lead', file: '.memory/ve/roles/audit-lead/unexpected.txt', code: 'schema_invalid' }),
    ]))

    // 4. Scoped runId check skips .memory/ve/roles/ and never mixes in role_lessons issues
    const scopedRunId = '2026-12-07_2209_scoped_run'
    const scopedRunDir = join(repoAnomalies, '.memory', 'DEGRADED_REVIEW', scopedRunId)
    await mkdir(scopedRunDir, { recursive: true })
    await writeFile(join(scopedRunDir, 'manifest.json'), JSON.stringify(makeValidManifest({ run_id: scopedRunId })), 'utf8')
    const scopedRes = await checkRepoArtifacts(repoAnomalies, { runId: scopedRunId })
    expect(scopedRes.ok).toBe(true)
    expect(scopedRes.checkedCount).toBe(1)
    expect(scopedRes.issues).toEqual([])
  })

  it('BUG_REPRO (Oracle 5): partitionArtifactIssuesForRole cleanly eliminates role_lessons ownership deadlocks across foreman, impl-lead, and audit-lead', () => {
    const mixedIssues: readonly ArtifactValidationIssue[] = [
      { kind: 'role_lessons', owner: 'foreman', file: '.memory/ve/roles/rogue-role', code: 'schema_invalid', message: 'unknown role dir' },
      { kind: 'role_lessons', owner: 'foreman', file: '.memory/ve/roles/foreman/extra.md', code: 'schema_invalid', message: 'foreman extra' },
      { kind: 'role_lessons', owner: 'impl-lead', file: '.memory/ve/roles/impl-lead/extra.md', code: 'schema_invalid', message: 'impl-lead extra' },
      { kind: 'role_lessons', owner: 'impl-lead', file: '.memory/ve/roles/impl-lead/lessons.md', code: 'path_safety_violation', message: 'impl-lead symlink' },
      { kind: 'role_lessons', owner: 'audit-lead', file: '.memory/ve/roles/audit-lead/extra.md', code: 'schema_invalid', message: 'audit-lead extra' },
      { kind: 'run_manifest', owner: 'impl-lead', file: '.memory/DEGRADED_REVIEW/r1/manifest.json', code: 'schema_invalid', message: 'bad manifest' },
      { kind: 'lesson_stats', owner: 'impl-lead', file: '.memory/ve/03-lessons.stats.json', code: 'invalid_json', message: 'bad stats' },
      { kind: 'proposal_queue', owner: 'foreman', file: '.memory/ve/pending_global_backprop.jsonl', code: 'invalid_json', message: 'bad prop' },
      { kind: 'draft_state', owner: 'foreman', file: '.memory/foreman/drafts/d1/state.json', code: 'schema_invalid', message: 'bad draft' },
      { kind: 'external_review', owner: 'audit-lead', file: '.memory/foreman/drafts/d1/reviews/r1.json', code: 'schema_invalid', message: 'bad review' },
    ]

    const foremanPart = partitionArtifactIssuesForRole(mixedIssues, 'foreman')
    expect(foremanPart.actionable.map(i => i.file)).toEqual([
      '.memory/ve/roles/rogue-role',
      '.memory/ve/roles/foreman/extra.md',
      '.memory/DEGRADED_REVIEW/r1/manifest.json',
      '.memory/ve/03-lessons.stats.json',
      '.memory/ve/pending_global_backprop.jsonl',
      '.memory/foreman/drafts/d1/state.json',
      '.memory/foreman/drafts/d1/reviews/r1.json',
    ])
    expect(foremanPart.deferredToOtherOwners.map(i => i.file)).toEqual([
      '.memory/ve/roles/impl-lead/extra.md',
      '.memory/ve/roles/impl-lead/lessons.md',
      '.memory/ve/roles/audit-lead/extra.md',
    ])

    const teamLeadPart = partitionArtifactIssuesForRole(mixedIssues, 'impl-lead')
    expect(teamLeadPart.actionable.map(i => i.file)).toEqual([
      '.memory/ve/roles/impl-lead/extra.md',
      '.memory/ve/roles/impl-lead/lessons.md',
      '.memory/DEGRADED_REVIEW/r1/manifest.json',
      '.memory/ve/03-lessons.stats.json',
      '.memory/ve/pending_global_backprop.jsonl',
    ])
    expect(teamLeadPart.actionable.some(i => i.kind === 'draft_state' || i.kind === 'external_review')).toBe(false)
    expect(teamLeadPart.deferredToOtherOwners.map(i => i.file)).toEqual([
      '.memory/ve/roles/rogue-role',
      '.memory/ve/roles/foreman/extra.md',
      '.memory/ve/roles/audit-lead/extra.md',
      '.memory/foreman/drafts/d1/state.json',
      '.memory/foreman/drafts/d1/reviews/r1.json',
    ])

    const auditLeadPart = partitionArtifactIssuesForRole(mixedIssues, 'audit-lead')
    expect(auditLeadPart.actionable.map(i => i.file)).toEqual([
      '.memory/ve/roles/audit-lead/extra.md',
      '.memory/foreman/drafts/d1/reviews/r1.json',
    ])
    expect(auditLeadPart.deferredToOtherOwners).toHaveLength(8)
  })
})

const SUBSTANTIVE_REPORT_BODY = [
  '# Substantive Verification Report',
  '',
  '## Scope and Evidence',
  'All whitelisted targets were verified against the frozen task contract and local gate commands.',
  'Line-level audit confirmed zero regressions across schema validation, state transitions, and artifact checks.',
  'Test execution passed cleanly with deterministic outputs and full dual-review closure recorded in manifest.json.',
  'Additional verification details confirm that all required artifacts satisfy minimum size and structural thresholds.',
].join('\n')

describe('BUG_REPRO (a)/(d)/(f): Stage gates, swapped-focus dual review, stray .bak detection, and audit batch checks', () => {
  async function writeNonEmpty(filePath: string, content = SUBSTANTIVE_REPORT_BODY): Promise<void> {
    await mkdir(join(filePath, '..'), { recursive: true })
    await writeFile(filePath, content, 'utf8')
  }

  function makeDualReview(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      review_round_id: 'dr-1',
      phase: 'milestone_a',
      round: 1,
      reviewer_a: 'rev-a',
      reviewer_b: 'rev-b',
      focus_a: 'arch',
      focus_b: 'security',
      mode: 'swapped_focus',
      swapped_focus_completed: true,
      small_scope_exemption: null,
      p0_count: 0,
      p1_count: 0,
      p2_count: 0,
      cross_exam_completed: false,
      report_ref: '.memory/report/run-stage/01_milestone_a_design.md',
      ...overrides,
    }
  }

  it('BUG_REPRO (a): rejects orphan stage without runId and invalid stage enum (omitting stage in result)', async () => {
    const repo = await makeTempDir('ve-art-stage-req-')

    const orphan = await checkRepoArtifacts(repo, { stage: 'stage_0' })
    expect(orphan.ok).toBe(false)
    expect(orphan.stage).toBe('stage_0')
    expect(orphan.issues[0]?.code).toBe('stage_gate_invalid_request')
    expect(formatRepoArtifactsReport(orphan)).toContain('stage: stage_0')

    const badEnum = await checkRepoArtifacts(repo, { runId: 'r1', stage: 'stage_bogus' as never })
    expect(badEnum.ok).toBe(false)
    expect(badEnum.stage).toBeUndefined()
    expect('stage' in badEnum).toBe(false)
    expect(badEnum.issues[0]?.code).toBe('stage_gate_invalid_request')
  })

  it('BUG_REPRO (a): enforces full 7-stage chain, swapped-focus, kind-phase binding, disk <=120 line check, disjoint blind review disjointness, stage_4 NOT_RUN vs DEGRADED_FAILED, and stratified terminal outcomes', async () => {
    const repo = await makeTempDir('ve-art-stage-full-')
    const runId = 'run-stage'
    const degradedDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    const reportDir = join(repo, '.memory', 'report', runId)
    await mkdir(degradedDir, { recursive: true })
    await mkdir(reportDir, { recursive: true })

    await writeNonEmpty(join(degradedDir, 'task_contract.frozen.md'))
    await writeNonEmpty(join(degradedDir, 'compare_protocol.frozen.md'))
    await writeNonEmpty(join(reportDir, '00_workflow_patch.md'))
    await writeNonEmpty(join(reportDir, '01_milestone_a_design.md'))
    await writeNonEmpty(join(reportDir, '02_team_pre_pass.md'))
    await writeNonEmpty(join(reportDir, '03_team_final_pass.md'))
    await writeNonEmpty(join(reportDir, '04_compare_team_vs_degraded.md'))
    await writeNonEmpty(join(reportDir, '06_finalize.md'))

    const fullValidManifest = {
      ...makeValidManifest({
        run_id: runId,
        lifecycle_state: 'finalized',
        final_outcome: 'PASS',
        selected_candidate: 'A',
        selected_attempt_id: 'att-a1',
        status: {
          implementation_status: 'LOCAL_PASS',
          runtime_verification: 'PASS',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'VALID',
        },
        attempts: [{
          attempt_id: 'att-a1',
          candidate: 'A',
          parent_attempt_id: null,
          tree_sha256: SHA,
          pre_pass_report: null,
          changes: [{ op: 'modify', path: 'src/a.ts', entry_type: 'file', mode: '0644', size_bytes: 10, sha256: SHA }],
        }],
        comparisons: [{ comparison_id: 'cmp-1', verdict: 'ADOPT_A', evidence_gap: false }],
      }),
      dual_reviews: [
        makeDualReview({ review_round_id: 'dr-m1', phase: 'milestone_a', report_ref: `.memory/report/${runId}/01_milestone_a_design.md` }),
        makeDualReview({ review_round_id: 'dr-s3-init', phase: 'stage_3', p1_count: 1, cross_exam_completed: true, report_ref: `.memory/report/${runId}/02_team_pre_pass.md` }),
        makeDualReview({ review_round_id: 'dr-s3-fp', phase: 'stage_3', round: 2, reviewer_a: 'rev-r2-a', reviewer_b: 'rev-r2-b', report_ref: `.memory/report/${runId}/02_team_pre_pass.md` }),
        makeDualReview({ review_round_id: 'dr-s4', phase: 'stage_4_compare', report_ref: `.memory/report/${runId}/04_compare_team_vs_degraded.md` }),
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-08T00:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-08T00:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-08T00:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-08T00:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-init', 'dr-s3-fp'] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-08T00:04:00Z', required_artifacts: [`.memory/report/${runId}/04_compare_team_vs_degraded.md`], dual_review_ids: ['dr-s4'] },
        { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-08T00:05:00Z', required_artifacts: [`.memory/report/${runId}/06_finalize.md`], dual_review_ids: [] },
      ],
    }
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify(fullValidManifest, null, 2), 'utf8')

    // Full chain passes for both explicit stage_6_finalize and automatic finalized check
    const passStage6 = await checkRepoArtifacts(repo, { runId, stage: 'stage_6_finalize' })
    expect(passStage6.ok).toBe(true)
    expect(passStage6.stage).toBe('stage_6_finalize')
    expect(formatRepoArtifactsReport(passStage6)).toContain(`(run: ${runId}, stage: stage_6_finalize)`)

    // Mutation 1: missing swapped_focus_completed -> dual_review_swap_missing
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
      ...fullValidManifest,
      dual_reviews: [
        makeDualReview({ review_round_id: 'dr-m1', phase: 'milestone_a', swapped_focus_completed: false, report_ref: `.memory/report/${runId}/01_milestone_a_design.md` }),
        ...fullValidManifest.dual_reviews.slice(1),
      ],
    }, null, 2), 'utf8')
    const swapMissing = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(swapMissing.ok).toBe(false)
    expect(swapMissing.issues.some(i => i.code === 'dual_review_swap_missing')).toBe(true)

    // Mutation 2: doc exemption with > 120 lines on disk & kind/phase mismatch -> small_scope_exemption_invalid
    const longDocRel = `.memory/report/${runId}/long_doc.md`
    await writeFile(join(repo, longDocRel), Array.from({ length: 125 }, (_, i) => `line ${i + 1}`).join('\n'), 'utf8')
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
      ...fullValidManifest,
      dual_reviews: [
        makeDualReview({
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          mode: 'small_scope_single_round',
          swapped_focus_completed: false,
          small_scope_exemption: {
            kind: 'doc',
            touches_arch_or_state_machine: false,
            touches_security_or_schema: false,
            target_doc_total_lines: 50,
            evidence_ref: longDocRel,
          },
          report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
        }),
        makeDualReview({
          review_round_id: 'dr-s3-init',
          phase: 'stage_3',
          mode: 'small_scope_single_round',
          swapped_focus_completed: false,
          small_scope_exemption: {
            kind: 'doc',
            touches_arch_or_state_machine: false,
            touches_security_or_schema: false,
            target_doc_total_lines: 10,
            evidence_ref: `.memory/report/${runId}/00_workflow_patch.md`,
          },
          report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
        }),
        ...fullValidManifest.dual_reviews.slice(2),
      ],
    }, null, 2), 'utf8')
    const badExempt = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(badExempt.ok).toBe(false)
    expect(badExempt.issues.filter(i => i.code === 'small_scope_exemption_invalid').length).toBeGreaterThanOrEqual(2)

    // Mutation 3: stage_4_compare rejects NOT_RUN, but DEGRADED_FAILED skips compare doc/comparisons/dual_review
    const passStatus = {
      implementation_status: 'LOCAL_PASS',
      runtime_verification: 'PASS',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'VALID',
    }
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
      ...fullValidManifest,
      lifecycle_state: 'active',
      status: { ...passStatus, comparison_status: 'NOT_RUN' },
    }, null, 2), 'utf8')
    const cmpNotRun = await checkRepoArtifacts(repo, { runId, stage: 'stage_4_compare' })
    expect(cmpNotRun.ok).toBe(false)
    expect(cmpNotRun.issues.some(i => i.code === 'stage_gate_compare_not_run')).toBe(true)

    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
      ...fullValidManifest,
      final_outcome: 'PASS_WITHOUT_DEGRADED',
      status: { ...passStatus, comparison_status: 'DEGRADED_FAILED' },
      comparisons: [],
      dual_reviews: fullValidManifest.dual_reviews.slice(0, 3),
      stage_gates: fullValidManifest.stage_gates.map(sg =>
        sg.stage === 'stage_4_compare' ? { ...sg, required_artifacts: [], dual_review_ids: [] } : sg,
      ),
    }, null, 2), 'utf8')
    expect((await checkRepoArtifacts(repo, { runId, stage: 'stage_4_compare' })).ok).toBe(true)

    // Mutation 4: BLOCKED terminal outcome rejects non-contiguous prefix (stage_0 + stage_2 skipping stage_1)
    await rm(join(reportDir, '03_team_final_pass.md'), { force: true })
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
      ...fullValidManifest,
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      status: { ...passStatus, implementation_status: 'BLOCKED', comparison_status: 'NOT_RUN' },
      dual_reviews: [],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-08T00:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_2_milestone_b', passed: false, checked_at: '2026-12-08T00:02:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
    }, null, 2), 'utf8')
    const blockedGap = await checkRepoArtifacts(repo, { runId, stage: 'stage_6_finalize' })
    expect(blockedGap.ok).toBe(false)
    expect(blockedGap.issues.some(i => i.code === 'stage_gate_non_contiguous_prefix')).toBe(true)

    // TEAM_MODE_REQUIRED passes without 06_finalize.md or downstream stages
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
      ...fullValidManifest,
      final_outcome: 'TEAM_MODE_REQUIRED',
      selected_candidate: 'PENDING',
      status: {
        implementation_status: 'TEAM_MODE_REQUIRED',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      comparisons: [],
      dual_reviews: [],
      stage_gates: [],
    }, null, 2), 'utf8')
    expect((await checkRepoArtifacts(repo, { runId, stage: 'stage_6_finalize' })).ok).toBe(true)
  })

  it('BUG_REPRO (d): detects stray .memory/ve/*.bak in unscoped full scan as repo_lessons owned by foreman and defers it for impl-lead/audit-lead', async () => {
    const repo = await makeTempDir('ve-art-bak-')
    await mkdir(join(repo, '.memory', 've'), { recursive: true })
    await writeFile(join(repo, '.memory', 've', '03-lessons.md.bak'), 'backup content\n', 'utf8')

    const fullScan = await checkRepoArtifacts(repo)
    expect(fullScan.ok).toBe(false)
    const bakIssue = fullScan.issues.find(i => i.code === 'stray_backup_file')
    expect(bakIssue).toBeDefined()
    expect(bakIssue?.kind).toBe('repo_lessons')
    expect(bakIssue?.owner).toBe('foreman')
    expect(bakIssue?.file).toBe('.memory/ve/03-lessons.md.bak')

    expect(partitionArtifactIssuesForRole(fullScan.issues, 'foreman').actionable).toContainEqual(bakIssue)
    expect(partitionArtifactIssuesForRole(fullScan.issues, 'impl-lead').deferredToOtherOwners).toContainEqual(bakIssue)
    expect(partitionArtifactIssuesForRole(fullScan.issues, 'audit-lead').deferredToOtherOwners).toContainEqual(bakIssue)
  })

  it('BUG_REPRO (Stage 3 disjoint blind review P2): rejects 0-line empty doc exemption evidence_ref and unbound stage_gates[].dual_review_ids', async () => {
    const repo = await makeTempDir('ve-art-p2-rework-')
    const runId = 'run-stage'
    const degradedDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    const reportDir = join(repo, '.memory', 'report', runId)
    await mkdir(degradedDir, { recursive: true })
    await mkdir(reportDir, { recursive: true })

    await writeNonEmpty(join(degradedDir, 'task_contract.frozen.md'))
    await writeNonEmpty(join(degradedDir, 'compare_protocol.frozen.md'))
    await writeNonEmpty(join(reportDir, '00_workflow_patch.md'))
    await writeNonEmpty(join(reportDir, '01_milestone_a_design.md'))
    const emptyDocRel = `.memory/report/${runId}/empty_doc.md`
    await writeFile(join(repo, emptyDocRel), '', 'utf8')

    // Case 1: 0-line empty doc as exemption evidence_ref -> small_scope_exemption_invalid
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
      ...makeValidManifest({ run_id: runId, lifecycle_state: 'active' }),
      dual_reviews: [
        makeDualReview({
          review_round_id: 'dr-m1-empty',
          phase: 'milestone_a',
          mode: 'small_scope_single_round',
          swapped_focus_completed: false,
          small_scope_exemption: {
            kind: 'doc',
            touches_arch_or_state_machine: false,
            touches_security_or_schema: false,
            target_doc_total_lines: 0,
            evidence_ref: emptyDocRel,
          },
          report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
        }),
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-08T00:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-08T00:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1-empty'] },
      ],
    }, null, 2), 'utf8')
    const emptyRes = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(emptyRes.ok).toBe(false)
    expect(emptyRes.issues.some(i => i.code === 'small_scope_exemption_invalid' && i.message.includes('0 lines'))).toBe(true)

    // Case 2: stage_gates["stage_1_milestone_a"].dual_review_ids is [] (does not bind dr-m1) -> stage_gate_dual_review_unbound
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
      ...makeValidManifest({ run_id: runId, lifecycle_state: 'active' }),
      dual_reviews: [
        makeDualReview({
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
        }),
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-08T00:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-08T00:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: [] },
      ],
    }, null, 2), 'utf8')
    const unboundRes = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(unboundRes.ok).toBe(false)
    expect(unboundRes.issues.some(i => i.code === 'stage_gate_dual_review_unbound')).toBe(true)
  })

  it('BUG_REPRO & PRESERVATION (Oracle 2, 3, 4): enforces stage_1_milestone_a <= 3 rounds, disjoint blind review disjointness, defect-driven disjoint blind review, round 3 closure without deadlock, and historical compatibility', async () => {
    const repo = await makeTempDir('ve-art-ma-cap-')
    const runId = 'run-ma-cap'
    const degradedDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    const reportDir = join(repo, '.memory', 'report', runId)
    await mkdir(degradedDir, { recursive: true })
    await mkdir(reportDir, { recursive: true })

    await writeNonEmpty(join(degradedDir, 'task_contract.frozen.md'))
    await writeNonEmpty(join(degradedDir, 'compare_protocol.frozen.md'))
    await writeNonEmpty(join(reportDir, '00_workflow_patch.md'))
    await writeNonEmpty(join(reportDir, '01_milestone_a_design.md'))
    const maReport = `.memory/report/${runId}/01_milestone_a_design.md`

    const writeMaManifest = async (
      dualReviews: readonly Record<string, unknown>[],
      boundIds: readonly string[],
    ): Promise<void> => {
      await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify({
        ...makeValidManifest({ run_id: runId, lifecycle_state: 'active' }),
        dual_reviews: dualReviews,
        stage_gates: [
          { stage: 'stage_0', passed: true, checked_at: '2026-12-08T00:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
          { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-08T00:01:00Z', required_artifacts: [maReport], dual_review_ids: boundIds },
        ],
      }, null, 2), 'utf8')
    }

    // 1. PRESERVATION (historical manifest): round 1 (0/0/0) + round 2 (removed legacy flag: true, 0/0/0, disjoint reviewers) -> PASS
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r1', phase: 'milestone_a', round: 1, reviewer_a: 'rev-a', reviewer_b: 'rev-b', report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r2-fp', phase: 'milestone_a', round: 2, reviewer_a: 'rev-c', reviewer_b: 'rev-d', report_ref: maReport }),
    ], ['dr-ma-r1', 'dr-ma-r2-fp'])
    expect((await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })).ok).toBe(true)

    // 2. BUG_REPRO (Oracle 2): round > 3 (round 4) -> FAIL with dual_review_invalid
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r1', phase: 'milestone_a', round: 1, reviewer_a: 'rev-a', reviewer_b: 'rev-b', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r2', phase: 'milestone_a', round: 2, reviewer_a: 'rev-c', reviewer_b: 'rev-d', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r3', phase: 'milestone_a', round: 3, reviewer_a: 'rev-e', reviewer_b: 'rev-f', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r4', phase: 'milestone_a', round: 4, reviewer_a: 'rev-g', reviewer_b: 'rev-h', report_ref: maReport }),
    ], ['dr-ma-r1', 'dr-ma-r2', 'dr-ma-r3', 'dr-ma-r4'])
    const r4Res = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(r4Res.ok).toBe(false)
    expect(r4Res.issues.some(i => i.code === 'dual_review_invalid' && i.message.includes('round 4'))).toBe(true)

    // 3. BUG_REPRO (Oracle 3): reviewer overlap (case-insensitive) -> FAIL (dual_review_reviewer_overlap)
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r1', phase: 'milestone_a', round: 1, reviewer_a: 'rev-a', reviewer_b: 'rev-b', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r2', phase: 'milestone_a', round: 2, reviewer_a: 'REV-A', reviewer_b: 'rev-d', report_ref: maReport }),
    ], ['dr-ma-r1', 'dr-ma-r2'])
    const overlapRes = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(overlapRes.ok).toBe(false)
    expect(overlapRes.issues.some(i => i.code === 'dual_review_reviewer_overlap')).toBe(true)

    // 4. BUG_REPRO (Oracle 4): round 1 with defects as final round -> FAIL (stage_gate_review_missing + stage_gate_defects_open)
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r1', phase: 'milestone_a', round: 1, reviewer_a: 'rev-a', reviewer_b: 'rev-b', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
    ], ['dr-ma-r1'])
    const r1DefectsRes = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(r1DefectsRes.ok).toBe(false)
    expect(r1DefectsRes.issues.some(i => i.code === 'stage_gate_review_missing')).toBe(true)
    expect(r1DefectsRes.issues.some(i => i.code === 'stage_gate_defects_open')).toBe(true)

    // 5. BUG_REPRO (Oracle 4): round 2 with defects as final round -> FAIL (stage_gate_review_missing + stage_gate_defects_open)
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r1', phase: 'milestone_a', round: 1, reviewer_a: 'rev-a', reviewer_b: 'rev-b', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r2', phase: 'milestone_a', round: 2, reviewer_a: 'rev-c', reviewer_b: 'rev-d', p2_count: 1, cross_exam_completed: true, report_ref: maReport }),
    ], ['dr-ma-r1', 'dr-ma-r2'])
    const r2DefectsRes = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(r2DefectsRes.ok).toBe(false)
    expect(r2DefectsRes.issues.some(i => i.code === 'stage_gate_review_missing')).toBe(true)
    expect(r2DefectsRes.issues.some(i => i.code === 'stage_gate_defects_open')).toBe(true)

    // 6. BUG_REPRO (Oracle 4): overlapping reviewer in round 2 masked by round 3 -> FAIL (dual_review_reviewer_overlap)
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r1', phase: 'milestone_a', round: 1, reviewer_a: 'rev-a', reviewer_b: 'rev-b', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r2', phase: 'milestone_a', round: 2, reviewer_a: 'rev-a', reviewer_b: 'rev-d', report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r3', phase: 'milestone_a', round: 3, reviewer_a: 'rev-e', reviewer_b: 'rev-f', report_ref: maReport }),
    ], ['dr-ma-r1', 'dr-ma-r2', 'dr-ma-r3'])
    const overlapR2Res = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(overlapR2Res.ok).toBe(false)
    expect(overlapR2Res.issues.some(i => i.code === 'dual_review_reviewer_overlap')).toBe(true)

    // 7. BUG_REPRO (Oracle 4): isolated round 3 without round 1/2 -> FAIL (stage_gate_dual_review_missing)
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r3', phase: 'milestone_a', round: 3, reviewer_a: 'rev-e', reviewer_b: 'rev-f', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
    ], ['dr-ma-r3'])
    const orphanR3Res = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(orphanR3Res.ok).toBe(false)
    expect(orphanR3Res.issues.some(i => i.code === 'stage_gate_dual_review_missing')).toBe(true)

    // 8. BUG_REPRO (Oracle 4): valid R1 -> R2 -> R3 with defects & cross_exam_completed: true -> PASS
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r1', phase: 'milestone_a', round: 1, reviewer_a: 'rev-a', reviewer_b: 'rev-b', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r2', phase: 'milestone_a', round: 2, reviewer_a: 'rev-c', reviewer_b: 'rev-d', p2_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r3', phase: 'milestone_a', round: 3, reviewer_a: 'rev-e', reviewer_b: 'rev-f', p2_count: 1, cross_exam_completed: true, report_ref: maReport }),
    ], ['dr-ma-r1', 'dr-ma-r2', 'dr-ma-r3'])
    const r3PassRes = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(r3PassRes.ok).toBe(true)

    // 9. BUG_REPRO (Oracle 4): round 3 with defects and cross_exam_completed: false -> FAIL
    await writeMaManifest([
      makeDualReview({ review_round_id: 'dr-ma-r1', phase: 'milestone_a', round: 1, reviewer_a: 'rev-a', reviewer_b: 'rev-b', p1_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r2', phase: 'milestone_a', round: 2, reviewer_a: 'rev-c', reviewer_b: 'rev-d', p2_count: 1, cross_exam_completed: true, report_ref: maReport }),
      makeDualReview({ review_round_id: 'dr-ma-r3', phase: 'milestone_a', round: 3, reviewer_a: 'rev-e', reviewer_b: 'rev-f', p2_count: 1, cross_exam_completed: false, report_ref: maReport }),
    ], ['dr-ma-r1', 'dr-ma-r2', 'dr-ma-r3'])
    const r3NoCrossExam = await checkRepoArtifacts(repo, { runId, stage: 'stage_1_milestone_a' })
    expect(r3NoCrossExam.ok).toBe(false)
    expect(r3NoCrossExam.issues.some(i => i.code === 'dual_review_cross_exam_missing')).toBe(true)
    expect(r3NoCrossExam.issues.some(i => i.code === 'stage_gate_defects_open')).toBe(true)
  })

  it('BUG_REPRO & PRESERVATION (2.19.0): checkRepoArtifacts accepts terminal_round_recheck_closed READY batches and flags fake-green READY or non-terminal misuse as audit-lead owned', async () => {
    const repo = await makeTempDir('ve-artifacts-v219-terminal-')
    const draftId = '2026-12-10_0310_term_artifact'
    const draftDir = join(repo, '.memory', 'foreman', 'drafts', draftId)
    const reviewsDir = join(draftDir, 'reviews')
    await mkdir(reviewsDir, { recursive: true })

    const sha1 = '1'.repeat(64)
    const sha2 = '2'.repeat(64)
    const sha3 = '3'.repeat(64)
    await writeFile(
      join(draftDir, 'state.json'),
      JSON.stringify({
        schema_version: 2,
        draft_id: draftId,
        task_slug: 'term_artifact',
        status: 'EXTERNAL_REVIEW',
        basis_status: 'FRESH',
        revision: 3,
        current_version_file: 'versions/v003.md',
        current_version_sha256: sha3,
        requirement: 'Test terminal round recheck closed in artifacts',
        requirement_sha256: SHA,
        attachment_hashes: [],
        frozen_basis_hashes: {},
        basis_override_ack: null,
        effective_lessons_sha256: SHA,
        template_sha256: SHA,
        open_blockers: [],
        head_sha: null,
        created_at: '2026-12-10T03:00:00.000Z',
        updated_at: '2026-12-10T03:10:00.000Z',
        frozen_export_path: null,
        frozen_at: null,
        superseded_by: null,
        archived_export_path: null,
        parent_draft_id: null,
      }, null, 2),
      'utf8',
    )

    // Round 1 (defects) -> Round 2 (terminal max_rounds=2, disjoint blind review, FIXED findings, READY + terminal_round_recheck_closed)
    await writeFile(
      join(reviewsDir, 'rev-20261210-0311-r1.json'),
      JSON.stringify({
        review_id: 'rev-20261210-0311-r1',
        draft_id: draftId,
        target_state: 'DRAFT',
        prompt_sha256: sha1,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        audit_batch_id: 'batch-art-2',
        audit_mode: 'revisable',
        round: 1,
        max_rounds: 2,
        review_kind: 'dual_review',
        is_final_handoff: false,
        findings: [
          {
            finding_id: 'F-01',
            severity: 'P1',
            location: 'versions/v001.md:1',
            summary: 'r1 defect',
            evidence: 'e1',
            suggestion: 's1',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
        ],
      }, null, 2),
      'utf8',
    )

    const r2Path = join(reviewsDir, 'rev-20261210-0312-r2.json')
    await writeFile(
      r2Path,
      JSON.stringify({
        review_id: 'rev-20261210-0312-r2',
        draft_id: draftId,
        target_state: 'DRAFT',
        prompt_sha256: sha3,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-art-2',
        audit_mode: 'revisable',
        round: 2,
        max_rounds: 2,
        review_kind: 'dual_review',
        stop_reason: 'terminal_round_recheck_closed',
        is_final_handoff: true,
        findings: [
          {
            finding_id: 'F-02',
            severity: 'P1',
            location: 'versions/v002.md:1',
            summary: 'r2 defect fixed',
            evidence: 'e2',
            suggestion: 's2',
            status: 'FIXED',
            fixed_in_version: 'versions/v003.md',
            rationale: 'Re-reviewed CLOSED',
          },
        ],
      }, null, 2),
      'utf8',
    )

    const validRes = await checkRepoArtifacts(repo)
    expect(validRes.ok).toBe(true)
    expect(validRes.issues).toEqual([])

    // Fake-green READY with OPEN finding must fail and be owned by audit-lead
    await writeFile(
      r2Path,
      JSON.stringify({
        review_id: 'rev-20261210-0312-r2',
        draft_id: draftId,
        target_state: 'DRAFT',
        prompt_sha256: sha2,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-art-2',
        audit_mode: 'revisable',
        round: 2,
        max_rounds: 2,
        review_kind: 'dual_review',
        stop_reason: 'terminal_round_recheck_closed',
        is_final_handoff: true,
        findings: [
          {
            finding_id: 'F-02',
            severity: 'P1',
            location: 'versions/v002.md:1',
            summary: 'r2 defect still open',
            evidence: 'e2',
            suggestion: 's2',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
        ],
      }, null, 2),
      'utf8',
    )

    const fakeGreenRes = await checkRepoArtifacts(repo)
    expect(fakeGreenRes.ok).toBe(false)
    const auditIssues = fakeGreenRes.issues.filter(i => i.owner === 'audit-lead')
    expect(auditIssues.some(i => i.message.includes('forbids active finding status "OPEN"'))).toBe(true)
  })
})

describe('dual_review_swap_missing and dual_review_cross_exam_missing 2.22.0 hints & v2 compatibility', () => {
  it('emits updated Pass 1/2/3 hints for missing swap and cross-examination while keeping historical v2 manifest compatibility', async () => {
    const repo = await makeTempDir('ve-artifacts-dual-review-hints-')
    const runId = '2026-12-12_0231_demo'
    const runDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    await mkdir(runDir, { recursive: true })
    const manifest = makeValidManifest({
      run_id: runId,
      dual_reviews: [
        {
          review_round_id: 'dr-s3-r1',
          phase: 'stage_3',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: false,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 1,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
        },
      ],
    })
    await writeFile(join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    const res = await checkRepoArtifacts(repo, { runId })
    const swapIssue = res.issues.find(i => i.code === 'dual_review_swap_missing')
    const crossIssue = res.issues.find(i => i.code === 'dual_review_cross_exam_missing')
    expect(swapIssue?.hint).toContain('Pass 1')
    expect(swapIssue?.hint).toContain('send_message')
    expect(crossIssue?.hint).toContain('bidirectional')
    expect(crossIssue?.hint).toContain('one-sided spot-check')
    expect(validateRunManifest(manifest, 'manifest.json').ok).toBe(true)

    // Historical v2 manifest omitting dual_reviews remains valid with zero dual_review_* issues
    const historicalRepo = await makeTempDir('ve-artifacts-v2-no-dual-reviews-')
    const historicalRunId = '2026-12-01_0900_legacy_v2'
    const historicalRunDir = join(historicalRepo, '.memory', 'DEGRADED_REVIEW', historicalRunId)
    await mkdir(historicalRunDir, { recursive: true })
    const { dual_reviews: _omittedDualReviews, ...historicalManifest } = makeValidManifest({ run_id: historicalRunId })
    await writeFile(join(historicalRunDir, 'manifest.json'), JSON.stringify(historicalManifest, null, 2), 'utf8')
    expect(validateRunManifest(historicalManifest, 'manifest.json').ok).toBe(true)
    const historicalRes = await checkRepoArtifacts(historicalRepo)
    expect(historicalRes.issues.filter(i => i.code.startsWith('dual_review_'))).toEqual([])
  })
})

describe('ADV-01 ~ ADV-12: Three-layer structured anti-bypass gates & preservation', () => {
  const substantive = SUBSTANTIVE_REPORT_BODY

  async function seedRunFiles(
    repo: string,
    runId: string,
    reportFiles: Record<string, string>,
    manifest: Record<string, unknown>,
  ): Promise<{ degradedDir: string; reportDir: string }> {
    const degradedDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    const reportDir = join(repo, '.memory', 'report', runId)
    await mkdir(degradedDir, { recursive: true })
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(degradedDir, 'task_contract.frozen.md'), substantive, 'utf8')
    await writeFile(join(degradedDir, 'compare_protocol.frozen.md'), substantive, 'utf8')
    for (const [name, content] of Object.entries(reportFiles)) {
      await writeFile(join(reportDir, name), content, 'utf8')
    }
    await writeFile(join(degradedDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    return { degradedDir, reportDir }
  }

  function makeTrippedGuard(haltedAtStage: WorkflowStageId): SubagentFailureGuard {
    return {
      consecutive_failures: 2,
      threshold: 2,
      tripped: true,
      halted_at_stage: haltedAtStage,
      progress_reported_to_user: true,
      last_error: 'subagent invocation failed twice consecutively',
      events: [
        { occurred_at: '2026-12-13T10:00:00Z', stage: haltedAtStage, agent_role: 'worker', tool_name: 'subagent', error_summary: 'timeout 1' },
        { occurred_at: '2026-12-13T10:01:00Z', stage: haltedAtStage, agent_role: 'worker', tool_name: 'subagent', error_summary: 'timeout 2' },
      ],
    }
  }

  type FullStageManifestOverrides = Partial<
    Omit<ManifestTransitionInput, 'attempts' | 'comparisons'> & {
      readonly dual_reviews?: readonly ManifestDualReviewRecord[]
      readonly attempts?: readonly (NonNullable<ManifestTransitionInput['attempts']>[number] & Record<string, unknown>)[]
      readonly comparisons?: readonly (ManifestTransitionInput['comparisons'][number] & Record<string, unknown>)[]
    }
  >

  function makeFullStageManifest(runId: string, overrides?: FullStageManifestOverrides) {
    return {
      schema_version: 2 as const,
      run_id: runId,
      repo_root: '/tmp/demo',
      draft_id: '2026-12-03_0001_draft',
      task_prompt: '.memory/prompt/2026-12-03_0001_draft.md',
      task_prompt_sha256: SHA,
      lifecycle_state: 'finalized' as const,
      status: {
        implementation_status: 'LOCAL_PASS' as const,
        runtime_verification: 'PASS' as const,
        ci_verification: 'NOT_REQUESTED' as const,
        comparison_status: 'VALID' as const,
      },
      final_outcome: 'PASS' as const,
      selected_candidate: 'A' as const,
      selected_attempt_id: 'att-a1' as string | null,
      base_head: 'deadbeef',
      stage0_tmp_dir: '/tmp/stage0',
      base_tree_hash_algorithm: 'sha256-sorted-relpath-type-mode-hash' as const,
      base_a_tree_manifest_sha256: SHA,
      base_b_tree_manifest_sha256: SHA,
      frozen_contracts: {
        task_contract_sha256: SHA,
        effective_lessons_sha256: SHA,
        compare_template_source: '~/.veh/ve/templates/compare-team-vs-degraded.template.md',
        compare_template_sha256: SHA,
      },
      runtime_meta: { agents: [] },
      attempts: [{
        attempt_id: 'att-a1',
        candidate: 'A' as const,
        parent_attempt_id: null,
        tree_sha256: SHA,
        pre_pass_report: null,
        changes: [{ op: 'modify', path: 'src/a.ts', entry_type: 'file', mode: '0644', size_bytes: 10, sha256: SHA }],
      }] as NonNullable<FullStageManifestOverrides['attempts']>,
      comparisons: [{
        comparison_id: 'cmp-1',
        verdict: 'ADOPT_A' as const,
        evidence_gap: false,
      }] as NonNullable<FullStageManifestOverrides['comparisons']>,
      verifications: [],
      applied_lessons: [
        {
          namespaced_id: 'global:L-001',
          ring: '02',
          origin_sha256: SHA,
          outcome: 'EFFECTIVE' as const,
        },
      ],
      new_proposal_ids: [] as readonly string[],
      dual_reviews: [
        {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
        },
        {
          review_round_id: 'dr-s3-fp',
          phase: 'stage_3',
          round: 1,
          reviewer_a: 'fresh-a',
          reviewer_b: 'fresh-b',
          focus_a: 'arch',
          focus_b: 'exec',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
        },
        {
          review_round_id: 'dr-s4',
          phase: 'stage_4_compare',
          round: 1,
          reviewer_a: 'cmp-a',
          reviewer_b: 'cmp-b',
          focus_a: 'd1-4',
          focus_b: 'd5-7',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runId}/04_compare_team_vs_degraded.md`,
        },
      ] as readonly ManifestDualReviewRecord[],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-fp'] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [`.memory/report/${runId}/04_compare_team_vs_degraded.md`], dual_review_ids: ['dr-s4'] },
        { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-13T10:05:00Z', required_artifacts: [`.memory/report/${runId}/06_finalize.md`], dual_review_ids: [] },
      ] as NonNullable<ManifestTransitionInput['stage_gates']>,
      ...overrides,
    }
  }

  it('ADV-01: blocks tripped subagent_failure_guard stage skip, halted stage passed=true, and forged downstream report', async () => {
    const repo = await makeTempDir('ve-adv-01-')
    const runId = '2026-12-13_1000_adv01'
    const guard = makeTrippedGuard('stage_2_milestone_b')
    const manifest = makeFullStageManifest(runId, {
      lifecycle_state: 'active',
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      subagent_failure_guard: guard,
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-fp'] },
      ],
    })
    await seedRunFiles(repo, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
    }, manifest)

    const tr = validateManifestTransition(manifest)
    expect(tr.valid).toBe(false)
    if (!tr.valid) {
      expect(tr.reason).toContain('SUBAGENT_FAILURE_HALT_STAGE_SKIP_FORBIDDEN')
    }

    const unscoped = await checkRepoArtifacts(repo)
    expect(unscoped.ok).toBe(false)
    expect(unscoped.issues.some(i => i.code === 'subagent_failure_halt_stage_skip')).toBe(true)
    expect(unscoped.issues.some(i => i.code === 'subagent_failure_halt_forged_report')).toBe(true)

    const scoped = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(scoped.ok).toBe(false)
    expect(scoped.issues.some(i => i.code === 'subagent_failure_halt_stage_skip')).toBe(true)
  })

  it('ADV-02: Layer 1 schema rejects tampered subagent_failure_guard internal invariants', () => {
    const base = makeValidManifest({ run_id: '2026-12-13_1000_adv02' })
    const tamperedFalse = validateRunManifest({
      ...base,
      subagent_failure_guard: {
        consecutive_failures: 2,
        threshold: 2,
        tripped: false,
        halted_at_stage: null,
        progress_reported_to_user: false,
        last_error: 'err',
        events: [],
      },
    }, 'manifest.json')
    expect(tamperedFalse.ok).toBe(false)
    if (!tamperedFalse.ok) {
      expect(tamperedFalse.errors.some(e => e.includes('field "tripped"'))).toBe(true)
    }

    const emptyEvents = validateRunManifest({
      ...base,
      subagent_failure_guard: {
        consecutive_failures: 2,
        threshold: 2,
        tripped: true,
        halted_at_stage: 'stage_2_milestone_b',
        progress_reported_to_user: true,
        last_error: 'err',
        events: [],
      },
    }, 'manifest.json')
    expect(emptyEvents.ok).toBe(false)
    if (!emptyEvents.ok) {
      expect(emptyEvents.errors.some(e => e.includes('field "events"'))).toBe(true)
    }

    const stageMismatch = validateRunManifest({
      ...base,
      subagent_failure_guard: {
        consecutive_failures: 2,
        threshold: 2,
        tripped: true,
        halted_at_stage: 'stage_3_pre_pass',
        progress_reported_to_user: true,
        last_error: 'err',
        events: [
          { occurred_at: '2026-12-13T10:00:00Z', stage: 'stage_1_milestone_a', agent_role: 'worker', tool_name: 'subagent', error_summary: 'e1' },
          { occurred_at: '2026-12-13T10:01:00Z', stage: 'stage_2_milestone_b', agent_role: 'worker', tool_name: 'subagent', error_summary: 'e2' },
        ],
      },
    }, 'manifest.json')
    expect(stageMismatch.ok).toBe(false)
    if (!stageMismatch.ok) {
      expect(stageMismatch.errors.some(e => e.includes('halted_at_stage'))).toBe(true)
    }
  })

  it('ADV-03: Layer 2 & Layer 3 block finalized outcomes while subagent_failure_guard.tripped === true (not truncated by Layer 1)', async () => {
    const repo = await makeTempDir('ve-adv-03-')
    const runId = '2026-12-13_1000_adv03'
    const guard = makeTrippedGuard('stage_2_milestone_b')
    for (const outcome of ['PASS', 'LOCAL_PASS_ONLY', 'FUSION_C_PASS', 'BLOCKED'] as const) {
      const manifest = makeFullStageManifest(runId, {
        lifecycle_state: 'finalized',
        final_outcome: outcome,
        subagent_failure_guard: guard,
      })
      expect(validateRunManifest(manifest, 'manifest.json').ok).toBe(true)
      const tr = validateManifestTransition(manifest)
      expect(tr.valid).toBe(false)
      if (!tr.valid) {
        expect(tr.reason).toContain('SUBAGENT_FAILURE_HALT_FINALIZE_FORBIDDEN')
      }
      await seedRunFiles(repo, runId, {
        '00_workflow_patch.md': substantive,
        '01_milestone_a_design.md': substantive,
        '02_team_pre_pass.md': substantive,
        '03_team_final_pass.md': substantive,
        '04_compare_team_vs_degraded.md': substantive,
        '06_finalize.md': substantive,
      }, manifest)
      const res = await checkRepoArtifacts(repo, { runId })
      expect(res.ok).toBe(false)
      expect(res.issues.some(i => i.code === 'subagent_failure_halt_finalize_forbidden')).toBe(true)
      expect(res.issues.some(i => i.code === 'schema_invalid')).toBe(false)

      const scoped = await checkRepoArtifacts(repo, { runId, stage: 'stage_6_finalize' })
      expect(scoped.ok).toBe(false)
      expect(scoped.issues.some(i => i.code === 'subagent_failure_halt_finalize_forbidden')).toBe(true)
      expect(scoped.issues.some(i => i.code === 'schema_invalid')).toBe(false)
    }
  })

  it('ADV-04: unconditional anti-deletion scan catches deleted subagent_failure_guard while ignoring closed fences/inline backticks and resisting unclosed/inline fences', async () => {
    const repo = await makeTempDir('ve-adv-04-')
    const runId = '2026-12-13_1000_adv04'
    const strippedManifest = makeValidManifest({
      run_id: runId,
      lifecycle_state: 'finalized',
      final_outcome: 'PASS',
      selected_candidate: 'A',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'VALID',
      },
      comparisons: [{ comparison_id: 'cmp-1', verdict: 'ADOPT_A', evidence_gap: false }],
    })
    // Case A: 00_subagent_halt_progress.md exists -> subagent_failure_halt_inconsistent
    await seedRunFiles(repo, runId, {
      '00_subagent_halt_progress.md': substantive,
      '06_finalize.md': substantive,
    }, strippedManifest)
    const resA = await checkRepoArtifacts(repo, { runId })
    expect(resA.ok).toBe(false)
    expect(resA.issues.some(i => i.code === 'subagent_failure_halt_inconsistent')).toBe(true)

    // Case B: standalone marker in report -> subagent_failure_halt_inconsistent
    await rm(join(repo, '.memory', 'report', runId, '00_subagent_halt_progress.md'), { force: true })
    await writeFile(
      join(repo, '.memory', 'report', runId, '06_finalize.md'),
      `${substantive}\n<!-- VE_SUBAGENT_HALT:TRIPPED -->\n`,
      'utf8',
    )
    const resB = await checkRepoArtifacts(repo, { runId })
    expect(resB.ok).toBe(false)
    expect(resB.issues.some(i => i.code === 'subagent_failure_halt_inconsistent')).toBe(true)

    // Case C: marker inside properly closed backtick/tilde fenced code blocks or inline backticks -> zero false positives
    await writeFile(
      join(repo, '.memory', 'report', runId, '06_finalize.md'),
      [
        substantive,
        'Discussing `<!-- VE_SUBAGENT_HALT:TRIPPED -->` inline in prose.',
        '```html',
        '<!-- VE_SUBAGENT_HALT:TRIPPED -->',
        '```',
        '~~~html',
        '<!-- VE_SUBAGENT_HALT:TRIPPED -->',
        '~~~',
      ].join('\n'),
      'utf8',
    )
    const resC = await checkRepoArtifacts(repo, { runId })
    expect(resC.issues.some(i => i.code === 'subagent_failure_halt_inconsistent')).toBe(false)

    // Case D: unclosed backtick fence reaching EOF MUST NOT swallow subsequent standalone marker (Fail-Closed)
    await writeFile(
      join(repo, '.memory', 'report', runId, '06_finalize.md'),
      [
        substantive,
        '```html',
        '<!-- VE_SUBAGENT_HALT:TRIPPED -->',
      ].join('\n'),
      'utf8',
    )
    const resD = await checkRepoArtifacts(repo, { runId })
    expect(resD.ok).toBe(false)
    expect(resD.issues.some(i => i.code === 'subagent_failure_halt_inconsistent')).toBe(true)

    // Case D2: unclosed tilde fence reaching EOF MUST NOT swallow subsequent standalone marker (Fail-Closed)
    await writeFile(
      join(repo, '.memory', 'report', runId, '06_finalize.md'),
      [
        substantive,
        '~~~html',
        '<!-- VE_SUBAGENT_HALT:TRIPPED -->',
      ].join('\n'),
      'utf8',
    )
    const resD2 = await checkRepoArtifacts(repo, { runId })
    expect(resD2.ok).toBe(false)
    expect(resD2.issues.some(i => i.code === 'subagent_failure_halt_inconsistent')).toBe(true)

    // Case E: leading inline triple-backtick span (```inline```) MUST NOT open a fence and swallow subsequent marker
    await writeFile(
      join(repo, '.memory', 'report', runId, '06_finalize.md'),
      [
        substantive,
        '```inline```',
        '<!-- VE_SUBAGENT_HALT:TRIPPED -->',
      ].join('\n'),
      'utf8',
    )
    const resE = await checkRepoArtifacts(repo, { runId })
    expect(resE.ok).toBe(false)
    expect(resE.issues.some(i => i.code === 'subagent_failure_halt_inconsistent')).toBe(true)

    // Case F: symlinked 00_subagent_halt_progress.md triggers path_safety_violation owned by impl-lead
    await writeFile(join(repo, '.memory', 'report', runId, '06_finalize.md'), substantive, 'utf8')
    await symlink(
      join(repo, '.memory', 'report', runId, '06_finalize.md'),
      join(repo, '.memory', 'report', runId, '00_subagent_halt_progress.md'),
    )
    const resF = await checkRepoArtifacts(repo, { runId })
    expect(resF.ok).toBe(false)
    expect(
      resF.issues.some(
        i =>
          i.code === 'path_safety_violation'
          && i.owner === 'impl-lead'
          && i.file === `.memory/report/${runId}/00_subagent_halt_progress.md`,
      ),
    ).toBe(true)
  })

  it('ADV-04b: reports deduplicated path_safety_violation for symlinked/non-file canonical reports and symlinked report parent dir', async () => {
    // Case G: tripped=true with unreferenced canonical report past halted_at_stage (02_team_pre_pass.md) as symlink
    const repoG = await makeTempDir('ve-adv-04b-g-')
    const runIdG = '2026-12-13_1000_adv04bg'
    const guardG = makeTrippedGuard('stage_2_milestone_b')
    const manifestG = makeFullStageManifest(runIdG, {
      lifecycle_state: 'active',
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      attempts: [],
      comparisons: [],
      subagent_failure_guard: guardG,
      dual_reviews: [
        {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runIdG}/01_milestone_a_design.md`,
        },
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runIdG}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runIdG}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
      ],
    })
    await seedRunFiles(repoG, runIdG, {
      '00_workflow_patch.md': substantive,
      '00_subagent_halt_progress.md': substantive,
      '01_milestone_a_design.md': substantive,
    }, manifestG)
    await symlink(
      join(repoG, '.memory', 'report', runIdG, '01_milestone_a_design.md'),
      join(repoG, '.memory', 'report', runIdG, '02_team_pre_pass.md'),
    )
    const resG = await checkRepoArtifacts(repoG)
    expect(resG.ok).toBe(false)
    expect(
      resG.issues.some(
        i =>
          i.code === 'path_safety_violation'
          && i.owner === 'impl-lead'
          && i.file === `.memory/report/${runIdG}/02_team_pre_pass.md`,
      ),
    ).toBe(true)

    // Case H: non-tripped manifest with unreferenced symlink (00) and directory (04) canonical reports
    const repoH = await makeTempDir('ve-adv-04b-h-')
    const runIdH = '2026-12-13_1000_adv04bh'
    const manifestH = makeValidManifest({
      run_id: runIdH,
      lifecycle_state: 'finalized',
      final_outcome: 'PASS',
      selected_candidate: 'A',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'VALID',
      },
      comparisons: [{ comparison_id: 'cmp-1', verdict: 'ADOPT_A', evidence_gap: false }],
    })
    await seedRunFiles(repoH, runIdH, {
      '06_finalize.md': substantive,
    }, manifestH)
    await symlink(
      join(repoH, '.memory', 'report', runIdH, '06_finalize.md'),
      join(repoH, '.memory', 'report', runIdH, '00_workflow_patch.md'),
    )
    await mkdir(join(repoH, '.memory', 'report', runIdH, '04_compare_team_vs_degraded.md'), { recursive: true })
    const resH = await checkRepoArtifacts(repoH, { runId: runIdH })
    expect(resH.ok).toBe(false)
    expect(
      resH.issues.some(
        i =>
          i.code === 'path_safety_violation'
          && i.owner === 'impl-lead'
          && i.file === `.memory/report/${runIdH}/00_workflow_patch.md`,
      ),
    ).toBe(true)
    expect(
      resH.issues.some(
        i =>
          i.code === 'path_safety_violation'
          && i.owner === 'impl-lead'
          && i.file === `.memory/report/${runIdH}/04_compare_team_vs_degraded.md`,
      ),
    ).toBe(true)

    // Case I: parent directory .memory/report/<runId> itself is a symlink -> deduplicated to exactly 1 path_safety_violation
    const repoI = await makeTempDir('ve-adv-04b-i-')
    const outsideI = await makeTempDir('ve-adv-04b-outside-')
    const runIdI = '2026-12-13_1000_adv04bi'
    const manifestI = makeValidManifest({
      run_id: runIdI,
      lifecycle_state: 'finalized',
      final_outcome: 'PASS',
      selected_candidate: 'A',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'VALID',
      },
      comparisons: [{ comparison_id: 'cmp-1', verdict: 'ADOPT_A', evidence_gap: false }],
    })
    await mkdir(join(repoI, '.memory', 'DEGRADED_REVIEW', runIdI), { recursive: true })
    await mkdir(join(repoI, '.memory', 'report'), { recursive: true })
    await writeFile(
      join(repoI, '.memory', 'DEGRADED_REVIEW', runIdI, 'manifest.json'),
      JSON.stringify(manifestI, null, 2),
      'utf8',
    )
    await symlink(outsideI, join(repoI, '.memory', 'report', runIdI))
    const resI = await checkRepoArtifacts(repoI, { runId: runIdI })
    expect(resI.ok).toBe(false)
    const parentPathViolations = resI.issues.filter(
      i =>
        i.code === 'path_safety_violation'
        && i.owner === 'impl-lead'
        && i.file === `.memory/report/${runIdI}`,
    )
    expect(parentPathViolations).toHaveLength(1)
    expect(parentPathViolations[0]?.hint).toContain('.memory/report/<run_id>/')
  })

  it('ADV-04c: handles halted draft reports, >1MiB/unreadable/not_dir/dir-masquerade/untraversable parent dir, and missing report dir', async () => {
    // 1. Halting in place at stage_3_pre_pass with 02_team_pre_pass.md draft already on disk passes without deadlock
    const repoS3 = await makeTempDir('ve-adv-04c-s3-')
    const runIdS3 = '2026-12-13_1000_adv04cs3'
    const manifestS3 = makeFullStageManifest(runIdS3, {
      lifecycle_state: 'active',
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      attempts: [],
      comparisons: [],
      subagent_failure_guard: makeTrippedGuard('stage_3_pre_pass'),
      dual_reviews: [
        {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runIdS3}/01_milestone_a_design.md`,
        },
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runIdS3}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runIdS3}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
    })
    await seedRunFiles(repoS3, runIdS3, {
      '00_workflow_patch.md': substantive,
      '00_subagent_halt_progress.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
    }, manifestS3)
    const resS3 = await checkRepoArtifacts(repoS3)
    expect(resS3.ok).toBe(true)
    expect(resS3.issues).toEqual([])

    // 2. Halting in place at stage_4_compare with 04_compare_team_vs_degraded.md draft already on disk passes without deadlock
    const repoS4 = await makeTempDir('ve-adv-04c-s4-')
    const runIdS4 = '2026-12-13_1000_adv04cs4'
    const manifestS4 = makeFullStageManifest(runIdS4, {
      lifecycle_state: 'active',
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      comparisons: [],
      subagent_failure_guard: makeTrippedGuard('stage_4_compare'),
      dual_reviews: [
        {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runIdS4}/01_milestone_a_design.md`,
        },
        {
          review_round_id: 'dr-s3-fp',
          phase: 'stage_3',
          round: 1,
          reviewer_a: 'fp-a',
          reviewer_b: 'fp-b',
          focus_a: 'arch',
          focus_b: 'tests',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runIdS4}/02_team_pre_pass.md`,
        },
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runIdS4}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runIdS4}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [`.memory/report/${runIdS4}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-fp'] },
      ],
    })
    await seedRunFiles(repoS4, runIdS4, {
      '00_workflow_patch.md': substantive,
      '00_subagent_halt_progress.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
      '04_compare_team_vs_degraded.md': substantive,
    }, manifestS4)
    const resS4 = await checkRepoArtifacts(repoS4)
    expect(resS4.ok).toBe(true)
    expect(resS4.issues).toEqual([])

    // 3. >1 MiB canonical report fails closed with path_safety_violation + reportPathSafety hint
    const repoOversize = await makeTempDir('ve-adv-04c-big-')
    const runIdBig = '2026-12-13_1000_adv04cbig'
    const baseManifest = (runId: string) => makeValidManifest({
      run_id: runId,
      lifecycle_state: 'finalized',
      final_outcome: 'PASS',
      selected_candidate: 'A',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'VALID',
      },
      comparisons: [{ comparison_id: 'cmp-1', verdict: 'ADOPT_A', evidence_gap: false }],
    })
    await seedRunFiles(repoOversize, runIdBig, {
      '06_finalize.md': `# Huge\n${'a'.repeat(1_048_577)}\n<!-- VE_SUBAGENT_HALT:TRIPPED -->\n`,
    }, baseManifest(runIdBig))
    const resBig = await checkRepoArtifacts(repoOversize, { runId: runIdBig })
    expect(resBig.ok).toBe(false)
    expect(
      resBig.issues.some(
        i =>
          i.code === 'path_safety_violation'
          && i.owner === 'impl-lead'
          && i.file === `.memory/report/${runIdBig}/06_finalize.md`
          && (i.hint ?? '').includes('.memory/report/<run_id>/'),
      ),
    ).toBe(true)

    // 4. Unreadable canonical report (chmod 0o000) fails closed with path_safety_violation (skip if root)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const repoUnreadable = await makeTempDir('ve-adv-04c-unreadable-')
      const runIdUnr = '2026-12-13_1000_adv04cunr'
      await seedRunFiles(repoUnreadable, runIdUnr, {
        '06_finalize.md': substantive,
      }, baseManifest(runIdUnr))
      const reportPath = join(repoUnreadable, '.memory', 'report', runIdUnr, '06_finalize.md')
      await chmod(reportPath, 0o000)
      try {
        const resUnr = await checkRepoArtifacts(repoUnreadable, { runId: runIdUnr })
        expect(resUnr.ok).toBe(false)
        expect(
          resUnr.issues.some(
            i =>
              i.code === 'path_safety_violation'
              && i.owner === 'impl-lead'
              && i.file === `.memory/report/${runIdUnr}/06_finalize.md`
              && (i.hint ?? '').includes('.memory/report/<run_id>/'),
          ),
        ).toBe(true)
      } finally {
        await chmod(reportPath, 0o644)
      }
    }

    // 5. Non-directory report parent (.memory/report/<runId> is a regular file) deduplicated to 1 issue with reportPathSafety hint
    const repoNotDir = await makeTempDir('ve-adv-04c-notdir-')
    const runIdNotDir = '2026-12-13_1000_adv04cnd'
    await mkdir(join(repoNotDir, '.memory', 'DEGRADED_REVIEW', runIdNotDir), { recursive: true })
    await mkdir(join(repoNotDir, '.memory', 'report'), { recursive: true })
    await writeFile(
      join(repoNotDir, '.memory', 'DEGRADED_REVIEW', runIdNotDir, 'manifest.json'),
      JSON.stringify(baseManifest(runIdNotDir), null, 2),
      'utf8',
    )
    await writeFile(join(repoNotDir, '.memory', 'report', runIdNotDir), 'not-a-directory', 'utf8')
    const resNotDir = await checkRepoArtifacts(repoNotDir, { runId: runIdNotDir })
    expect(resNotDir.ok).toBe(false)
    const notDirViolations = resNotDir.issues.filter(
      i =>
        i.code === 'path_safety_violation'
        && i.owner === 'impl-lead'
        && i.file === `.memory/report/${runIdNotDir}`,
    )
    expect(notDirViolations).toHaveLength(1)
    expect(notDirViolations[0]?.hint).toContain('.memory/report/<run_id>/')

    // 6. Directory masquerading as 00_subagent_halt_progress.md triggers path_safety_violation
    const repoDirProg = await makeTempDir('ve-adv-04c-dirprog-')
    const runIdDirProg = '2026-12-13_1000_adv04cdp'
    await seedRunFiles(repoDirProg, runIdDirProg, {
      '06_finalize.md': substantive,
    }, baseManifest(runIdDirProg))
    await mkdir(join(repoDirProg, '.memory', 'report', runIdDirProg, '00_subagent_halt_progress.md'), { recursive: true })
    const resDirProg = await checkRepoArtifacts(repoDirProg, { runId: runIdDirProg })
    expect(resDirProg.ok).toBe(false)
    expect(
      resDirProg.issues.some(
        i =>
          i.code === 'path_safety_violation'
          && i.owner === 'impl-lead'
          && i.file === `.memory/report/${runIdDirProg}/00_subagent_halt_progress.md`
          && (i.hint ?? '').includes('.memory/report/<run_id>/'),
      ),
    ).toBe(true)

    // 7. Completely missing .memory/report/<runId> directory (only manifest.json exists) -> zero false positives
    const repoMissingDir = await makeTempDir('ve-adv-04c-missing-')
    const runIdMiss = '2026-12-13_1000_adv04cmiss'
    await mkdir(join(repoMissingDir, '.memory', 'DEGRADED_REVIEW', runIdMiss), { recursive: true })
    await writeFile(
      join(repoMissingDir, '.memory', 'DEGRADED_REVIEW', runIdMiss, 'manifest.json'),
      JSON.stringify(baseManifest(runIdMiss), null, 2),
      'utf8',
    )
    const resMiss = await checkRepoArtifacts(repoMissingDir, { runId: runIdMiss })
    expect(resMiss.ok).toBe(true)
    expect(resMiss.issues).toEqual([])

    // 8. Untraversable report parent dir (chmod 0o000) fails closed without rejecting and deduplicates to 1 issue (skip if root)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const repoNoExec = await makeTempDir('ve-adv-04c-noexec-')
      const runIdNoExec = '2026-12-13_1000_adv04cnoexec'
      await seedRunFiles(repoNoExec, runIdNoExec, {
        '06_finalize.md': substantive,
      }, baseManifest(runIdNoExec))
      const reportDir = join(repoNoExec, '.memory', 'report', runIdNoExec)
      await chmod(reportDir, 0o000)
      try {
        const resNoExec = await checkRepoArtifacts(repoNoExec, { runId: runIdNoExec })
        expect(resNoExec.ok).toBe(false)
        const dirViolations = resNoExec.issues.filter(
          i =>
            i.code === 'path_safety_violation'
            && i.owner === 'impl-lead'
            && i.file === `.memory/report/${runIdNoExec}`,
        )
        expect(dirViolations).toHaveLength(1)
        expect(dirViolations[0]?.hint).toContain('.memory/report/<run_id>/')
      } finally {
        await chmod(reportDir, 0o755)
      }
    }
  })

  it('ADV-05: blocks active manifest stage_gates gap and disk-report stage skip (02/04/06) without explicit stage arg', async () => {
    const runId = '2026-12-13_1000_adv05'
    const gapManifest = makeFullStageManifest(runId, {
      lifecycle_state: 'active',
      stage_gates: [
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [], dual_review_ids: ['dr-s4'] },
      ],
    })
    const tr = validateManifestTransition(gapManifest)
    expect(tr.valid).toBe(false)
    if (!tr.valid) {
      expect(tr.reason).toContain('STAGE_GATE_SEQUENCE_GAP')
    }

    for (const reportFile of ['02_team_pre_pass.md', '04_compare_team_vs_degraded.md', '06_finalize.md'] as const) {
      const skipRepo = await makeTempDir('ve-adv-05-disk-')
      const diskSkipManifest = makeFullStageManifest(runId, {
        lifecycle_state: 'active',
        stage_gates: [],
        dual_reviews: [],
      })
      await seedRunFiles(skipRepo, runId, {
        [reportFile]: substantive,
      }, diskSkipManifest)
      const res = await checkRepoArtifacts(skipRepo)
      expect(res.ok, `expected disk-report skip failure for ${reportFile}`).toBe(false)
      expect(
        res.issues.some(i => i.code === 'stage_gate_failed'),
        `expected stage_gate_failed for ${reportFile}`,
      ).toBe(true)
    }
  })

  it('ADV-06: blocks stage progression after a failed prior stage gate (including stage_5_rework and LOCAL_PASS_ONLY)', async () => {
    const repo = await makeTempDir('ve-adv-06-')
    const runId = '2026-12-13_1000_adv06'
    const manifest = makeFullStageManifest(runId, {
      lifecycle_state: 'active',
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: false, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-fp'] },
      ],
    })
    const tr = validateManifestTransition(manifest)
    expect(tr.valid).toBe(false)
    if (!tr.valid) {
      expect(tr.reason).toContain('STAGE_GATE_PROGRESSED_AFTER_FAILURE')
    }
    await seedRunFiles(repo, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
    }, manifest)
    const res = await checkRepoArtifacts(repo, { runId })
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.code === 'stage_gate_progressed_after_failure')).toBe(true)

    // Case B: PASS with stage_5_rework passed=false followed by stage_6_finalize passed=true
    const passReworkFailed = makeFullStageManifest(runId, {
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-fp'] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [`.memory/report/${runId}/04_compare_team_vs_degraded.md`], dual_review_ids: ['dr-s4'] },
        { stage: 'stage_5_rework', passed: false, checked_at: '2026-12-13T10:05:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-13T10:06:00Z', required_artifacts: [`.memory/report/${runId}/06_finalize.md`], dual_review_ids: [] },
      ],
    })
    const trPassRework = validateManifestTransition(passReworkFailed)
    expect(trPassRework.valid).toBe(false)
    if (!trPassRework.valid) {
      expect(trPassRework.reason).toContain('STAGE_GATE_PROGRESSED_AFTER_FAILURE')
    }
    const repoPassRework = await makeTempDir('ve-adv-06-rework-')
    await seedRunFiles(repoPassRework, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
      '03_team_final_pass.md': substantive,
      '04_compare_team_vs_degraded.md': substantive,
      '06_finalize.md': substantive,
    }, passReworkFailed)
    const resPassRework = await checkRepoArtifacts(repoPassRework, { runId })
    expect(resPassRework.ok).toBe(false)
    expect(resPassRework.issues.some(i => i.code === 'stage_gate_progressed_after_failure')).toBe(true)

    // Case C: LOCAL_PASS_ONLY (comparison_status=NOT_RUN) with stage_5_rework passed=false followed by stage_6_finalize passed=true
    const localReworkFailed = makeFullStageManifest(runId, {
      final_outcome: 'LOCAL_PASS_ONLY',
      selected_candidate: 'A',
      selected_attempt_id: 'att-a1',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PENDING',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      comparisons: [],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-fp'] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [`.memory/report/${runId}/04_compare_team_vs_degraded.md`], dual_review_ids: ['dr-s4'] },
        { stage: 'stage_5_rework', passed: false, checked_at: '2026-12-13T10:05:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-13T10:06:00Z', required_artifacts: [`.memory/report/${runId}/06_finalize.md`], dual_review_ids: [] },
      ],
    })
    const trLocalRework = validateManifestTransition(localReworkFailed)
    expect(trLocalRework.valid).toBe(false)
    if (!trLocalRework.valid) {
      expect(trLocalRework.reason).toContain('STAGE_GATE_PROGRESSED_AFTER_FAILURE')
    }
    const repoLocalRework = await makeTempDir('ve-adv-06-local-')
    await seedRunFiles(repoLocalRework, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
      '04_compare_team_vs_degraded.md': substantive,
      '06_finalize.md': substantive,
    }, localReworkFailed)
    const resLocalRework = await checkRepoArtifacts(repoLocalRework, { runId })
    expect(resLocalRework.ok).toBe(false)
    expect(resLocalRework.issues.some(i => i.code === 'stage_gate_progressed_after_failure')).toBe(true)
    expect(resLocalRework.issues.some(i => i.code === 'stage_gate_failed')).toBe(true)
  })

  it('ADV-07: rejects 1-byte, English placeholder, Chinese placeholder stub canonical reports and independent dual_reviews[].report_ref', async () => {
    const repo = await makeTempDir('ve-adv-07-')
    const runId = '2026-12-13_1000_adv07'
    const customReviewRef = `.memory/report/${runId}/99_custom_dual_review.md`
    const manifest = makeFullStageManifest(runId, {
      dual_reviews: [
        {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: customReviewRef,
        },
        {
          review_round_id: 'dr-s3-fp',
          phase: 'stage_3',
          round: 1,
          reviewer_a: 'rev-c',
          reviewer_b: 'rev-d',
          focus_a: 'impl',
          focus_b: 'tests',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
        },
        {
          review_round_id: 'dr-s4',
          phase: 'stage_4_compare',
          round: 1,
          reviewer_a: 'rev-e',
          reviewer_b: 'rev-f',
          focus_a: 'diff',
          focus_b: 'oracle',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runId}/04_compare_team_vs_degraded.md`,
        },
      ],
    })
    const chinesePlaceholderStub = [
      '# 架构设计报告',
      '待定 待补充 待填写 占位符 待定 待补充 待填写 占位符 待定 待补充 待填写 占位符',
      '待定 待补充 待填写 占位符 待定 待补充 待填写 占位符 待定 待补充 待填写 占位符',
      '待定 待补充 待填写 占位符 待定 待补充 待填写 占位符 待定 待补充 待填写 占位符',
      '待定 待补充 待填写 占位符 待定 待补充 待填写 占位符 待定 待补充 待填写 占位符',
      '待定 待补充 待填写 占位符 待定 待补充 待填写 占位符 待定 待补充 待填写 占位符',
    ].join('\n')
    await seedRunFiles(repo, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': chinesePlaceholderStub,
      '02_team_pre_pass.md': 'x',
      '03_team_final_pass.md': substantive,
      '04_compare_team_vs_degraded.md': substantive,
      '06_finalize.md': '# Finalize\nTBD\nTODO\n',
      '99_custom_dual_review.md': '# Dual Review\nplaceholder\n',
    }, manifest)
    const res = await checkRepoArtifacts(repo, { runId })
    expect(res.ok).toBe(false)
    const relManifest = `.memory/DEGRADED_REVIEW/${runId}/manifest.json`
    const substantiveIssues = res.issues.filter(
      i => i.code === 'report_substantive_structure_invalid' && i.file === relManifest,
    )
    expect(substantiveIssues.some(i => i.message.includes(`.memory/report/${runId}/01_milestone_a_design.md`))).toBe(true)
    expect(substantiveIssues.some(i => i.message.includes(`.memory/report/${runId}/02_team_pre_pass.md`))).toBe(true)
    expect(substantiveIssues.some(i => i.message.includes(`.memory/report/${runId}/06_finalize.md`))).toBe(true)
    expect(substantiveIssues.some(i => i.message.includes(customReviewRef))).toBe(true)

    // Isolated '#' followed by newline and body must NOT match ATX heading
    const bareHashReport = [
      '#',
      '正文第一行包含完整的架构设计分析与验证结论，没有任何合法的横向空格 ATX 标题前缀。',
      '正文第二行记录了关键接口边界、状态机不变式与回滚方案，字数和行数均满足阈值。',
      '正文第三行补充了回归测试命令、产物路径清单与最终验收证据说明，确保达到最低字节要求。',
    ].join('\n')
    await writeFile(join(repo, '.memory', 'report', runId, '06_finalize.md'), bareHashReport, 'utf8')
    const resBareHash = await checkRepoArtifacts(repo, { runId })
    expect(resBareHash.ok).toBe(false)
    expect(
      resBareHash.issues.some(
        i =>
          i.code === 'report_substantive_structure_invalid'
          && i.message.includes(`.memory/report/${runId}/06_finalize.md`)
          && i.message.includes('ATX heading'),
      ),
    ).toBe(true)
  })

  it('ADV-08: enforces 03_team_final_pass.md / 05_fusion_c_pass.md required & forbidden outcome rules and FUSION_C attempt check', async () => {
    const repo = await makeTempDir('ve-adv-08-')
    const runId = '2026-12-13_1000_adv08'
    // PASS missing 03_team_final_pass.md
    const passManifest = makeFullStageManifest(runId)
    await seedRunFiles(repo, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
      '04_compare_team_vs_degraded.md': substantive,
      '06_finalize.md': substantive,
    }, passManifest)
    const resPass = await checkRepoArtifacts(repo, { runId })
    expect(resPass.ok).toBe(false)
    expect(resPass.issues.some(i => i.code === 'stage_gate_missing_required_artifact')).toBe(true)

    // FUSION_C_PASS missing 05_fusion_c_pass.md & candidate 'C' attempt
    const fusionManifest = makeFullStageManifest(runId, {
      final_outcome: 'FUSION_C_PASS',
      selected_candidate: 'C',
      selected_attempt_id: null,
      comparisons: [{ comparison_id: 'cmp-1', verdict: 'FUSE_BASE_A', evidence_gap: false }],
    })
    await writeFile(join(repo, '.memory', 'DEGRADED_REVIEW', runId, 'manifest.json'), JSON.stringify(fusionManifest, null, 2), 'utf8')
    const resFusion = await checkRepoArtifacts(repo, { runId })
    expect(resFusion.ok).toBe(false)
    expect(resFusion.issues.some(i => i.code === 'stage_gate_missing_required_artifact')).toBe(true)
    expect(resFusion.issues.some(i => i.code === 'manifest_fusion_c_attempt_missing')).toBe(true)

    // BLOCKED with forbidden 03_team_final_pass.md
    await writeFile(join(repo, '.memory', 'report', runId, '03_team_final_pass.md'), substantive, 'utf8')
    const blockedManifest = makeFullStageManifest(runId, {
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
      status: {
        implementation_status: 'BLOCKED',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
      dual_reviews: [],
    })
    await writeFile(join(repo, '.memory', 'DEGRADED_REVIEW', runId, 'manifest.json'), JSON.stringify(blockedManifest, null, 2), 'utf8')
    const resBlocked = await checkRepoArtifacts(repo, { runId })
    expect(resBlocked.ok).toBe(false)
    expect(resBlocked.issues.some(i => i.code === 'stage_gate_forbidden_artifact_for_outcome')).toBe(true)

    // LOCAL_PASS_ONLY with comparison_status='NOT_RUN' but stage_4_compare passed=true must still enforce stage_4_compare
    const repoLocal = await makeTempDir('ve-adv-08-local-')
    const runIdLocal = '2026-12-13_1000_adv08local'
    const localManifest = makeFullStageManifest(runIdLocal, {
      final_outcome: 'LOCAL_PASS_ONLY',
      selected_candidate: 'A',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      comparisons: [],
      dual_reviews: [
        {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runIdLocal}/01_milestone_a_design.md`,
        },
        {
          review_round_id: 'dr-s3-fp',
          phase: 'stage_3',
          round: 1,
          reviewer_a: 'fp-a',
          reviewer_b: 'fp-b',
          focus_a: 'arch',
          focus_b: 'tests',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runIdLocal}/02_team_pre_pass.md`,
        },
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runIdLocal}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runIdLocal}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [`.memory/report/${runIdLocal}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-fp'] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-13T10:06:00Z', required_artifacts: [`.memory/report/${runIdLocal}/06_finalize.md`], dual_review_ids: [] },
      ],
    })
    await seedRunFiles(repoLocal, runIdLocal, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
      '06_finalize.md': substantive,
    }, localManifest)
    const resLocal = await checkRepoArtifacts(repoLocal, { runId: runIdLocal })
    expect(resLocal.ok).toBe(false)
    expect(resLocal.issues.some(i => i.code === 'stage_gate_compare_not_run')).toBe(true)
  })

  it('ADV-09: blocks selected_attempt_id mismatch against attempts[] and selected_candidate', async () => {
    const repo = await makeTempDir('ve-adv-09-')
    const runId = '2026-12-13_1000_adv09'
    const manifest = makeFullStageManifest(runId, {
      selected_candidate: 'A',
      selected_attempt_id: 'att-b1',
      attempts: [
        { attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: SHA, pre_pass_report: null, changes: [] },
        { attempt_id: 'att-b1', candidate: 'B', parent_attempt_id: null, tree_sha256: SHA, pre_pass_report: null, changes: [] },
      ],
    })
    const tr = validateManifestTransition(manifest)
    expect(tr.valid).toBe(false)
    if (!tr.valid) {
      expect(tr.reason).toContain('MANIFEST_SELECTED_ATTEMPT_MISMATCH')
    }
    await seedRunFiles(repo, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
      '03_team_final_pass.md': substantive,
      '04_compare_team_vs_degraded.md': substantive,
      '06_finalize.md': substantive,
    }, manifest)
    const res = await checkRepoArtifacts(repo, { runId })
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.code === 'manifest_selected_attempt_mismatch')).toBe(true)
  })

  it('ADV-10: isolated full new-spec repository artifact tree passes checkRepoArtifacts(tmpRepo) with zero issues', async () => {
    const repo = await makeTempDir('ve-adv10-full-repo-')
    const runId = '2026-12-19_1000_adv10_new_spec'
    const draftId = '2026-12-19_0950_adv10_draft'
    const sha = 'a'.repeat(64)

    // 1. Finalized run manifest + substantive reports (unified stage_3, zero legacy fields)
    const manifest = makeFullStageManifest(runId, {
      dual_reviews: [
        { review_round_id: 'dr-ma-1', phase: 'milestone_a', round: 1, reviewer_a: 'ma-a', reviewer_b: 'ma-b', focus_a: 'arch', focus_b: 'sec', mode: 'swapped_focus', swapped_focus_completed: true, small_scope_exemption: null, p0_count: 0, p1_count: 0, p2_count: 0, cross_exam_completed: false, report_ref: `.memory/report/${runId}/01_milestone_a_design.md` },
        { review_round_id: 'dr-s3-1', phase: 'stage_3', round: 1, reviewer_a: 's3-a', reviewer_b: 's3-b', focus_a: 'arch', focus_b: 'sec', mode: 'swapped_focus', swapped_focus_completed: true, small_scope_exemption: null, triggered_code_change: false, initial_p0_count: 0, initial_p1_count: 0, initial_p2_count: 0, p0_count: 0, p1_count: 0, p2_count: 0, cross_exam_completed: false, report_ref: `.memory/report/${runId}/02_team_pre_pass.md` },
        { review_round_id: 'dr-s4-1', phase: 'stage_4_compare', round: 1, reviewer_a: 's4-a', reviewer_b: 's4-b', focus_a: 'arch', focus_b: 'sec', mode: 'swapped_focus', swapped_focus_completed: true, small_scope_exemption: null, p0_count: 0, p1_count: 0, p2_count: 0, cross_exam_completed: false, report_ref: `.memory/report/${runId}/04_compare_team_vs_degraded.md` },
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-19T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-19T10:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-ma-1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-19T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-19T10:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-1'] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-19T10:04:00Z', required_artifacts: [`.memory/report/${runId}/04_compare_team_vs_degraded.md`], dual_review_ids: ['dr-s4-1'] },
        { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-19T10:05:00Z', required_artifacts: [`.memory/report/${runId}/06_finalize.md`], dual_review_ids: [] },
      ],
    })
    await seedRunFiles(repo, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
      '03_team_final_pass.md': substantive,
      '04_compare_team_vs_degraded.md': substantive,
      '06_finalize.md': substantive,
    }, manifest)

    // 2. Foreman draft + unified dual_review external audit review
    const draftDir = join(repo, '.memory', 'foreman', 'drafts', draftId)
    await mkdir(join(draftDir, 'reviews'), { recursive: true })
    await writeFile(join(draftDir, 'state.json'), JSON.stringify({
      schema_version: 2,
      draft_id: draftId,
      task_slug: 'adv10_draft',
      status: 'EXTERNAL_REVIEW',
      basis_status: 'FRESH',
      revision: 1,
      current_version_file: 'versions/v001.md',
      current_version_sha256: sha,
      requirement: 'Verify full new-spec repo tree',
      requirement_sha256: sha,
      attachment_hashes: [],
      frozen_basis_hashes: {},
      basis_override_ack: null,
      effective_lessons_sha256: sha,
      template_sha256: sha,
      open_blockers: [],
      head_sha: null,
      created_at: '2026-12-19T09:50:00Z',
      updated_at: '2026-12-19T09:55:00Z',
      frozen_export_path: `.memory/prompt/${draftId}.md`,
      final_prompt_sha256: sha,
      frozen_export_sha256: sha,
      frozen_at: '2026-12-19T09:55:00Z',
      superseded_by: null,
      archived_export_path: null,
      parent_draft_id: null,
    }, null, 2), 'utf8')
    await writeFile(join(draftDir, 'reviews', 'rev-20261219-0952-r1.json'), JSON.stringify({
      review_id: 'rev-20261219-0952-r1',
      draft_id: draftId,
      target_state: 'DRAFT',
      prompt_sha256: sha,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-20261219-0952',
      audit_mode: 'revisable',
      round: 1,
      max_rounds: 3,
      review_kind: 'dual_review',
      stop_reason: 'converged_zero_defects',
      is_final_handoff: true,
      findings: [],
    }, null, 2), 'utf8')

    // 3. VE lessons, stats, proposals, and 3-role Layer 2 lessons
    await mkdir(join(repo, '.memory', 've'), { recursive: true })
    await writeFile(join(repo, '.memory', 've', '03-lessons.stats.json'), JSON.stringify({
      schema_version: 2,
      aggregated_run_ids: [runId],
      lessons: {},
    }, null, 2), 'utf8')
    await writeFile(join(repo, '.memory', 've', 'pending_global_backprop.jsonl'), '', 'utf8')
    for (const role of ['foreman', 'impl-lead', 'audit-lead'] as const) {
      const roleDir = join(repo, '.memory', 've', 'roles', role)
      await mkdir(roleDir, { recursive: true })
      await writeFile(join(roleDir, 'lessons.md'), '# Role Lessons\n<!-- ve-layer2-peer-review: v1 -->\n1. [同行判定通过: seed @ 2026-12-19] Verified rule.\n', 'utf8')
    }

    const res = await checkRepoArtifacts(repo)
    expect(res.issues).toEqual([])
    expect(res.ok).toBe(true)
    const scopedRes = await checkRepoArtifacts(repo, { runId })
    expect(scopedRes.issues).toEqual([])
    expect(scopedRes.ok).toBe(true)
  })

  it('ADV-11: SEED_VERSION is 2.36.0, role lessons < 9216 B, Rules ①/② sync across handler/session-role/seeds/README, and all anti-bypass codes partition to impl-lead', async () => {
    expect(SEED_VERSION).toBe('2.36.0')
    for (const role of ['foreman', 'impl-lead', 'audit-lead'] as const) {
      const content = await readFile(join(process.cwd(), 'packages/host/command-ve/src/seeds/roles', role, 'lessons.md'))
      expect(content.byteLength).toBeLessThan(9216)
    }
    const implRedlines = buildVeRoleSystemPromptSection('impl-lead')
    expect(implRedlines).toContain('Write-whitelist vs. gate/test scope conflict')
    expect(implRedlines).toContain('Subagent failure redline reminder (STRICT IN-PLACE HALT — ZERO TOOL INTERCEPTION)')
    expect(implRedlines).toContain('`subagent`, `subagent_fork`, or `send_message`; `wait_agent` and `workflow` are excluded')

    const auditRedlines = buildVeRoleSystemPromptSection('audit-lead')
    expect(auditRedlines).toContain('Subagent failure redline reminder (STRICT IN-PLACE HALT — ZERO TOOL INTERCEPTION)')
    expect(auditRedlines).toContain('`subagent`, `subagent_fork`, or `send_message`; `wait_agent` and `workflow` are excluded')

    // Verify Rule ① & Rule ② presence across handler.ts, all 7 built-in seeds, and bilingual README.{md,zh.md}
    const handlerText = await readFile(join(process.cwd(), 'packages/host/command-ve/src/handler.ts'), 'utf8')
    expect(handlerText).toContain('WRITE-WHITELIST VS. GATE/TEST SCOPE CONFLICT')
    expect(handlerText).toContain('SUBAGENT FAILURE REDLINE REMINDER (STRICT IN-PLACE HALT — ZERO TOOL INTERCEPTION)')

    const sixImplSeedPaths = [
      'packages/host/command-ve/src/seeds/00-kickoff.md',
      'packages/host/command-ve/src/seeds/01-prompt-spec.md',
      'packages/host/command-ve/src/seeds/02-team-workflow.md',
      'packages/host/command-ve/src/seeds/04-compare-backprop.md',
      'packages/host/command-ve/src/seeds/templates/team-task-prompt.template.md',
      'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md',
    ] as const
    for (const relPath of sixImplSeedPaths) {
      const text = await readFile(join(process.cwd(), relPath), 'utf8')
      expect(text, `${relPath} must encode Rule ① (whitelist vs gate/test conflict)`).toMatch(/写入白名单与.*冲突|白名单与门禁冲突/u)
      expect(text, `${relPath} must encode Rule ① (no HUMAN_DECISION_REQUIRED on whitelist conflict)`).toContain('HUMAN_DECISION_REQUIRED')
      expect(text, `${relPath} must encode Rule ② (zero-interception <system-reminder> redline)`).toContain('<system-reminder>')
    }
    const auditLessonsText = await readFile(
      join(process.cwd(), 'packages/host/command-ve/src/seeds/roles/audit-lead/lessons.md'),
      'utf8',
    )
    expect(auditLessonsText).toContain('<system-reminder>')
    expect(auditLessonsText).toContain('`subagent` / `subagent_fork` / `send_message`')

    const readmeEn = await readFile(join(process.cwd(), 'packages/host/command-ve/README.md'), 'utf8')
    expect(readmeEn).toContain('Write-whitelist vs. gate/test scope conflict')
    expect(readmeEn).toContain('Subagent failure redline reminder (STRICT IN-PLACE HALT — ZERO TOOL INTERCEPTION)')
    expect(readmeEn).toContain('Stateless runtime subagent failure reminder via `agent/pre-step`')

    const readmeZh = await readFile(join(process.cwd(), 'packages/host/command-ve/README.zh.md'), 'utf8')
    expect(readmeZh).toContain('Write-whitelist vs. gate/test scope conflict')
    expect(readmeZh).toContain('写入白名单与门禁/测试冲突')
    expect(readmeZh).toContain('Subagent failure redline reminder (STRICT IN-PLACE HALT — ZERO TOOL INTERCEPTION)')
    expect(readmeZh).toContain('基于 `agent/pre-step` 的无状态子代理报错红线提醒')

    // Verify all new anti-bypass error codes partition as actionable for impl-lead and deferred for audit-lead
    const antiBypassCodes = [
      'subagent_failure_halt_finalize_forbidden',
      'subagent_failure_halt_outcome_forbidden',
      'subagent_failure_halt_stage_skip',
      'subagent_failure_halt_forged_report',
      'subagent_failure_halt_inconsistent',
      'stage_gate_progressed_after_failure',
      'stage_gate_missing_required_artifact',
      'stage_gate_forbidden_artifact_for_outcome',
      'report_substantive_structure_invalid',
      'manifest_selected_attempt_mismatch',
      'manifest_fusion_c_attempt_missing',
    ] as const
    const issues: ArtifactValidationIssue[] = antiBypassCodes.map(code => ({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: '.memory/DEGRADED_REVIEW/r1/manifest.json',
      code,
      message: `blocked: ${code}`,
    }))
    expect(partitionArtifactIssuesForRole(issues, 'impl-lead').actionable).toEqual(issues)
    expect(partitionArtifactIssuesForRole(issues, 'impl-lead').deferredToOtherOwners).toEqual([])
    expect(partitionArtifactIssuesForRole(issues, 'audit-lead').actionable).toEqual([])
    expect(partitionArtifactIssuesForRole(issues, 'audit-lead').deferredToOtherOwners).toEqual(issues)
  })

  it('ADV-12: compliant in-place halt with tripped subagent_failure_guard passes all 3 layers with zero false positives', async () => {
    const repo = await makeTempDir('ve-adv-12-')
    const runId = '2026-12-13_1000_adv12'
    const guard = makeTrippedGuard('stage_2_milestone_b')
    const manifest = makeFullStageManifest(runId, {
      lifecycle_state: 'active',
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      attempts: [],
      comparisons: [],
      subagent_failure_guard: guard,
      dual_reviews: [
        {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
        },
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
      ],
    })
    await seedRunFiles(repo, runId, {
      '00_workflow_patch.md': substantive,
      '00_subagent_halt_progress.md': substantive,
      '01_milestone_a_design.md': substantive,
    }, manifest)

    expect(validateRunManifest(manifest, 'manifest.json').ok).toBe(true)
    expect(validateManifestTransition(manifest).valid).toBe(true)
    const res = await checkRepoArtifacts(repo)
    expect(res.ok).toBe(true)
    expect(res.issues).toEqual([])
  })
})

describe('Layer 2 role lessons peer-review admission & redline conflict scan (Oracle 1)', () => {
  it('allows explicit pending peer-review tags for cross-session review and flags missing pass tags under v1 protocol header', async () => {
    const repo = await makeTempDir('ve-l2-unreviewed-')
    const implDir = join(repo, '.memory/ve/roles/impl-lead')
    const foremanDir = join(repo, '.memory/ve/roles/foreman')
    await mkdir(implDir, { recursive: true })
    await mkdir(foremanDir, { recursive: true })

    await writeFile(
      join(implDir, 'lessons.md'),
      [
        '# VE Layer 2 Implementation Team Lead 专属教训',
        '',
        '> 两层隔离与自治权说明。',
        '<!-- ve-layer2-peer-review: v1 -->',
        '',
        '## 规则',
        '- **`impl-lead:valid`** [同行判定通过: peer @ 2026-12-14]：正常规则。',
        '  - 缩进子列表说明，不要求重复标签，提到 `[待同行判定]` 仅作说明文字。',
        '- **`impl-lead:pending`** [待同行判定]：尚未评审的新条目。',
        '- **`impl-lead:missing-tag`**：缺少通过态标签的顶层条目。',
      ].join('\n'),
      'utf8',
    )

    // Legacy file without protocol header: exempts missing tag; valid [PENDING_PEER_REVIEW] also passes cross-session admission
    await writeFile(
      join(foremanDir, 'lessons.md'),
      [
        '# Foreman Legacy Lessons',
        '- 存量无标签条目应当豁免。',
        '- [PENDING_PEER_REVIEW] 显式待审条目应放行留待下个独立会话审定。',
      ].join('\n'),
      'utf8',
    )

    const res = await checkRepoArtifacts(repo)
    expect(res.ok).toBe(false)
    const unreviewed = res.issues.filter(i => i.code === 'role_lessons_unreviewed')
    expect(unreviewed).toHaveLength(1)
    expect(unreviewed.map(i => ({ owner: i.owner, line: i.line }))).toEqual([
      { owner: 'impl-lead', line: 10 },
    ])

    const report = formatRepoArtifactsReport(res)
    expect(report).toContain('Minimal Valid Example(s):')
    expect(report).toContain('.memory/ve/roles/')
  })

  it('Oracle 2a: passes checkRepoArtifacts with ok=true and zero issues when v1 file has only passed and pending peer-review entries', async () => {
    const repo = await makeTempDir('ve-l2-pending-only-ok-')
    const implDir = join(repo, '.memory/ve/roles/impl-lead')
    await mkdir(implDir, { recursive: true })

    await writeFile(
      join(implDir, 'lessons.md'),
      [
        '# VE Layer 2 Implementation Team Lead 专属教训',
        '',
        '<!-- ve-layer2-peer-review: v1 -->',
        '',
        '- **`impl-lead:valid`** [同行判定通过: peer @ 2026-12-14]：已通过规则。',
        '- **`impl-lead:pending`** [待同行判定: 2026-12-14_1500_demo]：本会话新增、留待下一独立会话 STARTUP GATE 判定。',
      ].join('\n'),
      'utf8',
    )

    const res = await checkRepoArtifacts(repo)
    expect(res.issues).toEqual([])
    expect(res.ok).toBe(true)
  })

  it('flags rejected, draft, and invalid peer-review status tags', async () => {
    const repo = await makeTempDir('ve-l2-invalid-status-')
    const auditDir = join(repo, '.memory/ve/roles/audit-lead')
    await mkdir(auditDir, { recursive: true })

    await writeFile(
      join(auditDir, 'lessons.md'),
      [
        '# Audit Lead Lessons',
        '<!-- ve-layer2-peer-review: v1 -->',
        '- [同行判定驳回] 不应残留的驳回条目。',
        '- [同行判定通过: peer @ 2026-12-14] 正常条目。',
        '  - 子项中残留 [DRAFT] 草稿标记。',
        '- [待删] 未清理条目。',
      ].join('\n'),
      'utf8',
    )

    const res = await checkRepoArtifacts(repo)
    expect(res.ok).toBe(false)
    const invalid = res.issues.filter(i => i.code === 'role_lessons_invalid_status')
    expect(invalid).toHaveLength(3)
    expect(invalid.map(i => ({ owner: i.owner, line: i.line }))).toEqual([
      { owner: 'audit-lead', line: 3 },
      { owner: 'audit-lead', line: 5 },
      { owner: 'audit-lead', line: 6 },
    ])
  })

  it('VE 2.28.0 (BUG_REPRO-2): removes heuristic REDLINE_CONFLICT_RULES (0 false positives on prose) and flags mixed mutually-exclusive lifecycle tags', async () => {
    const repo = await makeTempDir('ve-l2-two-stage-')
    const implDir = join(repo, '.memory/ve/roles/impl-lead')
    const auditDir = join(repo, '.memory/ve/roles/audit-lead')
    await mkdir(implDir, { recursive: true })
    await mkdir(auditDir, { recursive: true })

    await writeFile(
      join(implDir, 'lessons.md'),
      [
        '# Impl Lead Lessons',
        '<!-- ve-layer2-peer-review: v1 -->',
        '- [同行判定通过: peer @ 2026-12-14] 讨论 `HUMAN_DECISION_REQUIRED`、`open_blockers`、`CONSTITUTION.md` 或 `finalized` 的合法规则正文不应再触发脆弱正则误报。',
        '- [同行同意: peer @ 2026-12-14] 已获同行同意、待 stage_6_finalize 自动晋升的条目应通过校验。',
        '- [Peer-Reviewed: peer @ 2026-12-14] 英文正式生效格式应通过校验。',
        '- [待同行判定] 混用互斥标签的非法条目。',
        '  - [同行同意: peer @ 2026-12-14] 同一块内不得混用待审与同行同意标签。',
      ].join('\n'),
      'utf8',
    )

    await writeFile(
      join(auditDir, 'lessons.md'),
      [
        '# Audit Lead Lessons',
        '<!-- ve-layer2-peer-review: v1 -->',
        '1. [同行判定通过: peer @ 2026-12-14] 无协议红线启发式扫描，仅结构化校验标签状态。',
      ].join('\n'),
      'utf8',
    )

    const res = await checkRepoArtifacts(repo)
    expect(res.ok).toBe(false)
    expect(res.issues.filter(i => i.code === 'role_lessons_invalid_status')).toHaveLength(1)
    expect(res.issues.find(i => i.code === 'role_lessons_invalid_status')?.owner).toBe('impl-lead')
    expect(res.issues.find(i => i.code === 'role_lessons_invalid_status')?.line).toBe(7)
    expect(res.issues.filter(i => i.owner === 'audit-lead')).toEqual([])
  })

  it('fails closed on oversized role lessons file exceeding scan byte limit', async () => {
    const repo = await makeTempDir('ve-l2-oversized-')
    const foremanDir = join(repo, '.memory/ve/roles/foreman')
    await mkdir(foremanDir, { recursive: true })
    await writeFile(join(foremanDir, 'lessons.md'), 'a'.repeat(50_000), 'utf8')

    const res = await checkRepoArtifacts(repo)
    expect(res.ok).toBe(false)
    expect(res.issues.some(i => i.kind === 'role_lessons' && i.owner === 'foreman' && i.code === 'schema_invalid')).toBe(true)
  })
})

describe('VE 2.26.0 Problem A: Stage 3 disjoint blind review clean-round convergence gate (BUG_REPRO & PRESERVATION)', () => {
  const substantive = [
    '# Stage Report',
    '',
    '## Summary',
    'Verified full implementation against frozen task contract and dual-review findings across all target files.',
    'All local gates, typecheck, build, and static checks completed cleanly with recorded command output and evidence.',
    '',
    '## Verification Evidence',
    '- Dual blind review Pass 1 (independent focus), Pass 2 (swapped focus), and Pass 3 (bidirectional cross-examination) completed.',
    '- All identified defects were fixed, re-verified by original reviewers, and confirmed zero regressions across the test suite.',
    '- Artifact validation and stage gate invariants checked with zero remaining blockers.',
  ].join('\n')

  function makeStage3Review(
    runId: string,
    overrides: Partial<ManifestDualReviewRecord>,
  ): ManifestDualReviewRecord {
    return {
      review_round_id: 'dr-s3-r1',
      phase: 'stage_3',
      round: 1,
      reviewer_a: 'rev-s3-a1',
      reviewer_b: 'rev-s3-b1',
      focus_a: 'arch',
      focus_b: 'exec',
      mode: 'swapped_focus',
      swapped_focus_completed: true,
      small_scope_exemption: null,
      p0_count: 0,
      p1_count: 0,
      p2_count: 0,
      cross_exam_completed: true,
      report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
      ...overrides,
    }
  }

  async function seedRunFiles(
    repo: string,
    runId: string,
    reports: Record<string, string>,
    manifest: Record<string, unknown>,
  ): Promise<void> {
    const reportDir = join(repo, '.memory', 'report', runId)
    const runDir = join(repo, '.memory', 'DEGRADED_REVIEW', runId)
    await mkdir(reportDir, { recursive: true })
    await mkdir(runDir, { recursive: true })
    for (const [name, content] of Object.entries(reports)) {
      await writeFile(join(reportDir, name), content, 'utf8')
    }
    await writeFile(join(runDir, 'task_contract.frozen.md'), '# Frozen Task Contract\n\nAuthoritative frozen contract.\n', 'utf8')
    await writeFile(join(runDir, 'compare_protocol.frozen.md'), '# Frozen Compare Protocol\n\nAuthoritative compare protocol.\n', 'utf8')
    await writeFile(join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  }

  function makeFullStageManifest(
    runId: string,
    overrides: Record<string, unknown>,
  ): Record<string, unknown> {
    return makeValidManifest({
      run_id: runId,
      ...overrides,
    })
  }

  it('BUG_REPRO: rejects stage_3 final round when triggered_code_change=true or initial_p1_count>0, rejects round>3 and pairwise reviewer overlap, and passes clean R3 with disjoint reviewers', async () => {
    const repo = await makeTempDir('ve-prob-a-repro-')
    const runId = '2026-12-14_1400_prob_a'

    const makeStage3Manifest = (dualReviews: ManifestDualReviewRecord[]) => makeFullStageManifest(runId, {
      lifecycle_state: 'active',
      final_outcome: 'LOCAL_PASS_ONLY',
      selected_candidate: 'A',
      selected_attempt_id: 'att-a1',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      attempts: [{ attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: 'a'.repeat(64), pre_pass_report: null, changes: [] }],
      comparisons: [],
      dual_reviews: [
        makeStage3Review(runId, {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-m-a',
          reviewer_b: 'rev-m-b',
          report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
        }),
        ...dualReviews,
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-14T14:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-14T14:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-14T14:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-14T14:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: dualReviews.map(d => d.review_round_id) },
      ],
    })

    const files = {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
    }

    // 1) Final stage_3 triggered_code_change: true -> blocked
    const fakeConvergeTriggered = makeStage3Manifest([
      makeStage3Review(runId, { review_round_id: 'dr-s3-r1', phase: 'stage_3', round: 1, p1_count: 1 }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r2',
        phase: 'stage_3',
        round: 2,
        reviewer_a: 'rev-s3-a2',
        reviewer_b: 'rev-s3-b2',
        triggered_code_change: true,
        initial_p0_count: 0,
        initial_p1_count: 1,
        initial_p2_count: 0,
      }),
    ])
    await seedRunFiles(repo, runId, files, fakeConvergeTriggered)
    const res1 = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res1.ok).toBe(false)
    expect(res1.issues.some(i => i.code === 'stage_gate_dual_review_invalid' && i.message.includes('triggered_code_change'))).toBe(true)

    // 2) Multi-round reviewer overlap (R2 vs R3) -> blocked
    const overlapR2R3 = makeStage3Manifest([
      makeStage3Review(runId, { review_round_id: 'dr-s3-r1', phase: 'stage_3', round: 1, p1_count: 1 }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r2',
        phase: 'stage_3',
        round: 2,
        reviewer_a: 'rev-s3-a2',
        reviewer_b: 'rev-s3-b2',
        triggered_code_change: true,
        initial_p1_count: 1,
      }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r3',
        phase: 'stage_3',
        round: 3,
        reviewer_a: 'rev-s3-a2',
        reviewer_b: 'rev-s3-b3',
        triggered_code_change: false,
        initial_p0_count: 0,
        initial_p1_count: 0,
        initial_p2_count: 0,
        cross_exam_completed: false,
      }),
    ])
    await seedRunFiles(repo, runId, files, overlapR2R3)
    const res2 = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res2.ok).toBe(false)
    const overlapStage3Issue = res2.issues.find(i => i.code === 'dual_review_reviewer_overlap')
    expect(overlapStage3Issue).toBeDefined()
    expect(overlapStage3Issue?.message).not.toContain('batch')
    expect(overlapStage3Issue?.hint).not.toContain('batch')

    // 3) Stage 3 round > 3 -> blocked
    const overRound = makeStage3Manifest([
      makeStage3Review(runId, { review_round_id: 'dr-s3-r1', phase: 'stage_3', round: 1, p1_count: 1 }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r4',
        phase: 'stage_3',
        round: 4,
        reviewer_a: 'rev-s3-a4',
        reviewer_b: 'rev-s3-b4',
        triggered_code_change: false,
        initial_p0_count: 0,
        initial_p1_count: 0,
        initial_p2_count: 0,
        cross_exam_completed: false,
      }),
    ])
    await seedRunFiles(repo, runId, files, overRound)
    const res3 = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res3.ok).toBe(false)
    expect(res3.issues.some(i => i.code === 'dual_review_invalid' && i.message.includes('exceeds maximum allowed rounds (3)'))).toBe(true)

    // 4) Clean R3 after R2 triggered_code_change: true with disjoint reviewers -> PASS
    const cleanR3 = makeStage3Manifest([
      makeStage3Review(runId, { review_round_id: 'dr-s3-r1', phase: 'stage_3', round: 1, p1_count: 1 }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r2',
        phase: 'stage_3',
        round: 2,
        reviewer_a: 'rev-s3-a2',
        reviewer_b: 'rev-s3-b2',
        triggered_code_change: true,
        initial_p0_count: 0,
        initial_p1_count: 1,
        initial_p2_count: 0,
      }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r3',
        phase: 'stage_3',
        round: 3,
        reviewer_a: 'rev-s3-a3',
        reviewer_b: 'rev-s3-b3',
        triggered_code_change: false,
        initial_p0_count: 0,
        initial_p1_count: 0,
        initial_p2_count: 0,
        cross_exam_completed: false,
      }),
    ])
    await seedRunFiles(repo, runId, files, cleanR3)
    const res4 = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res4.issues).toEqual([])
    expect(res4.ok).toBe(true)

    // 5) Duplicate round number among stage_3 records -> dual_review_invalid
    const dupRound = makeStage3Manifest([
      makeStage3Review(runId, { review_round_id: 'dr-s3-r1', phase: 'stage_3', round: 1, p1_count: 1 }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r2a',
        phase: 'stage_3',
        round: 2,
        reviewer_a: 'rev-s3-a2',
        reviewer_b: 'rev-s3-b2',
        triggered_code_change: true,
        initial_p1_count: 1,
      }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r2b',
        phase: 'stage_3',
        round: 2,
        reviewer_a: 'rev-s3-a3',
        reviewer_b: 'rev-s3-b3',
        triggered_code_change: false,
        initial_p0_count: 0,
        initial_p1_count: 0,
        initial_p2_count: 0,
        cross_exam_completed: false,
      }),
    ])
    await seedRunFiles(repo, runId, files, dupRound)
    const res5 = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res5.ok).toBe(false)
    const dupStage3Issue = res5.issues.find(i => i.code === 'dual_review_invalid' && i.message.includes('duplicate round'))
    expect(dupStage3Issue).toBeDefined()
    expect(dupStage3Issue?.hint).toBe('Assign a strictly unique round number (1..3) to each stage_3 record.')
    expect(dupStage3Issue?.hint).not.toContain('rework_batch')

    // 6) triggered_code_change: false with initial_p*_count !== p*_count -> dual_review_invalid
    const inconsistentCounts = makeStage3Manifest([
      makeStage3Review(runId, { review_round_id: 'dr-s3-r1', phase: 'stage_3', round: 1, p1_count: 1 }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r2',
        phase: 'stage_3',
        round: 2,
        reviewer_a: 'rev-s3-a2',
        reviewer_b: 'rev-s3-b2',
        triggered_code_change: false,
        initial_p0_count: 0,
        initial_p1_count: 1,
        initial_p2_count: 0,
        p0_count: 0,
        p1_count: 0,
        p2_count: 0,
        cross_exam_completed: false,
      }),
    ])
    await seedRunFiles(repo, runId, files, inconsistentCounts)
    const res6 = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res6.ok).toBe(false)
    expect(res6.issues.some(i => i.code === 'dual_review_invalid' && i.message.includes('triggered_code_change'))).toBe(true)

    // 7) triggered_code_change: true with cross_exam_completed: false -> dual_review_cross_exam_missing
    const missingCrossExam = makeStage3Manifest([
      makeStage3Review(runId, { review_round_id: 'dr-s3-r1', phase: 'stage_3', round: 1, p1_count: 1 }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r2',
        phase: 'stage_3',
        round: 2,
        reviewer_a: 'rev-s3-a2',
        reviewer_b: 'rev-s3-b2',
        triggered_code_change: true,
        initial_p0_count: 0,
        initial_p1_count: 1,
        initial_p2_count: 0,
        cross_exam_completed: false,
      }),
      makeStage3Review(runId, {
        review_round_id: 'dr-s3-r3',
        phase: 'stage_3',
        round: 3,
        reviewer_a: 'rev-s3-a3',
        reviewer_b: 'rev-s3-b3',
        triggered_code_change: false,
        initial_p0_count: 0,
        initial_p1_count: 0,
        initial_p2_count: 0,
        cross_exam_completed: false,
      }),
    ])
    await seedRunFiles(repo, runId, files, missingCrossExam)
    const res7 = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res7.ok).toBe(false)
    expect(res7.issues.some(i => i.code === 'dual_review_cross_exam_missing')).toBe(true)
  })

  it('PRESERVATION: allows post_finalize_rework round=3, stage_4_compare matching initial_p2=p2, and manifests without optional rework fields', async () => {
    const repo = await makeTempDir('ve-prob-a-preserve-')
    const runId = '2026-12-14_1405_prob_a_pres'
    const manifest = makeFullStageManifest(runId, {
      lifecycle_state: 'active',
      final_outcome: 'LOCAL_PASS_ONLY',
      selected_candidate: 'A',
      selected_attempt_id: 'att-a1',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      attempts: [{ attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: 'a'.repeat(64), pre_pass_report: null, changes: [] }],
      comparisons: [],
      dual_reviews: [
        makeStage3Review(runId, {
          review_round_id: 'dr-m1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-m-a',
          reviewer_b: 'rev-m-b',
          report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
        }),
        makeStage3Review(runId, {
          review_round_id: 'dr-s3-r1',
          phase: 'stage_3',
          round: 1,
          p1_count: 0,
          cross_exam_completed: false,
        }),
        makeStage3Review(runId, {
          review_round_id: 'dr-s3-fp-legacy',
          phase: 'stage_3',
          round: 2,
          reviewer_a: 'rev-s3-fp-a',
          reviewer_b: 'rev-s3-fp-b',
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
        }),
        makeStage3Review(runId, {
          review_round_id: 'dr-s4',
          phase: 'stage_4_compare',
          round: 1,
          reviewer_a: 'rev-c-a',
          reviewer_b: 'rev-c-b',
          p2_count: 1,
          triggered_code_change: false,
          initial_p0_count: 0,
          initial_p1_count: 0,
          initial_p2_count: 1,
          cross_exam_completed: true,
          report_ref: `.memory/report/${runId}/04_compare_team_vs_degraded.md`,
        }),
        makeStage3Review(runId, {
          review_round_id: 'dr-pfr3',
          phase: 'post_finalize_rework',
          round: 3,
          reviewer_a: 'rev-pfr-a',
          reviewer_b: 'rev-pfr-b',
          cross_exam_completed: false,
          report_ref: `.memory/report/${runId}/07_post_finalize_rework_r4.md`,
        }),
      ],
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-14T14:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-14T14:01:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-m1'] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-14T14:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-14T14:03:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-r1', 'dr-s3-fp-legacy'] },
      ],
    })
    await seedRunFiles(repo, runId, {
      '00_workflow_patch.md': substantive,
      '01_milestone_a_design.md': substantive,
      '02_team_pre_pass.md': substantive,
      '04_compare_team_vs_degraded.md': substantive,
      '07_post_finalize_rework_r4.md': substantive,
    }, manifest)

    const res = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res.issues).toEqual([])
    expect(res.ok).toBe(true)
  })
})

describe('VE 2.27.0: historical batch-20261213-1511 review migration compatibility (Sub-objective B)', () => {
  it('accepts migrated batch-20261213-1511 r1 (15 findings, is_final_handoff: false, no stop_reason) -> r2 -> r3 READY and fails closed on unmigrated human_architecture_decision r1', async () => {
    const repo = await makeTempDir('ve-artifacts-v227-batch-20261213-1511-')
    const draftId = '2026-12-13_0640_memory_architecture_ve_gate1_wait_agent_telemetr'
    const draftDir = join(repo, '.memory', 'foreman', 'drafts', draftId)
    const reviewsDir = join(draftDir, 'reviews')
    await mkdir(reviewsDir, { recursive: true })

    const sha3 = '8a476c9dd2e36d45621c26f1e8cd4e3fc71891267d9225c72bbd7ad96782a265'
    const sha4 = '4'.repeat(64)
    const sha6 = '7d37d608f594caa98e76e0fd4628d22ff1169bc68eb06fc50819191975c52125'

    await writeFile(
      join(draftDir, 'state.json'),
      JSON.stringify({
        schema_version: 2,
        draft_id: draftId,
        task_slug: 'memory_architecture_ve_gate1_wait_agent_telemetr',
        status: 'EXTERNAL_REVIEW',
        basis_status: 'FRESH',
        revision: 6,
        current_version_file: 'versions/v006.md',
        current_version_sha256: sha6,
        requirement: '实现方案 .memory/architecture/ve-gate1-wait-agent-telemetry-plan.md',
        requirement_sha256: SHA,
        attachment_hashes: [],
        frozen_basis_hashes: {},
        basis_override_ack: null,
        effective_lessons_sha256: SHA,
        template_sha256: SHA,
        open_blockers: [],
        head_sha: '37f97aabdc843a128a22b19e9b75028b2947ab59',
        created_at: '2026-12-13T06:40:24.484Z',
        updated_at: '2026-12-13T07:55:02.483Z',
        frozen_export_path: null,
        final_prompt_sha256: null,
        frozen_export_sha256: null,
        frozen_at: null,
        superseded_by: null,
        archived_export_path: null,
        parent_draft_id: null,
      }, null, 2),
      'utf8',
    )

    const fifteenFindings = Array.from({ length: 15 }, (_, idx) => ({
      finding_id: `F-${String(idx + 1).padStart(2, '0')}`,
      severity: idx < 3 ? 'P0' : idx < 11 ? 'P1' : 'P2',
      location: `versions/v003.md:${idx + 10}`,
      summary: `Historical finding ${idx + 1}`,
      evidence: `Evidence for finding ${idx + 1}`,
      suggestion: `Suggestion for finding ${idx + 1}`,
      status: 'OPEN',
      fixed_in_version: null,
      rationale: 'Preserved historical evidence',
    }))

    const r1Path = join(reviewsDir, 'rev-20261213-1511-r1.json')
    const baseR1 = {
      review_id: 'rev-20261213-1511-r1',
      draft_id: draftId,
      target_state: 'DRAFT',
      prompt_sha256: sha3,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      audit_batch_id: 'batch-20261213-1511',
      audit_mode: 'revisable',
      round: 1,
      max_rounds: 3,
      review_kind: 'dual_review',
      is_final_handoff: false,
      findings: fifteenFindings,
    }
    await writeFile(r1Path, JSON.stringify(baseR1, null, 2), 'utf8')

    await writeFile(
      join(reviewsDir, 'rev-20261213-1535-r2.json'),
      JSON.stringify({
        review_id: 'rev-20261213-1535-r2',
        draft_id: draftId,
        target_state: 'DRAFT',
        prompt_sha256: sha4,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        audit_batch_id: 'batch-20261213-1511',
        audit_mode: 'revisable',
        round: 2,
        max_rounds: 3,
        review_kind: 'dual_review',
        is_final_handoff: false,
        findings: [
          {
            finding_id: 'F-16',
            severity: 'P2',
            location: 'versions/v004.md:42',
            summary: 'Round 2 follow-up finding',
            evidence: 'Round 2 evidence',
            suggestion: 'Round 2 suggestion',
            status: 'OPEN',
            fixed_in_version: null,
            rationale: '',
          },
        ],
      }, null, 2),
      'utf8',
    )

    await writeFile(
      join(reviewsDir, 'rev-20261213-1549-r3.json'),
      JSON.stringify({
        review_id: 'rev-20261213-1549-r3',
        draft_id: draftId,
        target_state: 'DRAFT',
        prompt_sha256: sha6,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-20261213-1511',
        audit_mode: 'revisable',
        round: 3,
        max_rounds: 3,
        review_kind: 'dual_review',
        stop_reason: 'converged_zero_defects',
        is_final_handoff: true,
        findings: [],
      }, null, 2),
      'utf8',
    )

    // Positive: migrated r1 (no stop_reason, is_final_handoff: false) -> r2 -> r3 READY passes with 0 issues
    const migratedRes = await checkRepoArtifacts(repo)
    expect(migratedRes.issues).toEqual([])
    expect(migratedRes.ok).toBe(true)

    // Negative: unmigrated r1 carrying removed stop_reason: "human_architecture_decision" fails closed
    await writeFile(
      r1Path,
      JSON.stringify({
        ...baseR1,
        stop_reason: 'human_architecture_decision',
        is_final_handoff: true,
      }, null, 2),
      'utf8',
    )

    const unmigratedRes = await checkRepoArtifacts(repo)
    expect(unmigratedRes.ok).toBe(false)
    expect(
      unmigratedRes.issues.some(
        i =>
          i.code === 'schema_invalid' &&
          i.file.endsWith('rev-20261213-1511-r1.json') &&
          i.message.includes('stop_reason'),
      ),
    ).toBe(true)
  })
})

describe('VE 2.28.0 Problem 3: Stage 3 terminal-round (round === 3) convergence without HUMAN_DECISION_REQUIRED halt (BUG_REPRO-3 & PRESERVATION)', () => {
  const substantive = [
    '# Stage Report',
    '',
    '## Summary',
    'Verified full implementation against frozen task contract and dual-review findings across all target files.',
    'All local gates, typecheck, build, and static checks completed cleanly with recorded command output and evidence.',
    '',
    '## Verification Evidence',
    '- Dual blind review Pass 1 (independent focus), Pass 2 (swapped focus), and Pass 3 (bidirectional cross-examination) completed.',
    '- All identified defects were fixed, re-verified by original reviewers, and confirmed zero regressions across the test suite.',
    '- Artifact validation and stage gate invariants checked with zero remaining blockers.',
  ].join('\n')

  async function writeStage3Fixture(dualReviews: Record<string, unknown>[]): Promise<{ repo: string; runId: string }> {
    const repo = await makeTempDir('ve-p3-stage3-terminal-')
    const runId = '2026-12-14_1500_p3_terminal'
    const degradedDir = join(repo, '.memory/DEGRADED_REVIEW', runId)
    const reportDir = join(repo, '.memory/report', runId)
    await mkdir(degradedDir, { recursive: true })
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(degradedDir, 'task_contract.frozen.md'), substantive, 'utf8')
    await writeFile(join(degradedDir, 'compare_protocol.frozen.md'), substantive, 'utf8')
    await writeFile(join(reportDir, '00_workflow_patch.md'), substantive, 'utf8')
    await writeFile(join(reportDir, '01_milestone_a_design.md'), substantive, 'utf8')
    await writeFile(join(reportDir, '02_team_pre_pass.md'), substantive, 'utf8')
    await writeFile(
      join(degradedDir, 'manifest.json'),
      JSON.stringify(makeValidManifest({
        run_id: runId,
        repo_root: repo,
        lifecycle_state: 'active',
        status: {
          implementation_status: 'LOCAL_PASS',
          runtime_verification: 'PASS',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'NOT_RUN',
        },
        final_outcome: 'LOCAL_PASS_ONLY',
        selected_candidate: 'PENDING',
        selected_attempt_id: null,
        attempts: [{
          attempt_id: 'att-a1',
          candidate: 'A',
          parent_attempt_id: null,
          tree_sha256: 'a'.repeat(64),
          pre_pass_report: null,
          changes: [{ op: 'modify', path: 'src/a.ts', entry_type: 'file', mode: '0644', size_bytes: 10, sha256: 'a'.repeat(64) }],
        }],
        comparisons: [],
        stage_gates: [
          {
            stage: 'stage_0',
            passed: true,
            checked_at: '2026-12-14T15:00:00Z',
            required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`],
            dual_review_ids: [],
          },
          {
            stage: 'stage_1_milestone_a',
            passed: true,
            checked_at: '2026-12-14T15:05:00Z',
            required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`],
            dual_review_ids: dualReviews.filter(r => r.phase === 'milestone_a').map(r => String(r.review_round_id)),
          },
          {
            stage: 'stage_2_milestone_b',
            passed: true,
            checked_at: '2026-12-14T15:10:00Z',
            required_artifacts: [],
            dual_review_ids: [],
          },
          {
            stage: 'stage_3_pre_pass',
            passed: true,
            checked_at: '2026-12-14T15:20:00Z',
            required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`],
            dual_review_ids: dualReviews
              .filter(r => r.phase === 'stage_3')
              .map(r => String(r.review_round_id)),
          },
        ],
        dual_reviews: dualReviews,
      }), null, 2),
      'utf8',
    )
    return { repo, runId }
  }

  function makeReview(
    reviewRoundId: string,
    phase: string,
    round: number,
    reviewers: [string, string],
    extra: Record<string, unknown> = {},
  ) {
    return {
      review_round_id: reviewRoundId,
      phase,
      round,
      reviewer_a: reviewers[0],
      reviewer_b: reviewers[1],
      focus_a: 'arch',
      focus_b: 'security',
      mode: 'swapped_focus',
      swapped_focus_completed: true,
      small_scope_exemption: null,
      cross_exam_completed: true,
      p0_count: 0,
      p1_count: 0,
      p2_count: 0,
      report_ref: '.memory/report/2026-12-14_1500_p3_terminal/02_team_pre_pass.md',
      ...extra,
    }
  }

  it('BUG_REPRO-3: allows Stage 3 terminal round (round === 3) with triggered_code_change: true after 0/0/0 re-review closure', async () => {
    const { repo, runId } = await writeStage3Fixture([
      makeReview('dr-m1', 'milestone_a', 1, ['ma-a', 'ma-b'], { report_ref: '.memory/report/2026-12-14_1500_p3_terminal/01_milestone_a_design.md' }),
      makeReview('dr-s3-1', 'stage_3', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: true, initial_p1_count: 1 }),
      makeReview('dr-s3-2', 'stage_3', 2, ['s3-r2-a', 's3-r2-b'], { triggered_code_change: true, initial_p2_count: 1 }),
      makeReview('dr-s3-3', 'stage_3', 3, ['s3-r3-a', 's3-r3-b'], { triggered_code_change: true, initial_p1_count: 1 }),
    ])

    const res = await checkRepoArtifacts(repo, { runId, stage: 'stage_3_pre_pass' })
    expect(res.issues).toEqual([])
    expect(res.ok).toBe(true)
  })

  it('PRESERVATION: still blocks intermediate round (round === 2) with triggered_code_change: true and still blocks round > 3 or non-zero p1_count on round 3', async () => {
    // Intermediate round 2 with triggered_code_change: true -> MUST still fail stage_3_not_clean
    const intermediate = await writeStage3Fixture([
      makeReview('dr-m1', 'milestone_a', 1, ['ma-a', 'ma-b'], { report_ref: '.memory/report/2026-12-14_1500_p3_terminal/01_milestone_a_design.md' }),
      makeReview('dr-s3-1', 'stage_3', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: true, initial_p1_count: 1 }),
      makeReview('dr-s3-2', 'stage_3', 2, ['s3-r2-a', 's3-r2-b'], { triggered_code_change: true, initial_p2_count: 1 }),
    ])
    const resInter = await checkRepoArtifacts(intermediate.repo, { runId: intermediate.runId, stage: 'stage_3_pre_pass' })
    expect(resInter.ok).toBe(false)
    expect(resInter.issues.some(i => i.code === 'stage_gate_dual_review_invalid' && i.message.includes('cannot serve as a clean convergence round'))).toBe(true)

    // Terminal round 3 with unclosed p1_count: 1 -> MUST still fail
    const unclosed = await writeStage3Fixture([
      makeReview('dr-m1', 'milestone_a', 1, ['ma-a', 'ma-b'], { report_ref: '.memory/report/2026-12-14_1500_p3_terminal/01_milestone_a_design.md' }),
      makeReview('dr-s3-1', 'stage_3', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: true, initial_p1_count: 1 }),
      makeReview('dr-s3-2', 'stage_3', 2, ['s3-r2-a', 's3-r2-b'], { triggered_code_change: true, initial_p2_count: 1 }),
      makeReview('dr-s3-3', 'stage_3', 3, ['s3-r3-a', 's3-r3-b'], { triggered_code_change: true, p1_count: 1 }),
    ])
    const resUnclosed = await checkRepoArtifacts(unclosed.repo, { runId: unclosed.runId, stage: 'stage_3_pre_pass' })
    expect(resUnclosed.ok).toBe(false)

    // Round 4 -> MUST still fail max_rounds hard block
    const round4 = await writeStage3Fixture([
      makeReview('dr-m1', 'milestone_a', 1, ['ma-a', 'ma-b'], { report_ref: '.memory/report/2026-12-14_1500_p3_terminal/01_milestone_a_design.md' }),
      makeReview('dr-s3-1', 'stage_3', 1, ['s3-r1-a', 's3-r1-b']),
      makeReview('dr-s3-4', 'stage_3', 4, ['s3-r4-a', 's3-r4-b']),
    ])
    const resRound4 = await checkRepoArtifacts(round4.repo, { runId: round4.runId, stage: 'stage_3_pre_pass' })
    expect(resRound4.ok).toBe(false)
    expect(resRound4.issues.some(i => i.code === 'dual_review_invalid' && i.message.includes('exceeds maximum allowed rounds (3)'))).toBe(true)
  })
})

describe('strict rework enforcement (v2.30+)', () => {
  const substantive = [
    '# Rework Verification Report',
    '',
    '## Gates & Evidence',
    '- Dual blind review Pass 1 (independent focus), Pass 2 (swapped focus), and Pass 3 (bidirectional cross-examination) completed.',
    '- All identified defects were fixed, re-verified by original reviewers, and confirmed zero regressions across the test suite.',
    '- Artifact validation, stage gate invariants, typecheck, oxlint, and snapshot verification checked with zero remaining blockers.',
    '- Rework rounds strictly enforced <= 3 rounds with disjoint reviewers and clean intermediate convergence.',
  ].join('\n')

  async function writeReworkFixture(options: {
    readonly runId?: string
    readonly outcome?: 'PASS_WITHOUT_DEGRADED' | 'LOCAL_PASS_ONLY' | 'BLOCKED' | 'HUMAN_DECISION_REQUIRED'
    readonly lifecycleState?: 'active' | 'finalized'
    readonly dualReviews: readonly Record<string, unknown>[]
    readonly stageGates: readonly Record<string, unknown>[]
  }) {
    const repo = await makeTempDir('ve-rework-230-')
    const runId = options.runId ?? '2026-12-17_1837_rework_strict'
    const degradedDir = join(repo, '.memory/DEGRADED_REVIEW', runId)
    const reportDir = join(repo, '.memory/report', runId)
    await mkdir(degradedDir, { recursive: true })
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(degradedDir, 'task_contract.frozen.md'), substantive, 'utf8')
    await writeFile(join(degradedDir, 'compare_protocol.frozen.md'), substantive, 'utf8')
    const outcome = options.outcome ?? 'PASS_WITHOUT_DEGRADED'
    await writeFile(join(reportDir, '00_workflow_patch.md'), substantive, 'utf8')
    await writeFile(join(reportDir, '01_milestone_a_design.md'), substantive, 'utf8')
    await writeFile(join(reportDir, '02_team_pre_pass.md'), substantive, 'utf8')
    if (outcome !== 'BLOCKED') {
      await writeFile(join(reportDir, '03_team_final_pass.md'), substantive, 'utf8')
      await writeFile(join(reportDir, '05_fusion_c_pass.md'), substantive, 'utf8')
    }
    await writeFile(join(reportDir, '04_compare_team_vs_degraded.md'), substantive, 'utf8')
    await writeFile(join(reportDir, '06_finalize.md'), substantive, 'utf8')
    await writeFile(join(reportDir, '07_post_finalize_rework_r1.md'), substantive, 'utf8')
    const statusByOutcome = {
      PASS_WITHOUT_DEGRADED: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'DEGRADED_FAILED',
      },
      LOCAL_PASS_ONLY: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PENDING',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'DEGRADED_FAILED',
      },
      BLOCKED: {
        implementation_status: 'BLOCKED',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      HUMAN_DECISION_REQUIRED: {
        implementation_status: 'HUMAN_DECISION_REQUIRED',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
    } as const
    const status = statusByOutcome[outcome]

    const manifest = makeValidManifest({
      run_id: runId,
      repo_root: repo,
      lifecycle_state: options.lifecycleState ?? 'finalized',
      status,
      final_outcome: outcome,
      selected_candidate: outcome === 'PASS_WITHOUT_DEGRADED' ? 'A' : outcome === 'LOCAL_PASS_ONLY' ? 'A' : 'PENDING',
      selected_attempt_id: outcome === 'PASS_WITHOUT_DEGRADED' ? 'att-a1' : outcome === 'LOCAL_PASS_ONLY' ? 'att-a1' : null,
      attempts: [{
        attempt_id: 'att-a1',
        candidate: 'A',
        parent_attempt_id: null,
        tree_sha256: 'a'.repeat(64),
        pre_pass_report: `.memory/report/${runId}/02_team_pre_pass.md`,
        changes: [{ op: 'modify', path: 'src/a.ts', entry_type: 'file', mode: '0644', size_bytes: 10, sha256: 'a'.repeat(64) }],
      }],
      comparisons: [],
      stage_gates: options.stageGates,
      dual_reviews: options.dualReviews,
    })
    await writeFile(join(degradedDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    return { repo, runId }
  }

  function makeBaseReviews(runId: string): Record<string, unknown>[] {
    return [
      {
        review_round_id: 'dr-ma-1',
        phase: 'milestone_a',
        round: 1,
        reviewer_a: 'ma-a',
        reviewer_b: 'ma-b',
        focus_a: 'arch',
        focus_b: 'security',
        mode: 'swapped_focus',
        swapped_focus_completed: true,
        small_scope_exemption: null,
        cross_exam_completed: true,
        p0_count: 0,
        p1_count: 0,
        p2_count: 0,
        report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
      },
      {
        review_round_id: 'dr-s3-1',
        phase: 'stage_3',
        round: 1,
        reviewer_a: 's3-a',
        reviewer_b: 's3-b',
        focus_a: 'arch',
        focus_b: 'security',
        mode: 'swapped_focus',
        swapped_focus_completed: true,
        small_scope_exemption: null,
        cross_exam_completed: true,
        p0_count: 0,
        p1_count: 0,
        p2_count: 0,
        report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
      },
      {
        review_round_id: 'dr-s3-2',
        phase: 'stage_3',
        round: 2,
        reviewer_a: 's3-fp-a',
        reviewer_b: 's3-fp-b',
        focus_a: 'arch',
        focus_b: 'security',
        mode: 'swapped_focus',
        swapped_focus_completed: true,
        small_scope_exemption: null,
        cross_exam_completed: true,
        p0_count: 0,
        p1_count: 0,
        p2_count: 0,
        triggered_code_change: false,
        report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
      },
    ]
  }

  function makeBaseGates(runId: string, extra: readonly Record<string, unknown>[] = []): Record<string, unknown>[] {
    return [
      { stage: 'stage_0', passed: true, checked_at: '2026-12-17T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
      { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-17T10:05:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: ['dr-ma-1'] },
      { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-17T10:10:00Z', required_artifacts: [], dual_review_ids: [] },
      { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-17T10:20:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: ['dr-s3-1', 'dr-s3-2'] },
      { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-17T10:30:00Z', required_artifacts: [`.memory/report/${runId}/04_compare_team_vs_degraded.md`], dual_review_ids: [] },
      ...extra,
      { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-17T10:50:00Z', required_artifacts: [`.memory/report/${runId}/06_finalize.md`], dual_review_ids: [] },
    ]
  }

  function makeReworkReview(
    runId: string,
    reviewRoundId: string,
    phase: 'stage_5_rework' | 'post_finalize_rework',
    round: number,
    reviewers: [string, string],
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      review_round_id: reviewRoundId,
      phase,
      round,
      reviewer_a: reviewers[0],
      reviewer_b: reviewers[1],
      focus_a: 'arch',
      focus_b: 'security',
      mode: 'swapped_focus',
      swapped_focus_completed: true,
      small_scope_exemption: null,
      cross_exam_completed: true,
      p0_count: 0,
      p1_count: 0,
      p2_count: 0,
      triggered_code_change: false,
      report_ref: phase === 'stage_5_rework'
        ? `.memory/report/${runId}/05_fusion_c_pass.md`
        : `.memory/report/${runId}/07_post_finalize_rework_r1.md`,
      ...extra,
    }
  }

  it('BUG_REPRO: rejects round > 3, removed legacy flag === false, intermediate triggered_code_change === true, and reviewer overlap across stage_5_rework and post_finalize_rework', async () => {
    const runId = '2026-12-17_1837_rework_reject'

    // 1. round=4 + removed legacy flag=false on post_finalize_rework
    const badRound = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-4', 'post_finalize_rework', 4, ['pfr-a', 'pfr-b']),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resBadRound = await checkRepoArtifacts(badRound.repo, { runId, stage: 'stage_6_finalize' })
    expect(resBadRound.ok).toBe(false)
    expect(resBadRound.issues.some(i => i.code === 'dual_review_invalid' && i.message.includes('exceeds maximum allowed rounds (3)'))).toBe(true)

    // 2. intermediate round=2 with triggered_code_change: true on stage_5_rework
    const badIntermediate = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-s5-1', 'stage_5_rework', 1, ['s5-r1-a', 's5-r1-b'], { triggered_code_change: true }),
        makeReworkReview(runId, 'dr-s5-2', 'stage_5_rework', 2, ['s5-r2-a', 's5-r2-b'], { triggered_code_change: true }),
      ],
      stageGates: makeBaseGates(runId, [{ stage: 'stage_5_rework', passed: true, checked_at: '2026-12-17T10:40:00Z', required_artifacts: [`.memory/report/${runId}/05_fusion_c_pass.md`], dual_review_ids: ['dr-s5-1', 'dr-s5-2'] }]),
    })
    const resInter = await checkRepoArtifacts(badIntermediate.repo, { runId, stage: 'stage_5_rework' })
    expect(resInter.ok).toBe(false)
    expect(resInter.issues.some(i => i.code === 'stage_gate_dual_review_invalid' && i.message.includes('cannot serve as a clean convergence round'))).toBe(true)

    // 3. post_finalize_rework reusing a reviewer from stage_5_rework
    const badOverlap = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-s5-1', 'stage_5_rework', 1, ['s5-a', 's5-b']),
        makeReworkReview(runId, 'dr-pfr-1', 'post_finalize_rework', 1, ['s5-a', 'pfr-b']),
      ],
      stageGates: makeBaseGates(runId, [{ stage: 'stage_5_rework', passed: true, checked_at: '2026-12-17T10:40:00Z', required_artifacts: [`.memory/report/${runId}/05_fusion_c_pass.md`], dual_review_ids: ['dr-s5-1'] }]),
    })
    const resOverlap = await checkRepoArtifacts(badOverlap.repo, { runId, stage: 'stage_6_finalize' })
    expect(resOverlap.ok).toBe(false)
    expect(resOverlap.issues.some(i => i.code === 'dual_review_reviewer_overlap' && i.message.includes('reuses a reviewer'))).toBe(true)

    // 4. unregistered stage_5_rework caught by stage_6_finalize fallback
    const unregisteredS5 = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-s5-unreg', 'stage_5_rework', 1, ['s3-fp-a', 's5-x']),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resUnreg = await checkRepoArtifacts(unregisteredS5.repo, { runId, stage: 'stage_6_finalize' })
    expect(resUnreg.ok).toBe(false)
    expect(resUnreg.issues.some(i => i.code === 'dual_review_reviewer_overlap' && i.message.includes('reuses a reviewer'))).toBe(true)

    // 5. LOCAL_PASS_ONLY still validates post_finalize_rework at stage_6_finalize
    const localPass = await writeReworkFixture({
      runId,
      outcome: 'LOCAL_PASS_ONLY',
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-lp', 'post_finalize_rework', 2, ['pfr-lp-a', 'pfr-lp-b'], { triggered_code_change: true }),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resLocalPass = await checkRepoArtifacts(localPass.repo, { runId, stage: 'stage_6_finalize' })
    expect(resLocalPass.ok).toBe(false)
    expect(resLocalPass.issues.some(i => i.code === 'stage_gate_dual_review_invalid')).toBe(true)
  })

  it('PRESERVATION: allows terminal round 3 convergence, skips strict convergence on BLOCKED/HUMAN_DECISION_REQUIRED, and preserves historical pre-cutoff runs', async () => {
    const runId = '2026-12-17_1837_rework_pass'

    // 1. Terminal round 3 convergence with disjoint reviewers and triggered_code_change: true -> PASS
    const terminalR3 = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-1', 'post_finalize_rework', 1, ['pfr-1a', 'pfr-1b'], { triggered_code_change: true }),
        makeReworkReview(runId, 'dr-pfr-2', 'post_finalize_rework', 2, ['pfr-2a', 'pfr-2b'], { triggered_code_change: true }),
        makeReworkReview(runId, 'dr-pfr-3', 'post_finalize_rework', 3, ['pfr-3a', 'pfr-3b'], { triggered_code_change: true }),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resR3 = await checkRepoArtifacts(terminalR3.repo, { runId, stage: 'stage_6_finalize' })
    expect(resR3.issues).toEqual([])
    expect(resR3.ok).toBe(true)

    // 2. BLOCKED / HUMAN_DECISION_REQUIRED with unclosed intermediate rework -> not false-positived at stage_6_finalize
    for (const outcome of ['BLOCKED', 'HUMAN_DECISION_REQUIRED'] as const) {
      const blocked = await writeReworkFixture({
        runId,
        outcome,
        dualReviews: [
          ...makeBaseReviews(runId),
          makeReworkReview(runId, 'dr-pfr-open', 'post_finalize_rework', 1, ['pfr-open-a', 'pfr-open-b'], {
            triggered_code_change: true,
            p1_count: 1,
          }),
        ],
        stageGates: makeBaseGates(runId),
      })
      const resBlocked = await checkRepoArtifacts(blocked.repo, { runId, stage: 'stage_6_finalize' })
      expect(resBlocked.issues).toEqual([])
      expect(resBlocked.ok).toBe(true)
    }

    // 3. No hardcoded date cutoff: older runId with round=4 is unconditionally rejected
    const olderRunId = '2026-12-16_2359_no_cutoff_rework'
    const older = await writeReworkFixture({
      runId: olderRunId,
      dualReviews: [
        ...makeBaseReviews(olderRunId),
        makeReworkReview(olderRunId, 'dr-pfr-old', 'post_finalize_rework', 4, ['old-a', 'old-b'], {
          triggered_code_change: true,
        }),
      ],
      stageGates: makeBaseGates(olderRunId),
    })
    const resOlder = await checkRepoArtifacts(older.repo, { runId: olderRunId, stage: 'stage_6_finalize' })
    expect(resOlder.ok).toBe(false)
    expect(resOlder.issues.some(i => i.code === 'dual_review_invalid' && i.message.includes('exceeds maximum allowed rounds (3)'))).toBe(true)
  })

  it('BUG_REPRO (2.31.0): allows >= 4 independent post_finalize_rework batches and multi-batch stage_5_rework while enforcing per-batch <= 3 cap, duplicate-round rejection, anti-masking, and cross-batch reviewer disjointness', async () => {
    const runId = '2026-12-18_1547_rework_batches'

    // 1. Oracle 1 (BUG_REPRO): 4 independent post_finalize_rework batches
    // (rework_batch: 1..4), each round=1 clean 0/0/0, disjoint reviewers -> PASS
    const fourBatches = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-b1-r1', 'post_finalize_rework', 1, ['b1-a', 'b1-b'], { rework_batch: 1 }),
        makeReworkReview(runId, 'dr-pfr-b2-r1', 'post_finalize_rework', 1, ['b2-a', 'b2-b'], { rework_batch: 2 }),
        makeReworkReview(runId, 'dr-pfr-b3-r1', 'post_finalize_rework', 1, ['b3-a', 'b3-b'], { rework_batch: 3 }),
        makeReworkReview(runId, 'dr-pfr-b4-r1', 'post_finalize_rework', 1, ['b4-a', 'b4-b'], { rework_batch: 4 }),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resFour = await checkRepoArtifacts(fourBatches.repo, { runId, stage: 'stage_6_finalize' })
    expect(resFour.issues).toEqual([])
    expect(resFour.ok).toBe(true)

    // 2. PRESERVATION: same batch round=4 -> dual_review_invalid (exceeds maximum allowed rounds (3))
    const sameBatchR4 = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-b2-r4', 'post_finalize_rework', 4, ['r4-a', 'r4-b'], { rework_batch: 2 }),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resSameBatchR4 = await checkRepoArtifacts(sameBatchR4.repo, { runId, stage: 'stage_6_finalize' })
    expect(resSameBatchR4.ok).toBe(false)
    expect(
      resSameBatchR4.issues.some(
        i => i.code === 'dual_review_invalid'
          && i.message.includes('batch 2')
          && i.message.includes('exceeds maximum allowed rounds (3)'),
      ),
    ).toBe(true)

    // 3. PRESERVATION: duplicate round=1 within same batch (implicit omitted vs
    // explicit batch 1) -> dual_review_invalid (duplicate round + batch <n>)
    const dupSameBatch = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-b1-implicit', 'post_finalize_rework', 1, ['imp-a', 'imp-b']),
        makeReworkReview(runId, 'dr-pfr-b1-explicit', 'post_finalize_rework', 1, ['exp-a', 'exp-b'], { rework_batch: 1 }),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resDupSameBatch = await checkRepoArtifacts(dupSameBatch.repo, { runId, stage: 'stage_6_finalize' })
    expect(resDupSameBatch.ok).toBe(false)
    expect(
      resDupSameBatch.issues.some(
        i => i.code === 'dual_review_invalid'
          && i.message.includes('duplicate round 1')
          && i.message.includes('batch 1'),
      ),
    ).toBe(true)

    // 4. PRESERVATION: intermediate round < 3 with triggered_code_change: true in batch 2
    // without round 2 in batch 2 -> rejected (not masked by batch 1 round 2)
    const unclosedIntermediate = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-b1-r1', 'post_finalize_rework', 1, ['m1-a', 'm1-b'], {
          rework_batch: 1,
          triggered_code_change: true,
          initial_p1_count: 1,
        }),
        makeReworkReview(runId, 'dr-pfr-b1-r2', 'post_finalize_rework', 2, ['m2-a', 'm2-b'], { rework_batch: 1 }),
        makeReworkReview(runId, 'dr-pfr-b2-r1', 'post_finalize_rework', 1, ['m3-a', 'm3-b'], {
          rework_batch: 2,
          triggered_code_change: true,
          initial_p1_count: 1,
        }),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resUnclosed = await checkRepoArtifacts(unclosedIntermediate.repo, { runId, stage: 'stage_6_finalize' })
    expect(resUnclosed.ok).toBe(false)
    expect(
      resUnclosed.issues.some(
        i => i.code === 'stage_gate_dual_review_invalid'
          && i.message.includes('dr-pfr-b2-r1')
          && i.message.includes('batch 2'),
      ),
    ).toBe(true)

    // 5. Anti-masking (post_finalize_rework): batch 1 round=2 (0/0/0) does NOT mask batch 2 round=1 with open p1_count=1
    const maskedPfr = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-b1-r1', 'post_finalize_rework', 1, ['mp1-a', 'mp1-b'], {
          rework_batch: 1,
          triggered_code_change: true,
          initial_p1_count: 1,
        }),
        makeReworkReview(runId, 'dr-pfr-b1-r2', 'post_finalize_rework', 2, ['mp2-a', 'mp2-b'], { rework_batch: 1 }),
        makeReworkReview(runId, 'dr-pfr-b2-r1', 'post_finalize_rework', 1, ['mp3-a', 'mp3-b'], {
          rework_batch: 2,
          p1_count: 1,
        }),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resMaskedPfr = await checkRepoArtifacts(maskedPfr.repo, { runId, stage: 'stage_6_finalize' })
    expect(resMaskedPfr.ok).toBe(false)
    expect(
      resMaskedPfr.issues.some(
        i => i.code === 'stage_gate_defects_open'
          && i.message.includes('dr-pfr-b2-r1')
          && i.message.includes('batch 2'),
      ),
    ).toBe(true)

    // 6. Anti-masking (stage_5_rework): batch 1 round=2 does NOT mask batch 2 round=1 unbound in stage_gates or with open defects
    const maskedS5 = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-s5-b1-r1', 'stage_5_rework', 1, ['s5m1-a', 's5m1-b'], {
          rework_batch: 1,
          triggered_code_change: true,
          initial_p1_count: 1,
        }),
        makeReworkReview(runId, 'dr-s5-b1-r2', 'stage_5_rework', 2, ['s5m2-a', 's5m2-b'], { rework_batch: 1 }),
        makeReworkReview(runId, 'dr-s5-b2-r1', 'stage_5_rework', 1, ['s5m3-a', 's5m3-b'], {
          rework_batch: 2,
          p1_count: 1,
        }),
      ],
      stageGates: makeBaseGates(runId, [
        {
          stage: 'stage_5_rework',
          passed: true,
          checked_at: '2026-12-18T10:40:00Z',
          required_artifacts: [],
          dual_review_ids: ['dr-s5-b1-r2'],
        },
      ]),
    })
    const resMaskedS5 = await checkRepoArtifacts(maskedS5.repo, { runId, stage: 'stage_5_rework' })
    expect(resMaskedS5.ok).toBe(false)
    expect(resMaskedS5.issues.some(i => i.code === 'stage_gate_defects_open' && i.message.includes('dr-s5-b2-r1'))).toBe(true)
    expect(resMaskedS5.issues.some(i => i.code === 'stage_gate_dual_review_unbound' && i.message.includes('dr-s5-b2-r1'))).toBe(true)

    // 7. Valid multi-batch stage_5_rework (both batch final rounds bound in stage_gates) -> PASS
    const validMultiS5 = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-s5-b1-r1', 'stage_5_rework', 1, ['s5v1-a', 's5v1-b'], { rework_batch: 1 }),
        makeReworkReview(runId, 'dr-s5-b2-r1', 'stage_5_rework', 1, ['s5v2-a', 's5v2-b'], { rework_batch: 2 }),
      ],
      stageGates: makeBaseGates(runId, [
        {
          stage: 'stage_5_rework',
          passed: true,
          checked_at: '2026-12-18T10:40:00Z',
          required_artifacts: [],
          dual_review_ids: ['dr-s5-b1-r1', 'dr-s5-b2-r1'],
        },
      ]),
    })
    const resValidMultiS5 = await checkRepoArtifacts(validMultiS5.repo, { runId, stage: 'stage_5_rework' })
    expect(resValidMultiS5.issues).toEqual([])
    expect(resValidMultiS5.ok).toBe(true)

    // 8. Cross-batch reviewer overlap (batch 2 reuses reviewer from batch 1) -> dual_review_reviewer_overlap
    const crossBatchOverlap = await writeReworkFixture({
      runId,
      dualReviews: [
        ...makeBaseReviews(runId),
        makeReworkReview(runId, 'dr-pfr-b1-r1', 'post_finalize_rework', 1, ['ov-a', 'ov-b'], { rework_batch: 1 }),
        makeReworkReview(runId, 'dr-pfr-b2-r1', 'post_finalize_rework', 1, ['ov-a', 'ov-c'], { rework_batch: 2 }),
      ],
      stageGates: makeBaseGates(runId),
    })
    const resCrossOverlap = await checkRepoArtifacts(crossBatchOverlap.repo, { runId, stage: 'stage_6_finalize' })
    expect(resCrossOverlap.ok).toBe(false)
    expect(
      resCrossOverlap.issues.some(
        i => i.code === 'dual_review_reviewer_overlap'
          && i.message.includes('dr-pfr-b2-r1')
          && i.message.includes('batch 2'),
      ),
    ).toBe(true)
  })

  it('BUG_REPRO (2.34.0 Bug 2): supports unified stage_3 sequence (<= 3 rounds, gapless, R1 clean convergence, optional removed legacy flag, no legacy mixing, rework disjointness)', async () => {
    const runId = '2026-12-18_1900_unified_stage3'

    const makeStage3Record = (
      id: string,
      round: number,
      reviewers: readonly [string, string],
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      review_round_id: id,
      phase: 'stage_3',
      round,
      reviewer_a: reviewers[0],
      reviewer_b: reviewers[1],
      focus_a: 'arch-correctness',
      focus_b: 'tests-gates',
      mode: 'swapped_focus',
      swapped_focus_completed: true,
      small_scope_exemption: null,
      p0_count: 0,
      p1_count: 0,
      p2_count: 0,
      cross_exam_completed: false,
      report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
      ...extra,
    })

    const makeMilestoneARecord = (
      id: string,
      round: number,
      reviewers: readonly [string, string],
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      review_round_id: id,
      phase: 'milestone_a',
      round,
      reviewer_a: reviewers[0],
      reviewer_b: reviewers[1],
      focus_a: 'arch',
      focus_b: 'exec',
      mode: 'swapped_focus',
      swapped_focus_completed: true,
      small_scope_exemption: null,
      p0_count: 0,
      p1_count: 0,
      p2_count: 0,
      cross_exam_completed: false,
      report_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
      ...extra,
    })

    const makeUnifiedGates = (
      stage3Ids: readonly string[],
      maIds: readonly string[] = ['dr-ma-1'],
      extra: readonly Record<string, unknown>[] = [],
    ): readonly Record<string, unknown>[] => [
      { stage: 'stage_0', passed: true, checked_at: '2026-12-18T10:00:00Z', required_artifacts: [`.memory/report/${runId}/00_workflow_patch.md`], dual_review_ids: [] },
      { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-18T10:10:00Z', required_artifacts: [`.memory/report/${runId}/01_milestone_a_design.md`], dual_review_ids: maIds },
      { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-18T10:20:00Z', required_artifacts: [], dual_review_ids: [] },
      { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-18T10:30:00Z', required_artifacts: [`.memory/report/${runId}/02_team_pre_pass.md`], dual_review_ids: stage3Ids },
      { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-18T10:35:00Z', required_artifacts: [], dual_review_ids: [] },
      ...extra,
      { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-18T10:50:00Z', required_artifacts: [`.memory/report/${runId}/06_finalize.md`, `.memory/report/${runId}/03_team_final_pass.md`], dual_review_ids: [] },
    ]

    // 1. R1 clean 0/0/0 (triggered_code_change: false, removed legacy flag omitted) converges directly
    const r1Clean = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: false }),
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1']),
    })
    const resR1Clean = await checkRepoArtifacts(r1Clean.repo, { runId, stage: 'stage_3_pre_pass' })
    expect(resR1Clean.issues).toEqual([])
    expect(resR1Clean.ok).toBe(true)

    // 2. R1 triggered_code_change: true without R2 is rejected
    const r1Dirty = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], {
          triggered_code_change: true,
          initial_p1_count: 1,
          cross_exam_completed: true,
        }),
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1']),
    })
    const resR1Dirty = await checkRepoArtifacts(r1Dirty.repo, { runId, stage: 'stage_3_pre_pass' })
    expect(resR1Dirty.ok).toBe(false)
    expect(resR1Dirty.issues.some(i => i.code === 'stage_gate_dual_review_invalid')).toBe(true)

    // 3. R1 -> R2 -> R3 terminal convergence with disjoint reviewers passes
    const r3Terminal = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: true, initial_p1_count: 1, cross_exam_completed: true }),
        makeStage3Record('dr-s3-r2', 2, ['s3-r2-a', 's3-r2-b'], { triggered_code_change: true, initial_p2_count: 1, cross_exam_completed: true }),
        makeStage3Record('dr-s3-r3', 3, ['s3-r3-a', 's3-r3-b'], { triggered_code_change: true, initial_p2_count: 1, cross_exam_completed: true }),
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1', 'dr-s3-r2', 'dr-s3-r3']),
    })
    const resR3 = await checkRepoArtifacts(r3Terminal.repo, { runId, stage: 'stage_3_pre_pass' })
    expect(resR3.issues).toEqual([])
    expect(resR3.ok).toBe(true)

    // 4. Gapless violation: R1 -> R3 (skipping R2) is rejected
    const gapSkip = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: true, cross_exam_completed: true }),
        makeStage3Record('dr-s3-r3', 3, ['s3-r3-a', 's3-r3-b'], { triggered_code_change: false }),
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1', 'dr-s3-r3']),
    })
    const resGap = await checkRepoArtifacts(gapSkip.repo, { runId, stage: 'stage_3_pre_pass' })
    expect(resGap.ok).toBe(false)
    expect(resGap.issues.some(i => i.code === 'stage_gate_dual_review_missing' && i.message.includes('predecessor round 2'))).toBe(true)

    // 5. Removed legacy phase names are rejected unconditionally at schema validation
    const removedLegacyPhase = ['stage_3', 'initial'].join('_')
    const legacyPhaseRun = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b']),
        { ...makeStage3Record('dr-s3-legacy', 1, ['s3-leg-a', 's3-leg-b']), phase: removedLegacyPhase },
      ],
      stageGates: makeUnifiedGates(['dr-s3-legacy']),
    })
    const resLegacyPhase = await checkRepoArtifacts(legacyPhaseRun.repo, { runId, stage: 'stage_3_pre_pass' })
    expect(resLegacyPhase.ok).toBe(false)
    expect(resLegacyPhase.issues.some(i => i.code === 'schema_invalid' && i.message.includes('field "phase"'))).toBe(true)

    // 6. post_finalize_rework passes when disjoint from stage_3 and fails when overlapping a stage_3 reviewer
    const pfrNoFlag = makeReworkReview(runId, 'dr-pfr-b1-r1', 'post_finalize_rework', 1, ['pfr-a', 'pfr-b'], { rework_batch: 1 })
    const pfrValid = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: false }),
        pfrNoFlag,
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1']),
    })
    const resPfrValid = await checkRepoArtifacts(pfrValid.repo, { runId, stage: 'stage_6_finalize' })
    expect(resPfrValid.issues).toEqual([])
    expect(resPfrValid.ok).toBe(true)

    const pfrOverlapRecord = makeReworkReview(runId, 'dr-pfr-ov', 'post_finalize_rework', 1, ['s3-r1-a', 'pfr-z'], { rework_batch: 1 })
    const pfrOverlap = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: false }),
        pfrOverlapRecord,
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1']),
    })
    const resPfrOverlap = await checkRepoArtifacts(pfrOverlap.repo, { runId, stage: 'stage_6_finalize' })
    expect(resPfrOverlap.ok).toBe(false)
    expect(resPfrOverlap.issues.some(i => i.code === 'dual_review_reviewer_overlap' && i.message.includes('dr-pfr-ov'))).toBe(true)

    // 7. milestone_a omitting removed legacy flag on round 2 still enforces reviewer disjointness
    const maOverlap = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b'], { p1_count: 1, cross_exam_completed: true }),
        makeMilestoneARecord('dr-ma-2', 2, ['ma-a', 'ma-c']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: false }),
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1'], ['dr-ma-1', 'dr-ma-2']),
    })
    const resMaOverlap = await checkRepoArtifacts(maOverlap.repo, { runId, stage: 'stage_1_milestone_a' })
    expect(resMaOverlap.ok).toBe(false)
    expect(resMaOverlap.issues.some(i => i.code === 'dual_review_reviewer_overlap' && i.message.includes('dr-ma-2'))).toBe(true)

    // 8. milestone_a duplicate round number is rejected (dual_review_invalid + duplicate round)
    const maDup = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1a', 1, ['ma-a', 'ma-b']),
        makeMilestoneARecord('dr-ma-1b', 1, ['ma-c', 'ma-d']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: false }),
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1'], ['dr-ma-1a', 'dr-ma-1b']),
    })
    const resMaDup = await checkRepoArtifacts(maDup.repo, { runId, stage: 'stage_1_milestone_a' })
    expect(resMaDup.ok).toBe(false)
    expect(resMaDup.issues.some(i => i.code === 'dual_review_invalid' && i.message.includes('duplicate round 1'))).toBe(true)

    // 9. stage_5_rework & post_finalize_rework reject gap-skipping directly to round 3 (must progress 1 -> 2 -> 3)
    const pfrGapSkip = await writeReworkFixture({
      runId,
      dualReviews: [
        makeMilestoneARecord('dr-ma-1', 1, ['ma-a', 'ma-b']),
        makeStage3Record('dr-s3-r1', 1, ['s3-r1-a', 's3-r1-b'], { triggered_code_change: false }),
        makeReworkReview(runId, 'dr-pfr-skip-r3', 'post_finalize_rework', 3, ['pfr-skip-a', 'pfr-skip-b'], {
          rework_batch: 1,
          triggered_code_change: true,
        }),
      ],
      stageGates: makeUnifiedGates(['dr-s3-r1']),
    })
    const resPfrGap = await checkRepoArtifacts(pfrGapSkip.repo, { runId, stage: 'stage_6_finalize' })
    expect(resPfrGap.ok).toBe(false)
    expect(resPfrGap.issues.some(i => i.code === 'stage_gate_dual_review_missing' && i.message.includes('predecessor round 2'))).toBe(true)
  })
})

describe('BUG_REPRO (2.34.0): unscoped terminal-artifact skip & strict scoped enforcement', () => {
  it('unscoped checkRepoArtifacts skips finalized runs and terminal drafts (0 false positives) while catching active defects and strictly validating explicit runId', async () => {
    const repo = await makeTempDir('ve-terminal-skip-')
    const finalizedRunId = '2026-12-10_0900_old_finalized'
    const activeRunId = '2026-12-18_1200_active_bad'
    const sha = 'b'.repeat(64)

    // 1. Finalized historical run with legacy removed field (skipped by unscoped scan, caught by explicit { runId })
    const finDir = join(repo, '.memory', 'DEGRADED_REVIEW', finalizedRunId)
    await mkdir(finDir, { recursive: true })
    await writeFile(
      join(finDir, 'manifest.json'),
      JSON.stringify({ schema_version: 2, run_id: finalizedRunId, lifecycle_state: 'finalized', legacy_removed_key: true }),
      'utf8',
    )

    // 2. Terminal drafts (FROZEN, CLOSED, SUPERSEDED) with bad/legacy review JSONs (skipped by unscoped scan)
    const terminalDraftIds: string[] = []
    for (const [idx, status] of (['FROZEN', 'CLOSED', 'SUPERSEDED'] as const).entries()) {
      const dId = `2026-12-10_090${idx}_term_${status.toLowerCase()}`
      terminalDraftIds.push(dId)
      const dDir = join(repo, '.memory', 'foreman', 'drafts', dId)
      await mkdir(join(dDir, 'reviews'), { recursive: true })
      await writeFile(join(dDir, 'state.json'), JSON.stringify({ schema_version: 2, draft_id: dId, status }), 'utf8')
      await writeFile(join(dDir, 'reviews', 'r1.json'), JSON.stringify({ invalid_review: true }), 'utf8')
    }

    // Unscoped scan on repo with only terminal artifacts -> ok: true, checkedCount: 0, issues: []
    const cleanTerminal = await checkRepoArtifacts(repo)
    expect(cleanTerminal.ok).toBe(true)
    expect(cleanTerminal.checkedCount).toBe(0)
    expect(cleanTerminal.issues).toEqual([])

    // Explicit { runId } still strictly validates the finalized run -> ok: false
    const scopedFinalized = await checkRepoArtifacts(repo, { runId: finalizedRunId })
    expect(scopedFinalized.ok).toBe(false)
    expect(scopedFinalized.issues.some(i => i.code === 'schema_invalid')).toBe(true)

    // Explicit checkDraftGates still strictly rejects all 3 terminal drafts -> ok: false
    for (const dId of terminalDraftIds) {
      const gateRes = await checkDraftGates(repo, dId)
      expect(gateRes.ok).toBe(false)
    }

    // 3. Add active run with schema error + active EXTERNAL_REVIEW draft with bad review -> unscoped scan catches both
    const actDir = join(repo, '.memory', 'DEGRADED_REVIEW', activeRunId)
    await mkdir(actDir, { recursive: true })
    await writeFile(
      join(actDir, 'manifest.json'),
      JSON.stringify({ schema_version: 2, run_id: activeRunId, lifecycle_state: 'active' }),
      'utf8',
    )
    const activeDraftId = '2026-12-18_1201_active_draft'
    const activeDraftDir = join(repo, '.memory', 'foreman', 'drafts', activeDraftId)
    await mkdir(join(activeDraftDir, 'reviews'), { recursive: true })
    await writeFile(
      join(activeDraftDir, 'state.json'),
      JSON.stringify({ ...makeValidDraftState(activeDraftId), status: 'EXTERNAL_REVIEW', current_version_sha256: sha }),
      'utf8',
    )
    await writeFile(join(activeDraftDir, 'reviews', 'r1.json'), JSON.stringify({ review_id: '' }), 'utf8')

    const activeScan = await checkRepoArtifacts(repo)
    expect(activeScan.ok).toBe(false)
    expect(activeScan.checkedCount).toBe(3)
    expect(activeScan.issues.some(i => i.file.includes(activeRunId) && i.code === 'schema_invalid')).toBe(true)
    expect(activeScan.issues.some(i => i.file.includes(activeDraftId) && i.kind === 'external_review')).toBe(true)
    expect(activeScan.issues.some(i => i.file.includes(finalizedRunId))).toBe(false)
    for (const dId of terminalDraftIds) {
      expect(activeScan.issues.some(i => i.file.includes(dId))).toBe(false)
    }

    // 4. Complementarity between TERMINAL_DRAFT_STATUSES and DRAFT_STATUSES
    const mutableStatuses = DRAFT_STATUSES.filter(st => !TERMINAL_DRAFT_STATUSES.has(st))
    expect([...TERMINAL_DRAFT_STATUSES].sort()).toEqual(['CLOSED', 'FROZEN', 'SUPERSEDED'])
    expect([...mutableStatuses].sort()).toEqual(['DRAFTING', 'EXTERNAL_REVIEW', 'READY_TO_FREEZE', 'WAITING_USER'])
  })
})
