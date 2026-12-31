import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  aggregateGlobalLessonStats,
  decideProposal,
  getGlobalVeDir,
  getVeStatus,
  isKnownTestTempWorkspacePath,
  MAX_INJECTED_BYTES,
  MAX_INJECTED_PROPOSALS,
  MAX_SCANNED_REPOS,
  pruneStaleTempWorkspaces,
  readGlobalLessonStats,
  reconcileDecisionJournal,
  registerWorkspace,
  resolveRepoRoot,
  reviewProposals,
} from '../src/broker.ts'
import { createDraft } from '../src/drafts.ts'
import { sha256Hex } from '../src/path-safety.ts'
import { CONSTITUTION_FILE, ensureSeeds, SEED_VERSION } from '../src/seeds.ts'
import type { DraftState, ProposalRecord, RunManifest } from '../src/types.ts'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []
const SAMPLE_HASH = sha256Hex('sample')

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** Recursively snapshot file paths, mtimes, and SHA-256 digests under a directory. */
async function snapshotTree(rootDir: string): Promise<Record<string, { mtimeMs: number; sha256: string }>> {
  const result: Record<string, { mtimeMs: number; sha256: string }> = {}
  if (!existsSync(rootDir)) return result

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const entries = (await readdir(dir)).sort()
    for (const name of entries) {
      const full = join(dir, name)
      const rel = relPrefix.length === 0 ? name : `${relPrefix}/${name}`
      const st = await lstat(full)
      if (st.isDirectory()) {
        await walk(full, rel)
      } else {
        const bytes = await readFile(full)
        result[rel] = { mtimeMs: st.mtimeMs, sha256: sha256Hex(bytes) }
      }
    }
  }
  await walk(rootDir, '')
  return result
}

async function writePendingProposals(repoRoot: string, items: readonly ProposalRecord[]): Promise<void> {
  const dir = join(repoRoot, '.memory', 've', 'lessons')
  await mkdir(dir, { recursive: true })
  const body = `${items.map(i => JSON.stringify(i)).join('\n')}\n`
  await writeFile(join(dir, 'pending_global_backprop.jsonl'), body, 'utf8')
}

async function writeManifest(
  repoRoot: string,
  runId: string,
  lifecycleState: 'active' | 'finalized',
  lessons: RunManifest['applied_lessons'],
): Promise<void> {
  const dir = join(repoRoot, '.memory', 've', 'runs', runId)
  await mkdir(dir, { recursive: true })
  const manifest: RunManifest = {
    schema_version: 2,
    run_id: runId,
    repo_root: repoRoot,
    draft_id: 'draft-1',
    task_prompt: '.memory/ve/prompts/2026-11-28_0010_demo.md',
    task_prompt_sha256: SAMPLE_HASH,
    lifecycle_state: lifecycleState,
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
    base_a_tree_manifest_sha256: SAMPLE_HASH,
    base_b_tree_manifest_sha256: SAMPLE_HASH,
    frozen_contracts: {
      task_contract_sha256: SAMPLE_HASH,
      effective_lessons_sha256: SAMPLE_HASH,
      compare_template_source: '~/.veh/ve/templates/compare-team-vs-degraded.template.md',
      compare_template_sha256: SAMPLE_HASH,
    },
    runtime_meta: { agents: [] },
    attempts: [],
    comparisons: [],
    verifications: [],
    applied_lessons: lessons,
    new_proposal_ids: [],
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Host Broker (Oracle 2 & Oracle 3)', () => {
  it('resolves Git toplevel and falls back to exact cwd inside controlled GIT_CEILING_DIRECTORIES', async () => {
    const ceilingAncestor = await makeTempDir('ve-ceiling-')
    const nonGitCwd = join(ceilingAncestor, 'sub', 'non-git-workspace')
    await mkdir(nonGitCwd, { recursive: true })

    // Explicit assertion: non-Git directory resolves strictly to nonGitCwd under GIT_CEILING_DIRECTORIES
    const resolvedFallback = await resolveRepoRoot(nonGitCwd, {
      ...process.env,
      GIT_CEILING_DIRECTORIES: ceilingAncestor,
    })
    expect(resolvedFallback).toBe(nonGitCwd)

    // Real temporary git repo resolves to toplevel from a nested subdirectory
    const gitRepo = join(ceilingAncestor, 'git-workspace')
    const nested = join(gitRepo, 'packages', 'demo')
    await mkdir(nested, { recursive: true })
    await execFileAsync('git', ['init'], { cwd: gitRepo })
    const resolvedGit = await resolveRepoRoot(nested, {
      ...process.env,
      GIT_CEILING_DIRECTORIES: ceilingAncestor,
    })
    expect(resolvedGit.endsWith('git-workspace')).toBe(true)
  })

  it('keeps /ve status strictly read-only with zero disk writes (Oracle 2)', async () => {
    const ceiling = await makeTempDir('ve-status-ro-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    // Case 1: uninitialized VEH_HOME and repo -> status must not create any directory or file
    const beforeEmptyVeh = await snapshotTree(vehHome)
    const beforeEmptyRepo = await snapshotTree(repo)
    const emptySnap = await getVeStatus(repo, env)
    expect(emptySnap.vehHome).toBe(vehHome)
    expect(emptySnap.repoRoot).toBe(repo)
    expect(emptySnap.seedVersion).toBeNull()
    expect(emptySnap.activeDrafts).toEqual([])
    expect(existsSync(vehHome)).toBe(false)
    expect(await snapshotTree(vehHome)).toEqual(beforeEmptyVeh)
    expect(await snapshotTree(repo)).toEqual(beforeEmptyRepo)

    // Case 2: initialized VEH_HOME + draft + proposal -> status preserves exact file list, mtimes, and SHA-256
    await ensureSeeds(getGlobalVeDir(env))
    await createDraft(repo, 'readonly status test', { env })
    await mkdir(join(repo, '.memory', 've', 'drafts', 'empty-dir'), { recursive: true })
    await writePendingProposals(repo, [{
      prop_id: 'PROP-RO',
      run_id: 'run-ro',
      target_file: '03-lessons.md',
      summary: 'Readonly check',
      patch: '- lesson ro',
      status: 'unreviewed',
    }])

    const beforeVeh = await snapshotTree(vehHome)
    const beforeRepo = await snapshotTree(repo)
    const snap = await getVeStatus(repo, env)
    expect(snap.seedVersion).toBe(SEED_VERSION)
    expect(snap.activeDrafts.length).toBe(1)
    expect(snap.pendingProposalCount).toBe(1)
    expect(await snapshotTree(vehHome)).toEqual(beforeVeh)
    expect(await snapshotTree(repo)).toEqual(beforeRepo)
  })

  it('executes deferred resurfacing, monotonic DEC-PROP-01-r1/r2, resolved cleanup, crash recovery, and CONSTITUTION hard block (Oracle 3)', async () => {
    const ceiling = await makeTempDir('ve-decide-oracle3-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    await ensureSeeds(getGlobalVeDir(env))

    await writePendingProposals(repo, [
      {
        prop_id: 'PROP-01',
        run_id: 'run-1',
        target_file: '03-lessons.md',
        summary: 'Add global lesson L-100',
        patch: '- `global:L-100` | ring: `02` | when: `test` | action: Always verify lock parent.',
        status: 'unreviewed',
      },
      {
        prop_id: 'PROP-CONST',
        run_id: 'run-2',
        target_file: CONSTITUTION_FILE,
        summary: 'Attempt forbidden constitution edit',
        patch: '- forbidden edit',
        status: 'unreviewed',
      },
      {
        prop_id: 'PROP-BADPATH',
        run_id: 'run-3',
        target_file: '../escape.md',
        summary: 'Attempt path escape',
        patch: '- escape',
        status: 'unreviewed',
      },
    ])

    // 1. Defer PROP-01 to a future timestamp -> hidden in default /ve review, visible with --include-deferred
    const futureReview = await decideProposal('PROP-01', 'deferred', {
      nextReviewAt: '2026-12-10T00:00:00Z',
      note: 'defer until next sprint',
      repoRoot: repo,
      env,
      now: new Date('2026-11-28T00:00:00Z'),
    })
    expect(futureReview).toEqual({
      ok: true,
      decisionId: 'DEC-PROP-01-r1',
      decisionRevision: 1,
      stage: 'source_synced',
      alreadyCompleted: false,
    })

    const beforeDue = await reviewProposals(repo, {
      includeDeferred: false,
      env,
      now: new Date('2026-11-29T00:00:00Z'),
    })
    expect(beforeDue.proposals.some(p => p.prop_id === 'PROP-01')).toBe(false)

    const withDeferred = await reviewProposals(repo, {
      includeDeferred: true,
      env,
      now: new Date('2026-11-29T00:00:00Z'),
    })
    expect(withDeferred.proposals.some(p => p.prop_id === 'PROP-01')).toBe(true)

    // After due time passes -> PROP-01 resurfaces automatically in default /ve review
    const afterDue = await reviewProposals(repo, {
      includeDeferred: false,
      env,
      now: new Date('2026-12-11T00:00:00Z'),
    })
    expect(afterDue.proposals.some(p => p.prop_id === 'PROP-01')).toBe(true)

    // 2. Now decide PROP-01 merged_global -> allocates DEC-PROP-01-r2, writes global 03-lessons.md + history backup,
    // commits reviewed_proposals.jsonl, and marks old deferred entry resolved so it never resurfaces!
    const merged = await decideProposal('PROP-01', 'merged_global', {
      note: 'approved globally',
      repoRoot: repo,
      env,
      now: new Date('2026-12-11T01:00:00Z'),
    })
    expect(merged).toEqual({
      ok: true,
      decisionId: 'DEC-PROP-01-r2',
      decisionRevision: 2,
      stage: 'source_synced',
      alreadyCompleted: false,
    })

    const globalLessons = await readFile(join(getGlobalVeDir(env), '03-lessons.md'), 'utf8')
    expect(globalLessons).toContain('global:L-100')
    const historyFiles = await readdir(join(getGlobalVeDir(env), 'history'))
    expect(historyFiles.some(f => f.endsWith('_03-lessons.md'))).toBe(true)

    const deferredLines = (await readFile(join(getGlobalVeDir(env), 'deferred_proposals.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { prop_id: string; status: string })
    expect(deferredLines.every(d => d.prop_id !== 'PROP-01' || d.status === 'resolved')).toBe(true)

    const afterMerged = await reviewProposals(repo, {
      includeDeferred: true,
      env,
      now: new Date('2026-12-12T00:00:00Z'),
    })
    expect(afterMerged.proposals.some(p => p.prop_id === 'PROP-01')).toBe(false)

    // 3. Replaying completed DEC-PROP-01-r2 is idempotent and returns alreadyCompleted: true
    const replayDone = await decideProposal('PROP-01', 'merged_global', {
      repoRoot: repo,
      env,
      replayDecisionId: 'DEC-PROP-01-r2',
    })
    expect(replayDone).toEqual({
      ok: true,
      decisionId: 'DEC-PROP-01-r2',
      decisionRevision: 2,
      stage: 'source_synced',
      alreadyCompleted: true,
    })
    expect((await decideProposal('PROP-01', 'merged_global', {
      repoRoot: repo,
      env,
      replayDecisionId: 'DEC-UNKNOWN-r9',
    })).ok).toBe(false)

    // 4. Hard block CONSTITUTION.md writes and invalid target_file paths
    const constBlocked = await decideProposal('PROP-CONST', 'merged_global', { repoRoot: repo, env })
    expect(constBlocked.ok).toBe(false)
    if (!constBlocked.ok) {
      expect(constBlocked.error).toContain('CONSTITUTION.md')
    }
    const badPathBlocked = await decideProposal('PROP-BADPATH', 'merged_global', { repoRoot: repo, env })
    expect(badPathBlocked.ok).toBe(false)
    const missingProp = await decideProposal('PROP-MISSING', 'rejected', { repoRoot: repo, env })
    expect(missingProp.ok).toBe(false)

    // 5. Simulated crash recovery: journal has 'started' only -> replay resumes cleanly to source_synced
    const journalPath = join(getGlobalVeDir(env), 'decision_journal.jsonl')
    const partialEntry = {
      decision_id: 'DEC-PROP-CONST-r1',
      decision_revision: 1,
      prop_id: 'PROP-CONST',
      decision: 'rejected',
      stage: 'started',
      expected_patch_sha256: sha256Hex('- forbidden edit'),
      source_repo: repo,
      target_file: CONSTITUTION_FILE,
      timestamp: '2026-12-12T00:00:00Z',
    }
    const prevJournal = await readFile(journalPath, 'utf8')
    await writeFile(journalPath, `${prevJournal}${JSON.stringify(partialEntry)}\n`, 'utf8')
    const statusPending = await getVeStatus(repo, env)
    expect(statusPending.pendingJournalCount).toBe(1)

    const recovered = await decideProposal('PROP-CONST', 'rejected', {
      repoRoot: repo,
      env,
      replayDecisionId: 'DEC-PROP-CONST-r1',
    })
    expect(recovered).toEqual({
      ok: true,
      decisionId: 'DEC-PROP-CONST-r1',
      decisionRevision: 1,
      stage: 'source_synced',
      alreadyCompleted: false,
    })
  })

  it('idempotently aggregates global 03-lessons.stats.json with exact 4 fields including ineffective_streak (Oracle 3)', async () => {
    const ceiling = await makeTempDir('ve-stats-oracle3-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    await registerWorkspace(repo, env)

    // Active (non-finalized) run must be ignored
    await writeManifest(repo, 'run-active', 'active', [
      { namespaced_id: 'global:L-001', ring: '01', origin_sha256: SAMPLE_HASH, outcome: 'HARMFUL' },
    ])
    // Finalized runs covering all 4 outcomes + repo-local lesson (ignored globally)
    await writeManifest(repo, 'run-01', 'finalized', [
      { namespaced_id: 'global:L-001', ring: '01', origin_sha256: SAMPLE_HASH, outcome: 'INEFFECTIVE' },
      { namespaced_id: 'global:L-002', ring: '02', origin_sha256: SAMPLE_HASH, outcome: 'NOT_APPLICABLE' },
      { namespaced_id: 'global:L-003', ring: '02', origin_sha256: SAMPLE_HASH, outcome: 'HARMFUL' },
      { namespaced_id: 'repo:L-999', ring: '01', origin_sha256: SAMPLE_HASH, outcome: 'EFFECTIVE' },
    ])
    await writeManifest(repo, 'run-02', 'finalized', [
      { namespaced_id: 'global:L-001', ring: '01', origin_sha256: SAMPLE_HASH, outcome: 'INEFFECTIVE' },
      { namespaced_id: 'global:L-002', ring: '02', origin_sha256: SAMPLE_HASH, outcome: 'EFFECTIVE' },
    ])
    // Directory without manifest.json is skipped cleanly
    await mkdir(join(repo, '.memory', 've', 'runs', 'empty-run'), { recursive: true })

    const first = await aggregateGlobalLessonStats(env)
    expect(first.newlyAggregatedRuns).toBe(2)

    const l1 = first.stats.lessons['global:L-001']!
    expect(Object.keys(l1).sort()).toEqual(['hits', 'ineffective_streak', 'last_used', 'retirement_candidate'])
    expect(l1).toEqual({
      hits: 2,
      last_used: 'run-02',
      ineffective_streak: 2,
      retirement_candidate: false,
    })
    expect(first.stats.lessons['global:L-002']).toEqual({
      hits: 1,
      last_used: 'run-02',
      ineffective_streak: 0,
      retirement_candidate: false,
    })
    expect(first.stats.lessons['global:L-003']).toEqual({
      hits: 1,
      last_used: 'run-01',
      ineffective_streak: 1,
      retirement_candidate: true,
    })
    expect(first.stats.lessons['repo:L-999']).toBeUndefined()

    // Repeat aggregation is 100% idempotent
    const second = await aggregateGlobalLessonStats(env)
    expect(second.newlyAggregatedRuns).toBe(0)
    expect(second.stats).toEqual(first.stats)
    expect(await readGlobalLessonStats(getGlobalVeDir(env))).toEqual(first.stats)
  })

  it('enforces max 20 workspaces, max 10 proposals, and 16 KiB injection budget', async () => {
    const ceiling = await makeTempDir('ve-budget-')
    const vehHome = join(ceiling, 'veh')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    // Register 22 repos -> capped at 20
    let lastRepo = ''
    for (let i = 0; i < MAX_SCANNED_REPOS + 2; i += 1) {
      const repo = join(ceiling, `repo-${i}`)
      await mkdir(repo, { recursive: true })
      lastRepo = repo
      const reg = await registerWorkspace(repo, env, new Date(1_700_000_000_000 + i * 1000))
      expect(reg.workspaces.length).toBeLessThanOrEqual(MAX_SCANNED_REPOS)
    }

    // Write 12 proposals in the most recent repo -> capped at 10
    const many: ProposalRecord[] = Array.from({ length: 12 }, (_, idx) => ({
      prop_id: `PROP-CAP-${idx}`,
      run_id: 'run-cap',
      target_file: '03-lessons.md',
      summary: `Summary ${idx}`,
      patch: `- patch ${idx}`,
      status: 'unreviewed',
    }))
    await writePendingProposals(lastRepo, many)
    const review = await reviewProposals(lastRepo, { env })
    expect(review.proposals.length).toBe(MAX_INJECTED_PROPOSALS)
    expect(review.totalBytes).toBeLessThanOrEqual(MAX_INJECTED_BYTES)

    // Write 6 large proposals (< 10 count cap, total > 16 KiB) -> truncated by byte budget
    const largeRepo = join(ceiling, 'repo-large-budget')
    await mkdir(largeRepo, { recursive: true })
    const largeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: join(ceiling, 'veh-large-budget'),
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const largeProposals: ProposalRecord[] = Array.from({ length: 6 }, (_, idx) => ({
      prop_id: `PROP-LARGE-${idx}`,
      run_id: 'run-large',
      target_file: '03-lessons.md',
      summary: `Large proposal ${idx}`,
      patch: `- ${'x'.repeat(4000)}`,
      status: 'unreviewed',
    }))
    await writePendingProposals(largeRepo, largeProposals)
    const largeReview = await reviewProposals(largeRepo, { env: largeEnv })
    expect(largeReview.totalBytes).toBeLessThanOrEqual(MAX_INJECTED_BYTES)
    expect(largeReview.proposals.length).toBeGreaterThan(0)
    expect(largeReview.proposals.length).toBeLessThan(largeProposals.length)
  })

  it('covers cross-repo deduplication, filtered statuses, crash-recovery stages, offline source repo, and status counts', async () => {
    const ceiling = await makeTempDir('ve-broker-edges-')
    const vehHome = join(ceiling, 'veh')
    const repoA = join(ceiling, 'repo-a')
    const repoB = join(ceiling, 'repo-b')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    await registerWorkspace(repoA, env, new Date('2026-11-28T01:00:00Z'))
    await registerWorkspace(repoB, env, new Date('2026-11-28T02:00:00Z'))

    // Duplicate PROP-DUP across repoB and repoA, plus already-rejected local entry and fresh-file proposal
    await writePendingProposals(repoB, [
      {
        prop_id: 'PROP-DUP',
        run_id: 'run-dup',
        target_file: 'new-global-rule.md',
        summary: 'Fresh global file',
        patch: '- brand new rule',
        status: 'unreviewed',
      },
      {
        prop_id: 'PROP-SKIP',
        run_id: 'run-skip',
        target_file: '03-lessons.md',
        summary: 'Already rejected locally',
        patch: '- skip',
        status: 'rejected',
      },
      {
        prop_id: 'PROP-OTHER-DEF',
        run_id: 'run-def',
        target_file: '03-lessons.md',
        summary: 'Keep deferred',
        patch: '- defer me',
        status: 'unreviewed',
      },
    ])
    await writePendingProposals(repoA, [
      {
        prop_id: 'PROP-DUP',
        run_id: 'run-dup',
        target_file: 'new-global-rule.md',
        summary: 'Duplicate in second repo',
        patch: '- brand new rule',
        status: 'unreviewed',
      },
    ])

    // Review scans both repos, deduplicates PROP-DUP, and skips PROP-SKIP
    const rev = await reviewProposals(repoB, { env })
    expect(rev.proposals.map(p => p.prop_id)).toEqual(['PROP-DUP', 'PROP-OTHER-DEF'])

    // Defer PROP-OTHER-DEF without explicit nextReviewAt -> defaults to now.toISOString(), visible in status deferredProposalCount
    const defOther = await decideProposal('PROP-OTHER-DEF', 'deferred', { env })
    expect(defOther.ok).toBe(true)

    // Create a SUPERSEDED draft in repoB to verify getVeStatus skips terminal drafts
    const d = await createDraft(repoB, 'terminal draft', { env })
    const statePath = join(repoB, '.memory', 've', 'drafts', d.draft_id, 'state.json')
    await writeFile(statePath, JSON.stringify({ ...d, status: 'SUPERSEDED' }, null, 2))
    const statusSnap = await getVeStatus(repoB, env)
    expect(statusSnap.activeDrafts).toEqual([])
    expect(statusSnap.deferredProposalCount).toBe(1)

    // Decide PROP-DUP merged_global without repoRoot (discovered from workspaces.json) -> creates new-global-rule.md without history backup
    const firstMerge = await decideProposal('PROP-DUP', 'merged_global', { env })
    expect(firstMerge.ok).toBe(true)

    // Crash recovery when already at ledger_committed (skips started, global_applied, ledger_committed -> executes source_synced)
    const journalPath = join(getGlobalVeDir(env), 'decision_journal.jsonl')
    const prevJournal = await readFile(journalPath, 'utf8')
    const baseEntry = {
      decision_id: 'DEC-PROP-DUP-r9',
      decision_revision: 9,
      prop_id: 'PROP-DUP',
      decision: 'merged_global',
      expected_patch_sha256: sha256Hex('- brand new rule'),
      source_repo: repoB,
      target_file: 'new-global-rule.md',
      timestamp: '2026-11-28T03:00:00Z',
    }
    await writeFile(journalPath, `${prevJournal}${[
      JSON.stringify({ ...baseEntry, stage: 'started' }),
      JSON.stringify({ ...baseEntry, stage: 'global_applied' }),
      JSON.stringify({ ...baseEntry, stage: 'ledger_committed' }),
    ].join('\n')}\n`)
    const resumed = await decideProposal('PROP-DUP', 'merged_global', {
      env,
      replayDecisionId: 'DEC-PROP-DUP-r9',
    })
    expect(resumed).toEqual({
      ok: true,
      decisionId: 'DEC-PROP-DUP-r9',
      decisionRevision: 9,
      stage: 'source_synced',
      alreadyCompleted: false,
    })

    // Idempotent patch skip when patch already exists in target file + offline source repo stays at ledger_committed
    await writeFile(journalPath, `${await readFile(journalPath, 'utf8')}${JSON.stringify({
      ...baseEntry,
      decision_id: 'DEC-PROP-DUP-r10',
      decision_revision: 10,
      stage: 'started',
    })}\n`)
    const alreadyPatched = await decideProposal('PROP-DUP', 'merged_global', {
      env,
      replayDecisionId: 'DEC-PROP-DUP-r10',
    })
    expect(alreadyPatched.ok).toBe(true)

    // Offline source repo during crash recovery stops cleanly at ledger_committed
    await writeFile(journalPath, `${await readFile(journalPath, 'utf8')}${JSON.stringify({
      ...baseEntry,
      decision_id: 'DEC-PROP-OFFLINE-r1',
      decision_revision: 1,
      prop_id: 'PROP-OFFLINE',
      decision: 'local_only',
      source_repo: join(ceiling, 'offline-repo'),
      stage: 'started',
    })}\n`)
    const offlineRecovered = await decideProposal('PROP-OFFLINE', 'local_only', {
      env,
      replayDecisionId: 'DEC-PROP-OFFLINE-r1',
    })
    expect(offlineRecovered).toEqual({
      ok: true,
      decisionId: 'DEC-PROP-OFFLINE-r1',
      decisionRevision: 1,
      stage: 'ledger_committed',
      alreadyCompleted: false,
    })

    // Test default options branches under strictly isolated temporary VEH_HOME & GIT_CEILING_DIRECTORIES
    const savedVehHome = process.env.VEH_HOME
    const savedCeiling = process.env.GIT_CEILING_DIRECTORIES
    const defaultCeiling = await makeTempDir('ve-default-env-')
    process.env.VEH_HOME = join(defaultCeiling, 'veh')
    process.env.GIT_CEILING_DIRECTORIES = defaultCeiling
    try {
      const defaultRev = await reviewProposals(repoB)
      expect(defaultRev.scannedRepos).toBeGreaterThanOrEqual(1)
      const defaultDecide = await decideProposal('PROP-MISSING-DEFAULT', 'rejected')
      expect(defaultDecide.ok).toBe(false)
    } finally {
      if (savedVehHome === undefined) delete process.env.VEH_HOME
      else process.env.VEH_HOME = savedVehHome
      if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
      else process.env.GIT_CEILING_DIRECTORIES = savedCeiling
    }
  })

  it('automatically reconciles crashed global_applied and ledger_committed journal entries while keeping offline entries pending', async () => {
    const ceiling = await makeTempDir('ve-reconcile-')
    const vehHome = join(ceiling, 'veh')
    const repoOnline = join(ceiling, 'repo-online')
    const repoOffline = join(ceiling, 'repo-offline')
    await mkdir(repoOnline, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    // Empty/non-existent journal -> 0 reconciled, 0 pending
    expect(await reconcileDecisionJournal(env)).toEqual({ reconciled: 0, pending: 0 })

    await registerWorkspace(repoOnline, env)
    await writePendingProposals(repoOnline, [
      {
        prop_id: 'PROP-REC-1',
        run_id: 'run-rec-1',
        target_file: '03-lessons.md',
        summary: 'Crashed at global_applied',
        patch: '- rec lesson 1',
        status: 'unreviewed',
      },
      {
        prop_id: 'PROP-REC-2',
        run_id: 'run-rec-2',
        target_file: '03-lessons.md',
        summary: 'Crashed at ledger_committed',
        patch: '- rec lesson 2',
        status: 'unreviewed',
      },
    ])

    const veDir = getGlobalVeDir(env)
    await mkdir(veDir, { recursive: true })
    const journalPath = join(veDir, 'decision_journal.jsonl')
    const rows = [
      // Already completed -> skipped
      {
        decision_id: 'DEC-PROP-DONE-r1',
        decision_revision: 1,
        prop_id: 'PROP-DONE',
        decision: 'rejected',
        stage: 'source_synced',
        expected_patch_sha256: SAMPLE_HASH,
        source_repo: repoOnline,
        target_file: '03-lessons.md',
        timestamp: '2026-11-28T01:00:00Z',
      },
      // Crashed at global_applied -> reconciles through ledger_committed + source_synced
      {
        decision_id: 'DEC-PROP-REC-1-r1',
        decision_revision: 1,
        prop_id: 'PROP-REC-1',
        decision: 'merged_global',
        stage: 'started',
        expected_patch_sha256: sha256Hex('- rec lesson 1'),
        source_repo: repoOnline,
        target_file: '03-lessons.md',
        timestamp: '2026-11-28T01:01:00Z',
      },
      {
        decision_id: 'DEC-PROP-REC-1-r1',
        decision_revision: 1,
        prop_id: 'PROP-REC-1',
        decision: 'merged_global',
        stage: 'global_applied',
        expected_patch_sha256: sha256Hex('- rec lesson 1'),
        source_repo: repoOnline,
        target_file: '03-lessons.md',
        timestamp: '2026-11-28T01:01:01Z',
      },
      // Crashed at ledger_committed -> reconciles through source_synced
      {
        decision_id: 'DEC-PROP-REC-2-r1',
        decision_revision: 1,
        prop_id: 'PROP-REC-2',
        decision: 'local_only',
        stage: 'ledger_committed',
        expected_patch_sha256: sha256Hex('- rec lesson 2'),
        source_repo: repoOnline,
        target_file: '03-lessons.md',
        timestamp: '2026-11-28T01:02:00Z',
      },
      // Offline source repo -> remains pending without throwing
      {
        decision_id: 'DEC-PROP-OFF-r1',
        decision_revision: 1,
        prop_id: 'PROP-OFF',
        decision: 'rejected',
        stage: 'ledger_committed',
        expected_patch_sha256: SAMPLE_HASH,
        source_repo: repoOffline,
        target_file: '03-lessons.md',
        timestamp: '2026-11-28T01:03:00Z',
      },
      // Null source_repo & missing proposal -> remains pending without throwing
      {
        decision_id: 'DEC-PROP-ORPHAN-r1',
        decision_revision: 1,
        prop_id: 'PROP-ORPHAN',
        decision: 'rejected',
        stage: 'started',
        expected_patch_sha256: SAMPLE_HASH,
        source_repo: null,
        target_file: '03-lessons.md',
        timestamp: '2026-11-28T01:04:00Z',
      },
    ]
    await writeFile(journalPath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8')

    const summary = await reconcileDecisionJournal(env, new Date('2026-11-28T02:00:00Z'))
    expect(summary).toEqual({ reconciled: 2, pending: 2 })

    const updatedQueue = (await readFile(join(repoOnline, '.memory', 've', 'lessons', 'pending_global_backprop.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as ProposalRecord)
    expect(updatedQueue.find(p => p.prop_id === 'PROP-REC-1')?.status).toBe('merged_global')
    expect(updatedQueue.find(p => p.prop_id === 'PROP-REC-2')?.status).toBe('local_only')

    // Default env/now branch under strictly isolated temporary VEH_HOME & GIT_CEILING_DIRECTORIES
    const savedVehHome = process.env.VEH_HOME
    const savedCeiling = process.env.GIT_CEILING_DIRECTORIES
    const defaultCeiling = await makeTempDir('ve-default-reconcile-')
    process.env.VEH_HOME = join(defaultCeiling, 'veh')
    process.env.GIT_CEILING_DIRECTORIES = defaultCeiling
    try {
      const defaultReconcile = await reconcileDecisionJournal()
      expect(defaultReconcile.reconciled).toBeGreaterThanOrEqual(0)
    } finally {
      if (savedVehHome === undefined) delete process.env.VEH_HOME
      else process.env.VEH_HOME = savedVehHome
      if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
      else process.env.GIT_CEILING_DIRECTORIES = savedCeiling
    }
  })

  it('refuses to fabricate empty patch for merged_global before global_applied when offline or tampered, and applies cleanly once restored', async () => {
    const ceiling = await makeTempDir('ve-reconcile-merged-')
    const vehHome = join(ceiling, 'veh')
    const repoSource = join(ceiling, 'repo-source')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    const veDir = getGlobalVeDir(env)
    await mkdir(veDir, { recursive: true })
    const realPatch = '- genuine global lesson from offline repo'
    const realHash = sha256Hex(realPatch)
    const journalPath = join(veDir, 'decision_journal.jsonl')
    const startedEntry = {
      decision_id: 'DEC-PROP-MG-1-r1',
      decision_revision: 1,
      prop_id: 'PROP-MG-1',
      decision: 'merged_global',
      stage: 'started',
      expected_patch_sha256: realHash,
      source_repo: repoSource,
      target_file: '03-lessons.md',
      timestamp: '2026-11-28T03:00:00Z',
    }
    await writeFile(journalPath, `${JSON.stringify(startedEntry)}\n`, 'utf8')

    // 1. Source repo offline: reconcile stays pending and writes neither global_applied nor reviewed_proposals.jsonl
    expect(await reconcileDecisionJournal(env)).toEqual({ reconciled: 0, pending: 1 })
    expect(existsSync(join(veDir, 'reviewed_proposals.jsonl'))).toBe(false)
    expect(existsSync(join(veDir, '03-lessons.md'))).toBe(false)
    const journalAfterOffline = await readFile(journalPath, 'utf8')
    expect(journalAfterOffline).not.toContain('global_applied')

    // Direct replay via decideProposal also refuses while offline
    const offlineReplay = await decideProposal('PROP-MG-1', 'merged_global', {
      env,
      replayDecisionId: 'DEC-PROP-MG-1-r1',
    })
    expect(offlineReplay.ok).toBe(false)

    // 2. Source repo comes online with tampered patch (hash mismatch): still pending & replay rejected
    await mkdir(repoSource, { recursive: true })
    await writePendingProposals(repoSource, [
      {
        prop_id: 'PROP-MG-1',
        run_id: 'run-mg-1',
        target_file: '03-lessons.md',
        summary: 'Tampered patch',
        patch: '- tampered lesson payload',
        status: 'unreviewed',
      },
    ])
    expect(await reconcileDecisionJournal(env)).toEqual({ reconciled: 0, pending: 1 })
    expect(existsSync(join(veDir, '03-lessons.md'))).toBe(false)
    const tamperedReplay = await decideProposal('PROP-MG-1', 'merged_global', {
      env,
      replayDecisionId: 'DEC-PROP-MG-1-r1',
    })
    expect(tamperedReplay.ok).toBe(false)

    // 3. Source repo restored with authentic matching patch: reconcile applies global file and reaches source_synced
    await writePendingProposals(repoSource, [
      {
        prop_id: 'PROP-MG-1',
        run_id: 'run-mg-1',
        target_file: '03-lessons.md',
        summary: 'Authentic patch',
        patch: realPatch,
        status: 'unreviewed',
      },
    ])
    expect(await reconcileDecisionJournal(env)).toEqual({ reconciled: 1, pending: 0 })
    const globalTarget = await readFile(join(veDir, '03-lessons.md'), 'utf8')
    expect(globalTarget).toContain(realPatch)
    const finalJournal = await readFile(journalPath, 'utf8')
    expect(finalJournal).toContain('global_applied')
    expect(finalJournal).toContain('source_synced')
  })

  it('BUG_REPRO & PRESERVATION (Oracle-1): isolates malformed proposals/manifests, protects corrupted JSON files from overwrite, Fail-Closes corrupted journal, and preserves raw invalid JSONL lines', async () => {
    const ceiling = await makeTempDir('ve-oracle1-defense-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(join(repo, '.memory', 've', 'lessons'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'runs', '2026-11-29_active_run'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'runs', '2026-11-29_bad_json'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'runs', '2026-11-29_missing_applied'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'runs', '2026-11-29_valid_run'), { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }
    const veDir = getGlobalVeDir(env)
    await mkdir(veDir, { recursive: true })

    // 1. Active manifest without applied_lessons -> zero noise warnings
    await writeFile(
      join(repo, '.memory', 've', 'runs', '2026-11-29_active_run', 'manifest.json'),
      JSON.stringify({ schema_version: 2, run_id: 'run-active', lifecycle_state: 'active' }),
      'utf8',
    )
    // 2. Corrupted JSON manifest -> warning, does not throw
    await writeFile(
      join(repo, '.memory', 've', 'runs', '2026-11-29_bad_json', 'manifest.json'),
      '{not-json',
      'utf8',
    )
    // 3. Finalized manifest missing applied_lessons -> warning, does NOT throw "manifest.applied_lessons is not iterable"
    await writeFile(
      join(repo, '.memory', 've', 'runs', '2026-11-29_missing_applied', 'manifest.json'),
      JSON.stringify({ schema_version: 2, run_id: 'run-missing', lifecycle_state: 'finalized' }),
      'utf8',
    )
    // 4. Valid finalized manifest -> aggregated cleanly
    await writeFile(
      join(repo, '.memory', 've', 'runs', '2026-11-29_valid_run', 'manifest.json'),
      JSON.stringify({
        schema_version: 2,
        run_id: 'run-valid-1',
        lifecycle_state: 'finalized',
        applied_lessons: [
          {
            namespaced_id: 'global:L-001',
            ring: '02',
            origin_sha256: SAMPLE_HASH,
            outcome: 'EFFECTIVE',
          },
        ],
      }),
      'utf8',
    )

    // Proposal queue with malformed line (missing summary & source_run_id) + valid line
    const rawBadPropLine = JSON.stringify({
      prop_id: 'PROP-BAD-1705',
      source_run_id: 'run-bad',
      target_file: '03-lessons.md',
      patch: '- missing summary',
      status: 'unreviewed',
    })
    const validPropLine = JSON.stringify({
      prop_id: 'PROP-GOOD-1',
      run_id: 'run-valid-1',
      target_file: '03-lessons.md',
      summary: 'Good proposal',
      patch: '- good lesson',
      status: 'unreviewed',
    })
    const queuePath = join(repo, '.memory', 've', 'lessons', 'pending_global_backprop.jsonl')
    await writeFile(queuePath, `${rawBadPropLine}\n${validPropLine}\n`, 'utf8')

    // Review isolates bad manifest & bad proposal into warnings and returns valid proposal
    const summary = await reviewProposals(repo, { env })
    expect(summary.proposals).toHaveLength(1)
    expect(summary.proposals[0]?.prop_id).toBe('PROP-GOOD-1')
    expect(summary.aggregatedRuns).toBe(1)
    expect(summary.warnings?.length).toBeGreaterThanOrEqual(3)
    expect(summary.warnings?.some(w => w.includes('run-active'))).toBe(false)

    // Pre-seed raw invalid lines into deferred_proposals.jsonl & reviewed_proposals.jsonl
    const rawBadDeferred = '{corrupt-deferred-line'
    const rawBadReviewed = '{corrupt-reviewed-line'
    const deferredPath = join(veDir, 'deferred_proposals.jsonl')
    const reviewedPath = join(veDir, 'reviewed_proposals.jsonl')
    await writeFile(deferredPath, `${rawBadDeferred}\n`, 'utf8')
    await writeFile(reviewedPath, `${rawBadReviewed}\n`, 'utf8')

    // Defer then terminally decide PROP-GOOD-1 -> raw bad lines preserved verbatim in deferred, reviewed, and queue!
    const deferRes = await decideProposal('PROP-GOOD-1', 'deferred', {
      env,
      repoRoot: repo,
      nextReviewAt: '2026-12-01T00:00:00Z',
    })
    expect(deferRes.ok).toBe(true)
    expect(await readFile(deferredPath, 'utf8')).toContain(rawBadDeferred)
    expect(await readFile(queuePath, 'utf8')).toContain(rawBadPropLine)

    const acceptRes = await decideProposal('PROP-GOOD-1', 'local_only', { env, repoRoot: repo })
    expect(acceptRes.ok).toBe(true)
    expect(await readFile(deferredPath, 'utf8')).toContain(rawBadDeferred)
    expect(await readFile(reviewedPath, 'utf8')).toContain(rawBadReviewed)
    expect(await readFile(queuePath, 'utf8')).toContain(rawBadPropLine)

    // Fail-Closed on corrupted decision_journal.jsonl: neither decideProposal nor reconcileDecisionJournal overwrites it
    const journalPath = join(veDir, 'decision_journal.jsonl')
    const corruptedJournal = `${await readFile(journalPath, 'utf8')}{corrupt-journal-line\n`
    await writeFile(journalPath, corruptedJournal, 'utf8')
    const failClosedDecide = await decideProposal('PROP-GOOD-1', 'rejected', { env, repoRoot: repo })
    expect(failClosedDecide.ok).toBe(false)
    if (!failClosedDecide.ok) expect(failClosedDecide.error).toContain('Corrupted decision_journal.jsonl')
    expect(await readFile(journalPath, 'utf8')).toBe(corruptedJournal)
    const failClosedReconcile = await reconcileDecisionJournal(env)
    expect(failClosedReconcile).toEqual({ reconciled: 0, pending: 1 })
    expect(await readFile(journalPath, 'utf8')).toBe(corruptedJournal)

    // Corrupted workspaces.json & 03-lessons.stats.json MUST NOT be overwritten
    const wsPath = join(veDir, 'workspaces.json')
    const statsPath = join(veDir, '03-lessons.stats.json')
    const badWsRaw = '{corrupt-workspaces'
    const badStatsRaw = '{"schema_version": 2, "aggregated_run_ids": "not-array", "lessons": {}}'
    await writeFile(wsPath, badWsRaw, 'utf8')
    await writeFile(statsPath, badStatsRaw, 'utf8')

    await registerWorkspace(repo, env)
    expect(await readFile(wsPath, 'utf8')).toBe(badWsRaw)

    const fallbackStats = await readGlobalLessonStats(veDir)
    expect(fallbackStats).toEqual({ schema_version: 2, aggregated_run_ids: [], lessons: {} })

    const corruptedAgg = await aggregateGlobalLessonStats(env)
    expect(corruptedAgg.newlyAggregatedRuns).toBe(0)
    expect(corruptedAgg.warnings?.length).toBeGreaterThan(0)
    expect(await readFile(statsPath, 'utf8')).toBe(badStatsRaw)

    // Also cover invalid JSON syntax in 03-lessons.stats.json (must not overwrite)
    await writeFile(statsPath, '{corrupt-stats-json', 'utf8')
    const syntaxCorruptAgg = await aggregateGlobalLessonStats(env)
    expect(syntaxCorruptAgg.newlyAggregatedRuns).toBe(0)
    expect(syntaxCorruptAgg.warnings?.some(w => w.includes('invalid JSON syntax'))).toBe(true)
    expect(await readFile(statsPath, 'utf8')).toBe('{corrupt-stats-json')

    // Also cover aggregateGlobalLessonStats with corrupted workspaces.json when stats is valid
    await writeFile(statsPath, JSON.stringify({ schema_version: 2, aggregated_run_ids: [], lessons: {} }), 'utf8')
    const aggBadWs = await aggregateGlobalLessonStats(env)
    expect(aggBadWs.warnings?.length).toBeGreaterThan(0)
    expect(await readFile(wsPath, 'utf8')).toBe(badWsRaw)

    // Corrupted workspaces.json during reviewProposals surfaces warning and preserves disk file
    const reviewWithCorruptWs = await reviewProposals(repo, { env })
    expect(reviewWithCorruptWs.warnings?.length).toBeGreaterThan(0)
    expect(await readFile(wsPath, 'utf8')).toBe(badWsRaw)

    // getVeStatus Fail-Soft skips corrupted draft state.json (bad JSON and invalid schema) without throwing or writing
    await mkdir(join(repo, '.memory', 've', 'drafts', 'bad-json-draft'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'drafts', 'bad-schema-draft'), { recursive: true })
    await writeFile(join(repo, '.memory', 've', 'drafts', 'bad-json-draft', 'state.json'), '{bad', 'utf8')
    await writeFile(
      join(repo, '.memory', 've', 'drafts', 'bad-schema-draft', 'state.json'),
      JSON.stringify({ schema_version: 99, draft_id: '' }),
      'utf8',
    )
    const status = await getVeStatus(repo, env)
    expect(status.activeDrafts).toEqual([])
  })

  it('isKnownTestTempWorkspacePath matches only lexical absolute ve-* temp paths and rejects traversal/NUL/real repos', () => {
    expect(isKnownTestTempWorkspacePath('/tmp/ve-broker-edges-abc123/repo-b')).toBe(true)
    expect(isKnownTestTempWorkspacePath('/private/tmp/ve-broker-edges-abc123')).toBe(true)
    expect(isKnownTestTempWorkspacePath('/var/folders/q_/n5_s94257djc8ccp6hzs8f2r0000gp/T/ve-broker-edges-2uGaVU/repo-b')).toBe(true)
    expect(isKnownTestTempWorkspacePath('/private/var/folders/ab/cd1234/T/ve-status-ro-xyz')).toBe(true)

    // Reject real repos, non-ve temp paths, relative paths, dot segments, and NUL bytes
    expect(isKnownTestTempWorkspacePath('/Users/mtimer/Documents/github/voiceedge-harness')).toBe(false)
    expect(isKnownTestTempWorkspacePath('/tmp/other-project/repo')).toBe(false)
    expect(isKnownTestTempWorkspacePath('/var/folders/q_/n5/T/other-prefix-123/repo')).toBe(false)
    expect(isKnownTestTempWorkspacePath('tmp/ve-broker-edges-abc123/repo-b')).toBe(false)
    expect(isKnownTestTempWorkspacePath('')).toBe(false)
    expect(isKnownTestTempWorkspacePath('/tmp/ve-broker-edges-abc123/./repo-b')).toBe(false)
    expect(isKnownTestTempWorkspacePath('/tmp/ve-broker-edges-abc123/../real-repo')).toBe(false)
    expect(isKnownTestTempWorkspacePath('/tmp/ve-broker-edges-abc123\0/repo-b')).toBe(false)
  })

  it('pruneStaleTempWorkspaces handles missing/corrupt/clean/polluted registries, preserves permissions and schema v1, and supports custom predicates (Oracle 4)', async () => {
    const ceiling = await makeTempDir('ve-prune-ws-')
    const missingVehHome = join(ceiling, 'missing-veh')
    const missingEnv: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: missingVehHome }

    // 1. Missing workspaces.json -> short-circuits before lock with zero dir/lock/file creation
    const missingRes = await pruneStaleTempWorkspaces({ env: missingEnv })
    expect(missingRes).toEqual({ ok: true, modified: false, removed: [], kept: [] })
    expect(existsSync(missingVehHome)).toBe(false)
    expect(existsSync(join(missingVehHome, 've', '.ve-workspaces.lock'))).toBe(false)

    // 2. Default options branch under strictly isolated temporary VEH_HOME
    const savedVehHome = process.env.VEH_HOME
    process.env.VEH_HOME = join(ceiling, 'default-env-veh')
    try {
      const defaultRes = await pruneStaleTempWorkspaces()
      expect(defaultRes).toEqual({ ok: true, modified: false, removed: [], kept: [] })
      expect(existsSync(join(ceiling, 'default-env-veh'))).toBe(false)
    } finally {
      if (savedVehHome === undefined) delete process.env.VEH_HOME
      else process.env.VEH_HOME = savedVehHome
    }

    // 3. Corrupted workspaces.json -> Fail-Closed without overwriting on-disk content
    const corruptVehHome = join(ceiling, 'corrupt-veh')
    const corruptEnv: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: corruptVehHome }
    const corruptVeDir = getGlobalVeDir(corruptEnv)
    await mkdir(corruptVeDir, { recursive: true })
    const corruptWsPath = join(corruptVeDir, 'workspaces.json')
    const corruptRaw = '{not-valid-workspaces-json'
    await writeFile(corruptWsPath, corruptRaw, 'utf8')
    const corruptRes = await pruneStaleTempWorkspaces({ env: corruptEnv })
    expect(corruptRes.ok).toBe(false)
    if (!corruptRes.ok) {
      expect(corruptRes.corrupt).toBe(true)
      expect(corruptRes.modified).toBe(false)
      expect(corruptRes.removed).toEqual([])
      expect(corruptRes.kept).toEqual([])
      expect(corruptRes.error.length).toBeGreaterThan(0)
    }
    expect(await readFile(corruptWsPath, 'utf8')).toBe(corruptRaw)

    // 4. Clean registry (no stale temp entries) -> zero disk writes (exact mtime/sha preserved)
    const cleanVehHome = join(ceiling, 'clean-veh')
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: cleanVehHome }
    const cleanVeDir = getGlobalVeDir(cleanEnv)
    await mkdir(cleanVeDir, { recursive: true })
    const realRepo = join(ceiling, 'real-repo')
    await mkdir(realRepo, { recursive: true })
    const offlineRealRepo = '/Users/example/external-drive/offline-real-repo'
    const cleanWsPath = join(cleanVeDir, 'workspaces.json')
    await writeFile(
      cleanWsPath,
      `${JSON.stringify({
        schema_version: 1,
        workspaces: [
          { repo_root: realRepo, last_seen_at: '2026-11-29T23:00:09.906Z' },
          { repo_root: offlineRealRepo, last_seen_at: '2026-11-29T21:04:02.501Z' },
        ],
      }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    )
    const cleanBefore = await snapshotTree(cleanVeDir)
    const cleanRes = await pruneStaleTempWorkspaces({ env: cleanEnv })
    expect(cleanRes).toEqual({
      ok: true,
      modified: false,
      removed: [],
      kept: [
        { repo_root: realRepo, last_seen_at: '2026-11-29T23:00:09.906Z' },
        { repo_root: offlineRealRepo, last_seen_at: '2026-11-29T21:04:02.501Z' },
      ],
    })
    expect(await snapshotTree(cleanVeDir)).toEqual(cleanBefore)

    // 5. Polluted registry: removes only missing known ve-* temp paths while preserving
    //    real repo, offline non-temp repo, and still-existing temp repo; enforces 0o600 & schema v1; idempotent on 2nd run
    const pollutedVehHome = join(ceiling, 'polluted-veh')
    const pollutedEnv: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: pollutedVehHome }
    const pollutedVeDir = getGlobalVeDir(pollutedEnv)
    await mkdir(pollutedVeDir, { recursive: true })
    const existingTempRepo = await makeTempDir('ve-existing-temp-')
    const staleMacTempEntry = {
      repo_root: '/var/folders/q_/n5_s94257djc8ccp6hzs8f2r0000gp/T/ve-broker-edges-2uGaVU/repo-b',
      last_seen_at: '2026-11-29T08:35:19.164Z',
    }
    const staleTmpEntry = {
      repo_root: '/tmp/ve-broker-edges-Kgo4XR/repo-b',
      last_seen_at: '2026-11-29T09:00:00.000Z',
    }
    const keptEntries = [
      { repo_root: realRepo, last_seen_at: '2026-11-29T23:00:09.906Z' },
      { repo_root: offlineRealRepo, last_seen_at: '2026-11-29T21:04:02.501Z' },
      { repo_root: existingTempRepo, last_seen_at: '2026-11-29T22:00:00.000Z' },
    ]
    const pollutedWsPath = join(pollutedVeDir, 'workspaces.json')
    await writeFile(
      pollutedWsPath,
      `${JSON.stringify({
        schema_version: 1,
        workspaces: [keptEntries[0]!, staleMacTempEntry, keptEntries[1]!, staleTmpEntry, keptEntries[2]!],
      }, null, 2)}\n`,
      'utf8',
    )

    const firstPrune = await pruneStaleTempWorkspaces({ env: pollutedEnv })
    expect(firstPrune).toEqual({
      ok: true,
      modified: true,
      removed: [staleMacTempEntry, staleTmpEntry],
      kept: keptEntries,
    })
    const persisted = JSON.parse(await readFile(pollutedWsPath, 'utf8')) as {
      schema_version: number
      workspaces: typeof keptEntries
    }
    expect(persisted).toEqual({ schema_version: 1, workspaces: keptEntries })
    expect((await stat(pollutedWsPath)).mode & 0o777).toBe(0o600)

    // Second run is strictly idempotent with zero writes
    const afterFirstSnap = await snapshotTree(pollutedVeDir)
    const secondPrune = await pruneStaleTempWorkspaces({ env: pollutedEnv })
    expect(secondPrune).toEqual({
      ok: true,
      modified: false,
      removed: [],
      kept: keptEntries,
    })
    expect(await snapshotTree(pollutedVeDir)).toEqual(afterFirstSnap)

    // 6. Custom shouldPrune predicate removes only matching entries
    const customPrune = await pruneStaleTempWorkspaces({
      env: pollutedEnv,
      shouldPrune: entry => entry.repo_root === offlineRealRepo,
    })
    expect(customPrune).toEqual({
      ok: true,
      modified: true,
      removed: [keptEntries[1]!],
      kept: [keptEntries[0]!, keptEntries[2]!],
    })
  })

  it('CONTRACT_REGRESSION (R2): Foreman draft:<draft_id> proposal passes reviewProposals and decideProposal merged_global end-to-end', async () => {
    const ceiling = await makeTempDir('ve-broker-foreman-prop-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    await ensureSeeds(getGlobalVeDir(env))
    await registerWorkspace(repo, env, new Date('2026-12-06T10:00:00Z'))

    await writePendingProposals(repo, [
      {
        prop_id: 'PROP-FOREMAN-E2E-01',
        run_id: 'draft:2026-12-06_1750_foreman_prop',
        target_file: '03-lessons.md',
        summary: 'Foreman-submitted cross-repo proposal without implementation run_id',
        patch: '- global:L-999 | ring: 01 | when: draft-audit | action: Always verify full target document size before single-round review.',
        status: 'unreviewed',
      },
    ])

    const reviewed = await reviewProposals(repo, { env })
    expect(reviewed.warnings ?? []).toEqual([])
    expect(reviewed.proposals).toHaveLength(1)
    expect(reviewed.proposals[0]?.prop_id).toBe('PROP-FOREMAN-E2E-01')
    expect(reviewed.proposals[0]?.run_id).toBe('draft:2026-12-06_1750_foreman_prop')

    const decided = await decideProposal('PROP-FOREMAN-E2E-01', 'merged_global', { env })
    expect(decided.ok).toBe(true)
    if (decided.ok) {
      expect(decided.stage).toBe('source_synced')
    }

    const globalLessons = await readFile(join(getGlobalVeDir(env), '03-lessons.md'), 'utf8')
    expect(globalLessons).toContain('global:L-999')

    const localQueue = await readFile(join(repo, '.memory', 've', 'lessons', 'pending_global_backprop.jsonl'), 'utf8')
    const syncedLine = JSON.parse(localQueue.trim()) as ProposalRecord
    expect(syncedLine.status).toBe('merged_global')
    expect(syncedLine.decision_id).toBeTruthy()
  })

  async function writeDraftStateFixture(
    repoRoot: string,
    draftId: string,
    overrides: {
      readonly created_at: string
      readonly updated_at: string
      readonly status?: DraftState['status']
      readonly revision?: number
      readonly basis_status?: DraftState['basis_status']
    },
  ): Promise<void> {
    const draftDir = join(repoRoot, '.memory', 've', 'drafts', draftId)
    await mkdir(draftDir, { recursive: true })
    const revision = overrides.revision ?? 1
    const state: DraftState = {
      schema_version: 2,
      draft_id: draftId,
      task_slug: draftId,
      status: overrides.status ?? 'DRAFTING',
      basis_status: overrides.basis_status ?? 'FRESH',
      revision,
      current_version_file: `versions/v${String(revision).padStart(3, '0')}.md`,
      current_version_sha256: SAMPLE_HASH,
      requirement: `Fixture requirement for ${draftId}`,
      requirement_sha256: SAMPLE_HASH,
      attachment_hashes: [],
      frozen_basis_hashes: {},
      basis_override_ack: null,
      effective_lessons_sha256: SAMPLE_HASH,
      template_sha256: SAMPLE_HASH,
      open_blockers: [],
      head_sha: null,
      created_at: overrides.created_at,
      updated_at: overrides.updated_at,
      frozen_export_path: null,
      frozen_at: null,
      superseded_by: null,
      archived_export_path: null,
      parent_draft_id: null,
    }
    await writeFile(join(draftDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  }

  it('BUG_REPRO & PRESERVATION (Oracle 1): getVeStatus orders activeDrafts by updated_at descending so a recently revised older draft floats to top with zero disk writes', async () => {
    const ceiling = await makeTempDir('ve-status-oracle1-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    await writeDraftStateFixture(repo, '2026-12-01_0900_old_revised', {
      created_at: '2026-12-01T09:00:00.000Z',
      updated_at: '2026-12-09T01:00:00.000Z',
      revision: 2,
    })
    await writeDraftStateFixture(repo, '2026-12-08_2316_newer', {
      created_at: '2026-12-08T23:16:00.000Z',
      updated_at: '2026-12-08T23:16:00.000Z',
      revision: 1,
    })
    await writeDraftStateFixture(repo, '2026-12-05_1430_middle', {
      created_at: '2026-12-05T14:30:00.000Z',
      updated_at: '2026-12-05T14:30:00.000Z',
      revision: 1,
    })

    const repoBefore = await snapshotTree(repo)
    const vehBefore = await snapshotTree(vehHome)

    const status = await getVeStatus(repo, env)

    expect(status.activeDrafts.map(d => d.draftId)).toEqual([
      '2026-12-01_0900_old_revised',
      '2026-12-08_2316_newer',
      '2026-12-05_1430_middle',
    ])
    expect(await snapshotTree(repo)).toEqual(repoBefore)
    expect(await snapshotTree(vehHome)).toEqual(vehBefore)
  })

  it('regression sentinel (Oracle 2): getVeStatus orders activeDrafts by true UTC milliseconds across years, timezone offsets, and second/millisecond precision regardless of directory creation order', async () => {
    const ceiling = await makeTempDir('ve-status-oracle2-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    // Deliberately create directories out of chronological order
    await writeDraftStateFixture(repo, '2025-12-31_2359_prev_year', {
      created_at: '2025-12-31T23:00:00Z',
      updated_at: '2025-12-31T23:59:59Z',
    })
    await writeDraftStateFixture(repo, '2026-12-08_2300_utc_sec', {
      created_at: '2026-12-08T21:00:00Z',
      updated_at: '2026-12-08T23:00:00Z',
    })
    await writeDraftStateFixture(repo, '2026-12-08_2330_latest_utc', {
      created_at: '2026-12-08T22:30:00.000Z',
      updated_at: '2026-12-08T23:30:00.000Z',
    })
    await writeDraftStateFixture(repo, '2026-12-09_0700_plus08', {
      created_at: '2026-12-08T22:00:00.000Z',
      updated_at: '2026-12-09T07:00:00+08:00',
    })
    await writeDraftStateFixture(repo, '2026-12-08_2300_half_sec', {
      created_at: '2026-12-08T20:00:00.000Z',
      updated_at: '2026-12-08T23:00:00.500Z',
    })

    const status = await getVeStatus(repo, env)

    // 23:30:00.000Z > 23:00:00.500Z > 07:00:00+08:00 (=23:00:00.000Z, newer created_at) > 23:00:00Z > 2025-12-31T23:59:59Z
    expect(status.activeDrafts.map(d => d.draftId)).toEqual([
      '2026-12-08_2330_latest_utc',
      '2026-12-08_2300_half_sec',
      '2026-12-09_0700_plus08',
      '2026-12-08_2300_utc_sec',
      '2025-12-31_2359_prev_year',
    ])
  })

  it('regression sentinel (Oracle 3): getVeStatus deterministically tie-breaks equal updated_at, tolerates unparseable timestamps without NaN, and skips terminal/corrupted drafts', async () => {
    const ceiling = await makeTempDir('ve-status-oracle3-')
    const vehHome = join(ceiling, 'veh')
    const repo = join(ceiling, 'repo')
    await mkdir(repo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    const tiedUpdatedAt = '2026-12-08T12:00:00.000Z'
    // Same updated_at: break tie by created_at desc, then draftId desc
    await writeDraftStateFixture(repo, '2026-12-02_0800_tie_a', {
      created_at: '2026-12-02T08:00:00.000Z',
      updated_at: tiedUpdatedAt,
    })
    await writeDraftStateFixture(repo, '2026-12-02_0800_tie_b', {
      created_at: '2026-12-02T08:00:00.000Z',
      updated_at: tiedUpdatedAt,
    })
    await writeDraftStateFixture(repo, '2026-12-06_0900_tie_newer_created', {
      created_at: '2026-12-06T09:00:00.000Z',
      updated_at: tiedUpdatedAt,
    })

    // Unparseable updated_at entries (covering all 4 compareTimestampDesc branches)
    await writeDraftStateFixture(repo, '2026-12-07_0000_invalid_upd_valid_cre', {
      created_at: '2026-12-07T00:00:00.000Z',
      updated_at: 'not-a-timestamp',
    })
    await writeDraftStateFixture(repo, '2026-12-01_0000_invalid_both_a', {
      created_at: 'also-invalid',
      updated_at: 'bad-timestamp',
    })
    await writeDraftStateFixture(repo, '2026-12-01_0000_invalid_both_b', {
      created_at: 'still-invalid',
      updated_at: 'another-bad-timestamp',
    })

    // Terminal drafts (must be excluded)
    await writeDraftStateFixture(repo, '2026-12-09_0900_superseded', {
      created_at: '2026-12-09T09:00:00.000Z',
      updated_at: '2026-12-09T09:00:00.000Z',
      status: 'SUPERSEDED',
    })
    await writeDraftStateFixture(repo, '2026-12-09_0800_closed', {
      created_at: '2026-12-09T08:00:00.000Z',
      updated_at: '2026-12-09T08:00:00.000Z',
      status: 'CLOSED',
    })

    // Corrupted JSON and invalid schema (must Fail-Soft skip without throwing)
    await mkdir(join(repo, '.memory', 've', 'drafts', '2026-12-09_1000_corrupt_json'), { recursive: true })
    await writeFile(
      join(repo, '.memory', 've', 'drafts', '2026-12-09_1000_corrupt_json', 'state.json'),
      '{not-valid-json',
      'utf8',
    )
    await mkdir(join(repo, '.memory', 've', 'drafts', '2026-12-09_1001_invalid_schema'), { recursive: true })
    await writeFile(
      join(repo, '.memory', 've', 'drafts', '2026-12-09_1001_invalid_schema', 'state.json'),
      JSON.stringify({ schema_version: 99, draft_id: '' }),
      'utf8',
    )

    const status = await getVeStatus(repo, env)

    expect(status.activeDrafts.map(d => d.draftId)).toEqual([
      '2026-12-06_0900_tie_newer_created',
      '2026-12-02_0800_tie_b',
      '2026-12-02_0800_tie_a',
      '2026-12-07_0000_invalid_upd_valid_cre',
      '2026-12-01_0000_invalid_both_b',
      '2026-12-01_0000_invalid_both_a',
    ])
  })

  it('preserves layout_version across registerWorkspace refreshes and pruneStaleTempWorkspaces', async () => {
    const ceiling = await makeTempDir('ve-layout-ver-preserve-')
    const vehHome = join(ceiling, 'veh')
    const veDir = join(vehHome, 've')
    const liveRepo = join(ceiling, 'live-repo')
    await mkdir(veDir, { recursive: true })
    await mkdir(liveRepo, { recursive: true })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VEH_HOME: vehHome,
      GIT_CEILING_DIRECTORIES: ceiling,
    }

    const staleRepo = '/tmp/ve-stale-layout-test-99999'
    await writeFile(
      join(veDir, 'workspaces.json'),
      `${JSON.stringify({
        schema_version: 1,
        workspaces: [
          { repo_root: liveRepo, last_seen_at: '2026-12-30T00:00:00.000Z', layout_version: 2 },
          { repo_root: staleRepo, last_seen_at: '2026-12-29T00:00:00.000Z', layout_version: 2 },
        ],
      }, null, 2)}\n`,
      'utf8',
    )

    // registerWorkspace refresh must preserve layout_version: 2
    const refreshed = await registerWorkspace(liveRepo, env, new Date('2026-12-31T01:00:00.000Z'))
    const refreshedLive = refreshed.workspaces.find(w => w.repo_root === liveRepo)
    expect(refreshedLive?.layout_version).toBe(2)
    expect(refreshedLive?.last_seen_at).toBe('2026-12-31T01:00:00.000Z')

    // pruneStaleTempWorkspaces removes stale entry and preserves layout_version on kept entry
    const pruned = await pruneStaleTempWorkspaces({ env })
    expect(pruned.ok).toBe(true)
    if (pruned.ok) {
      expect(pruned.modified).toBe(true)
      expect(pruned.removed.map(w => w.repo_root)).toEqual([staleRepo])
      expect(pruned.kept).toHaveLength(1)
      expect(pruned.kept[0]?.repo_root).toBe(liveRepo)
      expect(pruned.kept[0]?.layout_version).toBe(2)
    }

    const onDisk = JSON.parse(await readFile(join(veDir, 'workspaces.json'), 'utf8')) as {
      workspaces: { repo_root: string; layout_version?: number }[]
    }
    expect(onDisk.workspaces[0]?.layout_version).toBe(2)
  })
})
