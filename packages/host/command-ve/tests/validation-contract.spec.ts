import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import { CommandId } from '@deepseek-ai/dsh-commands/brand'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkRepoArtifacts,
  formatRepoArtifactsReport,
  partitionArtifactIssuesForRole,
} from '../src/artifacts.ts'
import { parseVeCommand } from '../src/cli.ts'
import { checkDraftGates, createDraft } from '../src/drafts.ts'
import {
  buildForemanFollowupPrompt,
  executeVeCommand,
  formatDraftGateCheckResult,
} from '../src/handler.ts'
import { sha256Hex, validateRelativePath } from '../src/path-safety.ts'
import {
  validateDecisionJournalEntry,
  validateDraftState,
  validateExternalReviewBatches,
  validateExternalReviewRecord,
  validateProposalRecord,
  validateRunManifest,
} from '../src/schemas.ts'
import { validateManifestTransition } from '../src/state-machine.ts'
import type { ArtifactValidationIssue, ExternalReviewRecord } from '../src/types.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) break
    count += 1
    pos = idx + needle.length
  }
  return count
}

async function snapshotDirTree(root: string): Promise<string[]> {
  const entries: string[] = []
  async function walk(current: string, relPrefix: string): Promise<void> {
    const names = (await readdir(current)).sort()
    for (const name of names) {
      const abs = join(current, name)
      const rel = relPrefix.length > 0 ? `${relPrefix}/${name}` : name
      const st = await stat(abs)
      if (st.isDirectory()) {
        entries.push(`D:${rel}`)
        await walk(abs, rel)
      } else {
        entries.push(`F:${rel}:${st.size}`)
      }
    }
  }
  await walk(root, '')
  return entries
}

function makeValidManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 2,
    run_id: '2026-12-09_test_run',
    repo_root: '/tmp/repo',
    draft_id: '2026-12-09_draft',
    task_prompt: '.memory/prompt/2026-12-09_draft.md',
    task_prompt_sha256: 'a'.repeat(64),
    lifecycle_state: 'active',
    status: {
      implementation_status: 'IN_PROGRESS',
      runtime_verification: 'NOT_REQUESTED',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'NOT_RUN',
    },
    final_outcome: 'LOCAL_PASS_ONLY',
    selected_candidate: 'PENDING',
    selected_attempt_id: null,
    base_head: '0123456',
    stage0_tmp_dir: '/tmp/stage0',
    base_tree_hash_algorithm: 'sha256-sorted-relpath-type-mode-hash',
    base_a_tree_manifest_sha256: 'b'.repeat(64),
    base_b_tree_manifest_sha256: null,
    frozen_contracts: {},
    runtime_meta: {},
    attempts: [],
    comparisons: [],
    verifications: [],
    applied_lessons: [],
    new_proposal_ids: [],
    ...overrides,
  }
}

function makeValidExternalReview(overrides: Partial<ExternalReviewRecord> = {}): ExternalReviewRecord {
  return {
    review_id: 'rev-001',
    draft_id: '2026-12-09_draft',
    target_state: 'DRAFT',
    prompt_sha256: 'c'.repeat(64),
    start_sha256_verified: true,
    end_sha256_verified: true,
    verdict: 'READY',
    findings: [],
    audit_batch_id: 'batch-1',
    audit_mode: 'revisable',
    round: 1,
    max_rounds: 3,
    review_kind: 'initial_dual',
    ...overrides,
  }
}

function makeFakeContext(cwd: string): Context {
  return {
    get: (name: string) => (name === 'workingDirectory' ? { get: () => cwd } : undefined),
  } as never
}

function makeFakeInvocation(rawInput: string, cwd: string): CommandInvocation {
  const agent: Agent = {
    session: { header: { cwd } },
    followup: vi.fn(),
  } as never
  return {
    commandId: CommandId('cmd-ve-validation-test'),
    agent,
    rawInput,
    attachments: [],
    signal: new AbortController().signal,
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('validation-contract [BUG_REPRO]', () => {
  it('includes complete allowed enum values in schema errors across manifest, proposal, journal, draft state, and external review', () => {
    const manifestRes = validateRunManifest(
      makeValidManifest({
        status: {
          implementation_status: 'BAD_IMPL',
          runtime_verification: 'NOT_REQUESTED',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'BAD_CMP',
        },
        final_outcome: 'BAD_OUTCOME',
        dual_reviews: [
          {
            review_round_id: 'r1',
            phase: 'bad_phase',
            round: 1,
            reviewer_a: 'a',
            reviewer_b: 'b',
            focus_a: 'f1',
            focus_b: 'f2',
            mode: 'swapped_focus',
            swapped_focus_completed: true,
            small_scope_exemption: null,
            is_fresh_pair: false,
            p0_count: 0,
            p1_count: 0,
            p2_count: 0,
            cross_exam_completed: false,
            report_ref: '.memory/report/r/x.md',
          },
        ],
        stage_gates: [
          {
            stage: 'bad_stage',
            passed: true,
            checked_at: '2026-12-09T00:00:00.000Z',
            required_artifacts: [],
            dual_review_ids: [],
          },
        ],
      }),
      'manifest.json',
    )
    expect(manifestRes.ok).toBe(false)
    if (!manifestRes.ok) {
      const joined = manifestRes.errors.join('\n')
      expect(joined).toContain('Allowed: milestone_a | stage_3_initial | stage_3_fresh_pair | stage_4_compare | stage_5_rework | post_finalize_rework.')
      expect(joined).toContain('Allowed: stage_0 | stage_1_milestone_a | stage_2_milestone_b | stage_3_pre_pass | stage_4_compare | stage_5_rework | stage_6_finalize.')
      expect(joined).toContain('Allowed: IN_PROGRESS | TEAM_MODE_REQUIRED | LOCAL_PASS | BLOCKED | HUMAN_DECISION_REQUIRED.')
      expect(joined).toContain('Allowed: NOT_RUN | VALID | BASE_MISMATCH | EVIDENCE_UNAVAILABLE | DEGRADED_FAILED | DEGRADED_PROTOCOL_VIOLATION.')
      expect(joined).toContain('PASS_WITH_EVIDENCE_WAIVER')
    }

    const proposalRes = validateProposalRecord(
      { prop_id: 'P1', run_id: 'r1', target_file: '03-lessons.md', summary: 's', patch: 'p', status: 'bad' },
      'queue.jsonl:1',
    )
    expect(proposalRes.ok).toBe(false)
    if (!proposalRes.ok) {
      expect(proposalRes.errors[0]).toContain('Allowed: unreviewed | merged_global | local_only | rejected | deferred.')
    }

    const journalRes = validateDecisionJournalEntry(
      {
        decision_id: 'd1',
        prop_id: 'P1',
        decision_revision: 1,
        decision: 'bad_dec',
        stage: 'bad_stage',
        expected_patch_sha256: 'a'.repeat(64),
        target_file: '03-lessons.md',
        source_repo: null,
        timestamp: '2026-12-09T00:00:00.000Z',
      },
      'journal.jsonl:1',
    )
    expect(journalRes.ok).toBe(false)
    if (!journalRes.ok) {
      expect(journalRes.errors.join('\n')).toContain('Allowed: merged_global | local_only | rejected | deferred.')
      expect(journalRes.errors.join('\n')).toContain('Allowed: started | global_applied | ledger_committed | source_synced.')
    }

    const draftRes = validateDraftState(
      {
        schema_version: 2,
        draft_id: 'd1',
        task_slug: 'slug',
        status: 'BAD_STATUS',
        basis_status: 'FRESH',
        revision: 1,
        current_version_file: 'versions/v001.md',
        current_version_sha256: 'a'.repeat(64),
        requirement: 'req',
        requirement_sha256: 'b'.repeat(64),
        attachment_hashes: [],
        frozen_basis_hashes: {},
        basis_override_ack: null,
        effective_lessons_sha256: null,
        template_sha256: null,
        open_blockers: [],
        head_sha: null,
        created_at: '2026-12-09T00:00:00.000Z',
        updated_at: '2026-12-09T00:00:00.000Z',
        frozen_export_path: null,
        frozen_at: null,
        superseded_by: null,
        archived_export_path: null,
        parent_draft_id: null,
      },
      'state.json',
    )
    expect(draftRes.ok).toBe(false)
    if (!draftRes.ok) {
      expect(draftRes.errors[0]).toContain('Allowed: DRAFTING | WAITING_USER | EXTERNAL_REVIEW | READY_TO_FREEZE | FROZEN | SUPERSEDED | CLOSED.')
    }

    const reviewRes = validateExternalReviewRecord(
      { ...makeValidExternalReview(), stop_reason: 'bad_reason' },
      'r1.json',
    )
    expect(reviewRes.ok).toBe(false)
    if (!reviewRes.ok) {
      expect(reviewRes.errors[0]).toContain(
        'Allowed: converged_zero_defects | terminal_round_recheck_closed | max_rounds_reached | basis_stale | oscillation | read_only_report | user_intent_deviation.',
      )
    }
  })

  it('includes Allowed keys on unexpected property errors while preserving the unexpected property prefix', () => {
    const res = validateRunManifest(
      makeValidManifest({
        extra_root: 1,
        status: {
          implementation_status: 'IN_PROGRESS',
          runtime_verification: 'NOT_REQUESTED',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'NOT_RUN',
          extra_status: true,
        },
        applied_lessons: [
          { namespaced_id: 'L1', ring: 'repo', origin_sha256: 'a'.repeat(64), outcome: 'EFFECTIVE', extra_lesson: 1 },
        ],
      }),
      'manifest.json',
    )
    expect(res.ok).toBe(false)
    if (!res.ok) {
      const joined = res.errors.join('\n')
      expect(joined).toContain('manifest.json: unexpected property "extra_root". Allowed keys:')
      expect(joined).toContain('manifest.json: status: unexpected property "extra_status". Allowed keys: implementation_status, runtime_verification, ci_verification, comparison_status.')
      expect(joined).toContain('manifest.json: applied_lessons[0]: unexpected property "extra_lesson". Allowed keys: namespaced_id, ring, origin_sha256, outcome.')
    }

    const revRes = validateExternalReviewRecord(
      { ...makeValidExternalReview(), extra_rev_key: true },
      'rev.json',
    )
    expect(revRes.ok).toBe(false)
    if (!revRes.ok) {
      expect(revRes.errors[0]).toContain('unexpected property "extra_rev_key" in new-protocol external review record. Allowed keys:')
    }
  })

  it('provides self-contained actionable fixes in state-machine, batch, path-safety, and CLI errors', () => {
    const sm = validateManifestTransition({
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      selected_candidate: 'PENDING',
      final_outcome: 'PASS',
      comparisons: [],
    })
    expect(sm.valid).toBe(false)
    if (!sm.valid) {
      expect(sm.reason).toContain('Allowed: TEAM_MODE_REQUIRED | LOCAL_PASS | BLOCKED | HUMAN_DECISION_REQUIRED.')
    }

    const batchViolations = validateExternalReviewBatches([
      {
        sourceLabel: 'r1.json',
        record: makeValidExternalReview({
          round: 1,
          verdict: 'FIX_BEFORE_FREEZE',
          findings: [
            {
              finding_id: 'F1',
              severity: 'P1',
              location: '§1',
              summary: 's',
              evidence: 'e',
              suggestion: 'fix',
              rationale: 'r',
              status: 'OPEN',
              fixed_in_version: null,
            },
          ],
        }),
      },
      {
        sourceLabel: 'r2.json',
        record: makeValidExternalReview({
          review_id: 'rev-002',
          round: 2,
          verdict: 'READY',
          review_kind: 'rework_recheck',
        }),
      },
    ])
    expect(batchViolations).toHaveLength(1)
    expect(batchViolations[0]?.message).toContain('Dispatch a Fresh-Pair review (review_kind: "fresh_pair")')

    const pathCheck = validateRelativePath('../escape.md')
    expect(pathCheck.valid).toBe(false)
    if (!pathCheck.valid) {
      expect(pathCheck.reason).toContain('Remove empty segments, ".", and ".."')
    }

    const cliCheck = parseVeCommand('check')
    expect(cliCheck.ok).toBe(false)
    if (!cliCheck.ok) {
      expect(cliCheck.error).toContain('Usage: /ve check <draft_id>')
    }
  })

  it('deduplicates intra-issue stage lists and cross-issue Allowed, Shared Fixes, and Minimal Valid Examples in repo reports', async () => {
    const repo = await makeTempDir('ve-contract-dedup-')

    // 1. Intra-issue deduplication on invalid stage
    const stageRes = await checkRepoArtifacts(repo, { runId: 'r1', stage: 'bad_stage' as never })
    const stageReport = formatRepoArtifactsReport(stageRes)
    expect(countOccurrences(stageReport, 'stage_1_milestone_a')).toBe(1)

    // 2. Cross-issue + cross-file deduplication for manifests with repeated enum & key errors
    const run1Dir = join(repo, '.memory', 'DEGRADED_REVIEW', 'run-1')
    const run2Dir = join(repo, '.memory', 'DEGRADED_REVIEW', 'run-2')
    await mkdir(run1Dir, { recursive: true })
    await mkdir(run2Dir, { recursive: true })

    const badManifest = makeValidManifest({
      extra_a: 1,
      extra_b: 2,
      dual_reviews: [
        {
          review_round_id: 'd1',
          phase: 'bad_1',
          round: 1,
          reviewer_a: 'a',
          reviewer_b: 'b',
          focus_a: 'f1',
          focus_b: 'f2',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          is_fresh_pair: false,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: '.memory/report/run-1/r.md',
        },
        {
          review_round_id: 'd2',
          phase: 'bad_2',
          round: 2,
          reviewer_a: 'c',
          reviewer_b: 'd',
          focus_a: 'f1',
          focus_b: 'f2',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          is_fresh_pair: false,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: '.memory/report/run-1/r.md',
        },
      ],
    })
    await writeFile(join(run1Dir, 'manifest.json'), JSON.stringify(badManifest, null, 2), 'utf8')
    await writeFile(join(run2Dir, 'manifest.json'), JSON.stringify(badManifest, null, 2), 'utf8')

    const res = await checkRepoArtifacts(repo)
    expect(res.ok).toBe(false)
    const report = formatRepoArtifactsReport(res)

    expect(report).toContain('Shared Fixes:')
    expect(report).toContain('[See Fix #1]')
    expect(report).toContain('Minimal Valid Example(s):')
    expect(countOccurrences(report, 'Allowed: milestone_a | stage_3_initial | stage_3_fresh_pair | stage_4_compare | stage_5_rework | post_finalize_rework.')).toBe(1)
    expect(countOccurrences(report, 'Allowed keys: schema_version, run_id, repo_root')).toBe(1)
    expect(countOccurrences(report, '- manifest.json (RunManifest Schema v2):')).toBe(1)
    expect(countOccurrences(report, 'Fix the reported RunManifest Schema v2 field types')).toBe(1)
  })

  it('deduplicates Gate 4 detected headings, per-category fixes, and minimal examples across ve_check_draft and /ve freeze', async () => {
    const repo = await makeTempDir('ve-contract-draft-')
    const vehHome = await makeTempDir('ve-contract-home-')
    const env = { ...process.env, VEH_HOME: vehHome }

    // Pre-check failure: invalid draft_id
    const invalidIdResult = await checkDraftGates(repo, '../bad', { env })
    const invalidIdText = formatDraftGateCheckResult(invalidIdResult)
    expect(invalidIdText).toContain('Fixes:')
    expect(invalidIdText).toContain('Invalid draft_id:')

    // Create a draft with multiple Gate 4 missing sections and invalid review schema
    const draft = await createDraft(repo, 'Test draft requirement', { env })
    const draftDir = join(repo, '.memory', 'foreman', 'drafts', draft.draft_id)
    const minimalContent = '<!-- DRAFT_ONLY -->\n## 一、Team Lead 执行任务契约\nOnly intro text without required sections.\n'
    await writeFile(join(draftDir, draft.current_version_file), minimalContent, 'utf8')
    const statePath = join(draftDir, 'state.json')
    const updatedState = {
      ...draft,
      current_version_sha256: sha256Hex(minimalContent),
    }
    await writeFile(statePath, JSON.stringify(updatedState, null, 2), 'utf8')
    await mkdir(join(draftDir, 'reviews'), { recursive: true })
    await writeFile(
      join(draftDir, 'reviews', 'r1.json'),
      JSON.stringify({ ...makeValidExternalReview({ draft_id: draft.draft_id }), stop_reason: 'bad_1' }),
      'utf8',
    )
    await writeFile(
      join(draftDir, 'reviews', 'r2.json'),
      JSON.stringify({ ...makeValidExternalReview({ review_id: 'rev-002', draft_id: draft.draft_id }), stop_reason: 'bad_2' }),
      'utf8',
    )

    const gateRes = await checkDraftGates(repo, draft.draft_id, { env })
    expect(gateRes.ok).toBe(false)
    // Raw failures[] elements are preserved without mutation
    expect(gateRes.failures.filter(f => f.startsWith('Gate 4 failed:')).length).toBeGreaterThanOrEqual(2)

    const formattedCheck = formatDraftGateCheckResult(gateRes)
    expect(countOccurrences(formattedCheck, 'detected headings:')).toBe(1)
    expect(countOccurrences(formattedCheck, 'Gate 4 (required sections):')).toBe(1)
    expect(
      countOccurrences(
        formattedCheck,
        'Allowed: converged_zero_defects | terminal_round_recheck_closed | max_rounds_reached | basis_stale | oscillation | read_only_report | user_intent_deviation.',
      ),
    ).toBe(1)
    expect(countOccurrences(formattedCheck, '- reviews/<review_id>.json (ExternalReviewRecord):')).toBe(1)

    // /ve freeze failure branch shares the exact same deduplicated rendering with Freeze rejected prefix
    const freezeRes = await executeVeCommand(
      makeFakeContext(repo),
      makeFakeInvocation(`freeze ${draft.draft_id}`, repo),
      env,
    )
    expect(freezeRes.kind).toBe('error')
    const freezeText = freezeRes.text ?? ''
    expect(freezeText.startsWith(`Freeze rejected for ${draft.draft_id}:`)).toBe(true)
    expect(countOccurrences(freezeText, 'detected headings:')).toBe(1)
    expect(countOccurrences(freezeText, 'Gate 4 (required sections):')).toBe(1)
    expect(countOccurrences(freezeText, '- reviews/<review_id>.json (ExternalReviewRecord):')).toBe(1)
  })

  it('deduplicates inline artifact hints strictly within displayed slice in buildForemanFollowupPrompt', () => {
    const issues: ArtifactValidationIssue[] = Array.from({ length: 6 }, (_, i) => ({
      kind: 'run_manifest',
      owner: 'impl-lead',
      file: `.memory/DEGRADED_REVIEW/r${i + 1}/manifest.json`,
      code: 'schema_invalid',
      message: 'field "phase" invalid. Allowed: milestone_a | stage_3_initial.',
      hint: 'Shared remediation hint for manifest.',
    }))
    const prompt = buildForemanFollowupPrompt({
      headline: 'Foreman wake-up',
      repoRoot: '/tmp/repo',
      globalVeDir: '/tmp/veh/ve',
      pendingProposalCount: 0,
      repoArtifactIssues: issues,
    })
    expect(countOccurrences(prompt, 'Shared remediation hint for manifest.')).toBe(1)
    expect(countOccurrences(prompt, 'Allowed: milestone_a | stage_3_initial.')).toBe(1)
    expect(prompt).toContain('  - ... and 1 more issue(s); call `ve_check_artifacts` to inspect the full list.')
  })
})

describe('validation-contract [PRESERVATION]', () => {
  it('preserves ok:true for valid artifacts, Fail-Closed for invalid artifacts, owner partitioning, and strict output.schema keys', async () => {
    const repo = await makeTempDir('ve-preserve-valid-')
    const runDir = join(repo, '.memory', 'DEGRADED_REVIEW', 'run-ok')
    await mkdir(runDir, { recursive: true })
    await writeFile(join(runDir, 'manifest.json'), JSON.stringify(makeValidManifest({ run_id: 'run-ok' }), null, 2), 'utf8')

    const validRes = await checkRepoArtifacts(repo)
    expect(validRes.ok).toBe(true)
    expect(validRes.issues).toEqual([])
    expect(Object.keys(validRes).sort()).toEqual(['checkedCount', 'issues', 'ok', 'repoRoot'])

    // Owner partitioning preserved across foreman / impl-lead / audit-lead
    const mixedIssues: ArtifactValidationIssue[] = [
      { kind: 'role_lessons', owner: 'foreman', file: '.memory/ve/roles/foreman/extra.txt', code: 'schema_invalid', message: 'm1' },
      { kind: 'role_lessons', owner: 'impl-lead', file: '.memory/ve/roles/impl-lead/extra.txt', code: 'schema_invalid', message: 'm2' },
      { kind: 'role_lessons', owner: 'audit-lead', file: '.memory/ve/roles/audit-lead/extra.txt', code: 'schema_invalid', message: 'm3' },
    ]
    expect(partitionArtifactIssuesForRole(mixedIssues, 'foreman').actionable).toHaveLength(1)
    expect(partitionArtifactIssuesForRole(mixedIssues, 'impl-lead').actionable).toHaveLength(1)
    expect(partitionArtifactIssuesForRole(mixedIssues, 'audit-lead').actionable).toHaveLength(1)

    // Invalid artifact stays Fail-Closed with zero extra keys on ArtifactValidationIssue & DraftGateCheckResult
    await writeFile(join(runDir, 'manifest.json'), '{bad json', 'utf8')
    const invalidRes = await checkRepoArtifacts(repo)
    expect(invalidRes.ok).toBe(false)
    const allowedIssueKeys = new Set(['kind', 'owner', 'file', 'code', 'message', 'line', 'hint'])
    for (const issue of invalidRes.issues) {
      for (const key of Object.keys(issue)) {
        expect(allowedIssueKeys.has(key)).toBe(true)
      }
    }

    const vehHome = await makeTempDir('ve-preserve-home-')
    const gateRes = await checkDraftGates(repo, 'missing-draft', { env: { ...process.env, VEH_HOME: vehHome } })
    expect(gateRes.ok).toBe(false)
    const allowedGateKeys = new Set([
      'ok',
      'draft_id',
      'status',
      'revision',
      'current_version_file',
      'current_version_sha256',
      'failures',
    ])
    for (const key of Object.keys(gateRes)) {
      expect(allowedGateKeys.has(key)).toBe(true)
    }
  })

  it('guarantees two-tier zero-write and zero .lock side effects on failure paths', async () => {
    const repo = await makeTempDir('ve-preserve-nowrite-repo-')
    const vehHome = await makeTempDir('ve-preserve-nowrite-home-')
    const env = { ...process.env, VEH_HOME: vehHome }

    // Seed invalid repo artifact
    const runDir = join(repo, '.memory', 'DEGRADED_REVIEW', 'run-bad')
    await mkdir(runDir, { recursive: true })
    await writeFile(join(runDir, 'manifest.json'), '{"schema_version": 99}', 'utf8')

    // Tier 1: checkRepoArtifacts and checkDraftGates must write ZERO files to repo and vehHome
    const repoBeforeTier1 = await snapshotDirTree(repo)
    const homeBeforeTier1 = await snapshotDirTree(vehHome)

    const artRes = await checkRepoArtifacts(repo)
    expect(artRes.ok).toBe(false)
    const draftRes = await checkDraftGates(repo, 'nonexistent_draft', { env })
    expect(draftRes.ok).toBe(false)

    const repoAfterTier1 = await snapshotDirTree(repo)
    const homeAfterTier1 = await snapshotDirTree(vehHome)
    expect(repoAfterTier1).toEqual(repoBeforeTier1)
    expect(homeAfterTier1).toEqual(homeBeforeTier1)
    expect(repoAfterTier1.some(entry => entry.includes('.lock'))).toBe(false)
    expect(homeAfterTier1.some(entry => entry.includes('.lock'))).toBe(false)

    // Tier 2: /ve check must write ZERO files to target repo & .memory/
    const repoBeforeTier2 = await snapshotDirTree(repo)
    const cmdRes = await executeVeCommand(
      makeFakeContext(repo),
      makeFakeInvocation('check nonexistent_draft', repo),
      env,
    )
    expect(cmdRes.kind).toBe('error')
    const repoAfterTier2 = await snapshotDirTree(repo)
    expect(repoAfterTier2).toEqual(repoBeforeTier2)
    expect(repoAfterTier2.some(entry => entry.includes('.lock'))).toBe(false)
  })
})
