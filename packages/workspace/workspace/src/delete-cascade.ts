/**
 * Pure helpers for collecting `origin === 'subagent'` descendant trees in
 * post-order (leaf-to-root) for durable cascade deletion. Ordinary user forks
 * (`origin !== 'subagent'`) are strictly excluded.
 * @module @deepseek-ai/dsh-workspace/src/delete-cascade
 */

import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'

/** Build a parent-to-direct-subagent-children adjacency map from headers. */
function buildSubagentChildrenMap(headers: readonly SessionHeader[]): Map<SessionId, SessionId[]> {
  const childrenByParent = new Map<SessionId, SessionId[]>()
  for (const header of headers) {
    if (header.origin !== 'subagent' || header.parentSession === undefined) continue
    let list = childrenByParent.get(header.parentSession)
    if (list === undefined) {
      list = []
      childrenByParent.set(header.parentSession, list)
    }
    if (!list.includes(header.id)) list.push(header.id)
  }
  return childrenByParent
}

/**
 * Collect `rootId` and all reachable `origin === 'subagent'` descendants in
 * post-order (deepest leaves first, `rootId` last), with cycle protection.
 * @param rootId - The root session being deleted.
 * @param headers - Merged live and persisted session headers.
 * @returns post-order list of session ids ending with `rootId`.
 */
export function collectSubagentPostOrder(
  rootId: SessionId,
  headers: readonly SessionHeader[],
): SessionId[] {
  const childrenByParent = buildSubagentChildrenMap(headers)
  const visited = new Set<SessionId>()
  const postOrder: SessionId[] = []

  const visit = (id: SessionId): void => {
    if (visited.has(id)) return
    visited.add(id)
    const children = childrenByParent.get(id)
    if (children !== undefined) {
      for (const childId of children) visit(childId)
    }
    postOrder.push(id)
  }

  visit(rootId)
  return postOrder
}

/**
 * Collect newly discovered `origin === 'subagent'` descendants beneath any
 * session in `roots`, excluding already-known ids in `exclude`, in post-order.
 * @param roots - Parent/ancestor session ids to scan beneath.
 * @param headers - Merged live and persisted session headers.
 * @param exclude - Session ids already collected or deleted.
 * @returns post-order list of newly discovered descendant session ids.
 */
export function collectNewSubagentDescendants(
  roots: readonly SessionId[],
  headers: readonly SessionHeader[],
  exclude: ReadonlySet<SessionId>,
): SessionId[] {
  const childrenByParent = buildSubagentChildrenMap(headers)
  const visited = new Set<SessionId>(exclude)
  const discovered: SessionId[] = []

  const visitDescendant = (id: SessionId): void => {
    if (visited.has(id)) return
    visited.add(id)
    const children = childrenByParent.get(id)
    if (children !== undefined) {
      for (const childId of children) visitDescendant(childId)
    }
    discovered.push(id)
  }

  for (const root of roots) {
    const children = childrenByParent.get(root)
    if (children === undefined) continue
    for (const childId of children) visitDescendant(childId)
  }

  return discovered
}

/**
 * Derive a stable machine-readable error code for a delete failure.
 * @param error - The thrown failure.
 * @returns a stable error code string.
 */
export function classifyDeleteErrorCode(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'WorkspaceLiveSessionError') return 'workspace/session-live'
    if (error.name === 'SessionAlreadyOwnedError') return 'session/already-owned'
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'workspace/delete-drain-timeout'
  }
  return 'workspace/delete-failed'
}
