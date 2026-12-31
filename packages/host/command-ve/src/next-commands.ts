/**
 * Single-source-of-truth formatter for copy-pasteable "Next Executable Commands"
 * blocks across all three VE roles (`foreman`, `audit-lead`, `impl-lead`).
 *
 * Guarantees:
 * - Every command is explicitly expanded with concrete arguments (never optional-flag
 *   bracket placeholders like `[--read-only]` or `[--max-rounds N]`).
 * - Every command explicitly declares its execution session ownership
 *   (`[Current session]` / `[Separate new session]` or `[当前会话]` / `[独立新会话]`).
 * - Every command is rendered inside a fenced code block with a concise one-line purpose.
 *
 * @module @deepseek-ai/dsh-command-ve/next-commands
 */

import { DEFAULT_AUDIT_MAX_ROUNDS } from './cli.ts'
import { vePromptsDirRel } from './ve-paths.ts'

/** Execution session ownership label for a next executable command. */
export type NextCommandSessionScope = 'current' | 'new'

/** Output language locale for rendered next-command blocks. */
export type NextCommandLocale = 'en' | 'zh'

/** Canonical stop or closure scenario across `foreman`, `audit-lead`, and `impl-lead`. */
export type NextCommandScenario =
  | 'foreman_idle'
  | 'foreman_draft_ready'
  | 'foreman_frozen'
  | 'audit_ready'
  | 'audit_read_only_fix'
  | 'audit_escalated'
  | 'audit_frozen_blocked'
  | 'impl_pass'
  | 'impl_local_pass_only'
  | 'impl_human_decision'
  | 'impl_post_rework_closed'

/** One structured, directly copy-pasteable command entry. */
export interface NextExecutableCommandItem {
  /** Exact command string ready to copy-paste without optional-flag bracket placeholders. */
  readonly command: string
  /** Session ownership where the user should execute this command. */
  readonly sessionScope: NextCommandSessionScope
  /** Single-line explanation of what the command accomplishes. */
  readonly description: string
}

/** Options controlling command expansion and rendering for `formatNextExecutableCommands`. */
export interface NextCommandsOptions {
  /** Concrete draft identifier to substitute into draft-scoped commands. */
  readonly draftId?: string
  /** Output language locale (`'en'` default, or `'zh'`). */
  readonly locale?: NextCommandLocale
  /** Optional Markdown heading overriding the default section heading. */
  readonly heading?: string
  /** Whether to include `/ve review` when pending proposals or candidate backprop items exist. */
  readonly includeReview?: boolean
  /** Optional explicit `--max-rounds` cap for revisable audit commands (defaults to `DEFAULT_AUDIT_MAX_ROUNDS` when omitted or invalid). */
  readonly maxRounds?: number
}

function scopeLabel(scope: NextCommandSessionScope, locale: NextCommandLocale): string {
  if (locale === 'zh') {
    return scope === 'current' ? '[当前会话]' : '[独立新会话]'
  }
  return scope === 'current' ? '[Current session]' : '[Separate new session]'
}

function defaultHeading(locale: NextCommandLocale): string {
  return locale === 'zh' ? '### 下一步可执行命令' : '### Next Executable Commands'
}

/**
 * Build the ordered list of concrete, copy-pasteable next executable commands for a
 * given VE role stop or closure scenario.
 *
 * @param scenario - Canonical role stop or closure scenario.
 * @param options - Draft ID, locale, and optional flags controlling expanded commands.
 * @returns Ordered array of structured command items with explicit session ownership.
 */
export function getNextExecutableCommands(
  scenario: NextCommandScenario,
  options?: NextCommandsOptions,
): readonly NextExecutableCommandItem[] {
  const locale = options?.locale ?? 'en'
  const draftId = options?.draftId?.trim() || '<draft_id>'
  const includeReview = options?.includeReview === true
  const rawMaxRounds = options?.maxRounds
  const effectiveMaxRounds = typeof rawMaxRounds === 'number' && Number.isInteger(rawMaxRounds) && rawMaxRounds > 0
    ? rawMaxRounds
    : DEFAULT_AUDIT_MAX_ROUNDS
  const zh = locale === 'zh'

  const reviewItem: NextExecutableCommandItem = {
    command: '/ve review',
    sessionScope: 'current',
    description: zh
      ? '审查并裁决待处理的跨仓回传提案（pending proposals）。'
      : 'Inspect and review pending cross-repo backpropagation proposals.',
  }

  switch (scenario) {
    case 'foreman_idle': {
      const items: NextExecutableCommandItem[] = [
        {
          command: zh ? '/ve task 请在此填写具体需求描述' : '/ve task Describe your task requirement here',
          sessionScope: 'current',
          description: zh
            ? '在当前 Foreman 会话立项并创建新的持久化任务草稿。'
            : 'Start intake and create a new durable task draft in this Foreman session.',
        },
        {
          command: '/ve status',
          sessionScope: 'current',
          description: zh
            ? '只读查看当前仓库活跃草稿、种子版本与待审提案状态。'
            : 'Inspect active drafts, seed version, and pending proposals (read-only).',
        },
      ]
      if (includeReview) {
        items.push(reviewItem)
      }
      return items
    }

    case 'foreman_draft_ready': {
      const items: NextExecutableCommandItem[] = [
        {
          command: `/ve run audit ${draftId} --max-rounds ${effectiveMaxRounds}`,
          sessionScope: 'new',
          description: zh
            ? `启动可修订外部审查（最多 ${effectiveMaxRounds} 轮双盲审修订直至初审无缺陷收敛或末轮复审闭环）。`
            : `Launch revisable external audit (up to ${effectiveMaxRounds} dual-review round(s) until clean initial-review pass or terminal-round re-review closure).`,
        },
        {
          command: `/ve run audit ${draftId} --read-only`,
          sessionScope: 'new',
          description: zh
            ? '启动严格只读外部审查（仅输出审稿意见，不修改草稿文件）。'
            : 'Launch strictly read-only external audit (report findings without modifying draft files).',
        },
      ]
      items.push(
        {
          command: `/ve check ${draftId}`,
          sessionScope: 'current',
          description: zh
            ? '只读预检全部 7 项定稿门禁与草稿执行守卫。'
            : 'Run read-only pre-check across all 7 freeze gates and Draft Execution Guard.',
        },
        {
          command: `/ve resume ${draftId}`,
          sessionScope: 'current',
          description: zh
            ? '继续修订当前草稿或导入外部审查 JSON 报告。'
            : 'Continue revising this draft or import an external review JSON report.',
        },
        {
          command: `/ve freeze ${draftId}`,
          sessionScope: 'current',
          description: zh
            ? `通过全部 7 项门禁后定稿并导出冻结任务契约至 \`${vePromptsDirRel()}/\`。`
            : `Freeze and export the immutable task prompt to \`${vePromptsDirRel()}/\` once all 7 gates pass.`,
        },
        {
          command: `/ve run impl ${draftId}`,
          sessionScope: 'new',
          description: zh
            ? '执行 /ve freeze 定稿后，在独立新会话中启动实施 Team Lead 执行该冻结定稿：'
            : 'After freezing the draft with /ve freeze, start a separate new session to launch Implementation Team Lead:',
        },
      )
      if (includeReview) {
        items.push(reviewItem)
      }
      return items
    }

    case 'foreman_frozen': {
      const items: NextExecutableCommandItem[] = [
        {
          command: `/ve run impl ${draftId}`,
          sessionScope: 'new',
          description: zh
            ? '在独立新会话启动 Implementation Team Lead 执行已冻结任务契约。'
            : 'Launch Implementation Team Lead in a separate new session to execute the frozen prompt.',
        },
        {
          command: `/ve resume ${draftId}`,
          sessionScope: 'current',
          description: zh
            ? '如需修改已定稿契约，归档当前冻结版并派生新的可修订草稿。'
            : 'Archive the frozen export (`FROZEN -> SUPERSEDED`) and derive a new mutable draft if changes are needed.',
        },
      ]
      if (includeReview) {
        items.push(reviewItem)
      }
      return items
    }

    case 'audit_ready':
      return [
        {
          command: `/ve freeze ${draftId}`,
          sessionScope: 'current',
          description: zh
            ? '定稿并导出最终冻结任务契约（可直接在当前会话或 Foreman 会话执行）。'
            : 'Freeze and export the final immutable task prompt (run in this or the Foreman session).',
        },
        {
          command: `/ve run impl ${draftId}`,
          sessionScope: 'new',
          description: zh
            ? '定稿完成后，在独立新会话启动 Implementation Team Lead 开始实施。'
            : 'After freezing, open a separate new session and launch Implementation Team Lead.',
        },
      ]

    case 'audit_read_only_fix':
      return [
        {
          command: `/ve resume ${draftId}`,
          sessionScope: 'new',
          description: zh
            ? '在 Foreman 会话吸收只读外审发现并修订草稿至新版本。'
            : 'Resume in Foreman to address the read-only audit findings in a new immutable draft version.',
        },
        {
          command: `/ve run audit ${draftId} --max-rounds ${effectiveMaxRounds}`,
          sessionScope: 'new',
          description: zh
            ? `在独立新会话启动可修订外审（最多 ${effectiveMaxRounds} 轮），自动闭环修订并完成全新互斥审员独立复检验收。`
            : `Launch revisable external audit (up to ${effectiveMaxRounds} round(s)) in a separate new session to fix and close via independent disjoint blind recheck.`,
        },
        {
          command: `/ve check ${draftId}`,
          sessionScope: 'current',
          description: zh
            ? '只读核验全部 7 项定稿门禁状态。'
            : 'Run read-only pre-check across all 7 freeze gates.',
        },
      ]

    case 'audit_escalated':
      return [
        {
          command: `/ve resume ${draftId}`,
          sessionScope: 'new',
          description: zh
            ? '在 Foreman 会话补充人类架构裁决、修订草稿，或在 `BASIS_STALE` 时自动按最新 VE 模板重定基。'
            : 'Record human architectural decisions, revise the draft, or automatically rebase §2–§4 to the latest VE templates on `BASIS_STALE`.',
        },
        {
          command: `/ve check ${draftId}`,
          sessionScope: 'current',
          description: zh
            ? '只读检查阻断项与全部 7 项门禁状态。'
            : 'Inspect remaining blockers and all 7 freeze gates (read-only).',
        },
        {
          command: `/ve run audit ${draftId} --max-rounds ${effectiveMaxRounds}`,
          sessionScope: 'new',
          description: zh
            ? `人类裁决落盘后，在独立新会话重新发起可修订外审闭环（最多 ${effectiveMaxRounds} 轮）。`
            : `After recording human decisions, start a fresh revisable external audit (up to ${effectiveMaxRounds} round(s)) in a separate new session.`,
        },
      ]

    case 'audit_frozen_blocked':
      return [
        {
          command: `/ve resume ${draftId}`,
          sessionScope: 'new',
          description: zh
            ? '将已冻结草稿归档（`FROZEN -> SUPERSEDED`）并派生可修订新草稿。'
            : 'Archive the frozen draft (`FROZEN -> SUPERSEDED`) and derive a new mutable draft for revisions.',
        },
        {
          command: `/ve run impl ${draftId}`,
          sessionScope: 'new',
          description: zh
            ? '若无需修改，直接在独立新会话启动 Implementation Team Lead 执行当前冻结版。'
            : 'If no revision is needed, launch Implementation Team Lead in a separate new session.',
        },
      ]

    case 'impl_pass': {
      const items: NextExecutableCommandItem[] = [
        {
          command: '/ve status',
          sessionScope: 'current',
          description: zh
            ? '只读核对当前仓库草稿与提案队列状态。'
            : 'Check repository draft and backpropagation queue status (read-only).',
        },
      ]
      if (includeReview) {
        items.push(reviewItem)
      }
      items.push({
        command: zh ? '/ve task 请在此填写下一项任务需求' : '/ve task Describe the next task requirement here',
        sessionScope: 'new',
        description: zh
          ? '如需启动下一项开发任务，在独立新会话开启 Foreman 立项。'
          : 'Open a separate new session to start Foreman intake for the next task.',
      })
      return items
    }

    case 'impl_local_pass_only': {
      const items: NextExecutableCommandItem[] = [
        {
          command: '/ve status',
          sessionScope: 'current',
          description: zh
            ? '查看当前状态并在外部 CI / 运行时验证完成后回填验证记录。'
            : 'Inspect current VE status while awaiting external runtime/CI verification.',
        },
      ]
      if (includeReview) {
        items.push(reviewItem)
      }
      return items
    }

    case 'impl_human_decision': {
      const items: NextExecutableCommandItem[] = [
        {
          command: '/ve status',
          sessionScope: 'current',
          description: zh
            ? '核对当前仓库状态与阻断报告中的人类裁决项。'
            : 'Review current VE status alongside the human decision items in the final report.',
        },
        {
          command: `/ve resume ${draftId}`,
          sessionScope: 'new',
          description: zh
            ? '如需调整任务契约，在独立新会话将冻结草稿派生为新版本后重跑。'
            : 'If the task contract must change, derive a new mutable draft in a separate new session.',
        },
      ]
      if (includeReview) {
        items.push(reviewItem)
      }
      return items
    }

    case 'impl_post_rework_closed': {
      const items: NextExecutableCommandItem[] = [
        {
          command: '/ve status',
          sessionScope: 'current',
          description: zh
            ? '只读确认结项返工后的仓库状态与教训/提案队列。'
            : 'Confirm post-rework repository status and lessons/proposal queues (read-only).',
        },
      ]
      if (includeReview) {
        items.push(reviewItem)
      }
      return items
    }
  }
}

/**
 * Format the standardized Markdown "Next Executable Commands" block for a given VE
 * role stop or closure scenario.
 *
 * @param scenario - Canonical role stop or closure scenario.
 * @param options - Draft ID, locale, heading, and optional flags.
 * @returns Multi-line Markdown section with explicit session labels and fenced commands.
 */
export function formatNextExecutableCommands(
  scenario: NextCommandScenario,
  options?: NextCommandsOptions,
): string {
  const locale = options?.locale ?? 'en'
  const heading = options?.heading ?? defaultHeading(locale)
  const items = getNextExecutableCommands(scenario, options)
  const lines: string[] = [heading]

  for (const item of items) {
    lines.push(`- **${scopeLabel(item.sessionScope, locale)}** ${item.description}`)
    lines.push('```text')
    lines.push(item.command)
    lines.push('```')
  }

  return lines.join('\n')
}
