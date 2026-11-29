import { memo, useCallback, useMemo, useState } from 'react'
import type { ChatViewSlotProps, CommandRowOwnerProps } from '../contract/slots.ts'
import { DisclosureRow, IconApiOutlineRegular, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import a11yCss from './accessibility.module.css'
import css from './GenericCommandCard.module.css'

type CommandRowState = 'running' | 'ok' | 'error'

const COMMAND_ICON = <IconApiOutlineRegular size={14} />
const VE_COMMAND_NAME = 've'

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
 * Render a command summary and its lazily mounted multiline output.
 * @param props - command, locale, and optional running label.
 * @returns the command disclosure.
 */
export const GenericCommandCard = memo(function GenericCommandCard({ node, t, runningSummary }: GenericCommandCardProps) {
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
  const body = isVe
    ? formatVeCommandBody(node.args, text)
    : (text !== undefined && text.includes('\n') ? text : null)
  const open = expanded && body !== null
  const toggle = useCallback(() => { setExpanded(value => !value) }, [])
  const collapsedContent = useMemo(() => (
    <>
      <span className={css.separator} data-shimmer-decoration aria-hidden />
      <span className={css.summary} data-error={state === 'error' || undefined}>
        <TextShimmer>{summary}</TextShimmer>
      </span>
    </>
  ), [running, state, summary])
  const content = useMemo(() => open
    ? <pre className={css.body} data-error={state === 'error' || undefined}>{body}</pre>
    : undefined, [body, open, state])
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
