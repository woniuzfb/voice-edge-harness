import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findUnresolvedPlaceholders } from '../src/drafts.ts'
import { sha256Hex } from '../src/path-safety.ts'
import {
  CONSTITUTION_FILE,
  ensureSeeds,
  readSeedMeta,
  SEED_FILES,
  SEED_VERSION,
  sidecarFilename,
} from '../src/seeds.ts'
import type { VeDecisionKind } from '../src/types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Lossless seed initialization & CONSTITUTION exclusion (Oracle 2)', () => {
  it('initializes all seeds, excludes CONSTITUTION.md from meta.json, and handles idempotent reruns', async () => {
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
    expect(meta!.files[CONSTITUTION_FILE]).toBeUndefined()
    expect(meta!.files['00-kickoff.md']).toBeDefined()

    // Second run with same version leaves every file unchanged
    const second = await ensureSeeds(targetDir, { seedVersion: '2.0.0' })
    for (const rel of SEED_FILES) {
      expect(second.actions[rel]).toBe('unchanged')
    }
    expect(second.sidecars).toEqual([])
  })

  it('auto-upgrades unmodified regular seeds, sidecars user-edited seeds, and NEVER auto-upgrades CONSTITUTION.md', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-upgrade-'))
    tempDirs.push(targetDir)

    await ensureSeeds(targetDir, { seedVersion: '2.0.0' })
    const originalConstitution = await readFile(join(targetDir, CONSTITUTION_FILE), 'utf8')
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

    // Unmodified 00-kickoff.md auto-upgrades in place
    expect(upgraded.actions['00-kickoff.md']).toBe('upgraded')
    expect(await readFile(join(targetDir, '00-kickoff.md'), 'utf8')).toBe('# Upgraded Kickoff v2.1.0\n')

    // User-modified 01-prompt-spec.md preserved + sidecar written
    expect(upgraded.actions['01-prompt-spec.md']).toBe('sidecar')
    expect(await readFile(join(targetDir, '01-prompt-spec.md'), 'utf8')).toBe(customSpec)
    expect(await readFile(join(targetDir, '01-prompt-spec.seed-v2.1.0.md'), 'utf8')).toBe('# Upgraded Prompt Spec v2.1.0\n')

    // CONSTITUTION.md NEVER auto-overwritten even though untouched; only sidecar written
    expect(upgraded.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(targetDir, CONSTITUTION_FILE), 'utf8')).toBe(originalConstitution)
    expect(await readFile(join(targetDir, 'CONSTITUTION.seed-v2.1.0.md'), 'utf8')).toBe('# New Official Constitution v2.1.0\n')
    expect(upgraded.sidecars).toContain('CONSTITUTION.seed-v2.1.0.md')
    expect(upgraded.sidecars).toContain('01-prompt-spec.seed-v2.1.0.md')
  })

  it('handles non-.md sidecar names and malformed meta.json gracefully', async () => {
    expect(sidecarFilename('notes.txt', '3.0.0')).toBe('notes.txt.seed-v3.0.0.md')
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-corrupt-'))
    tempDirs.push(targetDir)
    await writeFile(join(targetDir, 'meta.json'), '{corrupt')
    expect(await readSeedMeta(targetDir)).toBeNull()
    await writeFile(join(targetDir, 'meta.json'), JSON.stringify({ seed_version: 123, files: null }))
    expect(await readSeedMeta(targetDir)).toBeNull()

    // Existing file without valid meta.json falls back to currentHash and sidecars on mismatch
    await writeFile(join(targetDir, '00-kickoff.md'), '# Pre-existing custom kickoff\n', 'utf8')
    const report = await ensureSeeds(targetDir, { seedVersion: '2.2.0' })
    expect(report.actions['00-kickoff.md']).toBe('sidecar')
  })

  it('defaults to SEED_VERSION 2.12.0 with bundled Oracle-1/3/4/5/6/7 seed contracts and upgrades 2.0.0 baselines without seedOverrides', async () => {
    expect(SEED_VERSION).toBe('2.12.0')

    const assertBundledKickoffRedlines = (content: string): void => {
      expect(content).toContain('versions/vNNN.md')
      expect(content).toContain('versions/v(NNN+1).md')
      expect(content).toContain('严禁原地覆写')
      expect(content).toContain('`check`')
      expect(content).toContain('/ve check <draft_id>')
      expect(content).toContain('仅 `task`、`resume` 允许携带附件')
      expect(content).toContain('任意有效 `/ve` 命令入口先同步全局 `$VEH_HOME/ve` 未改 seeds')
      expect(content).toContain('严禁越权代替 Team Lead 找根因或预设修复方案')
      expect(content).toContain('包工头（Foreman）与 Team Lead 职责边界（允许只读查码 + 7 条硬红线）')
      expect(content).toContain('只读查看仓库相关代码')
      expect(content).toContain('100% 完整传递交由下游 Team Lead 独立溯源')
      expect(content).toContain('严禁修改生产源码或测试代码')
      expect(content).toContain('严禁运行测试或复现命令')
      expect(content).toContain('严禁提前预设具体代码实现或修复方案')
      expect(content).toContain('严禁派生或启动 Team Lead')
      expect(content).toContain('严禁直接写入 `.memory/prompt/`')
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

    // 1. Default zero-option ensureSeeds(targetDir) uses SEED_VERSION 2.12.0 and real bundled seeds
    const freshDir = await mkdtemp(join(tmpdir(), 've-seeds-default-'))
    tempDirs.push(freshDir)
    const freshReport = await ensureSeeds(freshDir)
    expect(freshReport.seedVersion).toBe('2.12.0')
    expect(freshReport.sidecars).toEqual([])
    const freshMeta = await readSeedMeta(freshDir)
    expect(freshMeta?.seed_version).toBe('2.12.0')
    expect(freshMeta?.files[CONSTITUTION_FILE]).toBeUndefined()

    const freshKickoff = await readFile(join(freshDir, '00-kickoff.md'), 'utf8')
    assertBundledKickoffRedlines(freshKickoff)

    // Oracle-1/3/4/5/6/7: 01-prompt-spec.md, 02-team-workflow.md, 04-compare-backprop.md, templates/*
    const freshSpec = await readFile(join(freshDir, '01-prompt-spec.md'), 'utf8')
    expect(freshSpec).toContain('包工头与用户均严禁原地覆写')
    expect(freshSpec).toContain('/ve audit')
    expect(freshSpec).toContain('终态草稿严禁改写版本文件或静默沿用漂移哈希')
    expect(freshSpec).toContain('.memory/prompt/{draft_id}.md')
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
    expect(freshSpec).toContain('historical blocking P0/P1 ... is OPEN')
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
    expect(freshWorkflow).toContain('0 P0/P1/P2')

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
    expect(freshTaskTemplate).toContain('.memory/prompt/{draft_id}.md')
    expect(freshTaskTemplate).not.toContain('_team_fix.md')
    expect(freshTaskTemplate).toContain('FROZEN_PROOF.task_slug')
    expect(freshTaskTemplate).toContain('剥离外层定稿代码块围栏（如有）与 `FROZEN_PROOF` 块后的无自引用规范正文 SHA-256')
    expect(freshTaskTemplate).toContain('> 本版 Prompt 设计要点摘要')
    expect(freshTaskTemplate).toContain('run_id = YYYY-MM-DD_HHMM_{task_slug}')
    expect(freshTaskTemplate).toContain('drafts/{draft_id}/')
    expect(freshTaskTemplate).toContain('prompt/{draft_id}.md')
    expect(freshTaskTemplate).toContain('report/{run_ts}_{task_slug}/')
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
      '1. 使用 `/ve task <需求>` 创建持久化草稿目录 `.memory/foreman/drafts/<draft_id>/`，落盘不可变版本 `v001.md` 与 `state.json`。',
      '2. 保留字保护：`/ve task review ...` 始终进入新建任务草稿流程，不会误触发 `/ve review`。',
      '3. 附件守门：仅 `task`、`resume`、`revise` 允许携带附件；裸 `/ve`、`audit`、`freeze`、`review`、`decide`、`status` 携带附件必须立即拒绝且不触发模型调用。',
      '4. `/ve status` 保持严格纯只读与零磁盘写入。',
      '',
    ].join('\n')

    // 2. Unmodified 2.0.0 00-kickoff.md upgrades in place to 2.12.0 while CONSTITUTION.md is NEVER overwritten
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
    expect(upgradeReport.seedVersion).toBe('2.12.0')
    expect(upgradeReport.actions['00-kickoff.md']).toBe('upgraded')
    const upgradedKickoff = await readFile(join(upgradeDir, '00-kickoff.md'), 'utf8')
    assertBundledKickoffRedlines(upgradedKickoff)
    expect(upgradeReport.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
    expect(existsSync(join(upgradeDir, 'CONSTITUTION.seed-v2.12.0.md'))).toBe(true)
    const upgradedMeta = await readSeedMeta(upgradeDir)
    expect(upgradedMeta?.seed_version).toBe('2.12.0')
    expect(upgradedMeta?.files[CONSTITUTION_FILE]).toBeUndefined()

    // 3. User-edited 2.0.0 00-kickoff.md is preserved and real bundled 2.12.0 is written to 00-kickoff.seed-v2.12.0.md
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
    expect(editedReport.seedVersion).toBe('2.12.0')
    expect(editedReport.actions['00-kickoff.md']).toBe('sidecar')
    expect(editedReport.sidecars).toEqual(['00-kickoff.seed-v2.12.0.md'])
    expect(await readFile(join(editedDir, '00-kickoff.md'), 'utf8')).toBe(userEditedKickoff)
    const sidecarKickoff = await readFile(join(editedDir, '00-kickoff.seed-v2.12.0.md'), 'utf8')
    assertBundledKickoffRedlines(sidecarKickoff)
  })

  it('BUG_REPRO & PRESERVATION: all 4 seeds/templates enforce language-agnostic lint/pre-commit gates without single-repo hardcoding', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-lint-contract-'))
    tempDirs.push(targetDir)

    const report = await ensureSeeds(targetDir)
    expect(report.seedVersion).toBe('2.12.0')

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

    // PRESERVATION: CONSTITUTION.md remains excluded from meta.json and untouched on re-run
    const meta = await readSeedMeta(targetDir)
    expect(meta?.files[CONSTITUTION_FILE]).toBeUndefined()
    const customConstitution = '# Custom user constitution preserved across 2.12.0\n'
    await writeFile(join(targetDir, CONSTITUTION_FILE), customConstitution, 'utf8')
    const rerun = await ensureSeeds(targetDir)
    expect(rerun.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(targetDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
  })

  it('DOC_AND_SEED_SENTINEL: enforces Oracle-6/7 Mode A & Mode B contracts, wait_agent, and zero /ve revise residue across all non-constitution seeds', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-sentinel-'))
    tempDirs.push(targetDir)

    const report = await ensureSeeds(targetDir)
    expect(report.seedVersion).toBe('2.12.0')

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
      expect(content, `${name} must forbid prior-findings context in Fresh-Pair blind reviews`).toContain('严禁注入任何此前审查出的问题上下文')
    }

    // Sentinel Group 1: Mode A (iterable/fixable 5-step strong closure loop; zero relaxed phrasing)
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTemplate],
    ] as const) {
      expect(content, `${name} must route re-review to original 2 reviewers`).toContain('原 2 位 reviewer')
      expect(content, `${name} must mandate Fresh-Pair 0 P0/P1/P2 closure`).toContain('0 P0/P1/P2')
      expect(content, `${name} must forbid optional Fresh-Pair dispatch`).not.toContain('按需派发')
      expect(content, `${name} must forbid optional Fresh-Pair entry`).not.toContain('按需进入')
      expect(content, `${name} must forbid light re-check shortcut`).not.toContain('轻复核')
      expect(content, `${name} must forbid skipping Focus swap on zero findings`).not.toContain('免除无意义的交叉质询轮次直接收敛')
      expect(content, `${name} must remove single-reviewer-only cross-confirm phrasing`).not.toContain('落单问题')
      expect(content, `${name} must eliminate Fresh-Pair re-review confusion`).not.toContain('Fresh-Pair 复审')
      expect(content, `${name} must eliminate Fresh-Pair re-verify confusion`).not.toContain('换新 Fresh-Pair 复验')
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
      expect(content, `${name} must forbid optional Fresh-Pair dispatch`).not.toContain('按需派发')
      expect(content, `${name} must forbid light re-check shortcut`).not.toContain('轻复核')
    }
    expect(backprop).toContain('阶段 5（对比返工）')
    expect(compareTemplate).toContain('阶段 5（对比返工）')
    expect(compareTemplate).toContain('步骤 1（首轮各自 Focus 独立盲审 → 强制互换 Focus 再盲审，零历史问题注入）')
    expect(compareTemplate).toContain('步骤 2（审出问题或分歧时并发交叉盘问确认有效结论/问题）')
    expect(auditTemplate).toContain('`/ve resume` + `/ve audit --loop`')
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

  it('BUG_REPRO: enforces 2.12.0 Foreman props admission/disclosure and 2.11.0->2.12.0 lossless upgrade without seedOverrides', async () => {
    expect(SEED_VERSION).toBe('2.12.0')

    const assertForemanPropsConvergenceAndDisclosure = (name: string, content: string): void => {
      // 1. Foreman producer boundary
      expect(content, `${name} must reference pending_global_backprop.jsonl`).toContain('.memory/ve/pending_global_backprop.jsonl')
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
    expect(freshReport.seedVersion).toBe('2.12.0')
    expect(freshReport.sidecars).toEqual([])

    const foremanPropSeeds = [
      '00-kickoff.md',
      '04-compare-backprop.md',
    ] as const

    for (const relPath of foremanPropSeeds) {
      const text = await readFile(join(freshDir, relPath), 'utf8')
      assertForemanPropsConvergenceAndDisclosure(relPath, text)
    }

    // Oracle 1: 2.11.0 -> 2.12.0 lossless upgrade without seedOverrides
    const oldKickoffV211 = '# 00 — Kickoff（v2.11.0 baseline）\n'
    const oldBackpropV211 = '# 04 — 对比评审与反向传播规范（v2.11.0 baseline）\n'
    const oldTemplateV211 = '# Team Task Prompt Template（v2.11.0 baseline）\n'
    const oldWorkflowV211 = '# 02 — Team Lead 执行与 Fresh-Pair 审查规范（v2.11.0 baseline）\n'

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
    expect(reportA.seedVersion).toBe('2.12.0')
    expect(reportA.actions['00-kickoff.md']).toBe('upgraded')
    expect(reportA.actions['04-compare-backprop.md']).toBe('upgraded')
    expect(reportA.actions['templates/team-task-prompt.template.md']).toBe('upgraded')
    expect(reportA.actions['02-team-workflow.md']).toBe('upgraded')
    expect(reportA.actions[CONSTITUTION_FILE]).toBe('unchanged')
    expect(reportA.sidecars).toEqual([])
    const metaA = await readSeedMeta(scenarioADir)
    expect(metaA?.seed_version).toBe('2.12.0')
    expect(metaA?.files[CONSTITUTION_FILE]).toBeUndefined()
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
    const customConstitution = '# Custom user constitution for 2.11.0->2.12.0 sidecar test\n'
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
    expect(reportB.seedVersion).toBe('2.12.0')
    expect(reportB.actions['00-kickoff.md']).toBe('sidecar')
    expect(reportB.actions['04-compare-backprop.md']).toBe('sidecar')
    expect(reportB.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(scenarioBDir, '00-kickoff.md'), 'utf8')).toBe(customKickoff)
    expect(await readFile(join(scenarioBDir, '04-compare-backprop.md'), 'utf8')).toBe(customBackprop)
    expect(await readFile(join(scenarioBDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
    expect(reportB.sidecars).toContain('00-kickoff.seed-v2.12.0.md')
    expect(reportB.sidecars).toContain('04-compare-backprop.seed-v2.12.0.md')
    expect(reportB.sidecars).toContain('CONSTITUTION.seed-v2.12.0.md')
    assertForemanPropsConvergenceAndDisclosure(
      '00-kickoff.seed-v2.12.0.md',
      await readFile(join(scenarioBDir, '00-kickoff.seed-v2.12.0.md'), 'utf8'),
    )
    assertForemanPropsConvergenceAndDisclosure(
      '04-compare-backprop.seed-v2.12.0.md',
      await readFile(join(scenarioBDir, '04-compare-backprop.seed-v2.12.0.md'), 'utf8'),
    )
    const metaB = await readSeedMeta(scenarioBDir)
    expect(metaB?.seed_version).toBe('2.12.0')
    expect(metaB?.files[CONSTITUTION_FILE]).toBeUndefined()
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

describe('BUG_REPRO (R1, R2, R3, R4): Seed contracts for Foreman boundaries, dual-scope lessons/props, rework workflows, and Fresh-Pair / small-change discipline', () => {
  it('BUG_REPRO (R1): 00-kickoff.md and 01-prompt-spec.md enforce three-tier write boundary and persistent multi-turn no-unauthorized-edit constraint', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-r1-'))
    tempDirs.push(targetDir)
    await ensureSeeds(targetDir)

    for (const relPath of ['00-kickoff.md', '01-prompt-spec.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      expect(content, `${relPath} must state no file modifications without explicit user authorization`).toMatch(
        /(未经用户明确授权|没有用户.*明确授权)/,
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
    expect(auditTemplate).toContain('.memory/ve/03-lessons.md')
    expect(auditTemplate).toContain('.memory/ve/history/')
    expect(auditTemplate).toContain('pending_global_backprop.jsonl')
    expect(auditTemplate).toContain('03-lessons.stats.json')
    expect(auditTemplate).toContain('ARCHIVE.md')
    expect(auditTemplate).toContain('~/.veh/ve/')

    for (const relPath of ['01-prompt-spec.md', 'templates/prompt-audit-team.template.md'] as const) {
      const content = await readFile(join(targetDir, relPath), 'utf8')
      const reworkIdx = content.indexOf('完结后返工流程')
      expect(reworkIdx, `${relPath} must contain 完结后返工流程 section`).toBeGreaterThan(0)
      const regularSection = content.slice(0, reworkIdx)
      expect(regularSection, `${relPath} regular audit closure must mandate writing repo-local lessons to .memory/ve/03-lessons.md`).toMatch(
        /(?:必须|强制)[\s\S]{0,260}\.memory\/ve\/03-lessons\.md/,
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
      expect(content, `${relPath} must document draft:<draft_id> or foreman: run_id provenance`).toMatch(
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
      expect(reworkSection, `${relPath} rework must require post-rework repo-local lesson written to .memory/ve/03-lessons.md`).toContain('.memory/ve/03-lessons.md')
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
      expect(reworkSection, `${relPath} rework must cap post-finalize rework at <= 2 rounds`).toMatch(/(?:≤|<=)\s*2\s*轮/)
      expect(reworkSection, `${relPath} rework must enforce state-machine compatibility on rework`).toMatch(/DEGRADED_FAILED|BASE_MISMATCH/)
      expect(reworkSection, `${relPath} rework must mandate post-rework lesson appended to .memory/ve/03-lessons.md`).toContain('.memory/ve/03-lessons.md')
      expect(reworkSection, `${relPath} rework lesson must include report document links`).toMatch(/(?:07_post_finalize_rework|06_finalize\.md|链接)/)
    }
  })

  it('BUG_REPRO (R4): all 6 workflow/review seeds enforce Fresh-Pair zero-edit-history leak, no extra focus restrictions, and small-change single-round Fail-Closed criteria', async () => {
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
      expect(content, `${relPath} must forbid mentioning Lead edits or history to Fresh-Pair`).toMatch(
        /(修正过的内容|历史修改脉络|Lead.*修正)/,
      )
      expect(content, `${relPath} must forbid restricting Fresh-Pair focus beyond Focus split`).toMatch(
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
