import { memo, useCallback, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import type { ChatNodeOwnerProps, ChatViewSlotProps, CommandRowOwnerProps } from '../contract/slots.ts'
import { DisclosureRow, IconApiOutlineRegular, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import a11yCss from './accessibility.module.css'
import css from './GenericCommandCard.module.css'

type CommandRowState = 'running' | 'ok' | 'error'

const COMMAND_ICON = <IconApiOutlineRegular size={14} />
const VE_COMMAND_NAME = 've'
const VE_FREEZE_OUTCOME_PATTERN = new RegExp(
  '^Frozen draft [a-zA-Z0-9][a-zA-Z0-9._-]* -> (\\.memory/prompt/[a-zA-Z0-9][a-zA-Z0-9._-]*\\.md)\\.(?:\\s|$)',
  'u',
)
const VE_AUDIT_OUTCOME_PATTERN = new RegExp(
  [
    '^Generated (?:single-round|loop \\(max_rounds=[1-9]\\d*\\)|(?:read-only|revisable)(?: \\(max_rounds=[1-9]\\d*\\))?) audit prompt at ',
    '(\\.memory/foreman/drafts/[a-zA-Z0-9][a-zA-Z0-9._-]*/reviews/audit(?:_loop)?_prompt_v\\d{3,}\\.md)',
    ' \\(sha256: [0-9a-f]+\\)(?: \\(manual edit captured into new version\\))?\\.(?:\\s|$)',
  ].join(''),
  'u',
)

/** Node state → row state semantic (running while unsettled; outcome kind after). */
function stateOf(outcome: CommandRowOwnerProps['node']['outcome']): CommandRowState {
  if (outcome === null) return 'running'
  return outcome.kind === 'error' ? 'error' : 'ok'
}

/** Card props: the owner payload plus the render site's locale seat (plain prop). */
export interface GenericCommandCardProps extends CommandRowOwnerProps {
  t: ChatViewSlotProps['t']
  /** Command-specific running copy; absent uses the generic command label. */
  runningSummary?: string | undefined
  /** Optional file opener used to open `/ve` generated prompt artifacts. */
  openFile?: ChatNodeOwnerProps['openFile'] | undefined
}

/** Format single-line header title for `/ve` commands with newlines collapsed to spaces. */
export function formatVeCommandTitle(args: string | null): string {
  const trimmedArgs = args?.trim() ?? ''
  if (trimmedArgs.length === 0) return `/${VE_COMMAND_NAME}`
  return `/${VE_COMMAND_NAME} ${trimmedArgs.replace(/\r?\n+/gu, ' ')}`
}

/**
 * Format expandable body for `/ve` commands.
 * When args are present, always expose the untruncated raw command line (followed
 * by non-empty outcome text separated by a blank line); when args are absent,
 * preserve the default multiline-outcome expansion rule.
 */
export function formatVeCommandBody(args: string | null, outcomeText: string | undefined): string | null {
  const trimmedArgs = args?.trim() ?? ''
  if (trimmedArgs.length > 0) {
    const fullCommand = `/${VE_COMMAND_NAME} ${trimmedArgs}`
    return outcomeText !== undefined && outcomeText.trim().length > 0
      ? `${fullCommand}\n\n${outcomeText}`
      : fullCommand
  }
  return outcomeText !== undefined && outcomeText.includes('\n') ? outcomeText : null
}

/**
 * Extract a validated local prompt artifact path from successful `/ve freeze`
 * or `/ve audit` command outcomes; returns `null` for all other commands or states.
 */
export function extractVePromptArtifactPath(node: CommandRowOwnerProps['node']): string | null {
  if (node.name !== VE_COMMAND_NAME || node.outcome?.kind !== 'success' || typeof node.outcome.text !== 'string') {
    return null
  }
  const subcommand = node.args?.trim().split(/\s+/u)[0]?.toLowerCase()
  const isFreeze = subcommand !== undefined && subcommand.length > 0 && 'freeze'.startsWith(subcommand)
  const isAudit = subcommand !== undefined && subcommand.length > 0 && 'audit'.startsWith(subcommand)
  const pattern = isFreeze
    ? VE_FREEZE_OUTCOME_PATTERN
    : (isAudit ? VE_AUDIT_OUTCOME_PATTERN : null)
  if (pattern === null) return null
  const artifactPath = pattern.exec(node.outcome.text)?.[1]
  if (artifactPath === undefined || artifactPath.includes('..')) return null
  return artifactPath
}

function renderTextWithArtifactLink(
  sourceText: string,
  artifactPath: string,
  openFile: NonNullable<GenericCommandCardProps['openFile']>,
): ReactNode {
  const outcomeOffset = sourceText.startsWith(`/${VE_COMMAND_NAME} `)
    ? sourceText.indexOf('\n\n')
    : -1
  const searchFrom = outcomeOffset === -1 ? 0 : outcomeOffset + 2
  const index = sourceText.indexOf(artifactPath, searchFrom)
  if (index === -1) return sourceText
  const before = sourceText.slice(0, index)
  const after = sourceText.slice(index + artifactPath.length)
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    openFile(artifactPath)
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) openFile(artifactPath)
    }
  }
  return (
    <>
      {before}
      <button
        type="button"
        className={css.artifactLink}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        {artifactPath}
      </button>
      {after}
    </>
  )
}

/**
 * Render a command summary and its lazily mounted multiline output.
 * @param props - command, locale, optional running label, and optional file opener.
 * @returns the command disclosure.
 */
export const GenericCommandCard = memo(function GenericCommandCard({
  node,
  t,
  runningSummary,
  openFile,
}: GenericCommandCardProps) {
  const [expanded, setExpanded] = useState(false)
  const text = node.outcome?.text
  const summary = node.outcome === null
    ? runningSummary ?? t('command.running')
    : text ?? (node.outcome.kind === 'error' ? t('command.failed') : t('command.done'))
  const isVe = node.name === VE_COMMAND_NAME
  // Non-`/ve` rows keep the bare command name as the title since the summary
  // carries the settlement text; `/ve` preserves the full invoked command line.
  const title = isVe ? formatVeCommandTitle(node.args) : (node.name ?? t('command.title'))
  const titleClassName = isVe ? `${css.title} ${css.veCommandTitle}` : css.title
  const state = stateOf(node.outcome)
  const running = state === 'running'
  const artifactPath = useMemo(() => extractVePromptArtifactPath(node), [node])
  const body = isVe
    ? formatVeCommandBody(node.args, text)
    : (text !== undefined && text.includes('\n') ? text : null)
  const open = expanded && body !== null
  const toggle = useCallback(() => { setExpanded(value => !value) }, [])
  const collapsedContent = useMemo(() => (
    <>
      <span className={css.separator} data-shimmer-decoration aria-hidden />
      <span className={css.summary} data-error={state === 'error' || undefined}>
        <TextShimmer>
          {artifactPath !== null && openFile !== undefined
            ? renderTextWithArtifactLink(summary, artifactPath, openFile)
            : summary}
        </TextShimmer>
      </span>
    </>
  ), [artifactPath, openFile, running, state, summary])
  const content = useMemo(() => open
    ? (
      <pre className={css.body} data-error={state === 'error' || undefined}>
        {artifactPath !== null && openFile !== undefined
          ? renderTextWithArtifactLink(body, artifactPath, openFile)
          : body}
      </pre>
    )
    : undefined, [artifactPath, body, open, openFile, state])
  return (
    <div className={css.root} data-variant="others" data-state={state}>
      {state === 'running' && <span className={a11yCss.visuallyHidden}>{t('row.running')}</span>}
      {state === 'error' && <span className={a11yCss.visuallyHidden}>{t('row.failed')}</span>}
      <DisclosureRow
        leadingClassName={css.leading}
        titleClassName={titleClassName}
        icon={COMMAND_ICON}
        title={title}
        running={running}
        open={open}
        expandable={body !== null}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={toggle}
        collapsedContent={collapsedContent}
      >
        {content}
      </DisclosureRow>
    </div>
  )
})
