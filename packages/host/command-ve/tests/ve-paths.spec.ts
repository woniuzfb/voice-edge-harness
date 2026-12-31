import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { upsertWorkspaceEntryUnlocked, withWorkspacesLock } from '../src/broker.ts'
import {
  CURRENT_VE_MEMORY_LAYOUT_VERSION,
  ensureRepoMemoryLayout,
  hasLegacyVeMemoryLayout,
  migrateVeMemoryLayout,
} from '../src/layout-migration.ts'
import {
  resolveVePath,
  VE_DRAFTS_DIR_SEGMENTS,
  VE_LESSONS_DIR_SEGMENTS,
  VE_LESSONS_HISTORY_DIR_SEGMENTS,
  VE_LESSONS_ROLES_DIR_SEGMENTS,
  VE_PROMPTS_ARCHIVE_DIR_SEGMENTS,
  VE_PROMPTS_DIR_SEGMENTS,
  VE_ROOT_SEGMENTS,
  VE_RUNS_DIR_SEGMENTS,
  veArchivedPromptRel,
  veDraftDecisionsRel,
  veDraftDirRel,
  veDraftReviewsDirRel,
  veDraftsDirRel,
  veDraftStateRel,
  veFrozenPromptRel,
  veLessonsDirRel,
  veLessonsHistoryDirRel,
  vePendingProposalsRel,
  vePromptsArchiveDirRel,
  vePromptsDirRel,
  veQueueLockRel,
  veRoleArchiveRel,
  veRoleLessonsDirRel,
  veRoleLessonsLockRel,
  veRoleLessonsRel,
  veRunDirRel,
  veRunManifestRel,
  veRunReportRel,
  veRunsDirRel,
  veRunsIndexRel,
  veSharedLessonsArchiveRel,
  veSharedLessonsRel,
  veSharedLessonsStatsRel,
} from '../src/ve-paths.ts'

const tempDirs: string[] = []

async function makeTempRepo(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeText(root: string, rel: string, content: string): Promise<void> {
  const full = join(root, rel)
  await mkdir(join(full, '..'), { recursive: true })
  await writeFile(full, content, 'utf8')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('ve-paths SSOT path table', () => {
  it('exports canonical .memory/ve/{lessons,drafts,prompts,runs}/ segments and builders', () => {
    expect(VE_ROOT_SEGMENTS).toEqual(['.memory', 've'])
    expect(VE_LESSONS_DIR_SEGMENTS).toEqual(['.memory', 've', 'lessons'])
    expect(VE_LESSONS_ROLES_DIR_SEGMENTS).toEqual(['.memory', 've', 'lessons', 'roles'])
    expect(VE_LESSONS_HISTORY_DIR_SEGMENTS).toEqual(['.memory', 've', 'lessons', 'history'])
    expect(VE_DRAFTS_DIR_SEGMENTS).toEqual(['.memory', 've', 'drafts'])
    expect(VE_PROMPTS_DIR_SEGMENTS).toEqual(['.memory', 've', 'prompts'])
    expect(VE_PROMPTS_ARCHIVE_DIR_SEGMENTS).toEqual(['.memory', 've', 'prompts', 'archive'])
    expect(VE_RUNS_DIR_SEGMENTS).toEqual(['.memory', 've', 'runs'])

    expect(veLessonsDirRel()).toBe('.memory/ve/lessons')
    expect(veSharedLessonsRel()).toBe('.memory/ve/lessons/03-lessons.md')
    expect(veSharedLessonsStatsRel()).toBe('.memory/ve/lessons/03-lessons.stats.json')
    expect(veSharedLessonsArchiveRel()).toBe('.memory/ve/lessons/ARCHIVE.md')
    expect(vePendingProposalsRel()).toBe('.memory/ve/lessons/pending_global_backprop.jsonl')
    expect(veLessonsHistoryDirRel()).toBe('.memory/ve/lessons/history')
    expect(veRoleLessonsDirRel('impl-lead')).toBe('.memory/ve/lessons/roles/impl-lead')
    expect(veRoleLessonsRel('impl-lead')).toBe('.memory/ve/lessons/roles/impl-lead/lessons.md')
    expect(veRoleArchiveRel('impl-lead')).toBe('.memory/ve/lessons/roles/impl-lead/ARCHIVE.md')
    expect(veRoleLessonsLockRel()).toBe('.memory/ve/lessons/.ve-role-lessons')
    expect(veQueueLockRel()).toBe('.memory/ve/lessons/.ve-queue')

    expect(veDraftsDirRel()).toBe('.memory/ve/drafts')
    expect(veDraftDirRel('d1')).toBe('.memory/ve/drafts/d1')
    expect(veDraftStateRel('d1')).toBe('.memory/ve/drafts/d1/state.json')
    expect(veDraftDecisionsRel('d1')).toBe('.memory/ve/drafts/d1/decisions.jsonl')
    expect(veDraftReviewsDirRel('d1')).toBe('.memory/ve/drafts/d1/reviews')

    expect(vePromptsDirRel()).toBe('.memory/ve/prompts')
    expect(veFrozenPromptRel('d1')).toBe('.memory/ve/prompts/d1.md')
    expect(vePromptsArchiveDirRel()).toBe('.memory/ve/prompts/archive')
    expect(veArchivedPromptRel('d1.md')).toBe('.memory/ve/prompts/archive/d1.md')

    expect(veRunsDirRel()).toBe('.memory/ve/runs')
    expect(veRunsIndexRel()).toBe('.memory/ve/runs/INDEX.md')
    expect(veRunDirRel('r1')).toBe('.memory/ve/runs/r1')
    expect(veRunManifestRel('r1')).toBe('.memory/ve/runs/r1/manifest.json')
    expect(veRunReportRel('r1', '06_finalize.md')).toBe('.memory/ve/runs/r1/06_finalize.md')

    expect(resolveVePath('/repo', ...VE_RUNS_DIR_SEGMENTS, 'r1')).toBe(join('/repo', '.memory', 've', 'runs', 'r1'))
  })
})

describe('TC-26: migrateVeMemoryLayout two-phase fail-closed idempotent migration', () => {
  it('migrates full legacy layout, rewrites state/manifest paths, merges hybrid INDEX.md, preserves non-VE files, and is idempotent', async () => {
    const repo = await makeTempRepo('ve-migrate-full-')

    // Non-VE files (MUST stay untouched)
    await writeText(repo, '.memory/MEMORY.md', '# Memory\n')
    await writeText(repo, '.memory/2026-12-31.md', '# Daily\n')
    await writeText(repo, '.memory/architecture/plan.md', '# Arch\n')
    await writeText(repo, '.memory/TODO/item.md', '# Todo\n')
    await writeText(repo, '.memory/ve/custom-non-ve.txt', 'keep me\n')

    // Legacy .memory/ve/ lessons + history + stray .bak (file & dir) + .DS_Store
    await writeText(repo, '.memory/ve/03-lessons.md', '# Shared Lessons\n')
    await writeText(repo, '.memory/ve/03-lessons.stats.json', '{"schema_version":2,"aggregated_run_ids":[],"lessons":{}}\n')
    await writeText(repo, '.memory/ve/roles/impl-lead/lessons.md', '# Impl\n')
    await writeText(repo, '.memory/ve/history/2026-12-01.md', '# History\n')
    await writeText(repo, '.memory/ve/old-backup.bak/note.md', '# Backup dir\n')
    await writeText(repo, '.memory/ve/stray.bak', 'old backup\n')
    await writeText(repo, '.memory/ve/.DS_Store', 'ds')

    // Legacy .memory/foreman/drafts/ with state.json paths
    await writeText(repo, '.memory/foreman/drafts/d1/state.json', `${JSON.stringify({
      draft_id: 'd1',
      status: 'FROZEN',
      frozen_export_path: '.memory/prompt/d1.md',
      archived_export_path: '.memory/prompt/archive/d1.md',
      final_prompt_path: '.memory/prompt/d1.md',
    }, null, 2)}\n`)
    await writeText(repo, '.memory/foreman/drafts/d1/versions/v001.md', '# v1\n')

    // Legacy .memory/prompt/ including non-timestamp file and archive
    await writeText(repo, '.memory/prompt/d1.md', '# Prompt d1\n')
    await writeText(repo, '.memory/prompt/deepseek_ai_dsh_command_ve_team_fix.md', '# Named prompt\n')
    await writeText(repo, '.memory/prompt/archive/old.md', '# Archived\n')

    // Legacy .memory/DEGRADED_REVIEW/ and .memory/report/ with finalized manifest + stray file + hybrid INDEX.md
    const runId = '2026-12-30_1000_sample_run'
    await writeText(repo, `.memory/DEGRADED_REVIEW/${runId}/manifest.json`, `${JSON.stringify({
      schema_version: 2,
      run_id: runId,
      lifecycle_state: 'finalized',
      task_prompt: '.memory/prompt/d1.md',
      frozen_contracts: {
        task_contract: {
          path: `.memory/DEGRADED_REVIEW/${runId}/task_contract.frozen.md`,
          sha256: '.memory/DEGRADED_REVIEW/not-a-path-stay-untouched',
        },
      },
      dual_reviews: [
        {
          report_ref: `.memory/report/${runId}/02_team_pre_pass.md`,
          small_scope_exemption: {
            evidence_ref: `.memory/report/${runId}/01_milestone_a_design.md`,
          },
        },
      ],
      stage_gates: [
        {
          required_artifacts: [`.memory/report/${runId}/06_finalize.md`, '.memory/architecture/plan.md'],
        },
      ],
      attempts: [
        {
          pre_pass_report: `.memory/report/${runId}/02_team_pre_pass.md`,
          changes: [{ content_ref: `.memory/DEGRADED_REVIEW/${runId}/files/a.patch` }],
        },
      ],
      runtime_meta: {
        compare_protocol_source: '/abs/path/.memory/DEGRADED_REVIEW/keep',
      },
      summary: 'Keep free text .memory/report/ intact',
    }, null, 2)}\n`)
    await writeText(repo, `.memory/DEGRADED_REVIEW/${runId}/task_contract.frozen.md`, '# Contract\n')
    await writeText(repo, `.memory/report/${runId}/06_finalize.md`, '# Final\n')
    await writeText(repo, '.memory/DEGRADED_REVIEW/2026-11-29_0523_command_ve_boundary_degraded_review.md', '# Stray\n')

    // Duplicate identical file across both legacy dirs -> idempotent dedup
    await writeText(repo, `.memory/DEGRADED_REVIEW/${runId}/shared.md`, 'same bytes\n')
    await writeText(repo, `.memory/report/${runId}/shared.md`, 'same bytes\n')

    const noTrailingPipeRunId = '2026-12-29_0900_no_trailing_pipe'
    await writeText(repo, '.memory/DEGRADED_REVIEW/INDEX.md', [
      '# Index',
      '| Date | Run ID | Report |',
      '| --- | --- | --- |',
      `| 2026-12-30 | ${runId} | [old](.memory/report/${runId}/06_finalize.md) |`,
      `| 2026-12-29 | ${noTrailingPipeRunId} | [final](.memory/report/${noTrailingPipeRunId}/06_finalize.md)`,
    ].join('\n'))
    await writeText(repo, '.memory/report/INDEX.md', [
      '# Report Index',
      `- \`${runId}\` — Finalized ([manifest](../DEGRADED_REVIEW/${runId}/manifest.json), [final](../report/${runId}/06_finalize.md), [prompt](../prompt/d1.md))`,
    ].join('\n'))

    // 1. Dry-run: zero disk writes, includes planned rewrite_json for pending moves
    const dry = await migrateVeMemoryLayout(repo, { dryRun: true })
    expect(dry.ok).toBe(true)
    expect(dry.dryRun).toBe(true)
    expect(dry.changes).toBeGreaterThan(0)
    expect(dry.plannedOps.some(op => op.kind === 'rewrite_json' && op.dst === '.memory/ve/drafts/d1/state.json')).toBe(true)
    expect(dry.plannedOps.some(op => op.kind === 'rewrite_json' && op.dst === `.memory/ve/runs/${runId}/manifest.json`)).toBe(true)
    expect(existsSync(join(repo, '.memory/foreman/drafts/d1/state.json'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/drafts/d1/state.json'))).toBe(false)

    // 2. Real migration
    const res = await migrateVeMemoryLayout(repo)
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
    expect(res.changes).toBeGreaterThan(0)
    expect(res.skippedIdentical.length).toBeGreaterThanOrEqual(1)

    // Non-VE files untouched & .memory/ve/ not deleted
    expect(await readFile(join(repo, '.memory/MEMORY.md'), 'utf8')).toBe('# Memory\n')
    expect(await readFile(join(repo, '.memory/architecture/plan.md'), 'utf8')).toBe('# Arch\n')
    expect(await readFile(join(repo, '.memory/ve/custom-non-ve.txt'), 'utf8')).toBe('keep me\n')

    // Emptied legacy directories removed (including emptied managed subdirs under .memory/ve/)
    expect(existsSync(join(repo, '.memory/ve/roles'))).toBe(false)
    expect(existsSync(join(repo, '.memory/ve/history'))).toBe(false)
    expect(existsSync(join(repo, '.memory/ve/old-backup.bak'))).toBe(false)
    expect(existsSync(join(repo, '.memory/foreman'))).toBe(false)
    expect(existsSync(join(repo, '.memory/prompt'))).toBe(false)
    expect(existsSync(join(repo, '.memory/report'))).toBe(false)
    expect(existsSync(join(repo, '.memory/DEGRADED_REVIEW'))).toBe(false)

    // Moved files in new locations (stray .bak files & dirs go to .memory/ve/lessons/history/)
    expect(existsSync(join(repo, '.memory/ve/lessons/03-lessons.md'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/lessons/roles/impl-lead/lessons.md'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/lessons/history/2026-12-01.md'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/lessons/history/old-backup.bak/note.md'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/lessons/history/stray.bak'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/lessons/stray.bak'))).toBe(false)
    expect(existsSync(join(repo, '.memory/ve/lessons/old-backup.bak'))).toBe(false)
    expect(existsSync(join(repo, '.memory/ve/prompts/d1.md'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/prompts/deepseek_ai_dsh_command_ve_team_fix.md'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/prompts/archive/old.md'))).toBe(true)
    expect(existsSync(join(repo, '.memory/ve/runs/2026-11-29_0523_command_ve_boundary_degraded_review.md'))).toBe(true)

    // Rewritten state.json
    const state = JSON.parse(await readFile(join(repo, '.memory/ve/drafts/d1/state.json'), 'utf8')) as Record<string, string>
    expect(state.frozen_export_path).toBe('.memory/ve/prompts/d1.md')
    expect(state.archived_export_path).toBe('.memory/ve/prompts/archive/d1.md')
    expect(state.final_prompt_path).toBe('.memory/ve/prompts/d1.md')

    // Rewritten manifest.json
    const manifest = JSON.parse(await readFile(join(repo, `.memory/ve/runs/${runId}/manifest.json`), 'utf8')) as {
      task_prompt: string
      frozen_contracts: { task_contract: { path: string; sha256: string } }
      dual_reviews: { report_ref: string; small_scope_exemption: { evidence_ref: string } }[]
      stage_gates: { required_artifacts: string[] }[]
      attempts: { pre_pass_report: string; changes: { content_ref: string }[] }[]
      runtime_meta: { compare_protocol_source: string }
      summary: string
    }
    expect(manifest.task_prompt).toBe('.memory/ve/prompts/d1.md')
    expect(manifest.frozen_contracts.task_contract.path).toBe(`.memory/ve/runs/${runId}/task_contract.frozen.md`)
    expect(manifest.frozen_contracts.task_contract.sha256).toBe('.memory/DEGRADED_REVIEW/not-a-path-stay-untouched')
    expect(manifest.dual_reviews[0]?.report_ref).toBe(`.memory/ve/runs/${runId}/02_team_pre_pass.md`)
    expect(manifest.dual_reviews[0]?.small_scope_exemption.evidence_ref).toBe(`.memory/ve/runs/${runId}/01_milestone_a_design.md`)
    expect(manifest.stage_gates[0]?.required_artifacts).toEqual([`.memory/ve/runs/${runId}/06_finalize.md`, '.memory/architecture/plan.md'])
    expect(manifest.attempts[0]?.pre_pass_report).toBe(`.memory/ve/runs/${runId}/02_team_pre_pass.md`)
    expect(manifest.attempts[0]?.changes[0]?.content_ref).toBe(`.memory/ve/runs/${runId}/files/a.patch`)
    expect(manifest.runtime_meta.compare_protocol_source).toBe('/abs/path/.memory/DEGRADED_REVIEW/keep')
    expect(manifest.summary).toBe('Keep free text .memory/report/ intact')

    // Merged INDEX.md (including GFM table row without trailing pipe)
    const indexText = await readFile(join(repo, '.memory/ve/runs/INDEX.md'), 'utf8')
    expect(indexText).toContain(`- \`${runId}\``)
    expect(indexText).toContain(`- \`${noTrailingPipeRunId}\` — 2026-12-29 — [final](./${noTrailingPipeRunId}/06_finalize.md)`)
    expect(indexText).toContain(`./${runId}/manifest.json`)
    expect(indexText).toContain(`./${runId}/06_finalize.md`)
    expect(indexText).toContain('../prompts/d1.md')
    expect(indexText).not.toContain('../DEGRADED_REVIEW/')
    expect(indexText).not.toContain('../report/')

    // 3. Second execution is strictly idempotent (changes === 0)
    const second = await migrateVeMemoryLayout(repo)
    expect(second.ok).toBe(true)
    expect(second.changes).toBe(0)
  })

  it('migrates historical active manifests while still failing closed on corrupted manifests, active locks, symlinks, hash conflicts, or unknown legacy entries', async () => {
    // Historical active manifest is allowed and migrated with internal paths rewritten & lifecycle_state preserved
    {
      const repo = await makeTempRepo('ve-migrate-active-')
      await writeText(
        repo,
        '.memory/DEGRADED_REVIEW/2026-12-31_0001_active/manifest.json',
        `${JSON.stringify({
          schema_version: 2,
          run_id: '2026-12-31_0001_active',
          lifecycle_state: 'active',
          task_prompt: '.memory/prompt/a.md',
          report_ref: '.memory/report/2026-12-31_0001_active/01_design.md',
        })}\n`,
      )
      await writeText(repo, '.memory/prompt/a.md', '# a\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(true)
      expect(res.changes).toBeGreaterThan(0)
      expect(existsSync(join(repo, '.memory/prompt/a.md'))).toBe(false)
      expect(existsSync(join(repo, '.memory/ve/prompts/a.md'))).toBe(true)
      const migrated = JSON.parse(
        await readFile(join(repo, '.memory/ve/runs/2026-12-31_0001_active/manifest.json'), 'utf8'),
      ) as { lifecycle_state: string; task_prompt: string; report_ref: string }
      expect(migrated.lifecycle_state).toBe('active')
      expect(migrated.task_prompt).toBe('.memory/ve/prompts/a.md')
      expect(migrated.report_ref).toBe('.memory/ve/runs/2026-12-31_0001_active/01_design.md')
    }

    // Active manifest coexisting with a corrupted manifest still fails closed with zero writes
    {
      const repo = await makeTempRepo('ve-migrate-active-corrupt-')
      await writeText(repo, '.memory/DEGRADED_REVIEW/2026-12-31_0001_active/manifest.json', '{"lifecycle_state":"active"}\n')
      await writeText(repo, '.memory/report/2026-12-31_0002_bad/manifest.json', '{not-json\n')
      await writeText(repo, '.memory/prompt/a.md', '# a\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Corrupted manifest JSON'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/a.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/prompts/a.md'))).toBe(false)
    }

    // Active manifest coexisting with an active lock is still blocked by the lock
    {
      const repo = await makeTempRepo('ve-migrate-active-lock-')
      await writeText(repo, '.memory/DEGRADED_REVIEW/2026-12-31_0001_active/manifest.json', '{"lifecycle_state":"active"}\n')
      await writeText(repo, '.memory/ve/.ve-queue.lock', 'pid=999\n')
      await writeText(repo, '.memory/prompt/a.md', '# a\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.ve-queue.lock'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/a.md'))).toBe(true)
    }

    // Active lock file
    {
      const repo = await makeTempRepo('ve-migrate-lock-')
      await writeText(repo, '.memory/ve/.ve-role-lessons.lock', 'pid=123\n')
      await writeText(repo, '.memory/prompt/a.md', '# a\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('.ve-role-lessons.lock'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/a.md'))).toBe(true)
    }

    // Multi-source different-hash conflict
    {
      const repo = await makeTempRepo('ve-migrate-conflict-')
      await writeText(repo, '.memory/DEGRADED_REVIEW/r1/dup.md', 'version A\n')
      await writeText(repo, '.memory/report/r1/dup.md', 'version B\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('Multi-source content hash conflict'))).toBe(true)
      expect(existsSync(join(repo, '.memory/DEGRADED_REVIEW/r1/dup.md'))).toBe(true)
    }

    // Symlink in source tree
    {
      const repo = await makeTempRepo('ve-migrate-symlink-')
      await writeText(repo, 'outside.txt', 'secret\n')
      await mkdir(join(repo, '.memory/prompt'), { recursive: true })
      await symlink(join(repo, 'outside.txt'), join(repo, '.memory/prompt/evil.md'))
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('Symlink forbidden'))).toBe(true)
    }

    // Unknown entry in .memory/foreman/
    {
      const repo = await makeTempRepo('ve-migrate-unknown-')
      await writeText(repo, '.memory/foreman/unexpected.txt', 'oops\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('Unexpected entry under .memory/foreman/'))).toBe(true)
    }
  })

  it('fails closed on prefix conflicts, ENOTDIR ancestors, top-level .bak/.DS_Store symlinks, existing dst conflicts, corrupted JSON, and unknown prompt subdirs; deduplicates identical existing dst', async () => {
    // 1. Multi-source file vs directory prefix conflict
    {
      const repo = await makeTempRepo('ve-migrate-prefix-')
      await writeText(repo, '.memory/DEGRADED_REVIEW/r1', 'file named r1\n')
      await writeText(repo, '.memory/report/r1/note.md', 'nested under r1\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Destination path prefix type conflict'))).toBe(true)
      expect(existsSync(join(repo, '.memory/DEGRADED_REVIEW/r1'))).toBe(true)
    }

    // 2. Existing regular file blocking destination ancestor (ENOTDIR -> structured error)
    {
      const repo = await makeTempRepo('ve-migrate-enotdir-')
      await writeText(repo, '.memory/ve/runs/r1', 'regular file blocking dir\n')
      await writeText(repo, '.memory/report/r1/06_finalize.md', '# Final\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Destination ancestor is not a directory'))).toBe(true)
      expect(existsSync(join(repo, '.memory/report/r1/06_finalize.md'))).toBe(true)
    }

    // 3. Top-level .bak symlink and .DS_Store symlink in .memory/ve/
    {
      const repo = await makeTempRepo('ve-migrate-ve-symlinks-')
      await writeText(repo, 'outside.txt', 'outside\n')
      await mkdir(join(repo, '.memory/ve'), { recursive: true })
      await symlink(join(repo, 'outside.txt'), join(repo, '.memory/ve/evil.bak'))
      await symlink(join(repo, 'outside.txt'), join(repo, '.memory/ve/.DS_Store'))
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Symlink forbidden in .memory/ve/: .memory/ve/evil.bak'))).toBe(true)
      expect(res.errors.some(e => e.includes('Symlink forbidden in .memory/ve/: .memory/ve/.DS_Store'))).toBe(true)
    }

    // 4. Existing destination file with different hash (fail-closed) vs identical hash (dedup)
    {
      const repo = await makeTempRepo('ve-migrate-existing-dst-diff-')
      await writeText(repo, '.memory/ve/prompts/d1.md', 'existing version\n')
      await writeText(repo, '.memory/prompt/d1.md', 'conflicting legacy version\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Content hash conflict at destination'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/d1.md'))).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-migrate-existing-dst-same-')
      await writeText(repo, '.memory/ve/prompts/d1.md', 'identical content\n')
      await writeText(repo, '.memory/prompt/d1.md', 'identical content\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(true)
      expect(res.skippedIdentical.some(s => s.includes('.memory/prompt/d1.md == .memory/ve/prompts/d1.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt'))).toBe(false)
      expect(await readFile(join(repo, '.memory/ve/prompts/d1.md'), 'utf8')).toBe('identical content\n')
    }

    // 5. Corrupted JSON in state.json and manifest.json
    {
      const repo = await makeTempRepo('ve-migrate-bad-json-')
      await writeText(repo, '.memory/foreman/drafts/d1/state.json', '{bad json')
      await writeText(repo, '.memory/DEGRADED_REVIEW/r1/manifest.json', '{bad json')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Corrupted draft state JSON'))).toBe(true)
      expect(res.errors.some(e => e.includes('Corrupted manifest JSON'))).toBe(true)
    }

    // 6. Unexpected subdirectory under .memory/prompt/
    {
      const repo = await makeTempRepo('ve-migrate-prompt-subdir-')
      await writeText(repo, '.memory/prompt/unknown_sub/a.md', '# a\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Unexpected subdirectory under .memory/prompt/'))).toBe(true)
    }

    // 7. Regular-file ancestors (.memory/ve, .memory/ve/prompts, .memory/ve/lessons, .memory/foreman) never throw ENOTDIR
    {
      const repo = await makeTempRepo('ve-migrate-file-ve-')
      await writeText(repo, '.memory/ve', 'not a dir\n')
      await writeText(repo, '.memory/prompt/d1.md', '# prompt\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Unsafe or non-directory .memory/ve root.'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/d1.md'))).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-migrate-file-ve-prompts-')
      await writeText(repo, '.memory/ve/prompts', 'not a dir\n')
      await writeText(repo, '.memory/prompt/d1.md', '# prompt\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/ve/prompts'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/d1.md'))).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-migrate-file-ve-lessons-')
      await writeText(repo, '.memory/ve/lessons', 'not a dir\n')
      await writeText(repo, '.memory/ve/lessons.md', '# lessons\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/ve/lessons'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/lessons.md'))).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-migrate-file-foreman-')
      await writeText(repo, '.memory/foreman', 'not a dir\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Unsafe or non-directory path: .memory/foreman'))).toBe(true)
    }

    // 8. Non-file INDEX.md (directory with child file) alongside regular INDEX.md fails closed with zero writes
    {
      const repo = await makeTempRepo('ve-migrate-index-dir-')
      await writeText(repo, '.memory/DEGRADED_REVIEW/INDEX.md/child.md', '# child\n')
      await writeText(repo, '.memory/report/INDEX.md', '- 2026-12-31_0742_run_a\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Unsafe or non-file INDEX.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/runs/INDEX.md'))).toBe(false)
      expect(existsSync(join(repo, '.memory/DEGRADED_REVIEW/INDEX.md/child.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/report/INDEX.md'))).toBe(true)
    }

    // 9. Compact-formatted existing state.json / manifest.json without legacy paths are never rewritten
    {
      const repo = await makeTempRepo('ve-migrate-compact-json-')
      const compactState = '{"draft_id":"d_compact","status":"FROZEN","final_prompt_path":".memory/ve/prompts/d_compact.md"}'
      const compactManifest = '{"schema_version":2,"run_id":"2026-12-30_1001_compact","lifecycle_state":"finalized","task_prompt":".memory/ve/prompts/d_compact.md"}'
      await writeText(repo, '.memory/ve/drafts/d_compact/state.json', compactState)
      await writeText(repo, '.memory/ve/runs/2026-12-30_1001_compact/manifest.json', compactManifest)

      const dry = await migrateVeMemoryLayout(repo, { dryRun: true })
      expect(dry.ok).toBe(true)
      expect(dry.changes).toBe(0)
      expect(dry.plannedOps).toEqual([])

      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(true)
      expect(res.changes).toBe(0)
      expect(res.plannedOps).toEqual([])
      expect(await readFile(join(repo, '.memory/ve/drafts/d_compact/state.json'), 'utf8')).toBe(compactState)
      expect(await readFile(join(repo, '.memory/ve/runs/2026-12-30_1001_compact/manifest.json'), 'utf8')).toBe(compactManifest)
    }

    // 10. Active draft *.lock / .draft.lock under .memory/foreman/drafts or .memory/ve/drafts fails closed with zero writes
    {
      const repo = await makeTempRepo('ve-migrate-draft-lock-')
      await writeText(repo, '.memory/foreman/drafts/d1/.draft.lock', 'pid=456\n')
      await writeText(repo, '.memory/foreman/drafts/d1/state.json', '{"draft_id":"d1","status":"DRAFT"}\n')
      await writeText(repo, '.memory/prompt/a.md', '# a\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/foreman/drafts/d1/.draft.lock'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/a.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/prompts/a.md'))).toBe(false)
    }
    {
      const repo = await makeTempRepo('ve-migrate-ve-draft-lock-')
      await writeText(repo, '.memory/ve/drafts/d2/.draft.lock', 'pid=789\n')
      await writeText(repo, '.memory/prompt/b.md', '# b\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/ve/drafts/d2/.draft.lock'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/b.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/prompts/b.md'))).toBe(false)
    }

    // 14. Root & child symlink defense (.memory/report, .memory/prompt, .memory/foreman/drafts, non-.lock child)
    {
      const repo = await makeTempRepo('ve-migrate-report-root-sym-')
      const outside = await makeTempRepo('ve-migrate-report-root-outside-')
      await mkdir(join(repo, '.memory'), { recursive: true })
      await writeText(repo, '.memory/prompt/keep.md', '# keep\n')
      await writeText(outside, 'r1/06_finalize.md', '# outside\n')
      await symlink(outside, join(repo, '.memory/report'))
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/report'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/keep.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/prompts/keep.md'))).toBe(false)
    }
    {
      const repo = await makeTempRepo('ve-migrate-prompt-root-sym-')
      const outside = await makeTempRepo('ve-migrate-prompt-root-outside-')
      await mkdir(join(repo, '.memory'), { recursive: true })
      await writeText(repo, '.memory/report/r1/06_finalize.md', '# keep\n')
      await writeText(outside, 'p1.md', '# outside\n')
      await symlink(outside, join(repo, '.memory/prompt'))
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/prompt'))).toBe(true)
      expect(existsSync(join(repo, '.memory/report/r1/06_finalize.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/runs/r1/06_finalize.md'))).toBe(false)
    }
    {
      const repo = await makeTempRepo('ve-migrate-foreman-drafts-sym-')
      const outside = await makeTempRepo('ve-migrate-foreman-drafts-outside-')
      await mkdir(join(repo, '.memory/foreman'), { recursive: true })
      await writeText(repo, '.memory/prompt/keep.md', '# keep\n')
      await writeText(outside, 'd1/state.json', '{"broken":')
      await symlink(outside, join(repo, '.memory/foreman/drafts'))
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/foreman/drafts'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/keep.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/prompts/keep.md'))).toBe(false)
    }
    {
      const repo = await makeTempRepo('ve-migrate-foreman-child-sym-')
      const outside = await makeTempRepo('ve-migrate-foreman-child-outside-')
      await mkdir(join(repo, '.memory/foreman/drafts'), { recursive: true })
      await writeText(repo, '.memory/prompt/keep.md', '# keep\n')
      await writeText(outside, 'secret.txt', 'secret\n')
      await symlink(join(outside, 'secret.txt'), join(repo, '.memory/foreman/drafts/link_entry.txt'))
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/foreman/drafts/link_entry.txt'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/keep.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/prompts/keep.md'))).toBe(false)
    }
  })

  it('hasLegacyVeMemoryLayout covers clean, pure v2, non-VE files, .DS_Store, symlinks, non-dir roots, and empty legacy dirs', async () => {
    // 1. Empty repo (no .memory) -> false
    {
      const repo = await makeTempRepo('ve-has-legacy-empty-')
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(false)
    }

    // 2. .memory is a regular file or symlink -> true
    {
      const repo = await makeTempRepo('ve-has-legacy-mem-file-')
      await writeText(repo, '.memory', 'file\n')
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-has-legacy-mem-sym-')
      await writeText(repo, 'target.txt', 'x\n')
      await symlink(join(repo, 'target.txt'), join(repo, '.memory'))
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }

    // 3. .memory exists without .memory/ve or legacy top dirs -> false
    {
      const repo = await makeTempRepo('ve-has-legacy-no-ve-')
      await writeText(repo, '.memory/MEMORY.md', '# mem\n')
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(false)
    }

    // 4. Pure v2 repo with custom-non-ve.txt and regular .DS_Store -> false
    {
      const repo = await makeTempRepo('ve-has-legacy-v2-clean-')
      await mkdir(join(repo, '.memory/ve/lessons'), { recursive: true })
      await mkdir(join(repo, '.memory/ve/drafts'), { recursive: true })
      await mkdir(join(repo, '.memory/ve/prompts'), { recursive: true })
      await mkdir(join(repo, '.memory/ve/runs'), { recursive: true })
      await writeText(repo, '.memory/ve/custom-non-ve.txt', 'keep\n')
      await writeText(repo, '.memory/ve/.DS_Store', 'finder-meta')
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(false)
    }

    // 5. .memory/ve/.DS_Store as symlink or directory -> true
    {
      const repo = await makeTempRepo('ve-has-legacy-ds-sym-')
      await mkdir(join(repo, '.memory/ve'), { recursive: true })
      await writeText(repo, 't.txt', 'x\n')
      await symlink(join(repo, 't.txt'), join(repo, '.memory/ve/.DS_Store'))
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-has-legacy-ds-dir-')
      await mkdir(join(repo, '.memory/ve/.DS_Store'), { recursive: true })
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }

    // 6. .memory/ve as file or symlink -> true
    {
      const repo = await makeTempRepo('ve-has-legacy-ve-file-')
      await writeText(repo, '.memory/ve', 'not-a-dir\n')
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-has-legacy-ve-sym-')
      await mkdir(join(repo, '.memory'), { recursive: true })
      await mkdir(join(repo, 'other'), { recursive: true })
      await symlink(join(repo, 'other'), join(repo, '.memory/ve'))
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }

    // 7. VE_TARGET_SUBDIRS entry as file or symlink -> true
    {
      const repo = await makeTempRepo('ve-has-legacy-target-file-')
      await writeText(repo, '.memory/ve/lessons', 'not-dir\n')
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-has-legacy-target-sym-')
      await mkdir(join(repo, '.memory/ve'), { recursive: true })
      await mkdir(join(repo, 'real-runs'), { recursive: true })
      await symlink(join(repo, 'real-runs'), join(repo, '.memory/ve/runs'))
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }

    // 8. Whitelisted entry or *.bak under .memory/ve -> true
    {
      const repo = await makeTempRepo('ve-has-legacy-ve-bak-')
      await writeText(repo, '.memory/ve/old.bak', 'bak\n')
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
    }

    // 9. Empty legacy directory -> true, and migrateVeMemoryLayout removes it with changes > 0
    {
      const repo = await makeTempRepo('ve-has-legacy-empty-dir-')
      await mkdir(join(repo, '.memory/report'), { recursive: true })
      expect(await hasLegacyVeMemoryLayout(repo)).toBe(true)
      const veh = await makeTempRepo('ve-has-legacy-empty-dir-veh-')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: veh }
      const res = await ensureRepoMemoryLayout(repo, env, new Date('2026-12-31T00:00:00.000Z'))
      expect(res.ok).toBe(true)
      if (res.ok && res.status === 'migrated') {
        expect(res.migration.changes).toBeGreaterThan(0)
      } else {
        expect.unreachable('expected migrated status for empty legacy dir')
      }
      expect(existsSync(join(repo, '.memory/report'))).toBe(false)
    }
  })

  it('ensureRepoMemoryLayout covers fast-path, zero-write clean repo, first migration, corrupted workspaces.json, blocked conflict, deterministic lock double-check, and top-level catch', async () => {
    // 1. Clean repo -> no_legacy_layout without creating veDir or workspaces.json (also exercises default env/now)
    {
      const repo = await makeTempRepo('ve-ensure-clean-')
      const veh = join(await makeTempRepo('ve-ensure-clean-veh-'), 'nested-veh')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: veh }
      const res = await ensureRepoMemoryLayout(repo, env)
      expect(res).toEqual({
        ok: true,
        status: 'no_legacy_layout',
        layoutVersion: CURRENT_VE_MEMORY_LAYOUT_VERSION,
      })
      expect(existsSync(veh)).toBe(false)

      // Default env/now on a fresh repo with no .memory/ also short-circuits read-only (isolated from host VEH_HOME)
      vi.stubEnv('VEH_HOME', veh)
      try {
        const defaultRes = await ensureRepoMemoryLayout(repo)
        expect(defaultRes).toEqual({
          ok: true,
          status: 'no_legacy_layout',
          layoutVersion: CURRENT_VE_MEMORY_LAYOUT_VERSION,
        })
      } finally {
        vi.unstubAllEnvs()
      }
    }

    // 2. First migration writes layout_version: 2; second call hits already_current
    {
      const repo = await makeTempRepo('ve-ensure-migrate-')
      const veh = await makeTempRepo('ve-ensure-migrate-veh-')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: veh }
      await writeText(repo, '.memory/prompt/p1.md', '# p1\n')

      const first = await ensureRepoMemoryLayout(repo, env, new Date('2026-12-31T01:00:00.000Z'))
      expect(first.ok).toBe(true)
      expect(first.status).toBe('migrated')
      expect(existsSync(join(repo, '.memory/ve/prompts/p1.md'))).toBe(true)

      const wsPath = join(veh, 've', 'workspaces.json')
      const ws = JSON.parse(await readFile(wsPath, 'utf8')) as {
        workspaces: { repo_root: string; layout_version?: number }[]
      }
      expect(ws.workspaces[0]?.repo_root).toBe(repo)
      expect(ws.workspaces[0]?.layout_version).toBe(2)

      const second = await ensureRepoMemoryLayout(repo, env)
      expect(second).toEqual({
        ok: true,
        status: 'already_current',
        layoutVersion: 2,
      })
    }

    // 3. Corrupted workspaces.json -> still migrates repo, preserves corrupted file, and returns warnings
    {
      const repo = await makeTempRepo('ve-ensure-corrupt-ws-')
      const veh = await makeTempRepo('ve-ensure-corrupt-ws-veh-')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: veh }
      const wsPath = join(veh, 've', 'workspaces.json')
      await mkdir(join(veh, 've'), { recursive: true })
      const corruptRaw = '{broken-workspaces-json\n'
      await writeFile(wsPath, corruptRaw, 'utf8')
      await writeText(repo, '.memory/prompt/c1.md', '# c1\n')

      const res = await ensureRepoMemoryLayout(repo, env, new Date('2026-12-31T02:00:00.000Z'))
      expect(res.ok).toBe(true)
      expect(res.status).toBe('migrated')
      if (res.ok && res.status === 'migrated') {
        expect(res.warnings?.length).toBeGreaterThan(0)
      }
      expect(existsSync(join(repo, '.memory/ve/prompts/c1.md'))).toBe(true)
      expect(await readFile(wsPath, 'utf8')).toBe(corruptRaw)
    }

    // 4. Safety conflict -> blocked and does NOT write layout_version: 2
    {
      const repo = await makeTempRepo('ve-ensure-blocked-')
      const veh = await makeTempRepo('ve-ensure-blocked-veh-')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: veh }
      await writeText(repo, '.memory/foreman/unexpected.txt', 'bad\n')

      const res = await ensureRepoMemoryLayout(repo, env)
      expect(res.ok).toBe(false)
      expect(res.status).toBe('blocked')
      if (!res.ok) {
        expect(res.errors.length).toBeGreaterThan(0)
        expect(res.migration?.ok).toBe(false)
      }
      expect(existsSync(join(veh, 've', 'workspaces.json'))).toBe(false)
    }

    // 5. Deterministic in-lock double-check hits already_current while lock is held by concurrent caller
    {
      const repo = await makeTempRepo('ve-ensure-lock-recheck-')
      const veh = await makeTempRepo('ve-ensure-lock-recheck-veh-')
      const veDir = join(veh, 've')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: veh }
      await writeText(repo, '.memory/prompt/r1.md', '# r1\n')

      let releaseLock!: () => void
      let notifyLockHeld!: () => void
      const lockHeld = new Promise<void>((resolveReady) => {
        notifyLockHeld = resolveReady
      })
      const lockHolder = withWorkspacesLock(veDir, async () => {
        notifyLockHeld()
        await new Promise<void>((resolveRelease) => {
          releaseLock = resolveRelease
        })
        // Simulate winning concurrent caller marking layout_version: 2 before releasing lock
        await upsertWorkspaceEntryUnlocked(veDir, repo, new Date('2026-12-31T03:00:00.000Z'), {
          layoutVersion: CURRENT_VE_MEMORY_LAYOUT_VERSION,
        })
      })
      await lockHeld

      // Step 1 readWorkspacesChecked checks existsSync(workspaces.json) synchronously (false) before
      // yielding, so releasing the lock immediately guarantees Step 1 misses, Step 2 sees legacy
      // .memory/prompt/r1.md, and Step 3's in-lock double-check observes layout_version: 2.
      const pending = ensureRepoMemoryLayout(repo, env)
      releaseLock()

      const [, res] = await Promise.all([lockHolder, pending])
      expect(res).toEqual({
        ok: true,
        status: 'already_current',
        layoutVersion: CURRENT_VE_MEMORY_LAYOUT_VERSION,
      })
      expect(existsSync(join(repo, '.memory/prompt/r1.md'))).toBe(true)
    }

    // 6. Deterministic top-level try/catch fallback when veDir is a regular file (mkdir/withWorkspacesLock throws)
    {
      const repo = await makeTempRepo('ve-ensure-catch-')
      const veh = await makeTempRepo('ve-ensure-catch-veh-')
      await writeFile(join(veh, 've'), 'blocking-file\n', 'utf8')
      await writeText(repo, '.memory/prompt/e1.md', '# e1\n')
      const env: NodeJS.ProcessEnv = { ...process.env, VEH_HOME: veh }

      const res = await ensureRepoMemoryLayout(repo, env)
      expect(res.ok).toBe(false)
      expect(res.status).toBe('blocked')
      if (!res.ok) {
        expect(res.errors[0]).toContain('Automatic VE layout migration failed:')
      }
    }
  })

  it('covers remaining layout-migration edge branches (no .memory, INDEX.md merge/idempotency/ENOTDIR/non-file, .DS_Store, non-object/non-file JSON, ENOTDIR dst, and dryRun unchanged JSON)', async () => {
    // 1. Repo without .memory/ returns ok with 0 changes
    {
      const repo = await makeTempRepo('ve-edge-nomem-')
      const res = await migrateVeMemoryLayout(repo)
      expect(res).toEqual({
        ok: true,
        dryRun: false,
        changes: 0,
        plannedOps: [],
        skippedIdentical: [],
        errors: [],
      })
    }

    // 2. INDEX.md edges: single-cell row, star bullet, prose, no-id bullet, matching v2 INDEX.md, empty INDEX.md
    {
      const repo = await makeTempRepo('ve-edge-index-merge-')
      const runA = '2026-12-30_0001_only_id'
      const runB = '2026-12-30_0002_star_run'
      await writeText(
        repo,
        '.memory/report/INDEX.md',
        [
          '# Old Index',
          'Some non-list prose line',
          `- ${runA}`,
          '- bullet without any run id',
          `| ${runA} |`,
          `* ${runB} — summary`,
        ].join('\n') + '\n',
      )
      await writeText(
        repo,
        '.memory/ve/runs/INDEX.md',
        `# VE Runs Index\n\n- \`${runB}\` — summary\n- \`${runA}\`\n`,
      )
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(true)
      expect(res.plannedOps.some(op => op.kind === 'write_index')).toBe(false)
      expect(existsSync(join(repo, '.memory/report/INDEX.md'))).toBe(false)
    }
    {
      const repo = await makeTempRepo('ve-edge-index-empty-')
      await writeText(repo, '.memory/report/INDEX.md', '# Empty Heading Only\n\nNo run ids here\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(true)
      expect(await readFile(join(repo, '.memory/ve/runs/INDEX.md'), 'utf8')).toBe('# VE Runs Index\n')
    }
    {
      const repo = await makeTempRepo('ve-edge-index-existing-dir-')
      await writeText(repo, '.memory/report/INDEX.md', '- 2026-12-30_0003_r\n')
      await mkdir(join(repo, '.memory/ve/runs/INDEX.md'), { recursive: true })
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('Unsafe or non-file existing index'))).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-edge-non-dir-targets-')
      await writeText(repo, '.memory/report/INDEX.md', '- 2026-12-30_0004_r\n')
      await writeText(repo, '.memory/ve/runs', 'not-a-dir\n')
      await writeText(repo, '.memory/report/r1/sub/deep.md', '# deep\n')
      await writeText(repo, '.memory/ve/prompts', 'not-a-dir\n')
      await writeText(repo, '.memory/prompt/p1.md', '# p1\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('Unsafe or non-directory target ancestor: .memory/ve/runs'))).toBe(true)
      expect(res.errors.some(e => e.includes('Unsafe or non-directory target ancestor: .memory/ve/prompts'))).toBe(true)
    }

    // 3. .DS_Store inside foreman, foreman/drafts, prompt, report, and nested subdirs; plus non-file .memory/ve/.DS_Store
    {
      const repo = await makeTempRepo('ve-edge-ds-stores-')
      await writeText(repo, '.memory/foreman/.DS_Store', 'ds1')
      await writeText(repo, '.memory/foreman/drafts/.DS_Store', 'ds2')
      await writeText(repo, '.memory/foreman/drafts/d1/.DS_Store', 'ds3')
      await writeText(repo, '.memory/foreman/drafts/d1/state.json', '{"draft_id":"d1"}\n')
      await writeText(repo, '.memory/prompt/.DS_Store', 'ds4')
      await writeText(repo, '.memory/report/.DS_Store', 'ds5')
      await writeText(repo, '.memory/report/r1/manifest.json', '{"run_id":"r1"}\n')
      await writeText(repo, '.memory/ve/drafts/README.md', '# note\n')
      await mkdir(join(repo, '.memory/ve/drafts/d_empty'), { recursive: true })
      await mkdir(join(repo, '.memory/ve/runs/r_empty'), { recursive: true })

      // Dry-run also exercises unchanged pending state.json & manifest.json moves
      const dry = await migrateVeMemoryLayout(repo, { dryRun: true })
      expect(dry.ok).toBe(true)
      expect(dry.plannedOps.some(op => op.kind === 'rewrite_json')).toBe(false)

      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(true)
      expect(existsSync(join(repo, '.memory/foreman'))).toBe(false)
      expect(existsSync(join(repo, '.memory/prompt'))).toBe(false)
      expect(existsSync(join(repo, '.memory/report'))).toBe(false)
    }
    {
      const repo = await makeTempRepo('ve-edge-ve-ds-dir-')
      await mkdir(join(repo, '.memory/ve/.DS_Store'), { recursive: true })
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('Unsupported non-file .DS_Store'))).toBe(true)
    }

    // 4. Non-directory foreman/drafts, prompt, prompt/archive, report, plus symlinks in report & nested tree
    {
      const repo = await makeTempRepo('ve-edge-non-dirs-')
      await writeText(repo, '.memory/foreman/drafts', 'not-a-dir\n')
      await writeText(repo, '.memory/prompt', 'not-a-dir\n')
      await writeText(repo, '.memory/report', 'not-a-dir\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('.memory/foreman/drafts'))).toBe(true)
      expect(res.errors.some(e => e.includes('.memory/prompt'))).toBe(true)
      expect(res.errors.some(e => e.includes('.memory/report'))).toBe(true)
    }
    {
      const repo = await makeTempRepo('ve-edge-sub-non-dirs-')
      await writeText(repo, 'ext.txt', 'ext\n')
      await writeText(repo, '.memory/foreman/drafts/stray.txt', 'stray\n')
      await writeText(repo, '.memory/prompt/archive', 'not-a-dir\n')
      await mkdir(join(repo, '.memory/report/r1'), { recursive: true })
      await symlink(join(repo, 'ext.txt'), join(repo, '.memory/report/top-link'))
      await symlink(join(repo, 'ext.txt'), join(repo, '.memory/report/r1/nested-link'))
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('Unexpected non-directory entry under .memory/foreman/drafts/'))).toBe(true)
      expect(res.errors.some(e => e.includes('.memory/prompt/archive'))).toBe(true)
      expect(res.errors.some(e => e.includes('Symlink forbidden'))).toBe(true)
    }

    // 5. Non-file & non-object manifest.json and state.json, plus existing directory at file dst
    {
      const repo = await makeTempRepo('ve-edge-bad-json-')
      await mkdir(join(repo, '.memory/report/r_dir/manifest.json'), { recursive: true })
      await writeText(repo, '.memory/report/r_arr/manifest.json', '[]\n')
      await mkdir(join(repo, '.memory/foreman/drafts/d_dir/state.json'), { recursive: true })
      await writeText(repo, '.memory/foreman/drafts/d_arr/state.json', '[]\n')
      await writeText(repo, '.memory/prompt/conflict.md', '# conflict\n')
      await mkdir(join(repo, '.memory/ve/prompts/conflict.md'), { recursive: true })
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.errors.some(e => e.includes('Unsafe or non-file manifest'))).toBe(true)
      expect(res.errors.some(e => e.includes('Corrupted manifest JSON (not an object)'))).toBe(true)
      expect(res.errors.some(e => e.includes('Unsafe or non-file draft state'))).toBe(true)
      expect(res.errors.some(e => e.includes('Corrupted draft state JSON (not an object)'))).toBe(true)
      expect(res.errors.some(e => e.includes('Destination path type conflict (expected regular file)'))).toBe(true)
    }

    // 6. Unsafe .memory root directly passed to migrateVeMemoryLayout (regular file, symlink, and ENOTDIR parent)
    {
      const repoFile = await makeTempRepo('ve-edge-mem-file-')
      await writeFile(join(repoFile, '.memory'), 'not-a-dir\n', 'utf8')
      const resFile = await migrateVeMemoryLayout(repoFile)
      expect(resFile.ok).toBe(false)
      expect(resFile.changes).toBe(0)
      expect(resFile.errors).toEqual(['Unsafe or non-directory .memory root.'])

      const repoLink = await makeTempRepo('ve-edge-mem-link-')
      const extDir = await makeTempRepo('ve-edge-mem-ext-')
      await symlink(extDir, join(repoLink, '.memory'))
      const resLink = await migrateVeMemoryLayout(repoLink)
      expect(resLink.ok).toBe(false)
      expect(resLink.changes).toBe(0)
      expect(resLink.errors).toEqual(['Unsafe or non-directory .memory root.'])

      const parentDir = await makeTempRepo('ve-edge-root-file-')
      const fakeRepoFile = join(parentDir, 'not-a-dir')
      await writeFile(fakeRepoFile, 'file\n', 'utf8')
      const resEnotdir = await migrateVeMemoryLayout(fakeRepoFile)
      expect(resEnotdir.ok).toBe(false)
      expect(resEnotdir.changes).toBe(0)
      expect(resEnotdir.errors).toEqual(['Unsafe or non-directory .memory root.'])
    }
  })

  it('blocks intermediate symlink traversal into out-of-repo directories without leaking external JSON, lock, hash, or index errors', async () => {
    // 1. .memory/foreman symlink -> out-of-repo dir containing corrupted state.json and .draft.lock
    {
      const repo = await makeTempRepo('ve-symlink-foreman-repo-')
      const external = await makeTempRepo('ve-symlink-foreman-ext-')
      await writeText(external, 'drafts/d1/state.json', '{broken-external-json\n')
      await writeText(external, 'drafts/d1/.draft.lock', '9999\n')
      await mkdir(join(repo, '.memory'), { recursive: true })
      await symlink(external, join(repo, '.memory/foreman'))

      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors).toEqual(['Unsafe or non-directory path: .memory/foreman'])
      expect(existsSync(join(external, 'drafts/d1/state.json'))).toBe(true)
    }

    // 2. .memory/ve/prompts symlink -> out-of-repo dir containing conflicting p1.md
    {
      const repo = await makeTempRepo('ve-symlink-prompts-repo-')
      const external = await makeTempRepo('ve-symlink-prompts-ext-')
      await writeText(external, 'p1.md', '# external-secret-content\n')
      await mkdir(join(repo, '.memory/ve'), { recursive: true })
      await symlink(external, join(repo, '.memory/ve/prompts'))
      await writeText(repo, '.memory/prompt/p1.md', '# repo-prompt-content\n')

      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors).toEqual(['Unsafe or non-directory target ancestor: .memory/ve/prompts'])
      expect(existsSync(join(repo, '.memory/prompt/p1.md'))).toBe(true)
      expect(await readFile(join(external, 'p1.md'), 'utf8')).toBe('# external-secret-content\n')
    }

    // 3. .memory/ve/prompts/archive symlink -> out-of-repo dir containing conflicting archive file
    {
      const repo = await makeTempRepo('ve-symlink-prompts-archive-repo-')
      const external = await makeTempRepo('ve-symlink-prompts-archive-ext-')
      await writeText(external, 'a1.md', '# external-archive\n')
      await mkdir(join(repo, '.memory/ve/prompts'), { recursive: true })
      await symlink(external, join(repo, '.memory/ve/prompts/archive'))
      await writeText(repo, '.memory/prompt/archive/a1.md', '# repo-archive\n')

      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('.memory/ve/prompts/archive'))).toBe(true)
      expect(res.errors.some(e => e.includes('Content hash conflict'))).toBe(false)
      expect(existsSync(join(repo, '.memory/prompt/archive/a1.md'))).toBe(true)
    }

    // 4. .memory/ve symlink -> out-of-repo dir containing runs/INDEX.md, corrupted manifest/state, and lock files
    {
      const repo = await makeTempRepo('ve-symlink-ve-root-repo-')
      const external = await makeTempRepo('ve-symlink-ve-root-ext-')
      await mkdir(join(external, 'runs/INDEX.md'), { recursive: true })
      await writeText(external, 'runs/r1/manifest.json', '{broken-external-manifest\n')
      await writeText(external, 'drafts/d1/state.json', '{broken-external-state\n')
      await writeText(external, 'lessons/.ve-queue.lock', '9999\n')
      await mkdir(join(repo, '.memory'), { recursive: true })
      await symlink(external, join(repo, '.memory/ve'))
      await writeText(repo, '.memory/report/INDEX.md', '- 2026-12-31_0742_run_a\n')
      await writeText(repo, '.memory/prompt/p1.md', '# repo-prompt\n')

      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors).toEqual(['Unsafe or non-directory .memory/ve root.'])
      expect(existsSync(join(repo, '.memory/report/INDEX.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/p1.md'))).toBe(true)
    }

    // 5. .memory/ve/drafts symlink -> out-of-repo dir containing lock & corrupted state.json; plus target lessons lock file
    {
      const repo = await makeTempRepo('ve-symlink-drafts-repo-')
      const external = await makeTempRepo('ve-symlink-drafts-ext-')
      await writeText(external, 'd1/.draft.lock', '9999\n')
      await writeText(external, 'd1/state.json', '{broken-external-draft\n')
      await mkdir(join(repo, '.memory/ve'), { recursive: true })
      await symlink(external, join(repo, '.memory/ve/drafts'))
      await writeText(repo, '.memory/ve/lessons/.ve-queue.lock', '9999\n')

      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors).toEqual([
        'Unsafe or non-directory target ancestor: .memory/ve/drafts',
        'Active VE lock file detected (.memory/ve/lessons/.ve-queue.lock); stop active VE operations before migrating.',
      ])
    }
  })
})
