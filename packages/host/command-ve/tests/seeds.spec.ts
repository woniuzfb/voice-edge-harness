import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '../src/path-safety.ts'
import {
  CONSTITUTION_FILE,
  ensureSeeds,
  readSeedMeta,
  SEED_FILES,
  SEED_VERSION,
  sidecarFilename,
} from '../src/seeds.ts'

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

  it('defaults to SEED_VERSION 2.9.0 with bundled Oracle-1/3/4/5 seed contracts and upgrades 2.0.0 baselines without seedOverrides', async () => {
    expect(SEED_VERSION).toBe('2.9.0')

    const assertBundledKickoffRedlines = (content: string): void => {
      expect(content).toContain('versions/vNNN.md')
      expect(content).toContain('versions/v(NNN+1).md')
      expect(content).toContain('严禁原地覆写')
      expect(content).toContain('`check`')
      expect(content).toContain('/ve check <draft_id>')
      expect(content).toContain('包工头（Foreman）与 Team Lead 职责边界（允许只读查码 + 7 条硬红线）')
      expect(content).toContain('只读查看仓库相关代码')
      expect(content).toContain('严禁越权代替 Team Lead 找根因或预设修复方案')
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
    }

    // 1. Default zero-option ensureSeeds(targetDir) uses SEED_VERSION 2.9.0 and real bundled seeds
    const freshDir = await mkdtemp(join(tmpdir(), 've-seeds-default-'))
    tempDirs.push(freshDir)
    const freshReport = await ensureSeeds(freshDir)
    expect(freshReport.seedVersion).toBe('2.9.0')
    expect(freshReport.sidecars).toEqual([])
    const freshMeta = await readSeedMeta(freshDir)
    expect(freshMeta?.seed_version).toBe('2.9.0')
    expect(freshMeta?.files[CONSTITUTION_FILE]).toBeUndefined()

    const freshKickoff = await readFile(join(freshDir, '00-kickoff.md'), 'utf8')
    assertBundledKickoffRedlines(freshKickoff)

    // Oracle-1/3/4/5: 01-prompt-spec.md, 02-team-workflow.md, 04-compare-backprop.md, templates/*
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
    expect(freshSpec).toContain('免除无意义的交叉质询轮次直接收敛')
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
    expect(freshWorkflow).toContain('免除无意义的交叉质询轮次直接收敛')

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
    expect(freshTaskTemplate).toContain('免除无意义的交叉质询轮次直接收敛')
    expect(freshTaskTemplate).toContain('不适用同对象双审的零缺陷豁免条款')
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
    expect(freshAuditTemplate).toContain('/ve revise <draft_id> [instruction]')
    expect(freshAuditTemplate).toContain('自然语言或任意格式的本地评审文件（不要求格式）')
    expect(freshAuditTemplate).toContain('未提供 `instruction` 时直接唤醒包工头提问等待用户补充')
    expect(freshAuditTemplate).toContain('必然唤醒包工头')
    expect(freshAuditTemplate).not.toContain('/ve revise <draft_id> <instruction>')
    expect(freshAuditTemplate).not.toContain('--import')
    expect(freshAuditTemplate).not.toContain('<review_json_path>')
    expect(freshAuditTemplate).not.toContain('<instruction_or_review_path>')
    expect(freshAuditTemplate).toContain('严禁自定义键名')
    expect(freshAuditTemplate).toContain('FIXED_IN_V002')
    expect(freshAuditTemplate).toContain('status: "FIXED"')
    expect(freshAuditTemplate).toContain('fixed_in_version: "versions/vNNN.md"')
    expect(freshAuditTemplate).toContain('免除无意义的交叉质询轮次直接收敛')

    const freshCompareTemplate = await readFile(join(freshDir, 'templates/compare-team-vs-degraded.template.md'), 'utf8')
    expect(freshCompareTemplate).toContain('不适用同对象双审的零缺陷豁免条款')
    expect(freshCompareTemplate).toContain('即便双方各自 0 缺陷仍须强制执行')

    const oldKickoffV200 = [
      '# 00 — 任务启动与包工头草稿规范（Kickoff）',
      '',
      '1. 使用 `/ve task <需求>` 创建持久化草稿目录 `.memory/foreman/drafts/<draft_id>/`，落盘不可变版本 `v001.md` 与 `state.json`。',
      '2. 保留字保护：`/ve task review ...` 始终进入新建任务草稿流程，不会误触发 `/ve review`。',
      '3. 附件守门：仅 `task`、`resume`、`revise` 允许携带附件；裸 `/ve`、`audit`、`freeze`、`review`、`decide`、`status` 携带附件必须立即拒绝且不触发模型调用。',
      '4. `/ve status` 保持严格纯只读与零磁盘写入。',
      '',
    ].join('\n')

    // 2. Unmodified 2.0.0 00-kickoff.md upgrades in place to 2.9.0 while CONSTITUTION.md is NEVER overwritten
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
    expect(upgradeReport.seedVersion).toBe('2.9.0')
    expect(upgradeReport.actions['00-kickoff.md']).toBe('upgraded')
    const upgradedKickoff = await readFile(join(upgradeDir, '00-kickoff.md'), 'utf8')
    assertBundledKickoffRedlines(upgradedKickoff)
    expect(upgradeReport.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(upgradeDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
    expect(existsSync(join(upgradeDir, 'CONSTITUTION.seed-v2.9.0.md'))).toBe(true)
    const upgradedMeta = await readSeedMeta(upgradeDir)
    expect(upgradedMeta?.seed_version).toBe('2.9.0')
    expect(upgradedMeta?.files[CONSTITUTION_FILE]).toBeUndefined()

    // 3. User-edited 2.0.0 00-kickoff.md is preserved and real bundled 2.9.0 is written to 00-kickoff.seed-v2.9.0.md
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
    expect(editedReport.seedVersion).toBe('2.9.0')
    expect(editedReport.actions['00-kickoff.md']).toBe('sidecar')
    expect(editedReport.sidecars).toEqual(['00-kickoff.seed-v2.9.0.md'])
    expect(await readFile(join(editedDir, '00-kickoff.md'), 'utf8')).toBe(userEditedKickoff)
    const sidecarKickoff = await readFile(join(editedDir, '00-kickoff.seed-v2.9.0.md'), 'utf8')
    assertBundledKickoffRedlines(sidecarKickoff)
  })

  it('BUG_REPRO & PRESERVATION: all 4 seeds/templates enforce language-agnostic lint/pre-commit gates without single-repo hardcoding', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-lint-contract-'))
    tempDirs.push(targetDir)

    const report = await ensureSeeds(targetDir)
    expect(report.seedVersion).toBe('2.9.0')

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
    const customConstitution = '# Custom user constitution preserved across 2.9.0\n'
    await writeFile(join(targetDir, CONSTITUTION_FILE), customConstitution, 'utf8')
    const rerun = await ensureSeeds(targetDir)
    expect(rerun.actions[CONSTITUTION_FILE]).toBe('sidecar')
    expect(await readFile(join(targetDir, CONSTITUTION_FILE), 'utf8')).toBe(customConstitution)
  })

  it('DOC_AND_SEED_SENTINEL: enforces Oracle-5/6/7 contracts across all 7 non-constitution seeds and templates', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 've-seeds-sentinel-'))
    tempDirs.push(targetDir)

    const report = await ensureSeeds(targetDir)
    expect(report.seedVersion).toBe('2.9.0')

    const readSeed = (rel: string): Promise<string> => readFile(join(targetDir, rel), 'utf8')
    const kickoff = await readSeed('00-kickoff.md')
    const spec = await readSeed('01-prompt-spec.md')
    const workflow = await readSeed('02-team-workflow.md')
    const backprop = await readSeed('04-compare-backprop.md')
    const taskTemplate = await readSeed('templates/team-task-prompt.template.md')
    const auditTemplate = await readSeed('templates/prompt-audit-team.template.md')
    const compareTemplate = await readSeed('templates/compare-team-vs-degraded.template.md')

    // Oracle-1/4 seed contract: /ve audit mutable-only, FROZEN uses /ve revise <draft_id> [instruction],
    // optional instruction (natural language / format-agnostic local review file / attachments; Foreman asks user if omitted),
    // zero CLI review_json_path / --import
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['templates/prompt-audit-team.template.md', auditTemplate],
    ] as const) {
      expect(content, `${name} must limit /ve audit to mutable drafts`).toContain('可变草稿')
      expect(content, `${name} must direct FROZEN drafts to /ve revise <draft_id> [instruction]`).toContain('/ve revise <draft_id> [instruction]')
      expect(content, `${name} must allow natural language or format-agnostic local review file`).toContain('自然语言或任意格式的本地评审文件（不要求格式）')
      expect(content, `${name} must wake Foreman to ask user when instruction is omitted`).toContain('未提供 `instruction` 时直接唤醒包工头提问等待用户补充')
      expect(content, `${name} must always wake Foreman`).toContain('必然唤醒包工头')
      expect(content, `${name} must not require mandatory <instruction>`).not.toContain('/ve revise <draft_id> <instruction>')
    }

    for (const [name, content] of [
      ['00-kickoff.md', kickoff],
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['04-compare-backprop.md', backprop],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['templates/compare-team-vs-degraded.template.md', compareTemplate],
    ] as const) {
      expect(content, `${name} must not expose --import in user commands`).not.toContain('--import')
      expect(content, `${name} must not expose <review_json_path> in user commands`).not.toContain('<review_json_path>')
      expect(content, `${name} must not expose <instruction_or_review_path> in user commands`).not.toContain('<instruction_or_review_path>')
    }

    // Oracle-5: Re-review (original raising reviewer) vs Fresh-Pair blind review (zero prior-findings context)
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
    ] as const) {
      expect(content, `${name} must route re-review to original raising reviewer`).toContain('原提出问题的 reviewer')
      expect(content, `${name} must forbid prior-findings context in Fresh-Pair reviews`).toContain('严禁注入任何此前审查出的问题上下文')
      expect(content, `${name} must eliminate Fresh-Pair re-review confusion`).not.toContain('Fresh-Pair 复审')
      expect(content, `${name} must eliminate Fresh-Pair re-verify confusion`).not.toContain('换新 Fresh-Pair 复验')
    }

    // Oracle-6: Cross-blind review first -> cross-confirmation for single-reviewer findings -> 2-reviewer confirmation required
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['04-compare-backprop.md', backprop],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
      ['templates/compare-team-vs-degraded.template.md', compareTemplate],
    ] as const) {
      expect(content, `${name} must require independent cross-blind review first`).toContain('互不见对方结论执行独立交叉盲审')
      expect(content, `${name} must require cross-confirmation`).toContain('交叉确认')
      expect(content, `${name} must require two-reviewer detection or confirmation for accepted findings`).toContain(
        '任何最终采信/落盘的有效问题必须经过 2 位 reviewer 同时检出或经交叉确认达成双审确认',
      )
    }

    // Same-target dual review: single-reviewer findings trigger cross-confirmation
    for (const [name, content] of [
      ['01-prompt-spec.md', spec],
      ['02-team-workflow.md', workflow],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/prompt-audit-team.template.md', auditTemplate],
    ] as const) {
      expect(content, `${name} must mention single-reviewer findings triggering cross-confirmation`).toContain('落单问题')
    }

    // Stage 4 disjoint-dimension comparison: zero-defect waiver does not apply; mandatory cross-confirmation
    for (const [name, content] of [
      ['04-compare-backprop.md', backprop],
      ['templates/team-task-prompt.template.md', taskTemplate],
      ['templates/compare-team-vs-degraded.template.md', compareTemplate],
    ] as const) {
      expect(content, `${name} must forbid prior-findings context in stage 4 blind review`).toContain('严禁注入任何此前审查出的问题上下文')
      expect(content, `${name} must enforce mandatory cross-confirmation for disjoint dimensions`).toContain('零缺陷豁免条款')
    }
    expect(compareTemplate).toContain('步骤 1（独立交叉盲审，互不见对方结论、零历史问题注入）')
    expect(compareTemplate).toContain('步骤 2（强制并发交叉确认 / 交叉质询，不适用零缺陷豁免）')

    // Oracle-7: Foreman no-nonsense / no-obvious-choice questioning hard constraint
    for (const [name, content] of [
      ['00-kickoff.md', kickoff],
      ['01-prompt-spec.md', spec],
    ] as const) {
      expect(content, `${name} must enforce Foreman questioning hard constraint`).toContain(
        '包工头不得向用户问废话，不得提问任何显而易见的选择给用户',
      )
    }
  })
})
