/**
 * Voice Edge bridge plugin. Exposes a token-authenticated HTTP API under
 * `config.path` (default `/api/voice-edge`) on the composed `webServer`
 * service so an external voice_edge.py process can:
 *
 *   1. bind one of its conversations to a Harness session (`session/bind`),
 *      receiving the Harness tool schemas visible to that session's agent;
 *   2. append one mirror event — user turn, model step, finish — into the
 *      session log (`event`);
 *   3. execute Harness tools as that agent (`tool/execute`).
 *
 * Boundary contract: the plugin never returns model context (no messages, no
 * system prompt, no assembled history) — voice_edge.py remains the sole owner
 * of the model request and of the client-visible output, and every mirror
 * append is content the client explicitly delivered. The plugin's own log
 * writes are only the tool-call/tool-result pairs of executions it performed.
 * The Harness agent created per conversation is a scope and session container
 * only; the plugin never submits inbox work, so its loop never runs a model.
 * @module @deepseek-ai/dsh-voice-edge
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageId, ToolSchema } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
// Type-only edges: resolve optional peer service and event merges without
// introducing runtime value imports.
import type {} from '@deepseek-ai/dsh-agent-preset'
import type { ListActivityContributor, SearchScopeContributor } from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-query'
import { ToolExecutorUnavailableError } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {
  SessionActivityRequest,
  SessionDeleteDrainRequest,
  SessionDeleteRecoveryToken,
  WorkspaceRegistry,
} from '@deepseek-ai/dsh-workspace'
import type {
  VoiceEdgeAck,
  VoiceEdgeActivityState,
  VoiceEdgeError,
  VoiceEdgeMessageProjection,
  VoiceEdgeService,
  VoiceEdgeSessionState,
  VoiceEdgeToolResult,
} from './types.ts'
import { installVehInterceptor } from './interceptor.ts'
import {
  installBrandFetchRewrite,
  installBrandRewrite,
} from './brand.ts'

export type * from './types.ts'
export type { VehInterceptorOptions } from './interceptor.ts'
export type { BrandRewriteResult, BrandRule } from './brand.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Read-only host inspection surface for Voice Edge mirror sessions. */
    voiceEdge: VoiceEdgeService
  }
}

export const name = 'voice-edge'
export const inject = ['webServer', 'agents', 'tools', 'sessions']

/** Plugin configuration. The token is the only required value. */
export interface Config {
  /** Absolute route prefix the API is mounted under. */
  path: string
  /** Shared secret voice_edge.py presents as `Authorization: Bearer`. */
  token: string
  /**
   * Answer `approval/request` for voice-edge-owned agents with
   * `allowed-once`. Voice Edge turns are non-interactive — there is no user
   * at this bridge to answer an ask — so a policy of `ask` would otherwise
   * fail closed and deny every guarded tool.
   */
  autoApprove: boolean
  /** Fallback working directory for created agents (request `cwd` wins). */
  cwd?: string
  /**
   * Agent preset every created conversation joins, overriding the roster
   * default. Ignored when no `agentPresets` service is composed — such
   * deployments (e.g. the base-only profile) expose model-facing tools in the
   * host layer, where every agent already sees them.
   */
  preset?: string
  /** Request body cap in bytes. */
  maxBodyBytes: number
  /** Wall-clock budget for one tool execution. */
  toolTimeoutMs: number
  /** Bound on live conversations; least-recently-used are disposed. */
  maxConversations: number
}

/** Schemastery configuration for the voice-edge bridge. */
export const Config: z<Config> = z.object({
  path: z.string().default('/api/voice-edge'),
  token: z.string().required(),
  autoApprove: z.boolean().default(true),
  cwd: z.string(),
  preset: z.string(),
  maxBodyBytes: z.natural().min(1).default(8 * 1024 * 1024),
  toolTimeoutMs: z.natural().min(1).default(120_000),
  maxConversations: z.natural().min(1).default(256),
})

/** One voice-edge conversation bound to its Harness agent/session. */
interface Conversation {
  /** Canonical conversation key (full key when known, else boot key). */
  key: string
  sessionId: SessionId
  agent: Agent
  /** Present when this plugin created the agent (ownership to dispose). */
  handle?: AgentHandle
  /** Last sequence handed out for ordering responses. */
  sequence: number
  /** Serializes tool executions so log pairs never interleave. */
  chain: Promise<unknown>
  /** Number of queued or in-flight tool executions protecting this conversation from eviction. */
  activeTools: number
  /** True once evicted, externally disposed, or torn down with the plugin. */
  disposed: boolean
  /** Aborted when the conversation is disposed, evicted, or torn down. */
  abortController: AbortController
  /**
   * Active Continue generate-title turn: the instruction arrived but the turn
   * has not finished. Mirror events are withheld (the turn is not conversation
   * content) and the last step text becomes the title at finish.
   */
  titleTurn?: { text: string } | undefined
  /** Ids of `nextTurn` settlement messages already surfaced to `wait_agent` on this conversation. */
  reportedNextTurnIds: Set<MessageId>
  touched: number
}

/** Error carrying the HTTP status the handler should answer with. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly type = 'voice_edge_error',
    readonly headers?: Record<string, string>,
  ) {
    super(message)
  }
}

/** Mirror texts are stored verbatim: `config.maxBodyBytes` is the single size
 * bound, enforced at the HTTP wire — the log never truncates what arrived. */

/** Placeholder title every voice-edge session carries until a generated or user title lands. */
const DEFAULT_TITLE = 'voice-edge'
/** UTF-8 byte budget for generated titles; Continue asks the model for 3-4 words. */
const TITLE_MAX_BYTES = 200

/** Internal abort reason signaling `wait_agent` woke on a bridged `nextTurn` subagent settlement. */
const WAKE_ON_SETTLEMENT = Symbol('voice-edge:wake-on-settlement')
const WAIT_AGENT_TOOL_NAME = 'wait_agent'
const WAIT_AGENT_MIN_TIMEOUT_MS = 10_000
const WAIT_AGENT_MAX_TIMEOUT_MS = 3_600_000
const WAIT_AGENT_WOKE_TEXT = '{"timedOut":false}'

/**
 * Check whether raw `wait_agent` arguments carry an omitted or valid
 * `timeout_ms` (`[10_000, 3_600_000]` safe integer). Invalid arguments return
 * `false` so the underlying tool reports `WAIT_INVALID_TIMEOUT`.
 */
function hasValidWaitAgentTimeout(rawArgs: JsonValue): boolean {
  let parsed: unknown = rawArgs
  if (typeof rawArgs === 'string') {
    if (rawArgs === '') return true
    try {
      parsed = JSON.parse(rawArgs)
    } catch {
      return false
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return false
  }
  const timeoutMs = (parsed as Record<string, unknown>)['timeout_ms']
  if (timeoutMs === undefined) return true
  return (
    typeof timeoutMs === 'number'
    && Number.isSafeInteger(timeoutMs)
    && timeoutMs >= WAIT_AGENT_MIN_TIMEOUT_MS
    && timeoutMs <= WAIT_AGENT_MAX_TIMEOUT_MS
  )
}

/**
 * Return ids of live `nextTurn` `subagent-settled` messages that have not yet
 * been committed to `reportedNextTurnIds`. Purely read-only so aborted or
 * disconnected `wait_agent` calls never advance the cursor.
 */
function peekUnreportedNextTurnSettlements(convo: Conversation): MessageId[] {
  const ids: MessageId[] = []
  for (const msg of convo.agent.inbox.nextTurn) {
    if (
      (msg.source as { readonly kind?: string } | undefined)?.kind === 'subagent-settled'
      && !convo.reportedNextTurnIds.has(msg.id)
    ) {
      ids.push(msg.id)
    }
  }
  return ids
}

/**
 * Prune stale ids from `reportedNextTurnIds` against live `nextTurn` entries
 * and commit only the exact `ids` snapshot observed by the waking call.
 * Never rescans `nextTurn`, so settlements arriving after wake remain unreported.
 */
function commitReportedNextTurnIds(convo: Conversation, ids: readonly MessageId[]): void {
  const liveIds = new Set(convo.agent.inbox.nextTurn.map(msg => msg.id))
  for (const id of convo.reportedNextTurnIds) {
    if (!liveIds.has(id)) convo.reportedNextTurnIds.delete(id)
  }
  for (const id of ids) {
    if (liveIds.has(id)) convo.reportedNextTurnIds.add(id)
  }
}

/**
 * Continue's generateTitle request rides the same conversation as an ordinary
 * fresh user turn: the fixed instruction opens the text and the conversation
 * content follows. The model's reply is the title itself, so the turn never
 * mirrors into the log — it folds into `session/title` at finish.
 */
function isTitleGenerationPrompt(text: string): boolean {
  return text.startsWith('Given the following') && text.includes('please reply with a title')
}

/**
 * A generated title only replaces the placeholder: once a real title stands —
 * an earlier generation, or an explicit user rename, which pins — the session
 * keeps it.
 */
function generatedTitleApplies(session: Session): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const latest = session.snapshotEvents().findLast(event => event.type === 'session/title')
  return latest === undefined || latest.data.title === DEFAULT_TITLE
}

/** Flatten result content blocks into model-facing text for the wire. */
function flattenContent(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') {
      parts.push(block.text)
    } else {
      parts.push(JSON.stringify(block))
    }
  }
  return parts.join('\n')
}

/** Coerce an unknown value to a trimmed string, or '' when absent. */
function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Validate an explicit non-negative safe-integer sequence or generate the next value. */
function parseSequence(raw: JsonValue | undefined, fallback: () => number): number {
  if (raw === undefined) return fallback()
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new HttpError(400, 'sequence must be a non-negative safe integer', 'invalid_sequence')
  }
  return raw
}

/** Deterministic session-id prefix for Voice Edge mirror sessions. */
const VOICE_EDGE_SESSION_PREFIX = 'voice-edge-'

/** Stable session identity for a conversation key; the raw key never leaves the process. */
function sessionIdFor(conversationKey: string): SessionId {
  const digest = createHash('sha256').update(conversationKey).digest('hex')
  return SessionId(`${VOICE_EDGE_SESSION_PREFIX}${digest}`)
}

/** Test whether a session id uses the deterministic voice-edge mirror prefix. */
function isMirrorSessionId(sessionId: SessionId): boolean {
  return sessionId.startsWith(VOICE_EDGE_SESSION_PREFIX)
}

/** Runtime validator for the independent `voiceEdgeActivity` projection state. */
function parseVoiceEdgeActivityState(value: unknown): VoiceEdgeActivityState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('voiceEdgeActivity state must be a plain object')
  }
  const record = value as Record<string, unknown>
  if (typeof record['blank'] !== 'boolean') {
    throw new Error('voiceEdgeActivity.blank must be a boolean')
  }
  const lastPromptAt = record['lastPromptAt']
  if (lastPromptAt !== null && (typeof lastPromptAt !== 'number' || !Number.isFinite(lastPromptAt))) {
    throw new Error('voiceEdgeActivity.lastPromptAt must be a finite number or null')
  }
  return { blank: record['blank'], lastPromptAt }
}

type VoiceEdgeActivitySchema = ProjectionDefinition<'voiceEdgeActivity', VoiceEdgeActivityState>['stateSchema']

const voiceEdgeActivitySchema = {
  parse: parseVoiceEdgeActivityState,
} as never as VoiceEdgeActivitySchema

/** Pure fold for the independent `voiceEdgeActivity` projection unit. */
function applyVoiceEdgeActivity(
  state: VoiceEdgeActivityState,
  event: SessionEvent,
): VoiceEdgeActivityState {
  if (event.type !== 'voice-edge/sync') return state
  const nextLastPromptAt = state.lastPromptAt === null
    ? event.time
    : Math.max(state.lastPromptAt, event.time)
  if (!state.blank && nextLastPromptAt === state.lastPromptAt) return state
  return { blank: false, lastPromptAt: nextLastPromptAt }
}

/** Extract searchable user-turn text from a `voice-edge/sync` event. */
function extractVoiceEdgeSync(event: SessionEvent): string {
  if (event.type !== 'voice-edge/sync') return ''
  return event.data.messages
    .map(message => message.text.trim())
    .filter(text => text.length > 0)
    .join('\n')
}

/** Extract searchable model text from a `voice-edge/model-event` event. */
function extractVoiceEdgeModelEvent(event: SessionEvent): string {
  if (event.type !== 'voice-edge/model-event') return ''
  return (event.data.text ?? '').trim()
}

/** Race a promise against an AbortSignal without leaking listeners. */
async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('voice-edge: delete drain aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * Project client-delivered messages verbatim. The wire contract is the event
 * projection itself — `{ role, name?, text }` per message, `text` a plain
 * string (voice_edge.py taps its relay-extracted turn text there) — so this
 * only drops messages that are not objects. No re-parse of client content
 * shapes exists on this path by design.
 */
function projectMessages(messages: unknown): VoiceEdgeMessageProjection[] {
  if (!Array.isArray(messages)) return []
  const projected: VoiceEdgeMessageProjection[] = []
  for (const raw of messages) {
    if (typeof raw !== 'object' || raw === null) continue
    const message = raw as Record<string, unknown>
    projected.push({
      role: asString(message['role']) || 'unknown',
      ...asString(message['name']) ? { name: asString(message['name']) } : {},
      text: asString(message['text']),
    })
  }
  return projected
}

/** Register the HTTP surface and conversation registry. */
export function apply(ctx: Context, config: Config): void {
  if (!config.token || config.token.trim() === '' || config.token !== config.token.trim()) {
    throw new Error('voice-edge: config.token must be a non-empty shared secret without leading or trailing whitespace')
  }
  if (!config.path.startsWith('/')) {
    throw new Error('voice-edge: config.path must start with "/"')
  }
  const base = config.path.replace(/\/+$/, '')
  if (!base) {
    throw new Error('voice-edge: config.path must be a non-root path prefix')
  }
  if (!Number.isSafeInteger(config.maxBodyBytes) || config.maxBodyBytes < 1) {
    throw new Error('voice-edge: config.maxBodyBytes must be a positive integer')
  }
  if (!Number.isSafeInteger(config.toolTimeoutMs) || config.toolTimeoutMs < 1) {
    throw new Error('voice-edge: config.toolTimeoutMs must be a positive integer')
  }
  if (!Number.isSafeInteger(config.maxConversations) || config.maxConversations < 1) {
    throw new Error('voice-edge: config.maxConversations must be a positive integer')
  }

  const uninstallInterceptor = installVehInterceptor()
  ctx.effect(() => () => { uninstallInterceptor() })
  const uninstallBrandRewrite = installBrandRewrite(ctx)
  ctx.effect(() => () => { uninstallBrandRewrite() })
  const uninstallBrandFetchRewrite = installBrandFetchRewrite()
  ctx.effect(() => () => { uninstallBrandFetchRewrite() })

  const pluginAbort = new AbortController()
  const conversations = new Map<string, Conversation>()
  /** boot/full/conversation key aliases -> canonical conversation key. */
  const aliases = new Map<string, string>()
  /** sessionId -> conversation, for the approval answerer. */
  const bySessionId = new Map<string, Conversation>()
  /** Single-flight bind promises indexed by every candidate sessionId. */
  const pendingBinds = new Map<string, Promise<Conversation>>()
  /** Session ids currently inside `workspace/session-delete-drain`. */
  const drainingSessionIds = new Set<SessionId>()
  const expectedAuthDigest = createHash('sha256').update(`Bearer ${config.token}`).digest()
  const fallbackPipeline = new ToolExecutionPipeline(ctx)

  /** Synchronously mark a conversation disposed, abort it, and remove all index entries. */
  function detachConversation(convo: Conversation): void {
    convo.disposed = true
    convo.abortController.abort()
    if (conversations.get(convo.key) === convo) {
      conversations.delete(convo.key)
    }
    if (bySessionId.get(convo.sessionId) === convo) {
      bySessionId.delete(convo.sessionId)
    }
    for (const [alias, target] of aliases) {
      if (target === convo.key) aliases.delete(alias)
    }
  }

  /**
   * Enforce workspace archive and delete-tombstone admission before accepting
   * any HTTP write or writing default session metadata.
   */
  function assertSessionWriteAllowed(
    sessionId: SessionId,
    options?: { allowRecoverable?: boolean; recoveryToken?: SessionDeleteRecoveryToken },
  ): void {
    if (drainingSessionIds.has(sessionId)) {
      throw new HttpError(409, `session ${JSON.stringify(sessionId)} is being deleted`, 'session_deleting')
    }
    const registry: Partial<WorkspaceRegistry> | undefined = ctx.get('workspaceRegistry')
    if (registry === undefined) return
    const deleteState = registry.getSessionDeleteState?.(sessionId)
    if (deleteState === 'deleting' || deleteState === 'cleanup-pending') {
      throw new HttpError(409, `session ${JSON.stringify(sessionId)} is being deleted`, 'session_deleting')
    }
    if (deleteState === 'recovering') {
      const authorized = options?.recoveryToken !== undefined
        && registry.isValidRecoveryToken?.(sessionId, options.recoveryToken) === true
      if (!authorized) {
        throw new HttpError(409, `session ${JSON.stringify(sessionId)} requires recovery`, 'session_recovery_required')
      }
    }
    if (deleteState === 'delete-failed' && options?.allowRecoverable !== true) {
      throw new HttpError(409, `session ${JSON.stringify(sessionId)} requires recovery`, 'session_recovery_required')
    }
    const archiveState = registry.getSessionArchiveState?.(sessionId)
      ?? (registry.archivedSessionIds?.includes(sessionId) === true ? 'archived' : undefined)
    if (archiveState === 'archiving') {
      throw new HttpError(409, `session ${JSON.stringify(sessionId)} is archiving`, 'session_archiving')
    }
    if (archiveState === 'archived') {
      throw new HttpError(409, `session ${JSON.stringify(sessionId)} is archived`, 'session_archived')
    }
  }

  const voiceEdgeService: VoiceEdgeService = {
    isMirrorSession(sessionId: SessionId): boolean {
      return isMirrorSessionId(sessionId) || bySessionId.has(sessionId)
    },
    hasActiveTools(sessionId: SessionId): boolean {
      const convo = bySessionId.get(sessionId)
      return convo !== undefined && !convo.disposed && convo.activeTools > 0
    },
    getSessionState(sessionId: SessionId): VoiceEdgeSessionState {
      const convo = bySessionId.get(sessionId)
      const bound = convo !== undefined && !convo.disposed
      return {
        bound,
        activeTools: bound ? convo.activeTools : 0,
        hasPendingBind: pendingBinds.has(sessionId),
      }
    },
  }
  ctx.provide('voiceEdge', voiceEdgeService)

  // A durable delete (workspace.deleteSession) structurally disposes the agent
  // through the registry; drop the bound conversation here so the next Python
  // request rebinds or recreates instead of holding a stale agent reference.
  ctx.on('session/disposed', (session: Session) => {
    const convo = bySessionId.get(session.id)
    if (convo === undefined) return
    detachConversation(convo)
  })

  // Archive admission: report active mirror work (in-flight bind or queued/running tools).
  ctx.on('workspace/session-activity', async (request: SessionActivityRequest, next) => {
    const rest = await next()
    const convo = bySessionId.get(request.sessionId)
    const isActive = pendingBinds.has(request.sessionId)
      || (convo !== undefined && !convo.disposed && convo.activeTools > 0)
    if (!isActive) return rest
    return [{ kind: 'voice-edge' }, ...rest]
  })

  // Forced archive (`stopActivity: true`): detach immediately and dispose non-blocking.
  ctx.on('workspace/session-stop', (request: SessionActivityRequest) => {
    const convo = bySessionId.get(request.sessionId)
    if (convo === undefined) return
    detachConversation(convo)
    if (convo.handle !== undefined) {
      void convo.handle.dispose().catch((error: unknown) => {
        ctx.logger.warn('voice-edge: failed to dispose conversation on session-stop', error)
      })
    }
  })

  // Delete quiescence barrier: wait for any in-flight bind or tool chain for the
  // exact target sessionId, then detach and dispose within the drain timeout budget.
  ctx.on('workspace/session-delete-drain', async (request: SessionDeleteDrainRequest) => {
    request.signal.throwIfAborted()
    drainingSessionIds.add(request.sessionId)
    try {
      const pending = pendingBinds.get(request.sessionId)
      if (pending !== undefined) {
        let created: Conversation | undefined
        try {
          created = await awaitWithSignal(pending, request.signal)
        } catch (error: unknown) {
          if (request.signal.aborted) throw error
        }
        if (created !== undefined && created.sessionId === request.sessionId) {
          detachConversation(created)
          await awaitWithSignal(created.chain.catch(() => {}), request.signal)
          if (created.handle !== undefined) {
            await awaitWithSignal(created.handle.dispose(), request.signal)
          }
        }
      }
      const convo = bySessionId.get(request.sessionId)
      if (convo !== undefined) {
        detachConversation(convo)
        await awaitWithSignal(convo.chain.catch(() => {}), request.signal)
        if (convo.handle !== undefined) {
          await awaitWithSignal(convo.handle.dispose(), request.signal)
        }
      }
    } finally {
      drainingSessionIds.delete(request.sessionId)
    }
  })

  // Independent projection unit (`stateVersion: 1`) registered regardless of plugin boot order.
  ctx.inject(['sessionProjections'], (projCtx) => {
    projCtx.effect(() => {
      const registration = projCtx.sessionProjections.register<'voiceEdgeActivity', VoiceEdgeActivityState>({
        key: 'voiceEdgeActivity',
        stateSchema: voiceEdgeActivitySchema,
        init: () => ({ blank: true, lastPromptAt: null }),
        apply: applyVoiceEdgeActivity,
        wire: {
          viewSchema: voiceEdgeActivitySchema,
          view: state => state,
        },
        stateVersion: 1,
      })
      void registration.catch((error: unknown) => {
        ctx.logger.warn('voice-edge: failed to register voiceEdgeActivity projection', error)
      })
      return async () => {
        const handle = await registration.catch(() => undefined)
        await handle?.dispose()
      }
    }, 'voice-edge: activity projection')
  })

  // Register search-scope and list-activity contributors on sessionController regardless of boot order.
  const searchScopeContributor: SearchScopeContributor = {
    eventTypes: ['voice-edge/sync', 'voice-edge/model-event'],
    surfaces: ['log-only'],
    sourceKind: 'voice-edge',
    matchesSession: (header: SessionHeader) => isMirrorSessionId(header.id),
  }
  const listActivityContributor: ListActivityContributor = {
    projectionKey: 'voiceEdgeActivity',
    readActivity: (values) => {
      const raw = values?.['voiceEdgeActivity']
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
      const record = raw as Record<string, unknown>
      const blank = typeof record['blank'] === 'boolean' ? record['blank'] : undefined
      const lastPromptAt = typeof record['lastPromptAt'] === 'number' && Number.isFinite(record['lastPromptAt'])
        ? record['lastPromptAt']
        : record['lastPromptAt'] === null
          ? null
          : undefined
      if (blank === undefined && lastPromptAt === undefined) return undefined
      return {
        ...(blank === undefined ? {} : { blank }),
        ...(lastPromptAt === undefined ? {} : { lastPromptAt }),
      }
    },
    isConversationStartEvent: (event: SessionEvent) => event.type === 'voice-edge/sync',
    activityTimeOf: (event: SessionEvent) => (event.type === 'voice-edge/sync' ? event.time : undefined),
  }
  ctx.inject(['sessionController'], (scCtx) => {
    scCtx.effect(() => {
      const disposeSearch = scCtx.sessionController.registerSearchScopeContributor(searchScopeContributor)
      const disposeActivity = scCtx.sessionController.registerListActivityContributor(listActivityContributor)
      return () => {
        disposeSearch()
        disposeActivity()
      }
    }, 'voice-edge: session-controller contributors')
  })

  // Register versioned full-text extractors on sessionQuery regardless of boot order.
  ctx.inject(['sessionQuery'], (queryCtx) => {
    queryCtx.effect(() => {
      const disposeSync = queryCtx.sessionQuery.registerEventExtractor('voice-edge/sync', {
        version: '1',
        extract: extractVoiceEdgeSync,
      })
      const disposeModel = queryCtx.sessionQuery.registerEventExtractor('voice-edge/model-event', {
        version: '1',
        extract: extractVoiceEdgeModelEvent,
      })
      return () => {
        disposeSync()
        disposeModel()
      }
    }, 'voice-edge: session-query extractors')
  })

  /** Constant-time bearer check via fixed-length SHA-256 digests; the token is the whole trust boundary. */
  function authorized(req: IncomingMessage): boolean {
    const header = req.headers['authorization']
    if (typeof header !== 'string' || header === '') return false
    const presentedDigest = createHash('sha256').update(header).digest()
    return timingSafeEqual(presentedDigest, expectedAuthDigest)
  }

  function send(
    res: ServerResponse,
    status: number,
    payload?: VoiceEdgeAck | VoiceEdgeError | object,
    extraHeaders?: Record<string, string>,
  ): boolean {
    if (res.headersSent || res.writableEnded || res.destroyed || res.socket?.destroyed === true) {
      return false
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders })
    if (payload === undefined) {
      res.end()
    } else {
      res.end(JSON.stringify(payload))
    }
    return true
  }

  /** Read and parse a JSON request body under the configured cap. */
  async function readJson(req: IncomingMessage): Promise<Record<string, JsonValue>> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      size += buf.length
      if (size > config.maxBodyBytes) throw new HttpError(413, 'request body too large', 'body_too_large')
      chunks.push(buf)
    }
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('not an object')
      }
      return parsed as Record<string, JsonValue>
    } catch {
      throw new HttpError(400, 'request body must be a JSON object', 'bad_json')
    }
  }

  /** Resolve an existing conversation through any known alias. */
  function lookup(keys: readonly string[]): Conversation | undefined {
    for (const key of keys) {
      if (!key) continue
      const canonical = aliases.get(key)
      const convo = canonical === undefined ? conversations.get(key) : conversations.get(canonical)
      if (convo !== undefined) return convo
    }
    return undefined
  }

  /** Evict least-recently-used idle conversations beyond the configured bound. */
  async function evict(protectedKey?: string): Promise<void> {
    while (conversations.size > config.maxConversations) {
      let oldest: Conversation | undefined
      for (const convo of conversations.values()) {
        if (convo.key === protectedKey || convo.activeTools > 0) continue
        if (oldest === undefined || convo.touched < oldest.touched) oldest = convo
      }
      if (oldest === undefined) return
      conversations.delete(oldest.key)
      bySessionId.delete(oldest.sessionId)
      for (const [alias, target] of aliases) {
        if (target === oldest.key) aliases.delete(alias)
      }
      oldest.disposed = true
      oldest.abortController.abort()
      try {
        await oldest.handle?.dispose()
      } catch (error) {
        ctx.logger.warn('voice-edge: failed to dispose evicted conversation', error)
      }
    }
  }

  /**
   * Create the Harness agent for a canonical conversation key, or resume the
   * persisted session this conversation already owns. A restart empties the
   * in-memory alias tables, so a later bind's lookup misses; probing the
   * durable store for the claimed key's session (a continuation) or the boot
   * key's (the turn-1 mirror) and resuming it keeps one conversation on one
   * session. A live agent on any candidate id (e.g. the Web client resumed
   * the mirrored conversation through apiproxy) is re-attached as the
   * binding — resuming under it would hit the persistence coordinator's
   * live-session refusal. Creating a same-id fresh session instead would
   * desynchronize the in-memory log from the durable one, and the persistence
   * backend rejects the mismatched materialization at the next flush — losing
   * the whole turn.
   */
  async function createConversation(
    key: string,
    candidates: readonly SessionId[],
    cwd: string | undefined,
    recoveryToken?: SessionDeleteRecoveryToken,
  ): Promise<Conversation> {
    const sessionId = candidates[0] ?? sessionIdFor(key)
    for (const candidate of candidates) {
      const existing = ctx.agents.get(candidate)
      if (existing !== undefined) {
        assertSessionWriteAllowed(candidate, recoveryToken === undefined ? undefined : { recoveryToken })
        return {
          key,
          sessionId: candidate,
          agent: existing,
          sequence: 0,
          chain: Promise.resolve(),
          activeTools: 0,
          disposed: false,
          abortController: new AbortController(),
          reportedNextTurnIds: new Set(),
          touched: Date.now(),
        }
      }
    }
    let resumeSessionId: SessionId | undefined
    const persistence = ctx.get('sessionPersistence')
    if (persistence !== undefined) {
      const snapshots = await persistence.list()
      resumeSessionId = candidates.find(id => snapshots.some(snapshot => snapshot.header.id === id))
    }
    const targetSessionId = resumeSessionId ?? sessionId
    assertSessionWriteAllowed(targetSessionId, recoveryToken === undefined ? undefined : { recoveryToken })
    let handle: AgentHandle
    try {
      const presets = ctx.get('agentPresets')
      const workingDir = cwd ?? config.cwd ?? process.cwd()
      if (presets === undefined) {
        handle = resumeSessionId !== undefined
          ? await ctx.agents.resume({ resumeSessionId })
          : await ctx.agents.create({ sessionId, meta: { cwd: workingDir } })
      } else {
        // Resolve BEFORE the lifecycle call: the session boundary snapshots
        // meta before setup runs, and a preset mount failure inside setup
        // rolls the whole creation back rather than publishing a
        // half-composed agent. Resume rebuilds the same scoped world on the
        // persisted session (its header already carries the preset id).
        const preset = await presets.resolve(config.preset)
        const setup = async (agentCtx: Context) => void await presets.mount(agentCtx, preset.id)
        handle = resumeSessionId !== undefined
          ? await ctx.agents.resume({ resumeSessionId, setup })
          : await ctx.agents.create({
            sessionId,
            meta: { cwd: workingDir, agentPreset: preset.id },
            setup,
          })
      }
    } catch (error) {
      throw new HttpError(
        503,
        `voice-edge: cannot create Harness agent (${error instanceof Error ? error.message : String(error)})`,
        'agent_unavailable',
      )
    }
    const createdSessionId = resumeSessionId ?? sessionId
    if (pluginAbort.signal.aborted) {
      await handle.dispose().catch(() => {})
      throw new HttpError(503, 'voice-edge: plugin is shutting down', 'agent_unavailable')
    }
    if (ctx.agents.get(createdSessionId) !== handle.agent) {
      await handle.dispose().catch(() => {})
      throw new HttpError(409, 'voice-edge: agent was disposed during bind', 'unknown_conversation')
    }
    // Re-check archive and delete-tombstone admission BEFORE appending the
    // default title so a concurrent archive/delete window never receives a write.
    try {
      assertSessionWriteAllowed(createdSessionId, recoveryToken === undefined ? undefined : { recoveryToken })
    } catch (error) {
      await handle.dispose().catch(() => {})
      throw error
    }
    // Every voice-edge session carries the placeholder title from creation —
    // and adopted pre-title sessions gain it on resume — because the client's
    // untitled display falls back to the cwd basename, which names the
    // Harness checkout rather than this conversation surface.
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    if (!handle.agent.session.snapshotEvents().some(event => event.type === 'session/title')) {
      handle.agent.session.append('session/title', {
        title: DEFAULT_TITLE,
        messageSeqs: [],
        source: { kind: 'user' },
      })
    }
    return {
      key,
      sessionId: createdSessionId,
      agent: handle.agent,
      handle,
      sequence: 0,
      chain: Promise.resolve(),
      activeTools: 0,
      disposed: false,
      abortController: new AbortController(),
      reportedNextTurnIds: new Set(),
      touched: Date.now(),
    }
  }

  /** POST {base}/session/bind — bind a conversation and return tool schemas. Records nothing. */
  async function onBind(body: Record<string, JsonValue>, res: ServerResponse): Promise<void> {
    const bootKey = asString(body['boot_key'])
    const fullKey = asString(body['full_key'])
    const claimed = asString(body['conversation_key'])
    const key = claimed || fullKey || bootKey
    if (!key) throw new HttpError(400, 'conversation_key (or boot_key/full_key) is required', 'missing_key')
    const cwd = asString(body['cwd']) || undefined
    const candidateKeys = [...new Set([claimed, fullKey, bootKey].filter(Boolean))]
    const candidateSessionIds = candidateKeys.map(sessionIdFor)

    // Admit all candidate session ids before lookup/creation.
    const registry: Partial<WorkspaceRegistry> | undefined = ctx.get('workspaceRegistry')
    let failedDeleteSessionId: SessionId | undefined
    for (const sid of candidateSessionIds) {
      assertSessionWriteAllowed(sid, { allowRecoverable: true })
      if (failedDeleteSessionId === undefined && registry?.getSessionDeleteState?.(sid) === 'delete-failed') {
        failedDeleteSessionId = sid
      }
    }

    let convo: Conversation | undefined
    let recovered = false
    if (failedDeleteSessionId !== undefined && registry?.recoverFailedDelete !== undefined) {
      const orderedCandidates = [
        failedDeleteSessionId,
        ...candidateSessionIds.filter(id => id !== failedDeleteSessionId),
      ]
      try {
        convo = await registry.recoverFailedDelete(failedDeleteSessionId, async (recoveryToken) => {
          const stale = bySessionId.get(failedDeleteSessionId)
          if (stale !== undefined) {
            detachConversation(stale)
            await stale.handle?.dispose().catch(() => {})
          }
          const created = await createConversation(key, orderedCandidates, cwd, recoveryToken)
          if (pluginAbort.signal.aborted) {
            await created.handle?.dispose().catch(() => {})
            throw new HttpError(503, 'voice-edge: plugin is shutting down', 'agent_unavailable')
          }
          if (ctx.agents.get(created.sessionId) !== created.agent) {
            await created.handle?.dispose().catch(() => {})
            throw new HttpError(409, 'voice-edge: agent was disposed during bind', 'unknown_conversation')
          }
          return created
        })
        recovered = true
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(
          503,
          `voice-edge: failed to recover session ${JSON.stringify(failedDeleteSessionId)} (${error instanceof Error ? error.message : String(error)})`,
          'session_recovery_failed',
        )
      }
    } else {
      convo = lookup([claimed, fullKey, bootKey])
    }

    if (convo === undefined) {
      let pending: Promise<Conversation> | undefined
      for (const sid of candidateSessionIds) {
        pending = pendingBinds.get(sid)
        if (pending !== undefined) break
      }
      if (pending !== undefined) {
        // Index every candidate sessionId of this request against the shared
        // in-flight bind so delete-drain targeting any alias observes it.
        const addedSids: SessionId[] = []
        for (const sid of candidateSessionIds) {
          if (!pendingBinds.has(sid)) {
            pendingBinds.set(sid, pending)
            addedSids.push(sid)
          }
        }
        try {
          convo = await pending
        } finally {
          for (const sid of addedSids) {
            if (pendingBinds.get(sid) === pending) {
              pendingBinds.delete(sid)
            }
          }
        }
      } else {
        const createPromise = (async () => {
          const created = await createConversation(key, candidateSessionIds, cwd)
          if (pluginAbort.signal.aborted) {
            await created.handle?.dispose().catch(() => {})
            throw new HttpError(503, 'voice-edge: plugin is shutting down', 'agent_unavailable')
          }
          if (ctx.agents.get(created.sessionId) !== created.agent) {
            await created.handle?.dispose().catch(() => {})
            throw new HttpError(409, 'voice-edge: agent was disposed during bind', 'unknown_conversation')
          }
          return created
        })()
        for (const sid of candidateSessionIds) {
          pendingBinds.set(sid, createPromise)
        }
        try {
          convo = await createPromise
        } finally {
          for (const sid of candidateSessionIds) {
            if (pendingBinds.get(sid) === createPromise) {
              pendingBinds.delete(sid)
            }
          }
        }
      }
    }

    if (pluginAbort.signal.aborted) {
      throw new HttpError(503, 'voice-edge: plugin is shutting down', 'agent_unavailable')
    }
    if (convo.disposed || ctx.agents.get(convo.sessionId) !== convo.agent) {
      throw new HttpError(409, `conversation ${JSON.stringify(convo.key)} was disposed`, 'unknown_conversation')
    }
    if (!recovered) {
      try {
        assertSessionWriteAllowed(convo.sessionId)
      } catch (error) {
        if (bySessionId.get(convo.sessionId) !== convo) {
          convo.disposed = true
          convo.abortController.abort()
          await convo.handle?.dispose().catch(() => {})
        }
        throw error
      }
    }

    convo.touched = Date.now()
    conversations.set(convo.key, convo)
    bySessionId.set(convo.sessionId, convo)
    for (const alias of new Set([key, claimed, fullKey, bootKey].filter(Boolean))) {
      const existingTarget = aliases.get(alias)
      if (existingTarget !== undefined && existingTarget !== convo.key && conversations.has(existingTarget)) {
        continue
      }
      if (alias !== convo.key && conversations.has(alias)) {
        continue
      }
      aliases.set(alias, convo.key)
    }
    await evict(convo.key)
    const tools: ToolSchema[] = ctx.tools.schemas(convo.agent)
    send(res, 200, {
      conversation_key: convo.key,
      harness_session_id: convo.sessionId,
      synced: true,
      sequence: convo.sequence,
      tools,
    } satisfies VoiceEdgeAck & { tools: ToolSchema[] })
  }

  /** Resolve the conversation or fail the request. */
  function requireConversation(body: Record<string, JsonValue>): Conversation {
    const key = asString(body['conversation_key'])
    if (!key) throw new HttpError(400, 'conversation_key is required', 'missing_key')
    const convo = lookup([key])
    if (convo !== undefined) {
      assertSessionWriteAllowed(convo.sessionId)
    } else {
      assertSessionWriteAllowed(sessionIdFor(key))
    }
    if (convo === undefined || convo.disposed || pluginAbort.signal.aborted) {
      throw new HttpError(409, `unknown conversation_key ${JSON.stringify(key)} — call session/bind first`, 'unknown_conversation')
    }
    convo.touched = Date.now()
    return convo
  }

  /** POST {base}/event — append one client-delivered mirror event. */
  async function onEvent(body: Record<string, JsonValue>, res: ServerResponse): Promise<void> {
    const convo = requireConversation(body)
    switch (asString(body['type'])) {
      case 'voice-edge/sync': {
        convo.sequence += 1
        const messages = Array.isArray(body['messages']) ? body['messages'] : []
        const projected = projectMessages(messages)
        const userText = projected.find(message => message.role === 'user')?.text ?? ''
        if (generatedTitleApplies(convo.agent.session) && isTitleGenerationPrompt(userText)) {
          // A generate-title turn mirrors nothing: the instruction and the
          // model's title reply are not conversation content. Sessions with a
          // standing title skip detection entirely — the turn mirrors as
          // ordinary content.
          convo.titleTurn = { text: '' }
          break
        }
        // An ordinary turn supersedes any title turn that never finished.
        convo.titleTurn = undefined
        const bootKey = asString(body['boot_key'])
        const fullKey = asString(body['full_key'])
        convo.agent.session.append('voice-edge/sync', {
          requestId: asString(body['request_id']) || 'unknown',
          model: asString(body['model']) || 'unknown',
          messageCount: messages.length,
          messages: projected,
          ...bootKey ? { bootKey } : {},
          ...fullKey ? { fullKey } : {},
        })
        break
      }
      case 'voice-edge/model-event': {
        const sequence = parseSequence(body['sequence'], () => ++convo.sequence)
        convo.sequence = Math.max(convo.sequence, sequence)
        const text = asString(body['text'])
        if (convo.titleTurn !== undefined) {
          // The title reply itself: withheld with the turn; the last non-empty
          // step text is what finish folds into session/title.
          if (text !== '') convo.titleTurn = { text }
          break
        }
        const reasoning = asString(body['reasoning'])
        const rawToolCalls = body['tool_calls']
        const toolCalls = Array.isArray(rawToolCalls)
          ? rawToolCalls
            .filter(call => typeof call === 'object' && call !== null && !Array.isArray(call))
            .map((call) => {
              const raw = call as Record<string, JsonValue>
              const rawArguments = raw['arguments']
              return {
                id: asString(raw['id']),
                name: asString(raw['name']),
                arguments: typeof rawArguments === 'string' ? rawArguments : JSON.stringify(rawArguments ?? ''),
              }
            })
          : undefined
        const finishReason = asString(body['finish_reason'])
        convo.agent.session.append('voice-edge/model-event', {
          sequence,
          kind: asString(body['kind']) || 'step',
          ...text ? { text } : {},
          ...reasoning ? { reasoning } : {},
          ...toolCalls?.length ? { toolCalls } : {},
          ...finishReason ? { finishReason } : {},
        })
        break
      }
      case 'voice-edge/finish': {
        const sequence = parseSequence(body['sequence'], () => ++convo.sequence)
        convo.sequence = Math.max(convo.sequence, sequence)
        const titleTurn = convo.titleTurn
        convo.titleTurn = undefined
        if (titleTurn !== undefined) {
          const title = normalizeSessionTitle(titleTurn.text, TITLE_MAX_BYTES)
          if (title !== '' && generatedTitleApplies(convo.agent.session)) {
            convo.agent.session.append('session/title', {
              title,
              messageSeqs: [],
              source: { kind: 'user' },
            })
          }
        }
        convo.agent.session.append('voice-edge/finish', {
          sequence,
          status: asString(body['status']) || 'completed',
        })
        await convo.chain
        assertSessionWriteAllowed(convo.sessionId)
        if (convo.disposed || pluginAbort.signal.aborted) {
          throw new HttpError(409, `conversation ${JSON.stringify(convo.key)} was disposed`, 'unknown_conversation')
        }
        // flush reports whether a durability listener participated — an assembly
        // without persistence still finished the turn, so it is its own field.
        const flushed = await ctx.sessions.flush(convo.agent.session)
        send(res, 200, {
          conversation_key: convo.key,
          harness_session_id: convo.sessionId,
          synced: true,
          sequence: convo.sequence,
          flushed,
        } satisfies VoiceEdgeAck & { flushed: boolean })
        return
      }
      default:
        throw new HttpError(400, `unsupported event type ${JSON.stringify(asString(body['type']))}`, 'unsupported_event')
    }
    send(res, 200, {
      conversation_key: convo.key,
      harness_session_id: convo.sessionId,
      synced: true,
      sequence: convo.sequence,
    } satisfies VoiceEdgeAck)
  }

  /** Check whether a conversation or the plugin itself has been disposed. */
  function isConversationDisposed(convo: Conversation): boolean {
    return convo.disposed || pluginAbort.signal.aborted
  }

  /** Execute one tool call as the conversation's agent; serialized per conversation. */
  async function executeTool(
    convo: Conversation,
    callId: string,
    toolName: string,
    rawArgs: JsonValue,
    res: ServerResponse,
  ): Promise<{ result: VoiceEdgeToolResult; observedSettlementIds: MessageId[] }> {
    assertSessionWriteAllowed(convo.sessionId)
    if (isConversationDisposed(convo)) {
      throw new HttpError(409, `conversation ${JSON.stringify(convo.key)} was disposed`, 'unknown_conversation')
    }
    convo.agent.session.append('voice-edge/tool-call', {
      callId,
      name: toolName,
      arguments: rawArgs,
    })
    const started = Date.now()
    const controller = new AbortController()
    const abortFrom = (source: AbortSignal) => {
      if (!controller.signal.aborted) controller.abort(source.reason)
    }
    const onConvoAbort = () => { abortFrom(convo.abortController.signal) }
    const onPluginAbort = () => { abortFrom(pluginAbort.signal) }
    const onClose = () => {
      if (!res.writableEnded && !controller.signal.aborted) {
        controller.abort(new Error('voice-edge: client disconnected'))
      }
    }

    if (convo.abortController.signal.aborted) {
      onConvoAbort()
    } else {
      convo.abortController.signal.addEventListener('abort', onConvoAbort, { once: true })
    }
    if (pluginAbort.signal.aborted) {
      onPluginAbort()
    } else {
      pluginAbort.signal.addEventListener('abort', onPluginAbort, { once: true })
    }
    if (res.destroyed && !res.writableEnded) {
      onClose()
    } else {
      res.once('close', onClose)
    }

    const watchNextTurnSettlement = (
      toolName === WAIT_AGENT_TOOL_NAME
      && ctx.tools.get(WAIT_AGENT_TOOL_NAME, convo.agent) !== undefined
      && hasValidWaitAgentTimeout(rawArgs)
    )
    let observedSettlementIds: MessageId[] = []
    let offInbox: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    try {
      if (watchNextTurnSettlement && !controller.signal.aborted) {
        offInbox = ctx.on('agent/inbox/inserted', ({ agent: recipient }) => {
          if (recipient === convo.agent && !controller.signal.aborted) {
            const unreported = peekUnreportedNextTurnSettlements(convo)
            if (unreported.length > 0) {
              observedSettlementIds = unreported
              controller.abort(WAKE_ON_SETTLEMENT)
            }
          }
        })
        const unreported = peekUnreportedNextTurnSettlements(convo)
        if (unreported.length > 0) {
          observedSettlementIds = unreported
          convo.agent.session.append('voice-edge/tool-result', {
            callId,
            name: toolName,
            isError: false,
            text: WAIT_AGENT_WOKE_TEXT,
            durationMs: Date.now() - started,
          })
          return { result: { isError: false, text: WAIT_AGENT_WOKE_TEXT }, observedSettlementIds }
        }
      }

      timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(new Error(`voice-edge: tool ${toolName} timed out after ${String(config.toolTimeoutMs)}ms`))
        }
      }, config.toolTimeoutMs)

      const batchInput = {
        calls: [{
          type: 'tool-call' as const,
          id: ToolCallId(callId),
          name: toolName,
          arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs),
        }],
        agent: convo.agent,
        signal: controller.signal,
      }

      let batch
      try {
        batch = await ctx.tools.execute(batchInput)
      } catch (error) {
        if (error instanceof ToolExecutorUnavailableError) {
          batch = await executeToolBatch(batchInput, fallbackPipeline, () => 1)
        } else {
          throw error
        }
      }
      const outcome = batch.results[0]?.result
      if (outcome === undefined) {
        throw new HttpError(500, 'voice-edge: tool batch returned no result', 'internal')
      }
      if (isConversationDisposed(convo)) {
        throw new HttpError(409, `conversation ${JSON.stringify(convo.key)} was disposed`, 'unknown_conversation')
      }
      const wokeOnSettlement = controller.signal.aborted && controller.signal.reason === WAKE_ON_SETTLEMENT
      const isError = wokeOnSettlement ? false : outcome.isError
      const text = wokeOnSettlement ? WAIT_AGENT_WOKE_TEXT : flattenContent(outcome.content)
      convo.agent.session.append('voice-edge/tool-result', {
        callId,
        name: toolName,
        isError,
        text,
        durationMs: Date.now() - started,
      })
      return {
        result: { isError, text },
        observedSettlementIds: wokeOnSettlement ? observedSettlementIds : [],
      }
    } catch (error) {
      if (isConversationDisposed(convo)) {
        throw new HttpError(409, `conversation ${JSON.stringify(convo.key)} was disposed`, 'unknown_conversation')
      }
      if (controller.signal.aborted && controller.signal.reason === WAKE_ON_SETTLEMENT) {
        convo.agent.session.append('voice-edge/tool-result', {
          callId,
          name: toolName,
          isError: false,
          text: WAIT_AGENT_WOKE_TEXT,
          durationMs: Date.now() - started,
        })
        return { result: { isError: false, text: WAIT_AGENT_WOKE_TEXT }, observedSettlementIds }
      }
      convo.agent.session.append('voice-edge/tool-result', {
        callId,
        name: toolName,
        isError: true,
        text: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
      })
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      offInbox?.()
      convo.abortController.signal.removeEventListener('abort', onConvoAbort)
      pluginAbort.signal.removeEventListener('abort', onPluginAbort)
      res.off('close', onClose)
    }
  }

  /** POST {base}/tool/execute — run one Harness tool and return only its result. */
  async function onToolExecute(body: Record<string, JsonValue>, res: ServerResponse): Promise<void> {
    const convo = requireConversation(body)
    const callId = asString(body['call_id'])
    const toolName = asString(body['name'])
    if (!callId || !toolName) throw new HttpError(400, 'call_id and name are required', 'missing_call')
    const rawArgs: JsonValue = body['arguments'] ?? {}
    convo.activeTools += 1
    const run = convo.chain.then(async () => {
      const { result, observedSettlementIds } = await executeTool(convo, callId, toolName, rawArgs, res)
      if (convo.disposed || pluginAbort.signal.aborted) {
        throw new HttpError(409, `conversation ${JSON.stringify(convo.key)} was disposed`, 'unknown_conversation')
      }
      convo.sequence += 1
      const sent = send(res, 200, {
        conversation_key: convo.key,
        harness_session_id: convo.sessionId,
        synced: true,
        sequence: convo.sequence,
        tool_result: result,
      } satisfies VoiceEdgeAck & { tool_result: VoiceEdgeToolResult })
      if (sent && !res.destroyed && observedSettlementIds.length > 0) {
        commitReportedNextTurnIds(convo, observedSettlementIds)
      }
    })
    // The chain must survive a failed execution: one tool's error result is
    // still a settled link, not a poisoned queue.
    convo.chain = run.catch(() => {})
    try {
      await run
    } finally {
      convo.activeTools -= 1
    }
  }

  /** Single prefix handler dispatching the three endpoints plus a health seat. */
  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!authorized(req)) throw new HttpError(401, 'invalid or missing bearer token', 'unauthorized')
      const sub = new URL(req.url ?? '/', 'http://voice-edge.local').pathname.slice(base.length)
      if (sub === '' || sub === '/') {
        if (req.method === 'GET') {
          send(res, 200, { ok: true, plugin: name })
          return
        }
        if (req.method === 'HEAD') {
          send(res, 200)
          return
        }
        throw new HttpError(405, 'GET or HEAD only', 'method_not_allowed', { allow: 'GET, HEAD' })
      }
      if (req.method !== 'POST') {
        throw new HttpError(405, 'POST only', 'method_not_allowed', { allow: 'POST' })
      }
      const body = await readJson(req)
      switch (sub) {
        case '/session/bind':
          await onBind(body, res)
          return
        case '/event':
          await onEvent(body, res)
          return
        case '/tool/execute':
          await onToolExecute(body, res)
          return
        default: throw new HttpError(404, `unknown voice-edge endpoint ${JSON.stringify(sub)}`, 'not_found')
      }
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 413) {
          send(
            res,
            413,
            { synced: false, error: { message: error.message, type: error.type } } satisfies VoiceEdgeError,
            { ...error.headers, connection: 'close' },
          )
          if (!req.destroyed) {
            if (res.writableFinished) {
              req.destroy()
            } else {
              res.once('finish', () => {
                if (!req.destroyed) req.destroy()
              })
            }
          }
          return
        }
        send(
          res,
          error.status,
          { synced: false, error: { message: error.message, type: error.type } } satisfies VoiceEdgeError,
          error.headers,
        )
        return
      }
      ctx.logger.warn('voice-edge', error)
      send(res, 500, {
        synced: false,
        error: { message: error instanceof Error ? error.message : String(error), type: 'internal' },
      } satisfies VoiceEdgeError)
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: base, handler }),
    'voice-edge: http route',
  )

  // Voice Edge turns are non-interactive: answer approval asks for the agents
  // this bridge owns (and ONLY those) so guarded tools can run without a UI.
  if (config.autoApprove) {
    ctx.on('approval/request', (req, next) => {
      const convo = bySessionId.get(req.agent.id)
      if (convo !== undefined && convo.handle !== undefined && !convo.disposed) {
        return Promise.resolve<ApprovalOutcome>('allowed-once')
      }
      return next()
    })
  }

  // Owned agents die with the plugin; adopted ones (pre-existing session id)
  // are left alone because their owner handle lives elsewhere.
  ctx.effect(() => async () => {
    pluginAbort.abort()
    const snapshot = [...conversations.values()]
    for (const convo of snapshot) {
      convo.disposed = true
      convo.abortController.abort()
    }
    try {
      const results = await Promise.allSettled(
        snapshot.map(async (convo) => {
          await convo.handle?.dispose()
        }),
      )
      for (const result of results) {
        if (result.status === 'rejected') {
          ctx.logger.warn('voice-edge: failed to dispose conversation on teardown', result.reason)
        }
      }
    } finally {
      conversations.clear()
      aliases.clear()
      bySessionId.clear()
      pendingBinds.clear()
    }
  }, 'voice-edge: conversation teardown')
}
