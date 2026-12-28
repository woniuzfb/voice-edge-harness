/**
 * Built-in VE Lab host plugin (`@deepseek-ai/dsh-host-ve-lab`).
 *
 * Registers the hidden `ve-lab` scripted/manual LLM adapter, five scoped VE tools
 * with executor-level actor permission guards, the pure bare `<system-reminder>`
 * `agent/pre-step` waterfall and invariant auditor, and five authenticated HTTP
 * control routes (`/_ve_lab/sessions`, `/_ve_lab/state`, `/_ve_lab/config`,
 * `/_ve_lab/manual-tool-call`, `/_ve_lab/reset`) behind the composition's
 * `connection` trust fence. All lab state is strictly in memory with zero disk writes.
 * @module dsh-host-ve-lab
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session-query'
import {
  HarnessError,
  LlmAdapter,
  ToolCallId,
  createUserMessage,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { JsonSchemaNode, ToolDefinition, ToolRegistrationOptions, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import z from '@deepseek-ai/schemastery'
import {
  VeLabRuntime,
  auditPreStep,
  auditToolResult,
  buildPreStepReminder,
  isSafeSessionId,
} from './lab-core.ts'
import type { LabFaultConfig, LabToolResult, WorkflowRole } from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Per-step workflow stage reminder injected by `@deepseek-ai/dsh-host-ve-lab`. */
    've-lab': { kind: 've-lab' }
  }
}

/** Cordis function-plugin name. */
export const name = 've-lab'

/** Required base service: the LLM runtime registry. */
export const inject = ['llm']

/** Plugin configuration schema (currently empty; all lab toggles live per session). */
export const Config = z.object({})

/** Local structural connection trust fence (avoids importing browser-side connection package). */
interface VeLabConnection {
  requestRejection(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

interface SessionOriginRecord {
  readonly isSubagent: boolean
  readonly isSeeded: boolean
  readonly delegationDepth?: number | undefined
  readonly parentSessionId?: string | undefined
}

const PROVIDER_ID = 've-lab'
const MODEL_ID = 've-lab-scripted'
const MODEL_NAME = 'VE Lab · Workflow Simulator'
const MAX_BODY_BYTES = 64 * 1024

const ROUTE_SESSIONS = '/_ve_lab/sessions'
const ROUTE_STATE = '/_ve_lab/state'
const ROUTE_CONFIG = '/_ve_lab/config'
const ROUTE_MANUAL_TOOL_CALL = '/_ve_lab/manual-tool-call'
const ROUTE_RESET = '/_ve_lab/reset'

const VALID_ROLES: ReadonlySet<string> = new Set<WorkflowRole>(['foreman', 'audit-lead', 'impl-lead'])

const REVIEW_VERDICT_ENUM = [
  'PASS',
  'PASS_WITH_NOTES',
  'FAIL',
  'APPROVE',
  'NEEDS_REVISION',
  'REJECT',
  'NEEDS_USER_DECISION',
  'DEFER_LESSON',
]

const TOOL_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'Whether the VE tool operation succeeded.' },
    code: { type: 'string', description: 'Stable machine-readable status or rejection code.' },
    message: { type: 'string', description: 'Human-readable outcome description.' },
    remediation: { type: 'string', description: 'Actionable recovery guidance when ok is false.' },
    currentNodeId: { type: 'string', description: 'Current workflow node id after evaluation.' },
    currentStage: { type: 'string', description: 'Current workflow stage after evaluation.' },
    verdict: {
      type: 'string',
      enum: ['IDLE', 'RUNNING', 'PASS', 'FAIL_INVARIANT'],
      description: 'Authoritative host-computed lab verdict.',
    },
    missing_checks: {
      type: 'array',
      items: { type: 'string' },
      description: 'Missing WorkflowExitGate requirements when a transition is rejected.',
    },
    candidate_node_ids: {
      type: 'array',
      items: { type: 'string' },
      description: 'Candidate outgoing workflow node ids when a transition is ambiguous.',
    },
    submitter_is_seeded: {
      type: 'boolean',
      description: 'Whether the review submitter was a seeded (subagent_fork) session.',
    },
    stage_gate: {
      oneOf: [
        { type: 'object', additionalProperties: true },
        { type: 'string' },
        { type: 'null' },
      ],
      description: 'Active stage gate object, identifier, or null when no outgoing transition exists.',
    },
  },
  required: ['ok', 'code', 'message', 'currentNodeId', 'currentStage', 'verdict'],
  additionalProperties: false,
}

function connectionOf(ctx: Context): VeLabConnection {
  return Reflect.get(ctx, 'connection') as VeLabConnection
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function sendMethodNotAllowed(res: ServerResponse, allow: 'GET' | 'POST'): void {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

async function readBoundedBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // Non-JSON wire payload maps directly to a 400 bad-request response.
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  return parsed as Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

function toCanonicalToolOutput(result: LabToolResult): Record<string, JsonValue> {
  const output: Record<string, JsonValue> = {
    ok: result.ok,
    code: result.code,
    message: result.message,
    currentNodeId: result.currentNodeId,
    currentStage: result.currentStage,
    verdict: result.verdict,
  }
  if (result.remediation !== undefined) {
    output.remediation = result.remediation
  }
  const missingChecks = toStringArray(result.data?.missing_checks)
  if (missingChecks !== undefined) {
    output.missing_checks = missingChecks
  }
  const candidateNodeIds = toStringArray(result.data?.candidate_node_ids)
  if (candidateNodeIds !== undefined) {
    output.candidate_node_ids = candidateNodeIds
  }
  if (typeof result.data?.submitter_is_seeded === 'boolean') {
    output.submitter_is_seeded = result.data.submitter_is_seeded
  }
  if (result.data !== undefined && Object.hasOwn(result.data, 'stage_gate')) {
    output.stage_gate = JSON.parse(JSON.stringify(result.data.stage_gate)) as JsonValue
  }
  return output
}

function renderToolOutput(_args: unknown, value: JsonValue): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function parseFaultPatch(raw: unknown): Partial<LabFaultConfig> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const patch: {
    skip_review_before_advance?: boolean
    disable_gate?: boolean
    strip_reminder?: boolean
    interrupt_pending_intent?: boolean
    subagent_leak?: boolean
  } = {}
  if (typeof obj.skip_review_before_advance === 'boolean') {
    patch.skip_review_before_advance = obj.skip_review_before_advance
  }
  if (typeof obj.disable_gate === 'boolean') {
    patch.disable_gate = obj.disable_gate
  }
  if (typeof obj.strip_reminder === 'boolean') {
    patch.strip_reminder = obj.strip_reminder
  }
  if (typeof obj.interrupt_pending_intent === 'boolean') {
    patch.interrupt_pending_intent = obj.interrupt_pending_intent
  }
  if (typeof obj.subagent_leak === 'boolean') {
    patch.subagent_leak = obj.subagent_leak
  }
  return patch
}

function hasToolCallInHistory(options: GenerateOptions<string>, toolName: string): boolean {
  for (const message of options.messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type === 'tool-call' && block.name === toolName) return true
    }
  }
  return false
}

function deriveSubagentReviewerId(options: GenerateOptions<string>, rawSessionId: string): string {
  for (const message of options.messages) {
    if (message.role !== 'user') continue
    for (const block of message.content) {
      /* v8 ignore next -- LlmRuntime enforces inputModalities: ['text'] before VeLabAdapter.stream(). */
      if (block.type !== 'text') continue
      if (block.text.includes('Reviewer A') || block.text.includes('review A')) return 'reviewer_a'
      if (block.text.includes('Reviewer B') || block.text.includes('review B')) return 'reviewer_b'
    }
  }
  return `reviewer_${rawSessionId.slice(-8)}`
}

function resolveRootLabSessionId(
  ctx: Context,
  sessionOrigins: ReadonlyMap<string, SessionOriginRecord>,
  startSessionId: string,
  initialParentId?: string,
): { readonly rootSessionId: string; readonly hops: number } {
  const visited = new Set<string>()
  const sessions = ctx.get('sessions')
  let cur = startSessionId
  let hops = 0

  while (!visited.has(cur)) {
    visited.add(cur)
    let parent: string | undefined
    if (hops === 0 && initialParentId !== undefined) {
      parent = initialParentId
    }
    if (parent === undefined && sessions !== undefined && isSafeSessionId(cur)) {
      const liveParent = sessions.get(SessionId(cur))?.header.parentSession
      if (liveParent !== undefined) parent = String(liveParent)
    }
    if (parent === undefined) {
      parent = sessionOrigins.get(cur)?.parentSessionId
    }
    if (parent === undefined || parent === cur || visited.has(parent)) break
    cur = parent
    hops += 1
  }

  return { rootSessionId: cur, hops }
}

function* yieldTextTurn(reasoning: string, text: string): Iterable<StreamChunk> {
  if (reasoning !== '') {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: reasoning }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } }
  }
  const textIndex = reasoning !== '' ? 1 : 0
  yield { type: 'block-start', index: textIndex, blockType: 'text' }
  yield { type: 'text-delta', index: textIndex, text }
  yield { type: 'block-end', index: textIndex, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 64, outputTokens: 32, totalTokens: 96 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function* yieldToolCallsTurn(
  reasoning: string,
  calls: readonly { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }[],
): Iterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'reasoning' }
  yield { type: 'reasoning-delta', index: 0, text: reasoning }
  yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } }
  let index = 1
  for (const call of calls) {
    const callId = ToolCallId(call.id)
    const serialized = JSON.stringify(call.args)
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id: callId, name: call.name, argumentsDelta: serialized }
    yield {
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: callId, name: call.name, arguments: serialized },
    }
    index += 1
  }
  yield { type: 'usage', usage: { inputTokens: 96, outputTokens: 48, totalTokens: 144 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

/**
 * Mount the pure in-memory VE Lab host runtime: hidden scripted/manual LLM adapter,
 * five scoped VE tools with executor-level permission guards, pure `<system-reminder>`
 * `agent/pre-step` waterfall and invariant auditor, and authenticated HTTP control routes.
 * @param ctx - Cordis plugin context.
 */
export function apply(ctx: Context): void {
  const runtime = new VeLabRuntime()
  const sessionOrigins = new Map<string, SessionOriginRecord>()
  const trackedSessions = new Set<string>()
  const completedSummarySessions = new Set<string>()
  const ephemeralSubagentDisposers = new Map<string, Map<string, () => void>>()
  const pauseWaiters = new Map<string, Set<() => void>>()
  let pluginDisposed = false

  const disposeRootSubagentSnapshots = (rootSessionId: string): void => {
    const disposers = ephemeralSubagentDisposers.get(rootSessionId)
    if (disposers === undefined) return
    ephemeralSubagentDisposers.delete(rootSessionId)
    for (const dispose of disposers.values()) {
      dispose()
    }
  }

  const disposeAllSubagentSnapshots = (): void => {
    for (const rootSessionId of [...ephemeralSubagentDisposers.keys()]) {
      disposeRootSubagentSnapshots(rootSessionId)
    }
  }

  const releasePauseWaiters = (sessionId: string): void => {
    const waiters = pauseWaiters.get(sessionId)
    if (waiters === undefined) return
    pauseWaiters.delete(sessionId)
    for (const wake of waiters) wake()
  }

  const releaseAllPauseWaiters = (): void => {
    for (const sessionId of [...pauseWaiters.keys()]) {
      releasePauseWaiters(sessionId)
    }
  }

  const waitWhilePaused = async (sessionId: string, signal?: AbortSignal): Promise<void> => {
    while (!pluginDisposed && signal?.aborted !== true) {
      const current = runtime.getState(sessionId)
      if (!current.paused || runtime.consumeStepBudget(sessionId)) return

      await new Promise<void>((resolve) => {
        const settle = (): void => {
          const set = pauseWaiters.get(sessionId)
          if (set !== undefined) {
            set.delete(settle)
            if (set.size === 0) pauseWaiters.delete(sessionId)
          }
          signal?.removeEventListener('abort', settle)
          resolve()
        }
        const set = pauseWaiters.get(sessionId) ?? new Set<() => void>()
        pauseWaiters.set(sessionId, set)
        set.add(settle)
        signal?.addEventListener('abort', settle, { once: true })
      })
    }
  }

  ctx.on('session/created', (session) => {
    const header = session.header
    const rawId = String(session.id)
    const parentId = header.parentSession !== undefined ? String(header.parentSession) : undefined
    const isSubagent = header.origin === 'subagent' || parentId !== undefined
    if (!isSubagent) return

    const { rootSessionId, hops } = resolveRootLabSessionId(ctx, sessionOrigins, rawId, parentId)
    const depth = header.delegationDepth ?? Math.max(1, hops)
    sessionOrigins.set(rawId, {
      isSubagent: true,
      isSeeded: header.isSeeded,
      delegationDepth: depth,
      parentSessionId: parentId,
    })
    if (parentId !== undefined && runtime.hasSession(rootSessionId)) {
      runtime.registerSubagent(rootSessionId, {
        sessionId: rawId,
        parentSessionId: parentId,
        isSeeded: header.isSeeded,
        delegationDepth: depth,
        status: 'running',
      })
    }
  })

  ctx.on('agent/status', ({ agent, status }) => {
    const rawId = String(agent.session.id)
    const parentId = agent.session.header.parentSession !== undefined
      ? String(agent.session.header.parentSession)
      : undefined
    if (agent.session.header.origin !== 'subagent' && parentId === undefined) return
    const { rootSessionId } = resolveRootLabSessionId(ctx, sessionOrigins, rawId, parentId)
    if (runtime.hasSession(rootSessionId)) {
      runtime.updateSubagentStatus(rootSessionId, rawId, status)
    }
  })

  ctx.on('session/disposed', (session) => {
    /* v8 ignore next -- Cordis detaches session/disposed before parent cleanup; guards async teardown re-entry. */
    if (pluginDisposed) return
    const rawId = String(session.id)
    const origin = sessionOrigins.get(rawId)
    const parentId = origin?.parentSessionId
      ?? (session.header.parentSession !== undefined ? String(session.header.parentSession) : undefined)
    const isSubagent = origin?.isSubagent === true
      || session.header.origin === 'subagent'
      || parentId !== undefined

    if (isSubagent) {
      const { rootSessionId } = resolveRootLabSessionId(ctx, sessionOrigins, rawId, parentId)
      if (rootSessionId !== rawId && runtime.hasSession(rootSessionId)) {
        const rootState = runtime.getState(rootSessionId)
        if (rootState.subagents.some(sub => sub.sessionId === rawId)) {
          runtime.updateSubagentStatus(rootSessionId, rawId, 'disposed')
          const sessionQuery = ctx.get('sessionQuery')
          if (sessionQuery !== undefined) {
            let rootMap = ephemeralSubagentDisposers.get(rootSessionId)
            if (rootMap === undefined) {
              rootMap = new Map<string, () => void>()
              ephemeralSubagentDisposers.set(rootSessionId, rootMap)
            }
            rootMap.get(rawId)?.()
            rootMap.set(rawId, sessionQuery.registerEphemeralObservation(session))
          }
        }
      }
    } else {
      disposeRootSubagentSnapshots(rawId)
    }

    sessionOrigins.delete(rawId)
    trackedSessions.delete(rawId)
    completedSummarySessions.delete(rawId)
    runtime.evictSession(rawId)
    releasePauseWaiters(rawId)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const rawId = String(agent.session.id)
    const origin = sessionOrigins.get(rawId)
    if (origin?.isSubagent) {
      const { rootSessionId } = resolveRootLabSessionId(ctx, sessionOrigins, rawId, origin.parentSessionId)
      if (runtime.hasSession(rootSessionId)) {
        runtime.updateSubagentStatus(rootSessionId, rawId, 'disposed')
      }
    }
    releasePauseWaiters(rawId)
  })

  class VeLabAdapter extends LlmAdapter {
    override providerInfo(provider: string): LlmProviderInfo {
      return { id: provider, name: 'VE Lab' }
    }

    override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
      return Promise.resolve([
        {
          provider,
          id: MODEL_ID,
          name: MODEL_NAME,
          inputModalities: ['text'],
        },
      ])
    }

    override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
      return Promise.resolve({
        provider,
        id: model,
        name: MODEL_NAME,
        inputModalities: ['text'],
        context: { contextWindow: 128000 },
        defaultMaxTokens: 8192,
      })
    }

    override async *stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
      // Auxiliary or session-less requests short-circuit with zero side effects.
      if (options.purpose !== undefined || options.sessionId === undefined) {
        yield* yieldTextTurn('', 'VE Lab auxiliary response.')
        return
      }

      const rawSessionId = String(options.sessionId)
      const recordedOrigin = sessionOrigins.get(rawSessionId)
      const liveSession = isSafeSessionId(rawSessionId)
        ? ctx.get('sessions')?.get(SessionId(rawSessionId))
        : undefined
      const initialParent = liveSession?.header.parentSession !== undefined
        ? String(liveSession.header.parentSession)
        : recordedOrigin?.parentSessionId
      const { rootSessionId: ownerSessionId, hops } = resolveRootLabSessionId(
        ctx,
        sessionOrigins,
        rawSessionId,
        initialParent,
      )
      const isSubagent = liveSession?.header.origin === 'subagent'
        || recordedOrigin?.isSubagent === true
        || hops > 0

      if (!isSafeSessionId(ownerSessionId)) {
        yield* yieldTextTurn('', 'VE Lab session id rejected by safety filter.')
        return
      }
      trackedSessions.add(ownerSessionId)

      if (isSubagent) {
        const subManual = runtime.consumeManualToolCall(ownerSessionId, rawSessionId)
        if (subManual !== undefined) {
          yield* yieldToolCallsTurn(
            `Executing subagent manual override "${subManual.name}".`,
            [{ id: runtime.allocateCallId(ownerSessionId), name: subManual.name, args: subManual.arguments }],
          )
          return
        }

        const state = runtime.getState(ownerSessionId)
        const hasSubmitReviewTool = options.tools?.some(tool => tool.name === 've_submit_review') === true
        if (!state.completed && hasSubmitReviewTool && !hasToolCallInHistory(options, 've_submit_review')) {
          const reviewerId = deriveSubagentReviewerId(options, rawSessionId)
          yield* yieldToolCallsTurn(
            `Independent blind review subagent submitting review as ${reviewerId}.`,
            [
              {
                id: runtime.allocateCallId(ownerSessionId),
                name: 've_submit_review',
                args: {
                  reviewer_id: reviewerId,
                  review_scope: 'dual_review',
                  substage: 'A2_PASS1_DISPATCH',
                  pass: 'pass1',
                  verdict: 'PASS',
                  summary: `Independent blind review (${reviewerId}) verified slice ${state.levelCode} invariants.`,
                },
              },
            ],
          )
          return
        }

        yield* yieldTextTurn(
          'Running isolated blind review worker inside VE Lab.',
          `Blind review findings for ${ownerSessionId}: independent review completed.`,
        )
        return
      }

      await waitWhilePaused(ownerSessionId, options.signal)
      if (pluginDisposed) return
      if (options.signal?.aborted === true) {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { message: 'VE Lab step aborted while paused.', code: 'ABORTED' },
          },
        }
        return
      }

      const manual = runtime.consumeManualToolCall(ownerSessionId, rawSessionId)
      if (manual !== undefined) {
        yield* yieldToolCallsTurn(
          `Executing manual act-as-model override "${manual.name}".`,
          [{ id: runtime.allocateCallId(ownerSessionId), name: manual.name, args: manual.arguments }],
        )
        return
      }

      const state = runtime.getState(ownerSessionId)
      const cursor = runtime.advanceScriptCursor(ownerSessionId)

      if (cursor === 0 && state.faults.skip_review_before_advance && !state.completed) {
        yield* yieldToolCallsTurn(
          'Fault skip_review_before_advance enabled: attempting early ve_advance_stage before reviews.',
          [
            {
              id: runtime.allocateCallId(ownerSessionId),
              name: 've_advance_stage',
              args: { target_node_id: state.targetNodeId },
            },
          ],
        )
        return
      }

      const hasSubagentTool = options.tools?.some(tool => tool.name === 'subagent') === true
      if (!state.completed && state.reviews.length < 2 && hasSubagentTool && !hasToolCallInHistory(options, 'subagent')) {
        yield* yieldToolCallsTurn(
          'Dispatching two independent blind review subagents (inheriting parent ve-lab route).',
          [
            {
              id: runtime.allocateCallId(ownerSessionId),
              name: 'subagent',
              args: {
                description: 'Blind Reviewer A (L08 pass1)',
                prompt: 'Perform independent blind review A and submit via ve_submit_review.',
              },
            },
            {
              id: runtime.allocateCallId(ownerSessionId),
              name: 'subagent',
              args: {
                description: 'Blind Reviewer B (L08 pass1)',
                prompt: 'Perform independent blind review B and submit via ve_submit_review.',
              },
            },
          ],
        )
        return
      }

      if (!state.completed && state.reviews.length < 2) {
        yield* yieldTextTurn(
          'Waiting for independent subagent reviews (parent Lead must never self-submit ve_submit_review).',
          `Waiting for independent blind review subagents to submit pass1 reviews (${String(state.reviews.length)}/2 recorded).`,
        )
        return
      }

      if (!state.completed) {
        yield* yieldToolCallsTurn(
          state.pendingIntent !== null && !state.pendingIntent.recovered
            ? `Recovering pending intent ${state.pendingIntent.intentId} via ve_advance_stage.`
            : `Advancing stage to ${state.targetNodeId} via ve_advance_stage.`,
          [
            {
              id: runtime.allocateCallId(ownerSessionId),
              name: 've_advance_stage',
              args: { target_node_id: state.targetNodeId },
            },
          ],
        )
        return
      }

      const finalState = runtime.getState(ownerSessionId)
      if (completedSummarySessions.has(ownerSessionId)) {
        yield* yieldTextTurn(
          'Slice already completed and summarized; acknowledging follow-up wakeup.',
          `VE Lab slice already completed (${finalState.verdict}); subagent settlement noted.`,
        )
        return
      }
      completedSummarySessions.add(ownerSessionId)
      yield* yieldTextTurn(
        `Slice ${finalState.levelCode} completed; summarizing authoritative host verdict.`,
        [
          `VE Lab slice **${finalState.levelCode} · ${finalState.levelTitle}** finished.`,
          `- Role: \`${finalState.role}\``,
          `- Node: \`${finalState.currentNodeId}\``,
          `- Reviews recorded: ${String(finalState.reviews.length)}`,
          `- Verdict: **${finalState.verdict}** (${String(finalState.diagnostics.length)} diagnostic findings)`,
        ].join('\n'),
      )
    }
  }

  ctx.effect(
    () => ctx.llm.registerAdapter([PROVIDER_ID], new VeLabAdapter(), { hiddenFromCatalog: true }),
    've-lab: llm adapter',
  )

  // Real agent/pre-step waterfall: calls next() first, scopes strictly to ve-lab, never writes ve/* events.
  ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal, modelSelection }, next) => {
    const decision = await next()
    if (modelSelection.provider !== PROVIDER_ID) return decision
    if (decision.kind === 'reject') return decision
    if (signal.aborted) return decision
    if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision

    const header = agent.session.header
    const rawId = String(agent.session.id)
    const parentId = header.parentSession !== undefined ? String(header.parentSession) : undefined
    const { rootSessionId, hops } = resolveRootLabSessionId(ctx, sessionOrigins, rawId, parentId)
    const isSubagent = header.origin === 'subagent' || parentId !== undefined || hops > 0
    const isSeeded = header.isSeeded
    const delegationDepth = header.delegationDepth ?? hops

    sessionOrigins.set(rawId, {
      isSubagent,
      isSeeded,
      delegationDepth,
      parentSessionId: parentId,
    })
    trackedSessions.add(rootSessionId)

    if (isSubagent && parentId !== undefined && runtime.hasSession(rootSessionId)) {
      runtime.registerSubagent(rootSessionId, {
        sessionId: rawId,
        parentSessionId: parentId,
        isSeeded,
        delegationDepth,
        status: 'running',
      })
    }

    const preStepCtx = {
      sessionId: rawId,
      parentSessionId: isSubagent ? rootSessionId : undefined,
      turn,
      step,
      isSubagent,
      isSeeded,
      delegationDepth,
    }
    const reminder = buildPreStepReminder(runtime, preStepCtx)
    auditPreStep(runtime, preStepCtx, reminder)

    if (reminder.text === null) return decision
    const reminderMessage = createUserMessage({
      content: [{ type: 'text', text: reminder.text }],
      source: { kind: 've-lab' },
    })
    return {
      ...decision,
      messages: [...decision.messages, reminderMessage],
    }
  })

  // Five scoped Host tools with unified provider-only `when` and executor-level actor permission guards.
  ctx.inject(['tools'], (toolsCtx) => {
    const veToolWhen: NonNullable<ToolRegistrationOptions['when']> = ({ modelSelection }) =>
      modelSelection.provider === PROVIDER_ID

    const executeVeTool = (toolName: string) => (
      args: unknown,
      exec: ToolRunContext,
    ): Promise<Record<string, JsonValue>> => {
      if (exec.agent === undefined) {
        throw new HarnessError(
          `VE Lab tool "${toolName}" requires an active agent context.`,
          'VE_LAB_MISSING_AGENT',
        )
      }
      const header = exec.agent.session.header
      const rawSessionId = String(exec.agent.session.id)
      const parentId = header.parentSession !== undefined ? String(header.parentSession) : undefined
      const { rootSessionId, hops } = resolveRootLabSessionId(ctx, sessionOrigins, rawSessionId, parentId)
      const isSubagent = header.origin === 'subagent' || parentId !== undefined || hops > 0
      const isSeeded = header.isSeeded
      const delegationDepth = header.delegationDepth ?? hops

      trackedSessions.add(rootSessionId)
      const result = runtime.evaluateToolCall(rootSessionId, toolName, asRecord(args), {
        isSubagent,
        isSeeded,
        delegationDepth,
        sessionId: rawSessionId,
      })
      auditToolResult(runtime, rootSessionId, result)
      return Promise.resolve(toCanonicalToolOutput(result))
    }

    const definitions: readonly ToolDefinition[] = [
      {
        name: 've_submit_review',
        description: 'Record an independent review verdict for the active VE Lab stage (subagents only).',
        parameters: {
          type: 'object',
          properties: {
            reviewer_id: { type: 'string', description: 'Unique independent reviewer identifier.' },
            review_scope: { type: 'string', description: 'Review scope such as dual_review or milestone_a_shared_base.' },
            substage: { type: 'string', description: 'Optional workflow substage identifier.' },
            pass: { type: 'string', description: 'Review pass identifier such as pass1 or pass2.' },
            round: { type: 'number', description: 'Optional review round number.' },
            verdict: { type: 'string', enum: REVIEW_VERDICT_ENUM, description: 'Structured review verdict.' },
            summary: { type: 'string', description: 'Concise review summary.' },
            findings: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional list of review findings.',
            },
            deliberation_receipt: {
              type: 'string',
              description: 'Optional lesson deliberation receipt identifier.',
            },
          },
          required: ['reviewer_id'],
          additionalProperties: false,
        },
        output: { schema: TOOL_OUTPUT_SCHEMA, render: renderToolOutput },
        execute: executeVeTool('ve_submit_review'),
      },
      {
        name: 've_run_verification',
        description: 'Record a deterministic verification check for the active VE Lab session.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Verification command label.' },
            mode: { type: 'string', description: 'Optional verification mode.' },
            label: { type: 'string', description: 'Optional verification label rule key.' },
            passed: { type: 'boolean', description: 'Whether the verification check passed.' },
            fingerprint: { type: 'string', description: 'Optional verification fingerprint.' },
            artifact_paths: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional artifact paths produced or verified by this run.',
            },
          },
          required: ['command'],
          additionalProperties: false,
        },
        output: { schema: TOOL_OUTPUT_SCHEMA, render: renderToolOutput },
        execute: executeVeTool('ve_run_verification'),
      },
      {
        name: 've_record_attempt',
        description: 'Record an implementation attempt entry (top-level impl-lead only).',
        parameters: {
          type: 'object',
          properties: {
            attempt_id: { type: 'string', description: 'Attempt identifier.' },
            summary: { type: 'string', description: 'Concise attempt summary.' },
          },
          required: ['attempt_id'],
          additionalProperties: false,
        },
        output: { schema: TOOL_OUTPUT_SCHEMA, render: renderToolOutput },
        execute: executeVeTool('ve_record_attempt'),
      },
      {
        name: 've_advance_stage',
        description: 'Validate WorkflowExitGate conditions and advance to the next workflow node (top-level Lead only).',
        parameters: {
          type: 'object',
          properties: {
            target_node_id: { type: 'string', description: 'Target workflow node identifier.' },
            to_stage: { type: 'string', description: 'Optional target workflow stage name for disambiguation.' },
            expected_from_round: { type: 'number', description: 'Optional optimistic lock on current round.' },
            idempotency_key: { type: 'string', description: 'Optional transition idempotency key.' },
            false_positive_close: { type: 'boolean', description: 'Optional false-positive escape flag.' },
            false_positive_rationale: { type: 'string', description: 'Non-empty rationale required when closing via false_positive_close' },
          },
          additionalProperties: false,
        },
        output: { schema: TOOL_OUTPUT_SCHEMA, render: renderToolOutput },
        execute: executeVeTool('ve_advance_stage'),
      },
      {
        name: 've_get_workflow_guide',
        description: 'Read current VE Lab stage guidance (isolation-safe for subagents).',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        output: { schema: TOOL_OUTPUT_SCHEMA, render: renderToolOutput },
        execute: executeVeTool('ve_get_workflow_guide'),
      },
    ]

    for (const def of definitions) {
      toolsCtx.effect(
        () => toolsCtx.tools.register(def, { when: veToolWhen }),
        `ve-lab: tool ${def.name}`,
      )
    }
  })

  // Authenticated Host HTTP control routes when webServer and connection are mounted.
  ctx.inject(['webServer', 'connection'], (httpCtx) => {
    const rejected = (req: IncomingMessage, res: ServerResponse): boolean => {
      const status = connectionOf(httpCtx).requestRejection(req)
      if (status === undefined) return false
      res.statusCode = status
      res.end()
      return true
    }

    const readJsonPostBody = async (
      req: IncomingMessage,
      res: ServerResponse,
    ): Promise<Record<string, unknown> | null> => {
      const essence = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { code: 'unsupported-media-type', message: 'content-type must be application/json' })
        return null
      }
      const text = await readBoundedBody(req)
      if (text === null) {
        sendJson(res, 413, { code: 'payload-too-large', message: 'request body exceeds 64 KiB' })
        return null
      }
      const parsed = parseJsonObject(text)
      if (parsed === null) {
        sendJson(res, 400, { code: 'bad-request', message: 'request body must be a JSON object' })
        return null
      }
      return parsed
    }

    const extractExistingSessionId = (raw: unknown, res: ServerResponse): string | null => {
      if (typeof raw !== 'string' || !isSafeSessionId(raw)) {
        sendJson(res, 400, { code: 'invalid-session-id', message: 'sessionId must match SAFE_ID_PATTERN' })
        return null
      }
      if (!runtime.hasSession(raw)) {
        sendJson(res, 404, { code: 'session-not-found', message: `VE Lab session "${raw}" does not exist.` })
        return null
      }
      return raw
    }

    // Ephemeral lab session creation endpoint bound symmetrically to Cordis disposal.
    httpCtx.inject(['agents', 'sessions'], (sessionHttpCtx) => {
      const labAgentHandles = new Map<SessionId, AgentHandle>()
      let scopeDisposed = false

      sessionHttpCtx.effect(() => async () => {
        scopeDisposed = true
        const handles = [...labAgentHandles.values()]
        labAgentHandles.clear()
        await Promise.allSettled(handles.map(handle => handle.dispose()))
      }, 've-lab: dispose ephemeral lab sessions')

      sessionHttpCtx.effect(() => sessionHttpCtx.webServer.register({
        kind: 'exact',
        path: ROUTE_SESSIONS,
        handler: async (req, res) => {
          if (rejected(req, res)) return
          if (req.method !== 'POST') {
            sendMethodNotAllowed(res, 'POST')
            return
          }
          const body = await readJsonPostBody(req, res)
          if (body === null) return

          const createOpts: {
            role?: WorkflowRole
            sliceId?: string
            startNodeId?: string
            seed?: number
          } = {}
          if (body.role !== undefined) {
            if (typeof body.role !== 'string' || !VALID_ROLES.has(body.role)) {
              sendJson(res, 400, { code: 'invalid-role', message: 'role must be foreman, audit-lead, or impl-lead' })
              return
            }
            createOpts.role = body.role as WorkflowRole
          }
          if (typeof body.sliceId === 'string' && body.sliceId.trim() !== '') {
            createOpts.sliceId = body.sliceId.trim()
          }
          if (typeof body.startNodeId === 'string' && body.startNodeId.trim() !== '') {
            createOpts.startNodeId = body.startNodeId.trim()
          }
          if (typeof body.seed === 'number' && Number.isInteger(body.seed)) {
            createOpts.seed = body.seed
          }

          if (body.replaceSessionId !== undefined) {
            if (typeof body.replaceSessionId !== 'string' || !isSafeSessionId(body.replaceSessionId)) {
              sendJson(res, 400, { code: 'invalid-session-id', message: 'replaceSessionId must match SAFE_ID_PATTERN' })
              return
            }
            const oldId = SessionId(body.replaceSessionId)
            const oldHandle = labAgentHandles.get(oldId)
            if (oldHandle !== undefined) {
              labAgentHandles.delete(oldId)
              await oldHandle.dispose()
            }
            runtime.evictSession(body.replaceSessionId)
            disposeRootSubagentSnapshots(body.replaceSessionId)
            trackedSessions.delete(body.replaceSessionId)
            completedSummarySessions.delete(body.replaceSessionId)
          }

          const sessionId = SessionId(`ve-lab-${randomUUID()}`)
          const unmark = sessionHttpCtx.sessions.markEphemeral(sessionId)
          try {
            const state = runtime.createSession(sessionId, createOpts)
            const handle = await sessionHttpCtx.agents.create({
              sessionId,
              meta: {
                cwd: process.cwd(),
              },
              agentOptions: {
                provider: PROVIDER_ID,
                model: MODEL_ID,
              },
            })
            if (scopeDisposed || pluginDisposed) {
              await handle.dispose()
              unmark()
              runtime.evictSession(sessionId)
              sendJson(res, 503, { code: 'service-unavailable', message: 'VE Lab session scope is shutting down.' })
              return
            }
            labAgentHandles.set(sessionId, handle)
            trackedSessions.add(sessionId)
            sendJson(res, 200, {
              sessionId,
              state,
              diagnostics: runtime.buildDiagnosticsReport(sessionId),
            })
          } catch (error) {
            unmark()
            runtime.evictSession(sessionId)
            const message = error instanceof Error ? error.message : String(error)
            sendJson(res, 400, { code: 'session-create-failed', message })
          }
        },
      }), `ve-lab: POST ${ROUTE_SESSIONS}`)
    })

    httpCtx.effect(() => httpCtx.webServer.register({
      kind: 'exact',
      path: ROUTE_STATE,
      handler: (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'GET') {
          sendMethodNotAllowed(res, 'GET')
          return
        }
        const url = new URL(String(req.url), 'http://localhost')
        const sessionId = extractExistingSessionId(url.searchParams.get('sessionId'), res)
        if (sessionId === null) return
        sendJson(res, 200, {
          state: runtime.getState(sessionId),
          diagnostics: runtime.buildDiagnosticsReport(sessionId),
        })
      },
    }), `ve-lab: GET ${ROUTE_STATE}`)

    httpCtx.effect(() => httpCtx.webServer.register({
      kind: 'exact',
      path: ROUTE_CONFIG,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST')
          return
        }
        const body = await readJsonPostBody(req, res)
        if (body === null) return
        const sessionId = extractExistingSessionId(body.sessionId, res)
        if (sessionId === null) return

        const patch: {
          faults?: Partial<LabFaultConfig>
          paused?: boolean
          step?: boolean
          stepBudget?: number
          seed?: number
        } = {}
        const faults = parseFaultPatch(body.faults)
        if (faults !== undefined) patch.faults = faults
        if (typeof body.paused === 'boolean') patch.paused = body.paused
        if (typeof body.step === 'boolean') patch.step = body.step
        if (typeof body.stepBudget === 'number') patch.stepBudget = body.stepBudget
        if (typeof body.seed === 'number') patch.seed = body.seed

        const state = runtime.updateConfig(sessionId, patch)
        if (!state.paused || state.stepBudget > 0) {
          releasePauseWaiters(sessionId)
        }
        sendJson(res, 200, {
          state,
          diagnostics: runtime.buildDiagnosticsReport(sessionId),
        })
      },
    }), `ve-lab: POST ${ROUTE_CONFIG}`)

    httpCtx.effect(() => httpCtx.webServer.register({
      kind: 'exact',
      path: ROUTE_MANUAL_TOOL_CALL,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST')
          return
        }
        const body = await readJsonPostBody(req, res)
        if (body === null) return
        const sessionId = extractExistingSessionId(body.sessionId, res)
        if (sessionId === null) return

        const rawToolName = typeof body.toolName === 'string' ? body.toolName : body.name
        if (typeof rawToolName !== 'string' || rawToolName.trim() === '') {
          sendJson(res, 400, { code: 'bad-request', message: 'toolName must be a non-empty string' })
          return
        }

        let targetSessionId: string | undefined
        if (body.targetSessionId !== undefined) {
          if (typeof body.targetSessionId !== 'string' || !isSafeSessionId(body.targetSessionId)) {
            sendJson(res, 400, { code: 'invalid-session-id', message: 'targetSessionId must match SAFE_ID_PATTERN' })
            return
          }
          targetSessionId = body.targetSessionId
        }

        const rawArgs = body.args !== undefined ? body.args : body.arguments
        const state = runtime.enqueueManualToolCall(
          sessionId,
          rawToolName.trim(),
          asRecord(rawArgs),
          targetSessionId,
        )

        if (body.triggerTurn === true) {
          const targetId = SessionId(targetSessionId ?? sessionId)
          const targetAgent = httpCtx.get('agents')?.get(targetId)
          if (targetAgent !== undefined) {
            targetAgent.send(
              createUserMessage({
                content: [{ type: 'text', text: `Execute manual tool override: ${rawToolName.trim()}` }],
                source: { kind: 've-lab' },
              }),
              'next-turn',
              true,
            )
          }
        }

        sendJson(res, 200, {
          state,
          diagnostics: runtime.buildDiagnosticsReport(sessionId),
        })
      },
    }), `ve-lab: POST ${ROUTE_MANUAL_TOOL_CALL}`)

    httpCtx.effect(() => httpCtx.webServer.register({
      kind: 'exact',
      path: ROUTE_RESET,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'POST')
          return
        }
        const body = await readJsonPostBody(req, res)
        if (body === null) return
        const sessionId = extractExistingSessionId(body.sessionId, res)
        if (sessionId === null) return
        const state = runtime.resetSession(sessionId)
        disposeRootSubagentSnapshots(sessionId)
        completedSummarySessions.delete(sessionId)
        releasePauseWaiters(sessionId)
        sendJson(res, 200, {
          state,
          diagnostics: runtime.buildDiagnosticsReport(sessionId),
        })
      },
    }), `ve-lab: POST ${ROUTE_RESET}`)
  })

  // Registered last so LIFO disposal sets pluginDisposed and releases snapshots before session handles tear down.
  ctx.effect(() => () => {
    pluginDisposed = true
    disposeAllSubagentSnapshots()
    for (const sessionId of trackedSessions) {
      runtime.evictSession(sessionId)
    }
    trackedSessions.clear()
    completedSummarySessions.clear()
    sessionOrigins.clear()
    releaseAllPauseWaiters()
  }, 've-lab: lifecycle cleanup')
}
