/**
 * Lightweight, stateless runtime rework reminder for subsequent user turns and
 * mid-turn `steer` messages in top-level `impl-lead` VE sessions.
 *
 * Keeps the static System Prompt prefix untouched (preserving KV cache hits),
 * never intercepts tools, and defers to `ve-subagent-failure-reminder` when a
 * subagent failure halt notice is already present in the current step.
 *
 * @module @deepseek-ai/dsh-command-ve/impl-rework-reminder
 */

import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { getVeSessionRoleState } from './session-role.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    've-impl-rework-reminder': {
      readonly kind: 've-impl-rework-reminder'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

/** Marker embedded in the initial `/ve run impl` startup prompt message. */
export const VE_IMPL_STARTUP_PROMPT_MARKER =
  '[VE Implementation Team Lead Startup & Final Report Requirements]'

/** Compact reminder text injected on subsequent user/steer turns for `impl-lead` (<= 1.2 KiB). */
export const VE_IMPL_REWORK_REMINDER_TEXT = [
  '<system-reminder>',
  '[VE Implementation Team Lead Rework & Multi-Turn Redline Reminder]',
  '- Permanently read-only on production source/tests; NEVER self-investigate root causes or spawn a Fresh-Pair prematurely.',
  '- On rework/fix requests, strictly follow the 5-step sequence each round: (1) verify Confirmed vs False Positive (all False Positive: no edits, keep manifest finalized, write 07_post_finalize_rework_r<k>.md); (2) interrogate pre-rework Stage 3 dual reviewers for root-cause/omission lessons; (3) upstream contract/design/blueprint defects flow back to Milestone A as incremental copies (never overwrite originals), then owning Worker fixes & re-runs local gates; (4) original Stage 3 dual reviewers re-review closure; (5) 100% unguided Fresh-Pair blind review (Pass 1/Pass 2 physical separation + Pass 3 bidirectional concurrent cross-exam).',
  '- Unified cap <= 3 rounds (Stage 3, Stage 5 & post-finalize rework): round < 3 requires 0/0/0 with triggered_code_change: false and disjoint reviewers; round === 3 closes on original-2-reviewer re-review (never round 4). Keep wait_agent <= 45_000 ms; update manifest.json & run ve_check_artifacts before advancing/closing.',
  '</system-reminder>',
].join('\n')

const VE_IMPL_REWORK_REMINDER_SUMMARY = boundContextSummary(
  'VE impl-lead rework & multi-turn redline reminder (5-step sequence, <= 3 rounds, Pass 1/2/3, ve_check_artifacts)',
)

/**
 * Check whether `message` is the initial `/ve run impl` startup prompt by
 * scanning every `type === 'text'` content block for the startup marker.
 */
export function isVeImplStartupPromptMessage(message: UserMessage): boolean {
  for (const block of message.content) {
    if (block.type === 'text' && block.text.includes(VE_IMPL_STARTUP_PROMPT_MARKER)) {
      return true
    }
  }
  return false
}

/** Build the compact durable `<system-reminder>` notice message for `impl-lead`. */
export function buildImplReworkReminderMessage(): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: VE_IMPL_REWORK_REMINDER_TEXT }],
    source: {
      kind: 've-impl-rework-reminder',
      form: 'notice',
      summary: VE_IMPL_REWORK_REMINDER_SUMMARY,
    },
  })
}

/**
 * Install the stateless runtime rework reminder listener on `ctx`.
 *
 * Register AFTER `installSubagentFailureReminder(ctx)` with `{ prepend: true }`
 * so this listener wraps the outer onion layer and sees any failure-halt notice
 * appended by downstream listeners before deciding whether to inject.
 */
export function installImplReworkReminder(ctx: Context): void {
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if (decision.messages.length === 0) return decision

    if (agent.session.header.origin === 'subagent') return decision
    if (getVeSessionRoleState(ctx, agent.session).role !== 'impl-lead') return decision
    if (turn === 1 && step === 1) return decision

    // Subagent failure halt redline takes absolute priority over rework dispatch reminders.
    if (decision.messages.some(m => m.source.kind === 've-subagent-failure-reminder')) {
      return decision
    }

    // Only trigger when this step carries a genuine non-startup user message (subsequent turn or mid-turn steer).
    const hasNonStartupUserMessage = decision.messages.some(
      msg => msg.source.kind === 'user' && !isVeImplStartupPromptMessage(msg),
    )
    if (!hasNonStartupUserMessage) return decision

    // Idempotent deduplication.
    if (decision.messages.some(m => m.source.kind === 've-impl-rework-reminder')) {
      return decision
    }

    return {
      ...decision,
      messages: [
        ...decision.messages,
        buildImplReworkReminderMessage(),
      ],
    }
  }, { prepend: true })
}
