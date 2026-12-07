/**
 * Workspace entity registry (`ctx.workspaceRegistry`): durable workspace records,
 * stable registry order, and header-validated session membership over the
 * domain data form.
 * @module @deepseek-ai/dsh-workspace
 */

import { randomUUID } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { DomainGlobal, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { WorkspaceEntity } from './entity.ts'
import type { WorkspaceEntityHost } from './entity.ts'

export { WorkspaceMoveInvalidError } from './entity.ts'
import { defaultWorkspaceTitle, fullyQualifiedWorkspacePath, realpathNormalize } from './paths.ts'
import { workspaceDomainSpec } from './spec.ts'
import type { WorkspaceDomainState, WorkspaceRecord } from './spec.ts'
import {
  classifyDeleteErrorCode,
  collectNewSubagentDescendants,
  collectSubagentPostOrder,
} from './delete-cascade.ts'
import type {
  DeleteSessionOptions,
  DeleteSessionResult,
  SessionActivity,
  SessionArchiveState,
  SessionDeleteDrainRequest,
  SessionDeleteRecoveryToken,
  SessionDeleteState,
  SessionPurgeDerivedRequest,
  Workspace,
  WorkspaceId as WorkspaceIdBrand,
} from './types.ts'

export type {
  DeleteSessionFailure,
  DeleteSessionOptions,
  DeleteSessionResult,
  SessionActivity,
  SessionActivityItem,
  SessionActivityKind,
  SessionActivityKindMap,
  SessionArchiveState,
  SessionDeleteDrainRequest,
  SessionDeleteRecoveryToken,
  SessionDeleteState,
  SessionPurgeDerivedRequest,
  Workspace,
} from './types.ts'
export { workspaceDomainState, workspaceRecord, workspaceDomainSpec } from './spec.ts'
export type { WorkspaceDomainState, WorkspaceRecord } from './spec.ts'
export { realpathNormalize } from './paths.ts'

/** Identifies one workspace record (see `src/types.ts` for the brand rationale). */
export type WorkspaceId = WorkspaceIdBrand

/**
 * Brand a string as a {@link WorkspaceId}.
 * @param id - Raw workspace id string.
 * @returns the same string, branded at compile time.
 */
export function WorkspaceId(id: string): WorkspaceId {
  return id as WorkspaceId
}

/**
 * An archiveSession or pinSession request named a session neither live nor in
 * session persistence — a definite miss only; storage faults propagate as
 * themselves.
 */
export class WorkspaceUnknownSessionError extends Error {
  /**
   * @param sessionId - The unknown session id.
   * @param verb - The registry operation that named the session.
   */
  constructor(readonly sessionId: SessionId, verb: 'archive' | 'pin') {
    super(`cannot ${verb} session '${sessionId}': live sessions and session persistence hold no such session`)
    this.name = 'WorkspaceUnknownSessionError'
  }
}

/**
 * An archiveSession request named a session that at least one
 * `workspace/session-activity` listener reported active. Nothing was written;
 * `activity` names what must stop before the session can be archived.
 */
export class WorkspaceActiveSessionError extends Error {
  /**
   * @param sessionId - The active session id.
   * @param activity - The reported activity, in listener order.
   */
  constructor(readonly sessionId: SessionId, readonly activity: readonly SessionActivity[]) {
    super(`cannot archive session '${sessionId}': the session is active (${activity.map(entry => entry.kind).join(', ')})`)
    this.name = 'WorkspaceActiveSessionError'
  }
}

/** A pinSession request named a session currently in the archive set; pinning and archival are mutually exclusive. */
export class WorkspaceArchivedSessionPinError extends Error {
  /**
   * @param sessionId - The archived session id.
   */
  constructor(readonly sessionId: SessionId) {
    super(`cannot pin session '${sessionId}': the session is archived`)
    this.name = 'WorkspaceArchivedSessionPinError'
  }
}

/** A deleteSession request named a session that is currently live. */
export class WorkspaceLiveSessionError extends Error {
  /**
   * @param sessionId - The live session id.
   */
  constructor(readonly sessionId: SessionId) {
    super(`cannot delete session '${sessionId}': it is live; dispose it first`)
    this.name = 'WorkspaceLiveSessionError'
  }
}

/** A registry operation named a session currently under a delete tombstone. */
export class WorkspaceSessionDeletingError extends Error {
  /**
   * @param sessionId - The tombstoned session id.
   * @param deleteState - The active delete tombstone state.
   */
  constructor(readonly sessionId: SessionId, readonly deleteState: SessionDeleteState) {
    super(`cannot access session '${sessionId}': session delete state is '${deleteState}'`)
    this.name = 'WorkspaceSessionDeletingError'
  }
}

/** A controlled recovery request targeted a session not eligible for recovery. */
export class WorkspaceSessionRecoveryError extends Error {
  /**
   * @param sessionId - The target session id.
   * @param reason - Why controlled recovery was refused.
   */
  constructor(readonly sessionId: SessionId, reason: string) {
    super(`cannot recover session '${sessionId}': ${reason}`)
    this.name = 'WorkspaceSessionRecoveryError'
  }
}

/** A workspace reorder named a source or anchor absent from the durable registry order. */
export class WorkspaceOrderInvalidError extends Error {
  /**
   * @param workspaceId - Missing source or anchor id.
   */
  constructor(readonly workspaceId: WorkspaceId) {
    super(`cannot reorder unknown workspace '${workspaceId}'`)
    this.name = 'WorkspaceOrderInvalidError'
  }
}


/** The session an archive request is about to write into the archive set. */
export interface SessionActivityRequest {
  readonly sessionId: SessionId
}

/** Caller choices for {@link WorkspaceRegistry.archiveSession}. */
export interface ArchiveSessionOptions {
  /**
   * Ask the composed providers to stop the session's running work instead of
   * refusing the archive because of it. The archive is written first, then
   * the stops are requested; running work is never awaited to settlement, and
   * a provider failure is logged without undoing the archive.
   */
  readonly stopActivity?: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    workspaceRegistry: WorkspaceRegistry
  }

  interface Events {
    /**
     * One session's durable log and every registry reference were deleted.
     * Fires after the durable deletion committed; listener failures are logged
     * and contained.
     * @param sessionId - the deleted session id.
     * @mode emit
     */
    'workspace/session-deleted'(sessionId: SessionId): void
    /**
     * Ask the composed providers what still runs for a session before it is
     * archived. A listener prepends its own {@link SessionActivity} entries to
     * the result of `next()`; the registry's innermost callback returns an
     * empty list, so a composition without providers archives freely. Any
     * non-empty result refuses the archive without a write.
     * @param request - the session about to be archived.
     * @param next - delegate to the remaining providers.
     * @mode waterfall
     */
    'workspace/session-activity'(
      request: SessionActivityRequest,
      next: () => Promise<readonly SessionActivity[]>,
    ): Promise<readonly SessionActivity[]>
    /**
     * Stop a session's running work because the caller archived it with
     * `stopActivity`; the archive set is durable when this dispatches. Each
     * provider stops its own families — cancelling a turn, its subagent
     * descendants, owned jobs, or active schedules — through the same cancel
     * paths the user's own stop actions use, so the session log ends every
     * open turn regularly and a later unarchive can continue the
     * conversation. Listeners issue their stop requests without waiting for
     * running work to settle; a listener may await its own durability
     * barrier. A rejection is logged by the registry and does not undo the
     * archive.
     * @param request - the session being archived.
     * @mode parallel
     */
    'workspace/session-stop'(request: SessionActivityRequest): Promise<void> | void
    /**
     * Admit optional follow-up work after durable archival and any stop requests.
     * Dispatched inside the registry's write queue: a listener registers its work
     * and returns, and runs the work and any unbounded I/O afterwards. Listener
     * failures are logged without undoing archival. Listeners own and drain their background work.
     * @param request - newly archived Session; repeated archive requests do not dispatch.
     * @mode parallel
     */
    'workspace/session-archived'(request: SessionActivityRequest): Promise<void> | void
    /**
     * Cancel or settle archive follow-up work before making a Session available again.
     * A rejection retains the archived state.
     * @param request - Session about to leave the archive set.
     * @mode parallel
     */
    'workspace/session-unarchiving'(request: SessionActivityRequest): Promise<void> | void
    /**
     * Awaitable teardown and quiescence barrier dispatched for a session about
     * to be durably deleted. Any listener rejection or timeout aborts deletion.
     * @param request - Session being drained and the drain timeout signal.
     * @mode parallel
     */
    'workspace/session-delete-drain'(request: SessionDeleteDrainRequest): Promise<void> | void
    /**
     * Purge derived caches and search indexes for a session before deleting its
     * durable source log. Any listener rejection aborts source deletion.
     * @param request - Session whose derived state must be purged.
     * @mode parallel
     */
    'workspace/session-purge-derived'(request: SessionPurgeDerivedRequest): Promise<void> | void
  }
}

interface BootstrapGroup {
  readonly path: string
  readonly headers: SessionHeader[]
  readonly newestAt: number
}

const sameIds = (left: readonly WorkspaceId[], right: readonly WorkspaceId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

const compareHeaders = (left: SessionHeader, right: SessionHeader): number =>
  right.createdAt - left.createdAt || String(left.id).localeCompare(String(right.id))

/**
 * Durable workspace registry. Startup waits for `sessionPersistence`, builds
 * one canonical-cwd header index, and completes the one-time history
 * bootstrap before the service becomes active. The persistence dependency is
 * mandatory so an unavailable peer can never be mistaken for an empty
 * history and commit the initialized marker.
 */
export class WorkspaceRegistry extends Service {
  static inject = ['storageDomain', 'sessionPersistence']

  private table?: KvTable<WorkspaceId, WorkspaceRecord>
  private global?: DomainGlobal<WorkspaceDomainState>
  private state?: WorkspaceDomainState
  private readonly entities = new Map<WorkspaceId, WorkspaceEntity>()
  private readonly headers = new Map<SessionId, SessionHeader>()
  private readonly sessionPaths = new Map<SessionId, string>()
  private readonly missingSessionPaths = new Set<SessionId>()
  private readonly invalidSessionPaths = new Map<SessionId, string>()
  private readonly deleteStates = new Map<SessionId, SessionDeleteState>()
  private readonly archivingSessions = new Set<SessionId>()
  private readonly activeRecoveryTokens = new Map<SessionId, SessionDeleteRecoveryToken>()
  private operationTail: Promise<void> = Promise.resolve()

  private readonly host: WorkspaceEntityHost = {
    table: () => this.requireTable(),
    candidateMatches: (id, path) => this.sessionPaths.get(id) === path || this.missingSessionPaths.has(id),
    readSessionHeader: id => this.readSessionHeader(id),
    rememberSessionPath: (id, path) => {
      this.sessionPaths.set(id, path)
      this.missingSessionPaths.delete(id)
      this.invalidSessionPaths.delete(id)
    },
  }

  constructor(ctx: Context) {
    super(ctx, 'workspaceRegistry')
  }

  /** Open the domain, finish bootstrap when required, and rebuild the ordered cache. */
  protected async [Service.init](): Promise<void> {
    const domain = await this.ctx.storageDomain.open(workspaceDomainSpec)
    this.ctx.effect(() => () => domain.close(), 'workspace.domainClose')
    this.table = domain.table('workspaces')
    this.global = domain.global
    this.state = domain.global.get()

    await this.recoverPendingMutation()
    await this.recoverPendingSessionDeletes()
    this.validateStoredState(this.requireState())
    if (!this.requireState().initialized) {
      const headers = await this.listStoredHeaders()
      await this.replaceHeaderIndex(headers)
      await this.bootstrap(headers)
    } else if (this.table.size > 0) {
      await this.replaceHeaderIndex(await this.listStoredHeaders())
    }

    await this.indexLiveSessions()
    this.validateStoredState(this.requireState())
    this.rebuildEntities()
    this.reportFilteredCandidates()
  }

  /**
   * Create or reuse a workspace for an existing directory. The fully qualified
   * path is canonicalized through `fs.realpath`; a relative, nonexistent, or
   * non-directory path rejects. Repeated calls for the same canonical path
   * return the existing entity without changing its title.
   * A newly created workspace is prepended to the durable registry order.
   * Different canonical paths may share a display title.
   * @param path - Existing directory to own, in a fully qualified path spelling.
   * @param title - Display title used only when a new record is created.
   * @returns the existing or newly durable workspace.
   */
  // TODO: `title` lost its last production caller when the gateway's
  // create-by-name branch was deleted
  // (.agents/notes/archived/simplification/2026-07-31-one-route-to-add-a-workspace.md);
  // drop the parameter with its @param clause and the `create(path, title?)`
  // lines in this package's README pair.
  async create(path: string, title?: string): Promise<Workspace> {
    const canonical = await realpathNormalize(path)
    if (!(await stat(canonical)).isDirectory()) {
      throw new Error(`cannot create a workspace at '${canonical}': path is not a directory`)
    }
    return await this.enqueueOperation(() => this.createCanonical(canonical, title))
  }

  /**
   * Initialize the default Workspace only while both the registry and Session
   * history are empty. Repeated requests reuse its durable identity; deleting
   * that registration permanently disables automatic creation.
   * @param resolveDirectory - resolve the absolute directory; called only for
   * eligible creation, inside the registry mutation queue. Missing directories
   * are created recursively before registration, and the initial title is the
   * requested directory's own final segment — not the canonical one, so a
   * symlink at that path does not retitle the Workspace after its target.
   * After resolution, caller cancellation does not roll back creation or registration.
   * @returns the initialized Workspace, or undefined when automatic creation is ineligible.
   */
  initializeDefault(resolveDirectory: () => Promise<string>): Promise<Workspace | undefined> {
    return this.enqueueOperation(async () => {
      const state = this.requireState()
      if (state.defaultWorkspaceId !== undefined) return this.entities.get(state.defaultWorkspaceId)
      const sessions = this.ctx.get('sessions')
      if (sessions === undefined) throw new Error('default Workspace initialization requires the Session store')
      if (state.workspaceIds.length > 0 || state.archivedSessionIds.length > 0
        || sessions.list().length > 0 || (await this.listStoredHeaders()).length > 0) return undefined

      const path = await resolveDirectory()
      if (!fullyQualifiedWorkspacePath(path)) throw new TypeError(`Workspace path is not fully qualified: '${path}'`)
      await mkdir(path, { recursive: true })
      const canonical = await realpathNormalize(path)
      // A Session can start outside the registry queue while directory preparation awaits I/O.
      if ((await this.listStoredHeaders()).length > 0 || sessions.list().length > 0) return undefined
      return this.createCanonical(canonical, defaultWorkspaceTitle(path), true)
    })
  }

  /**
   * Look up a workspace by id.
   * @param id - Workspace id.
   * @returns the workspace, or `undefined` when unknown.
   */
  get(id: WorkspaceId): Workspace | undefined {
    return this.entities.get(id)
  }

  /**
   * Synchronous workspace projection in durable registry order. Every
   * entity's `sessionIds` getter is already filtered by the startup/live
   * canonical-cwd header index; this method performs no persistence reads.
   * @returns a fresh ordered array of workspace entities.
   */
  list(): Workspace[] {
    return this.requireState().workspaceIds.map((id) => {
      const entity = this.entities.get(id)
      if (entity === undefined) {
        throw new Error(`workspace registry order references missing workspace '${id}'`)
      }
      return entity
    })
  }

  /**
   * Delete one workspace registration while retaining its directory and every
   * session log. The durable order is updated before the table deletion; a
   * failed table write restores the prior order and keeps the entity
   * published. Unknown ids are an idempotent no-op for domain callers.
   * @param id - Workspace registration to remove.
   * @returns `true` when a record was deleted, `false` when it was unknown.
   */
  delete(id: WorkspaceId): Promise<boolean> {
    return this.enqueueOperation(() => this.deleteKnown(id))
  }

  /**
   * Move one workspace within the durable display order, DOM-insertBefore-like.
   * With an anchor it lands before that workspace; without one it appends.
   * @param id - Workspace to move.
   * @param beforeId - Workspace anchor; omitted appends.
   * @returns the complete committed workspace order.
   */
  insertBefore(id: WorkspaceId, beforeId?: WorkspaceId): Promise<readonly WorkspaceId[]> {
    return this.enqueueOperation(async () => {
      const state = this.requireState()
      if (!state.workspaceIds.includes(id)) throw new WorkspaceOrderInvalidError(id)
      if (beforeId !== undefined && !state.workspaceIds.includes(beforeId)) {
        throw new WorkspaceOrderInvalidError(beforeId)
      }
      if (beforeId === id) return state.workspaceIds
      const without = state.workspaceIds.filter(workspaceId => workspaceId !== id)
      const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
      const workspaceIds = [...without.slice(0, at), id, ...without.slice(at)]
      if (sameIds(workspaceIds, state.workspaceIds)) return state.workspaceIds
      await this.setState({ ...state, workspaceIds })
      return workspaceIds
    })
  }

  /**
   * Read the current delete tombstone state for a session, or `undefined` when
   * no delete or recovery is active for it.
   * @param sessionId - The session to inspect.
   * @returns the active tombstone state, or `undefined`.
   */
  getSessionDeleteState(sessionId: SessionId): SessionDeleteState | undefined {
    return this.deleteStates.get(sessionId)
  }

  /**
   * Read the current transient (`'archiving'`) or committed (`'archived'`)
   * archive state for a session, or `undefined` when neither applies.
   * @param sessionId - The session to inspect.
   * @returns `'archiving'`, `'archived'`, or `undefined`.
   */
  getSessionArchiveState(sessionId: SessionId): SessionArchiveState | undefined {
    if (this.archivingSessions.has(sessionId)) return 'archiving'
    if (this.state?.archivedSessionIds.includes(sessionId)) return 'archived'
    return undefined
  }

  /**
   * Verify whether `token` is the active recovery authorization token minted by
   * an in-flight {@link recoverFailedDelete} call for `sessionId`.
   * @param sessionId - The session being recovered.
   * @param token - Candidate token supplied by a recovery consumer.
   * @returns `true` only while that exact token authorizes recovery for `sessionId`.
   */
  isValidRecoveryToken(sessionId: SessionId, token: unknown): boolean {
    return token !== undefined && this.activeRecoveryTokens.get(sessionId) === token
  }

  /**
   * Controlled serialized recovery for a session stuck in `'delete-failed'`.
   * Transitions the tombstone to `'recovering'`, mints a single-use recovery
   * token for `recoverFn`, and clears the tombstone atomically only after
   * `recoverFn` resolves. Refuses any session not in `'delete-failed'` or still
   * recorded in durable `pendingSessionDeletes`.
   * @param sessionId - The failed-delete session to recover.
   * @param recoverFn - Recovery workflow authorized by the minted token.
   * @returns the resolved value of `recoverFn`.
   */
  recoverFailedDelete<T>(
    sessionId: SessionId,
    recoverFn: (recoveryToken: SessionDeleteRecoveryToken) => Promise<T>,
  ): Promise<T> {
    return this.enqueueOperation(async () => {
      const current = this.deleteStates.get(sessionId)
      if (current !== 'delete-failed') {
        throw new WorkspaceSessionRecoveryError(
          sessionId,
          `expected delete state 'delete-failed', got '${current ?? 'none'}'`,
        )
      }
      if (this.requireState().pendingSessionDeletes.includes(sessionId)) {
        throw new WorkspaceSessionRecoveryError(
          sessionId,
          'durable pendingSessionDeletes still records this session',
        )
      }
      const token: SessionDeleteRecoveryToken = { sessionId }
      this.deleteStates.set(sessionId, 'recovering')
      this.activeRecoveryTokens.set(sessionId, token)
      try {
        const result = await recoverFn(token)
        this.deleteStates.delete(sessionId)
        return result
      } catch (error: unknown) {
        this.deleteStates.set(sessionId, 'delete-failed')
        throw error
      } finally {
        if (this.activeRecoveryTokens.get(sessionId) === token) {
          this.activeRecoveryTokens.delete(sessionId)
        }
      }
    })
  }

  /**
   * The registry-global archive set: sessions hidden from every grouping
   * surface. Archiving never touches workspace accounting — an archived
   * session keeps its `sessionIds` slot so unarchiving restores its position.
   * @returns the archived session ids in archive order.
   */
  get archivedSessionIds(): readonly SessionId[] {
    return this.requireState().archivedSessionIds
  }

  /**
   * Archive one session durably. The session must exist (live or in session
   * persistence) and must not be under a delete tombstone; its workspace
   * accounting — or lack of one — is irrelevant.
   * Without `stopActivity` the session must also be inactive: the
   * `workspace/session-activity` waterfall is asked once while the session is
   * marked `'archiving'`, and any reported activity rejects with
   * {@link WorkspaceActiveSessionError} before anything is written. With
   * `stopActivity` the archive is written without an activity check, and the
   * `workspace/session-stop` providers are then asked to stop the session's
   * work. Archiving drops the session's pin in the same durable write.
   * An already archived id resolves without writing, asking, or stopping.
   * @param sessionId - The session to archive.
   * @param options - Whether running work is stopped instead of refusing.
   * @returns resolution after durability, any stop requests, and follow-up admission.
   */
  archiveSession(sessionId: SessionId, options: ArchiveSessionOptions = {}): Promise<void> {
    return this.enqueueOperation(async () => {
      const deleteState = this.deleteStates.get(sessionId)
      if (deleteState !== undefined) {
        throw new WorkspaceSessionDeletingError(sessionId, deleteState)
      }
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with another archive.
      if (this.requireState().archivedSessionIds.includes(sessionId)) return
      if (!(await this.sessionKnown(sessionId))) {
        throw new WorkspaceUnknownSessionError(sessionId, 'archive')
      }
      this.archivingSessions.add(sessionId)
      try {
        if (options.stopActivity !== true) {
          const activity = await this.ctx.waterfall(
            'workspace/session-activity', { sessionId }, () => Promise.resolve([]),
          )
          if (activity.length > 0) throw new WorkspaceActiveSessionError(sessionId, activity)
        }
        const state = this.requireState()
        await this.setState({
          ...state,
          archivedSessionIds: [...state.archivedSessionIds, sessionId],
          pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
        })
        if (options.stopActivity === true) await this.stopSessionActivity(sessionId)
        try {
          await this.ctx.parallel('workspace/session-archived', { sessionId })
        } catch (error) {
          this.ctx.logger.warn('Session archived, but archive follow-up admission failed: %s', error)
        }
      } finally {
        this.archivingSessions.delete(sessionId)
      }
    })
  }

  /**
   * Unarchive one session durably by dropping it from the registry-global
   * archive set; the accounting slot was never touched, so the session
   * returns to its recorded position. Unarchiving runs no session-existence
   * check because removing an id cannot introduce an unknown one, so an
   * entry whose session is gone still resolves. An id that is not archived
   * resolves without writing. Refuses sessions under a delete tombstone.
   * @param sessionId - The session to unarchive.
   * @returns resolution after durability.
   */
  unarchiveSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      const deleteState = this.deleteStates.get(sessionId)
      if (deleteState !== undefined) {
        throw new WorkspaceSessionDeletingError(sessionId, deleteState)
      }
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with a concurrent archive.
      const state = this.requireState()
      if (!state.archivedSessionIds.includes(sessionId)) return
      await this.ctx.parallel('workspace/session-unarchiving', { sessionId })
      await this.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter(id => id !== sessionId),
      })
    })
  }

  /**
   * The registry-global pin set: sessions surfaced ahead of every unpinned
   * session on grouping surfaces. Pinning never touches workspace accounting.
   * @returns Session ids in pin order (most recently pinned first).
   */
  get pinnedSessionIds(): readonly SessionId[] {
    return this.requireState().pinnedSessionIds
  }

  /**
   * Pin one session durably, prepending it to the registry-global pin set.
   * The session must exist (live or in session persistence) and must not be
   * archived, archiving, or under a delete tombstone. An already pinned id
   * resolves without writing or reordering.
   * @param sessionId - The session to pin.
   * @returns resolution after durability.
   */
  pinSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      const deleteState = this.deleteStates.get(sessionId)
      if (deleteState !== undefined) {
        throw new WorkspaceSessionDeletingError(sessionId, deleteState)
      }
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with another pin or archive.
      if (this.requireState().pinnedSessionIds.includes(sessionId)) return
      if (this.archivingSessions.has(sessionId) || this.requireState().archivedSessionIds.includes(sessionId)) {
        throw new WorkspaceArchivedSessionPinError(sessionId)
      }
      if (!(await this.sessionKnown(sessionId))) {
        throw new WorkspaceUnknownSessionError(sessionId, 'pin')
      }
      const state = this.requireState()
      await this.setState({
        ...state,
        pinnedSessionIds: [sessionId, ...state.pinnedSessionIds],
      })
    })
  }

  /**
   * Unpin one session durably by dropping it from the registry-global pin
   * set. Unpinning runs no session-existence check because removing an id
   * cannot introduce an unknown one, so an entry whose session is gone still
   * resolves. An id that is not pinned resolves without writing.
   * @param sessionId - The session to unpin.
   * @returns resolution after durability.
   */
  unpinSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with a concurrent pin.
      const state = this.requireState()
      if (!state.pinnedSessionIds.includes(sessionId)) return
      await this.setState({
        ...state,
        pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
      })
    })
  }

  /**
   * Delete one session and any `origin === 'subagent'` descendant tree in
   * post-order (leaf-to-root), enforcing commit-boundary tombstones,
   * zero-side-effect pre-checks before the first drain, and durable
   * `pendingSessionDeletes` fail-closed recovery. Ordinary user forks
   * (`origin !== 'subagent'`) are never cascaded.
   * @param sessionId - The root session to delete.
   * @param options - Optional agent disposal callbacks and drain timeout/signal.
   * @returns structured deletion outcome.
   */
  deleteSession(sessionId: SessionId, options: DeleteSessionOptions = {}): Promise<DeleteSessionResult> {
    return this.enqueueOperation(async () => {
      const existingState = this.deleteStates.get(sessionId)
      if (existingState === 'cleanup-pending') {
        await this.retryCleanupForSession(sessionId)
        return { deleted: true, deletedIds: [sessionId] }
      }
      if (existingState === 'deleting' || existingState === 'recovering') {
        throw new WorkspaceSessionDeletingError(sessionId, existingState)
      }

      // Step 1: Collect currently known `origin === 'subagent'` descendants and set 'deleting' tombstones.
      const initialHeaders = await this.collectAllHeaders()
      let postOrder = collectSubagentPostOrder(sessionId, initialHeaders)
      const previousStates = new Map<SessionId, SessionDeleteState | undefined>()
      for (const id of postOrder) {
        const state = this.deleteStates.get(id)
        if (state === 'deleting' || state === 'recovering') {
          for (const [rollbackId, prev] of previousStates) {
            if (prev === undefined) this.deleteStates.delete(rollbackId)
            else this.deleteStates.set(rollbackId, prev)
          }
          throw new WorkspaceSessionDeletingError(id, state)
        }
        previousStates.set(id, state)
        if (state !== 'cleanup-pending') {
          this.deleteStates.set(id, 'deleting')
        }
      }

      // Step 2: Zero-side-effect pre-check BEFORE first workspace/session-delete-drain.
      // Only failures in this phase may roll tombstones back to their prior state.
      for (const id of postOrder) {
        if (this.deleteStates.get(id) === 'cleanup-pending') continue
        const isLiveSession = this.ctx.get('sessions')?.get(id) !== undefined
        const hasLiveAgent = options.hasLiveAgent?.(id) === true
        if ((isLiveSession || hasLiveAgent) && options.disposeAgent === undefined) {
          for (const [rollbackId, prev] of previousStates) {
            if (prev === undefined) this.deleteStates.delete(rollbackId)
            else this.deleteStates.set(rollbackId, prev)
          }
          throw new WorkspaceLiveSessionError(id)
        }
      }

      // Step 3: Cross the irreversible stop boundary with the first workspace/session-delete-drain.
      const timeoutMs = options.drainTimeoutMs ?? 10_000
      const drainSignal = options.signal !== undefined
        ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs)

      const markRemainingFailed = (remaining: readonly SessionId[], failedId?: SessionId): void => {
        for (const id of remaining) {
          if (id === failedId) continue
          if (this.deleteStates.get(id) === 'deleting') {
            this.deleteStates.set(id, 'delete-failed')
          }
        }
      }

      const deletedIds: SessionId[] = []
      const failOutcome = (failedId: SessionId, error: unknown, remaining: readonly SessionId[]): DeleteSessionResult => {
        markRemainingFailed(remaining, failedId)
        if (this.deleteStates.get(failedId) === 'deleting') {
          this.deleteStates.set(failedId, 'delete-failed')
        }
        if (postOrder.length === 1 && deletedIds.length === 0) {
          throw error
        }
        return {
          deleted: false,
          deletedIds,
          partial: true,
          failed: {
            sessionId: failedId,
            code: classifyDeleteErrorCode(error),
            message: error instanceof Error ? error.message : String(error),
          },
          remainingIds: remaining,
        }
      }

      try {
        await this.ctx.parallel('workspace/session-delete-drain', { sessionId, signal: drainSignal })
      } catch (error: unknown) {
        return failOutcome(sessionId, error, postOrder)
      }

      // Re-collect any subagent descendants that materialized while draining.
      let postDrainHeaders: SessionHeader[]
      try {
        postDrainHeaders = await this.collectAllHeaders()
      } catch (error: unknown) {
        return failOutcome(sessionId, error, postOrder)
      }
      const mergedById = new Map<SessionId, SessionHeader>()
      for (const header of initialHeaders) mergedById.set(header.id, header)
      for (const header of postDrainHeaders) mergedById.set(header.id, header)
      const mergedHeaders = [...mergedById.values()]
      const knownSet = new Set<SessionId>(postOrder)
      const newlyMaterialized = collectNewSubagentDescendants(postOrder, mergedHeaders, knownSet)
      if (newlyMaterialized.length > 0) {
        for (const id of newlyMaterialized) {
          if (this.deleteStates.get(id) !== 'cleanup-pending') {
            this.deleteStates.set(id, 'deleting')
          }
        }
        const recomputed = collectSubagentPostOrder(sessionId, mergedHeaders)
        const recomputedSet = new Set<SessionId>(recomputed)
        const missingPrior = postOrder.filter(id => id !== sessionId && !recomputedSet.has(id))
        postOrder = missingPrior.length === 0
          ? recomputed
          : [...missingPrior, ...recomputed]
      }

      // Step 4: Post-order (leaf-to-root) deletion of descendants first.
      const descendants = postOrder.slice(0, -1)
      for (let i = 0; i < descendants.length; i += 1) {
        const id = descendants[i] as SessionId
        try {
          await this.deleteSingleNode(id, false, options, drainSignal)
          deletedIds.push(id)
        } catch (error: unknown) {
          const remaining = [...descendants.slice(i), sessionId]
          return failOutcome(id, error, remaining)
        }
      }

      // Step 5: One final cold discovery verification scan before deleting rootId.
      let finalHeaders: SessionHeader[]
      try {
        finalHeaders = await this.collectAllHeaders()
      } catch (error: unknown) {
        return failOutcome(sessionId, error, [sessionId])
      }
      const deletedOrRoot = new Set<SessionId>([...deletedIds, sessionId])
      const lateDescendants = collectNewSubagentDescendants([sessionId, ...deletedIds], finalHeaders, deletedOrRoot)
      if (lateDescendants.length > 0) {
        const liveSessions = this.ctx.get('sessions')
        const unexpectedLive = lateDescendants.find(id => liveSessions?.get(id) !== undefined)
        if (unexpectedLive !== undefined) {
          const error = new WorkspaceLiveSessionError(unexpectedLive)
          return failOutcome(sessionId, error, [sessionId])
        }
        for (const id of lateDescendants) {
          if (this.deleteStates.get(id) !== 'cleanup-pending') {
            this.deleteStates.set(id, 'deleting')
          }
        }
        postOrder = [...postOrder.slice(0, -1), ...lateDescendants, sessionId]
        for (let i = 0; i < lateDescendants.length; i += 1) {
          const id = lateDescendants[i] as SessionId
          try {
            await this.deleteSingleNode(id, false, options, drainSignal)
            deletedIds.push(id)
          } catch (error: unknown) {
            const remaining = [...lateDescendants.slice(i), sessionId]
            return failOutcome(id, error, remaining)
          }
        }
      }

      // Finally delete rootId itself.
      try {
        await this.deleteSingleNode(sessionId, true, options, drainSignal)
        deletedIds.push(sessionId)
      } catch (error: unknown) {
        return failOutcome(sessionId, error, [sessionId])
      }

      return { deleted: true, deletedIds }
    }, sessionId)
  }

  /** Delete one node inside the irreversible stop boundary. */
  private async deleteSingleNode(
    id: SessionId,
    isRoot: boolean,
    options: DeleteSessionOptions,
    drainSignal: AbortSignal,
  ): Promise<void> {
    if (this.deleteStates.get(id) === 'cleanup-pending') {
      await this.retryCleanupForSession(id)
      return
    }
    if (!isRoot) {
      await this.ctx.parallel('workspace/session-delete-drain', { sessionId: id, signal: drainSignal })
    }
    if (options.disposeAgent !== undefined) {
      const shouldDispose = options.hasLiveAgent !== undefined
        ? options.hasLiveAgent(id)
        : this.ctx.get('sessions')?.get(id) !== undefined
      if (shouldDispose) {
        const disposed = await options.disposeAgent(id)
        if (!disposed) {
          this.deleteStates.set(id, 'delete-failed')
          throw new WorkspaceLiveSessionError(id)
        }
      }
    }
    if (this.ctx.get('sessions')?.get(id) !== undefined) {
      this.deleteStates.set(id, 'delete-failed')
      throw new WorkspaceLiveSessionError(id)
    }

    await this.ctx.parallel('workspace/session-purge-derived', { sessionId: id })

    const beforeSnapshot = await this.ctx.sessionPersistence.stat(id)
    if (beforeSnapshot !== undefined) {
      const state = this.requireState()
      if (!state.pendingSessionDeletes.includes(id)) {
        await this.setState({
          ...state,
          pendingSessionDeletes: [...state.pendingSessionDeletes, id],
        })
      }
      try {
        await this.ctx.sessionPersistence.delete?.(id)
      } catch (deleteError: unknown) {
        let intact = false
        try {
          const afterSnapshot = await this.ctx.sessionPersistence.stat(id)
          intact = afterSnapshot !== undefined
            && afterSnapshot.location?.path === beforeSnapshot.location?.path
            && afterSnapshot.revision === beforeSnapshot.revision
        } catch {
          intact = false
        }
        if (intact) {
          try {
            const current = this.requireState()
            if (current.pendingSessionDeletes.includes(id)) {
              await this.setState({
                ...current,
                pendingSessionDeletes: current.pendingSessionDeletes.filter(entry => entry !== id),
              })
            }
            this.deleteStates.set(id, 'delete-failed')
          } catch {
            // Double fail-closed: pendingSessionDeletes could not be retracted.
            this.clearSessionIndex(id)
            this.deleteStates.set(id, 'cleanup-pending')
          }
        } else {
          // Double fail-closed: disk state missing, drifted, or unverifiable.
          this.clearSessionIndex(id)
          this.deleteStates.set(id, 'cleanup-pending')
        }
        throw deleteError
      }
    }

    // Post-Commit boundary: clear in-memory indexes immediately, then persist registry cleanup.
    this.clearSessionIndex(id)
    try {
      for (const entity of this.entities.values()) {
        await entity.detachSession(id)
      }
      const state = this.requireState()
      const needsArchivedFilter = state.archivedSessionIds.includes(id)
      const needsPinnedFilter = state.pinnedSessionIds.includes(id)
      const needsPendingFilter = state.pendingSessionDeletes.includes(id)
      if (needsArchivedFilter || needsPinnedFilter || needsPendingFilter) {
        await this.setState({
          ...state,
          pinnedSessionIds: needsPinnedFilter
            ? state.pinnedSessionIds.filter(entry => entry !== id)
            : state.pinnedSessionIds,
          archivedSessionIds: needsArchivedFilter
            ? state.archivedSessionIds.filter(entry => entry !== id)
            : state.archivedSessionIds,
          pendingSessionDeletes: needsPendingFilter
            ? state.pendingSessionDeletes.filter(entry => entry !== id)
            : state.pendingSessionDeletes,
        })
      }
      this.deleteStates.delete(id)
      this.ctx.emit('workspace/session-deleted', id)
    } catch (postCommitError: unknown) {
      this.deleteStates.set(id, 'cleanup-pending')
      throw postCommitError
    }
  }

  /** Clear all in-memory header and path index entries for one session. */
  private clearSessionIndex(sessionId: SessionId): void {
    this.headers.delete(sessionId)
    this.sessionPaths.delete(sessionId)
    this.invalidSessionPaths.delete(sessionId)
    this.missingSessionPaths.delete(sessionId)
  }

  /** Merge live and persisted headers for subagent cascade discovery. */
  private async collectAllHeaders(): Promise<SessionHeader[]> {
    const byId = new Map<SessionId, SessionHeader>()
    for (const header of await this.listStoredHeaders()) {
      byId.set(header.id, header)
    }
    const live = this.ctx.get('sessions')
    if (live !== undefined) {
      for (const session of live.list()) {
        byId.set(session.id, session.header)
      }
    }
    return [...byId.values()]
  }

  /**
   * Whether a session is live, header-indexed, or present in a fresh
   * persistence listing. Only a definite miss returns false — a failing
   * `sessionPersistence.list()` propagates so storage faults never
   * masquerade as an unknown session.
   */
  private async sessionKnown(id: SessionId): Promise<boolean> {
    if (this.ctx.get('sessions')?.get(id) !== undefined) return true
    if (this.headers.has(id)) return true
    await this.indexHeaders(await this.listStoredHeaders())
    return this.headers.has(id)
  }

  /** Request every provider's stop; a failing provider is logged, never a reason to keep the session visible. */
  private async stopSessionActivity(sessionId: SessionId): Promise<void> {
    try {
      await this.ctx.parallel('workspace/session-stop', { sessionId })
    } catch (error: unknown) {
      // ctx.parallel settles every listener and rejects with one AggregateError.
      /* v8 ignore next -- the plain arm guards a rethrowing dispatcher. */
      const failures = error instanceof AggregateError ? error.errors : [error]
      for (const failure of failures) {
        this.ctx.logger.warn(`workspace: stopping session '${sessionId}' for archive failed: ${String(failure)}`)
      }
    }
  }

  /**
   * Resolve by canonical directory path without creating or mutating a
   * workspace. A missing path rejects during `realpath`; an existing unowned
   * directory returns `undefined`.
   * @param path - Existing directory path in a fully qualified spelling.
   * @returns the workspace owning the canonical path, when one exists.
   */
  async resolveByPath(path: string): Promise<Workspace | undefined> {
    const canonical = await realpathNormalize(path)
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }
    return undefined
  }

  private async createCanonical(canonical: string, title?: string, firstUse = false): Promise<WorkspaceEntity> {
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }

    const workspaceName = title ?? defaultWorkspaceTitle(canonical)
    const table = this.requireTable()
    const state = this.requireState()
    const id = WorkspaceId(randomUUID())
    const now = new Date().toISOString()
    const record: WorkspaceRecord = {
      path: canonical,
      title: workspaceName,
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    }
    const entity = new WorkspaceEntity(this.host, id, record)
    this.entities.set(id, entity)
    const pendingState: WorkspaceDomainState = {
      ...state,
      pendingMutation: { operation: 'create', workspaceId: id },
    }
    try {
      await this.setState(pendingState)
    } catch (error) {
      this.entities.delete(id)
      throw error
    }
    try {
      await table.put(id, record)
    } catch (error) {
      this.entities.delete(id)
      try {
        await this.setState(state)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' record write and pending-marker rollback both failed`,
        )
      }
      throw error
    }

    try {
      await this.setState({
        ...state,
        pendingMutation: undefined,
        initialized: true,
        ...(firstUse ? { defaultWorkspaceId: id } : {}),
        workspaceIds: [id, ...state.workspaceIds],
      })
    } catch (error) {
      this.entities.delete(id)
      try {
        await table.delete(id)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' order write and record rollback both failed; the pending marker remains recoverable`,
        )
      }
      try {
        await this.setState(state)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' order write and pending-marker rollback both failed`,
        )
      }
      throw error
    }
    return entity
  }

  private async deleteKnown(id: WorkspaceId): Promise<boolean> {
    const entity = this.entities.get(id)
    if (entity === undefined) return false
    const state = this.requireState()
    const nextState = {
      ...state,
      pendingMutation: undefined,
      initialized: true,
      workspaceIds: state.workspaceIds.filter(workspaceId => workspaceId !== id),
    }
    await this.setState({
      ...nextState,
      pendingMutation: { operation: 'delete', workspaceId: id },
    })
    this.entities.delete(id)
    try {
      await this.requireTable().delete(id)
    } catch (error) {
      this.entities.set(id, entity)
      try {
        await this.setState(state)
      } catch (rollbackError) {
        // The durable marker still says to finish deletion, so the cache must
        // agree with that recoverable direction rather than republish a row
        // absent from the persisted order.
        this.entities.delete(id)
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' record deletion and registry-order rollback both failed`,
        )
      }
      throw error
    }
    try {
      await this.setState(nextState)
    } catch (error) {
      // The deletion committed at the table write and was already published
      // to Host streams. Keep the durable marker for startup recovery rather
      // than reporting failure after the requested state became true.
      this.ctx.logger.warn(
        `workspace '${id}' was deleted but its pending marker could not be cleared: ${String(error)}`,
      )
    }
    return true
  }

  /**
   * Complete the one mutation explicitly named by durable state. Unexplained
   * order/table divergence still reaches {@link validateStoredState} and
   * fails loud; this path never guesses which operation created a row from its shape alone.
   */
  private async recoverPendingMutation(): Promise<void> {
    const state = this.requireState()
    const pending = state.pendingMutation
    if (pending === undefined) return
    if (state.workspaceIds.includes(pending.workspaceId)) {
      throw new Error(
        `workspace domain is inconsistent: pending ${pending.operation} workspace `
        + `'${pending.workspaceId}' is still present in registry order`,
      )
    }
    await this.requireTable().delete(pending.workspaceId)
    await this.setState({ ...state, pendingMutation: undefined })
  }

  /**
   * Startup fail-closed idempotent replay of durable `pendingSessionDeletes`.
   * Runs after {@link recoverPendingMutation} and before {@link validateStoredState}
   * and `listStoredHeaders()` (when `this.entities` is not built yet, so workspace
   * detaches operate directly on `this.requireTable()`). Never restores normal
   * state based on `stat(id) !== undefined`.
   */
  private async recoverPendingSessionDeletes(): Promise<void> {
    const pending = [...this.requireState().pendingSessionDeletes]
    if (pending.length === 0) return
    for (const id of pending) {
      this.deleteStates.set(id, 'cleanup-pending')
      try {
        await this.ctx.sessionPersistence.delete?.(id)
        this.clearSessionIndex(id)
        const table = this.requireTable()
        for (const [workspaceId, record] of table.entries()) {
          if (!record.sessionIds.includes(id)) continue
          await table.update(workspaceId, current => ({
            ...current,
            sessionIds: current.sessionIds.filter(entry => entry !== id),
            updatedAt: new Date().toISOString(),
          }))
        }
        const state = this.requireState()
        await this.setState({
          ...state,
          archivedSessionIds: state.archivedSessionIds.filter(entry => entry !== id),
          pinnedSessionIds: state.pinnedSessionIds.filter(entry => entry !== id),
          pendingSessionDeletes: state.pendingSessionDeletes.filter(entry => entry !== id),
        })
        this.deleteStates.delete(id)
        this.ctx.emit('workspace/session-deleted', id)
      } catch (error: unknown) {
        this.deleteStates.set(id, 'cleanup-pending')
        this.ctx.logger.warn(
          `workspace: startup replay of pending session delete '${id}' failed; retaining cleanup-pending: ${String(error)}`,
        )
      }
    }
  }

  /**
   * Monotonic fail-closed cleanup replay for one `'cleanup-pending'` session.
   * Never downgrades to `'delete-failed'` on any error.
   */
  private async retryCleanupForSession(id: SessionId): Promise<void> {
    this.deleteStates.set(id, 'cleanup-pending')
    try {
      await this.ctx.sessionPersistence.delete?.(id)
      this.clearSessionIndex(id)
      for (const entity of this.entities.values()) {
        await entity.detachSession(id)
      }
      const state = this.requireState()
      const needsArchivedFilter = state.archivedSessionIds.includes(id)
      const needsPinnedFilter = state.pinnedSessionIds.includes(id)
      const needsPendingFilter = state.pendingSessionDeletes.includes(id)
      if (needsArchivedFilter || needsPinnedFilter || needsPendingFilter) {
        await this.setState({
          ...state,
          pinnedSessionIds: needsPinnedFilter
            ? state.pinnedSessionIds.filter(entry => entry !== id)
            : state.pinnedSessionIds,
          archivedSessionIds: needsArchivedFilter
            ? state.archivedSessionIds.filter(entry => entry !== id)
            : state.archivedSessionIds,
          pendingSessionDeletes: needsPendingFilter
            ? state.pendingSessionDeletes.filter(entry => entry !== id)
            : state.pendingSessionDeletes,
        })
      }
      this.deleteStates.delete(id)
      this.ctx.emit('workspace/session-deleted', id)
    } catch (error: unknown) {
      this.deleteStates.set(id, 'cleanup-pending')
      throw error
    }
  }

  /** Best-effort replay of every `'cleanup-pending'` session (never touches `'delete-failed'`). */
  private async retryPendingCleanups(skipId?: SessionId): Promise<void> {
    const cleanupIds: SessionId[] = []
    for (const [id, state] of this.deleteStates.entries()) {
      if (state === 'cleanup-pending' && id !== skipId) cleanupIds.push(id)
    }
    for (const id of cleanupIds) {
      try {
        await this.retryCleanupForSession(id)
      } catch (error: unknown) {
        this.ctx.logger.warn(
          `workspace: deferred cleanup replay for session '${id}' failed; retaining cleanup-pending: ${String(error)}`,
        )
      }
    }
  }

  private async bootstrap(headers: readonly SessionHeader[]): Promise<void> {
    const table = this.requireTable()
    const state = this.requireState()
    const pendingDeleteSet = new Set<SessionId>(state.pendingSessionDeletes)
    const groupsByPath = new Map<string, SessionHeader[]>()
    for (const header of headers) {
      if (this.deleteStates.get(header.id) === 'cleanup-pending' || pendingDeleteSet.has(header.id)) continue
      const path = this.sessionPaths.get(header.id)
      if (path === undefined) continue
      const group = groupsByPath.get(path)
      if (group === undefined) groupsByPath.set(path, [header])
      else group.push(header)
    }
    const groups: BootstrapGroup[] = [...groupsByPath].map(([path, groupHeaders]) => {
      groupHeaders.sort(compareHeaders)
      const newest = groupHeaders[0] as SessionHeader
      return { path, headers: groupHeaders, newestAt: newest.createdAt }
    }).sort((left, right) =>
      right.newestAt - left.newestAt || left.path.localeCompare(right.path))

    const byPath = new Map<string, WorkspaceId>()
    const accounted = new Map<SessionId, WorkspaceId>()
    for (const [id, record] of table.entries()) {
      byPath.set(record.path, id)
      for (const sessionId of record.sessionIds) accounted.set(sessionId, id)
    }

    for (const group of groups) {
      let id = byPath.get(group.path)
      if (id === undefined) {
        const sessionIds = group.headers
          .map(header => header.id)
          .filter(sessionId => !accounted.has(sessionId))
        if (sessionIds.length === 0) continue
        id = WorkspaceId(randomUUID())
        const createdAt = new Date(group.newestAt).toISOString()
        const record: WorkspaceRecord = {
          path: group.path,
          title: defaultWorkspaceTitle(group.path),
          sessionIds,
          createdAt,
          updatedAt: createdAt,
        }
        await table.put(id, record)
        byPath.set(group.path, id)
        for (const sessionId of sessionIds) accounted.set(sessionId, id)
        continue
      }

      const current = table.get(id) as WorkspaceRecord
      const historical = group.headers
        .map(header => header.id)
        .filter(sessionId => accounted.get(sessionId) === undefined || accounted.get(sessionId) === id)
      const historicalSet = new Set(historical)
      const sessionIds = [
        ...historical,
        ...current.sessionIds.filter(sessionId => !historicalSet.has(sessionId)),
      ]
      if (sameSessionIds(current.sessionIds, sessionIds)) continue
      await table.update(id, record => ({
        ...record,
        sessionIds,
        updatedAt: new Date().toISOString(),
      }))
      for (const sessionId of historical) accounted.set(sessionId, id)
    }

    const groupRank = new Map(groups.map(group => [group.path, group.newestAt]))
    const priorRank = new Map(state.workspaceIds.map((id, index) => [id, index]))
    const workspaceIds = [...table.entries()]
      .sort(([leftId, left], [rightId, right]) => {
        const leftTime = groupRank.get(left.path) ?? Date.parse(left.createdAt)
        const rightTime = groupRank.get(right.path) ?? Date.parse(right.createdAt)
        return rightTime - leftTime
          || (priorRank.get(leftId) ?? Number.MAX_SAFE_INTEGER)
            - (priorRank.get(rightId) ?? Number.MAX_SAFE_INTEGER)
          || String(leftId).localeCompare(String(rightId))
      })
      .map(([id]) => id)

    if (!sameIds(state.workspaceIds, workspaceIds)) {
      await this.setState({
        initialized: false,
        workspaceIds,
        archivedSessionIds: state.archivedSessionIds,
        pinnedSessionIds: state.pinnedSessionIds,
        pendingSessionDeletes: state.pendingSessionDeletes,
      })
    }
    await this.setState({
      initialized: true,
      workspaceIds,
      archivedSessionIds: state.archivedSessionIds,
      pinnedSessionIds: state.pinnedSessionIds,
      pendingSessionDeletes: state.pendingSessionDeletes,
    })
  }

  private validateStoredState(state: WorkspaceDomainState): void {
    const table = this.requireTable()
    const order = new Set<WorkspaceId>()
    for (const id of state.workspaceIds) {
      if (order.has(id)) {
        throw new Error(`workspace domain is inconsistent: registry order repeats workspace '${id}'`)
      }
      if (table.get(id) === undefined) {
        throw new Error(`workspace domain is inconsistent: registry order references missing workspace '${id}'`)
      }
      order.add(id)
    }
    if (state.initialized && order.size !== table.size) {
      const orphan = [...table.keys()].find(id => !order.has(id))
      throw new Error(
        `workspace domain is inconsistent: workspace '${orphan as WorkspaceId}' is absent from registry order`,
      )
    }

    const paths = new Map<string, WorkspaceId>()
    const accounted = new Map<SessionId, WorkspaceId>()
    for (const [id, record] of table.entries()) {
      const pathHolder = paths.get(record.path)
      if (pathHolder !== undefined) {
        throw new Error(
          `workspace domain is inconsistent: path '${record.path}' is claimed `
          + `by both workspace '${pathHolder}' and workspace '${id}'`,
        )
      }
      paths.set(record.path, id)
      for (const sessionId of record.sessionIds) {
        const holder = accounted.get(sessionId)
        if (holder !== undefined) {
          throw new Error(
            `workspace domain is inconsistent: session '${sessionId}' is accounted `
            + `by both workspace '${holder}' and workspace '${id}'`,
          )
        }
        accounted.set(sessionId, id)
      }
    }
  }

  private rebuildEntities(): void {
    this.entities.clear()
    for (const id of this.requireState().workspaceIds) {
      const record = this.requireTable().get(id) as WorkspaceRecord
      this.entities.set(id, new WorkspaceEntity(this.host, id, record))
    }
  }

  private async replaceHeaderIndex(headers: readonly SessionHeader[]): Promise<void> {
    this.headers.clear()
    this.sessionPaths.clear()
    this.missingSessionPaths.clear()
    this.invalidSessionPaths.clear()
    await this.indexHeaders(headers)
  }

  private async indexHeaders(headers: readonly SessionHeader[]): Promise<void> {
    for (const header of headers) await this.indexHeader(header)
  }

  private async indexHeader(header: SessionHeader): Promise<void> {
    if (
      this.deleteStates.get(header.id) === 'cleanup-pending'
      || this.state?.pendingSessionDeletes.includes(header.id) === true
    ) {
      return
    }
    this.headers.set(header.id, header)
    this.sessionPaths.delete(header.id)
    this.missingSessionPaths.delete(header.id)
    if (header.cwd === undefined) {
      this.invalidSessionPaths.set(header.id, 'header has no cwd')
      return
    }
    try {
      const path = await realpathNormalize(header.cwd)
      if (!(await stat(path)).isDirectory()) {
        this.invalidSessionPaths.set(header.id, `cwd '${header.cwd}' is not a directory`)
        return
      }
      this.sessionPaths.set(header.id, path)
      this.invalidSessionPaths.delete(header.id)
    } catch (error) {
      if (fullyQualifiedWorkspacePath(header.cwd)
        && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        this.missingSessionPaths.add(header.id)
      }
      this.invalidSessionPaths.set(header.id, `cwd '${header.cwd}' does not resolve`)
    }
  }

  /** Every stored session's header, projected from the persistence snapshot listing. */
  private async listStoredHeaders(): Promise<SessionHeader[]> {
    const snapshots = await this.ctx.sessionPersistence.list()
    return snapshots.map(snapshot => snapshot.header)
  }

  private async indexLiveSessions(): Promise<void> {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) return
    await this.indexHeaders(sessions.list().map(session => session.header))
  }

  private reportFilteredCandidates(): void {
    for (const entity of this.entities.values()) {
      const record = this.requireTable().get(entity.id) as WorkspaceRecord
      for (const sessionId of record.sessionIds) {
        if (this.host.candidateMatches(sessionId, record.path)) continue
        const path = this.sessionPaths.get(sessionId)
        const reason = this.invalidSessionPaths.get(sessionId)
          ?? (this.headers.has(sessionId)
            ? `canonical cwd '${path}' differs from workspace path '${record.path}'`
            : 'session header is missing')
        this.ctx.logger.warn(
          `workspace '${entity.id}' filtered session '${sessionId}' from membership: ${reason}`,
        )
      }
    }
  }

  private async readSessionHeader(id: SessionId): Promise<SessionHeader> {
    const live = this.ctx.get('sessions')?.get(id)
    if (live !== undefined) {
      this.headers.set(id, live.header)
      return live.header
    }
    const cached = this.headers.get(id)
    if (cached !== undefined) return cached

    const headers = await this.listStoredHeaders()
    await this.indexHeaders(headers)
    const header = this.headers.get(id)
    if (header === undefined) {
      throw new Error(`cannot validate session '${id}': session persistence holds no such session`)
    }
    return header
  }

  private requireTable(): KvTable<WorkspaceId, WorkspaceRecord> {
    if (this.table === undefined) throw new Error('workspace registry is not started yet')
    return this.table
  }

  private requireState(): WorkspaceDomainState {
    if (this.state === undefined) throw new Error('workspace registry is not started yet')
    return this.state
  }

  private async setState(state: WorkspaceDomainState): Promise<void> {
    await (this.global as DomainGlobal<WorkspaceDomainState>).set(state)
    this.state = state
  }

  private enqueueOperation<T>(operation: () => Promise<T>, skipCleanupReplayFor?: SessionId): Promise<T> {
    const result = this.operationTail.then(async () => {
      // A committed delete may leave only its marker cleanup pending. Retry
      // recovery before another create/delete can overwrite that pending operation record.
      await this.recoverPendingMutation()
      await this.retryPendingCleanups(skipCleanupReplayFor)
      return await operation()
    })
    this.operationTail = result.then(() => {}, () => {})
    return result
  }
}

const sameSessionIds = (left: readonly SessionId[], right: readonly SessionId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

export default WorkspaceRegistry
