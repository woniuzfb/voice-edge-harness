/**
 * Lightweight, stateless runtime redline reminder for monitored subagent tool
 * failures (`subagent`, `subagent_fork`, `send_message`) in top-level
 * `impl-lead` and `audit-lead` VE sessions.
 *
 * Never intercepts or blocks tool calls and never tracks failure counts or
 * thresholds: on any synchronous runtime/infrastructure `tools/result` error
 * (excluding aborts and invocation-format / parameter-validation errors) or
 * asynchronous `subagent-settled` (`stopReason === 'error'`) message, appends
 * a single one-shot `<system-reminder>` user message at `agent/pre-step`.
 *
 * @module @deepseek-ai/dsh-command-ve/subagent-failure-reminder
 */

import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { REVIEW_PROTOCOL_INVARIANTS } from './review-protocol-ssot.ts'
import { getVeSessionRoleState, type VeSessionRole } from './session-role.ts'
import type { SubagentFailureToolName } from './types.ts'
import { SUBAGENT_FAILURE_TOOL_NAMES } from './validation-hints.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    've-subagent-failure-reminder': {
      readonly kind: 've-subagent-failure-reminder'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

const MONITORED_SUBAGENT_TOOLS: ReadonlySet<string> = new Set(SUBAGENT_FAILURE_TOOL_NAMES)

const IGNORED_TOOL_ERROR_CODES: ReadonlySet<string> = new Set([
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
])

const IGNORED_FORMAT_TOOL_ERROR_CODES: ReadonlySet<string> = new Set(
  REVIEW_PROTOCOL_INVARIANTS.ignoredSubagentFormatErrorCodes,
)

/** Top-level VE roles covered by the runtime subagent failure redline reminder. */
export type MonitoredSubagentFailureRole = 'impl-lead' | 'audit-lead'

/** Minimal structural shape of a tool execution seen by `tools/result`. */
export interface MinimalToolExecution {
  readonly callId?: string
  readonly name: string
  readonly arguments?: unknown
  readonly agent?: {
    readonly session?: Session
  }
}

/** Minimal structural shape of a finalized tool result emitted on `tools/result`. */
export interface MinimalToolExecutionResult {
  readonly isError: boolean
  readonly content?: readonly unknown[]
  readonly error?: {
    readonly message?: string
    readonly info?: {
      readonly name?: string
      readonly code?: string
      readonly reason?: string
    }
  }
}

/**
 * Local intersection type keeping the receiver assignable to `Context` while
 * subscribing to optional `tools/result` events without mutating `package.json`
 * or polluting global `@deepseek-ai/cordis` declarations.
 */
type SubagentFailureEventContext = Context & {
  on(
    name: 'tools/result',
    listener: (
      exec: Readonly<MinimalToolExecution>,
      result: Readonly<MinimalToolExecutionResult>,
    ) => void,
  ): () => void
}

interface PendingSubagentFailureReminder {
  readonly toolName: SubagentFailureToolName
  readonly errorSummary: string
}

/** One normalized failure item merged into the one-shot `<system-reminder>`. */
export interface SubagentFailureReminderItem {
  readonly kind: 'sync' | 'async'
  readonly sourceLabel: string
  readonly errorSummary: string
}

interface SubagentSettledErrorSource {
  readonly kind: 'subagent-settled'
  readonly stopReason: 'error'
  readonly summary?: unknown
  readonly senderSessionId?: unknown
}

/**
 * Check whether a tool name is in the 3-tool monitored subagent set.
 *
 * @param name - Tool name from a `tools/result` execution payload.
 * @returns `true` when `name` is one of `subagent`, `subagent_fork`, or `send_message`.
 */
export function isMonitoredSubagentTool(name: string): name is SubagentFailureToolName {
  return MONITORED_SUBAGENT_TOOLS.has(name)
}

/**
 * Classify whether a synchronous `tools/result` error should be ignored instead of
 * triggering `[VE Subagent Failure Redline (<role>)]`.
 *
 * Ignores aborts (`ABORTED`, `ABORTED_BEFORE_DISPATCH`) and structured command-format /
 * parameter-validation codes (`INVALID_ARGS`, `INVALID_AGENT_NAME`, `DUPLICATE_AGENT_NAME`,
 * `AGENT_NAME_NOT_FOUND`). Fails closed (`false`) on all plain `Error` results without a
 * matching structured `info.code` and on all runtime/infrastructure failures (including
 * `UNSUPPORTED_REASONING_EFFORT`).
 *
 * @param result - Finalized tool execution result.
 * @returns `true` if the synchronous error is exempt from the redline reminder.
 */
export function isIgnoredSyncToolError(
  result: Readonly<MinimalToolExecutionResult>,
): boolean {
  const errorCode = result.error?.info?.code
  return typeof errorCode === 'string'
    && (IGNORED_TOOL_ERROR_CODES.has(errorCode) || IGNORED_FORMAT_TOOL_ERROR_CODES.has(errorCode))
}

function isMonitoredVeRole(role: VeSessionRole | null): role is MonitoredSubagentFailureRole {
  return role === 'impl-lead' || role === 'audit-lead'
}

function normalizeSingleLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function isTextContentBlock(value: unknown): value is { type: 'text'; text: string } {
  return typeof value === 'object'
    && value !== null
    && 'type' in value
    && value.type === 'text'
    && 'text' in value
    && typeof value.text === 'string'
}

function extractFirstNonEmptyTextBlock(blocks: readonly unknown[] | undefined): string | null {
  if (!blocks) return null
  for (const block of blocks) {
    if (isTextContentBlock(block)) {
      const normalized = normalizeSingleLine(block.text)
      if (normalized.length > 0) return normalized
    }
  }
  return null
}

function extractSyncErrorSummary(
  toolName: SubagentFailureToolName,
  result: Readonly<MinimalToolExecutionResult>,
): string {
  if (typeof result.error?.message === 'string') {
    const normalized = normalizeSingleLine(result.error.message)
    if (normalized.length > 0) return normalized
  }
  const fromContent = extractFirstNonEmptyTextBlock(result.content)
  if (fromContent !== null) return fromContent
  return `${toolName} tool returned an error`
}

function isSubagentSettledErrorSource(source: unknown): source is SubagentSettledErrorSource {
  return typeof source === 'object'
    && source !== null
    && 'kind' in source
    && source.kind === 'subagent-settled'
    && 'stopReason' in source
    && source.stopReason === 'error'
}

function extractAsyncErrorItem(message: UserMessage): SubagentFailureReminderItem | null {
  const rawSource: unknown = message.source
  if (!isSubagentSettledErrorSource(rawSource)) return null
  const senderId = typeof rawSource.senderSessionId === 'string'
    ? normalizeSingleLine(rawSource.senderSessionId)
    : ''
  const sourceLabel = senderId.length > 0 ? `subagent-settled:${senderId}` : 'subagent-settled'
  if (typeof rawSource.summary === 'string') {
    const normalized = normalizeSingleLine(rawSource.summary)
    if (normalized.length > 0) {
      return { kind: 'async', sourceLabel, errorSummary: normalized }
    }
  }
  const fromContent = extractFirstNonEmptyTextBlock(message.content)
  if (fromContent !== null) {
    return { kind: 'async', sourceLabel, errorSummary: fromContent }
  }
  const fallbackSender = senderId.length > 0 ? senderId : 'unknown'
  return {
    kind: 'async',
    sourceLabel,
    errorSummary: `subagent "${fallbackSender}" settled with stopReason="error"`,
  }
}

/**
 * Build a single `<system-reminder>` user message instructing the top-level
 * VE lead (`impl-lead` or `audit-lead`) to stop and report current progress
 * and the exact subagent error details to the user.
 *
 * @param role - Top-level monitored VE role (`impl-lead` or `audit-lead`).
 * @param items - Normalized failure items to include in the reminder.
 * @returns One-shot `<system-reminder>` user message.
 */
export function buildSubagentFailureReminderMessage(
  role: MonitoredSubagentFailureRole,
  items: readonly SubagentFailureReminderItem[],
): UserMessage {
  const normalizedItems = items.map(item => ({
    ...item,
    sourceLabel: normalizeSingleLine(item.sourceLabel),
    errorSummary: normalizeSingleLine(item.errorSummary),
  }))
  const detailLines = normalizedItems.map(
    item => `- [${item.sourceLabel}] ${item.errorSummary}`,
  )
  const text = [
    '<system-reminder>',
    `[VE Subagent Failure Redline (${role})]`,
    'A monitored subagent call (`subagent`, `subagent_fork`, or `send_message`) reported an error:',
    ...detailLines,
    'STOP immediately: do NOT retry, do NOT spawn new subagents, and do NOT advance workflow stages. Report your current progress, completed stages/steps, and the exact error details above to the user, and wait for user guidance.',
    '</system-reminder>',
  ].join('\n')

  const firstItem = normalizedItems[0]
  const rawSummary = normalizedItems.length === 1 && firstItem !== undefined
    ? `VE subagent failure (${firstItem.sourceLabel}): ${firstItem.errorSummary}`
    : `VE subagent failures (${normalizedItems.length}): ${normalizedItems.map(item => `${item.sourceLabel}: ${item.errorSummary}`).join('; ')}`
  const summary = boundContextSummary(normalizeSingleLine(rawSummary))

  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 've-subagent-failure-reminder',
      form: 'notice',
      summary,
    },
  })
}

/**
 * Install the stateless runtime subagent failure reminder listeners on `ctx`.
 *
 * - Captures synchronous `tools/result` failures for `subagent`, `subagent_fork`,
 *   and `send_message` in top-level `impl-lead` and `audit-lead` sessions.
 * - Detects asynchronous `subagent-settled` (`stopReason === 'error'`) messages
 *   already queued for the current step in `agent/pre-step`.
 * - Appends at most one `<system-reminder>` user message per step and clears
 *   any unconsumed synchronous pending reminder on role change, `turn/end`, or
 *   `session/disposed`.
 *
 * @param ctx - Cordis context hosting the VE plugin listeners.
 */
export function installSubagentFailureReminder(ctx: Context): void {
  const pendingReminderBySession = new Map<string, PendingSubagentFailureReminder>()

  ;(ctx as SubagentFailureEventContext).on('tools/result', (exec, result) => {
    if (!result.isError) return
    if (!isMonitoredSubagentTool(exec.name)) return
    if (isIgnoredSyncToolError(result)) return
    const session = exec.agent?.session
    if (session === undefined || session.header.origin === 'subagent') return
    const role = getVeSessionRoleState(ctx, session).role
    if (!isMonitoredVeRole(role)) return
    pendingReminderBySession.set(session.id, {
      toolName: exec.name,
      errorSummary: extractSyncErrorSummary(exec.name, result),
    })
  })

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 've/role-assigned' || event.type === 'turn/end') {
      pendingReminderBySession.delete(session.id)
    }
  })

  ctx.on('session/disposed', (session: Session) => {
    pendingReminderBySession.delete(session.id)
  })

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision

    const session = agent.session
    const role = session.header.origin === 'subagent'
      ? null
      : getVeSessionRoleState(ctx, session).role
    if (!isMonitoredVeRole(role)) {
      pendingReminderBySession.delete(session.id)
      return decision
    }

    const items: SubagentFailureReminderItem[] = []
    const seen = new Set<string>()
    const pushUnique = (item: SubagentFailureReminderItem): void => {
      const dedupeKey = `${item.kind}\0${item.sourceLabel}\0${item.errorSummary}`
      if (seen.has(dedupeKey)) return
      seen.add(dedupeKey)
      items.push(item)
    }

    const syncPending = pendingReminderBySession.get(session.id)
    if (syncPending !== undefined) {
      pendingReminderBySession.delete(session.id)
      pushUnique({
        kind: 'sync',
        sourceLabel: syncPending.toolName,
        errorSummary: syncPending.errorSummary,
      })
    }

    for (const msg of decision.messages) {
      const asyncItem = extractAsyncErrorItem(msg)
      if (asyncItem !== null) {
        pushUnique(asyncItem)
      }
    }

    if (items.length === 0) return decision

    return {
      ...decision,
      messages: [
        ...decision.messages,
        buildSubagentFailureReminderMessage(role, items),
      ],
    }
  }, { prepend: true })
}
