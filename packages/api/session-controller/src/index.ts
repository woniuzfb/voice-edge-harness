/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import { hostname } from 'node:os'
import { resolve } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { errorChain, ReasoningEffortId, type MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import { canOpenNativePath, nativeFileManager, nativeFileApplications, openNativeFileApplication, openNativeAssociatedPath, revealNativePath } from '@deepseek-ai/dsh-native-command'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { Remote, RemoteError, TypertRemoteService, principalOf, type TypertResourceResolveInput } from '@deepseek-ai/dsh-typert-protocol'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { SessionArchiveState, SessionDeleteState } from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import {
  ApiSessionAgentController,
  type ApiSessionAgentResult,
} from './agent.ts'
import { SessionCommandController, hasPromptContent } from './commands.ts'
import { SessionControlController } from './control.ts'
import { HistoryController, history, resolveHistoryRequest } from './history/controller.ts'
import { StateController } from './state/controller.ts'
import { WebController } from './web/controller.ts'
import { SessionFileReferences } from './file-references.ts'
import { ApiSessionList } from './list.ts'
import { buildModelCatalog, hasProviderApiKey } from './catalog.ts'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { SessionMediaReferences } from './media-references.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import type {
  ListActivityContributor,
  ModelCatalog,
  SearchScopeContributor,
  SessionWorkspacePathApplication,
  SessionAddress,
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionControlFrame,
  SessionCreateRequest,
  SessionCreateValue,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionForkRequest,
  SessionForkValue,
  SessionHistoryRecord,
  SessionListRequest,
  SessionListValue,
  SessionOpenWorkspacePathRequest,
  SessionOpenWorkspacePathValue,
  SessionEventsPage, SessionPageRequest, SessionEventFrame, SessionObserveEventRequest,
  SessionPreviewRequest,
  SessionPreviewValue,
  SessionProjectionFrame, SessionStateRequest, SessionState, SessionWaitRequest, SessionWaitValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSearchEventsRequest,
  SessionSearchEventsValue,
  SessionSearchMatchRange,
  SessionSearchRequest,
  SessionSearchValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionProjectionsRequest,
  SessionProjectionsValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
} from './types.ts'

export type * from './types.ts'
export { ApiSessionNotFound } from './agent.ts'
export { SessionFileReferences } from './file-references.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/**
 * Extract the Session resource from an ID or a history address.
 *
 * Registers as the `session` kind default, so it applies to every Remote method of
 * every namespace: a top-level `sessionId` parameter, otherwise the first object
 * parameter carrying `sessionId` or an `address`. A new request type whose first
 * object parameter has an unrelated `address` field would be read as an address.
 * @param input - validated wire arguments and their ordered parameter descriptions.
 * @returns the named Session identity, otherwise the first object's Session identity or history address.
 * @throws Error when the request object supplies both sessionId and address.
 */
function resolveSessionResource({ args, parameters }: TypertResourceResolveInput): SessionId | undefined {
  const sessionParameter = parameters.find(parameter => parameter.name === 'sessionId' || parameter.wire === 'sessionId')
  if (sessionParameter !== undefined) return args[sessionParameter.wire] as SessionId | undefined
  for (const parameter of parameters) {
    const value = args[parameter.wire]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const request = value as { readonly sessionId?: SessionId; readonly address?: SessionAddress }
    const address = request.address
    if (request.sessionId !== undefined && address !== undefined) {
      throw new Error('Session resource request must not contain both sessionId and address')
    }
    return request.sessionId ?? (address === undefined ? undefined
      : address.kind === 'session' ? address.sessionId : address.childSessionId)
  }
  return undefined
}

/** Session Controller deployment policy. */
export interface Config {
  /** Override platform desktop-opener detection. */
  readonly nativeOpen?: boolean
  /** Positive integral milliseconds of list work before yielding between complete rows. */
  readonly listWorkSliceMs?: number
}

/** Deployment policy after schema defaults have been applied. */
type ResolvedConfig = Config & { readonly listWorkSliceMs: number }

/** Host integrations replaceable by direct unit tests. */
export interface SessionControllerInternals {
  /** Native default-application handoff. */
  readonly openPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native file-association query. */
  readonly fileApplications?: typeof nativeFileApplications
  /** Explicit registered-application handoff. */
  readonly openFileApplication?: typeof openNativeFileApplication
  /** Native file-manager handoff. */
  readonly revealPath?: (path: string, signal: AbortSignal) => Promise<void>
  /** Native handoff availability probe. */
  readonly canOpenPath?: () => boolean
}

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'fs',
    'llm',
    'remoteAccess',
    'sessions',
    'sessionProjections',
    'sessionQuery',
    'typert',
    'typertGateway',
    'workspaceRegistry',
  ]

  static Config: z<Config, ResolvedConfig> = z.object({
    nativeOpen: z.boolean(),
    listWorkSliceMs: z.natural().min(1).default(16),
  })

  private historyController!: HistoryController
  private stateController!: StateController
  private webController!: WebController

  private agents!: ApiSessionAgentController
  private commands!: SessionCommandController
  private controlState!: SessionControlController
  private listState!: ApiSessionList
  private readonly openPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly fileApplications: typeof nativeFileApplications
  private readonly openFileApplication: typeof openNativeFileApplication
  private readonly revealPath: (path: string, signal: AbortSignal) => Promise<void>
  private readonly canOpenPath: () => boolean
  private readonly listWorkSliceMs: number
  private readonly promotions = new Set<Promise<void>>()

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - native-opener and list-scheduling deployment policy.
   * @param internals - host integrations replaceable by direct unit tests.
   */
  constructor(ctx: Context, config: Config, internals: SessionControllerInternals = {}) {
    super(ctx, 'sessionController', { namespace: 'session' })
    this.listWorkSliceMs = SessionController.Config(config).listWorkSliceMs
    this.listState = new ApiSessionList(ctx, this.listWorkSliceMs)
    this.fileApplications = internals.fileApplications ?? nativeFileApplications
    this.openFileApplication = internals.openFileApplication ?? openNativeFileApplication
    this.openPath = internals.openPath ?? openNativeAssociatedPath
    this.revealPath = internals.revealPath ?? revealNativePath
    this.canOpenPath = internals.canOpenPath
      ?? (() => config.nativeOpen ?? (internals.openPath !== undefined || canOpenNativePath()))
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.typert.resources.register('session', { resolve: resolveSessionResource })
    this.agents = new ApiSessionAgentController(ctx, this.listState)
    this.agents.initialize()
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd())
    ctx.effect(() => ctx.fileUploads.registerAgentResolver(async (sessionId) => {
      const result = await this.agents.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      return result.agent
    }), 'session-controller: file-upload Agent resolver')
    this.controlState = new SessionControlController(ctx)
    // Registered before history so reverse-order teardown closes every
    // follower before waiting for already-admitted promotions.
    ctx.effect(() => async () => {
      await Promise.allSettled([...this.promotions])
    }, 'session-controller.promotions')
    // Assistant-stream observation must be live before the list read yields: an Agent's
    // opening frame arriving during that await would otherwise have no listener.
    this.historyController = new HistoryController(ctx)
    this.stateController = new StateController(ctx, this.historyController)
    this.webController = new WebController(ctx, this.historyController, (observation) => { this.promote(observation) })
    await this.commands.initialize()
    ctx.fiber.assertActive()
    await this.listState.initialize()
    ctx.fiber.assertActive()
    ctx.plugin(SessionFileReferences)
    ctx.plugin(SessionMediaReferences)
    ctx.plugin(SessionSkillCatalog)
    // An archived Session, or a subagent descendant of one, runs no model step
    // until it is restored; what it still runs is stopped by the owners that
    // answer the Workspace registry's archive-admission events.
    ctx.plugin(ArchivedSessionGate)

    ctx.on('session/created', (session) => {
      if (ctx.sessions.isEphemeral(session.header)) return
      ctx.emit('api-session/added', this.listState.summaryFor(session))
    })
    ctx.on('session/disposed', (session) => {
      if (ctx.sessions.isEphemeral(session.header)) return
      ctx.emit('api-session/removed', session.id)
    })
    ctx.on('workspace/session-deleted', (sessionId) => {
      ctx.emit('api-session/removed', sessionId)
    })
    const publishAgentAvailability = ({ agent }: { agent: Agent }): undefined => {
      if (ctx.sessions.isEphemeral(agent.session.header)) return
      if (ctx.sessions.get(agent.id) === agent.session) {
        ctx.emit('api-session/added', this.listState.summaryFor(agent.session))
      }
    }
    ctx.on('agent/created', publishAgentAvailability)
    ctx.on('agent/disposed', publishAgentAvailability)
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status === 'running')
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
      if (ctx.sessions.isEphemeral(session.header)) return
      if (event.type === 'user/message' && event.data.source.kind === 'user') {
        ctx.emit('api-session/activity', session.id, event.time)
        return
      }
      const contributedTime = this.listState.activityTimeForEvent(event)
      if (contributedTime !== undefined) {
        ctx.emit('api-session/activity', session.id, contributedTime)
      }
    })
  }

  /**
   * Register a domain search-scope contributor for `session/search`, `session/searchEvents`,
   * and `session/preview`.
   * @param contributor - extra event types, surfaces, and open-string `sourceKind` classifier.
   * @returns idempotent disposer that unregisters the contributor.
   */
  registerSearchScopeContributor(contributor: SearchScopeContributor): () => void {
    return this.listState.registerSearchScopeContributor(contributor)
  }

  /**
   * Register a domain list-activity contributor for non-blank detection, recency merging,
   * and `api-session/activity` emission.
   * @param contributor - independent projection reader and event activity predicates.
   * @returns idempotent disposer that unregisters the contributor.
   */
  registerListActivityContributor(contributor: ListActivityContributor): () => void {
    return this.listState.registerListActivityContributor(contributor)
  }

  /**
   * Request background activation through the existing Session Agent controller.
   * Silently skips Sessions under a delete tombstone without triggering recovery.
   * @param observation - owned lease disposed by the background task; callers retain their own lease separately.
   */
  private promote(observation: SessionObservation): void {
    const sessionId = observation.header.id
    const registry: { getSessionDeleteState?: (id: SessionId) => string | undefined } | undefined =
      this.ctx.get('workspaceRegistry')
    const deleteState = registry?.getSessionDeleteState?.(sessionId)
    if (deleteState !== undefined) {
      observation[Symbol.dispose]()
      return
    }
    const task = (async () => {
      using ownedObservation = observation
      const result = await this.agents.resolveObservedAgent(ownedObservation)
      if ('error' in result) this.ctx.emit('api-session/error', sessionId, result.error.message)
    })().catch((error: unknown) => {
      this.ctx.logger.error(`session-controller: background activation for "${sessionId}" failed: ${errorChain(error)}`)
    })
    this.promotions.add(task)
    void task.finally(() => { this.promotions.delete(task) })
  }

  /**
   * Resolve or resume one ordinary Session for another Host API domain.
   * @param sessionId - Session identity whose Agent owns the operation.
   * @returns the live Agent or the stable Session-domain failure.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.agents.resolveAgent(sessionId)
  }

  /**
   * Read all visible Session rows without resuming an Agent.
   * @param _request - reserved empty list request.
   * @param signal - cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  @Remote('list')
  async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue> {
    const items = await this.listState.list(signal)
    return { items: items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })) }
  }

  /**
   * Search visible Session content without resuming an Agent. A non-owner
   * receives only the hits whose Session `allows()` admits; `hasMore`
   * describes the bounded result before that filtering.
   * @param request - search query, queryMode, scope, workspace, sourceKind, limit, and cursor.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  @Remote('search')
  async search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    const result = await this.listState.search(request, signal)
    return {
      ...result,
      items: result.items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })),
    }
  }

  /**
   * Search matching body events within one Session without activating an Agent.
   * @param request - target Session, query, optional queryMode, limit, and cursor.
   * @param signal - cancellation for event search reads.
   * @returns bounded matching event hits.
   */
  @Remote('searchEvents')
  searchEvents(request: SessionSearchEventsRequest, signal: AbortSignal): Promise<SessionSearchEventsValue> {
    return this.listState.searchEvents(request, signal)
  }

  /**
   * Read one read-only preview page of a Session aligned with native history pagination.
   * Enforces delete-tombstone checks, disables live fallback for archived Sessions, avoids
   * observation and cold-log cache mutation, and imposes no artificial byte or message limits.
   * @param request - target Session, native history page window, and optional highlight query.
   * @param signal - cancellation for persistence reads.
   * @returns standard `SessionEventsPage` plus read-only preview metadata.
   */
  @Remote('preview')
  async preview(request: SessionPreviewRequest, signal: AbortSignal): Promise<SessionPreviewValue> {
    signal.throwIfAborted()
    const workspaceRegistry: {
      getSessionDeleteState?: (id: SessionId) => SessionDeleteState | undefined
      getSessionArchiveState?: (id: SessionId) => SessionArchiveState | undefined
      archivedSessionIds: readonly SessionId[]
    } | undefined = this.ctx.get('workspaceRegistry')
    const deleteState = workspaceRegistry?.getSessionDeleteState?.(request.sessionId)
    if (deleteState !== undefined) {
      throw new RemoteError(
        'workspace/session-deleting',
        `session "${request.sessionId}" is currently under delete state "${deleteState}"`,
        { sessionId: request.sessionId, state: deleteState },
      )
    }
    const resolved = resolveHistoryRequest({
      address: { kind: 'session', sessionId: request.sessionId },
      ...(request.throughSeq === undefined ? {} : { throughSeq: request.throughSeq }),
      ...(request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq }),
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      ...(request.turnWindow === undefined ? {} : { turnWindow: request.turnWindow }),
    })
    const archiveState = workspaceRegistry?.getSessionArchiveState?.(request.sessionId)
    const isArchived = archiveState === 'archived'
      || (archiveState === undefined && (workspaceRegistry?.archivedSessionIds.includes(request.sessionId) ?? false))
    let observed: SessionObservation
    try {
      observed = await this.ctx.sessionQuery.observeSession(request.sessionId, {
        signal,
        projectionMode: 'none',
        memoize: false,
        allowLive: !isArchived,
      })
    } catch (error: unknown) {
      if (signal.aborted || (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED')) {
        throw new RemoteError('gateway/cancelled', 'session preview was aborted', {}, { cause: error })
      }
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
          sessionId: request.sessionId,
        }, { cause: error })
      }
      throw error
    }
    try {
      signal.throwIfAborted()
    } catch (error: unknown) {
      observed[Symbol.dispose]()
      throw new RemoteError('gateway/cancelled', 'session preview was aborted', {}, { cause: error })
    }
    using observation = observed
    if (!this.listState.isSearchVisible(observation.header)) {
      throw new RemoteError('session/not-found', `session "${request.sessionId}" not found`, {
        sessionId: request.sessionId,
      })
    }
    const page = history(observation, resolved)
    const sourceKind = this.listState.classifySourceKind(observation.header)
    const matchRanges = request.query === undefined
      ? undefined
      : computePreviewMatchRanges(page.records, request.query, this.listState.searchEventTypeSet())
    return {
      ...page,
      sessionId: request.sessionId,
      isArchived,
      sourceKind,
      ...(matchRanges === undefined ? {} : { matchRanges }),
    }
  }

  /**
   * Create one ordinary Session for a new conversation, reusing the named blank Session while it is reusable.
   * @param request - optional blank Session to reuse, location, and Agent preset.
   * @returns the created or reused Session identity and its preset when configured.
   */
  @Remote('create')
  create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return this.commands.create(request)
  }

  /**
   * Select one Session-local model after explicitly resuming the Session; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  @Remote('selectModel')
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.commands.selectModel(request)
  }

  /**
   * Select the first available account model after login when no provider API key is configured.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await buildModelCatalog(this.ctx)
    const model = catalog.groups.find(group => group.id === provider)?.models[0]
    if (model === undefined) throw new RemoteError('session/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * Describe every currently routable model for Host-generation selectors.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote('modelCatalog')
  modelCatalog(): Promise<ModelCatalog> {
    return buildModelCatalog(this.ctx)
  }

  /**
   * Report whether this deployment can hand a Session workspace path to a native desktop.
   * @returns true when the matching open operation is available.
   */
  @Remote
  canOpenWorkspacePath(): boolean {
    return this.canOpenPath()
  }

  /**
   * Describe the serving desktop for authenticated file-action routes.
   * @returns Host name, configured availability, and platform-specific file-manager behavior.
   */
  workspaceDesktop(): { name: string; available: boolean; fileManager: 'finder' | 'explorer' | 'directory' | null } {
    const fileManager = nativeFileManager()
    return { name: hostname(), available: fileManager !== null && this.canOpenPath(), fileManager }
  }

  /**
   * Verify one path through the composed filesystem and open it on the Host desktop.
   * @param request - path after best-effort Session workspace resolution.
   * @param signal - caller lifetime; abort terminates the native command.
   * @returns confirmation after the native opener accepts the path.
   * @throws RemoteError when the request is invalid, has no verified Host mapping, is cancelled, or the opener fails.
   */
  @Remote('openWorkspacePath')
  async openWorkspacePath(
    request: SessionOpenWorkspacePathRequest,
    signal: AbortSignal,
  ): Promise<SessionOpenWorkspacePathValue> {
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      if (request.action === 'reveal') await this.revealPath(path, signal)
      else if (request.application !== undefined) await this.openFileApplication(path, request.application, signal)
      else await this.openPath(path, signal)
      return { opened: true }
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'path open was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError(
        'gateway/internal',
        'path open failed',
        {},
        { cause: error },
      )
    }
  }

  /**
   * Query current file handlers on the serving desktop without activating an Agent.
   * @param request - file path in Host filesystem syntax.
   * @param signal - caller lifetime, propagated to filesystem and desktop queries.
   * @returns OS application names, icons, and default selection; empty when desktop opening is unavailable.
   * @throws RemoteError when the path is invalid, the query is cancelled, or native discovery fails.
   */
  @Remote('workspacePathApplications')
  async workspacePathApplications(
    request: { readonly path: string }, signal: AbortSignal,
  ): Promise<readonly SessionWorkspacePathApplication[]> {
    if (!this.canOpenPath()) return []
    try {
      const path = await this.verifyDesktopPath(request.path, signal)
      return await this.fileApplications(path, signal)
    } catch (error: unknown) {
      if (signal.aborted) throw new RemoteError('gateway/cancelled', 'application query was aborted', {})
      if (error instanceof RemoteError) throw error
      throw new RemoteError('gateway/internal', 'file application query failed', {}, { cause: error })
    }
  }

  private async verifyDesktopPath(path: string, signal: AbortSignal): Promise<string> {
    if (path.length === 0) throw new RemoteError('gateway/bad-request', 'A non-empty file path is required', {})
    signal.throwIfAborted()
    const hostPath = resolve(path)
    const { fs } = this.ctx
    const mapped = fs.processPathFromHostPath(hostPath)
    if (mapped === undefined || fs.processPath(await fs.resolve(mapped, { signal })) !== hostPath) {
      throw new RemoteError('gateway/bad-request', 'Path has no verified Host path', {})
    }
    signal.throwIfAborted()
    return hostPath
  }

  /**
   * Rename one Session after explicitly resuming it.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  @Remote('rename')
  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.commands.rename(request)
  }

  /**
   * Fork one cold-readable exact event prefix into a new Session. An omitted
   * boundary selects the latest completed-turn prefix; an open cut receives
   * synthetic fork closers.
   * @param request - source Session, optional exact inclusive event boundary, and migration preflight choice.
   * @returns the new Session identity.
   */
  @Remote('fork')
  async fork(request: SessionForkRequest): Promise<SessionForkValue> {
    if (request.allowMigration === false && this.ctx.sessions.get(request.sessionId) === undefined) {
      const stored = await this.ctx.get('sessionPersistence')?.stat(request.sessionId)
      if (stored?.formatStatus === 'migration-required' && this.ctx.sessions.get(request.sessionId) === undefined) {
        throw new RemoteError('session/migration-required', 'Open the source Session to complete migration before forking', {
          sessionId: request.sessionId,
        })
      }
    }
    return this.commands.fork(request)
  }

  /**
   * Admit one prompt after explicitly resuming its Session.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @param signal - caller cancellation before prompt admission begins.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  @Remote('prompt')
  async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    if (request.content.length > 0 && !hasPromptContent(request.content)) {
      throw new RemoteError('gateway/bad-request', 'prompt content must include non-whitespace text or an attachment', {})
    }
    const clientTimeZone = request.clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(request.clientTimeZone)
    if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
      throw new RemoteError(
        'session/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: request.clientTimeZone },
      )
    }
    // The caller is recorded only when it is not the owner, so owner messages keep their exact source.
    const principal = principalOf(this.ctx.invocation)
    const source: MessageSource = {
      kind: request.content.length === 0 ? 'retry' : 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
      ...(principal === undefined ? {} : { principal }),
    }
    return this.commands.prompt(request, source)
  }

  /**
   * Read one image from the attachment store after gateway authorization.
   * @param request - image reference and gateway permission scope; Session existence is not checked.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  @Remote('attachment')
  attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    return this.commands.attachment(request)
  }

  /**
   * Mutate one still-pending queue occurrence, resuming a cold Agent first.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  @Remote('updateQueue')
  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.commands.updateQueue(request)
  }

  /**
   * Cancel one active Agent turn without dropping its pending inbox.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  @Remote('cancel')
  cancel(request: SessionCancelRequest): SessionCancelValue {
    return this.commands.cancel(request)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @deprecated Use `events`; this entry point remains for existing Web callers.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor; an omitted `throughSeq` selects the observed log end.
   */
  @Remote('page')
  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.historyController.events(request, signal)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor.
   */
  @Remote
  events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.historyController.events(request, signal)
  }

  /**
   * Subscribe to Session events without reading a snapshot.
   * @param request - Session address.
   * @param signal - subscription cancellation.
   * @returns readiness and subsequent events, without a snapshot.
   */
  @Remote({ mode: 'stream' })
  observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    return this.historyController.observeEvent(request, signal)
  }

  /**
   * Subscribe to Session projection changes.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns readiness followed by one projection change frame per committed event.
   */
  @Remote({ mode: 'stream' })
  observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    return this.historyController.observeProjections(request, signal)
  }

  /**
   * Read passive Session state.
   * @param request - target Session.
   * @param signal - read cancellation.
   * @returns current passive state.
   */
  @Remote
  state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState> {
    return this.stateController.state(request, signal)
  }

  /**
   * Subscribe to complete Session state replacements.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns complete passive state replacements.
   */
  @Remote({ mode: 'stream' })
  observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState> {
    return this.stateController.observeState(request, signal)
  }

  /**
   * Wait for Session quiescence or pending input with bounded assistant output.
   * @param request - Session, wait bounds and output window.
   * @param signal - caller cancellation.
   * @returns stopping state and bounded assistant output.
   */
  @Remote
  wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue> {
    return this.stateController.wait(request, signal)
  }

  /**
   * Follow one Session log from its opening or resume cursor.
   * @param request - durable address and last committed sequence already held by the caller.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns a complete opening snapshot followed by gap-free durable event
   *   frames and optional cursorless assistant-stream frames.
   */
  @Remote({ mode: 'stream' })
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    return this.webController.follow(request, signal)
  }

  /**
   * Read exact projections, returning cached hints only when migration is required.
   * @param request - Session whose current values are required.
   * @param signal - cancellation for the Session read.
   * @returns a sequenced baseline, cached hints when migration is deferred, or null when absent.
   */
  @Remote('projections')
  projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    return this.historyController.projections(request, signal)
  }

  /**
   * Stream a complete live-control baseline followed by replacement frames.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one complete baseline followed by live replacement frames.
   */
  @Remote({ mode: 'stream' })
  async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    for await (const frame of this.controlState.control(signal)) {
      switch (frame.type) {
        case 'baseline': {
          const projections = Object.fromEntries(Object.entries(frame.value.projections)
            .filter(([sessionId]) => this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId as SessionId })))
          yield { type: 'baseline', value: { ...frame.value, projections } }
          break
        }
        case 'projection':
          if (this.ctx.remoteAccess.allows({ kind: 'session', id: frame.sessionId })) yield frame
          break
        /* v8 ignore next -- closed control-frame union. */
        default:
          assertNever(frame)
      }
    }
  }
}

export default SessionController

const PREVIEW_CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const PREVIEW_WORD_CHAR_RE = /[\p{L}\p{N}_]/u

interface PreviewQueryTerm {
  readonly kind: 'ascii' | 'cjk' | 'phrase'
  readonly text: string
}

function computePreviewMatchRanges(
  records: readonly SessionHistoryRecord[],
  query: string,
  searchableEventTypes: ReadonlySet<string>,
): Readonly<Record<number, readonly SessionSearchMatchRange[]>> | undefined {
  const terms = extractPreviewQueryTerms(query)
  if (terms.length === 0) return undefined

  const rangesBySeq: Record<number, readonly SessionSearchMatchRange[]> = {}
  let hasAny = false
  for (const record of records) {
    const text = extractPreviewRecordText(record, searchableEventTypes)
    if (text === undefined || text.length === 0) continue
    const ranges = findMatchRanges(text, terms)
    if (ranges.length > 0) {
      rangesBySeq[record.event.seq] = ranges
      hasAny = true
    }
  }
  return hasAny ? rangesBySeq : undefined
}

function extractPreviewQueryTerms(query: string): PreviewQueryTerm[] {
  const trimmed = query.trim()
  if (trimmed.length === 0) return []
  const segments = splitPreviewQuotedSegments(trimmed)
  const seen = new Set<string>()
  const terms: PreviewQueryTerm[] = []
  const addTerm = (kind: PreviewQueryTerm['kind'], raw: string): void => {
    const lower = raw.toLowerCase()
    const key = `${kind}:${lower}`
    if (lower.length > 0 && !seen.has(key)) {
      seen.add(key)
      terms.push({ kind, text: lower })
    }
  }
  for (const segment of segments) {
    if (segment.quoted) {
      addTerm('phrase', segment.text.trim().replace(/\s+/gu, ' '))
    } else {
      for (const run of splitPreviewScriptRuns(segment.text)) {
        addTerm(run.kind, run.text)
      }
    }
  }
  if (terms.length === 0) addTerm('phrase', trimmed)
  return terms
}

function splitPreviewQuotedSegments(rawQuery: string): Array<{ quoted: boolean; text: string }> {
  const segments: Array<{ quoted: boolean; text: string }> = []
  let i = 0
  while (i < rawQuery.length) {
    if (rawQuery[i] === '"') {
      const close = rawQuery.indexOf('"', i + 1)
      if (close === -1) {
        const rest = rawQuery.slice(i + 1)
        if (rest.trim().length > 0) segments.push({ quoted: false, text: rest })
        break
      }
      const inside = rawQuery.slice(i + 1, close)
      if (inside.trim().length > 0) segments.push({ quoted: true, text: inside })
      i = close + 1
    } else {
      const nextQuote = rawQuery.indexOf('"', i)
      const chunk = nextQuote === -1 ? rawQuery.slice(i) : rawQuery.slice(i, nextQuote)
      if (chunk.trim().length > 0) segments.push({ quoted: false, text: chunk })
      if (nextQuote === -1) break
      i = nextQuote
    }
  }
  return segments
}

function splitPreviewScriptRuns(text: string): Array<{ kind: 'ascii' | 'cjk'; text: string }> {
  const runs: Array<{ kind: 'ascii' | 'cjk'; text: string }> = []
  let currentKind: 'ascii' | 'cjk' | undefined
  let buffer = ''
  const flush = (): void => {
    if (currentKind !== undefined && buffer.length > 0) {
      runs.push({ kind: currentKind, text: buffer })
    }
    currentKind = undefined
    buffer = ''
  }
  for (const char of text) {
    if (PREVIEW_CJK_CHAR_RE.test(char)) {
      if (currentKind !== 'cjk') flush()
      currentKind = 'cjk'
      buffer += char
    } else if (PREVIEW_WORD_CHAR_RE.test(char)) {
      if (currentKind !== 'ascii') flush()
      currentKind = 'ascii'
      buffer += char
    } else {
      flush()
    }
  }
  flush()
  return runs
}

function previewCharBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined
  const code = text.charCodeAt(index - 1)
  return code >= 0xDC00 && code <= 0xDFFF && index >= 2
    ? text.slice(index - 2, index)
    : text.charAt(index - 1)
}

function previewCharAt(text: string, index: number): string | undefined {
  if (index >= text.length) return undefined
  const code = text.charCodeAt(index)
  return code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length
    ? text.slice(index, index + 2)
    : text.charAt(index)
}

function isPreviewWordStartBoundary(text: string, index: number): boolean {
  const prevChar = previewCharBefore(text, index)
  if (prevChar === undefined || PREVIEW_CJK_CHAR_RE.test(prevChar)) return true
  return !PREVIEW_WORD_CHAR_RE.test(prevChar)
}

function isPreviewWordEndBoundary(text: string, index: number): boolean {
  const nextChar = previewCharAt(text, index)
  if (nextChar === undefined || PREVIEW_CJK_CHAR_RE.test(nextChar)) return true
  return !PREVIEW_WORD_CHAR_RE.test(nextChar) && nextChar !== '-'
}

function isPreviewStandaloneAsciiBoundaryBefore(text: string, index: number): boolean {
  const prevChar = previewCharBefore(text, index)
  if (prevChar === undefined || PREVIEW_CJK_CHAR_RE.test(prevChar)) return true
  return !PREVIEW_WORD_CHAR_RE.test(prevChar) && prevChar !== '-'
}

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractContentBlocksText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.length > 0 ? content : undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (
      isJsonObject(block)
      && block.type === 'text'
      && typeof block.text === 'string'
      && block.text.length > 0
    ) {
      parts.push(block.text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function extractPreviewRecordText(
  record: SessionHistoryRecord,
  searchableEventTypes: ReadonlySet<string>,
): string | undefined {
  if (!searchableEventTypes.has(record.event.type)) return undefined
  const data = record.event.data
  if (typeof data === 'string') return data
  if (!isJsonObject(data)) return undefined
  if (record.event.type === 'user/message') {
    const source = data.source
    if (isJsonObject(source) && typeof source.kind === 'string' && source.kind !== 'user') {
      return undefined
    }
  }
  if (isJsonObject(data.message)) {
    const messageText = extractContentBlocksText(data.message.content)
    if (messageText !== undefined) return messageText
  }
  const contentText = extractContentBlocksText(data.content)
  if (contentText !== undefined) return contentText
  if (Array.isArray(data.messages)) {
    const parts: string[] = []
    for (const item of data.messages) {
      if (isJsonObject(item) && typeof item.text === 'string') {
        const trimmed = item.text.trim()
        if (trimmed.length > 0) parts.push(trimmed)
      }
    }
    return parts.length > 0 ? parts.join('\n') : undefined
  }
  if (typeof data.text === 'string') return data.text
  return undefined
}

function escapePreviewRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function findFullPhraseRanges(
  text: string,
  terms: readonly PreviewQueryTerm[],
): SessionSearchMatchRange[] {
  if (terms.length < 2 || terms.some(term => term.kind === 'phrase')) return []
  let patternText = ''
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]
    if (term === undefined) continue
    if (i > 0) {
      const prev = terms[i - 1]
      patternText += prev?.kind === term.kind ? '\\s+' : '\\s*'
    }
    patternText += escapePreviewRegex(term.text)
  }
  const firstAscii = terms[0]?.kind === 'ascii'
  const lastAscii = terms.at(-1)?.kind === 'ascii'
  const pattern = new RegExp(patternText, 'giu')
  const spans: SessionSearchMatchRange[] = []
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match[0].length === 0) break
    const start = match.index
    const end = start + match[0].length
    if (
      (firstAscii && !isPreviewWordStartBoundary(text, start))
      || (lastAscii && !isPreviewWordEndBoundary(text, end))
    ) {
      pattern.lastIndex = start + 1
      continue
    }
    spans.push({ start, end })
  }
  return spans
}

function findMatchRanges(text: string, terms: readonly PreviewQueryTerm[]): SessionSearchMatchRange[] {
  const fullPhraseRanges = findFullPhraseRanges(text, terms)
  if (fullPhraseRanges.length > 0) return fullPhraseRanges

  const lower = text.toLowerCase()
  const raw: SessionSearchMatchRange[] = []
  for (const term of terms) {
    const standaloneMatches: SessionSearchMatchRange[] = []
    const fallbackMatches: SessionSearchMatchRange[] = []
    if (/\s/u.test(term.text)) {
      const pattern = new RegExp(
        term.text.split(/\s+/u).map(escapePreviewRegex).join('\\s+'),
        'giu',
      )
      let match: RegExpExecArray | null
      while ((match = pattern.exec(text)) !== null) {
        if (match[0].length === 0) break
        fallbackMatches.push({ start: match.index, end: match.index + match[0].length })
      }
    } else {
      let from = 0
      while (from < lower.length) {
        const idx = lower.indexOf(term.text, from)
        if (idx === -1) break
        const end = idx + term.text.length
        if (term.kind === 'ascii') {
          if (!isPreviewWordStartBoundary(text, idx)) {
            from = idx + 1
            continue
          }
          if (isPreviewStandaloneAsciiBoundaryBefore(text, idx) && isPreviewWordEndBoundary(text, end)) {
            standaloneMatches.push({ start: idx, end })
          } else {
            fallbackMatches.push({ start: idx, end })
          }
        } else {
          fallbackMatches.push({ start: idx, end })
        }
        from = end
      }
    }
    const termMatches = standaloneMatches.length > 0 ? standaloneMatches : fallbackMatches
    if (termMatches.length === 0) return []
    raw.push(...termMatches)
  }
  if (raw.length <= 1) return raw
  raw.sort((a, b) => a.start - b.start || a.end - b.end)
  const [first, ...rest] = raw
  if (first === undefined) return []
  const merged: SessionSearchMatchRange[] = [first]
  for (const current of rest) {
    const prev = merged[merged.length - 1]
    if (prev !== undefined && current.start <= prev.end) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, current.end) }
    } else {
      merged.push(current)
    }
  }
  return merged
}
