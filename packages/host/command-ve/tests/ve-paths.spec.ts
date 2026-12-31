import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateVeMemoryLayout } from '../../../../scripts/migrate-ve-memory-layout.ts'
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

  it('fails closed in Phase 1 with zero writes on active manifest, active lock, symlink, hash conflict, or unknown legacy entry', async () => {
    // Active manifest
    {
      const repo = await makeTempRepo('ve-migrate-active-')
      await writeText(repo, '.memory/DEGRADED_REVIEW/2026-12-31_0001_active/manifest.json', '{"lifecycle_state":"active"}\n')
      await writeText(repo, '.memory/prompt/a.md', '# a\n')
      const res = await migrateVeMemoryLayout(repo)
      expect(res.ok).toBe(false)
      expect(res.changes).toBe(0)
      expect(res.errors.some(e => e.includes('Active VE run manifest'))).toBe(true)
      expect(existsSync(join(repo, '.memory/prompt/a.md'))).toBe(true)
      expect(existsSync(join(repo, '.memory/ve/prompts/a.md'))).toBe(false)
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
  })
})
