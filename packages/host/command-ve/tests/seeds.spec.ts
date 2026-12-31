import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { findUnresolvedPlaceholders } from '../src/drafts.ts'
import { sha256Hex } from '../src/path-safety.ts'
import { validateExternalReviewRecord } from '../src/schemas.ts'
import {
  CONSTITUTION_FILE,
  ensureRepoRoleLessons,
  ensureSeeds,
  formatRoleLessonsSection,
  inspectRepoLessonsHealth,
  MAX_LESSONS_HEALTH_READ_BYTES,
  MAX_ROLE_LESSONS_INJECT_BYTES,
  promoteAgreedRoleLessons,
  readRoleLessons,
  readSeedMeta,
  ROLE_LESSON_ROLES,
  ROLE_LESSON_SEED_FILES,
  ROLE_LESSONS_PEER_REVIEW_HEADER,
  ROLE_LESSONS_WARN_BYTES,
  scanRoleLessonsMarkdown,
  SEED_FILES,
  SEED_VERSION,
  sidecarFilename,
} from '../src/seeds.ts'
import { buildForemanFollowupPrompt } from '../src/handler.ts'
import { VE_IMPL_REWORK_REMINDER_TEXT } from '../src/impl-rework-reminder.ts'
import {
  buildImplReworkReminderSummary,
  buildImplReworkReminderText,
  buildImplStartupConvergenceRedline,
  buildLegacyForbiddenTermsRegex,
  buildMisleadingReviewScoreRegex,
  REVIEW_PROTOCOL_DOC_CHECKS,
  REVIEW_PROTOCOL_INVARIANTS,
} from '../src/review-protocol-ssot.ts'
import { buildVeRoleSystemPromptSection } from '../src/session-role.ts'
import type { VeDecisionKind } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Lossless seed initialization & CONSTITUTION auto-upgrade (Oracle 2)', () => {
  it('initializes all seeds, tracks CONSTITUTION.md in meta.json, and handles idempotent reruns', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-init-'))
    tempDirs.push(targetDir)

    const first = await ensureSeeds(targetDir, { seedVersion: '2.0.0' })
    expect(first.seedVersion).toBe('2.0.0')
    expect(first.sidecars).toEqual([])
    for (const rel of SEED_FILES) {
      expect(first.actions[rel]).toBe('created')
      expect(existsSync(join(targetDir, rel))).toBe(true)
    }

    const meta = await readSeedMeta(targetDir)
    expect(meta).not.toBeNull()
    expect(meta!.seed_version).toBe('2.0.0')
    expect(meta!.files[CONSTITUTION_FILE]).toBe(sha256Hex(await readFile(join(targetDir, CONSTITUTION_FILE), 'utf8')))
    expect(meta!.files['00-kickoff.md']).toBeDefined()

    // Second run with same version leaves every file unchanged
    const second = await ensureSeeds(targetDir, { seedVersion: '2.0.0' })
    for (const rel of SEED_FILES) {
      expect(second.actions[rel]).toBe('unchanged')
    }
    expect(second.sidecars).toEqual([])
  })

  it('auto-upgrades unmodified seeds (including CONSTITUTION.md via meta.json or legacy official hash) and sidecars user edits', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-upgrade-'))
    tempDirs.push(targetDir)

    await ensureSeeds(targetDir, { seedVersion: '2.0.0' })
    const customSpec = '# Custom User Prompt Spec\n'
    await writeFile(join(targetDir, '01-prompt-spec.md'), customSpec, 'utf8')

    const upgraded = await ensureSeeds(targetDir, {
      seedVersion: '2.1.0',
      seedOverrides: {
        [CONSTITUTION_FILE]: '# New Official Constitution v2.1.0\n',
        '00-kickoff.md': '# Upgraded Kickoff v2.1.0\n',
        '01-prompt-spec.md': '# Upgraded Prompt Spec v2.1.0\n',
      },
    })

    // Unmodified 00-kickoff.md & unmodified CONSTITUTION.md both auto-upgrade in place
    expect(upgraded.actions['00-kickoff.md']).toBe('upgraded')
    expect(await readFile(join(targetDir, '00-kickoff.md'), 'utf8')).toBe('# Upgraded Kickoff v2.1.0\n')
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('upgraded')
    expect(await readFile(join(targetDir, CONSTITUTION_FILE), 'utf8')).toBe('# New Official Constitution v2.1.0\n')
    const upgradedMeta = await readSeedMeta(targetDir)
    expect(upgradedMeta?.files[CONSTITUTION_FILE]).toBe(sha256Hex('# New Official Constitution v2.1.0\n'))

    // User-modified 01-prompt-spec.md preserved + sidecar written
    expect(upgraded.actions['01-prompt-spec.md']).toBe('sidecar')
    expect(await readFile(join(targetDir, '01-prompt-spec.md'), 'utf8')).toBe(customSpec)
    expect(await readFile(join(targetDir, '01-prompt-spec.seed-v2.1.0.md'), 'utf8')).toBe('# Upgraded Prompt Spec v2.1.0\n')
    expect(upgraded.sidecars).toEqual(['01-prompt-spec.seed-v2.1.0.md'])

    // User-modified CONSTITUTION.md is preserved untouched and receives a sidecar
    const customConstitution = '# Custom User Constitution\n'
    await writeFile(join(targetDir, CONSTITUTION_FILE), customConstitution, 'utf8')
    const sidecarRun = await ensureSeeds(targetDir, {
      seedVersion: '2.2.0',
      seedOverrides: {
        [CONSTITUTION_FILE]: '# New Official Constitution v2.2.0\n',
      },
    })
    expect(sidecarRun.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(targetDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
    expect(await readFile(join(targetDir, 'CONSTITUTION.seed-v2.2.0.md'), 'utf8')).toBe('# New Official Constitution v2.2.0\n')
    expect(sidecarRun.sidecars).toContain('CONSTITUTION.seed-v2.2.0.md')

    // Legacy install without CONSTITUTION.md key in meta.json: untouched legacy official hash auto-upgrades in place
    const legacyDir = await mkdtemp(join(tmpdir(), 've-seeds-legacy-const-'))
    tempDirs.push(legacyDir)
    await ensureSeeds(legacyDir, { seedVersion: '2.37.0' })
    const legacyOfficialConstitution = [
      '# VE 安全宪法（CONSTITUTION.md — 人类独占、永不自动升级）',
      '',
      '> 本文件由人类用户独占维护，永久排除在 `meta.json` 自动升级之外。任何 Agent、包工头或 Team Lead 严禁自动修改或覆盖本文件。',
      '',
      '## 8 条不可削弱底线',
      '',
      '1. **包工头严禁调用或启动 Team Lead**：包工头仅负责持久草稿多轮定稿、外部审查 Prompt 生成与跨仓提案审理。',
      '2. **Team Lead 严禁写入 `~/.veh/ve/`**：全局规则与统计仅由 Host Broker 在用户显式触发 `/ve review` 或 `/ve decide` 时更新。',
      '3. **`.memory/prompt/` 仅存冻结交付物**：仅经 `/ve freeze` 7 项门禁放行的最终任务 Prompt 及其 `archive/` 归档可进入 `.memory/prompt/`。',
      '4. **Git 零污染与 `.memory/` 禁暂存/提交**：未经明确授权严禁执行 `git add/stage/reset/restore/commit/push/checkout/clean/stash/worktree`。',
      '5. **Lead 对源码/测试永久只读 + 阶段 3 全量白名单 Diff 终审**：所有源码/测试改动均由受限 Worker 完成并经白名单 Diff 核验。',
      '6. **阶段 0.0 Team mode Preflight 不可跳过**：未开启 Agent Teams 时立即报 `TEAM_MODE_REQUIRED` 早期停机，严禁隐式降级。',
      '7. **`degraded-solo` 严格 `/tmp` 沙箱隔离且禁用全部派生代理与 Team 工具**：仅读写沙箱内目录与只读冻结证据，严禁接触真实仓库。',
      '8. **融合产物 C 零继承**：任何融合产物必须登记独立 `attempt_id` 并重跑全量本地门禁、双审与授权终验。',
      '',
    ].join('\n')
    expect(sha256Hex(legacyOfficialConstitution)).toBe('e7dfb632a9f16a53e5660e9945b94477bd4886e3736271a6cbb8731d49aecd97')
    await writeFile(join(legacyDir, CONSTITUTION_FILE), legacyOfficialConstitution, 'utf8')
    const legacyMeta = (await readSeedMeta(legacyDir))!
    const filesWithoutConstitution = Object.fromEntries(
      Object.entries(legacyMeta.files).filter(([key]) => key !== CONSTITUTION_FILE),
    )
    await writeFile(
      join(legacyDir, 'meta.json'),
      `${JSON.stringify({ schema_version: 2, seed_version: '2.37.0', files: filesWithoutConstitution }, null, 2)}\n`,
      'utf8',
    )
    const legacyUpgraded = await ensureSeeds(legacyDir)
    expect(legacyUpgraded.actions[CONSTITUTION_FILE]).toBe('upgraded')
    expect(legacyUpgraded.sidecars).toEqual([])
    expect(await readFile(join(legacyDir, CONSTITUTION_FILE), 'utf8')).toContain('.memory/ve/prompts/')
    const legacyAfterMeta = await readSeedMeta(legacyDir)
    expect(legacyAfterMeta?.files[CONSTITUTION_FILE]).toBe(
      sha256Hex(await readFile(join(legacyDir, CONSTITUTION_FILE), 'utf8')),
    )

    // Legacy pre-tracking official CONSTITUTION.md (.memory/ve layout) without meta key auto-upgrades in place
    const legacyV2Dir = await mkdtemp(join(tmpdir(), 've-seeds-legacy-v2-const-'))
    tempDirs.push(legacyV2Dir)
    await ensureSeeds(legacyV2Dir, { seedVersion: '2.38.0' })
    const legacyV2Constitution = legacyOfficialConstitution.replaceAll('.memory/prompt/', '.memory/ve/prompts/')
    expect(sha256Hex(legacyV2Constitution)).toBe('c4baa4ede82249a4bce0c0dda0168008ced57ef9161d74ad5389b70b8713c428')
    await writeFile(join(legacyV2Dir, CONSTITUTION_FILE), legacyV2Constitution, 'utf8')
    const legacyV2Meta = (await readSeedMeta(legacyV2Dir))!
    const filesV2WithoutConst = Object.fromEntries(
      Object.entries(legacyV2Meta.files).filter(([key]) => key !== CONSTITUTION_FILE),
    )
    await writeFile(
      join(legacyV2Dir, 'meta.json'),
      `${JSON.stringify({ schema_version: 2, seed_version: '2.38.0', files: filesV2WithoutConst }, null, 2)}\n`,
      'utf8',
    )
    const legacyV2Upgraded = await ensureSeeds(legacyV2Dir)
    expect(legacyV2Upgraded.actions[CONSTITUTION_FILE]).toBe('upgraded')
    expect(legacyV2Upgraded.sidecars).toEqual([])
    expect(await readFile(join(legacyV2Dir, CONSTITUTION_FILE), 'utf8')).toContain('人类独占维护')
    const legacyV2AfterMeta = await readSeedMeta(legacyV2Dir)
    expect(legacyV2AfterMeta?.files[CONSTITUTION_FILE]).toBe(
      sha256Hex(await readFile(join(legacyV2Dir, CONSTITUTION_FILE), 'utf8')),
    )

    // P0 regression: legacy meta.json missing CONSTITUTION.md key + user-customized CONSTITUTION.md
    // must remain sidecar & unoverwritten across TWO consecutive ensureSeeds runs, keeping meta key undefined
    const customLegacyDir = await mkdtemp(join(tmpdir(), 've-seeds-legacy-custom-const-'))
    tempDirs.push(customLegacyDir)
    await ensureSeeds(customLegacyDir, { seedVersion: '2.37.0' })
    const customLegacyConstitution = '# User-customized legacy CONSTITUTION.md (must NEVER be promoted to originHash)\n'
    await writeFile(join(customLegacyDir, CONSTITUTION_FILE), customLegacyConstitution, 'utf8')
    const customLegacyMeta = (await readSeedMeta(customLegacyDir))!
    const customLegacyFiles = Object.fromEntries(
      Object.entries(customLegacyMeta.files).filter(([key]) => key !== CONSTITUTION_FILE),
    )
    await writeFile(
      join(customLegacyDir, 'meta.json'),
      `${JSON.stringify({ schema_version: 2, seed_version: '2.37.0', files: customLegacyFiles }, null, 2)}\n`,
      'utf8',
    )
    const customRun1 = await ensureSeeds(customLegacyDir)
    expect(customRun1.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(customLegacyDir, CONSTITUTION_FILE), 'utf8')).toBe(customLegacyConstitution)
    expect((await readSeedMeta(customLegacyDir))?.files[CONSTITUTION_FILE]).toBeUndefined()
    const customRun2 = await ensureSeeds(customLegacyDir, {
      seedVersion: '2.39.0',
      seedOverrides: { [CONSTITUTION_FILE]: '# Official v2.39.0 Constitution\n' },
    })
    expect(customRun2.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(customLegacyDir, CONSTITUTION_FILE), 'utf8')).toBe(customLegacyConstitution)
    expect((await readSeedMeta(customLegacyDir))?.files[CONSTITUTION_FILE]).toBeUndefined()

    // P0 regression: corrupted/missing meta.json + user-edited regular seed must stay sidecar across TWO runs
    const corruptMetaDir = await mkdtemp(join(tmpdir(), 've-seeds-corrupt-meta-2runs-'))
    tempDirs.push(corruptMetaDir)
    await ensureSeeds(corruptMetaDir, { seedVersion: '2.37.0' })
    const userEditedKickoff = '# User custom kickoff under corrupted meta.json\n'
    await writeFile(join(corruptMetaDir, '00-kickoff.md'), userEditedKickoff, 'utf8')
    await writeFile(join(corruptMetaDir, 'meta.json'), '{corrupted-json', 'utf8')
    const corruptRun1 = await ensureSeeds(corruptMetaDir, {
      seedVersion: '2.38.0',
      seedOverrides: { '00-kickoff.md': '# Official v2.38.0 Kickoff\n' },
    })
    expect(corruptRun1.actions['00-kickoff.md']).toBe('sidecar')
    expect(await readFile(join(corruptMetaDir, '00-kickoff.md'), 'utf8')).toBe(userEditedKickoff)
    expect((await readSeedMeta(corruptMetaDir))?.files['00-kickoff.md']).toBeUndefined()
    const corruptRun2 = await ensureSeeds(corruptMetaDir, {
      seedVersion: '2.39.0',
      seedOverrides: { '00-kickoff.md': '# Official v2.39.0 Kickoff\n' },
    })
    expect(corruptRun2.actions['00-kickoff.md']).toBe('sidecar')
    expect(await readFile(join(corruptMetaDir, '00-kickoff.md'), 'utf8')).toBe(userEditedKickoff)
    expect((await readSeedMeta(corruptMetaDir))?.files['00-kickoff.md']).toBeUndefined()
  })

  it('handles non-.md sidecar names and malformed meta.json gracefully', async () => {
    expect(sidecarFilename('notes.txt', '3.0.0')).toBe('notes.txt.seed-v3.0.0.md')
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-corrupt-'))
    tempDirs.push(targetDir)
    await writeFile(join(targetDir, 'meta.json'), '{corrupt')
    expect(await readSeedMeta(targetDir)).toBeNull()
    await writeFile(join(targetDir, 'meta.json'), JSON.stringify({ seed_version: 123, files: null }))
    expect(await readSeedMeta(targetDir)).toBeNull()

    // Existing file without valid meta.json leaves meta key undefined and sidecars on mismatch
    await writeFile(join(targetDir, '00-kickoff.md'), '# Pre-existing custom kickoff\n', 'utf8')
    const report = await ensureSeeds(targetDir, { seedVersion: '2.2.0' })
    expect(report.actions['00-kickoff.md']).toBe('sidecar')
  })

  it('defaults to SEED_VERSION 2.17.0 with bundled Oracle-1/3/4/5/6/7 seed contracts and upgrades 2.0.0 baselines without seedOverrides', async () => {
    expect(SEED_VERSION).toBe('2.38.0')

    const assertBundledKickoffRedlines = (content: string): void => {
      expect(content).toContain('versions/vNNN.md')
      expect(content).toContain('versions/v(NNN+1).md')
      expect(content).toContain('严禁原地覆写')
      expect(content).toContain('`check`')
      expect(content).toContain('/ve check <draft_id>')
      expect(content).toContain('仅 `task`、`resume` 允许携带附件')
      expect(content).toContain('任意有效 `/ve` 命令入口先同步全局 `$VEH_HOME/ve` 未改 seeds')
      expect(content).toContain('严禁越权代替 Team Lead 自查根因或将自己的方案写进草稿')
      expect(content).toContain('包工头（Foreman）与 Team Lead 职责边界（允许只读查码 + 7 条硬红线）')
      expect(content).toContain('只读查看仓库相关代码')
      expect(content).toContain('100% 完整传递交由下游 Team Lead 独立溯源')
      expect(content).toContain('严禁修改生产源码或测试代码')
      expect(content).toContain('严禁运行测试或复现命令')
      expect(content).toContain('严禁提前预设具体代码实现或修复方案')
      expect(content).toContain('严禁派生或启动 Team Lead')
      expect(content).toContain('严禁直接写入 `.memory/ve/prompts/`')
      expect(content).toContain('严禁修改全局 `~/.veh/ve/`')
      expect(content).toContain('严禁修改 `CONSTITUTION.md`')
      expect(content).toContain('ve_check_draft')
      expect(content).toContain('不违反**硬红线 ②')
      expect(content).toContain('长 `/ve task` 命令同步落盘')
      expect(content).toContain('/tmp/')
      expect(content).toContain('Markdown 代码块围栏')
      expect(content).toContain('可点击文件路径链接')
      expect(content).not.toContain('严禁自行找 bug、深读业务实现源码')
      expect(content).not.toContain('唯一允许的轻读取范围')
      expect(content).not.toContain('/ve revise')
    }

    // 1. Default zero-option ensureSeeds(targetDir) uses SEED_VERSION 2.17.0 and real bundled seeds
    const freshDir = await mkdtemp(join(tmpdir(), 've-seeds-default-'))
    tempDirs.push(freshDir)
    const freshReport = await ensureSeeds(freshDir)
    expect(freshReport.seedVersion).toBe('2.38.0')
    expect(freshReport.sidecars).toEqual([])
    const freshMeta = await readSeedMeta(freshDir)
    expect(freshMeta?.seed_version).toBe('2.38.0')
    expect(freshMeta?.files[CONSTITUTION_FILE]).toBeDefined()

    const freshKickoff = await readFile(join(freshDir, '00-kickoff.md'), 'utf8')
    assertBundledKickoffRedlines(freshKickoff)

    // Oracle-1/3/4/5/6/7: 01-prompt-spec.md, 02-team-workflow.md, 04-compare-backprop.md, templates/*
    const freshSpec = await readFile(join(freshDir, '01-prompt-spec.md'), 'utf8')
    expect(freshSpec).toContain('包工头与用户均严禁原地覆写')
    expect(freshSpec).toContain('/ve audit')
    expect(freshSpec).toContain('终态草稿严禁改写版本文件或静默沿用漂移哈希')
    expect(freshSpec).toContain('.memory/ve/prompts/{draft_id}.md')
    expect(freshSpec).not.toContain('_team_fix.md')
    expect(freshSpec).toContain('`task_slug`')
    expect(freshSpec).toContain('无自引用')
    expect(freshSpec).toContain('frozen_export_sha256')
    expect(freshSpec).toContain('run_id = YYYY-MM-DD_HHMM_{task_slug}')
    expect(freshSpec).toContain('> 可直接复制使用的 Prompt')
    expect(freshSpec).toContain('## 可直接复制使用的 Prompt')
    expect(freshSpec).toContain('## 一、Team Lead 执行任务契约')
    expect(freshSpec).toContain('不再嵌套冗余')
    expect(freshSpec).toContain('顶层单层动态反引号 `markdown` 代码块围栏')
    expect(freshSpec).toContain('兼容解包')
    expect(freshSpec).toContain('## 二、本版 Prompt 设计要点摘要')
    expect(freshSpec).toContain('> 本版 Prompt 设计要点摘要')
    expect(freshSpec).toContain('1-based 行号')
    expect(freshSpec).toContain('ve_check_draft')
    expect(freshSpec).toContain('/ve check <draft_id>')
    expect(freshSpec).toContain('Audit Team Lead')
    expect(freshSpec).toContain('中间轮次')
    expect(freshSpec).not.toContain('historical blocking P0/P1 ... is OPEN')
    expect(freshSpec).toContain('旧版本历史 `OPEN` / `NEEDS_RECONFIRM` 绝不阻断新草稿推进或 `/ve freeze`')
    expect(freshSpec).toContain('最终收口')
    expect(freshSpec).toContain('verdict: "READY"')
    expect(freshSpec).toContain('ok: true')
    expect(freshSpec).toContain('严禁覆写任何历史已完成轮次的 `reviews/*.json`')
    expect(freshSpec).toContain('严禁伪造 `basis_override_ack`')
    expect(freshSpec).toContain('Gate 7 (BASIS_STALE)')
    expect(freshSpec).toContain('open_blockers')
    expect(freshSpec).toContain('严禁越权代替 Team Lead 找根因或预设修复方案')
    expect(freshSpec).toContain('100% 完整写入草稿并传递交由下游 Team Lead 独立溯源')
    expect(freshSpec).toContain('长 `/ve task` 命令同步落盘')
    expect(freshSpec).toContain('/tmp/')
    expect(freshSpec).toContain('Markdown 代码块围栏')

    const freshWorkflow = await readFile(join(freshDir, '02-team-workflow.md'), 'utf8')
    expect(freshWorkflow).toContain('交叉互换 Focus 再盲审一遍')
    expect(freshWorkflow).toContain('初审（Initial Review）')
    expect(freshWorkflow).not.toMatch(buildMisleadingReviewScoreRegex())

    const freshBackprop = await readFile(join(freshDir, '04-compare-backprop.md'), 'utf8')
    expect(freshBackprop).toContain('"applied_lessons": []')
    expect(freshBackprop).toContain('严禁使用 `source_run_id`')
    expect(freshBackprop).toContain('严禁省略 `summary`')

    const freshTaskTemplate = await readFile(join(freshDir, 'templates/team-task-prompt.template.md'), 'utf8')
    expect(freshTaskTemplate).toContain('## 一、Team Lead 执行任务契约')
    expect(freshTaskTemplate).not.toMatch(/##[ \t]+一、Team Lead 执行任务契约[ \t]*\r?\n(?:[ \t]*\r?\n)*`{3,}[ \t]*(?:markdown|md)\b/i)
    expect(freshTaskTemplate).toMatch(/## 一、Team Lead 执行任务契约\r?\n\r?\n你现在担任本次/)
    expect(freshTaskTemplate).not.toMatch(/\r?\n`{3,}[ \t]*\r?\n\r?\n---\r?\n\r?\n## 二、本版 Prompt 设计要点摘要/)
    expect(freshTaskTemplate).not.toContain('可直接复制使用')
    expect(freshTaskTemplate).toContain('- **非目标**：<待确认非目标>')
    expect(freshTaskTemplate).toContain('.memory/ve/prompts/{draft_id}.md')
    expect(freshTaskTemplate).not.toContain('_team_fix.md')
    expect(freshTaskTemplate).toContain('FROZEN_PROOF.task_slug')
    expect(freshTaskTemplate).toContain('剥离外层定稿代码块围栏（如有）与 `FROZEN_PROOF` 块后的无自引用规范正文 SHA-256')
    expect(freshTaskTemplate).toContain('> 本版 Prompt 设计要点摘要')
    expect(freshTaskTemplate).toContain('run_id = YYYY-MM-DD_HHMM_{task_slug}')
    expect(freshTaskTemplate).toContain('drafts/{draft_id}/')
    expect(freshTaskTemplate).toContain('prompts/{draft_id}.md')
    expect(freshTaskTemplate).toContain('runs/{run_ts}_{task_slug}/')
    expect(freshTaskTemplate).toContain('严禁使用 `source_run_id` 替代 `run_id` 或省略 `summary`')
    expect(freshTaskTemplate).toContain('"applied_lessons": []')

    const freshAuditTemplate = await readFile(join(freshDir, 'templates/prompt-audit-team.template.md'), 'utf8')
    expect(freshAuditTemplate).toContain('## 一、Prompt 独立审查指令')
    expect(freshAuditTemplate).not.toContain('可直接复制使用')
    expect(freshAuditTemplate).toContain('`target_state`：`DRAFT`')
    expect(freshAuditTemplate).toContain('versions/vNNN.md')
    expect(freshAuditTemplate).toContain('current_version_sha256')
    expect(freshAuditTemplate).not.toContain('_team_fix.md')
    expect(freshAuditTemplate).not.toContain('frozen_export_sha256')
    expect(freshAuditTemplate).not.toContain('SUPERSEDE_AND_REVISE')
    expect(freshAuditTemplate).toContain('/ve resume <draft_id> [instruction]')
    expect(freshAuditTemplate).toContain('自然语言或任意格式的本地评审文件（不要求格式）')
    expect(freshAuditTemplate).toContain('未提供 `instruction` 时直接唤醒包工头提问等待用户补充')
    expect(freshAuditTemplate).toContain('必然唤醒包工头')
    expect(freshAuditTemplate).not.toContain('/ve revise')
    expect(freshAuditTemplate).not.toContain('--import')
    expect(freshAuditTemplate).not.toContain('<review_json_path>')
    expect(freshAuditTemplate).not.toContain('<instruction_or_review_path>')
    expect(freshAuditTemplate).toContain('严禁自定义键名')
    expect(freshAuditTemplate).toContain('FIXED_IN_V002')
    expect(freshAuditTemplate).toContain('status: "FIXED"')
    expect(freshAuditTemplate).toContain('fixed_in_version: "versions/vNNN.md"')

    const freshCompareTemplate = await readFile(join(freshDir, 'templates/compare-team-vs-degraded.template.md'), 'utf8')
    expect(freshCompareTemplate).toContain('强制互换 Focus 再盲审')
    expect(freshCompareTemplate).toContain('归属阶段 5')

    const oldKickoffV200 = [
      '# 00 — 任务启动与包工头草稿规范（Kickoff）',
      '',
      '1. 使用 `/ve task <需求>` 创建持久化草稿目录 `.memory/ve/drafts/<draft_id>/`，落盘不可变版本 `v001.md` 与 `state.json`。',
      '2. 保留字保护：`/ve task review ...` 始终进入新建任务草稿流程，不会误触发 `/ve review`。',
      '3. 附件守门：仅 `task`、`resume`、`revise` 允许携带附件；裸 `/ve`、`audit`、`freeze`、`review`、`decide`、`status` 携带附件必须立即拒绝且不触发模型调用。',
      '4. `/ve status` 保持严格纯只读与零磁盘写入。',
      '',
    ].join('\n')

    // 2. Unmodified 2.0.0 00-kickoff.md upgrades in place to 2.38.0 while user-customized CONSTITUTION.md is preserved via sidecar
    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v200-upgrade-'))
    tempDirs.push(upgradeDir)
    await ensureSeeds(upgradeDir)
    const baseMeta = (await readSeedMeta(upgradeDir))!
    const customConstitution = '# User-owned CONSTITUTION.md (must NEVER be overwritten)\n'
    await writeFile(join(upgradeDir, '00-kickoff.md'), oldKickoffV200, 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), customConstitution, 'utf8')
    await writeFile(
      join(upgradeDir, 'meta.json'),
      `${JSON.stringify({
        schema_version: 2,
        seed_version: '2.0.0',
        files: {
          ...baseMeta.files,
          '00-kickoff.md': sha256Hex(oldKickoffV200),
        },
      }, null, 2)}\n`,
      'utf8',
    )

    const upgradeReport = await ensureSeeds(upgradeDir)
    expect(upgradeReport.seedVersion).toBe('2.38.0')
    expect(upgradeReport.actions['00-kickoff.md']).toBe('upgraded')
    const upgradedKickoff = await readFile(join(upgradeDir, '00-kickoff.md'), 'utf8')
    assertBundledKickoffRedlines(upgradedKickoff)
    expect(upgradeReport.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
    expect(existsSync(join(upgradeDir, 'CONSTITUTION.seed-v2.38.0.md'))).toBe(true)
    const upgradedMeta = await readSeedMeta(upgradeDir)
    expect(upgradedMeta?.seed_version).toBe('2.38.0')
    expect(upgradedMeta?.files[CONSTITUTION_FILE]).toBeDefined()

    // 3. User-edited 2.0.0 00-kickoff.md is preserved and real bundled 2.38.0 is written to 00-kickoff.seed-v2.38.0.md
    const editedDir = await mkdtemp(join(tmpdir(), 've-seeds-v200-edited-'))
    tempDirs.push(editedDir)
    await ensureSeeds(editedDir)
    const editedBaseMeta = (await readSeedMeta(editedDir))!
    const userEditedKickoff = `${oldKickoffV200}\n5. User custom kickoff note.\n`
    await writeFile(join(editedDir, '00-kickoff.md'), userEditedKickoff, 'utf8')
    await writeFile(
      join(editedDir, 'meta.json'),
      `${JSON.stringify({
        schema_version: 2,
        seed_version: '2.0.0',
        files: {
          ...editedBaseMeta.files,
          '00-kickoff.md': sha256Hex(oldKickoffV200),
        },
      }, null, 2)}\n`,
      'utf8',
    )

    const editedReport = await ensureSeeds(editedDir)
    expect(editedReport.seedVersion).toBe('2.38.0')
    expect(editedReport.actions['00-kickoff.md']).toBe('sidecar')
    expect(editedReport.sidecars).toEqual(['00-kickoff.seed-v2.38.0.md'])
    expect(await readFile(join(editedDir, '00-kickoff.md'), 'utf8')).toBe(userEditedKickoff)
    const sidecarKickoff = await readFile(join(editedDir, '00-kickoff.seed-v2.38.0.md'), 'utf8')
    assertBundledKickoffRedlines(sidecarKickoff)
  })

  it('BUG_REPRO & PRESERVATION: all 4 seeds/templates enforce language-agnostic lint/pre-commit gates without single-repo hardcoding', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-lint-contract-'))
    tempDirs.push(targetDir)

    const report = await ensureSeeds(targetDir)
    expect(report.seedVersion).toBe('2.38.0')

    const fourSeedPaths = [
      '01-prompt-spec.md',
      '02-team-workflow.md',
      'templates/team-task-prompt.template.md',
      'templates/compare-team-vs-degraded.template.md',
    ] as const

    const forbiddenRepoHardcodes = [
      'oxlint',
      'pnpm run lint',
      'run-oxlint',
      '.oxlintrc',
      'eslint',
      'ruff',
      'flake8',
    ] as const

    const contents: Record<(typeof fourSeedPaths)[number], string> = {
      '01-prompt-spec.md': await readFile(join(targetDir, '01-prompt-spec.md'), 'utf8'),
      '02-team-workflow.md': await readFile(join(targetDir, '02-team-workflow.md'), 'utf8'),
      'templates/team-task-prompt.template.md': await readFile(
        join(targetDir, 'templates/team-task-prompt.template.md'),
        'utf8',
      ),
      'templates/compare-team-vs-degraded.template.md': await readFile(
        join(targetDir, 'templates/compare-team-vs-degraded.template.md'),
        'utf8',
      ),
    }

    // BUG_REPRO (incl. P2-2): every one of the 4 seeds/templates explicitly enforces all 4 invariants
    for (const relPath of fourSeedPaths) {
      const text = contents[relPath]
      expect(text, `${relPath} must mention forbidden git commit`).toContain('git commit')
      expect(text, `${relPath} must require read-only Linter execution`).toContain('Linter')
      expect(text, `${relPath} must require pre-commit equivalent check`).toContain('pre-commit')
      expect(text, `${relPath} must require read-only mode`).toContain('只读')
      expect(text, `${relPath} must enforce 0 new Error/Warning vs baseline`).toContain('0 新增 Error/Warning')
      expect(text, `${relPath} must forbid evasive lint suppression comments`).toMatch(/禁止新增规避性 lint(?:\/type)? 抑制注释/u)
      expect(text, `${relPath} must forbid silent skipping`).toContain('不得静默跳过')

      const lower = text.toLowerCase()
      for (const forbidden of forbiddenRepoHardcodes) {
        expect(lower, `${relPath} must stay language-agnostic and omit ${forbidden}`).not.toContain(forbidden)
      }
    }

    // Per-file role & artifact obligations
    expect(contents['01-prompt-spec.md']).toContain('具体可执行的测试、类型检查与 Linter')
    expect(contents['01-prompt-spec.md']).toContain('不得仅写泛化口号')

    expect(contents['02-team-workflow.md']).toContain('reviewer-exec-r<k>')
    expect(contents['02-team-workflow.md']).toContain('02_team_pre_pass.md')
    expect(contents['02-team-workflow.md']).toContain('三类实测命令与结果')

    expect(contents['templates/team-task-prompt.template.md']).toContain('目标仓具体可执行检查命令')
    expect(contents['templates/team-task-prompt.template.md']).toContain('<目标仓具体可执行 Linter 与 pre-commit 等效只读静态检查命令>')
    expect(contents['templates/team-task-prompt.template.md']).toContain('02_team_pre_pass.md')
    expect(contents['templates/team-task-prompt.template.md']).toContain('三类实测命令与结果')

    expect(contents['templates/compare-team-vs-degraded.template.md']).toContain('comparator-tests-ironrules')
    expect(contents['templates/compare-team-vs-degraded.template.md']).toContain('维度 7')

    // PRESERVATION: CONSTITUTION.md is tracked in meta.json and user edits are preserved via sidecar on re-run
    const meta = await readSeedMeta(targetDir)
    expect(meta?.files[CONSTITUTION_FILE]).toBeDefined()
    const customConstitution = '# Custom user constitution preserved across 2.17.0\n'
    await writeFile(join(targetDir, CONSTITUTION_FILE), customConstitution, 'utf8')
    const rerun = await ensureSeeds(targetDir)
    expect(rerun.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(targetDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
  })

  it('DOC_AND_SEED_SENTINEL: enforces Oracle-6/7 Mode A & Mode B contracts, wait_agent, and zero /ve revise residue across all non-constitution seeds', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-sentinel-'))
    tempDirs.push(targetDir)

    const report = await ensureSeeds(targetDir)
    expect(report.seedVersion).toBe('2.38.0')

    const readSeed = (rel: string): Promise<string> => readFile(join(targetDir, rel), 'utf8')
    const kickoff = await readSeed('00-kickoff.md')
    const spec = await readSeed('01-prompt-spec.md')
    const workflow = await readSeed('02-team-workflow.md')
    const lessons = await readSeed('03-lessons.md')
    const backprop = await readSeed('04-compare-backprop.md')
    const archive = await readSeed('ARCHIVE.md')
    const taskTemplate = await readSeed('templates/team-task-prompt.template.md')
    const auditTemplate = await readSeed('templates/prompt-audit-team.template.md')
    const compareTemplate = await readSeed('templates/compare-team-vs-degraded.template.md')

    const allNonConstitutionSeeds = [
      ['00-kickoff.md', kickoff],
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['03-lessons.md', lessons],
      ['04-compare-backprop.md', backprop],
      ['ARCHIVE.md', archive],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['templates/compare-team-vs-degraded.template.md', compareTemplate],
    ] as const

    const forbiddenRepoHardcodes = [
      'oxlint',
      'pnpm run lint',
      'run-oxlint',
      '.oxlintrc',
      'eslint',
      'ruff',
      'flake8',
    ] as const

    // Sentinel Group 4: zero /ve revise residue and zero single-repo tool hardcoding across ALL 9 non-constitution bundled seeds
    for (const [name, content] of allNonConstitutionSeeds) {
      expect(content, `${name} must have zero /ve revise residue`).not.toContain('/ve revise')
      expect(content, `${name} must not list revise as an active subcommand`).not.toContain('`revise`')
      expect(content, `${name} must not expose --import in user commands`).not.toContain('--import')
      expect(content, `${name} must not expose <review_json_path> in user commands`).not.toContain('<review_json_path>')
      expect(content, `${name} must not expose <instruction_or_review_path> in user commands`).not.toContain('<instruction_or_review_path>')
      const lower = content.toLowerCase()
      for (const forbidden of forbiddenRepoHardcodes) {
        expect(lower, `${name} must stay language-agnostic and omit ${forbidden}`).not.toContain(forbidden)
      }
    }

    // /ve audit mutable-only, FROZEN uses /ve resume <draft_id> [instruction]
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['templates/prompt-audit-team.template.md', auditTemplate],
    ] as const) {
      expect(content, `${name} must limit /ve audit to mutable drafts`).toContain('可变草稿')
      expect(content, `${name} must direct FROZEN drafts to /ve resume <draft_id> [instruction]`).toContain('/ve resume <draft_id> [instruction]')
      expect(content, `${name} must allow natural language or format-agnostic local review file`).toContain('自然语言或任意格式的本地评审文件（不要求格式）')
      expect(content, `${name} must wake Foreman to ask user when instruction is omitted`).toContain('未提供 `instruction` 时直接唤醒包工头提问等待用户补充')
      expect(content, `${name} must always wake Foreman`).toContain('必然唤醒包工头')
    }

    // Oracle-6: wait_agent hard constraint across all 6 workflow/review seeds
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['04-compare-backprop.md', backprop],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['templates/compare-team-vs-degraded.template.md', compareTemplate],
    ] as const) {
      expect(content, `${name} must enforce wait_agent mandatory waiting constraint`).toContain('必须调用 `wait_agent` 持续等待')
      expect(content, `${name} must forbid exiting turn while subagents run`).toContain('严禁主动退出当前轮次或中断对话')
      expect(content, `${name} must mandate unconditional Focus-swap second blind review`).toContain('无论首轮是否审出问题')
      expect(content, `${name} must mandate Focus swap`).toContain('交叉互换 Focus 再盲审一遍')
      expect(content, `${name} must mandate cross-examination on findings or disagreements`).toContain('交叉盘问')
      expect(content, `${name} must require two-reviewer detection or cross-examination confirmation`).toContain(
        '任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉盘问达成双审确认',
      )
      expect(content, `${name} must forbid prior-findings context in disjoint blind reviews`).toContain('严禁注入任何此前审查出的问题上下文')
    }

    // Sentinel Group 1: Mode A (iterable/fixable 5-step strong closure loop; zero relaxed phrasing)
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTemplate],
    ] as const) {
      expect(content, `${name} must route re-review to original 2 reviewers`).toContain('原 2 位 reviewer')
      expect(content, `${name} must contain zero misleading zero-defect shorthand`).not.toMatch(buildMisleadingReviewScoreRegex())
      expect(content, `${name} must forbid optional disjoint blind review dispatch`).not.toContain('按需派发')
      expect(content, `${name} must forbid optional disjoint blind review entry`).not.toContain('按需进入')
      expect(content, `${name} must forbid light re-check shortcut`).not.toContain('轻复核')
      expect(content, `${name} must forbid skipping Focus swap on zero findings`).not.toContain('免除无意义的交叉质询轮次直接收敛')
      expect(content, `${name} must remove single-reviewer-only cross-confirm phrasing`).not.toContain('落单问题')
      const legacyReviewLabel = ['Fresh', 'Pair'].join('-')
      expect(content, `${name} must eliminate legacy re-review confusion`).not.toContain(`${legacyReviewLabel} 复审`)
      expect(content, `${name} must eliminate legacy re-verify confusion`).not.toContain(`换新 ${legacyReviewLabel} 复验`)
    }

    // Sentinel Group 2: Mode B (strictly read-only review/comparison; first 2 steps + read-only boundary + downstream ownership)
    for (const [name, content] of [
      ['04-compare-backprop.md', backprop],
      ['templates/compare-team-vs-degraded.template.md', compareTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
    ] as const) {
      expect(content, `${name} must enforce read-only boundary`).toContain('只读')
      expect(content, `${name} must remove single-reviewer-only phrasing`).not.toContain('落单问题')
      expect(content, `${name} must remove old zero-defect waiver phrasing`).not.toContain('零缺陷豁免条款')
      expect(content, `${name} must remove old zero-defect waiver heading`).not.toContain('不适用零缺陷豁免')
      expect(content, `${name} must forbid skipping Focus swap on zero findings`).not.toContain('免除无意义的交叉质询轮次直接收敛')
      expect(content, `${name} must forbid optional disjoint blind review dispatch`).not.toContain('按需派发')
      expect(content, `${name} must forbid light re-check shortcut`).not.toContain('轻复核')
    }
    expect(backprop).toContain('阶段 5（对比返工）')
    expect(compareTemplate).toContain('阶段 5（对比返工）')
    expect(compareTemplate).toContain('步骤 1（首轮各自 Focus 独立盲审 → 强制互换 Focus 再盲审，零历史问题注入）')
    expect(compareTemplate).toContain('步骤 2（审出问题或分歧时并发交叉盘问确认有效结论/问题）')
    expect(auditTemplate).toContain('`/ve resume` 或默认可修订 `/ve run audit` / `/ve audit`')
    expect(auditTemplate).not.toContain('--loop')
    expect(auditTemplate).toContain('/ve freeze <draft_id>')
    expect(auditTemplate).toContain('/ve run impl <draft_id>')
    expect(taskTemplate).not.toContain('零缺陷豁免条款')

    // Sentinel Group 3: degraded-solo MUST retain wait_agent in its disabled tools list
    expect(taskTemplate).toContain('显式禁用 `subagent`、`subagent_fork`、`workflow`、`team_task_*`、`send_message`、`wait_agent`')

    // Foreman no-nonsense / no-obvious-choice questioning hard constraint
    for (const [name, content] of [
      ['00-kickoff.md', kickoff],
      ['01-prompt-spec.md', spec],
    ] as const) {
      expect(content, `${name} must enforce Foreman questioning hard constraint`).toContain(
        '包工头不得向用户问废话，不得提问任何显而易见的选择给用户',
      )
    }

    // Sentinel Group 5: Props producer role boundary (Foreman) & VeDecisionKind enum spelling consistency
    const decisionKinds: readonly VeDecisionKind[] = ['merged_global', 'local_only']
    for (const [name, content] of [
      ['00-kickoff.md', kickoff],
      ['04-compare-backprop.md', backprop],
    ] as const) {
      expect(content, `${name} must assign props submission to Foreman`).toMatch(/包工头[\s\S]{0,80}pending_global_backprop\.jsonl|pending_global_backprop\.jsonl[\s\S]{0,80}包工头/)
      for (const kind of decisionKinds) {
        expect(content, `${name} must use exact VeDecisionKind spelling ${kind}`).toContain(`\`${kind}\``)
      }
    }
    expect(backprop, '04-compare-backprop.md must clarify Host Broker /ve decide only updates existing prop_id in place').toContain(
      'Host Broker `/ve decide` 仅原地回写既有 `prop_id`',
    )
    for (const [name, content] of [
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTemplate],
    ] as const) {
      expect(content, `${name} must forbid Stage 6A direct writes to pending_global_backprop.jsonl`).toMatch(
        /(严禁直写|严禁直接写|不得直写|不得直接写)[\s\S]{0,60}pending_global_backprop\.jsonl/,
      )
    }
  })

  it('BUG_REPRO: enforces 2.17.0 Foreman props admission/disclosure and 2.11.0->2.17.0 lossless upgrade without seedOverrides', async () => {
    expect(SEED_VERSION).toBe('2.38.0')

    const assertForemanPropsConvergenceAndDisclosure = (name: string, content: string): void => {
      // 1. Foreman producer boundary
      expect(content, `${name} must reference pending_global_backprop.jsonl`).toContain('.memory/ve/lessons/pending_global_backprop.jsonl')
      expect(content, `${name} must assign props submission to Foreman`).toMatch(/包工头[\s\S]{0,80}pending_global_backprop\.jsonl|pending_global_backprop\.jsonl[\s\S]{0,80}包工头/)
      // 2. Desensitization <= 600B & quality-over-quantity constraint
      expect(content, `${name} must require <= 600B desensitization`).toContain('≤ 600B')
      expect(content, `${name} must forbid source code / privacy / real paths`).toContain('零源码/隐私/真实路径')
      // 3. Foreman props disclosure & merged_global / local_only advice
      expect(content, `${name} must require prop_id in disclosure`).toContain('`prop_id`')
      expect(content, `${name} must require target_file in disclosure`).toContain('`target_file`')
      expect(content, `${name} must require merged_global recommendation`).toContain('`merged_global`')
      expect(content, `${name} must require local_only recommendation`).toContain('`local_only`')
    }

    // Fresh zero-option ensureSeeds(targetDir)
    const freshDir = await mkdtemp(join(tmpdir(), 've-seeds-v212-fresh-'))
    tempDirs.push(freshDir)
    const freshReport = await ensureSeeds(freshDir)
    expect(freshReport.seedVersion).toBe('2.38.0')
    expect(freshReport.sidecars).toEqual([])

    const foremanPropSeeds = [
      '00-kickoff.md',
      '04-compare-backprop.md',
    ] as const

    for (const relPath of foremanPropSeeds) {
      const text = await readFile(join(freshDir, relPath), 'utf8')
      assertForemanPropsConvergenceAndDisclosure(relPath, text)
    }

    // Oracle 1: 2.11.0 -> 2.17.0 lossless upgrade without seedOverrides
    const oldKickoffV211 = '# 00 — Kickoff（v2.11.0 baseline）\n'
    const oldBackpropV211 = '# 04 — 对比评审与反向传播规范（v2.11.0 baseline）\n'
    const oldTemplateV211 = '# Team Task Prompt Template（v2.11.0 baseline）\n'
    const oldWorkflowV211 = '# 02 — Team Lead 执行与 disjoint blind review 审查规范（v2.11.0 baseline）\n'

    // Scenario A: unmodified 4 seeds + bundled-identical CONSTITUTION.md -> upgraded + CONSTITUTION unchanged
    const scenarioADir = await mkdtemp(join(tmpdir(), 've-seeds-v211-to-v212-a-'))
    tempDirs.push(scenarioADir)
    await ensureSeeds(scenarioADir)
    const baseMetaA = (await readSeedMeta(scenarioADir))!
    await writeFile(join(scenarioADir, '00-kickoff.md'), oldKickoffV211, 'utf8')
    await writeFile(join(scenarioADir, '04-compare-backprop.md'), oldBackpropV211, 'utf8')
    await writeFile(join(scenarioADir, 'templates/team-task-prompt.template.md'), oldTemplateV211, 'utf8')
    await writeFile(join(scenarioADir, '02-team-workflow.md'), oldWorkflowV211, 'utf8')
    await writeFile(
      join(scenarioADir, 'meta.json'),
      `${JSON.stringify({
        schema_version: 2,
        seed_version: '2.11.0',
        files: {
          ...baseMetaA.files,
          '00-kickoff.md': sha256Hex(oldKickoffV211),
          '04-compare-backprop.md': sha256Hex(oldBackpropV211),
          'templates/team-task-prompt.template.md': sha256Hex(oldTemplateV211),
          '02-team-workflow.md': sha256Hex(oldWorkflowV211),
        },
      }, null, 2)}\n`,
      'utf8',
    )

    const reportA = await ensureSeeds(scenarioADir)
    expect(reportA.seedVersion).toBe('2.38.0')
    expect(reportA.actions['00-kickoff.md']).toBe('upgraded')
    expect(reportA.actions['04-compare-backprop.md']).toBe('upgraded')
    expect(reportA.actions['templates/team-task-prompt.template.md']).toBe('upgraded')
    expect(reportA.actions['02-team-workflow.md']).toBe('upgraded')
    expect(reportA.actions[CONSTITUTION_FILE]).toBe('unchanged')
    expect(reportA.sidecars).toEqual([])
    const metaA = await readSeedMeta(scenarioADir)
    expect(metaA?.seed_version).toBe('2.38.0')
    expect(metaA?.files[CONSTITUTION_FILE]).toBeDefined()
    for (const relPath of foremanPropSeeds) {
      assertForemanPropsConvergenceAndDisclosure(relPath, await readFile(join(scenarioADir, relPath), 'utf8'))
    }

    // Scenario B: user-edited 04-compare-backprop.md & 00-kickoff.md + custom CONSTITUTION.md -> sidecars
    const scenarioBDir = await mkdtemp(join(tmpdir(), 've-seeds-v211-to-v212-b-'))
    tempDirs.push(scenarioBDir)
    await ensureSeeds(scenarioBDir)
    const baseMetaB = (await readSeedMeta(scenarioBDir))!
    const customKickoff = `${oldKickoffV211}\n- User custom kickoff note\n`
    const customBackprop = `${oldBackpropV211}\n- User custom backprop note\n`
    const customConstitution = '# Custom user constitution for 2.11.0->2.17.0 sidecar test\n'
    await writeFile(join(scenarioBDir, '00-kickoff.md'), customKickoff, 'utf8')
    await writeFile(join(scenarioBDir, '04-compare-backprop.md'), customBackprop, 'utf8')
    await writeFile(join(scenarioBDir, CONSTITUTION_FILE), customConstitution, 'utf8')
    await writeFile(
      join(scenarioBDir, 'meta.json'),
      `${JSON.stringify({
        schema_version: 2,
        seed_version: '2.11.0',
        files: {
          ...baseMetaB.files,
          '00-kickoff.md': sha256Hex(oldKickoffV211),
          '04-compare-backprop.md': sha256Hex(oldBackpropV211),
        },
      }, null, 2)}\n`,
      'utf8',
    )

    const reportB = await ensureSeeds(scenarioBDir)
    expect(reportB.seedVersion).toBe('2.38.0')
    expect(reportB.actions['00-kickoff.md']).toBe('sidecar')
    expect(reportB.actions['04-compare-backprop.md']).toBe('sidecar')
    expect(reportB.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(scenarioBDir, '00-kickoff.md'), 'utf8')).toBe(customKickoff)
    expect(await readFile(join(scenarioBDir, '04-compare-backprop.md'), 'utf8')).toBe(customBackprop)
    expect(await readFile(join(scenarioBDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
    expect(reportB.sidecars).toContain('00-kickoff.seed-v2.38.0.md')
    expect(reportB.sidecars).toContain('04-compare-backprop.seed-v2.38.0.md')
    expect(reportB.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    assertForemanPropsConvergenceAndDisclosure(
      '00-kickoff.seed-v2.38.0.md',
      await readFile(join(scenarioBDir, '00-kickoff.seed-v2.38.0.md'), 'utf8'),
    )
    assertForemanPropsConvergenceAndDisclosure(
      '04-compare-backprop.seed-v2.38.0.md',
      await readFile(join(scenarioBDir, '04-compare-backprop.seed-v2.38.0.md'), 'utf8'),
    )
    const metaB = await readSeedMeta(scenarioBDir)
    expect(metaB?.seed_version).toBe('2.38.0')
    expect(metaB?.files[CONSTITUTION_FILE]).toBeDefined()
  })

  it('PRESERVATION: preserves 6-key ProposalRecord schema, <= 600B desensitization, and zero unresolved placeholders in Stage 6A/6B', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-preservation-'))
    tempDirs.push(targetDir)

    await ensureSeeds(targetDir)
    const backprop = await readFile(join(targetDir, '04-compare-backprop.md'), 'utf8')
    const taskTemplate = await readFile(join(targetDir, 'templates/team-task-prompt.template.md'), 'utf8')

    const requiredSixKeys = ['prop_id', 'run_id', 'target_file', 'summary', 'patch', 'status'] as const
    for (const key of requiredSixKeys) {
      expect(backprop, `04-compare-backprop.md must preserve required ProposalRecord key ${key}`).toContain(`\`${key}\``)
    }
    expect(backprop, '04-compare-backprop.md must forbid source_run_id alias').toContain('严禁使用 `source_run_id`')
    expect(backprop).toContain('严禁省略 `summary`')
    expect(backprop).toContain('≤ 600B')
    expect(backprop).toContain('零源码/隐私/真实路径')

    // Preserve full props negative list, positive admission bar, quality-over-quantity, and disclosure rules on 04-compare-backprop.md
    expect(backprop, '04-compare-backprop.md must forbid concrete implementation details').toContain('具体代码实现细节')
    expect(backprop, '04-compare-backprop.md must forbid one-off local trivia').toContain('一次性局部琐事')
    expect(backprop, '04-compare-backprop.md must forbid easily avoided/discovered low-value items').toContain('很容易避免/发现的低价值内容')
    expect(backprop, '04-compare-backprop.md must require efficiency/pitfall/time-saving/overlooked value').toContain(
      '提高效率、避坑、节省时间或容易忽视的高价值跨仓通用经验',
    )
    expect(backprop, '04-compare-backprop.md must allow submitting 0 proposals').toContain('允许且应当不提交任何 prop')
    expect(backprop, '04-compare-backprop.md must forbid padding proposals').toContain('绝不强行凑单')
    expect(backprop, '04-compare-backprop.md must require explaining each prop clearly').toContain('逐条清晰解释每个 prop 内容')
    expect(backprop, '04-compare-backprop.md must require core change summary in disclosure').toContain('核心改动摘要')
    expect(backprop, '04-compare-backprop.md must require high-value rationale in disclosure').toContain('高价值依据')
    expect(backprop, '04-compare-backprop.md must require recommendation rationale in disclosure').toContain('及理由')
    expect(backprop, '04-compare-backprop.md must require concise note when 0 props submitted').toContain(
      '无符合准入标准的高价值提案提交',
    )

    // Stage 6A / 6B section must introduce zero unresolved placeholders (Gate 1)
    const stage6Start = taskTemplate.indexOf('#### 阶段 6A')
    const stage6End = taskTemplate.indexOf('## 二、本版 Prompt 设计要点摘要')
    expect(stage6Start).toBeGreaterThan(-1)
    expect(stage6End).toBeGreaterThan(stage6Start)
    const stage6Section = taskTemplate.slice(stage6Start, stage6End)
    expect(findUnresolvedPlaceholders(stage6Section)).toEqual([])
  })
})

describe('BUG_REPRO (R1, R2, R3, R4): Seed contracts for Foreman boundaries, dual-scope lessons/props, rework workflows, and disjoint blind review / small-change discipline', () => {
  it('BUG_REPRO (R1): 00-kickoff.md and 01-prompt-spec.md enforce three-tier write boundary and persistent multi-turn no-unauthorized-edit constraint', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-r1-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    for (const relPath of ['00-kickoff.md', '01-prompt-spec.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must state no file modifications without explicit user approval`).toMatch(
        /(未经用户明确授权|未经用户明确批准|没有用户.*明确授权)/,
      )
      expect(content, `${relPath} must state multi-turn persistence even when reminder is not repeated`).toMatch(
        /(多轮[\s\S]{0,80}(?:未重复|未再次提醒)|(?:未重复|未再次提醒)[\s\S]{0,80}多轮)/,
      )
      expect(content, `${relPath} must define three-tier write boundary (Tier 1 / Tier 2 / Tier 3)`).toMatch(
        /(第一层|永久.*红线)/,
      )
      expect(content, `${relPath} must define Tier 2 unauthorized file edit prohibition`).toMatch(
        /(第二层|无.*授权.*禁改|无用户明确授权)/,
      )
      expect(content, `${relPath} must define Tier 3 VE-authorized repo-local governance (lessons autonomy + props)`).toMatch(
        /(第三层|VE 协议.*授权)/,
      )
      expect(content, `${relPath} must include repo-local lessons autonomy in Tier 3`).toContain('03-lessons.md')
      expect(content, `${relPath} must include props submission in Tier 3`).toContain('pending_global_backprop.jsonl')
    }
  })

  it('BUG_REPRO (R2): dual-scope 03-lessons.md/ARCHIVE.md, audit lessons whitelist, and Foreman-owned props with Stage 6A direct-write ban', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-r2-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    // 1. Dual-scope 03-lessons.md and ARCHIVE.md
    for (const relPath of ['03-lessons.md', 'ARCHIVE.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must explicitly distinguish repo-local .memory/ve/ scope`).toContain('.memory/ve/')
      expect(content, `${relPath} must explicitly distinguish global $VEH_HOME/ve/ or ~/.veh/ve/ scope`).toMatch(
        /\$VEH_HOME\/ve\/|~\/\.veh\/ve\//,
      )
      expect(content, `${relPath} must state Host Broker exclusivity for global scope`).toContain('Host Broker')
      expect(content, `${relPath} must grant Foreman autonomy for repo-local scope`).toMatch(/包工头.*自治|自治.*包工头/)
    }

    const lessons = await readFile(join(targetDir, '03-lessons.md'), 'utf8')
    expect(lessons, '03-lessons.md must lift <= 15 / <= 400B / 宁缺毋滥 caps for repo-local lessons').toMatch(
      /(取消|不设|不再限制)[\s\S]{0,60}(?:15\s*条|400B)/,
    )
    expect(lessons, '03-lessons.md must forbid applying 宁缺毋滥 to suppress repo-local lessons').toMatch(
      /(绝不|不套用|取消)[\s\S]{0,40}宁缺毋滥/,
    )
    expect(lessons, '03-lessons.md must require detailed context and review/implementation document links').toMatch(
      /(上下文[\s\S]{0,60}链接|文档链接)/,
    )

    // 2. prompt-audit-team.template.md & 01-prompt-spec.md whitelist repo-local 03-lessons.md and mandate regular-closure lessons
    const auditTemplate = await readFile(join(targetDir, 'templates/prompt-audit-team.template.md'), 'utf8')
    expect(auditTemplate).toContain('.memory/ve/lessons/03-lessons.md')
    expect(auditTemplate).toContain('.memory/ve/lessons/history/')
    expect(auditTemplate).toContain('pending_global_backprop.jsonl')
    expect(auditTemplate).toContain('03-lessons.stats.json')
    expect(auditTemplate).toContain('ARCHIVE.md')
    expect(auditTemplate).toContain('~/.veh/ve/')

    for (const relPath of ['01-prompt-spec.md', 'templates/prompt-audit-team.template.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      const reworkIdx = content.indexOf('完结后返工流程')
      expect(reworkIdx, `${relPath} must contain 完结后返工流程 section`).toBeGreaterThan(0)
      const regularSection = content.slice(0, reworkIdx)
      expect(regularSection, `${relPath} regular audit closure must mandate writing repo-local lessons to .memory/ve/lessons/03-lessons.md`).toMatch(
        /(?:必须|强制)[\s\S]{0,260}\.memory\/ve\/lessons\/03-lessons\.md/,
      )
      expect(regularSection, `${relPath} regular audit closure lessons must include context and document links`).toMatch(
        /(上下文[\s\S]{0,80}(?:链接|reviews\/|versions\/)|reviews\/<review_id>\.md)/,
      )
    }

    // 3. Props ownership moved to Foreman; Stage 6A forbids direct writes to pending_global_backprop.jsonl and keeps new_proposal_ids: []
    for (const relPath of [
      '00-kickoff.md',
      '02-team-workflow.md',
      '04-compare-backprop.md',
      'templates/team-task-prompt.template.md',
    ] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must assign props submission to Foreman`).toMatch(/包工头[\s\S]{0,80}pending_global_backprop\.jsonl|pending_global_backprop\.jsonl[\s\S]{0,80}包工头/)
      expect(content, `${relPath} must document draft:<draft_id> or foreman: run_id prefix`).toMatch(
        /draft:<draft_id>|foreman:/,
      )
    }

    for (const relPath of [
      '02-team-workflow.md',
      '04-compare-backprop.md',
      'templates/team-task-prompt.template.md',
    ] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must forbid implementation Team Lead Stage 6A from directly writing pending_global_backprop.jsonl`).toMatch(
        /(严禁直写|严禁直接写|不得直写|不得直接写)[\s\S]{0,60}pending_global_backprop\.jsonl/,
      )
      expect(content, `${relPath} must keep new_proposal_ids: [] for new implementation runs`).toMatch(
        /"new_proposal_ids"\s*:\s*\[\]|`new_proposal_ids`[\s\S]{0,30}\[\]/,
      )
    }
  })

  it('BUG_REPRO (R3): Audit Team Lead and Implementation Team Lead post-completion rework workflows with mandatory lesson backprop', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-r3-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    // Audit Team Lead post-completion rework (sliced from 完结后返工流程 to prevent mutation escape)
    for (const relPath of ['01-prompt-spec.md', 'templates/prompt-audit-team.template.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      const reworkIdx = content.indexOf('完结后返工流程')
      expect(reworkIdx, `${relPath} must contain 完结后返工流程 section`).toBeGreaterThan(0)
      const reworkSection = content.slice(reworkIdx)

      expect(reworkSection, `${relPath} rework must require independent verification distinguishing Confirmed vs False Positive`).toContain('Confirmed')
      expect(reworkSection, `${relPath} rework must distinguish False Positive`).toContain('False Positive')
      expect(reworkSection, `${relPath} rework must hard-block FROZEN drafts and guide to /ve resume`).toMatch(/FROZEN[\s\S]{0,260}\/ve resume/)
      expect(reworkSection, `${relPath} rework must write only .md (no .json) on all-False-Positive rework`).toMatch(/False Positive[\s\S]{0,240}\.md[\s\S]{0,160}\.json/)
      expect(reworkSection, `${relPath} rework must require post-rework repo-local lesson written to .memory/ve/lessons/03-lessons.md`).toContain('.memory/ve/lessons/03-lessons.md')
      expect(reworkSection, `${relPath} rework lesson must include document links`).toMatch(/(?:reviews\/|versions\/|链接)/)
    }

    // Implementation Team Lead post-finalize rework (sliced from 结项后返工流程 to prevent mutation escape)
    for (const relPath of ['02-team-workflow.md', 'templates/team-task-prompt.template.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      const reworkIdx = content.indexOf('结项后返工流程')
      expect(reworkIdx, `${relPath} must contain 结项后返工流程 section`).toBeGreaterThan(0)
      const reworkSection = content.slice(reworkIdx)

      expect(reworkSection, `${relPath} rework must require independent verification distinguishing Confirmed vs False Positive`).toContain('Confirmed')
      expect(reworkSection, `${relPath} rework must distinguish False Positive`).toContain('False Positive')
      expect(reworkSection, `${relPath} rework must forbid code changes or switching manifest back to active on all-False-Positive`).toMatch(
        /False Positive[\s\S]{0,240}active/,
      )
      expect(reworkSection, `${relPath} rework must reference incremental rework report 07_post_finalize_rework`).toContain('07_post_finalize_rework')
      expect(reworkSection, `${relPath} rework must preserve immutable finalized reports during rework`).toContain('06_finalize.md')
      expect(reworkSection, `${relPath} rework must cap post-finalize rework at <= 3 rounds`).toMatch(/(?:≤|<=)\s*3\s*轮/)
      expect(reworkSection, `${relPath} rework must enforce state-machine compatibility on rework`).toMatch(/DEGRADED_FAILED|BASE_MISMATCH/)
      expect(reworkSection, `${relPath} rework must mandate post-rework lesson appended to .memory/ve/lessons/03-lessons.md`).toContain('.memory/ve/lessons/03-lessons.md')
      expect(reworkSection, `${relPath} rework lesson must include report document links`).toMatch(/(?:07_post_finalize_rework|06_finalize\.md|链接)/)
    }
  })

  it('BUG_REPRO (R4): all 6 workflow/review seeds enforce disjoint blind review zero-edit-history leak, no extra focus restrictions, and small-change single-round Fail-Closed criteria', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-r4-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    const sixSeeds = [
      '01-prompt-spec.md',
      '02-team-workflow.md',
      '04-compare-backprop.md',
      'templates/team-task-prompt.template.md',
      'templates/prompt-audit-team.template.md',
      'templates/compare-team-vs-degraded.template.md',
    ] as const

    for (const relPath of sixSeeds) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must forbid mentioning Lead edits or history to disjoint blind review`).toMatch(
        /(修正过的内容|历史修改脉络|Lead.*修正)/,
      )
      expect(content, `${relPath} must forbid restricting disjoint blind review focus beyond Focus split`).toMatch(
        /(除\s*Focus.*外.*严禁|严禁额外限制)/,
      )
      expect(content, `${relPath} must define Fail-Closed single-round small-change review criteria`).toMatch(
        /Fail-Closed/i,
      )
      expect(content, `${relPath} must define <= 120 lines or <= 150 lines single-round threshold`).toMatch(
        /(?:≤|<=)\s*(?:120|150)\s*行/,
      )
    }

    // Prompt/doc review seeds specifically lock the <= 120-line full target document threshold
    for (const relPath of ['01-prompt-spec.md', 'templates/prompt-audit-team.template.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must lock <= 120 lines full target document threshold`).toMatch(/(?:≤|<=)\s*120\s*行/)
    }
  })
})

describe('BUG_REPRO & PRESERVATION (2.17.0): Role boundaries, 5-step post-finalize rework, two-layer lessons, ensureRepoRoleLessons, and AGENTS.md', () => {
  it('BUG_REPRO & PRESERVATION: ensureRepoRoleLessons initializes Layer 2 role lessons safely, never overwrites regular files, and fails closed on symlinks/non-dirs/non-files', async () => {
    const root = await mkdtemp(join(tmpdir(), 've-role-lessons-init-'))
    tempDirs.push(root)
    const repo = join(root, 'repo')
    await mkdir(repo, { recursive: true })

    // 1. Fresh initialization creates all 6 files under .memory/ve/lessons/roles/<role>/ (no roles/roles/ doubling)
    const first = await ensureRepoRoleLessons(repo)
    expect(first.repoRoot).toBe(resolve(repo))
    expect(first.targetDir).toBe(join(resolve(repo), '.memory', 've', 'lessons', 'roles'))
    expect(ROLE_LESSON_ROLES).toEqual(['foreman', 'impl-lead', 'audit-lead'])
    expect(ROLE_LESSON_SEED_FILES).toHaveLength(6)
    expect(existsSync(join(repo, '.memory', 've', 'lessons', 'roles', 'roles'))).toBe(false)
    expect(existsSync(join(repo, '.memory', 've', CONSTITUTION_FILE))).toBe(false)

    for (const relPath of ROLE_LESSON_SEED_FILES) {
      expect(first.actions[relPath]).toBe('created')
      expect(existsSync(join(repo, '.memory', 've', 'lessons', relPath))).toBe(true)
    }

    // 2. Idempotent re-run preserves existing regular files without overwriting user edits
    const customImplLessons = '# Custom impl-lead lessons (must be preserved)\n'
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), customImplLessons, 'utf8')
    const second = await ensureRepoRoleLessons(repo)
    for (const relPath of ROLE_LESSON_SEED_FILES) {
      expect(second.actions[relPath]).toBe('unchanged')
    }
    expect(await readFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), 'utf8')).toBe(customImplLessons)

    // 3. seedOverrides support for missing files
    const overrideRepo = join(root, 'repo-override')
    await mkdir(overrideRepo, { recursive: true })
    const customOverride = '# Override foreman lessons\n'
    const overrideReport = await ensureRepoRoleLessons(overrideRepo, {
      seedOverrides: { 'roles/foreman/lessons.md': customOverride },
    })
    expect(overrideReport.actions['roles/foreman/lessons.md']).toBe('created')
    expect(await readFile(join(overrideRepo, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'), 'utf8')).toBe(customOverride)

    // 4. Non-EEXIST mkdir error propagates (non-existent repoRoot parent)
    await expect(ensureRepoRoleLessons(join(root, 'missing-parent', 'child-repo'))).rejects.toThrow()

    // 5. Fail-Closed on symlink and non-directory parent paths (.memory, .memory/ve, .memory/ve/lessons/roles, role dir)
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'secret.md'), 'secret\n', 'utf8')

    const repoSymMem = join(root, 'repo-sym-mem')
    await mkdir(repoSymMem, { recursive: true })
    await symlink(outside, join(repoSymMem, '.memory'))
    await expect(ensureRepoRoleLessons(repoSymMem)).rejects.toThrow('Unsafe or non-directory path')

    const repoFileVe = join(root, 'repo-file-ve')
    await mkdir(join(repoFileVe, '.memory'), { recursive: true })
    await writeFile(join(repoFileVe, '.memory', 've'), 'not-a-dir', 'utf8')
    await expect(ensureRepoRoleLessons(repoFileVe)).rejects.toThrow('Unsafe or non-directory path')

    const repoSymRoles = join(root, 'repo-sym-roles')
    await mkdir(join(repoSymRoles, '.memory', 've', 'lessons'), { recursive: true })
    await symlink(outside, join(repoSymRoles, '.memory', 've', 'lessons', 'roles'))
    await expect(ensureRepoRoleLessons(repoSymRoles)).rejects.toThrow('Unsafe or non-directory path')

    const repoFileRoleDir = join(root, 'repo-file-role-dir')
    await mkdir(join(repoFileRoleDir, '.memory', 've', 'lessons', 'roles'), { recursive: true })
    await writeFile(join(repoFileRoleDir, '.memory', 've', 'lessons', 'roles', 'impl-lead'), 'not-a-dir', 'utf8')
    await expect(ensureRepoRoleLessons(repoFileRoleDir)).rejects.toThrow('Unsafe or non-directory path')

    // 6. Fail-Closed on leaf file symlink, dangling symlink (caught by lstat, missed by existsSync), and directory
    const repoLeafSym = join(root, 'repo-leaf-sym')
    await mkdir(join(repoLeafSym, '.memory', 've', 'lessons', 'roles', 'foreman'), { recursive: true })
    await symlink(join(outside, 'secret.md'), join(repoLeafSym, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'))
    await expect(ensureRepoRoleLessons(repoLeafSym)).rejects.toThrow('Unsafe or non-regular file')

    const repoLeafDangling = join(root, 'repo-leaf-dangling')
    await mkdir(join(repoLeafDangling, '.memory', 've', 'lessons', 'roles', 'foreman'), { recursive: true })
    await symlink(join(outside, 'does-not-exist.md'), join(repoLeafDangling, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'))
    await expect(ensureRepoRoleLessons(repoLeafDangling)).rejects.toThrow('Unsafe or non-regular file')

    const repoLeafDir = join(root, 'repo-leaf-dir')
    await mkdir(join(repoLeafDir, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'), { recursive: true })
    await expect(ensureRepoRoleLessons(repoLeafDir)).rejects.toThrow('Unsafe or non-regular file')

    // 7. Non-ENOENT lstat error on leaf file propagates instead of being swallowed
    if (process.getuid?.() !== 0) {
      const repoLocked = join(root, 'repo-locked')
      const lockedRoleDir = join(repoLocked, '.memory', 've', 'lessons', 'roles', 'foreman')
      await mkdir(lockedRoleDir, { recursive: true })
      await chmod(lockedRoleDir, 0o000)
      try {
        await expect(ensureRepoRoleLessons(repoLocked)).rejects.toThrow()
      } finally {
        await chmod(lockedRoleDir, 0o755)
      }
    }
  })

  it('PRESERVATION: lossless 2.12.0 -> 2.17.0 seed upgrade upgrades unmodified seeds and preserves user edits + CONSTITUTION.md via sidecars', async () => {
    expect(SEED_VERSION).toBe('2.38.0')

    const oldWorkflowV212 = '# 02 — Team Lead 执行与 disjoint blind review 审查规范（v2.12.0 baseline）\n'
    const oldSpecV212 = '# 01 — Prompt 规范（v2.12.0 baseline）\n'

    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v212-to-v213-'))
    tempDirs.push(upgradeDir)
    await ensureSeeds(upgradeDir)
    const baseMeta = (await readSeedMeta(upgradeDir))!

    const customSpec = `${oldSpecV212}\n- User custom spec note\n`
    const customConstitution = '# Custom constitution across 2.12.0 -> 2.17.0\n'
    await writeFile(join(upgradeDir, '02-team-workflow.md'), oldWorkflowV212, 'utf8')
    await writeFile(join(upgradeDir, '01-prompt-spec.md'), customSpec, 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), customConstitution, 'utf8')
    await writeFile(
      join(upgradeDir, 'meta.json'),
      `${JSON.stringify({
        schema_version: 2,
        seed_version: '2.12.0',
        files: {
          ...baseMeta.files,
          '02-team-workflow.md': sha256Hex(oldWorkflowV212),
          '01-prompt-spec.md': sha256Hex(oldSpecV212),
        },
      }, null, 2)}\n`,
      'utf8',
    )

    const report = await ensureSeeds(upgradeDir)
    expect(report.seedVersion).toBe('2.38.0')
    expect(report.actions['02-team-workflow.md']).toBe('upgraded')
    expect(report.actions['01-prompt-spec.md']).toBe('sidecar')
    expect(report.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(report.sidecars).toContain('01-prompt-spec.seed-v2.38.0.md')
    expect(report.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    expect(await readFile(join(upgradeDir, '01-prompt-spec.md'), 'utf8')).toBe(customSpec)
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
  })

  it('BUG_REPRO: bundled 2.17.0 seeds, 6 roles/** seeds, and AGENTS.md enforce role boundaries, 5-step rework, two-layer lessons, and impl-lead 3 iron laws', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-v213-contracts-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    // 1. Implementation Team Lead seeds: role boundary + 2 hard redlines + CONSTITUTION.md #5 + rework before/after + 5-step closure
    for (const relPath of ['02-team-workflow.md', 'templates/team-task-prompt.template.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must distinguish 审查子代理`).toContain('审查子代理')
      expect(content, `${relPath} must distinguish 实施子代理`).toContain('实施子代理')
      expect(content, `${relPath} must forbid impl Team Lead from diagnosing rework root cause alone`).toMatch(
        /禁止.*实施.*Team Lead.*自行排查返工根因|严禁.*实施.*Team Lead.*自行排查返工根因/,
      )
      expect(content, `${relPath} must forbid impl Team Lead from editing source/test unconditionally`).toMatch(
        /禁止.*实施.*Team Lead.*自行修改源码|严禁.*实施.*Team Lead.*自行修改源码|实施 Team Lead 对源码\/测试永久只读/,
      )
      expect(content, `${relPath} must declare CONSTITUTION.md #5 remains unmodified baseline`).toMatch(
        /CONSTITUTION\.md`?\s*第\s*5\s*条/,
      )
      expect(content, `${relPath} must declare Stage 3 diff/dual-review are non-waivable with no authorization exception`).toMatch(
        /阶段\s*3\s*(?:全量)?白名单\s*Diff\s*与双审(?:门禁)?不可豁免/,
      )

      const reworkIdx = content.indexOf('结项后返工流程')
      expect(reworkIdx, `${relPath} must contain 结项后返工流程 section`).toBeGreaterThan(0)
      const reworkSection = content.slice(reworkIdx)

      expect(reworkSection, `${relPath} rework must contrast 返工前 vs 返工后`).toContain('返工前')
      expect(reworkSection, `${relPath} rework must contrast 返工后`).toContain('返工后')
      expect(reworkSection, `${relPath} rework must interrogate original 2 reviewers first`).toMatch(
        /先质问.*原双审子代理|质问此前通过审查的原双审子代理/,
      )
      expect(reworkSection, `${relPath} rework must forbid spawning new reviewer to replace interrogation`).toMatch(
        /禁止.*新开审查子代理替代质问|严禁.*新开审查子代理替代质问/,
      )
      expect(reworkSection, `${relPath} rework must explicitly forbid casually spawning fresh worker`).toContain(
        '禁止随意新开 fresh',
      )
      expect(reworkSection, `${relPath} rework must route rework back to original owning worker`).toContain(
        '原归属实施子代理',
      )
      expect(reworkSection, `${relPath} rework must require full engineering blueprint and context when spawning fresh worker`).toMatch(
        /完整的?实施工程蓝图[\s\S]{0,60}完整上下文/,
      )
      expect(reworkSection, `${relPath} rework must reference Layer 2 impl-lead/lessons.md`).toContain('.memory/ve/lessons/roles/impl-lead/lessons.md')
    }

    // 2. Audit Team Lead seeds: rework section requires interrogating original 2 reviewers first & forbids spawning replacement reviewers
    for (const relPath of ['01-prompt-spec.md', 'templates/prompt-audit-team.template.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      const reworkIdx = content.indexOf('完结后返工流程')
      expect(reworkIdx, `${relPath} must contain 完结后返工流程 section`).toBeGreaterThan(0)
      const reworkSection = content.slice(reworkIdx)

      expect(reworkSection, `${relPath} rework must interrogate original 2 reviewers first`).toMatch(
        /先质问.*原双审子代理|质问此前通过审查的原双审子代理/,
      )
      expect(reworkSection, `${relPath} rework must forbid spawning replacement reviewers`).toMatch(
        /禁止.*新开审查子代理替代质问|严禁.*新开审查子代理替代质问/,
      )
      expect(reworkSection, `${relPath} rework must reference Layer 2 audit-lead/lessons.md`).toContain('.memory/ve/lessons/roles/audit-lead/lessons.md')
    }

    // 3. Layer 1/2 isolation, cross-role feedback channel, and anti-overreach across core seeds
    for (const relPath of ['00-kickoff.md', '03-lessons.md', '04-compare-backprop.md', 'ARCHIVE.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must document Layer 2 role-autonomous lessons`).toContain('第二层')
      expect(content, `${relPath} must reference .memory/ve/lessons/roles/`).toContain('.memory/ve/lessons/roles/')
      expect(content, `${relPath} must forbid overreaching to modify/delete/archive other roles lessons`).toMatch(
        /严禁.*越权删改/,
      )
      if (relPath !== 'ARCHIVE.md') {
        expect(content, `${relPath} must preserve Layer 1 .memory/ve/lessons/03-lessons.md channel`).toContain('.memory/ve/lessons/03-lessons.md')
      }
    }

    // 4. 6 roles/** seeds: initialized via ensureRepoRoleLessons, two-layer isolation, impl-lead 3 iron laws, and negative sentinels
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v213-roles-'))
    tempDirs.push(roleRepo)
    await ensureRepoRoleLessons(roleRepo)

    const forbiddenRoleSeedTokens = ['oxlint', 'eslint', 'ruff', 'flake8', '/ve revise'] as const
    for (const relPath of ROLE_LESSON_SEED_FILES) {
      const text = await readFile(join(roleRepo, '.memory', 've', 'lessons', relPath), 'utf8')
      expect(text.length, `${relPath} must be non-empty`).toBeGreaterThan(20)
      expect(text, `${relPath} must state Layer 2 physical isolation`).toContain('第二层')
      expect(text, `${relPath} must forbid cross-role overreach`).toMatch(/严禁.*(?:越权删改|删改或归档)/)
      if (relPath.endsWith('/lessons.md')) {
        expect(text, `${relPath} must preserve Layer 1 .memory/ve/lessons/03-lessons.md cross-role feedback channel`).toContain(
          '.memory/ve/lessons/03-lessons.md',
        )
        const role = relPath.slice('roles/'.length, -'/lessons.md'.length)
        const introLine = text.split(/\r?\n/u).find(line => line.startsWith('> **两层隔离与自治权**'))
        expect(introLine, `${relPath} must preserve Layer 1/2 isolation intro line`).toBeDefined()
        const layer1Match = /与第一层（([^）]+)）/u.exec(introLine ?? '')
        expect(layer1Match, `${relPath} intro line must enumerate Layer 1 files`).not.toBeNull()
        const layer1List = layer1Match?.[1] ?? ''
        expect(layer1List, `${relPath} Layer 1 list must include \`ARCHIVE.md\``).toContain('`ARCHIVE.md`')
        expect(layer1List, `${relPath} Layer 1 list must not misclassify CONSTITUTION.md as Layer 1`).not.toContain(
          'CONSTITUTION.md',
        )
        expect(introLine, `${relPath} intro line must declare autonomy over \`roles/${role}/ARCHIVE.md\``).toContain(
          `\`roles/${role}/ARCHIVE.md\``,
        )
      }
      const lower = text.toLowerCase()
      for (const token of forbiddenRoleSeedTokens) {
        expect(lower, `${relPath} must not contain forbidden token ${token}`).not.toContain(token)
      }
    }

    const implLeadLessons = await readFile(join(roleRepo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), 'utf8')
    expect(implLeadLessons).toMatch(/禁止.*自行排查返工根因|严禁.*自行排查返工根因/)
    expect(implLeadLessons).toMatch(/禁止.*自行修改源码|严禁.*自行修改源码|永久只读/)
    expect(implLeadLessons).toContain('CONSTITUTION.md')
    expect(implLeadLessons).toMatch(/原.*实施子代理/)
    expect(implLeadLessons).toMatch(/完整的?实施工程蓝图[\s\S]{0,60}完整上下文/)

    // 5. Repository root README.md / README.zh.md document Layer 1 intact, Layer 2 3 role dirs, anti-overreach, and impl-lead 3 iron laws;
    //    AGENTS.md no longer carries the VE-specific paragraph (budget restored to 2080).
    const currentFileDir = dirname(fileURLToPath(import.meta.url))
    const repoRoot = resolve(currentFileDir, '../../../..')
    const agentsMd = await readFile(join(repoRoot, 'AGENTS.md'), 'utf8')
    const rootReadmeEn = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const rootReadmeZh = await readFile(join(repoRoot, 'README.zh.md'), 'utf8')
    expect(agentsMd).not.toContain('Two-layer VE lessons & Team Lead iron rules')
    expect(agentsMd).not.toContain('.memory/ve/lessons/roles/')

    expect(rootReadmeEn).toContain('.memory/ve/lessons/03-lessons.md')
    expect(rootReadmeEn).toMatch(/Layer 1[\s\S]{0,160}stay intact/)
    expect(rootReadmeEn).toContain('.memory/ve/lessons/roles/')
    expect(rootReadmeEn).toContain('foreman')
    expect(rootReadmeEn).toContain('impl-lead')
    expect(rootReadmeEn).toContain('audit-lead')
    expect(rootReadmeEn).toMatch(/ban on modifying another role's lessons/)
    expect(rootReadmeEn).toContain('never self-diagnose rework root causes')
    expect(rootReadmeEn).toMatch(/permanently read-only on source\/tests|never edit source\/tests/)
    expect(rootReadmeEn).toMatch(/CONSTITUTION\.md`?\s*rule 5/)
    expect(rootReadmeEn).toContain('route rework to the original worker')
    expect(rootReadmeEn).toContain('full design blueprint and context')
    expect(rootReadmeEn).toContain('packages/host/command-ve/README.md')
    expect(rootReadmeEn).toContain('/ve run impl <draft_id>')
    expect(rootReadmeEn).toContain('/ve run audit <draft_id>')
    expect(rootReadmeEn).toContain('--read-only')

    expect(rootReadmeZh).toContain('.memory/ve/lessons/03-lessons.md')
    expect(rootReadmeZh).toContain('.memory/ve/lessons/roles/')
    expect(rootReadmeZh).toContain('foreman')
    expect(rootReadmeZh).toContain('impl-lead')
    expect(rootReadmeZh).toContain('audit-lead')
    expect(rootReadmeZh).toContain('严禁修改他角色的教训')
    expect(rootReadmeZh).toContain('严禁自行排查返工根因')
    expect(rootReadmeZh).toContain('CONSTITUTION.md')
    expect(rootReadmeZh).toContain('packages/host/command-ve/README.zh.md')
    expect(rootReadmeZh).toContain('/ve run impl <draft_id>')
    expect(rootReadmeZh).toContain('/ve run audit <draft_id>')
    expect(rootReadmeZh).toContain('--read-only')

    // 6. Oracle 1 negative sentinels: zero conflicting authorization exceptions for impl-lead across seeds, AGENTS.md, and READMEs
    const readmeEn = await readFile(join(repoRoot, 'packages/host/command-ve/README.md'), 'utf8')
    const readmeZh = await readFile(join(repoRoot, 'packages/host/command-ve/README.zh.md'), 'utf8')
    const conflictPatterns: readonly RegExp[] = [
      /除非[^\n]{0,20}(?:人类|用户)[^\n]{0,12}授权/u,
      /即使获得人类[^\n]{0,12}授权/u,
      /without explicit human authorization/iu,
    ]
    const auditedDocs: readonly [string, string][] = [
      ['02-team-workflow.md', await readFile(join(targetDir, '02-team-workflow.md'), 'utf8')],
      ['templates/team-task-prompt.template.md', await readFile(join(targetDir, 'templates/team-task-prompt.template.md'), 'utf8')],
      ['roles/impl-lead/lessons.md', implLeadLessons],
      ['AGENTS.md', agentsMd],
      ['README.md', rootReadmeEn],
      ['README.zh.md', rootReadmeZh],
      ['packages/host/command-ve/README.md', readmeEn],
      ['packages/host/command-ve/README.zh.md', readmeZh],
    ]
    for (const [label, text] of auditedDocs) {
      for (const pattern of conflictPatterns) {
        expect(text, `${label} must not contain conflicting authorization exception matching ${String(pattern)}`).not.toMatch(pattern)
      }
    }

    // 7. Oracle 4 & Oracle 5 seed alignment: startup read/adoption & owner-partitioned actionable clearance
    const workflowMd = await readFile(join(targetDir, '02-team-workflow.md'), 'utf8')
    expect(workflowMd).toContain('actionable')
    expect(workflowMd).toContain('owner')
    const kickoffMd = await readFile(join(targetDir, '00-kickoff.md'), 'utf8')
    expect(kickoffMd).toContain('actionable')
    const compareMd = await readFile(join(targetDir, '04-compare-backprop.md'), 'utf8')
    expect(compareMd).toContain('actionable')
  })
})

describe('readRoleLessons bounded budget & fail-closed errno handling (Oracle 7)', () => {
  it('enforces default 10240-byte cap, tiny budgets (< footerBytes), and maxBytes: 0 strictly <= maxBytes', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 've-role-lessons-budget-'))
    tempDirs.push(repoDir)
    const roleDir = join(repoDir, '.memory', 've', 'lessons', 'roles', 'impl-lead')
    await mkdir(roleDir, { recursive: true })
    const lessonsPath = join(roleDir, 'lessons.md')
    const largeBody = `# Impl Lead Lessons\n${'A'.repeat(12_000)}\n`
    await writeFile(lessonsPath, largeBody, 'utf8')

    // Default 10240-byte cap includes truncation footer within budget
    const defaultRes = await readRoleLessons(repoDir, 'impl-lead')
    expect(defaultRes.status).toBe('ok')
    if (defaultRes.status === 'ok') {
      expect(defaultRes.truncated).toBe(true)
      expect(Buffer.byteLength(defaultRes.content, 'utf8')).toBeLessThanOrEqual(MAX_ROLE_LESSONS_INJECT_BYTES)
      expect(defaultRes.content).toContain('[Truncated to 10240 bytes')
    }

    // Tiny budget (0 < maxBytes < footerBytes) drops oversized footer and stays strictly <= maxBytes
    const tinyBudget = 16
    const tinyRes = await readRoleLessons(repoDir, 'impl-lead', { maxBytes: tinyBudget })
    expect(tinyRes.status).toBe('ok')
    if (tinyRes.status === 'ok') {
      expect(tinyRes.truncated).toBe(true)
      expect(Buffer.byteLength(tinyRes.content, 'utf8')).toBeLessThanOrEqual(tinyBudget)
      expect(tinyRes.content).not.toContain('[Truncated to')
    }

    // maxBytes: 0 returns empty content with truncated: true for non-empty file
    const zeroRes = await readRoleLessons(repoDir, 'impl-lead', { maxBytes: 0 })
    expect(zeroRes.status).toBe('ok')
    if (zeroRes.status === 'ok') {
      expect(zeroRes.content).toBe('')
      expect(zeroRes.truncated).toBe(true)
      expect(Buffer.byteLength(zeroRes.content, 'utf8')).toBe(0)
    }
  })

  it('truncates multi-byte UTF-8 characters cleanly on character boundaries without replacement characters', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 've-role-lessons-utf8-'))
    tempDirs.push(repoDir)
    const roleDir = join(repoDir, '.memory', 've', 'lessons', 'roles', 'audit-lead')
    await mkdir(roleDir, { recursive: true })
    const lessonsPath = join(roleDir, 'lessons.md')
    // Mix 3-byte CJK and 4-byte emoji characters
    const multiByteBody = '严禁越权🚀'.repeat(200)
    await writeFile(lessonsPath, multiByteBody, 'utf8')

    for (const budget of [5, 7, 10, 13, 180]) {
      const res = await readRoleLessons(repoDir, 'audit-lead', { maxBytes: budget })
      expect(res.status).toBe('ok')
      if (res.status === 'ok') {
        expect(res.truncated).toBe(true)
        expect(Buffer.byteLength(res.content, 'utf8')).toBeLessThanOrEqual(budget)
        expect(res.content).not.toContain('\uFFFD')
      }
    }
  })

  it('fails closed as status unsafe with real errno code on non-ENOENT filesystem errors (EACCES)', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 've-role-lessons-eacces-'))
    tempDirs.push(repoDir)
    const roleDir = join(repoDir, '.memory', 've', 'lessons', 'roles', 'foreman')
    await mkdir(roleDir, { recursive: true })
    const lessonsPath = join(roleDir, 'lessons.md')
    await writeFile(lessonsPath, '# Foreman lessons\n', 'utf8')

    await chmod(lessonsPath, 0o000)
    try {
      const res = await readRoleLessons(repoDir, 'foreman')
      expect(res.status).toBe('unsafe')
      if (res.status === 'unsafe') {
        expect(res.reason).toContain('EACCES')
      }
    } finally {
      await chmod(lessonsPath, 0o644)
    }
  })
})

describe('BUG_REPRO (d)/(e)/(g): inspectRepoLessonsHealth (O_NOFOLLOW/symlink/1 MiB cap) & 2.17.0 seed contracts', () => {
  it('BUG_REPRO (d): inspectRepoLessonsHealth reports healthy/curation/10 KiB/oversized (>1 MiB) and fails closed on symlinks with zero disk writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 've-lessons-health-'))
    tempDirs.push(root)
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'secret.md'), 'SECRET_PAYLOAD', 'utf8')

    // 1. Missing repo .memory/ -> zero disk writes, missing status
    const emptyRepo = join(root, 'empty')
    await mkdir(emptyRepo, { recursive: true })
    const missingReport = await inspectRepoLessonsHealth(emptyRepo, 'foreman')
    expect(missingReport.layer1.status).toBe('missing')
    expect(missingReport.layer1.needsCuration).toBe(false)
    expect(missingReport.layer2?.status).toBe('missing')
    expect(missingReport.layer2?.nearBudget).toBe(false)
    expect(missingReport.layer2?.truncated).toBe(false)
    expect(existsSync(join(emptyRepo, '.memory'))).toBe(false)

    // 2. Exact 4-point byte boundaries: 9215 B (healthy) vs 9216 B (near) vs 10240 B (exact cap, not truncated) vs 10241 B (truncated)
    const repo = join(root, 'repo')
    await mkdir(join(repo, '.memory', 've', 'lessons', 'roles', 'foreman'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead'), { recursive: true })
    await mkdir(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead'), { recursive: true })
    await writeFile(join(repo, '.memory', 've', 'lessons', '03-lessons.md'), '# Lessons\n- repo:L-001 item 1\n- repo:L-002 item 2\n', 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'), 'F'.repeat(ROLE_LESSONS_WARN_BYTES - 1), 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'audit-lead', 'lessons.md'), 'A'.repeat(ROLE_LESSONS_WARN_BYTES), 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), 'I'.repeat(MAX_ROLE_LESSONS_INJECT_BYTES), 'utf8')

    const belowWarn = await inspectRepoLessonsHealth(repo, 'foreman')
    expect(belowWarn.layer1.status).toBe('ok')
    expect(belowWarn.layer1.entryCount).toBe(2)
    expect(belowWarn.layer1.needsCuration).toBe(false)
    expect(belowWarn.layer2?.status).toBe('ok')
    expect(belowWarn.layer2?.totalBytes).toBe(9215)
    expect(belowWarn.layer2?.nearBudget).toBe(false)
    expect(belowWarn.layer2?.truncated).toBe(false)

    const atWarn = await inspectRepoLessonsHealth(repo, 'audit-lead')
    expect(atWarn.layer2?.status).toBe('ok')
    expect(atWarn.layer2?.totalBytes).toBe(9216)
    expect(atWarn.layer2?.nearBudget).toBe(true)
    expect(atWarn.layer2?.truncated).toBe(false)

    const atCap = await inspectRepoLessonsHealth(repo, 'impl-lead')
    expect(atCap.layer2?.status).toBe('ok')
    expect(atCap.layer2?.totalBytes).toBe(10240)
    expect(atCap.layer2?.nearBudget).toBe(true)
    expect(atCap.layer2?.truncated).toBe(false)

    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), 'I'.repeat(MAX_ROLE_LESSONS_INJECT_BYTES + 1), 'utf8')
    const overCap = await inspectRepoLessonsHealth(repo, 'impl-lead')
    expect(overCap.layer2?.status).toBe('ok')
    expect(overCap.layer2?.totalBytes).toBe(10241)
    expect(overCap.layer2?.nearBudget).toBe(true)
    expect(overCap.layer2?.truncated).toBe(true)

    // 3. Oversized (> 1 MiB) safely returns totalBytes + oversized warning without loading full content
    await writeFile(join(repo, '.memory', 've', 'lessons', '03-lessons.md'), 'L'.repeat(MAX_LESSONS_HEALTH_READ_BYTES + 64), 'utf8')
    await writeFile(join(repo, '.memory', 've', 'lessons', 'roles', 'impl-lead', 'lessons.md'), 'M'.repeat(MAX_LESSONS_HEALTH_READ_BYTES + 32), 'utf8')
    const oversized = await inspectRepoLessonsHealth(repo, 'impl-lead')
    expect(oversized.layer1.status).toBe('oversized')
    expect(oversized.layer1.totalBytes).toBe(MAX_LESSONS_HEALTH_READ_BYTES + 64)
    expect(oversized.layer1.entryCount).toBeNull()
    expect(oversized.layer1.needsCuration).toBe(true)
    expect(oversized.layer2?.status).toBe('oversized')
    expect(oversized.layer2?.totalBytes).toBe(MAX_LESSONS_HEALTH_READ_BYTES + 32)
    expect(oversized.layer2?.nearBudget).toBe(true)
    expect(oversized.layer2?.truncated).toBe(true)

    // 4. Symlink leaf & symlink parent directory fail closed as status: 'unsafe'
    const symRepo = join(root, 'sym-repo')
    await mkdir(join(symRepo, '.memory', 've', 'lessons', 'roles', 'foreman'), { recursive: true })
    await symlink(join(outside, 'secret.md'), join(symRepo, '.memory', 've', 'lessons', '03-lessons.md'))
    await symlink(join(outside, 'secret.md'), join(symRepo, '.memory', 've', 'lessons', 'roles', 'foreman', 'lessons.md'))
    const symReport = await inspectRepoLessonsHealth(symRepo, 'foreman')
    expect(symReport.layer1.status).toBe('unsafe')
    expect(symReport.layer1.reason).toContain('Symlink file')
    expect(symReport.layer2?.status).toBe('unsafe')
    expect(symReport.layer2?.reason).toContain('Symlink file')

    const symDirRepo = join(root, 'sym-dir-repo')
    await mkdir(join(symDirRepo, '.memory'), { recursive: true })
    await symlink(outside, join(symDirRepo, '.memory', 've'))
    const symDirReport = await inspectRepoLessonsHealth(symDirRepo, 'impl-lead')
    expect(symDirReport.layer1.status).toBe('unsafe')
    expect(symDirReport.layer1.reason).toContain('Symlink directory')
    expect(symDirReport.layer2?.status).toBe('unsafe')
    expect(symDirReport.layer2?.reason).toContain('Symlink directory')
  })

  it('BUG_REPRO (e)/(g): bundled 2.17.0 seeds lock stage_gates, --max-rounds rules, Gate 3 new-version semantics, 10 KiB archival, and fenced next commands', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-v214-contracts-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    const kickoff = await readFile(join(targetDir, '00-kickoff.md'), 'utf8')
    const spec = await readFile(join(targetDir, '01-prompt-spec.md'), 'utf8')
    const workflow = await readFile(join(targetDir, '02-team-workflow.md'), 'utf8')
    const lessons = await readFile(join(targetDir, '03-lessons.md'), 'utf8')
    const backprop = await readFile(join(targetDir, '04-compare-backprop.md'), 'utf8')
    const taskTemplate = await readFile(join(targetDir, 'templates/team-task-prompt.template.md'), 'utf8')
    const auditTemplate = await readFile(join(targetDir, 'templates/prompt-audit-team.template.md'), 'utf8')

    // Requirement (1): stage_gates / dual_reviews + ve_check_artifacts(run_id, stage)
    expect(workflow).toContain('ve_check_artifacts(run_id, stage)')
    expect(workflow).toContain('stage_gates')
    expect(workflow).toContain('dual_reviews')
    expect(taskTemplate).toContain('ve_check_artifacts(run_id, stage)')
    expect(taskTemplate).toContain('stage_gates')
    expect(taskTemplate).toContain('dual_reviews')

    // Requirement (4): 10 KiB budget archival & lifecycle timing
    for (const [name, text] of [
      ['00-kickoff.md', kickoff],
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['03-lessons.md', lessons],
      ['04-compare-backprop.md', backprop],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
    ] as const) {
      expect(text, `${name} must mention 10 KiB budget`).toContain('10 KiB')
    }

    // Requirement (6): unified fenced next executable commands with explicit session labels
    expect(kickoff).toContain('下一步可执行命令')
    expect(kickoff).toContain('/ve run audit <draft_id> --read-only')
    expect(spec).toContain('下一步可执行命令')
    expect(workflow).toContain('下一步可执行命令')
    expect(auditTemplate).toContain('下一步可执行命令')
    expect(taskTemplate).toContain('下一步可执行命令')

    // Requirement (7): --max-rounds exact cap & revisable non-early FIX_BEFORE_FREEZE
    expect(spec).toContain('`round < max_rounds` 预算内**严禁向用户交回 `FIX_BEFORE_FREEZE`**')
    expect(auditTemplate).toContain('`round < max_rounds` 预算内严禁交回 `FIX_BEFORE_FREEZE`')

    // Requirement (8): Gate 3 historical OPEN/NEEDS_RECONFIRM does not block new draft version
    expect(spec).not.toContain('historical blocking P0/P1 ... is OPEN')
    expect(spec).toContain('旧版本历史 `OPEN` / `NEEDS_RECONFIRM` 绝不阻断新草稿推进或 `/ve freeze`')

    // Stage 3 rework: audit template JSON example includes all 7 batch protocol fields and passes validation
    const jsonBlockMatch = /```json\r?\n([\s\S]*?)\r?\n```/u.exec(auditTemplate)
    expect(jsonBlockMatch, 'prompt-audit-team.template.md must contain a ```json example block').not.toBeNull()
    const parsedExample: unknown = JSON.parse(jsonBlockMatch![1]!)
    const validatedExample = validateExternalReviewRecord(parsedExample, 'prompt-audit-team.template.md')
    expect(validatedExample.ok, validatedExample.ok ? '' : validatedExample.errors.join('; ')).toBe(true)
    const exampleObj = parsedExample as Record<string, unknown>
    for (const field of [
      'audit_batch_id',
      'audit_mode',
      'round',
      'max_rounds',
      'review_kind',
      'stop_reason',
      'is_final_handoff',
    ] as const) {
      expect(auditTemplate, `prompt-audit-team.template.md must document ${field}`).toContain(`\`${field}\``)
      expect(exampleObj[field], `JSON example must populate ${field}`).toBeDefined()
    }
  })
})

function sliceBetween(content: string, startMarker: string, endMarker?: string): string {
  const startIdx = content.indexOf(startMarker)
  expect(startIdx, `missing start marker: ${startMarker}`).toBeGreaterThan(-1)
  if (!endMarker) {
    return content.slice(startIdx)
  }
  const endIdx = content.indexOf(endMarker, startIdx + startMarker.length)
  expect(endIdx, `missing end marker: ${endMarker} after ${startMarker}`).toBeGreaterThan(startIdx)
  return content.slice(startIdx, endIdx)
}

describe('BUG_REPRO (2.17.0): Section-sliced startup lessons gate, Team Lead /tmp/ final report links, and --max-rounds 3 / 2-command audit contract', () => {

  it('BUG_REPRO (Oracle 2): all 10 seeds/templates enforce startup mandatory lessons pre-digestion, remove deferred phrasing, and preserve two-layer isolation', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-v215-oracle2-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v215-oracle2-roles-'))
    tempDirs.push(targetDir, roleRepo)

    const report = await ensureSeeds(targetDir)
    expect(report.seedVersion).toBe('2.38.0')
    await ensureRepoRoleLessons(roleRepo)

    const kickoff = await readFile(join(targetDir, '00-kickoff.md'), 'utf8')
    const spec = await readFile(join(targetDir, '01-prompt-spec.md'), 'utf8')
    const workflow = await readFile(join(targetDir, '02-team-workflow.md'), 'utf8')
    const lessons = await readFile(join(targetDir, '03-lessons.md'), 'utf8')
    const backprop = await readFile(join(targetDir, '04-compare-backprop.md'), 'utf8')
    const taskTemplate = await readFile(join(targetDir, 'templates/team-task-prompt.template.md'), 'utf8')
    const auditTemplate = await readFile(join(targetDir, 'templates/prompt-audit-team.template.md'), 'utf8')
    const foremanLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/foreman/lessons.md'), 'utf8')
    const implLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/impl-lead/lessons.md'), 'utf8')
    const auditLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/audit-lead/lessons.md'), 'utf8')

    // 1. All 10 seeds/templates eliminate deferred phrasing and preserve two-layer isolation & cross-role read-only redline
    const tenSeeds: readonly [string, string][] = [
      ['00-kickoff.md', kickoff],
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['03-lessons.md', lessons],
      ['04-compare-backprop.md', backprop],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['roles/foreman/lessons.md', foremanLessons],
      ['roles/impl-lead/lessons.md', implLessons],
      ['roles/audit-lead/lessons.md', auditLessons],
    ]
    const forbiddenDeferredPhrases = ['按需消化', '收口前再精简', '`/ve freeze` 前自检', '/ve freeze 前自检'] as const
    for (const [name, content] of tenSeeds) {
      for (const phrase of forbiddenDeferredPhrases) {
        expect(content, `${name} must eliminate deferred phrasing "${phrase}"`).not.toContain(phrase)
      }
      expect(content, `${name} must preserve Layer 2 role lessons isolation`).toContain('第二层')
      expect(content, `${name} must preserve cross-role anti-overreach redline`).toMatch(/严禁[\s\S]{0,30}(?:越权删改|删改或归档)/u)
    }

    // 2. Targeted section slices verify startup mandatory pre-digestion (preventing whole-file toContain escape)
    const kickoffGovernance = sliceBetween(kickoff, '7. **两层本仓 Lessons 治理')
    expect(kickoffGovernance).toContain('启动期强制前置消化')
    expect(kickoffGovernance).toContain('启动期即强制先自检并前置消化治理')
    expect(kickoffGovernance).toContain('ve_check_artifacts')

    const specAuditWhitelist = sliceBetween(spec, '**Audit Team Lead 精确白名单写权限', '**`wait_agent` 强制等待硬约束**')
    expect(specAuditWhitelist).toContain('外部审查开工前必须强制先自检并前置消化治理自有 `.memory/ve/lessons/roles/audit-lead/lessons.md`')
    const specForemanTier3 = sliceBetween(spec, '**第三层（VE 协议已授权包工头自主维护的本仓治理范围）**', '7. **长 `/ve task` 命令')
    expect(specForemanTier3).toContain('启动期强制前置消化')

    const workflowStage0 = sliceBetween(workflow, '1. **阶段 0.0 Preflight', '2. **子代理角色边界')
    expect(workflowStage0).toContain('启动期强制前置消化第二层角色 Lessons')
    expect(workflowStage0).toContain('必须强制先自检并前置消化治理')
    const workflowStage6A = sliceBetween(workflow, '7. **阶段 6A 两层 Lessons 治理', '8. **实施 Team Lead 结项后返工流程')
    expect(workflowStage6A).toContain('启动期（阶段 0.0 Preflight 后进入正文前）强制先自检并前置消化治理自有 `lessons.md`')

    const lessonsLayer1 = sliceBetween(lessons, '**第一层 — 反向传播 Lessons 层', '**第二层 — 角色自治 Lessons 层')
    expect(lessonsLayer1).toContain('启动期强制前置消化')
    const lessonsLayer2 = sliceBetween(lessons, '**第二层 — 角色自治 Lessons 层')
    expect(lessonsLayer2).toContain('启动期即强制先自检并前置消化治理自有 `lessons.md`')

    const backpropItem2 = sliceBetween(backprop, '2. 阶段 6A 规则正文', '3. 全局 `$VEH_HOME/ve/03-lessons.stats.json`')
    expect(backpropItem2).toContain('启动期（阶段 0.0 Preflight 后进入正文前）强制先自检并前置消化治理自有 `lessons.md`')
    expect(backpropItem2).toContain('`/ve task` / `/ve resume` 启动后强制前置消化')

    const taskStage0 = sliceBetween(taskTemplate, '#### 阶段 0：', '#### 阶段 1–2：')
    expect(taskStage0).toContain('启动期强制前置消化第二层角色 Lessons')
    expect(taskStage0).toContain('强制先自检并前置消化治理')
    const taskStage6A = sliceBetween(taskTemplate, '#### 阶段 6A', '#### 阶段 6B')
    expect(taskStage6A).toContain('启动期（阶段 0.0 Preflight 后进入正文前）即须强制先自检并前置消化治理自有 `lessons.md`')

    const auditRule5 = sliceBetween(auditTemplate, '5. **启动期强制前置消化第二层角色 Lessons**', '### 2. 并行独立双审分工')
    expect(auditRule5).toContain('外部审查开工前**必须强制先自检并前置消化治理**本角色专属第二层 `.memory/ve/lessons/roles/audit-lead/lessons.md`')
    const auditClosure = sliceBetween(auditTemplate, '4. **常规外审收口', '### 4. 完结后返工流程')
    expect(auditClosure).toContain('已在审查开工前完成前置自检消化')

    expect(foremanLessons).toContain('启动期 Lessons 强制前置消化')
    expect(implLessons).toContain('阶段 0.0 Preflight 后进入正文前，必须强制先自检并前置消化治理本文件')
    expect(auditLessons).toContain('外部审查开工前必须强制先自检并前置消化治理本文件')
  })

  it('BUG_REPRO (Oracle 3): Team Lead final response work reports require /tmp/ .md mirror and clickable local path link (forbidding file://)', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-v215-oracle3-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v215-oracle3-roles-'))
    tempDirs.push(targetDir, roleRepo)

    await ensureSeeds(targetDir)
    await ensureRepoRoleLessons(roleRepo)

    const spec = await readFile(join(targetDir, '01-prompt-spec.md'), 'utf8')
    const workflow = await readFile(join(targetDir, '02-team-workflow.md'), 'utf8')
    const backprop = await readFile(join(targetDir, '04-compare-backprop.md'), 'utf8')
    const taskTemplate = await readFile(join(targetDir, 'templates/team-task-prompt.template.md'), 'utf8')
    const auditTemplate = await readFile(join(targetDir, 'templates/prompt-audit-team.template.md'), 'utf8')
    const implLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/impl-lead/lessons.md'), 'utf8')
    const auditLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/audit-lead/lessons.md'), 'utf8')

    const assertTmpFinalReportContract = (label: string, slice: string): void => {
      expect(slice, `${label} must require writing final response work report to /tmp/ .md`).toContain('/tmp/')
      expect(slice, `${label} must specify .md report file`).toContain('.md')
      expect(slice, `${label} must require clickable local file path link`).toMatch(/可点击[\s\S]{0,16}路径链接/u)
      expect(slice, `${label} must explicitly forbid file:// protocol`).toContain('严禁使用 `file://`')
    }

    // 01-prompt-spec.md: read-only closure, revisable final closure, rework closure, and item 7
    assertTmpFinalReportContract('01-prompt-spec.md read-only closure', sliceBetween(spec, '**`--read-only` 只读外审落盘后的强制同源校验', '**默认可修订外审更新草稿后的强制门禁自检（分阶段门禁标准）**'))
    assertTmpFinalReportContract('01-prompt-spec.md revisable final closure', sliceBetween(spec, '**最终收口**', '**人类专属裁决'))
    assertTmpFinalReportContract('01-prompt-spec.md rework closure', sliceBetween(spec, '**Audit Team Lead 完结后返工流程', '5. **`/ve freeze <draft_id>`'))
    assertTmpFinalReportContract('01-prompt-spec.md item 7', sliceBetween(spec, '7. **长 `/ve task` 命令与 Team Lead 最终作业报告同步落盘 `/tmp/`**', '8. **DoD 与静态检查'))

    // 02-team-workflow.md: Stage 6B and post-finalize rework
    assertTmpFinalReportContract('02-team-workflow.md Stage 6B', sliceBetween(workflow, '**阶段 6B 结项回复正文的 `/tmp/` 报告同步', '8. **实施 Team Lead 结项后返工流程'))
    assertTmpFinalReportContract('02-team-workflow.md rework', sliceBetween(workflow, '8. **实施 Team Lead 结项后返工流程'))

    // 04-compare-backprop.md: Stage 6B Team Lead closure
    assertTmpFinalReportContract('04-compare-backprop.md Stage 6B', sliceBetween(backprop, '**阶段 6B Team Lead 结项回复**'))

    // templates/team-task-prompt.template.md: Stage 6B slice & rework slice (zero unresolved placeholders preserved)
    const taskStage6B = sliceBetween(taskTemplate, '#### 阶段 6B', '#### 结项后返工流程')
    const taskRework = sliceBetween(taskTemplate, '#### 结项后返工流程', '## 二、本版 Prompt 设计要点摘要')
    assertTmpFinalReportContract('team-task-prompt.template.md Stage 6B', taskStage6B)
    assertTmpFinalReportContract('team-task-prompt.template.md rework', taskRework)
    expect(findUnresolvedPlaceholders(taskStage6B)).toEqual([])
    expect(findUnresolvedPlaceholders(taskRework)).toEqual([])

    // templates/prompt-audit-team.template.md: regular closure slice & rework slice
    assertTmpFinalReportContract('prompt-audit-team.template.md regular closure', sliceBetween(auditTemplate, '4. **常规外审收口', '### 4. 完结后返工流程'))
    assertTmpFinalReportContract('prompt-audit-team.template.md rework', sliceBetween(auditTemplate, '### 4. 完结后返工流程'))

    // roles/{impl-lead,audit-lead}/lessons.md
    assertTmpFinalReportContract('roles/impl-lead/lessons.md', implLessons)
    assertTmpFinalReportContract('roles/audit-lead/lessons.md', auditLessons)
  })

  it('BUG_REPRO (Oracle 5): seeds lock --max-rounds default 3 and 2 explicit audit commands without stale default 5', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-v215-oracle5-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v215-oracle5-roles-'))
    tempDirs.push(targetDir, roleRepo)

    await ensureSeeds(targetDir)
    await ensureRepoRoleLessons(roleRepo)

    const kickoff = await readFile(join(targetDir, '00-kickoff.md'), 'utf8')
    const spec = await readFile(join(targetDir, '01-prompt-spec.md'), 'utf8')
    const auditTemplate = await readFile(join(targetDir, 'templates/prompt-audit-team.template.md'), 'utf8')
    const foremanLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/foreman/lessons.md'), 'utf8')
    const auditLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/audit-lead/lessons.md'), 'utf8')

    for (const [name, content] of [
      ['00-kickoff.md', kickoff],
      ['01-prompt-spec.md', spec],
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['roles/foreman/lessons.md', foremanLessons],
      ['roles/audit-lead/lessons.md', auditLessons],
    ] as const) {
      expect(content, `${name} must include explicit --max-rounds 3 command`).toContain('/ve run audit <draft_id> --max-rounds 3')
      expect(content, `${name} must include explicit --read-only command`).toContain('/ve run audit <draft_id> --read-only')
      expect(content, `${name} must not retain stale --max-rounds 5 default`).not.toContain('--max-rounds 5')
      expect(content, `${name} must not retain stale default 5 wording`).not.toMatch(/`--max-rounds`\s*默认\s*`?5`?/u)
    }

    expect(spec).toContain('`--max-rounds` 默认 `3`')
    expect(auditTemplate).toContain('`--max-rounds` 默认 `3`')
    expect(auditLessons).toContain('默认 `3` 轮')
  })
})

describe('BUG_REPRO (2.17.0): Milestone A <= 3 rounds cap, Worker economy, Audit baseline pre-check closure, Foreman/Lead redlines, and < 9216 B role lessons budget', () => {
  it('BUG_REPRO: enforces < 9216 B byte budget across all 3 bundled roles/*/lessons.md and verifies 2.15.0 -> 2.17.0 lossless seed upgrade', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v216-budget-'))
    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v216-upgrade-'))
    tempDirs.push(roleRepo, upgradeDir)

    await ensureRepoRoleLessons(roleRepo)
    for (const role of ROLE_LESSON_ROLES) {
      const content = await readFile(join(roleRepo, '.memory/ve/lessons/roles', role, 'lessons.md'), 'utf8')
      const bytes = Buffer.byteLength(content, 'utf8')
      expect(bytes, `bundled roles/${role}/lessons.md (${bytes} B) must stay strictly < ${ROLE_LESSONS_WARN_BYTES} B`).toBeLessThan(ROLE_LESSONS_WARN_BYTES)
    }

    // 2.15.0 -> 2.17.0 lossless upgrade: unmodified upgrades in place; user-edited + CONSTITUTION preserved via sidecars
    const baseline = await ensureSeeds(upgradeDir, { seedVersion: '2.15.0' })
    expect(baseline.seedVersion).toBe('2.15.0')
    await writeFile(join(upgradeDir, '02-team-workflow.md'), '# Simulated unmodified 2.15.0 workflow\n', 'utf8')
    const oldWorkflowHash = sha256Hex('# Simulated unmodified 2.15.0 workflow\n')
    const oldMeta = await readSeedMeta(upgradeDir)
    expect(oldMeta).not.toBeNull()
    if (oldMeta !== null) {
      await writeFile(
        join(upgradeDir, 'meta.json'),
        `${JSON.stringify({ ...oldMeta, files: { ...oldMeta.files, '02-team-workflow.md': oldWorkflowHash } }, null, 2)}\n`,
        'utf8',
      )
    }
    const customKickoff = '# Custom user kickoff preserved across 2.15.0 -> 2.17.0\n'
    const customConstitution = '# Custom user constitution preserved across 2.15.0 -> 2.17.0\n'
    await writeFile(join(upgradeDir, '00-kickoff.md'), customKickoff, 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), customConstitution, 'utf8')

    const upgraded = await ensureSeeds(upgradeDir)
    expect(upgraded.seedVersion).toBe('2.38.0')
    expect(upgraded.actions['02-team-workflow.md']).toBe('upgraded')
    expect(upgraded.actions['00-kickoff.md']).toBe('sidecar')
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(upgraded.sidecars).toContain('00-kickoff.seed-v2.38.0.md')
    expect(upgraded.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    expect(await readFile(join(upgradeDir, '00-kickoff.md'), 'utf8')).toBe(customKickoff)
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
  })

  it('BUG_REPRO (Oracle 1, 5, 8, 9, 10): section-sliced seed contracts lock Milestone A 3-round cap, Worker economy, Audit baseline pre-check closure, Foreman redlines, and Lead no-self-investigation', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-v216-slices-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v216-slices-roles-'))
    tempDirs.push(targetDir, roleRepo)

    await ensureSeeds(targetDir)
    await ensureRepoRoleLessons(roleRepo)

    const kickoff = await readFile(join(targetDir, '00-kickoff.md'), 'utf8')
    const spec = await readFile(join(targetDir, '01-prompt-spec.md'), 'utf8')
    const workflow = await readFile(join(targetDir, '02-team-workflow.md'), 'utf8')
    const taskTemplate = await readFile(join(targetDir, 'templates/team-task-prompt.template.md'), 'utf8')
    const auditTemplate = await readFile(join(targetDir, 'templates/prompt-audit-team.template.md'), 'utf8')
    const foremanLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/foreman/lessons.md'), 'utf8')
    const implLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/impl-lead/lessons.md'), 'utf8')
    const auditLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/audit-lead/lessons.md'), 'utf8')

    // Oracle 1 & 5: 02-team-workflow.md Milestone A cap (<= 3 rounds, no over-limit HUMAN_DECISION_REQUIRED halt) & Worker economy
    const workflowMaCap = sliceBetween(workflow, '**里程碑 A 与后续阶段轮次上限区分', '**子代理角色边界（严禁混用）**')
    expect(workflowMaCap).toContain('≤ 3 轮')
    expect(workflowMaCap).toContain('严禁执行第 4 轮')
    expect(workflowMaCap).not.toContain('超限停机标 `HUMAN_DECISION_REQUIRED`')
    expect(workflowMaCap).toContain('Worker 数量最小化、时间利用最大化')
    expect(workflowMaCap).toContain('强依赖、小范围或简单任务仍然必须用同一个 Worker、不能强拆')
    expect(workflowMaCap).not.toContain('前置到常规阶段 2/3/5')

    const taskStage12 = sliceBetween(taskTemplate, '#### 阶段 1–2：', '#### 阶段 3：')
    expect(taskStage12).toContain('总上限固定 **≤ 3 轮**')
    expect(taskStage12).toContain('严禁执行第 4 轮')
    expect(taskStage12).not.toContain('超限停机标 `HUMAN_DECISION_REQUIRED`')
    expect(taskStage12).toContain('Worker 数量最小化、时间利用最大化')
    expect(taskStage12).toContain('强依赖、小范围或简单任务仍然必须用同一个 Worker、不能强拆')
    expect(taskStage12).not.toContain('前置到常规阶段 2/3/5')

    // Oracle 8: Audit baseline pre-check, NOT_RUN_SIDE_EFFECT, immediate disclosure, and mode-specific closure
    const specAuditSection = sliceBetween(spec, '**禁止不调用子代理自行排查根因', '**全新互斥双盲审纪律')
    expect(specAuditSection).toContain('严禁 Audit Team Lead 不调用子代理自行排查根因')
    expect(specAuditSection).toContain('NOT_RUN_SIDE_EFFECT')
    expect(specAuditSection).toContain('默认可修订模式严禁写入 `state.json -> open_blockers` 或停机询问用户')
    expect(specAuditSection).toContain('read_only_report')

    const auditRuleSection = sliceBetween(auditTemplate, '**`wait_agent` 强制等待、禁止自查根因与只读边界**', '**全新互斥双盲审纪律')
    expect(auditRuleSection).toContain('严禁 Audit Team Lead 不调用子代理自行排查根因')
    expect(auditRuleSection).toContain('NOT_RUN_SIDE_EFFECT')
    expect(auditRuleSection).toContain('默认可修订模式严禁写入 `state.json -> open_blockers` 或停机询问用户')
    expect(auditRuleSection).toContain('read_only_report')

    // Oracle 9: Foreman 2 new redlines (no self root-cause/solution in draft + zero edits to Audit-confirmed body)
    const kickoffRedlines = sliceBetween(kickoff, '**包工头硬红线（严禁触碰）**', '**三层写权限分层')
    expect(kickoffRedlines).toContain('不得自查根因或将自己的方案写进草稿')
    expect(kickoffRedlines).toContain('不得改变 Audit Team / 外审已确认的全部草稿正文来生成新的草稿')
    expect(kickoffRedlines).toContain('零删改既有已审定条款')
    expect(foremanLessons).toContain('不得自查根因或将自己的方案写进草稿')
    expect(foremanLessons).toContain('零删改既有已审定条款')

    // Oracle 10: All Team Leads forbidden from self-investigating root causes without delegating to subagents across all phases
    const workflowLeadRedlines = sliceBetween(workflow, '**实施 Team Lead 四条硬红线**', '**`wait_agent` 强制等待硬约束**')
    expect(workflowLeadRedlines).toContain('严禁实施 Team Lead 不调用子代理自行排查根因（覆盖全部常规阶段与返工阶段')
    expect(taskTemplate).toContain('严禁实施 Team Lead 不调用子代理自行排查根因（覆盖全部常规阶段与返工阶段')
    expect(implLessons).toContain('严禁不调用子代理自行排查根因（覆盖常规与返工全阶段）')
    expect(auditLessons).toContain('严禁不调用子代理自行排查根因（覆盖常规与返工全阶段）')
    expect(auditLessons).toContain('NOT_RUN_SIDE_EFFECT')
  })
})

describe('BUG_REPRO (2.17.0): Foreman standalone fenced /ve run impl seed contracts & 2.16.0 -> 2.17.0 lossless upgrade', () => {
  it('enforces 2.17.0 standalone fenced /ve freeze + /ve run impl guidance, < 9216 B foreman lessons budget, and 2.16.0 -> 2.17.0 lossless upgrade', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v217-upgrade-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v217-roles-'))
    tempDirs.push(upgradeDir, roleRepo)

    // 1. 2.16.0 -> 2.17.0 lossless upgrade: unmodified 00-kickoff.md upgrades in place;
    //    user-edited 01-prompt-spec.md & CONSTITUTION.md preserved with .seed-v2.38.0.md sidecars
    const baseline = await ensureSeeds(upgradeDir, { seedVersion: '2.16.0' })
    expect(baseline.seedVersion).toBe('2.16.0')
    const oldKickoffV216 = '# Simulated unmodified 2.16.0 kickoff\n'
    await writeFile(join(upgradeDir, '00-kickoff.md'), oldKickoffV216, 'utf8')
    const oldMeta = await readSeedMeta(upgradeDir)
    expect(oldMeta).not.toBeNull()
    if (oldMeta !== null) {
      await writeFile(
        join(upgradeDir, 'meta.json'),
        `${JSON.stringify({ ...oldMeta, files: { ...oldMeta.files, '00-kickoff.md': sha256Hex(oldKickoffV216) } }, null, 2)}\n`,
        'utf8',
      )
    }
    const customSpec = '# Custom user prompt-spec preserved across 2.16.0 -> 2.17.0\n'
    const customConstitution = '# Custom constitution preserved across 2.16.0 -> 2.17.0\n'
    await writeFile(join(upgradeDir, '01-prompt-spec.md'), customSpec, 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), customConstitution, 'utf8')

    const upgraded = await ensureSeeds(upgradeDir)
    expect(upgraded.seedVersion).toBe('2.38.0')
    expect(upgraded.actions['00-kickoff.md']).toBe('upgraded')
    expect(upgraded.actions['01-prompt-spec.md']).toBe('sidecar')
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(upgraded.sidecars).toContain('01-prompt-spec.seed-v2.38.0.md')
    expect(upgraded.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    expect(await readFile(join(upgradeDir, '01-prompt-spec.md'), 'utf8')).toBe(customSpec)
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)

    const upgradedKickoff = await readFile(join(upgradeDir, '00-kickoff.md'), 'utf8')
    const sidecarSpec = await readFile(join(upgradeDir, '01-prompt-spec.seed-v2.38.0.md'), 'utf8')

    // 2. All three foreman-facing seed files require standalone fenced blocks for /ve freeze & /ve run impl
    await ensureRepoRoleLessons(roleRepo)
    const foremanLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/foreman/lessons.md'), 'utf8')
    expect(Buffer.byteLength(foremanLessons, 'utf8')).toBeLessThan(ROLE_LESSONS_WARN_BYTES)

    for (const [name, content] of [
      ['00-kickoff.md', upgradedKickoff],
      ['01-prompt-spec.md', sidecarSpec],
      ['roles/foreman/lessons.md', foremanLessons],
    ] as const) {
      expect(content, `${name} must mention /ve freeze <draft_id>`).toContain('/ve freeze <draft_id>')
      expect(content, `${name} must mention /ve run impl <draft_id>`).toContain('/ve run impl <draft_id>')
      expect(content, `${name} must require standalone fenced code blocks`).toContain('独立围栏代码块')
    }
  })
})

describe('BUG_REPRO & DOC_AND_SEED_SENTINEL (2.19.0): BASIS_STALE auto-rebase, Audit READY commands, wait_agent <= 45_000 ms loop, Stage 4 unfixed P2 report, and 2.17.0 -> 2.19.0 lossless upgrade', () => {
  it('enforces 2.19.0 Oracles 1-5 across all seeds, templates, role lessons (< 9216 B), and lossless 2.17.0 -> 2.19.0 upgrade', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v218-upgrade-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v218-roles-'))
    tempDirs.push(upgradeDir, roleRepo)

    // 1. 2.17.0 -> 2.19.0 lossless upgrade
    const baseline = await ensureSeeds(upgradeDir, { seedVersion: '2.17.0' })
    expect(baseline.seedVersion).toBe('2.17.0')
    const oldBackpropV217 = '# Simulated unmodified 2.17.0 backprop\n'
    await writeFile(join(upgradeDir, '04-compare-backprop.md'), oldBackpropV217, 'utf8')
    const oldMeta = await readSeedMeta(upgradeDir)
    expect(oldMeta).not.toBeNull()
    if (oldMeta !== null) {
      await writeFile(
        join(upgradeDir, 'meta.json'),
        `${JSON.stringify({ ...oldMeta, files: { ...oldMeta.files, '04-compare-backprop.md': sha256Hex(oldBackpropV217) } }, null, 2)}\n`,
        'utf8',
      )
    }
    const customWorkflow = '# Custom workflow preserved across 2.17.0 -> 2.19.0\n'
    const customConstitution = '# Custom constitution preserved across 2.17.0 -> 2.19.0\n'
    await writeFile(join(upgradeDir, '02-team-workflow.md'), customWorkflow, 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), customConstitution, 'utf8')

    const upgraded = await ensureSeeds(upgradeDir)
    expect(upgraded.seedVersion).toBe('2.38.0')
    expect(upgraded.actions['04-compare-backprop.md']).toBe('upgraded')
    expect(upgraded.actions['02-team-workflow.md']).toBe('sidecar')
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(upgraded.sidecars).toContain('02-team-workflow.seed-v2.38.0.md')
    expect(upgraded.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    expect(await readFile(join(upgradeDir, '02-team-workflow.md'), 'utf8')).toBe(customWorkflow)
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)

    // 2. Role lessons byte budget (< 9216 B)
    await ensureRepoRoleLessons(roleRepo)
    for (const role of ROLE_LESSON_ROLES) {
      const content = await readFile(join(roleRepo, '.memory/ve/lessons/roles', role, 'lessons.md'), 'utf8')
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(ROLE_LESSONS_WARN_BYTES)
    }

    const kickoff = await readFile(join(upgradeDir, '00-kickoff.md'), 'utf8')
    const spec = await readFile(join(upgradeDir, '01-prompt-spec.md'), 'utf8')
    const workflow = await readFile(join(upgradeDir, '02-team-workflow.seed-v2.38.0.md'), 'utf8')
    const backprop = await readFile(join(upgradeDir, '04-compare-backprop.md'), 'utf8')
    const taskTemplate = await readFile(join(upgradeDir, 'templates/team-task-prompt.template.md'), 'utf8')
    const auditTemplate = await readFile(join(upgradeDir, 'templates/prompt-audit-team.template.md'), 'utf8')
    const compareTemplate = await readFile(join(upgradeDir, 'templates/compare-team-vs-degraded.template.md'), 'utf8')
    const foremanLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/foreman/lessons.md'), 'utf8')
    const auditLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/audit-lead/lessons.md'), 'utf8')
    const implLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/impl-lead/lessons.md'), 'utf8')

    // Oracle 1: BASIS_STALE auto-rebase without asking user
    for (const [name, content] of [
      ['00-kickoff.md', kickoff],
      ['01-prompt-spec.md', spec],
      ['roles/foreman/lessons.md', foremanLessons],
    ] as const) {
      expect(content, `${name} must mention BASIS_STALE`).toContain('BASIS_STALE')
      expect(content, `${name} must mention §2–§4 rebase`).toContain('§2–§4')
    }

    // Oracle 2: Audit READY /ve freeze + /ve run impl while retaining --max-rounds 3 & --read-only
    for (const [name, content] of [
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['roles/audit-lead/lessons.md', auditLessons],
    ] as const) {
      expect(content, `${name} must include /ve freeze <draft_id>`).toContain('/ve freeze <draft_id>')
      expect(content, `${name} must include /ve run impl <draft_id>`).toContain('/ve run impl <draft_id>')
      expect(content, `${name} must retain --max-rounds 3`).toContain('/ve run audit <draft_id> --max-rounds 3')
      expect(content, `${name} must retain --read-only`).toContain('/ve run audit <draft_id> --read-only')
    }

    // Oracle 3: wait_agent <= 45_000 ms + continuous loop across all Lead seeds/templates/lessons + degraded-solo disable preserved
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['04-compare-backprop.md', backprop],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['templates/compare-team-vs-degraded.template.md', compareTemplate],
      ['roles/audit-lead/lessons.md', auditLessons],
      ['roles/impl-lead/lessons.md', implLessons],
    ] as const) {
      expect(content, `${name} must enforce <= 45_000 ms`).toContain('<= 45_000')
      expect(content, `${name} must require looping on { timedOut: true }`).toContain('{ timedOut: true }')
    }
    expect(taskTemplate).toContain('显式禁用 `subagent`、`subagent_fork`、`workflow`、`team_task_*`、`send_message`、`wait_agent`')

    // Oracle 4: Stage 4 ADOPT_A / ADOPT_B confirmed unfixed P2 mandatory record & Stage 6B user report
    for (const [name, content] of [
      ['02-team-workflow.md', workflow],
      ['04-compare-backprop.md', backprop],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/compare-team-vs-degraded.template.md', compareTemplate],
      ['roles/impl-lead/lessons.md', implLessons],
    ] as const) {
      expect(content, `${name} must mention ADOPT_A`).toContain('ADOPT_A')
      expect(content, `${name} must mention ADOPT_B`).toContain('ADOPT_B')
      expect(content, `${name} must mention 04_compare_team_vs_degraded.md`).toContain('04_compare_team_vs_degraded.md')
    }
  })
})

describe('BUG_REPRO & DOC_AND_SEED_SENTINEL (2.19.0): terminal-round recheck READY closure (terminal_round_recheck_closed), mandatory /ve freeze + /ve run impl commands, and 2.18.0 -> 2.19.0 lossless upgrade', () => {
  it('enforces 2.19.0 terminal-round recheck closure across seeds, templates, role lessons (< 9216 B), bilingual READMEs, and lossless 2.18.0 -> 2.19.0 upgrade', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v219-upgrade-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v219-roles-'))
    tempDirs.push(upgradeDir, roleRepo)

    // 1. 2.18.0 -> 2.19.0 lossless upgrade
    const baseline = await ensureSeeds(upgradeDir, { seedVersion: '2.18.0' })
    expect(baseline.seedVersion).toBe('2.18.0')
    const oldPromptSpecV218 = '# Simulated unmodified 2.18.0 prompt spec\n'
    await writeFile(join(upgradeDir, '01-prompt-spec.md'), oldPromptSpecV218, 'utf8')
    const oldMeta = await readSeedMeta(upgradeDir)
    expect(oldMeta).not.toBeNull()
    if (oldMeta !== null) {
      await writeFile(
        join(upgradeDir, 'meta.json'),
        `${JSON.stringify({ ...oldMeta, files: { ...oldMeta.files, '01-prompt-spec.md': sha256Hex(oldPromptSpecV218) } }, null, 2)}\n`,
        'utf8',
      )
    }
    const customAuditTemplate = '# Custom audit template preserved across 2.18.0 -> 2.19.0\n'
    const customConstitution = '# Custom constitution preserved across 2.18.0 -> 2.19.0\n'
    await writeFile(join(upgradeDir, 'templates/prompt-audit-team.template.md'), customAuditTemplate, 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), customConstitution, 'utf8')

    const upgraded = await ensureSeeds(upgradeDir)
    expect(upgraded.seedVersion).toBe('2.38.0')
    expect(upgraded.actions['01-prompt-spec.md']).toBe('upgraded')
    expect(upgraded.actions['templates/prompt-audit-team.template.md']).toBe('sidecar')
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(upgraded.sidecars).toContain('templates/prompt-audit-team.template.seed-v2.38.0.md')
    expect(upgraded.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    expect(await readFile(join(upgradeDir, 'templates/prompt-audit-team.template.md'), 'utf8')).toBe(customAuditTemplate)
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)

    // 2. Role lessons byte budget (< 9216 B)
    await ensureRepoRoleLessons(roleRepo)
    for (const role of ROLE_LESSON_ROLES) {
      const content = await readFile(join(roleRepo, '.memory/ve/lessons/roles', role, 'lessons.md'), 'utf8')
      expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(ROLE_LESSONS_WARN_BYTES)
    }

    // 3. Cross-chain SSOT check: seeds, templates, role lessons, and root/package bilingual READMEs
    const spec = await readFile(join(upgradeDir, '01-prompt-spec.md'), 'utf8')
    const auditTemplate = await readFile(join(upgradeDir, 'templates/prompt-audit-team.template.seed-v2.38.0.md'), 'utf8')
    const auditLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/audit-lead/lessons.md'), 'utf8')
    const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const repoRoot = resolve(pkgRoot, '../../..')
    const pkgReadmeEn = await readFile(join(pkgRoot, 'README.md'), 'utf8')
    const pkgReadmeZh = await readFile(join(pkgRoot, 'README.zh.md'), 'utf8')
    const rootReadmeEn = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const rootReadmeZh = await readFile(join(repoRoot, 'README.zh.md'), 'utf8')

    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['roles/audit-lead/lessons.md', auditLessons],
      ['packages/host/command-ve/README.md', pkgReadmeEn],
      ['packages/host/command-ve/README.zh.md', pkgReadmeZh],
      ['README.md', rootReadmeEn],
      ['README.zh.md', rootReadmeZh],
    ] as const) {
      expect(content, `${name} must declare terminal_round_recheck_closed`).toContain('terminal_round_recheck_closed')
      expect(content, `${name} must require /ve freeze <draft_id>`).toContain('/ve freeze <draft_id>')
      expect(content, `${name} must require /ve run impl <draft_id>`).toContain('/ve run impl <draft_id>')
    }
  })
})

describe('BUG_REPRO & PRESERVATION & DOC_AND_SEED_SENTINEL (2.20.0): remove misleading regular stages 2/3/5 parenthetical while preserving Worker economy, post-finalize rework Worker reuse, and 2.19.0 -> 2.20.0 lossless upgrade', () => {
  it('enforces 2.20.0 zero residual parenthetical across seeds, templates, impl-lead lessons (< 9216 B), bilingual package READMEs, and lossless 2.19.0 -> 2.20.0 upgrade', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v220-upgrade-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v220-roles-'))
    tempDirs.push(upgradeDir, roleRepo)

    // 1. 2.19.0 -> 2.20.0 lossless upgrade: unmodified 02-team-workflow.md upgrades in place;
    //    user-edited templates/team-task-prompt.template.md & CONSTITUTION.md preserved with .seed-v2.38.0.md sidecars
    const baseline = await ensureSeeds(upgradeDir, { seedVersion: '2.19.0' })
    expect(baseline.seedVersion).toBe('2.19.0')
    const oldWorkflowV219 = '# Simulated unmodified 2.19.0 team workflow\n'
    await writeFile(join(upgradeDir, '02-team-workflow.md'), oldWorkflowV219, 'utf8')
    const oldMeta = await readSeedMeta(upgradeDir)
    expect(oldMeta).not.toBeNull()
    if (oldMeta !== null) {
      await writeFile(
        join(upgradeDir, 'meta.json'),
        `${JSON.stringify({ ...oldMeta, files: { ...oldMeta.files, '02-team-workflow.md': sha256Hex(oldWorkflowV219) } }, null, 2)}\n`,
        'utf8',
      )
    }
    const customTaskTemplate = '# Custom task template preserved across 2.19.0 -> 2.20.0\n'
    const customConstitution = '# Custom constitution preserved across 2.19.0 -> 2.20.0\n'
    await writeFile(join(upgradeDir, 'templates/team-task-prompt.template.md'), customTaskTemplate, 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), customConstitution, 'utf8')

    const upgraded = await ensureSeeds(upgradeDir)
    expect(upgraded.seedVersion).toBe('2.38.0')
    expect(upgraded.actions['02-team-workflow.md']).toBe('upgraded')
    expect(upgraded.actions['templates/team-task-prompt.template.md']).toBe('sidecar')
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(upgraded.sidecars).toContain('templates/team-task-prompt.template.seed-v2.38.0.md')
    expect(upgraded.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    expect(await readFile(join(upgradeDir, 'templates/team-task-prompt.template.md'), 'utf8')).toBe(customTaskTemplate)
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)

    // 2. Role lessons byte budget (< 9216 B)
    await ensureRepoRoleLessons(roleRepo)
    const implLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/impl-lead/lessons.md'), 'utf8')
    expect(Buffer.byteLength(implLessons, 'utf8')).toBeLessThan(ROLE_LESSONS_WARN_BYTES)

    // 3. BUG_REPRO & PRESERVATION across seeds, templates, role lessons, and package bilingual READMEs
    const workflow = await readFile(join(upgradeDir, '02-team-workflow.md'), 'utf8')
    const taskTemplate = await readFile(join(upgradeDir, 'templates/team-task-prompt.template.seed-v2.38.0.md'), 'utf8')
    const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const pkgReadmeEn = await readFile(join(pkgRoot, 'README.md'), 'utf8')
    const pkgReadmeZh = await readFile(join(pkgRoot, 'README.zh.md'), 'utf8')

    for (const [name, content] of [
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['roles/impl-lead/lessons.md', implLessons],
    ] as const) {
      expect(content, `${name} must not contain misleading regular stages 2/3/5 parenthetical`).not.toContain('前置到常规阶段 2/3/5')
      expect(content, `${name} must enforce dual-objective Worker principle`).toContain('Worker 数量最小化、时间利用最大化')
    }
    expect(workflow).toContain('结项后返工时默认绑定此前疏漏或做错的原归属实施子代理')
    expect(implLessons).toContain('结项后返工时默认回到此前疏漏或做错的原归属实施子代理修复并沉淀原因')

    for (const [name, content] of [
      ['packages/host/command-ve/README.md', pkgReadmeEn],
      ['packages/host/command-ve/README.zh.md', pkgReadmeZh],
    ] as const) {
      expect(content, `${name} must not contain regular stages 2/3/5`).not.toContain('regular stages 2/3/5')
      expect(content, `${name} must not contain prefer returning to original Worker`).not.toContain('prefer returning to original Worker')
      expect(content, `${name} must mirror 2.25.0 dual-objective Worker redline`).toContain(
        '- Balance Worker count and wall-clock time (minimize Worker count, maximize time utilization): keep strongly dependent, small-scope, or simple tasks in a single Worker (NEVER force-split into multi-wave serial Workers), and ALWAYS parallelize extra-long or independent disjoint-scope tasks across multiple Workers instead of degenerating into a single serial Worker.',
      )
    }
  })
})

describe('BUG_REPRO & PRESERVATION & DOC_AND_SEED_SENTINEL (2.25.0): dual-objective Worker balance, 4-rule post-finalize rework closure, verbatim mirrors, and 2.20.0 -> 2.25.0 lossless upgrade', () => {
  it('enforces 2.25.0 dual-objective Worker balance, section-sliced Oracle 2-5 rework constraints across all carriers, placeholder hygiene, < 9216 B impl-lead lessons budget, and 2.20.0 -> 2.25.0 lossless upgrade', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v221-upgrade-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v221-roles-'))
    tempDirs.push(upgradeDir, roleRepo)

    // 1. 2.20.0 -> 2.25.0 lossless upgrade: unmodified 02-team-workflow.md upgrades in place;
    //    user-edited templates/team-task-prompt.template.md & CONSTITUTION.md preserved with .seed-v2.38.0.md sidecars
    const baseline = await ensureSeeds(upgradeDir, { seedVersion: '2.20.0' })
    expect(baseline.seedVersion).toBe('2.20.0')
    const oldWorkflowV220 = '# Simulated unmodified 2.20.0 team workflow\n'
    await writeFile(join(upgradeDir, '02-team-workflow.md'), oldWorkflowV220, 'utf8')
    const oldMeta = await readSeedMeta(upgradeDir)
    expect(oldMeta).not.toBeNull()
    if (oldMeta !== null) {
      await writeFile(
        join(upgradeDir, 'meta.json'),
        `${JSON.stringify({ ...oldMeta, files: { ...oldMeta.files, '02-team-workflow.md': sha256Hex(oldWorkflowV220) } }, null, 2)}\n`,
        'utf8',
      )
    }
    const customTaskTemplate = '# Custom task template preserved across 2.20.0 -> 2.25.0\n'
    const customConstitution = '# Custom constitution preserved across 2.20.0 -> 2.25.0\n'
    await writeFile(join(upgradeDir, 'templates/team-task-prompt.template.md'), customTaskTemplate, 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), customConstitution, 'utf8')

    const upgraded = await ensureSeeds(upgradeDir)
    expect(upgraded.seedVersion).toBe('2.38.0')
    expect(upgraded.actions['02-team-workflow.md']).toBe('upgraded')
    expect(upgraded.actions['templates/team-task-prompt.template.md']).toBe('sidecar')
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(upgraded.sidecars).toContain('templates/team-task-prompt.template.seed-v2.38.0.md')
    expect(upgraded.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    expect(await readFile(join(upgradeDir, 'templates/team-task-prompt.template.md'), 'utf8')).toBe(customTaskTemplate)
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)

    // 2. Role lessons byte budget (< 9216 B)
    await ensureRepoRoleLessons(roleRepo)
    const implLessons = await readFile(join(roleRepo, '.memory/ve/lessons/roles/impl-lead/lessons.md'), 'utf8')
    expect(Buffer.byteLength(implLessons, 'utf8')).toBeLessThan(ROLE_LESSONS_WARN_BYTES)

    // 3. Load all carriers (seeds, templates, lessons, bilingual package/root READMEs, and SDK impl snapshot)
    const workflow = await readFile(join(upgradeDir, '02-team-workflow.md'), 'utf8')
    const taskTemplate = await readFile(join(upgradeDir, 'templates/team-task-prompt.template.seed-v2.38.0.md'), 'utf8')
    const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const repoRoot = resolve(pkgRoot, '../../..')
    const pkgReadmeEn = await readFile(join(pkgRoot, 'README.md'), 'utf8')
    const pkgReadmeZh = await readFile(join(pkgRoot, 'README.zh.md'), 'utf8')
    const rootReadmeEn = await readFile(join(repoRoot, 'README.md'), 'utf8')
    const rootReadmeZh = await readFile(join(repoRoot, 'README.zh.md'), 'utf8')

    // Isolate L116 overview from L166-180 verbatim redline mirror in package READMEs
    const pkgReadmeEnOverview = sliceBetween(pkgReadmeEn, '### Foreman wake-up followups', '#### Token effect')
    const pkgReadmeZhOverview = sliceBetween(
      pkgReadmeZh,
      '### 来自 `/ve task` 与 `/ve resume` 的 Foreman 唤醒追问',
      '#### Token 影响',
    )

    // 4. Oracle 1: negative sentinels against old one-sided Worker phrasing across all carriers
    const forbiddenOldWorkerPhrases = [
      '强依赖或小范围任务应合并进同一个 Worker、避免为凑并行拆出多波次串行 Worker',
      'Minimize Worker count along true independent parallel boundaries',
      'merging strongly dependent or small-scope tasks into a single Worker to avoid multi-wave serial Workers',
      'minimize Worker count in Milestone A by merging strongly dependent or small-scope tasks',
      '里程碑 A 合并强依赖或小范围任务以节约 Worker',
    ] as const
    for (const [name, content] of [
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['roles/impl-lead/lessons.md', implLessons],
      ['packages/host/command-ve/README.md', pkgReadmeEn],
      ['packages/host/command-ve/README.zh.md', pkgReadmeZh],
      ['README.md', rootReadmeEn],
      ['README.zh.md', rootReadmeZh],
    ] as const) {
      for (const phrase of forbiddenOldWorkerPhrases) {
        expect(content, `${name} must not retain old one-sided phrasing: ${phrase}`).not.toContain(phrase)
      }
    }

    // Oracle 1 positive three-element assertions (Chinese carriers)
    for (const [name, content] of [
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['roles/impl-lead/lessons.md', implLessons],
      ['packages/host/command-ve/README.zh.md (L116 overview)', pkgReadmeZhOverview],
      ['README.zh.md', rootReadmeZh],
    ] as const) {
      expect(content, `${name} must state dual-objective principle`).toContain('Worker 数量最小化、时间利用最大化')
      expect(content, `${name} must forbid force-splitting strongly dependent/small-scope/simple tasks`).toMatch(
        /强依赖、小范围或简单任务(?:仍然必须|仍须)用同一(?:个)?\s*Worker(?:、|\s+)?不能强拆/,
      )
      expect(content, `${name} must require parallelizing extra-long tasks across multiple Workers`).toMatch(
        /超长任务[^\n]{0,24}(?:必须用多个|必用多)\s*Worker\s*并行/,
      )
    }

    // Oracle 1 positive three-element assertions (English carriers)
    for (const [name, content] of [
      ['packages/host/command-ve/README.md (L116 overview)', pkgReadmeEnOverview],
      ['README.md', rootReadmeEn],
    ] as const) {
      expect(content, `${name} must state dual-objective principle`).toMatch(/minimiz(?:e|ing) Worker count.*maximiz(?:e|ing) time utilization/i)
      expect(content, `${name} must keep strongly dependent/small-scope/simple tasks in a single Worker`).toMatch(
        /keep(?:ing)? strongly dependent, small-scope, or simple tasks in a single Worker/i,
      )
      expect(content, `${name} must parallelize extra-long tasks across multiple Workers`).toMatch(
        /paralleliz(?:e|ing) extra-long or independent disjoint-scope tasks across multiple Workers/i,
      )
    }

    // 5. Oracle 2-5 section-sliced assertions (anti-mutation-escape on rework sections)
    const workflowReworkIdx = workflow.indexOf('结项后返工流程')
    expect(workflowReworkIdx).toBeGreaterThan(0)
    const workflowRework = workflow.slice(workflowReworkIdx)
    const taskRework = sliceBetween(taskTemplate, '#### 结项后返工流程', '## 二、本版 Prompt 设计要点摘要')

    for (const [name, section] of [
      ['02-team-workflow.md (rework section)', workflowRework],
      ['templates/team-task-prompt.template.md (rework section)', taskRework],
      ['roles/impl-lead/lessons.md', implLessons],
      ['packages/host/command-ve/README.zh.md (L116 overview)', pkgReadmeZhOverview],
      ['README.zh.md', rootReadmeZh],
    ] as const) {
      // Oracle 2 (2.1): 100% unguided blind review + forbid disclosing fix checklist/change focus + Pass 1/2/3 consistent with pre-rework
      expect(section, `${name} must require 100% unguided blind review`).toMatch(/100% 无引导/)
      expect(section, `${name} must forbid disclosing fix checklists and change focus`).toMatch(/禁[^\n]{0,16}透露修复清单/)
      expect(section, `${name} must require Pass 1 + Swapped-Focus Pass 2 + Pass 3`).toMatch(
        /Pass 1[\s\S]{0,40}Swapped-Focus Pass 2[\s\S]{0,40}Pass 3/,
      )
      expect(section, `${name} must align rework blind review with pre-rework`).toContain('与返工前一致')

      // Oracle 3 (2.2): forbid premature blind review; Stage 3 reviewers diagnose/re-review around Worker fix
      expect(section, `${name} must forbid premature blind review`).toMatch(/严禁随意提前新开/)
      expect(section, `${name} must require pre-rework Stage 3 dual reviewers for root cause & lessons`).toMatch(
        /返工前[^\n]{0,12}阶段 3[^\n]{0,8}双审子代理/,
      )
      expect(section, `${name} must require recording omission/error lessons`).toContain('遗漏/错误教训')
      expect(section, `${name} must require re-running local gates and Stage 3 closure confirmation`).toMatch(/重(?:过|跑全量)本地门禁/)
      expect(section, `${name} must require pre-rework Stage 3 dual reviewers to confirm closure before disjoint blind review`).toContain('复审确认修复闭环后')

      // Oracle 4 (2.3): upstream defects reconvene Milestone A + separate user-plan copy without overwriting original
      expect(section, `${name} must cover upstream contract/design/blueprint/user-plan defects`).toMatch(
        /任务契约、设计账本\/定稿设计、施工蓝图或用户最初(?:提供的)?方案/,
      )
      expect(section, `${name} must reconvene Milestone A subagents`).toContain('召回')
      expect(section, `${name} must mention Milestone A subagents`).toContain('里程碑 A')
      expect(section, `${name} must require separate revised copy of user plan without overwriting original`).toContain('另存一版')
      expect(section, `${name} must forbid overwriting original user plan`).toContain('严禁覆盖原文件')

      // Oracle 5 (2.4): multi-round rework repeats full sequence identically
      expect(section, `${name} must enforce identical workflow across multi-round rework`).toMatch(/多轮返工[^\n]{0,30}严格重复/)
    }

    // Oracle 2-5 English carriers (pkgReadmeEn L116 overview & root README.md)
    for (const [name, content] of [
      ['packages/host/command-ve/README.md (L116 overview)', pkgReadmeEnOverview],
      ['README.md', rootReadmeEn],
    ] as const) {
      expect(content, `${name} must forbid premature blind review`).toMatch(/NEVER spawn(?:ing)? [^\n]{1,40} prematurely/i)
      expect(content, `${name} must require pre-rework Stage 3 dual reviewers first`).toContain('pre-rework Stage 3')
      expect(content, `${name} must require recording omission/error lessons`).toContain('omission/error lessons')
      expect(content, `${name} must reconvene Milestone A subagents on upstream defects`).toMatch(/reconven(?:e|ing) Milestone A subagents/)
      expect(content, `${name} must save separate revised copy without overwriting original user plan`).toContain('without overwriting the original')
      expect(content, `${name} must require 100% unguided blind review with Pass 1/2/3`).toContain('100% unguided')
      expect(content, `${name} must forbid disclosing fix checklists or change focus`).toContain('without disclosing fix checklists or change focus')
      expect(content, `${name} must enforce Pass 1 + Swapped-Focus Pass 2 + Pass 3`).toContain('Pass 1 + Swapped-Focus Pass 2 + Pass 3')
      expect(content, `${name} must enforce multi-round rework consistency`).toMatch(/identically (?:across|on) every rework round|identically on every round/i)
    }

    // 6. Template unresolved placeholders check on modified sections
    expect(findUnresolvedPlaceholders(sliceBetween(taskTemplate, '#### 阶段 1–2：', '#### 阶段 3：'))).toEqual([])
    expect(findUnresolvedPlaceholders(sliceBetween(taskTemplate, '#### 阶段 6A', '#### 结项后返工流程'))).toEqual([])
    expect(findUnresolvedPlaceholders(taskRework)).toEqual([])

    // 7. Verbatim mirror consistency across package READMEs
    const expectedImplRedline = buildVeRoleSystemPromptSection('impl-lead')
    expect(pkgReadmeEn, 'packages/host/command-ve/README.md must mirror impl-lead redlines verbatim').toContain(expectedImplRedline)
    expect(pkgReadmeZh, 'packages/host/command-ve/README.zh.md must mirror impl-lead redlines verbatim').toContain(expectedImplRedline)
  })
})

describe('VE 2.25.0: tool-call-level Pass 1/2 separation, Pass 3 bidirectional cross-examination, and 10 KiB role lessons budget', () => {
  it('enforces 2.25.0 Pass 1/2/3 protocol across all carriers, 10 KiB/9 KiB constants, < 9216 B bundled role lessons, 3-role verbatim README mirrors, and lossless 2.21.0 -> 2.25.0 upgrade', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    expect(MAX_ROLE_LESSONS_INJECT_BYTES).toBe(10240)
    expect(ROLE_LESSONS_WARN_BYTES).toBe(9216)

    // 1. Lossless 2.21.0 -> 2.25.0 upgrade (unmodified upgraded in place, user-edited + CONSTITUTION sidecared)
    const upgradeDir = await mkdtemp(join(tmpdir(), 've-seeds-v222-upgrade-'))
    const roleRepo = await mkdtemp(join(tmpdir(), 've-seeds-v222-roles-'))
    tempDirs.push(upgradeDir, roleRepo)
    const baseline = await ensureSeeds(upgradeDir, { seedVersion: '2.21.0' })
    expect(baseline.seedVersion).toBe('2.21.0')
    const oldSpecV221 = '# Simulated unmodified 2.21.0 prompt spec\n'
    await writeFile(join(upgradeDir, '01-prompt-spec.md'), oldSpecV221, 'utf8')
    const oldMeta = await readSeedMeta(upgradeDir)
    expect(oldMeta).not.toBeNull()
    if (oldMeta !== null) {
      await writeFile(
        join(upgradeDir, 'meta.json'),
        `${JSON.stringify({ ...oldMeta, files: { ...oldMeta.files, '01-prompt-spec.md': sha256Hex(oldSpecV221) } }, null, 2)}\n`,
        'utf8',
      )
    }
    await writeFile(join(upgradeDir, '02-team-workflow.md'), '# user edited workflow\n', 'utf8')
    await writeFile(join(upgradeDir, CONSTITUTION_FILE), '# user constitution\n', 'utf8')

    const upgraded = await ensureSeeds(upgradeDir)
    expect(upgraded.seedVersion).toBe('2.38.0')
    expect(upgraded.actions['01-prompt-spec.md']).toBe('upgraded')
    expect(upgraded.actions['02-team-workflow.md']).toBe('sidecar')
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(upgraded.sidecars).toContain('02-team-workflow.seed-v2.38.0.md')
    expect(upgraded.sidecars).toContain('CONSTITUTION.seed-v2.38.0.md')
    expect(await readFile(join(upgradeDir, '02-team-workflow.md'), 'utf8')).toBe('# user edited workflow\n')
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe('# user constitution\n')

    // 2. All 3 bundled roles/*/lessons.md strictly < 9216 B and preserve line-3 isolation
    await ensureRepoRoleLessons(roleRepo)
    const roleLessonsMap: Record<'foreman' | 'impl-lead' | 'audit-lead', string> = {
      foreman: '',
      'impl-lead': '',
      'audit-lead': '',
    }
    for (const role of ['foreman', 'impl-lead', 'audit-lead'] as const) {
      const content = await readFile(join(roleRepo, `.memory/ve/lessons/roles/${role}/lessons.md`), 'utf8')
      roleLessonsMap[role] = content
      expect(Buffer.byteLength(content, 'utf8'), `roles/${role}/lessons.md must be < 9216 B`).toBeLessThan(ROLE_LESSONS_WARN_BYTES)
      expect(content.split('\n')[2]).toContain('两层隔离与自治权')
    }

    // 3. Pass 1/2/3 tool-call-level enforcement across all seeds, templates, and impl/audit role lessons
    const workflow = await readFile(join(upgradeDir, '02-team-workflow.seed-v2.38.0.md'), 'utf8')
    const spec = await readFile(join(upgradeDir, '01-prompt-spec.md'), 'utf8')
    const backprop = await readFile(join(upgradeDir, '04-compare-backprop.md'), 'utf8')
    const taskTemplate = await readFile(join(upgradeDir, 'templates/team-task-prompt.template.md'), 'utf8')
    const auditTemplate = await readFile(join(upgradeDir, 'templates/prompt-audit-team.template.md'), 'utf8')
    const compareTemplate = await readFile(join(upgradeDir, 'templates/compare-team-vs-degraded.template.md'), 'utf8')
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['04-compare-backprop.md', backprop],
      ['team-task-prompt.template.md', taskTemplate],
      ['prompt-audit-team.template.md', auditTemplate],
      ['compare-team-vs-degraded.template.md', compareTemplate],
      ['roles/impl-lead/lessons.md', roleLessonsMap['impl-lead']],
      ['roles/audit-lead/lessons.md', roleLessonsMap['audit-lead']],
    ] as const) {
      expect(content, `${name} must enforce Pass 1 single-Focus subagent without merging/previewing Pass 2`).toMatch(
        /Pass 1[\s\S]{0,20}`subagent`[\s\S]{0,120}严禁[\s\S]{0,40}Pass 2/,
      )
      expect(content, `${name} must enforce wait_agent -> concurrent send_message Pass 2 separation`).toMatch(
        /`wait_agent`[\s\S]{0,160}`send_message`[\s\S]{0,20}Pass 2/,
      )
      expect(content, `${name} must enforce bidirectional concurrent Pass 3 send_message`).toMatch(/双向[\s\S]{0,20}send_message|send_message[\s\S]{0,20}双向/)
      expect(content, `${name} must forbid one-sided spot-check`).toMatch(/严禁[\s\S]{0,30}单向抽查/)
    }

    // 4. Bilingual package README overview sections (isolated from verbatim mirror blocks) + 3-role verbatim mirrors
    const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const pkgReadmeEn = await readFile(join(pkgRoot, 'README.md'), 'utf8')
    const pkgReadmeZh = await readFile(join(pkgRoot, 'README.zh.md'), 'utf8')
    const pkgReadmeEnOverview = sliceBetween(pkgReadmeEn, '### Foreman wake-up followups', '#### Token effect')
    const pkgReadmeZhOverview = sliceBetween(
      pkgReadmeZh,
      '### 来自 `/ve task` 与 `/ve resume` 的 Foreman 唤醒追问',
      '#### Token 影响',
    )
    expect(pkgReadmeEnOverview).toContain('10 KiB')
    expect(pkgReadmeEnOverview).toContain('tool-call-level Pass 1 / Pass 2 physical separation')
    expect(pkgReadmeEnOverview).toMatch(
      /initial concurrent `subagent`[\s\S]{0,140}`wait_agent`[\s\S]{0,60}`send_message`[\s\S]{0,30}Pass 2/,
    )
    expect(pkgReadmeEnOverview).toContain('Pass 3 mandatory bidirectional concurrent `send_message`')
    expect(pkgReadmeEnOverview).toContain('forbidding one-sided spot-checking')

    expect(pkgReadmeZhOverview).toContain('10 KiB')
    expect(pkgReadmeZhOverview).toContain('工具调用级 Pass 1 / Pass 2 物理分轮')
    expect(pkgReadmeZhOverview).toMatch(/Pass 1[\s\S]{0,16}`subagent`[\s\S]{0,60}`wait_agent`[\s\S]{0,30}`send_message`[\s\S]{0,20}Pass 2/)
    expect(pkgReadmeZhOverview).toContain('Pass 3 强制双向并发 `send_message` 交叉质询')
    expect(pkgReadmeZhOverview).toContain('严禁单向抽查')

    for (const role of ['foreman', 'audit-lead', 'impl-lead'] as const) {
      const expected = buildVeRoleSystemPromptSection(role)
      expect(pkgReadmeEn, `README.md must mirror ${role} redlines verbatim`).toContain(expected)
      expect(pkgReadmeZh, `README.zh.md must mirror ${role} redlines verbatim`).toContain(expected)
    }
  })
})

describe('VE 2.28.0: Layer 2 role lessons cross-session peer-review admission and three-zone read-time isolation', () => {
  it('routes valid pending and peer-agreed entries to isolation zones while isolating bare untagged and invalid-status blocks', () => {
    const content = [
      '# Implementation Team Lead 专属角色自治 Lessons（第二层）',
      '',
      '> 两层隔离与自治权说明。',
      ROLE_LESSONS_PEER_REVIEW_HEADER,
      '',
      '1. [同行判定通过: reviewer-a @ 2026-12-14] **安全保留项**：严禁输出 `HUMAN_DECISION_REQUIRED` 或自行修改源码。',
      '   - 缩进子项 A：合法规则的续行与子列表应完整保留。',
      '2. [待同行判定] **待审隔离项**：待下个独立会话同行审查确认。',
      '   - 缩进子项 B：待审块的缩进续行应一并进入待审展示区而非生效正文。',
      '3. [同行判定驳回] **非法状态隔离项**：已驳回规则。',
      '   - 缩进子项 C：非法状态块的缩进续行必须一并剥离。',
      '4. [同行同意: reviewer-b @ 2026-12-14] **同行同意隔离项**：本轮暂不生效，待 stage_6_finalize 自动晋升。',
      '   - 缩进子项 D：同行同意块的缩进续行不应进入生效正文。',
      '5. **裸无标签违规项**：缺少标签的顶层条目必须触发 role_lessons_unreviewed 并剥离。',
      '',
      '```markdown',
      '- [待同行判定] 闭合围栏内的示例必须跳过，不应触发误报。',
      '- 围栏内写 `HUMAN_DECISION_REQUIRED` 也不应触发误报。',
      '```',
      '',
      '6. [Peer-Reviewed: reviewer-c @ 2026-12-14] **英文正式生效与反引号豁免**：文档中提及 `[待同行判定]` 与 `[PENDING_PEER_REVIEW]` 标记时不应误报。',
    ].join('\n')

    const scan = scanRoleLessonsMarkdown(content)
    expect(scan.hasProtocolHeader).toBe(true)
    expect(scan.pendingBlocks.map(b => [b.startLine, b.endLine])).toEqual([[8, 9]])
    expect(scan.agreedBlocks.map(b => [b.startLine, b.endLine])).toEqual([[12, 13]])
    expect(scan.issues.filter(i => i.code === 'role_lessons_unreviewed').map(i => i.line)).toEqual([14])
    expect(scan.issues.filter(i => i.code === 'role_lessons_invalid_status').map(i => i.line)).toEqual([10])
    expect(scan.sanitizedContent).not.toContain('待审隔离项')
    expect(scan.sanitizedContent).not.toContain('缩进子项 B')
    expect(scan.sanitizedContent).not.toContain('同行同意隔离项')
    expect(scan.sanitizedContent).not.toContain('缩进子项 D')

    const formatted = formatRoleLessonsSection({
      role: 'impl-lead',
      path: '.memory/ve/lessons/roles/impl-lead/lessons.md',
      status: 'ok',
      content,
      totalBytes: Buffer.byteLength(content, 'utf8'),
      truncated: false,
    })
    expect(formatted).toContain('安全保留项')
    expect(formatted).toContain('缩进子项 A')
    expect(formatted).toContain('英文正式生效与反引号豁免')
    expect(formatted).toContain('[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]')
    expect(formatted).toContain('待审隔离项')
    expect(formatted).toContain('缩进子项 B')
    expect(formatted).not.toContain('非法状态隔离项')
    expect(formatted).not.toContain('缩进子项 C')
    expect(formatted).toContain('[PEER-AGREED — NOT ACTIVE YET (AUTO-PROMOTED AT STAGE 6 FINALIZE)]')
    expect(formatted).toContain('同行同意隔离项')
    expect(formatted).toContain('缩进子项 D')
    expect(formatted).not.toContain('裸无标签违规项')
    expect(formatted).toContain('ISOLATED UNREVIEWED / INVALID-STATUS ENTRIES')
    expect(formatted).toContain('L10-L11')
    expect(formatted).toContain('L14 (role_lessons_unreviewed)')
  })

  it('atomically captures indented closed fences inside pending blocks and strips them inside isolated invalid-status/bare blocks', () => {
    const content = [
      '# Implementation Team Lead 专属角色自治 Lessons（第二层）',
      ROLE_LESSONS_PEER_REVIEW_HEADER,
      '',
      '1. [同行判定通过: reviewer-a @ 2026-12-14] **安全保留项**：合法条目应完整保留。',
      '2. [待同行判定] **待审含空行缩进围栏块**：待审查。',
      '   ```ts',
      '   const insidePending = 1',
      '',
      'unindentedLineInsidePendingFence()',
      '   ```',
      '   - 围栏后的缩进子项也应一并归入待审区。',
      '3. [同行判定驳回] **非法状态含空行缩进围栏块**：已驳回条目。',
      '    ~~~sh',
      '    echo rejected-fence-start',
      '',
      'echo rejected-fence-unindented',
      '    ~~~',
      '4. [同行判定通过: reviewer-c @ 2026-12-14] **尾部安全保留项**：紧邻被剥离块之后的合法规则不应被误伤。',
    ].join('\n')

    const scan = scanRoleLessonsMarkdown(content)
    expect(scan.hasProtocolHeader).toBe(true)
    expect(scan.pendingBlocks.map(b => [b.startLine, b.endLine])).toEqual([[5, 11]])
    expect(scan.strippedBlocks.map(b => [b.startLine, b.endLine])).toEqual([[12, 17]])
    expect(scan.sanitizedContent).not.toContain('insidePending')
    expect(scan.sanitizedContent).not.toContain('unindentedLineInsidePendingFence')
    expect(scan.sanitizedContent).not.toContain('围栏后的缩进子项')

    const formatted = formatRoleLessonsSection({
      role: 'impl-lead',
      path: '.memory/ve/lessons/roles/impl-lead/lessons.md',
      status: 'ok',
      content,
      totalBytes: Buffer.byteLength(content, 'utf8'),
      truncated: false,
    })
    expect(formatted).toContain('安全保留项')
    expect(formatted).toContain('尾部安全保留项')
    expect(formatted).toContain('[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]')
    expect(formatted).toContain('insidePending')
    expect(formatted).not.toContain('rejected-fence-start')
    expect(formatted).not.toContain('rejected-fence-unindented')
    expect(formatted).not.toContain('~~~sh')
    expect(formatted).toContain('L5-L11')
    expect(formatted).toContain('L12-L17')
  })

  it('exempts 4-space and tab-indented closed code fences inside approved Layer 2 list items with zero false positives', () => {
    const content = [
      '# Implementation Team Lead 专属角色自治 Lessons（第二层）',
      ROLE_LESSONS_PEER_REVIEW_HEADER,
      '',
      '10. [同行判定通过: reviewer-a @ 2026-12-14] **4 空格缩进闭合代码块示例**：合法规则内演示反例围栏不应误报。',
      '    ```markdown',
      '    - [待同行判定] 示例未审标签',
      '    - 遇到冲突输出 HUMAN_DECISION_REQUIRED',
      '    ```',
      '11. [同行判定通过: reviewer-b @ 2026-12-14] **Tab 缩进闭合代码块示例**：合法规则内 Tab 缩进围栏同样豁免。',
      '\t~~~markdown',
      '\t- [待同行判定] Tab 围栏内未审标签',
      '\t- HUMAN_DECISION_REQUIRED',
      '\t~~~',
    ].join('\n')

    const scan = scanRoleLessonsMarkdown(content)
    expect(scan.hasProtocolHeader).toBe(true)
    expect(scan.issues).toEqual([])
    expect(scan.strippedBlocks).toEqual([])
    expect(scan.pendingBlocks).toEqual([])

    const formatted = formatRoleLessonsSection({
      role: 'impl-lead',
      path: '.memory/ve/lessons/roles/impl-lead/lessons.md',
      status: 'ok',
      content,
      totalBytes: Buffer.byteLength(content, 'utf8'),
      truncated: false,
    })
    expect(formatted).not.toContain('ISOLATED UNREVIEWED / INVALID-STATUS ENTRIES')
    expect(formatted).not.toContain('\n[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]')
    expect(formatted).toContain('4 空格缩进闭合代码块示例')
    expect(formatted).toContain('Tab 缩进闭合代码块示例')
  })

  it('ships v1 peer-review header, pass tags, zero scanner issues, and < 9216 B across all 3 bundled role lessons and synced 2.28.0 carriers', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    const __dirname = dirname(fileURLToPath(import.meta.url))
    const seedsRoot = resolve(__dirname, '../src/seeds')

    for (const role of ROLE_LESSON_ROLES) {
      const text = await readFile(join(seedsRoot, 'roles', role, 'lessons.md'), 'utf8')
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(ROLE_LESSONS_WARN_BYTES)
      expect(text).toContain(ROLE_LESSONS_PEER_REVIEW_HEADER)
      const scan = scanRoleLessonsMarkdown(text)
      expect(scan.hasProtocolHeader).toBe(true)
      expect(scan.issues).toEqual([])
      expect(scan.pendingBlocks).toEqual([])
      expect(scan.agreedBlocks).toEqual([])
    }

    for (const role of ROLE_LESSON_ROLES) {
      const section = buildVeRoleSystemPromptSection(role)
      expect(section).toContain('CONSTITUTION.md > current runtime redlines > frozen contract > Layer 2 lessons.md')
      expect(section).toContain('NEVER self-sign `[同行同意]` or `[同行判定通过]`')
      expect(section).toContain('NEVER spawn a peer-review subagent within the same session')
      expect(section).toContain('report every agreed and deleted Layer 2 lesson with rationale to the user')
    }

    const kickoff = await readFile(join(seedsRoot, '00-kickoff.md'), 'utf8')
    expect(kickoff).toContain('CONSTITUTION.md > 当前运行期红线 > 冻结契约 > Layer 2 lessons.md')
    expect(kickoff).toContain('严禁自审自签')
    expect(kickoff).toContain('[同行同意: <reviewer> @ <YYYY-MM-DD>]')
    expect(kickoff).toContain('先备份后删除')
    expect(kickoff).toContain('ve_check_artifacts')
    expect(kickoff).toContain('每次会话结束必须向用户逐条汇报同行同意、待审与删除的 Layer 2 lessons 及理由')

    const compareBackprop = await readFile(join(seedsRoot, '04-compare-backprop.md'), 'utf8')
    expect(compareBackprop).toContain('CONSTITUTION.md > 当前运行期红线 > 冻结契约 > Layer 2 lessons.md')
    expect(compareBackprop).toContain('严禁自审自签')
    expect(compareBackprop).toContain('[同行同意: <reviewer> @ <YYYY-MM-DD>]')
    expect(compareBackprop).toContain('写前备份至 `.memory/ve/lessons/history/` 并删除/归档旧项')
    expect(compareBackprop).toContain('全量 `ve_check_artifacts()`')
  })

  it('BUG_REPRO-2: strips multi-line [待同行判定] block completely when continuation line has [同行判定驳回] or mutually-exclusive stage tag', () => {
    const content = [
      '# Implementation Team Lead 专属角色自治 Lessons（第二层）',
      ROLE_LESSONS_PEER_REVIEW_HEADER,
      '',
      '1. [同行判定通过: reviewer-a @ 2026-12-14] **安全保留项**：合法条目。',
      '2. [待同行判定] **混用互斥标签**：续行混入同行同意标签。',
      '   - [同行同意: peer @ 2026-12-14] 同一块内不得混用。',
      '3. [待同行判定] **另一待审头**：续行混入驳回标记。',
      '   - [同行判定驳回] 该项已被驳回。',
    ].join('\n')

    const scan = scanRoleLessonsMarkdown(content)
    expect(scan.pendingBlocks).toEqual([])
    expect(scan.agreedBlocks).toEqual([])
    expect(scan.strippedBlocks.map(b => [b.startLine, b.endLine])).toEqual([
      [5, 6],
      [7, 8],
    ])
    expect(scan.issues.some(i => i.code === 'role_lessons_invalid_status' && i.line === 6)).toBe(true)
    expect(scan.issues.some(i => i.code === 'role_lessons_invalid_status' && i.line === 8)).toBe(true)

    const formatted = formatRoleLessonsSection({
      role: 'impl-lead',
      path: '.memory/ve/lessons/roles/impl-lead/lessons.md',
      status: 'ok',
      content,
      totalBytes: Buffer.byteLength(content, 'utf8'),
      truncated: false,
    })
    expect(formatted).toContain('安全保留项')
    expect(formatted).not.toContain('混用互斥标签')
    expect(formatted).not.toContain('另一待审头')
    expect(formatted).not.toContain('\n[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]')
    expect(formatted).toContain('L5-L6')
    expect(formatted).toContain('L7-L8')
  })
})

describe('VE 2.28.0: promoteAgreedRoleLessons lock-free precheck, safe promotion, and idempotency (BUG_REPRO-2 & PRESERVATION)', () => {
  it('performs lock-free read-only precheck without creating .memory/ when lessons.md does not exist', async () => {
    const repo = await mkdtemp(join(tmpdir(), 've-promote-missing-'))
    tempDirs.push(repo)
    const res = await promoteAgreedRoleLessons(repo, {
      roles: ['foreman'],
      now: new Date('2026-12-15T00:00:00Z'),
    })
    expect(res.totalPromoted).toBe(0)
    expect(res.entries[0]).toMatchObject({ status: 'noop', role: 'foreman', promotedCount: 0 })
    expect(existsSync(join(repo, '.memory'))).toBe(false)
  })

  it('rejects symlink lessons.md with status unsafe and zero disk writes', async () => {
    const repo = await mkdtemp(join(tmpdir(), 've-promote-symlink-'))
    tempDirs.push(repo)
    const target = join(repo, 'outside.md')
    await writeFile(target, `${ROLE_LESSONS_PEER_REVIEW_HEADER}\n1. [同行同意: peer @ 2026-12-14] x\n`, 'utf8')
    const roleDir = join(repo, '.memory/ve/lessons/roles/foreman')
    await mkdir(roleDir, { recursive: true })
    await symlink(target, join(roleDir, 'lessons.md'))

    const res = await promoteAgreedRoleLessons(repo, {
      roles: ['foreman'],
      now: new Date('2026-12-15T00:00:00Z'),
    })
    expect(res.totalPromoted).toBe(0)
    expect(res.entries[0]?.status).toBe('unsafe')
    expect(res.entries[0]?.promotedCount).toBe(0)
  })

  it('promotes [同行同意: ...] safely while skipping code fences/inline backticks, avoiding $ expansion, backing up, and staying idempotent', async () => {
    const repo = await mkdtemp(join(tmpdir(), 've-promote-ok-'))
    tempDirs.push(repo)
    const roleDir = join(repo, '.memory/ve/lessons/roles/impl-lead')
    await mkdir(roleDir, { recursive: true })
    const lessonsPath = join(roleDir, 'lessons.md')
    await writeFile(
      lessonsPath,
      [
        '# Impl Lead Lessons',
        ROLE_LESSONS_PEER_REVIEW_HEADER,
        '',
        '1. [同行同意: peer-$& @ 2026-12-14] 正常同行同意条目，行内反引号 `[同行同意: literal @ 2026-12-14]` 不应被改写。',
        '2. [Peer-Agreed: peer-2 @ 2026-12-14] English agreed entry.',
        '```markdown',
        '3. [同行同意: fenced @ 2026-12-14] 围栏内示例绝不被替换。',
        '```',
        '4. [待同行判定] 待审条目保持不变。',
      ].join('\n'),
      'utf8',
    )

    const first = await promoteAgreedRoleLessons(repo, {
      now: new Date('2026-12-15T00:00:00Z'),
    })
    expect(first.totalPromoted).toBe(2)
    const implEntry = first.entries.find(e => e.role === 'impl-lead')
    expect(implEntry?.status).toBe('promoted')
    if (implEntry?.status !== 'promoted') {
      throw new Error('expected promoted')
    }
    expect(implEntry.promotedCount).toBe(2)
    expect(implEntry.backupPath).toBeTruthy()
    expect(existsSync(join(repo, implEntry.backupPath))).toBe(true)

    const updated = await readFile(lessonsPath, 'utf8')
    expect(updated).toContain('[同行判定通过: peer-$& @ 2026-12-14]')
    expect(updated).toContain('`[同行同意: literal @ 2026-12-14]`')
    expect(updated).toContain('[Peer-Reviewed: peer-2 @ 2026-12-14]')
    expect(updated).toContain('3. [同行同意: fenced @ 2026-12-14] 围栏内示例绝不被替换。')
    expect(updated).toContain('4. [待同行判定] 待审条目保持不变。')

    // Re-running is idempotent and skips without creating another backup
    const second = await promoteAgreedRoleLessons(repo, {
      now: new Date('2026-12-15T00:00:00Z'),
    })
    expect(second.totalPromoted).toBe(0)
    expect(second.entries.find(e => e.role === 'impl-lead')).toMatchObject({ status: 'noop', promotedCount: 0 })
  })

  it('replaces all [同行同意: ...] tags across same line and continuation lines in one block with 0 scan issues and idempotent noop rerun', async () => {
    const repo = await mkdtemp(join(tmpdir(), 've-promote-multi-tag-'))
    tempDirs.push(repo)
    const roleDir = join(repo, '.memory/ve/lessons/roles/audit-lead')
    await mkdir(roleDir, { recursive: true })
    const lessonsPath = join(roleDir, 'lessons.md')
    await writeFile(
      lessonsPath,
      [
        '# Audit Lead Lessons',
        ROLE_LESSONS_PEER_REVIEW_HEADER,
        '',
        '1. [同行同意: peer-a @ 2026-12-14] 同行重复签名 [同行同意: peer-b @ 2026-12-14]（保留行内 `` `[同行同意: code]` ``）',
        '   - 续行补充签名 [Peer-Agreed: peer-c @ 2026-12-14] 也应一并替换。',
        '   ```markdown',
        '   - [同行同意: fenced @ 2026-12-14] 围栏内保持不变',
        '   ```',
      ].join('\n'),
      'utf8',
    )

    const first = await promoteAgreedRoleLessons(repo, {
      roles: ['audit-lead'],
      now: new Date('2026-12-15T00:00:00Z'),
    })
    expect(first.totalPromoted).toBe(1)
    expect(first.entries[0]).toMatchObject({ status: 'promoted', role: 'audit-lead', promotedCount: 1 })

    const updated = await readFile(lessonsPath, 'utf8')
    expect(updated).toContain('[同行判定通过: peer-a @ 2026-12-14]')
    expect(updated).toContain('[同行判定通过: peer-b @ 2026-12-14]')
    expect(updated).toContain('[Peer-Reviewed: peer-c @ 2026-12-14]')
    expect(updated).toContain('`[同行同意: code]`')
    expect(updated).toContain('- [同行同意: fenced @ 2026-12-14] 围栏内保持不变')

    const scanAfter = scanRoleLessonsMarkdown(updated)
    expect(scanAfter.issues).toEqual([])
    expect(scanAfter.agreedBlocks).toEqual([])

    const second = await promoteAgreedRoleLessons(repo, {
      roles: ['audit-lead'],
      now: new Date('2026-12-15T00:00:00Z'),
    })
    expect(second.totalPromoted).toBe(0)
    expect(second.entries[0]).toMatchObject({ status: 'noop', role: 'audit-lead', promotedCount: 0 })
  })

  it('returns status unsafe instead of throwing when .memory/ve/lessons/history is an unsafe non-directory', async () => {
    const repo = await mkdtemp(join(tmpdir(), 've-promote-bad-history-'))
    tempDirs.push(repo)
    const roleDir = join(repo, '.memory/ve/lessons/roles/foreman')
    await mkdir(roleDir, { recursive: true })
    await writeFile(join(repo, '.memory/ve/lessons/history'), 'not-a-directory', 'utf8')
    await writeFile(
      join(roleDir, 'lessons.md'),
      [
        '# Foreman Lessons',
        ROLE_LESSONS_PEER_REVIEW_HEADER,
        '',
        '1. [同行同意: peer-f @ 2026-12-14] 当 history 不可安全创建时返回 unsafe。',
      ].join('\n'),
      'utf8',
    )

    const res = await promoteAgreedRoleLessons(repo, {
      roles: ['foreman'],
      now: new Date('2026-12-15T00:00:00Z'),
    })
    expect(res.totalPromoted).toBe(0)
    expect(res.entries[0]?.status).toBe('unsafe')
    expect(res.entries[0]?.promotedCount).toBe(0)
  })

  it('BUG_REPRO (2.34.0): aligns rework rules with pre-rework workflow at <= 3 rounds and eliminates all <= 2 rounds residue across seeds', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-230-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    const sliceBetween = (content: string, startMarker: string, endMarker?: string): string => {
      const start = content.indexOf(startMarker)
      expect(start, `missing startMarker: ${startMarker}`).toBeGreaterThanOrEqual(0)
      if (!endMarker) return content.slice(start)
      const end = content.indexOf(endMarker, start + startMarker.length)
      return end > start ? content.slice(start, end) : content.slice(start)
    }

    const oldTwoRoundRe = /(?:(?:≤|<=|最多|最高|上限)\s*(?:\*\*)?\s*2\s*轮|2\s*轮(?:上限|预算))/

    const workflow = await readFile(join(targetDir, '02-team-workflow.md'), 'utf8')
    expect(workflow).not.toMatch(oldTwoRoundRe)
    const wfCap = sliceBetween(workflow, '**里程碑 A 与后续阶段轮次上限区分', '**子代理角色边界（严禁混用）**')
    expect(wfCap).toContain('stage_5_rework')
    expect(wfCap).toContain('post_finalize_rework')
    expect(wfCap).toMatch(/(?:≤|<=)\s*3\s*轮/)
    const wfRework = sliceBetween(workflow, '结项后返工流程')
    expect(wfRework).toMatch(/(?:≤|<=)\s*3\s*轮/)
    expect(wfRework).toContain('Pass 1')
    expect(wfRework).toContain('Pass 3')
    expect(wfRework).toContain('ve_check_artifacts')

    const taskTpl = await readFile(join(targetDir, 'templates/team-task-prompt.template.md'), 'utf8')
    expect(taskTpl).not.toMatch(oldTwoRoundRe)
    const tplRework = sliceBetween(taskTpl, '结项后返工流程')
    expect(tplRework).toMatch(/(?:≤|<=)\s*3\s*轮/)
    expect(tplRework).toContain('步骤 1–5 完整流程')
    expect(tplRework).toContain('ve_check_artifacts')

    const cmpTpl = await readFile(join(targetDir, 'templates/compare-team-vs-degraded.template.md'), 'utf8')
    expect(cmpTpl).not.toMatch(oldTwoRoundRe)
    expect(cmpTpl).toContain('3 轮预算')

    const implLessons = await readFile(join(process.cwd(), 'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md'), 'utf8')
    expect(implLessons).not.toMatch(oldTwoRoundRe)
    expect(implLessons).toMatch(/(?:≤|<=)\s*3\s*轮/)
  })

  it('BUG_REPRO (2.34.0): separates unlimited user rework batches (rework_batch) from per-batch <= 3 disjoint blind review rounds across seeds and package READMEs', async () => {
    expect(SEED_VERSION).toBe('2.38.0')
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-231-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    const workflow = await readFile(join(targetDir, '02-team-workflow.md'), 'utf8')
    const taskTpl = await readFile(join(targetDir, 'templates/team-task-prompt.template.md'), 'utf8')
    const implLessons = await readFile(join(process.cwd(), 'packages/host/command-ve/src/seeds/roles/impl-lead/lessons.md'), 'utf8')
    const pkgReadmeEn = await readFile(join(process.cwd(), 'packages/host/command-ve/README.md'), 'utf8')
    const pkgReadmeZh = await readFile(join(process.cwd(), 'packages/host/command-ve/README.zh.md'), 'utf8')

    for (const [name, content] of [
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTpl],
      ['roles/impl-lead/lessons.md', implLessons],
    ] as const) {
      expect(content, `${name} must mention rework_batch`).toContain('rework_batch')
      expect(content, `${name} must state no total cap on user rework batches`).toMatch(/不限制|不设总(?:批)?次数上限/)
      expect(content, `${name} must state per-batch <= 3 cap`).toMatch(/单(?:次返工)?批(?:次)?内[^\n]{0,30}(?:≤|<=)\s*3\s*轮/)
      expect(content, `${name} must forbid round 4 within the same batch`).toContain('严禁同批次执行第 4 轮')
      expect(content, `${name} must remove legacy review jargon on impl-lead side`).not.toMatch(
        new RegExp(['fresh', 'pair'].join('[-_ ]?'), 'iu'),
      )
      expect(content, `${name} must reference unified stage_3`).toContain('stage_3')
    }

    expect(Buffer.byteLength(implLessons, 'utf8')).toBeLessThan(9216)

    expect(pkgReadmeEn).toContain('rework_batch')
    expect(pkgReadmeEn).toContain('no total cap')
    expect(pkgReadmeEn).toContain('per-batch `<= 3` round cap')

    expect(pkgReadmeZh).toContain('rework_batch')
    expect(pkgReadmeZh).toContain('不设总次数上限')
    expect(pkgReadmeZh).toContain('单批 `<= 3` 轮上限')
  })
})

describe('SSOT review-protocol drift guard (2.38.0)', () => {
  it('locks all Group A/B/C seeds, templates, role lessons, package READMEs, root READMEs, and full src/ tree to review-protocol-ssot.ts with zero legacy terms', async () => {
    const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const repoRoot = resolve(pkgRoot, '../../..')
    const forbiddenRegex = buildLegacyForbiddenTermsRegex()

    const groups = [
      { name: 'Group A', files: REVIEW_PROTOCOL_DOC_CHECKS.groupAFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.groupAChecks },
      { name: 'Group B', files: REVIEW_PROTOCOL_DOC_CHECKS.groupBFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.groupBChecks },
      { name: 'Group B (scope governance)', files: REVIEW_PROTOCOL_DOC_CHECKS.groupBFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.scopeGovernanceChecks },
      { name: 'Group C', files: REVIEW_PROTOCOL_DOC_CHECKS.groupCFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.groupCChecks },
      { name: 'Engineering assumptions (12)', files: REVIEW_PROTOCOL_DOC_CHECKS.engineeringAssumptionFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.engineeringAssumptionChecks },
      { name: 'Code correctness over tests (12)', files: REVIEW_PROTOCOL_DOC_CHECKS.codeCorrectnessOverTestsFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.codeCorrectnessOverTestsChecks },
      { name: 'Subagent format-error exemption (9)', files: REVIEW_PROTOCOL_DOC_CHECKS.subagentFormatErrorExemptionFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.subagentFormatErrorExemptionChecks },
      { name: 'Initial Review vs Re-review (8)', files: REVIEW_PROTOCOL_DOC_CHECKS.initialVsRereviewFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.initialVsRereviewChecks },
      { name: 'VE Prompt unguided blind subagent probe (6)', files: REVIEW_PROTOCOL_DOC_CHECKS.blindSubagentProbeFiles, checks: REVIEW_PROTOCOL_DOC_CHECKS.blindSubagentProbeChecks },
    ] as const

    for (const group of groups) {
      for (const relPath of group.files) {
        const content = await readFile(join(repoRoot, relPath), 'utf8')
        expect(content, `${relPath} must contain zero legacy forbidden terms`).not.toMatch(forbiddenRegex)
        for (const check of group.checks) {
          expect(content, `${group.name} [${relPath}] missing: ${check.label}`).toMatch(check.pattern)
        }
      }
    }

    expect(REVIEW_PROTOCOL_INVARIANTS.dualReviewPasses).toEqual(['Pass 1', 'Pass 2', 'Pass 3'])

    for (const relPath of REVIEW_PROTOCOL_DOC_CHECKS.legacyGuardSourceFiles) {
      const content = await readFile(join(repoRoot, relPath), 'utf8')
      expect(content, `Source [${relPath}] must contain zero legacy forbidden terms`).not.toMatch(forbiddenRegex)
    }

    // Recursively scan every .ts / .json / .md file under packages/host/command-ve/src/
    const srcRoot = join(repoRoot, 'packages/host/command-ve/src')
    const collectedSrcFiles: string[] = []
    async function walkSrc(dir: string): Promise<void> {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walkSrc(fullPath)
        } else if (entry.isFile() && /\.(?:ts|json|md)$/u.test(entry.name)) {
          collectedSrcFiles.push(fullPath)
        }
      }
    }
    await walkSrc(srcRoot)
    expect(collectedSrcFiles.length).toBeGreaterThanOrEqual(37)
    const misleadingScoreRegex = buildMisleadingReviewScoreRegex()
    for (const fullPath of collectedSrcFiles) {
      const content = await readFile(fullPath, 'utf8')
      expect(content, `Full src scan [${fullPath}] must contain zero legacy forbidden terms`).not.toMatch(forbiddenRegex)
      expect(content, `Full src scan [${fullPath}] must contain zero misleading zero-defect shorthand`).not.toMatch(misleadingScoreRegex)
    }

    for (const relReadme of ['README.md', 'README.zh.md', 'packages/host/command-ve/README.md', 'packages/host/command-ve/README.zh.md'] as const) {
      const content = await readFile(join(repoRoot, relReadme), 'utf8')
      expect(content, `README [${relReadme}] must contain zero misleading zero-defect shorthand`).not.toMatch(misleadingScoreRegex)
    }
  })
})

describe('BUG_REPRO (2.37.0): engineering-assumption unguided dual review, code-correctness-over-tests redlines, and subagent format-error exemption', () => {
  it('enforces SEED_VERSION 2.38.0 and full coverage across all 3 role System Prompts, impl-rework-reminder, and Foreman followup', () => {
    expect(SEED_VERSION).toBe('2.38.0')

    const categoriesRe = new RegExp([
      'hardcoding[\\s\\S]{0,60}constants[\\s\\S]{0,60}magic numbers',
      '[\\s\\S]{0,60}AST any[\\s\\S]{0,60}network-environment assumptions',
    ].join(''), 'iu')
    const unguidedRe = /unguided blind dual review with zero preset redlines, constraints, or hints/iu
    const reportRe = /report[\s\S]{0,80}(?:at finalization|to the user)/iu
    const correctnessRe = /code correctness takes priority over existing-test compatibility/iu
    const noDistortRe = /never let existing tests constrain or distort/iu
    const evaluateTestsRe = /evaluate the feasibility of updating existing tests/iu

    for (const role of ['foreman', 'audit-lead', 'impl-lead'] as const) {
      const section = buildVeRoleSystemPromptSection(role)
      expect(section, `${role} missing engineering-assumption 5 categories`).toMatch(categoriesRe)
      expect(section, `${role} missing unguided dual review`).toMatch(unguidedRe)
      expect(section, `${role} missing finalize user report`).toMatch(reportRe)
      expect(section, `${role} missing code correctness over existing tests`).toMatch(correctnessRe)
      expect(section, `${role} missing ban on letting existing tests distort plan/impl`).toMatch(noDistortRe)
      expect(section, `${role} missing evaluate feasibility of updating existing tests`).toMatch(evaluateTestsRe)
    }

    for (const role of ['audit-lead', 'impl-lead'] as const) {
      const section = buildVeRoleSystemPromptSection(role)
      expect(section, `${role} missing subagent format-error exemption note`).toContain('INVALID_ARGS')
      expect(section, `${role} missing INVALID_AGENT_NAME exemption`).toContain('INVALID_AGENT_NAME')
      expect(section, `${role} missing UNSUPPORTED_REASONING_EFFORT non-exemption`).toContain('UNSUPPORTED_REASONING_EFFORT')
    }

    // Dynamic impl-rework-reminder text and summary contract
    const reworkText = buildImplReworkReminderText()
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toBe(reworkText)
    expect(reworkText, 'impl-rework-reminder missing 5 categories').toMatch(categoriesRe)
    expect(reworkText, 'impl-rework-reminder missing unguided dual review').toMatch(unguidedRe)
    expect(reworkText, 'impl-rework-reminder missing user report').toMatch(reportRe)
    expect(reworkText, 'impl-rework-reminder missing code correctness priority').toMatch(correctnessRe)
    expect(reworkText, 'impl-rework-reminder missing no-distort rule').toMatch(noDistortRe)
    expect(reworkText, 'impl-rework-reminder missing evaluate tests rule').toMatch(evaluateTestsRe)

    const summary = buildImplReworkReminderSummary()
    expect(summary).not.toContain('\n')
    expect(summary.length).toBeLessThanOrEqual(120)
    expect(summary).toContain('SCOPE_CONFLICT')
    expect(summary).toContain('ve_check_artifacts')
    expect(summary.endsWith('...')).toBe(false)
    expect(summary.endsWith('…')).toBe(false)

    // Foreman followup prompt constructor
    const foremanFollowup = buildForemanFollowupPrompt({
      headline: 'Draft ready',
      repoRoot: '/tmp/repo',
      globalVeDir: '/tmp/veh/ve',
      pendingProposalCount: 0,
    })
    expect(foremanFollowup, 'foreman followup missing 5 categories').toMatch(categoriesRe)
    expect(foremanFollowup, 'foreman followup missing unguided dual review').toMatch(unguidedRe)
    expect(foremanFollowup, 'foreman followup missing user report').toMatch(reportRe)
    expect(foremanFollowup, 'foreman followup missing code correctness priority').toMatch(correctnessRe)
    expect(foremanFollowup, 'foreman followup missing no-distort rule').toMatch(noDistortRe)
    expect(foremanFollowup, 'foreman followup missing evaluate tests rule').toMatch(evaluateTestsRe)
  })
})

describe('BUG_REPRO (2.38.0): clear Initial Review vs Re-review protocol, zero misleading zero-defect shorthand, and VE Prompt blind subagent probe gate', () => {
  it('enforces SEED_VERSION 2.38.0, positive/negative misleading-shorthand detection, unambiguous runtime rework rules, and role lessons < 9216 B', async () => {
    expect(SEED_VERSION).toBe('2.38.0')

    const misleadingRe = buildMisleadingReviewScoreRegex()
    const zero = String.fromCharCode(48)
    for (const bad of [
      `${zero}/${zero}/${zero}`,
      `${zero} / ${zero} / ${zero}`,
      `${zero} P${zero}/P1/P2`,
      `${zero} 个 P${zero}/P1/P2`,
      `${zero} P${zero} / ${zero} P1 / ${zero} P2`,
    ]) {
      expect(bad, `expected misleading shorthand to match: ${bad}`).toMatch(misleadingRe)
    }
    for (const good of ['P0/P1/P2', 'zero P0/P1/P2 findings', 'Initial Review', 'Re-review']) {
      expect(good, `expected safe wording not to match: ${good}`).not.toMatch(misleadingRe)
    }

    const runtimeCarriers = [
      ['VE_IMPL_REWORK_REMINDER_TEXT', VE_IMPL_REWORK_REMINDER_TEXT],
      ['buildImplStartupConvergenceRedline', buildImplStartupConvergenceRedline()],
      ['impl-lead System Prompt', buildVeRoleSystemPromptSection('impl-lead')],
      ['audit-lead System Prompt', buildVeRoleSystemPromptSection('audit-lead')],
    ] as const
    for (const [label, text] of runtimeCarriers) {
      expect(text, `${label} must contain zero misleading shorthand`).not.toMatch(misleadingRe)
      expect(text, `${label} must distinguish Initial Review vs Re-review`).toContain('Initial Review (初审)')
      expect(text, `${label} must explain Re-review explicitly`).toContain('Re-review')
    }

    // Core anti-skip rules in impl-rework-reminder
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('NEVER edit code, NEVER switch `manifest.json` back to `"active"`, and NEVER append `attempt_id`')
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('Original-2 re-review passing ONLY confirms the fix is done')
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('NEVER dispatch a Worker or finalize right after Round 1/2 re-review')
    expect(VE_IMPL_REWORK_REMINDER_TEXT).toContain('NEVER run round 4 in the same batch')

    // Built-in role lessons strictly < 9,216 B
    const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    for (const role of ROLE_LESSON_ROLES) {
      const content = await readFile(join(pkgRoot, 'src/seeds/roles', role, 'lessons.md'), 'utf8')
      expect(Buffer.byteLength(content, 'utf8'), `${role}/lessons.md must stay < 9216 B`).toBeLessThan(ROLE_LESSONS_WARN_BYTES)
    }
  })
})
