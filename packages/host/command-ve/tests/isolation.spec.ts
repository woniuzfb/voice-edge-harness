import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getVeStatus, reviewProposals } from '../src/broker.ts'
import { createDraft, freezeDraft } from '../src/drafts.ts'
import { sha256Hex } from '../src/path-safety.ts'

const LESSONS_HASH = sha256Hex('isolation-effective-lessons')
const TEMPLATE_HASH = sha256Hex('isolation-template-content')

const CLEAN_PROMPT = [
  '# Task Prompt: Isolation Sentinel Check',
  '',
  '## 目标',
  '- Verify strict read/write isolation from host VEH_HOME.',
  '',
  '## 非目标',
  '- Do not touch host global VE directory.',
  '',
  '## 写入白名单',
  '- packages/host/command-ve/tests/**',
  '',
  '## Oracle',
  '- Sentinel directory remains byte-for-byte untouched.',
  '',
  '## DoD',
  '- Zero reads and zero writes against sentinel VEH_HOME.',
  '',
].join('\n')

const SENTINEL_SPEC_CONTENT = '# Sentinel Spec Canary (must remain unreadable)\n'
const SENTINEL_WORKSPACES_CONTENT = `${JSON.stringify({
  schema_version: 1,
  workspaces: [
    {
      repo_root: '/sentinel/repo',
      last_seen_at: '2026-11-29T00:00:00.000Z',
    },
  ],
}, null, 2)}\n`
const SENTINEL_STATS_CONTENT = `${JSON.stringify({
  schema_version: 1,
  aggregated_run_ids: [],
  lessons: {},
}, null, 2)}\n`

interface SentinelFixture {
  readonly veDir: string
  readonly specPath: string
  readonly workspacesPath: string
  readonly statsPath: string
  readonly specSha256: string
  readonly workspacesSha256: string
  readonly statsSha256: string
  readonly expectedEntries: readonly string[]
}

async function setupSentinelVeDir(vehHomeDir: string): Promise<SentinelFixture> {
  const veDir = join(vehHomeDir, 've')
  await mkdir(veDir, { recursive: true })

  const specPath = join(veDir, '01-prompt-spec.md')
  const workspacesPath = join(veDir, 'workspaces.json')
  const statsPath = join(veDir, '03-lessons.stats.json')

  await writeFile(specPath, SENTINEL_SPEC_CONTENT, 'utf8')
  await writeFile(workspacesPath, SENTINEL_WORKSPACES_CONTENT, 'utf8')
  await writeFile(statsPath, SENTINEL_STATS_CONTENT, 'utf8')

  await chmod(specPath, 0o000)
  await chmod(workspacesPath, 0o444)
  await chmod(statsPath, 0o444)

  return {
    veDir,
    specPath,
    workspacesPath,
    statsPath,
    specSha256: sha256Hex(SENTINEL_SPEC_CONTENT),
    workspacesSha256: sha256Hex(SENTINEL_WORKSPACES_CONTENT),
    statsSha256: sha256Hex(SENTINEL_STATS_CONTENT),
    expectedEntries: ['01-prompt-spec.md', '03-lessons.stats.json', 'workspaces.json'],
  }
}

async function assertSentinelUntouchedAndRestore(sentinel: SentinelFixture): Promise<void> {
  const entries = (await readdir(sentinel.veDir)).sort()
  expect(entries).toEqual(sentinel.expectedEntries)

  const workspacesAfter = await readFile(sentinel.workspacesPath, 'utf8')
  const statsAfter = await readFile(sentinel.statsPath, 'utf8')
  expect(sha256Hex(workspacesAfter)).toBe(sentinel.workspacesSha256)
  expect(sha256Hex(statsAfter)).toBe(sentinel.statsSha256)

  await chmod(sentinel.specPath, 0o600)
  await chmod(sentinel.workspacesPath, 0o600)
  await chmod(sentinel.statsPath, 0o600)

  const specAfter = await readFile(sentinel.specPath, 'utf8')
  expect(sha256Hex(specAfter)).toBe(sentinel.specSha256)
}

async function restoreSentinelPermissions(sentinel: SentinelFixture): Promise<void> {
  await chmod(sentinel.specPath, 0o600).catch(() => {})
  await chmod(sentinel.workspacesPath, 0o600).catch(() => {})
  await chmod(sentinel.statsPath, 0o600).catch(() => {})
}

describe('BUG_REPRO & ISOLATION_SENTINEL: strict VEH_HOME read/write isolation', () => {
  it('reproduces EACCES on unisolated sentinel VEH_HOME and verifies isolated env never reads or writes sentinel files', async () => {
    const sentinelVehHome = await mkdtemp(join(tmpdir(), 've-iso-sentinel-'))
    const isolatedVehHome = await mkdtemp(join(tmpdir(), 've-iso-isolated-'))
    const repo = await mkdtemp(join(tmpdir(), 've-iso-repo-'))
    const sentinel = await setupSentinelVeDir(sentinelVehHome)

    try {
      const ceiling = dirname(repo)
      const unisolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        VEH_HOME: sentinelVehHome,
        GIT_CEILING_DIRECTORIES: ceiling,
      }
      const isolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        VEH_HOME: isolatedVehHome,
        GIT_CEILING_DIRECTORIES: ceiling,
      }

      // BUG_REPRO: unisolated call pointing at sentinel VEH_HOME attempts to read chmod-000 01-prompt-spec.md
      await expect(
        createDraft(repo, 'unisolated repro', {
          initialContent: CLEAN_PROMPT,
          effectiveLessonsSha256: LESSONS_HASH,
          templateSha256: TEMPLATE_HASH,
          env: unisolatedEnv,
        }),
      ).rejects.toThrow(/EACCES|permission denied/iu)

      // ISOLATION_SENTINEL: isolated env passes createDraft, freezeDraft, reviewProposals, and getVeStatus
      const draft = await createDraft(repo, 'isolated sentinel check', {
        initialContent: CLEAN_PROMPT,
        effectiveLessonsSha256: LESSONS_HASH,
        templateSha256: TEMPLATE_HASH,
        env: isolatedEnv,
      })
      expect(draft.status).toBe('DRAFTING')

      const frozen = await freezeDraft(repo, draft.draft_id, { env: isolatedEnv })
      expect(frozen.ok).toBe(true)

      const review = await reviewProposals(repo, { env: isolatedEnv })
      expect(review.proposals).toEqual([])
      expect(review.warnings).toBeUndefined()

      const status = await getVeStatus(repo, isolatedEnv)
      expect(status.vehHome).toBe(isolatedVehHome)
      expect(status.repoRoot).toBe(repo)

      // Verify isolated VEH_HOME received workspace registration while sentinel stayed untouched
      const isolatedWorkspaces = JSON.parse(
        await readFile(join(isolatedVehHome, 've', 'workspaces.json'), 'utf8'),
      ) as { workspaces: { repo_root: string }[] }
      expect(isolatedWorkspaces.workspaces.some(w => w.repo_root === repo)).toBe(true)

      await assertSentinelUntouchedAndRestore(sentinel)
    } finally {
      await restoreSentinelPermissions(sentinel)
      await rm(sentinelVehHome, { recursive: true, force: true })
      await rm(isolatedVehHome, { recursive: true, force: true })
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('prevents fallback reads or writes to ambient process.env.VEH_HOME when isolated env is explicitly supplied', async () => {
    const sentinelVehHome = await mkdtemp(join(tmpdir(), 've-iso-ambient-sentinel-'))
    const isolatedVehHome = await mkdtemp(join(tmpdir(), 've-iso-ambient-isolated-'))
    const repo = await mkdtemp(join(tmpdir(), 've-iso-ambient-repo-'))
    const sentinel = await setupSentinelVeDir(sentinelVehHome)
    const prevVehHome = process.env.VEH_HOME

    try {
      process.env.VEH_HOME = sentinelVehHome
      const ceiling = dirname(repo)
      const isolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        VEH_HOME: isolatedVehHome,
        GIT_CEILING_DIRECTORIES: ceiling,
      }

      // BUG_REPRO: omitting env falls back to ambient process.env.VEH_HOME and hits EACCES
      await expect(
        createDraft(repo, 'ambient leak repro', {
          initialContent: CLEAN_PROMPT,
          effectiveLessonsSha256: LESSONS_HASH,
          templateSha256: TEMPLATE_HASH,
        }),
      ).rejects.toThrow(/EACCES|permission denied/iu)

      // ISOLATION_SENTINEL: explicit isolated env completely bypasses ambient sentinel VEH_HOME
      const draft = await createDraft(repo, 'ambient isolated check', {
        initialContent: CLEAN_PROMPT,
        effectiveLessonsSha256: LESSONS_HASH,
        templateSha256: TEMPLATE_HASH,
        env: isolatedEnv,
      })
      const frozen = await freezeDraft(repo, draft.draft_id, { env: isolatedEnv })
      expect(frozen.ok).toBe(true)

      const review = await reviewProposals(repo, { env: isolatedEnv })
      expect(review.proposals).toEqual([])

      const status = await getVeStatus(repo, isolatedEnv)
      expect(status.vehHome).toBe(isolatedVehHome)
      expect(status.repoRoot).toBe(repo)

      await assertSentinelUntouchedAndRestore(sentinel)
    } finally {
      if (prevVehHome === undefined) {
        delete process.env.VEH_HOME
      } else {
        process.env.VEH_HOME = prevVehHome
      }
      await restoreSentinelPermissions(sentinel)
      await rm(sentinelVehHome, { recursive: true, force: true })
      await rm(isolatedVehHome, { recursive: true, force: true })
      await rm(repo, { recursive: true, force: true })
    }
  })
})
