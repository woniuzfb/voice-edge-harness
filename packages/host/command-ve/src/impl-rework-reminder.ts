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

import type { Dirent } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import {
  buildImplReworkReminderSummary,
  buildImplReworkReminderText,
} from './review-protocol-ssot.ts'
import { getVeSessionRoleState } from './session-role.ts'
import { resolveVePath, VE_ROOT_SEGMENTS, VE_RUNS_DIR_SEGMENTS } from './ve-paths.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    've-impl-rework-reminder': {
      readonly kind: 've-impl-rework-reminder'
      readonly form: 'notice'
      readonly summary: string
    }
  }
}

interface MinimalWorkingDirectoryService {
  get?(session: unknown): string | undefined
  current?(): string | undefined
  defaultDirectory?: string
}

const MAX_MANIFEST_BYTES = 1_048_576

/** Marker embedded in the initial `/ve run impl` startup prompt message. */
export const VE_IMPL_STARTUP_PROMPT_MARKER =
  '[VE Implementation Team Lead Startup & Final Report Requirements]'

/**
 * Static 4-section rework protocol reminder injected on subsequent user/steer
 * turns in finalized top-level `impl-lead` sessions via `prompt_context`
 * (with last-wins slot replacement).
 */
export const VE_IMPL_REWORK_REMINDER_TEXT = buildImplReworkReminderText()

const VE_IMPL_REWORK_REMINDER_SUMMARY = buildImplReworkReminderSummary()

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function isRealDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath)
    return !st.isSymbolicLink() && st.isDirectory()
  } catch {
    return false
  }
}

async function isRealFile(filePath: string): Promise<boolean> {
  try {
    const st = await lstat(filePath)
    return !st.isSymbolicLink() && st.isFile()
  } catch {
    return false
  }
}

async function pathExistsLstat(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch {
    return false
  }
}

function resolveSessionCwdCandidates(
  ctx: Context,
  session: { readonly header: unknown },
): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const pushCandidate = (dir: unknown): void => {
    if (typeof dir !== 'string') return
    const trimmed = dir.trim()
    if (trimmed.length === 0) return
    const normalized = resolve(trimmed)
    if (seen.has(normalized)) return
    seen.add(normalized)
    candidates.push(normalized)
  }

  const wdService = ctx.get('workingDirectory') as MinimalWorkingDirectoryService | undefined
  if (wdService !== undefined) {
    if (typeof wdService.get === 'function') {
      pushCandidate(wdService.get(session))
    }
    if (typeof wdService.current === 'function') {
      pushCandidate(wdService.current())
    }
    pushCandidate(wdService.defaultDirectory)
  }
  const header = session.header
  if (isPlainObject(header) && 'cwd' in header) {
    pushCandidate(header.cwd)
  }
  return candidates
}

async function hasPriorFinalizeOrReworkEvidence(
  runDir: string,
  parsed: Record<string, unknown>,
): Promise<boolean> {
  if (
    Array.isArray(parsed.stage_gates)
    && parsed.stage_gates.some(
      gate => isPlainObject(gate) && gate.stage === 'stage_6_finalize' && gate.passed === true,
    )
  ) {
    return true
  }
  if (
    Array.isArray(parsed.dual_reviews)
    && parsed.dual_reviews.some(
      review => isPlainObject(review) && review.phase === 'post_finalize_rework',
    )
  ) {
    return true
  }
  return isRealFile(join(runDir, '06_finalize.md'))
}

/**
 * Walk upward from `startDir` (zero child processes, never falling back to `process.cwd()`)
 * to locate the nearest repository root containing a real non-symlink `.memory/ve/runs`
 * directory. Stops and returns `undefined` if `.git` is reached without `.memory/ve/runs`.
 *
 * @param startDir - Directory path from which upward traversal begins.
 * @returns Resolved repository root path, or `undefined` if none is found.
 */
export async function resolveMemoryRepoRoot(startDir: string): Promise<string | undefined> {
  const trimmed = startDir.trim()
  if (trimmed.length === 0) return undefined
  let current = resolve(trimmed)
  while (true) {
    if (
      await isRealDirectory(join(current, '.memory'))
      && await isRealDirectory(resolveVePath(current, ...VE_ROOT_SEGMENTS))
      && await isRealDirectory(resolveVePath(current, ...VE_RUNS_DIR_SEGMENTS))
    ) {
      return current
    }
    if (await pathExistsLstat(join(current, '.git'))) {
      return undefined
    }
    const parent = dirname(current)
    if (parent === current) {
      return undefined
    }
    current = parent
  }
}

/**
 * Check whether `.memory/ve/runs/` under `repoRoot` contains a real, non-symlink
 * `manifest.json` (`<= 1 MiB`) whose `draft_id === draftId` has reached finalization
 * or entered post-finalize rework:
 * - Pre-blocks any matching manifest with `subagent_failure_guard.tripped === true` (returns `false`).
 * - Returns `true` when `lifecycle_state === 'finalized'`.
 * - Returns `true` when `lifecycle_state === 'active'` and verifiable prior finalize/rework
 *   evidence exists (`stage_gates` includes `{ stage: 'stage_6_finalize', passed: true }`,
 *   `dual_reviews` includes `{ phase: 'post_finalize_rework' }`, or a real non-symlink
 *   `06_finalize.md` file exists in the same run directory).
 * Fail-Closed: returns `false` on any missing directory, symlink, malformed JSON, or I/O error.
 *
 * @param repoRoot - Repository root directory containing `.memory/ve/runs`.
 * @param draftId - Foreman draft identifier to match against run manifests.
 * @returns `true` if a finalized or post-finalize-rework manifest for `draftId` exists; otherwise `false`.
 */
export async function hasFinalizedRunForDraft(repoRoot: string, draftId: string): Promise<boolean> {
  const trimmedDraftId = draftId.trim()
  if (trimmedDraftId.length === 0) return false
  const memoryDir = join(repoRoot, '.memory')
  const veDir = resolveVePath(repoRoot, ...VE_ROOT_SEGMENTS)
  const runsDir = resolveVePath(repoRoot, ...VE_RUNS_DIR_SEGMENTS)
  if (
    !(await isRealDirectory(memoryDir))
    || !(await isRealDirectory(veDir))
    || !(await isRealDirectory(runsDir))
  ) {
    return false
  }

  let entries: Dirent[]
  try {
    entries = await readdir(runsDir, { withFileTypes: true })
  /* v8 ignore start -- unexpected OS readdir failure on a verified directory */
  } catch {
    return false
  }
  /* v8 ignore stop */

  const dirNames: string[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    dirNames.push(entry.name)
  }

  const priorityOf = (name: string): number => {
    if (name === trimmedDraftId) return 0
    if (name.endsWith(trimmedDraftId)) return 1
    return 2
  }
  dirNames.sort((a, b) => {
    const diff = priorityOf(a) - priorityOf(b)
    return diff !== 0 ? diff : b.localeCompare(a)
  })

  for (const dirName of dirNames) {
    const runDir = join(runsDir, dirName)
    const manifestPath = join(runDir, 'manifest.json')
    try {
      const st = await lstat(manifestPath)
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MANIFEST_BYTES) continue
      const raw = await readFile(manifestPath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isPlainObject(parsed) || parsed.draft_id !== trimmedDraftId) continue
      if (
        isPlainObject(parsed.subagent_failure_guard)
        && parsed.subagent_failure_guard.tripped === true
      ) {
        return false
      }
      if (parsed.lifecycle_state === 'finalized') {
        return true
      }
      if (
        parsed.lifecycle_state === 'active'
        && await hasPriorFinalizeOrReworkEvidence(runDir, parsed)
      ) {
        return true
      }
    } catch {
      // Fail-Closed: skip unreadable or malformed manifests.
    }
  }
  return false
}

/**
 * Check whether `message` is the initial `/ve run impl` startup prompt by
 * scanning every `type === 'text'` content block for the startup marker.
 *
 * @param message - Candidate user message to inspect.
 * @returns `true` when any text block contains the `/ve run impl` startup marker.
 */
export function isVeImplStartupPromptMessage(message: UserMessage): boolean {
  for (const block of message.content) {
    if (block.type === 'text' && block.text.includes(VE_IMPL_STARTUP_PROMPT_MARKER)) {
      return true
    }
  }
  return false
}

/**
 * Build the compact durable `<system-reminder>` notice message for `impl-lead`.
 *
 * @returns Durable notice `UserMessage` carrying the post-finalize rework protocol.
 */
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

const isSignalAborted = (sig: AbortSignal): boolean => sig.aborted

/**
 * Install the stateless runtime rework reminder listener on `ctx`.
 *
 * Register AFTER `installSubagentFailureReminder(ctx)` with `{ prepend: true }`
 * so this listener wraps the outer onion layer and sees any failure-halt notice
 * appended by downstream listeners before deciding whether to inject.
 *
 * @param ctx - Cordis context hosting the VE plugin listeners.
 */
export function installImplReworkReminder(ctx: Context): void {
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || isSignalAborted(signal)) return decision
    if (decision.messages.length === 0) return decision

    if (agent.session.header.origin === 'subagent') return decision
    const veRole = getVeSessionRoleState(ctx, agent.session)
    if (veRole.role !== 'impl-lead') return decision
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

    // Post-finalize gate (Fail-Closed): only inject once a finalized or post-finalize-rework run manifest exists for this draftId.
    const draftId = veRole.draftId?.trim()
    if (!draftId) return decision

    const cwdCandidates = resolveSessionCwdCandidates(ctx, agent.session)
    if (cwdCandidates.length === 0) return decision

    const seenRepoRoots = new Set<string>()
    let finalized = false
    for (const startDir of cwdCandidates) {
      if (isSignalAborted(signal)) return decision
      const repoRoot = await resolveMemoryRepoRoot(startDir)
      if (isSignalAborted(signal)) return decision
      if (!repoRoot || seenRepoRoots.has(repoRoot)) continue
      seenRepoRoots.add(repoRoot)
      if (await hasFinalizedRunForDraft(repoRoot, draftId)) {
        finalized = true
        break
      }
      if (isSignalAborted(signal)) return decision
    }
    if (!finalized || isSignalAborted(signal)) return decision

    return {
      ...decision,
      messages: [
        ...decision.messages,
        buildImplReworkReminderMessage(),
      ],
    }
  }, { prepend: true })
}
