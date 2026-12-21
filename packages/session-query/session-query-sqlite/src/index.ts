/**
 * Concrete session-query service with SQLite FTS5 over the live-preferred corpus.
 *
 * @module @deepseek-ai/dsh-session-query-sqlite
 */

import { randomUUID } from 'node:crypto'
import { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { Context, Service, type Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Session, SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionPersistenceRevision,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import SessionQueryEngine, {
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SESSION_QUERY_READ_WINDOW_MAX,
  SessionQueryError,
  SessionSearchCursor,
  assertSessionHeadersCompatible,
  buildSessionEventSearchDocuments,
  extractSessionEventText,
  readColdSessionLog,
} from '@deepseek-ai/dsh-session-query'
import type {
  Config as SessionQueryConfig,
  SessionEventSearchDocument,
  SessionEventSearchHit,
  SessionEventSearchPage,
  SessionEventSearchRequest,
  SessionResultFilter,
  SessionSearchExecContext,
  SessionSearchHit,
  SessionSearchIndexingProgress,
  SessionSearchCursor as SessionSearchCursorValue,
  SessionSearchPage,
  SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-workspace'
import { IndexFileLock } from './lock.ts'
import {
  type JournalMode,
  createPersistedDocsTable,
  openSearchDatabase,
} from './schema.ts'
import {
  type CompiledTermsQuery,
  type NormalizedEventRequest,
  type NormalizedSessionRequest,
  FTS_HIGHLIGHT_END,
  FTS_HIGHLIGHT_START,
  assertFts5OuterPredicateCount,
  assertPortableBindingCount,
  buildCjkChars,
  buildCjkGrams,
  buildEventWhere,
  buildSessionWhere,
  compileTermsQuery,
  dshPhraseMatch,
  extractMarkedSnippetAndRanges,
  extractSnippetAndRanges,
  normalizeEventRequest,
  normalizeSessionRequest,
  quoteFtsData,
  requestFingerprint,
  sanitizeFtsText,
  SQLITE_MAX_PAGE_LIMIT,
} from './query.ts'

export {
  SESSION_QUERY_SQLITE_APPLICATION_ID,
  SESSION_QUERY_SQLITE_SCHEMA_VERSION,
  type JournalMode,
} from './schema.ts'

/** Boot-context slot for a launcher-owned absolute path to this process's derived query index. */
export const SESSION_QUERY_SQLITE_PATH_KEY = 'launcherSessionQueryPath'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Launcher-owned absolute path to this process's disposable derived query index. */
    launcherSessionQueryPath?: string
  }
}

/** Default result page size. */
export const SESSION_QUERY_SQLITE_DEFAULT_LIMIT = 20
/** Maximum accepted result page size. */
export const SESSION_QUERY_SQLITE_MAX_LIMIT = 100
/** Default maximum snippet length in Unicode code points. */
export const SESSION_QUERY_SQLITE_SNIPPET_CHARS = 240

// Built-in core body event types indexed by default; additional event types are
// added via `registerEventExtractor` (e.g. `voice-edge/sync`, `voice-edge/model-event`).
const DEFAULT_INDEXED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'user/message',
  'assistant/message',
])

// Versioned suffix folded into `extractor_registry_epoch` so existing on-disk SQLite
// indexes automatically rebuild when the built-in event-filtering or extraction rule changes.
const INDEX_FILTER_EPOCH_SUFFIX = '|user-source-v2-text-only'

// One transient source change gets a retry; repeated churn fails rather than monopolizing the queue.
const STABLE_OBSERVATION_ATTEMPTS = 2
// Incremental cold-build budget and batch size per search request.
const COLD_BUILD_BUDGET_MS = 1_500
const COLD_BUILD_BATCH_SIZE = 50
// Chunk size for batch-inserting allowed session ids into `temp.allowed_sessions`.
const ALLOWED_SESSIONS_BATCH_SIZE = 500

/** SQLite module/handle opening phase; `never` disables full-text search entirely. */
export type OpenAt = 'startup' | 'first-search' | 'never'

/** Combined session-query configuration backed by SQLite full-text search. */
export interface Config extends SessionQueryConfig {
  /**
   * Dedicated derived-index path; `:memory:` is supported for ephemeral
   * indexes. When omitted, resolves from `ctx.launcherSessionQueryPath` or
   * falls back to `:memory:`. Missing directories and database files are
   * created owner-only on POSIX filesystems; existing modes are preserved.
   */
  path?: string
  /**
   * Open the SQLite module and handle at service activation or the first
   * search, or `never` to disable full-text search: the inherited exact
   * reads, filters, and traces stay available, while `searchSessions` and
   * `searchEvents` fail with `SESSION_QUERY_SEARCH_DISABLED` and SQLite is
   * never imported or opened. Defaults to `startup`.
   */
  openAt?: OpenAt
  /** SQLite journal mode. Defaults to `wal`. */
  journalMode?: JournalMode
  /** Page size when a request omits `limit`. At most `Number.MAX_SAFE_INTEGER - 1`; defaults to 20. */
  defaultLimit?: number
  /** Largest accepted page size. At most `Number.MAX_SAFE_INTEGER - 1`; defaults to 100. */
  maxLimit?: number
  /** Maximum snippet length in Unicode code points. Defaults to 240. */
  snippetChars?: number
  /** Maximum concurrent persisted-log reads in one inherited batch read. Defaults to 4. */
  persistedReadConcurrency?: number
  /** Maximum cold prepared-Session observations the inherited reader retains for reuse. Defaults to 5. */
  preparedSessionCacheSize?: number
}

interface ResolvedConfig {
  path: string
  openAt: OpenAt
  journalMode: JournalMode
  defaultLimit: number
  maxLimit: number
  snippetChars: number
  readWindowMax: number
  persistedReadConcurrency: number
  preparedSessionCacheSize: number
}

interface ObservedSession {
  header: SessionHeader
  inheritedEventCount: SessionLogOffset
  updatedAt: number
  documents: SessionEventSearchDocument[]
  fingerprint: string
}

interface ObservedPersistedSession {
  header: SessionHeader
  revision: SessionPersistenceRevision
  loaded?: ObservedSession | undefined
}

interface PersistenceBinding {
  readonly identity: symbol
  readonly service?: SessionPersistence
}

interface ReconcileResult {
  persistenceBinding: PersistenceBinding
  indexing?: SessionSearchIndexingProgress
  stalePersistedIds?: readonly SessionId[]
}

interface IndexedPersistedRow {
  id: string
  revision: string
  generation: number
}

interface IndexedLiveRow {
  id: string
  fingerprint: string
  persisted: number
  generation: number
}

interface SessionHeaderRow {
  session_id: string
  version: number
  created_at: number
  cwd: string | null
  parent_session: string | null
  seed_length: number | null
  delegation_depth: number | null
  agent_preset: string | null
  origin: string | null
}

interface SearchRow extends SessionHeaderRow {
  live: number
  persisted: number
  seq: number
  type: string
  time: number
  surface: string
  content_text: string
  match_count: number
  session_match_count: number
  document_length: number
  bm25_score: number
}

interface CursorPayload {
  version: 1
  instance: string
  scope: 'sessions' | 'events'
  fingerprint: string
  generation: string
  offset: number
}

/** Concrete SQLite owner of the combined `ctx.sessionQuery` service. */
export class SqliteSessionQueryEngine extends SessionQueryEngine {
  static override inject = ['sessions']

  static Config: z<Config> = z.object({
    path: z.string(),
    openAt: z.union(['startup', 'first-search', 'never'] as const).default('startup'),
    journalMode: z.union(['wal', 'delete', 'truncate', 'persist'] as const).default('wal'),
    defaultLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT).default(SESSION_QUERY_SQLITE_DEFAULT_LIMIT),
    maxLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT).default(SESSION_QUERY_SQLITE_MAX_LIMIT),
    snippetChars: z.number().step(1).min(1).default(SESSION_QUERY_SQLITE_SNIPPET_CHARS),
    readWindowMax: z.number().step(1).min(0).default(SESSION_QUERY_READ_WINDOW_MAX),
    persistedReadConcurrency: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY),
    preparedSessionCacheSize: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE),
  })

  /** Validated and defaulted backend configuration. */
  readonly config: ResolvedConfig

  /**
   * Signals that `nextCursor` is only emitted when an additional row matching
   * every caller-supplied session and event filter exists beyond the page limit.
   */
  readonly exactPageHasMore = true

  private readonly _instance = randomUUID()
  private _ready: Promise<void> | undefined
  private _db: DatabaseSync | undefined
  private _lock: IndexFileLock | undefined
  private _persistenceBinding: PersistenceBinding = { identity: Symbol() }
  private _lastPersistenceIdentity: symbol | undefined
  private _persistenceEpoch = 0
  private _globalGeneration = 0
  private _localGeneration = 0
  private _extractorEpochDirty = false
  private _tail: Promise<void> = Promise.resolve()
  private _closed = false
  private _closePromise: Promise<void> | undefined
  private readonly _liveSessionInstanceIds = new WeakMap<Session, number>()
  private _nextLiveSessionInstanceId = 0
  private readonly _optionalPersistenceFiber: Fiber

  constructor(ctx: Context, config: Config = {}) {
    // The assignment expression resolves before the base constructor can
    // register `ctx.sessionQuery`; keep that same validated value afterward.
    super(ctx, config = resolveConfig(ctx, config))
    this.config = config as ResolvedConfig
    this._optionalPersistenceFiber = ctx.inject(['sessionPersistence'], (childCtx: Context) => {
      const service = childCtx.sessionPersistence
      const binding = { identity: Symbol(), service }
      this._persistenceBinding = binding
      childCtx.effect(() => () => {
        /* v8 ignore next -- a stale optional-service disposer cannot clear a replacement */
        if (this._persistenceBinding !== binding) return
        this._persistenceBinding = { identity: Symbol() }
      }, 'sessionQuerySqlite.persistenceBinding')
    })
    ctx.on('workspace/session-purge-derived', async ({ sessionId }) => {
      if (this.config.openAt === 'never' || this._closed || this._db === undefined) return
      await this._serialized(undefined, () => {
        if (this._db === undefined) return Promise.resolve()
        const db = this._db
        let began = false
        try {
          db.exec('BEGIN IMMEDIATE')
          began = true
          this._deleteSession('persisted', sessionId)
          this._deleteSession('live', sessionId)
          const nextGen = this._mainGeneration() + 1
          db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1').run(nextGen)
          db.exec('COMMIT')
          this._globalGeneration += 1
          this._localGeneration = Math.max(this._localGeneration, nextGen) + 1
        } catch (error: unknown) {
          if (began) {
            try {
              db.exec('ROLLBACK')
            } catch {
              // The original SQLite failure remains the actionable cause.
            }
          }
          throw error
        }
        return Promise.resolve()
      })
    })
    ctx.effect(() => {
      return () => this._optionalPersistenceFiber.dispose()
    }, 'sessionQuerySqlite.optionalPersistence')
    ctx.effect(() => async () => this.close(), 'sessionQuerySqlite.close')
  }

  /** Open eagerly only when activation owns the configured readiness boundary. */
  protected async [Service.init](): Promise<void> {
    if (this.config.openAt === 'startup') await this._ensureReady(undefined)
  }

  protected override _onEventExtractorsChanged(): void {
    this._globalGeneration += 1
    this._localGeneration = Math.max(this._localGeneration, this._globalGeneration) + 1
    this._extractorEpochDirty = true
  }

  override async searchSessions(
    request: SessionSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionSearchHit>> {
    this._assertSearchEnabled()
    const normalized = normalizeSessionRequest(request, this.config)
    const signal = exec?.signal
    return this._serialized(signal, async () => {
      await this._ensureReady(signal)
      const reconciled = await this._reconcile(signal)
      assertNotAborted(signal)
      const generation = String(this._globalGeneration)
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined
        ? 0
        : decodeCursor(normalized.cursor, this._instance, 'sessions', fingerprint, generation)
      const compiled = normalized.queryMode === 'terms' ? compileTermsQuery(normalized.query) : undefined
      const rows = this._querySessions(
        normalized,
        compiled,
        offset,
        reconciled.persistenceBinding,
        reconciled.stalePersistedIds,
      )
      if (reconciled.indexing !== undefined) {
        return {
          items: rows.slice(0, normalized.limit).map(row => this._sessionHit(row, compiled)),
          indexing: reconciled.indexing,
        }
      }
      return page(rows, normalized.limit, row => this._sessionHit(row, compiled), cursorOffset => encodeCursor({
        version: 1,
        instance: this._instance,
        scope: 'sessions',
        fingerprint,
        generation,
        offset: cursorOffset,
      }), offset)
    })
  }

  override async searchEvents(
    request: SessionEventSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionEventSearchPage> {
    this._assertSearchEnabled()
    const normalized = normalizeEventRequest(request, this.config)
    const signal = exec?.signal
    return this._serialized(signal, async () => {
      await this._ensureReady(signal)
      const reconciled = await this._reconcile(signal, normalized.sessionId)
      assertNotAborted(signal)
      const target = this._targetObservation(normalized.sessionId, reconciled.persistenceBinding)
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined
        ? 0
        : decodeCursor(normalized.cursor, this._instance, 'events', fingerprint, target.generation)
      const compiled = normalized.queryMode === 'terms' ? compileTermsQuery(normalized.query) : undefined
      const rows = this._queryEvents(normalized, compiled, offset, reconciled.persistenceBinding)
      return {
        session: target.header,
        ...page(rows, normalized.limit, row => this._eventHit(row, compiled), cursorOffset => encodeCursor({
          version: 1,
          instance: this._instance,
          scope: 'events',
          fingerprint,
          generation: target.generation,
          offset: cursorOffset,
        }), offset),
      }
    })
  }

  /** Close the database after every accepted operation reaches quiescence. */
  close(): Promise<void> {
    this._closePromise ??= this._close()
    return this._closePromise
  }

  /**
   * Refuse full-text calls under `openAt: 'never'` before any request
   * normalization or SQLite work, so a disabled deployment never imports
   * node:sqlite, opens the index, or observes sources.
   */
  private _assertSearchEnabled(): void {
    if (this.config.openAt !== 'never') return
    throw new SessionQueryError(
      'session search is disabled: this deployment configures the session-query index with openAt "never"',
      'SESSION_QUERY_SEARCH_DISABLED',
    )
  }

  private async _close(): Promise<void> {
    this._closed = true
    await this._tail
    if (this._ready !== undefined) {
      try {
        await this._ready
      } catch {
        // Opening already closed a partially-created handle; disposal only waits.
      }
    }
    this._db?.close()
    this._db = undefined
    const lock = this._lock
    this._lock = undefined
    if (lock !== undefined) {
      try {
        await lock.release()
      } catch {
        // Closing owns teardown; a lock release failure cannot prevent disposal.
      }
    }
  }

  private async _open(): Promise<void> {
    let effectivePath = this.config.path
    let acquiredLock: IndexFileLock | undefined
    if (effectivePath !== ':memory:') {
      acquiredLock = await IndexFileLock.tryAcquire(effectivePath)
      if (acquiredLock === undefined) {
        this.ctx.logger.warn(
          `session-query-sqlite: index path "${effectivePath}" is held by another process; falling back to ":memory:"`,
        )
        effectivePath = ':memory:'
      }
    }
    let db: DatabaseSync
    try {
      db = await openSearchDatabase(effectivePath, this.config.journalMode)
    } catch (error: unknown) {
      if (acquiredLock !== undefined) {
        try {
          await acquiredLock.release()
        } catch {
          // The open failure remains the actionable cause.
        }
      }
      throw error
    }
    db.function('dsh_phrase_match', { deterministic: true }, (text, encodedPhrases) => {
      if (typeof text !== 'string' || typeof encodedPhrases !== 'string') return 0
      return dshPhraseMatch(text, encodedPhrases)
    })
    this._lock = acquiredLock
    this._db = db
    const stateRow = db.prepare(
      'SELECT global_generation, extractor_registry_epoch FROM search_state WHERE singleton = 1',
    ).get()
    const globalGeneration = stateRow !== undefined ? Number(stateRow.global_generation) : 0
    const storedEpoch = stateRow !== undefined && typeof stateRow.extractor_registry_epoch === 'string'
      ? stateRow.extractor_registry_epoch
      : ''
    this._globalGeneration = globalGeneration
    this._localGeneration = globalGeneration
    this._extractorEpochDirty = storedEpoch !== this._effectiveExtractorEpoch
  }

  private async _ensureReady(signal: AbortSignal | undefined): Promise<void> {
    this._ready ??= this._open()
    try {
      await waitWithAbort(this._ready, signal)
    } catch (error: unknown) {
      if (isAbort(error)) throw error
      throw new SessionQueryError(
        `session-search SQLite index failed to open: ${errorMessage(error)}`,
        'SESSION_QUERY_INDEX_FAILED',
        { cause: error },
      )
    }
  }

  private async _serialized<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    if (this._isClosed()) throw indexClosed()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const prior = this._tail
    this._tail = prior.then(() => gate)
    try {
      await waitWithAbort(prior, signal)
    } catch (error: unknown) {
      release()
      throw error
    }
    if (this._isClosed()) {
      release()
      throw indexClosed()
    }
    try {
      assertNotAborted(signal)
      return await operation()
    } finally {
      release()
    }
  }

  private _isDeletedOrDeleting(id: SessionId): boolean {
    const registry: { getSessionDeleteState?: (sessionId: SessionId) => string | undefined } | undefined =
      this.ctx.get('workspaceRegistry')
    return registry?.getSessionDeleteState?.(id) !== undefined
  }

  private _resetForExtractorEpoch(): void {
    const db = this._requireDb()
    let began = false
    try {
      db.exec('BEGIN IMMEDIATE')
      began = true
      db.exec('DROP TABLE IF EXISTS persisted_docs')
      createPersistedDocsTable(db)
      db.exec('DELETE FROM persisted_sessions')
      db.exec('DELETE FROM temp.live_docs')
      db.exec('DELETE FROM temp.live_sessions')
      const nextMain = this._mainGeneration() + 1
      db.prepare(
        'UPDATE search_state SET global_generation = ?, extractor_registry_epoch = ? WHERE singleton = 1',
      ).run(nextMain, this._effectiveExtractorEpoch)
      db.exec('COMMIT')
      this._extractorEpochDirty = false
      try {
        db.exec('VACUUM')
      } catch {
        // Best-effort space reclamation after full derived-index reset.
      }
    } catch (error: unknown) {
      if (began) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // The original SQLite failure remains the actionable cause.
        }
      }
      throw new SessionQueryError(
        `session-search extractor epoch reset failed: ${errorMessage(error)}`,
        'SESSION_QUERY_INDEX_FAILED',
        { cause: error },
      )
    }
  }

  private async _reconcile(
    signal: AbortSignal | undefined,
    prioritySessionId?: SessionId,
  ): Promise<ReconcileResult> {
    assertNotAborted(signal)
    const db = this._requireDb()
    if (this._extractorEpochDirty) {
      this._resetForExtractorEpoch()
    }

    const persistedRows = readIndexedPersistedRows(db)
    const liveRows = readIndexedLiveRows(db)
    const persistedById = new Map(persistedRows.map(row => [row.id as SessionId, row]))
    const liveById = new Map(liveRows.map(row => [row.id as SessionId, row]))

    const startedAt = Date.now()
    let incrementalWrites = false

    for (let attempt = 0; attempt < STABLE_OBSERVATION_ATTEMPTS; attempt += 1) {
      assertNotAborted(signal)
      const persistenceBinding = this._persistenceBinding
      const persistence = persistenceBinding.service
      const initiallyLive = new Set(
        this.ctx.sessions.list()
          .filter(session => !this._isDeletedOrDeleting(session.id))
          .map(session => session.id),
      )
      let persisted = new Map<SessionId, ObservedPersistedSession>()
      let pausedIndexing: SessionSearchIndexingProgress | undefined
      let canReuseIndexed = true
      const committedPersistedIds = new Set<SessionId>()

      if (persistence !== undefined) {
        try {
          canReuseIndexed = this._lastPersistenceIdentity === undefined
            || this._lastPersistenceIdentity === persistenceBinding.identity
          const listOptions = signal === undefined ? undefined : { signal }
          const before = await persistence.list(listOptions)
          assertNotAborted(signal)
          persisted = materializePersistenceSnapshots(before, id => this._isDeletedOrDeleting(id))

          const pendingEntries = [...persisted.values()]
            .filter((entry) => {
              if (canReuseIndexed && persistedById.get(entry.header.id)?.revision === entry.revision) return false
              if (initiallyLive.has(entry.header.id) || this.ctx.sessions.get(entry.header.id) !== undefined) return false
              return true
            })
            .sort((a, b) => {
              if (prioritySessionId !== undefined) {
                if (a.header.id === prioritySessionId && b.header.id !== prioritySessionId) return -1
                if (b.header.id === prioritySessionId && a.header.id !== prioritySessionId) return 1
              }
              return b.header.createdAt - a.header.createdAt || a.header.id.localeCompare(b.header.id)
            })

          if (pendingEntries.length > 0) {
            const useIncrementalBatches = pendingEntries.length > COLD_BUILD_BATCH_SIZE
            let processed = 0
            while (processed < pendingEntries.length) {
              const batch = pendingEntries.slice(processed, processed + COLD_BUILD_BATCH_SIZE)
              const loadedBatch: ObservedPersistedSession[] = []
              let hitBudget = false
              for (const entry of batch) {
                processed += 1
                if (
                  initiallyLive.has(entry.header.id)
                  || this.ctx.sessions.get(entry.header.id) !== undefined
                  || this._isDeletedOrDeleting(entry.header.id)
                ) {
                  continue
                }
                assertNotAborted(signal)
                const loaded = await readColdSessionLog(persistence, entry.header.id, signal)
                assertNotAborted(signal)
                assertSessionHeadersCompatible(entry.header, loaded.header)
                entry.loaded = this._observePersistedSession(loaded.header, loaded.inheritedEventCount, loaded.events)
                loadedBatch.push(entry)
                if (processed < pendingEntries.length && Date.now() - startedAt >= COLD_BUILD_BUDGET_MS) {
                  hitBudget = true
                  break
                }
              }

              if (!hitBudget && processed < pendingEntries.length && Date.now() - startedAt >= COLD_BUILD_BUDGET_MS) {
                hitBudget = true
              }

              if ((useIncrementalBatches || hitBudget) && loadedBatch.length > 0) {
                const nextMainGeneration = this._mainGeneration() + 1
                this._commitPersistedBatch(loadedBatch, nextMainGeneration)
                incrementalWrites = true
                for (const entry of loadedBatch) {
                  committedPersistedIds.add(entry.header.id)
                  persistedById.set(entry.header.id, {
                    id: entry.header.id,
                    revision: entry.revision,
                    generation: nextMainGeneration,
                  })
                  entry.loaded = undefined
                }
              }

              if (hitBudget) {
                let indexedCount = 0
                for (const [id, entry] of persisted) {
                  if (initiallyLive.has(id) || persistedById.get(id)?.revision === entry.revision) {
                    indexedCount += 1
                  }
                }
                pausedIndexing = {
                  indexedSessions: indexedCount,
                  totalSessions: persisted.size,
                }
                break
              }
            }
          }

          if (pendingEntries.length > 0 && pausedIndexing === undefined) {
            assertNotAborted(signal)
            const afterSnapshots = await persistence.list(listOptions)
            assertNotAborted(signal)
            const after = materializePersistenceSnapshots(afterSnapshots, id => this._isDeletedOrDeleting(id))
            if (!samePersistenceSnapshots(persisted, after)) continue
            if (this._persistenceBinding !== persistenceBinding) continue
          } else if (this._persistenceBinding !== persistenceBinding) {
            continue
          }
        } catch (error: unknown) {
          if (isAbort(error) || signal?.aborted) {
            throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED', {
              cause: error,
            })
          }
          if (this._persistenceBinding !== persistenceBinding) continue
          if (error instanceof SessionQueryError) throw error
          throw new SessionQueryError(
            `session-search persistence observation failed: ${errorMessage(error)}`,
            'SESSION_QUERY_PERSISTENCE_FAILED',
            { cause: error },
          )
        }
      }

      const liveIds = new Set<SessionId>()
      const liveChanges: ObservedSession[] = []
      const livePersistedOnlyUpdates: Array<{ id: SessionId; persisted: boolean }> = []
      for (const session of this.ctx.sessions.list()) {
        if (this._isDeletedOrDeleting(session.id)) continue
        const durable = persisted.get(session.id)
        if (durable !== undefined) assertSessionHeadersCompatible(session.header, durable.header)
        liveIds.add(session.id)
        const fingerprint = this._liveFingerprint(session)
        const indexed = liveById.get(session.id)
        const isPersisted = durable !== undefined
        if (indexed?.fingerprint === fingerprint) {
          if (indexed.persisted !== (isPersisted ? 1 : 0)) {
            livePersistedOnlyUpdates.push({ id: session.id, persisted: isPersisted })
          }
          continue
        }
        liveChanges.push(this._observeLive(session, fingerprint))
      }
      if (pausedIndexing === undefined && !sameSessionIds(initiallyLive, liveIds)) continue

      let stalePersistedIds: SessionId[] | undefined
      if (pausedIndexing !== undefined) {
        const stale: SessionId[] = []
        for (const [id, row] of persistedById) {
          if (liveIds.has(id)) continue
          const current = persisted.get(id)
          if (
            current === undefined
            || (!canReuseIndexed && !committedPersistedIds.has(id))
            || current.revision !== row.revision
          ) {
            stale.push(id)
          }
        }
        if (stale.length > 0) stalePersistedIds = stale
      }

      // Never run persistentDeletes when an incremental cold build paused mid-pass.
      const persistentChanges = persistenceBinding.service === undefined
        ? []
        : [...persisted.values()].filter(entry => entry.loaded !== undefined)
      const persistentDeletes = persistenceBinding.service === undefined || pausedIndexing !== undefined
        ? []
        : [...persistedById.values()].filter(row => !persisted.has(row.id as SessionId))
      const liveDeletes = liveRows.filter(row => !liveIds.has(row.id as SessionId))
      const pointerChanged = this._lastPersistenceIdentity !== undefined
        && this._lastPersistenceIdentity !== persistenceBinding.identity
      const hasFinalWrites = persistentChanges.length > 0
        || persistentDeletes.length > 0
        || liveChanges.length > 0
        || livePersistedOnlyUpdates.length > 0
        || liveDeletes.length > 0

      let nextMainGeneration = this._mainGeneration()
      let nextLocalGeneration = this._localGeneration
      if (persistentChanges.length > 0 || persistentDeletes.length > 0) nextMainGeneration += 1
      const liveReplacements = liveChanges.map((entry) => {
        nextLocalGeneration = Math.max(nextLocalGeneration, nextMainGeneration) + 1
        return {
          entry,
          generation: nextLocalGeneration,
          persisted: persisted.has(entry.header.id),
        }
      })
      const livePersistedUpdates = livePersistedOnlyUpdates.map((entry) => {
        nextLocalGeneration = Math.max(nextLocalGeneration, nextMainGeneration) + 1
        return {
          id: entry.id,
          persisted: entry.persisted,
          generation: nextLocalGeneration,
        }
      })

      if (hasFinalWrites) {
        let began = false
        try {
          db.exec('BEGIN IMMEDIATE')
          began = true
          for (const row of persistentDeletes) this._deleteSession('persisted', row.id as SessionId)
          for (const entry of persistentChanges) {
            if (entry.loaded === undefined) {
              throw new Error(`missing loaded revision for session "${entry.header.id}"`)
            }
            this._replacePersistedSession(entry.loaded, entry.revision, nextMainGeneration)
          }
          if (persistentChanges.length > 0 || persistentDeletes.length > 0) {
            db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1').run(nextMainGeneration)
          }
          for (const row of liveDeletes) this._deleteSession('live', row.id as SessionId)
          for (const { entry, generation, persisted: isPersisted } of liveReplacements) {
            this._replaceLiveSession(entry, generation, isPersisted)
          }
          if (livePersistedUpdates.length > 0) {
            const updatePersisted = db.prepare(
              'UPDATE temp.live_sessions SET persisted = ?, generation = ? WHERE id = ?',
            )
            for (const { id, persisted: isPersisted, generation } of livePersistedUpdates) {
              updatePersisted.run(isPersisted ? 1 : 0, generation, id)
            }
          }
          db.exec('COMMIT')
        } catch (error: unknown) {
          if (began) {
            try {
              db.exec('ROLLBACK')
            } catch {
              // The original SQLite failure remains the actionable cause.
            }
          }
          throw new SessionQueryError(
            `session-search reconciliation failed: ${errorMessage(error)}`,
            'SESSION_QUERY_INDEX_FAILED',
            { cause: error },
          )
        }
      }

      if (incrementalWrites || hasFinalWrites || pointerChanged) this._globalGeneration += 1
      if (pointerChanged) this._persistenceEpoch += 1
      this._localGeneration = nextLocalGeneration
      this._lastPersistenceIdentity = persistenceBinding.identity
      return {
        persistenceBinding,
        ...(pausedIndexing === undefined ? {} : { indexing: pausedIndexing }),
        ...(stalePersistedIds === undefined ? {} : { stalePersistedIds }),
      }
    }

    throw new SessionQueryError(
      'session-search persistence observation did not stabilize after one retry',
      'SESSION_QUERY_PERSISTENCE_FAILED',
    )
  }

  private _commitPersistedBatch(
    entries: readonly ObservedPersistedSession[],
    nextMainGeneration: number,
  ): void {
    const db = this._requireDb()
    let began = false
    try {
      db.exec('BEGIN IMMEDIATE')
      began = true
      for (const entry of entries) {
        if (entry.loaded === undefined) {
          throw new Error(`missing loaded revision for session "${entry.header.id}"`)
        }
        this._replacePersistedSession(entry.loaded, entry.revision, nextMainGeneration)
      }
      db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1').run(nextMainGeneration)
      db.exec('COMMIT')
    } catch (error: unknown) {
      if (began) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // The original SQLite failure remains the actionable cause.
        }
      }
      throw new SessionQueryError(
        `session-search reconciliation failed: ${errorMessage(error)}`,
        'SESSION_QUERY_INDEX_FAILED',
        { cause: error },
      )
    }
  }

  private _liveFingerprint(session: Session): string {
    let instanceId = this._liveSessionInstanceIds.get(session)
    if (instanceId === undefined) {
      this._nextLiveSessionInstanceId += 1
      instanceId = this._nextLiveSessionInstanceId
      this._liveSessionInstanceIds.set(session, instanceId)
    }
    const h = session.header
    return JSON.stringify([
      this._effectiveExtractorEpoch,
      instanceId,
      h.id,
      h.version,
      h.createdAt,
      h.cwd ?? null,
      h.parentSession ?? null,
      h.isSeeded,
      h.delegationDepth ?? null,
      h.agentPreset ?? null,
      h.origin ?? null,
      session.inheritedEventCount,
      session.seq,
    ])
  }

  private _observeLive(session: Session, fingerprint: string): ObservedSession {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const events = session.snapshotEvents()
    return {
      header: session.header,
      inheritedEventCount: session.inheritedEventCount,
      updatedAt: computeSessionUpdatedAt(session.header, events),
      documents: buildSessionEventSearchDocuments(session.header.id, events, {
        allowedEventTypes: DEFAULT_INDEXED_EVENT_TYPES,
        customExtractors: this.eventExtractors,
        shouldIndexEvent: shouldIndexSessionEvent,
        extractEventText: extractIndexedSessionEventText,
      }),
      fingerprint,
    }
  }

  private _observePersistedSession(
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[],
  ): ObservedSession {
    return {
      header,
      inheritedEventCount,
      updatedAt: computeSessionUpdatedAt(header, events),
      documents: buildSessionEventSearchDocuments(header.id, events, {
        allowedEventTypes: DEFAULT_INDEXED_EVENT_TYPES,
        customExtractors: this.eventExtractors,
        shouldIndexEvent: shouldIndexSessionEvent,
        extractEventText: extractIndexedSessionEventText,
      }),
      fingerprint: '',
    }
  }

  private get _effectiveExtractorEpoch(): string {
    return `${this.extractorRegistryEpoch}${INDEX_FILTER_EPOCH_SUFFIX}`
  }

  private _mainGeneration(): number {
    const row = this._requireDb().prepare(
      'SELECT global_generation FROM search_state WHERE singleton = 1',
    ).get()
    return row !== undefined ? Number(row.global_generation) : 0
  }

  private _deleteSession(source: 'persisted' | 'live', id: SessionId): void {
    const db = this._requireDb()
    if (source === 'persisted') {
      db.prepare('DELETE FROM persisted_docs WHERE session_id = ?').run(id)
      db.prepare('DELETE FROM persisted_sessions WHERE id = ?').run(id)
    } else {
      db.prepare('DELETE FROM temp.live_docs WHERE session_id = ?').run(id)
      db.prepare('DELETE FROM temp.live_sessions WHERE id = ?').run(id)
    }
  }

  private _replacePersistedSession(
    entry: ObservedSession,
    revision: SessionPersistenceRevision,
    generation: number,
  ): void {
    this._deleteSession('persisted', entry.header.id)
    const db = this._requireDb()
    db.prepare(`
      INSERT INTO persisted_sessions
        (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, origin, updated_at, revision, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ...headerBindings(entry.header, entry.inheritedEventCount),
      entry.updatedAt,
      revision,
      generation,
    )
    const insert = db.prepare(`
      INSERT INTO persisted_docs (text, cjk_grams, cjk_chars, session_id, seq, type, time, surface, codepoint_length)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const document of entry.documents) {
      const text = sanitizeFtsText(document.text)
      insert.run(
        text,
        buildCjkGrams(text),
        buildCjkChars(text),
        document.sessionId,
        document.seq,
        document.type,
        document.time,
        document.surface,
        Array.from(text).length,
      )
    }
  }

  private _replaceLiveSession(entry: ObservedSession, generation: number, persisted: boolean): void {
    this._deleteSession('live', entry.header.id)
    const db = this._requireDb()
    db.prepare(`
      INSERT INTO temp.live_sessions
        (id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, origin, updated_at, fingerprint, persisted, generation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ...headerBindings(entry.header, entry.inheritedEventCount),
      entry.updatedAt,
      entry.fingerprint,
      persisted ? 1 : 0,
      generation,
    )
    const insert = db.prepare(`
      INSERT INTO temp.live_docs (text, cjk_grams, cjk_chars, session_id, seq, type, time, surface, codepoint_length)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const document of entry.documents) {
      const text = sanitizeFtsText(document.text)
      insert.run(
        text,
        buildCjkGrams(text),
        buildCjkChars(text),
        document.sessionId,
        document.seq,
        document.type,
        document.time,
        document.surface,
        Array.from(text).length,
      )
    }
  }

  private _querySessions(
    request: NormalizedSessionRequest,
    compiled: CompiledTermsQuery | undefined,
    offset: number,
    persistenceBinding: PersistenceBinding,
    stalePersistedIds?: readonly SessionId[],
  ): SearchRow[] {
    const db = this._requireDb()
    const { allowedIds, remainingFilters } = splitAllowedIdFilters(request.sessionFilters)
    if (allowedIds !== undefined && allowedIds.length === 0) return []

    const useAllowedTable = allowedIds !== undefined
    const useStaleTable = stalePersistedIds !== undefined && stalePersistedIds.length > 0
    const effectiveSessionFilters = useAllowedTable ? remainingFilters : request.sessionFilters
    const sessionWhere = buildSessionWhere(effectiveSessionFilters)
    const eventWhere = buildEventWhere(request.eventFilters)
    assertFts5OuterPredicateCount(sessionWhere.predicateCount + eventWhere.predicateCount)

    const phrasePredicateSql = compiled !== undefined && compiled.phrases.length > 0
      ? 'dsh_phrase_match(content_text, ?) = 1'
      : ''
    const phraseParams = compiled !== undefined && compiled.phrases.length > 0
      ? [JSON.stringify(compiled.phrases)]
      : []

    const where = [sessionWhere.sql, eventWhere.sql, phrasePredicateSql].filter(Boolean).join(' AND ')
    const isTerms = compiled !== undefined
    const deferText = isTerms && compiled.phrases.length === 0
    const selected = selectedDocumentsSql(isTerms, useAllowedTable, deferText, useStaleTable)
    const orderKey = isTerms
      ? 'bm25_score ASC, document_length ASC, time DESC'
      : 'match_count DESC, document_length ASC, time DESC'
    const pagedOrderKey = isTerms
      ? 'paged.bm25_score ASC, paged.document_length ASC, paged.time DESC'
      : 'paged.match_count DESC, paged.document_length ASC, paged.time DESC'

    const bindings = [
      ...selectedDocumentsParams(request.query, compiled, persistenceBinding.service !== undefined),
      ...sessionWhere.params,
      ...eventWhere.params,
      ...phraseParams,
      request.limit + 1,
      offset,
    ]
    assertPortableBindingCount(bindings.length)

    const sql = deferText
      ? `
      ${selected.sql},
      filtered AS (
        SELECT * FROM matched ${where.length === 0 ? '' : `WHERE ${where}`}
      ),
      ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY session_id
            ORDER BY ${orderKey}, seq DESC
          ) AS event_rank,
          COUNT(*) OVER (PARTITION BY session_id) AS session_match_count
        FROM filtered
      ),
      paged AS (
        SELECT * FROM ranked
        WHERE event_rank = 1
        ORDER BY CAST(session_updated_at AS INTEGER) DESC, CAST(created_at AS INTEGER) DESC, ${orderKey}, session_id ASC, seq DESC
        LIMIT ? OFFSET ?
      )
      SELECT
        paged.*,
        CASE
          WHEN paged.live = 0 THEN COALESCE(pd_text.text, '')
          ELSE COALESCE(ld_text.text, '')
        END AS content_text
      FROM paged
      LEFT JOIN persisted_docs AS pd_text ON paged.live = 0 AND pd_text.rowid = paged.doc_rowid
      LEFT JOIN temp.live_docs AS ld_text ON paged.live = 1 AND ld_text.rowid = paged.doc_rowid
      ORDER BY CAST(paged.session_updated_at AS INTEGER) DESC, CAST(paged.created_at AS INTEGER) DESC, ${pagedOrderKey}, paged.session_id ASC, paged.seq DESC
    `
      : `
      ${selected.sql},
      filtered AS (
        SELECT * FROM matched ${where.length === 0 ? '' : `WHERE ${where}`}
      ),
      ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY session_id
            ORDER BY ${orderKey}, seq DESC
          ) AS event_rank,
          COUNT(*) OVER (PARTITION BY session_id) AS session_match_count
        FROM filtered
      )
      SELECT * FROM ranked
      WHERE event_rank = 1
      ORDER BY CAST(session_updated_at AS INTEGER) DESC, CAST(created_at AS INTEGER) DESC, ${orderKey}, session_id ASC, seq DESC
      LIMIT ? OFFSET ?
    `

    if (!useAllowedTable && !useStaleTable) {
      return db.prepare(sql).all(...bindings).map(toSearchRow)
    }

    if (useAllowedTable) db.exec('DROP TABLE IF EXISTS temp.allowed_sessions')
    if (useStaleTable) db.exec('DROP TABLE IF EXISTS temp.stale_persisted_sessions')
    try {
      if (useAllowedTable) {
        db.exec('CREATE TEMP TABLE allowed_sessions (session_id TEXT PRIMARY KEY) WITHOUT ROWID')
        populateSessionIdTable(db, 'temp.allowed_sessions', allowedIds)
      }
      if (useStaleTable) {
        db.exec('CREATE TEMP TABLE stale_persisted_sessions (session_id TEXT PRIMARY KEY) WITHOUT ROWID')
        populateSessionIdTable(db, 'temp.stale_persisted_sessions', stalePersistedIds)
      }
      return db.prepare(sql).all(...bindings).map(toSearchRow)
    } finally {
      if (useAllowedTable) {
        try {
          db.exec('DROP TABLE IF EXISTS temp.allowed_sessions')
        } catch {
          // Best-effort temp table cleanup.
        }
      }
      if (useStaleTable) {
        try {
          db.exec('DROP TABLE IF EXISTS temp.stale_persisted_sessions')
        } catch {
          // Best-effort temp table cleanup.
        }
      }
    }
  }

  private _queryEvents(
    request: NormalizedEventRequest,
    compiled: CompiledTermsQuery | undefined,
    offset: number,
    persistenceBinding: PersistenceBinding,
  ): SearchRow[] {
    const isTerms = compiled !== undefined
    const selected = selectedDocumentsSql(isTerms, false)
    const eventWhere = buildEventWhere(request.filters)
    assertFts5OuterPredicateCount(1 + eventWhere.predicateCount)

    const phrasePredicateSql = compiled !== undefined && compiled.phrases.length > 0
      ? 'dsh_phrase_match(content_text, ?) = 1'
      : ''
    const phraseParams = compiled !== undefined && compiled.phrases.length > 0
      ? [JSON.stringify(compiled.phrases)]
      : []

    const where = ['session_id = ?', eventWhere.sql, phrasePredicateSql].filter(Boolean).join(' AND ')
    const orderKey = isTerms
      ? 'bm25_score ASC, document_length ASC, time DESC, seq DESC'
      : 'match_count DESC, document_length ASC, time DESC, seq DESC'

    const bindings = [
      ...selectedDocumentsParams(request.query, compiled, persistenceBinding.service !== undefined),
      request.sessionId,
      ...eventWhere.params,
      ...phraseParams,
      request.limit + 1,
      offset,
    ]
    assertPortableBindingCount(bindings.length)
    return this._requireDb().prepare(`
      ${selected.sql},
      filtered AS (
        SELECT * FROM matched
        WHERE ${where}
      )
      SELECT *, 0 AS session_match_count FROM filtered
      ORDER BY ${orderKey}
      LIMIT ? OFFSET ?
    `).all(...bindings).map(toSearchRow)
  }

  private _targetObservation(
    sessionId: SessionId,
    persistenceBinding: PersistenceBinding,
  ): { header: SessionHeader; generation: string } {
    if (this._isDeletedOrDeleting(sessionId)) {
      throw new SessionQueryError(
        `session "${sessionId}" not found`,
        'SESSION_QUERY_SESSION_NOT_FOUND',
      )
    }
    const db = this._requireDb()
    const live = db.prepare(
      `SELECT
        id AS session_id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, origin, generation
      FROM temp.live_sessions
      WHERE id = ?`,
    ).get(sessionId)
    if (live !== undefined) {
      return { header: rowHeader(toHeaderRow(live)), generation: `live:${Number(live.generation)}` }
    }
    if (persistenceBinding.service !== undefined) {
      const persisted = db.prepare(
        `SELECT
          id AS session_id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset, origin, generation
        FROM persisted_sessions
        WHERE id = ?`,
      ).get(sessionId)
      if (persisted !== undefined) {
        return {
          header: rowHeader(toHeaderRow(persisted)),
          generation: `persisted:${this._persistenceEpoch}:${Number(persisted.generation)}`,
        }
      }
    }
    throw new SessionQueryError(
      `session "${sessionId}" not found`,
      'SESSION_QUERY_SESSION_NOT_FOUND',
    )
  }

  private _sessionHit(row: SearchRow, compiled: CompiledTermsQuery | undefined): SessionSearchHit {
    return {
      header: rowHeader(row),
      live: row.live === 1,
      persisted: row.persisted === 1,
      bestMatch: this._eventHit(row, compiled),
      matchCount: row.session_match_count,
    }
  }

  private _eventHit(row: SearchRow, compiled: CompiledTermsQuery | undefined): SessionEventSearchHit {
    const presented = compiled !== undefined
      ? extractSnippetAndRanges(row.content_text, compiled.runs, this.config.snippetChars, compiled.phrases)
      : extractMarkedSnippetAndRanges(row.content_text, this.config.snippetChars)
    return {
      sessionId: row.session_id as SessionId,
      seq: SessionSeq(row.seq),
      type: row.type as SessionEventSearchHit['type'],
      time: row.time,
      surface: row.surface as SessionEventSearchHit['surface'],
      snippet: presented.snippet,
      matchRanges: presented.matchRanges,
    }
  }

  private _requireDb(): DatabaseSync {
    /* v8 ignore next -- callers await `_ready`; this guards lifecycle misuse */
    if (this._db === undefined) throw indexClosed()
    return this._db
  }

  private _isClosed(): boolean {
    return this._closed
  }
}

function shouldIndexSessionEvent(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return true
  const data: { readonly source?: { readonly kind?: string } | null } = event.data
  const source = data.source
  if (typeof source === 'object' && source !== null && typeof source.kind === 'string') {
    return source.kind === 'user'
  }
  return true
}

function extractIndexedSessionEventText(event: SessionEvent): string {
  if (event.type !== 'assistant/message') {
    return extractSessionEventText(event)
  }
  const parts: string[] = []
  for (const block of event.data.message.content) {
    if (block.type === 'text') {
      const trimmed = block.text.trim()
      if (trimmed.length > 0) parts.push(trimmed)
    }
  }
  return parts.join('\n')
}

function splitAllowedIdFilters(
  filters: readonly SessionResultFilter[],
): { allowedIds: readonly string[] | undefined; remainingFilters: SessionResultFilter[] } {
  const hasLargeIdFilter = filters.some(
    filter => filter.kind === 'id' && filter.values.length > ALLOWED_SESSIONS_BATCH_SIZE,
  )
  if (!hasLargeIdFilter) {
    return { allowedIds: undefined, remainingFilters: [...filters] }
  }
  let allowedSet: Set<string> | undefined
  const remainingFilters: SessionResultFilter[] = []
  for (const filter of filters) {
    if (filter.kind !== 'id') {
      remainingFilters.push(filter)
      continue
    }
    if (allowedSet === undefined) {
      allowedSet = new Set(filter.values)
    } else {
      const next = new Set<string>()
      for (const id of filter.values) {
        if (allowedSet.has(id)) next.add(id)
      }
      allowedSet = next
    }
  }
  return {
    allowedIds: allowedSet === undefined ? undefined : [...allowedSet],
    remainingFilters,
  }
}

function populateSessionIdTable(
  db: DatabaseSync,
  table: 'temp.allowed_sessions' | 'temp.stale_persisted_sessions',
  sessionIds: readonly string[],
): void {
  const insert = db.prepare(`INSERT OR IGNORE INTO ${table} (session_id) VALUES (?)`)
  let began = false
  try {
    db.exec('BEGIN')
    began = true
    for (let i = 0; i < sessionIds.length; i += ALLOWED_SESSIONS_BATCH_SIZE) {
      const end = Math.min(sessionIds.length, i + ALLOWED_SESSIONS_BATCH_SIZE)
      for (let j = i; j < end; j += 1) {
        insert.run(sessionIds[j] ?? '')
      }
    }
    db.exec('COMMIT')
  } catch (error: unknown) {
    if (began) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Original failure remains actionable.
      }
    }
    throw error
  }
}

/**
 * Compute the session's latest activity timestamp from its header and events,
 * ignoring synthetic `session/end-seed` markers.
 * @param header - the session header providing the baseline creation timestamp.
 * @param events - the session events to scan for newer timestamps.
 * @returns the maximum timestamp across the header and non-seed events.
 */
function computeSessionUpdatedAt(header: SessionHeader, events: readonly SessionEvent[]): number {
  let updatedAt = header.createdAt
  for (const event of events) {
    if (event.type === 'session/end-seed') continue
    if (event.time > updatedAt) updatedAt = event.time
  }
  return updatedAt
}

/**
 * The header columns both session upserts bind, in the order their INSERT
 * lists them. The two statements differ only in what they append after these.
 * @param header - the session header being written.
 * @returns one bound value per header column.
 */
function headerBindings(
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset,
): (string | number | null)[] {
  return [
    header.id,
    header.version,
    header.createdAt,
    header.cwd ?? null,
    header.parentSession ?? null,
    header.isSeeded ? inheritedEventCount : null,
    header.delegationDepth ?? null,
    header.agentPreset ?? null,
    header.origin ?? null,
  ]
}

function selectedDocumentsSql(
  isTerms: boolean,
  joinAllowedSessions: boolean,
  deferText = false,
  excludeStalePersisted = false,
): { sql: string } {
  const persistedAllowedJoin = joinAllowedSessions
    ? 'INNER JOIN temp.allowed_sessions AS allowed_p ON allowed_p.session_id = pd.session_id'
    : ''
  const liveAllowedJoin = joinAllowedSessions
    ? 'INNER JOIN temp.allowed_sessions AS allowed_l ON allowed_l.session_id = ld.session_id'
    : ''
  const stalePersistedPredicate = excludeStalePersisted
    ? 'AND NOT EXISTS (SELECT 1 FROM temp.stale_persisted_sessions AS sp WHERE sp.session_id = pd.session_id)'
    : ''

  if (isTerms) {
    const persistedTextCol = deferText ? 'pd.rowid AS doc_rowid' : 'pd.text AS content_text'
    const liveTextCol = deferText ? 'ld.rowid AS doc_rowid' : 'ld.text AS content_text'
    return {
      sql: `WITH candidates AS (
        SELECT
          pd.session_id AS session_id,
          ps.version AS version,
          ps.created_at AS created_at,
          ps.updated_at AS session_updated_at,
          ps.cwd AS cwd,
          ps.parent_session AS parent_session,
          ps.seed_length AS seed_length,
          ps.delegation_depth AS delegation_depth,
          ps.agent_preset AS agent_preset,
          ps.origin AS origin,
          0 AS live,
          1 AS persisted,
          CAST(pd.seq AS INTEGER) AS seq,
          pd.type AS type,
          CAST(pd.time AS INTEGER) AS time,
          pd.surface AS surface,
          ${persistedTextCol},
          CAST(pd.codepoint_length AS INTEGER) AS document_length,
          bm25(persisted_docs) AS bm25_score
        FROM persisted_docs AS pd
        JOIN persisted_sessions AS ps ON ps.id = pd.session_id
        ${persistedAllowedJoin}
        WHERE persisted_docs MATCH ?
          AND ? = 1
          AND NOT EXISTS (SELECT 1 FROM temp.live_sessions AS ls WHERE ls.id = pd.session_id)
          ${stalePersistedPredicate}
        UNION ALL
        SELECT
          ld.session_id AS session_id,
          ls.version AS version,
          ls.created_at AS created_at,
          ls.updated_at AS session_updated_at,
          ls.cwd AS cwd,
          ls.parent_session AS parent_session,
          ls.seed_length AS seed_length,
          ls.delegation_depth AS delegation_depth,
          ls.agent_preset AS agent_preset,
          ls.origin AS origin,
          1 AS live,
          CASE WHEN ? = 1 THEN ls.persisted ELSE 0 END AS persisted,
          CAST(ld.seq AS INTEGER) AS seq,
          ld.type AS type,
          CAST(ld.time AS INTEGER) AS time,
          ld.surface AS surface,
          ${liveTextCol},
          CAST(ld.codepoint_length AS INTEGER) AS document_length,
          bm25(live_docs) AS bm25_score
        FROM temp.live_docs AS ld
        JOIN temp.live_sessions AS ls ON ls.id = ld.session_id
        ${liveAllowedJoin}
        WHERE live_docs MATCH ?
      ), matched AS (
        SELECT *, 1 AS match_count
        FROM candidates
      )`,
    }
  }

  return {
    sql: `WITH candidates AS (
      SELECT
        pd.session_id AS session_id,
        ps.version AS version,
        ps.created_at AS created_at,
        ps.updated_at AS session_updated_at,
        ps.cwd AS cwd,
        ps.parent_session AS parent_session,
        ps.seed_length AS seed_length,
        ps.delegation_depth AS delegation_depth,
        ps.agent_preset AS agent_preset,
        ps.origin AS origin,
        0 AS live,
        1 AS persisted,
        CAST(pd.seq AS INTEGER) AS seq,
        pd.type AS type,
        CAST(pd.time AS INTEGER) AS time,
        pd.surface AS surface,
        highlight(persisted_docs, 0, ?, ?) AS content_text,
        CAST(pd.codepoint_length AS INTEGER) AS document_length,
        0.0 AS bm25_score
      FROM persisted_docs AS pd
      JOIN persisted_sessions AS ps ON ps.id = pd.session_id
      ${persistedAllowedJoin}
      WHERE persisted_docs MATCH ?
        AND ? = 1
        AND NOT EXISTS (SELECT 1 FROM temp.live_sessions AS ls WHERE ls.id = pd.session_id)
        ${stalePersistedPredicate}
      UNION ALL
      SELECT
        ld.session_id AS session_id,
        ls.version AS version,
        ls.created_at AS created_at,
        ls.updated_at AS session_updated_at,
        ls.cwd AS cwd,
        ls.parent_session AS parent_session,
        ls.seed_length AS seed_length,
        ls.delegation_depth AS delegation_depth,
        ls.agent_preset AS agent_preset,
        ls.origin AS origin,
        1 AS live,
        CASE WHEN ? = 1 THEN ls.persisted ELSE 0 END AS persisted,
        CAST(ld.seq AS INTEGER) AS seq,
        ld.type AS type,
        CAST(ld.time AS INTEGER) AS time,
        ld.surface AS surface,
        highlight(live_docs, 0, ?, ?) AS content_text,
        CAST(ld.codepoint_length AS INTEGER) AS document_length,
        0.0 AS bm25_score
      FROM temp.live_docs AS ld
      JOIN temp.live_sessions AS ls ON ls.id = ld.session_id
      ${liveAllowedJoin}
      WHERE live_docs MATCH ?
    ), matched AS (
      SELECT *,
        (
          length(CAST(content_text AS BLOB))
          - length(CAST(replace(content_text, ?, '') AS BLOB))
        ) / ? AS match_count
      FROM candidates
    )`,
  }
}

function selectedDocumentsParams(
  query: string,
  compiled: CompiledTermsQuery | undefined,
  persistenceVisible: boolean,
): Array<string | number> {
  const visible = persistenceVisible ? 1 : 0
  if (compiled !== undefined) {
    return [
      compiled.matchExpression,
      visible,
      visible,
      compiled.matchExpression,
    ]
  }
  const expression = `text : ${quoteFtsData(query)}`
  return [
    FTS_HIGHLIGHT_START,
    FTS_HIGHLIGHT_END,
    expression,
    visible,
    visible,
    FTS_HIGHLIGHT_START,
    FTS_HIGHLIGHT_END,
    expression,
    FTS_HIGHLIGHT_START,
    Buffer.byteLength(FTS_HIGHLIGHT_START, 'utf8'),
  ]
}

function readIndexedPersistedRows(db: DatabaseSync): IndexedPersistedRow[] {
  return db.prepare('SELECT id, revision, generation FROM persisted_sessions').all().map(row => ({
    id: String(row.id),
    revision: String(row.revision),
    generation: Number(row.generation),
  }))
}

function readIndexedLiveRows(db: DatabaseSync): IndexedLiveRow[] {
  return db.prepare('SELECT id, fingerprint, persisted, generation FROM temp.live_sessions').all().map(row => ({
    id: String(row.id),
    fingerprint: String(row.fingerprint),
    persisted: Number(row.persisted),
    generation: Number(row.generation),
  }))
}

function toHeaderRow(row: Record<string, SQLOutputValue>): SessionHeaderRow {
  return {
    session_id: String(row.session_id),
    version: Number(row.version),
    created_at: Number(row.created_at),
    cwd: typeof row.cwd === 'string' ? row.cwd : null,
    parent_session: typeof row.parent_session === 'string' ? row.parent_session : null,
    seed_length: typeof row.seed_length === 'number' ? row.seed_length : null,
    delegation_depth: typeof row.delegation_depth === 'number' ? row.delegation_depth : null,
    agent_preset: typeof row.agent_preset === 'string' ? row.agent_preset : null,
    origin: typeof row.origin === 'string' ? row.origin : null,
  }
}

function toSearchRow(row: Record<string, SQLOutputValue>): SearchRow {
  return {
    ...toHeaderRow(row),
    live: Number(row.live),
    persisted: Number(row.persisted),
    seq: Number(row.seq),
    type: String(row.type),
    time: Number(row.time),
    surface: String(row.surface),
    content_text: String(row.content_text),
    match_count: Number(row.match_count),
    session_match_count: Number(row.session_match_count),
    document_length: Number(row.document_length),
    bm25_score: Number(row.bm25_score),
  }
}

function materializePersistenceSnapshots(
  snapshots: readonly SessionPersistenceSnapshot[],
  isDeleted: (id: SessionId) => boolean,
): Map<SessionId, ObservedPersistedSession> {
  if (!isRuntimeArray(snapshots)) throw new Error('persistence snapshots must be an array')
  const result = new Map<SessionId, ObservedPersistedSession>()
  for (const snapshot of snapshots) {
    if (typeof snapshot.revision !== 'string') {
      throw new Error('persistence snapshot revision must be a string')
    }
    const header = structuredClone(snapshot.header)
    if (result.has(header.id)) {
      throw new Error(`persistence listed duplicate session "${header.id}"`)
    }
    if (isDeleted(header.id)) continue
    result.set(header.id, { header, revision: snapshot.revision })
  }
  return result
}

function samePersistenceSnapshots(
  before: ReadonlyMap<SessionId, ObservedPersistedSession>,
  after: ReadonlyMap<SessionId, ObservedPersistedSession>,
): boolean {
  if (before.size !== after.size) return false
  for (const [id, first] of before) {
    const second = after.get(id)
    if (
      second === undefined
      || first.revision !== second.revision
      || !sameHeader(first.header, second.header)
    ) return false
  }
  return true
}

function sameSessionIds(
  before: ReadonlySet<SessionId>,
  after: ReadonlySet<SessionId>,
): boolean {
  if (before.size !== after.size) return false
  for (const id of before) {
    if (!after.has(id)) return false
  }
  return true
}

function sameHeader(a: SessionHeader, b: SessionHeader): boolean {
  return a.id === b.id
    && a.createdAt === b.createdAt
    && a.cwd === b.cwd
    && a.parentSession === b.parentSession
    && a.isSeeded === b.isSeeded
    && (a.delegationDepth ?? 0) === (b.delegationDepth ?? 0)
    && a.agentPreset === b.agentPreset
    && a.origin === b.origin
}

function rowHeader(row: SessionHeaderRow): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: row.session_id as SessionId,
    createdAt: row.created_at,
    ...row.cwd === null ? {} : { cwd: row.cwd },
    ...row.parent_session === null ? {} : { parentSession: row.parent_session as SessionId },
    isSeeded: row.seed_length !== null,
    ...row.delegation_depth === null ? {} : { delegationDepth: row.delegation_depth },
    ...row.agent_preset === null ? {} : { agentPreset: row.agent_preset },
    ...row.origin === null ? {} : { origin: row.origin as NonNullable<SessionHeader['origin']> },
  }
}

function page<Row, Item>(
  rows: readonly Row[],
  limit: number,
  convert: (row: Row) => Item,
  nextCursor: (offset: number) => SessionSearchCursorValue,
  offset: number,
): SessionSearchPage<Item> {
  const hasMore = rows.length > limit
  return {
    items: rows.slice(0, limit).map(convert),
    ...hasMore ? { nextCursor: nextCursor(offset + limit) } : {},
  }
}

function encodeCursor(payload: CursorPayload): SessionSearchCursorValue {
  return SessionSearchCursor(Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'))
}

function decodeCursor(
  cursor: SessionSearchCursorValue,
  instance: string,
  scope: CursorPayload['scope'],
  fingerprint: string,
  generation: string,
): number {
  let decoded: Partial<CursorPayload>
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorPayload>
  } catch (error: unknown) {
    throw invalidCursor(error)
  }
  if (
    decoded.version !== 1
    || decoded.instance !== instance
    || decoded.scope !== scope
    || decoded.fingerprint !== fingerprint
    || !Number.isSafeInteger(decoded.offset)
    || decoded.offset === undefined
    || decoded.offset < 0
  ) {
    throw invalidCursor(new Error('cursor does not belong to this normalized request'))
  }
  if (decoded.generation !== generation) {
    throw new SessionQueryError(
      'session-search cursor is stale because its relevant corpus changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
  }
  return decoded.offset
}

function invalidCursor(cause: unknown): SessionQueryError {
  return new SessionQueryError(
    'session-search cursor is invalid',
    'SESSION_QUERY_INVALID_CURSOR',
    { cause },
  )
}

function resolveConfig(ctx: Context, config: Config): ResolvedConfig {
  if (config.path !== undefined && (typeof config.path !== 'string' || config.path.trim().length === 0)) {
    throw invalidConfig('path must not be blank')
  }
  const launcherPath = ctx.get(SESSION_QUERY_SQLITE_PATH_KEY)
  if (launcherPath !== undefined && (typeof launcherPath !== 'string' || launcherPath.trim().length === 0)) {
    throw invalidConfig('path must not be blank')
  }
  const resolved: ResolvedConfig = {
    path: launcherPath ?? config.path ?? ':memory:',
    openAt: config.openAt ?? 'startup',
    journalMode: config.journalMode ?? 'wal',
    defaultLimit: config.defaultLimit ?? SESSION_QUERY_SQLITE_DEFAULT_LIMIT,
    maxLimit: config.maxLimit ?? SESSION_QUERY_SQLITE_MAX_LIMIT,
    snippetChars: config.snippetChars ?? SESSION_QUERY_SQLITE_SNIPPET_CHARS,
    readWindowMax: config.readWindowMax ?? SESSION_QUERY_READ_WINDOW_MAX,
    persistedReadConcurrency: config.persistedReadConcurrency
      ?? SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
    preparedSessionCacheSize: config.preparedSessionCacheSize
      ?? SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  }
  const openPhases: readonly string[] = ['startup', 'first-search', 'never']
  if (!openPhases.includes(resolved.openAt)) throw invalidConfig('openAt is not supported')
  assertPageLimit('defaultLimit', resolved.defaultLimit)
  assertPageLimit('maxLimit', resolved.maxLimit)
  assertPositiveInteger('snippetChars', resolved.snippetChars)
  if (!Number.isInteger(resolved.readWindowMax) || resolved.readWindowMax < 0) {
    throw invalidConfig('readWindowMax must be a non-negative integer')
  }
  if (
    !Number.isSafeInteger(resolved.persistedReadConcurrency)
    || resolved.persistedReadConcurrency < 1
  ) {
    throw invalidConfig('persistedReadConcurrency must be a positive safe integer')
  }
  if (
    !Number.isSafeInteger(resolved.preparedSessionCacheSize)
    || resolved.preparedSessionCacheSize < 1
  ) {
    throw invalidConfig('preparedSessionCacheSize must be a positive safe integer')
  }
  if (resolved.defaultLimit > resolved.maxLimit) {
    throw invalidConfig('defaultLimit must be less than or equal to maxLimit')
  }
  const journalModes: readonly string[] = ['wal', 'delete', 'truncate', 'persist']
  if (!journalModes.includes(resolved.journalMode)) throw invalidConfig('journalMode is not supported')
  return resolved
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw invalidConfig(`${name} must be a positive integer`)
}

function assertPageLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > SQLITE_MAX_PAGE_LIMIT) {
    throw invalidConfig(`${name} must be an integer between 1 and ${SQLITE_MAX_PAGE_LIMIT}`)
  }
}

function invalidConfig(detail: string): SessionQueryError {
  return new SessionQueryError(
    `session-search SQLite config: ${detail}`,
    'SESSION_QUERY_INVALID_CONFIG',
  )
}

function indexClosed(): SessionQueryError {
  return new SessionQueryError('session-search SQLite index is closed', 'SESSION_QUERY_INDEX_FAILED')
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED')
  }
}

function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(asError(error))
      },
    )
  })
}

function isAbort(error: unknown): boolean {
  return error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED'
}

function asError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error('session-search dependency rejected with a non-Error value', { cause: error })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}

function isRuntimeArray(value: unknown): boolean {
  return Array.isArray(value)
}

export default SqliteSessionQueryEngine
