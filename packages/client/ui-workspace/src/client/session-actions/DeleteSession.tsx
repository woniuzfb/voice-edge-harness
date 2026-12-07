/**
 * The delete confirmation dialog registered in `shell.overlay`: displays
 * linked subagent cascade count, active-work blocking guidance, and a
 * retryable failure list when cascade deletion stops partway through.
 */
import { useMemo, useState } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceDeleteSessionValue } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  SessionDeleteDialogInjected, SessionDeleteDialogProps, SessionDeleteTarget,
} from '../contract/slots.ts'
import browserCss from '../rows/WorkspaceBrowser.module.css'

/** Collect deduplicated `origin === 'subagent'` descendant ids for a root Session. */
function collectSubagentDescendants(list: SessionListState, rootId: SessionId): SessionId[] {
  const seen = new Set<SessionId>()
  const queue: SessionId[] = [rootId]
  while (queue.length > 0) {
    const parentId = queue.shift()
    if (parentId === undefined) continue
    const catalog = list.projectionsBySession[parentId]?.values.subagentCatalog ?? []
    for (const child of catalog) {
      if (child.id === rootId || seen.has(child.id)) continue
      seen.add(child.id)
      queue.push(child.id)
    }
    for (const id of list.ids) {
      const summary = list.byId[id]
      if (summary === undefined || summary.origin !== 'subagent') continue
      if (summary.parentId !== parentId || id === rootId || seen.has(id)) continue
      seen.add(id)
      queue.push(id)
    }
  }
  return [...seen]
}

/** Check whether the target Session or any linked subagent descendant is actively running. */
function hasActiveWork(
  list: SessionListState,
  statuses: SessionStatusSnapshot,
  rootId: SessionId,
  descendants: readonly SessionId[],
): boolean {
  const isRunning = (id: SessionId): boolean =>
    (statuses.get(id)?.running ?? list.byId[id]?.running) === true
  if (isRunning(rootId)) return true
  return descendants.some(isRunning)
}

/**
 * The `shell.overlay` entry: nothing while no delete is requested, otherwise
 * one dialog per request (keyed by the Session). Confirming permanently
 * deletes the session log; cancelling leaves the session as it was.
 * @param props - the request hook, its settlement, the delete hop, and the locale seat.
 * @returns the open dialog, or null.
 */
export function SessionDeleteConfirmDialog({
  useDeleteRequest, useSessions, useSessionStatus, settleSessionDelete, deleteSession, t,
}: SessionDeleteDialogProps) {
  const request = useDeleteRequest(pending => pending)
  const list = useSessions(state => state)
  const statuses = useSessionStatus(state => state)
  if (request === null) return null
  return (
    <DeleteConfirmForm
      key={request.sessionId}
      request={request}
      list={list}
      statuses={statuses}
      deleteSession={deleteSession}
      onSettle={settleSessionDelete}
      t={t}
    />
  )
}

/** One request's dialog: in-flight, partial-failure, and error state die with it. */
function DeleteConfirmForm({ request, list, statuses, deleteSession, onSettle, t }: {
  request: SessionDeleteTarget
  list: SessionListState
  statuses: SessionStatusSnapshot
  deleteSession: SessionDeleteDialogInjected['deleteSession']
  onSettle: () => void
  t: SessionDeleteDialogProps['t']
}) {
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [partialFailure, setPartialFailure] = useState<WorkspaceDeleteSessionValue | null>(null)

  const descendants = useMemo(
    () => collectSubagentDescendants(list, request.sessionId),
    [list, request.sessionId],
  )
  const runningBlocked = useMemo(
    () => hasActiveWork(list, statuses, request.sessionId, descendants),
    [list, statuses, request.sessionId, descendants],
  )

  const close = () => {
    if (deleting) return
    onSettle()
  }
  const confirm = () => {
    if (deleting || runningBlocked) return
    setDeleting(true)
    setError(null)
    deleteSession(request.sessionId).then((result) => {
      setDeleting(false)
      if (result !== undefined && !result.deleted) {
        setPartialFailure(result)
        return
      }
      setPartialFailure(null)
      onSettle()
    }).catch((reason: unknown) => {
      setDeleting(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }

  const remainingIds: readonly SessionId[] = partialFailure === null
    ? []
    : (partialFailure.remainingIds !== undefined && partialFailure.remainingIds.length > 0
      ? partialFailure.remainingIds
      : partialFailure.failed === undefined ? [] : [partialFailure.failed.sessionId])

  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={t('delete.session.title')}
      description={t('delete.session.desc', { name: request.displayTitle || t('session.new') })}
      footer={(
        <>
          <Button variant="outline" disabled={deleting} onClick={close}>{t('cancel')}</Button>
          <Button
            variant="outline"
            className={browserCss.deleteAction}
            disabled={deleting || runningBlocked}
            onClick={confirm}
          >
            {partialFailure !== null ? t('delete.session.retry') : t('menu.deleteSession')}
          </Button>
        </>
      )}
    >
      {descendants.length > 0 && (
        <div className={browserCss.deleteCascadeNote}>
          {t('delete.session.cascade', { n: descendants.length })}
        </div>
      )}
      {runningBlocked && (
        <div className={browserCss.renameError} role="alert">
          {t('delete.session.runningBlocked')}
        </div>
      )}
      {partialFailure !== null && (
        <div className={browserCss.deletePartialBox} role="alert">
          <div>{t('delete.session.partialTitle')}</div>
          {partialFailure.failed?.message !== undefined && (
            <div className={browserCss.renameError}>{partialFailure.failed.message}</div>
          )}
          {remainingIds.length > 0 && (
            <ul className={browserCss.deletePartialList}>
              {remainingIds.map((id) => {
                const label = list.byId[id]?.displayTitle ?? id
                return <li key={id}>{label}</li>
              })}
            </ul>
          )}
        </div>
      )}
      {deleting && <div className={browserCss.deleteStatus} role="status">{t('delete.session.pending')}</div>}
      {error !== null && <div className={browserCss.renameError} role="alert">{error}</div>}
    </Modal>
  )
}
