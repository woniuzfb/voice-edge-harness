/**
 * Persistent VE workflow session role tracking (`ve/role-assigned`), host-only
 * `veRole` session projection with isolated fallback projection and `WeakMap`
 * fallback, and three-role System Prompt redline builders.
 *
 * @module @deepseek-ai/dsh-command-ve/session-role
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { z, type ZodType } from 'zod'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Persistent VE workflow role assignment recorded on the session log. */
    've/role-assigned': {
      /** Assigned VE workflow role (`foreman`, `audit-lead`, or `impl-lead`). */
      readonly role: 'foreman' | 'audit-lead' | 'impl-lead'
      /** Optional associated draft identifier. */
      readonly draftId?: string
      /** ISO-8601 timestamp when the role was assigned. */
      readonly assignedAt: string
    }
  }
}

/** Persistent VE workflow role bound to a session. */
export type VeSessionRole = 'foreman' | 'audit-lead' | 'impl-lead'

/** Projected VE workflow role state for a session. */
export interface VeSessionRoleState {
  /** Active VE role bound to this session, or `null` when unassigned. */
  readonly role: VeSessionRole | null
  /** Optional draft identifier associated with the role assignment. */
  readonly draftId?: string | undefined
  /** Optional ISO-8601 timestamp of the latest role assignment. */
  readonly assignedAt?: string | undefined
}

/** Initial unassigned VE session role state. */
export const EMPTY_VE_SESSION_ROLE_STATE: VeSessionRoleState = Object.freeze({ role: null })

/** Zod schema validating persisted `veRole` projection checkpoints. */
export const veSessionRoleStateSchema: ZodType<VeSessionRoleState> = z.object({
  role: z.enum(['foreman', 'audit-lead', 'impl-lead']).nullable(),
  draftId: z.string().min(1).optional(),
  assignedAt: z.string().min(1).optional(),
}).strict()

/**
 * Pure synchronous reducer folding a single session event into `VeSessionRoleState`.
 *
 * Returns the exact previous state reference (`Object.is`) for all unrelated events.
 *
 * @param state - Prior projected role state.
 * @param event - Next committed session event.
 * @returns Updated role state or the unchanged prior reference.
 */
export function applyVeSessionRoleEvent(
  state: VeSessionRoleState,
  event: SessionEvent,
): VeSessionRoleState {
  if (event.type !== 've/role-assigned') {
    return state
  }
  return {
    role: event.data.role,
    ...(event.data.draftId !== undefined ? { draftId: event.data.draftId } : {}),
    assignedAt: event.data.assignedAt,
  }
}

/** Host-only `sessionProjections` unit tracking the active VE workflow role per session. */
export const veRoleProjectionDefinition: ProjectionDefinition<'veRole', VeSessionRoleState> = {
  key: 'veRole',
  stateVersion: 1,
  stateSchema: veSessionRoleStateSchema,
  init: () => EMPTY_VE_SESSION_ROLE_STATE,
  apply: applyVeSessionRoleEvent,
}

const fallbackRoleStates = new WeakMap<object, VeSessionRoleState>()
const contextProjectionHandles = new WeakMap<Context, ProjectionHandle<VeSessionRoleState>>()
const fallbackProjectionHandles = new WeakMap<Context, ProjectionHandle<VeSessionRoleState>>()

function bindContextHandle(
  store: WeakMap<Context, ProjectionHandle<VeSessionRoleState>>,
  ctx: Context,
  handle: ProjectionHandle<VeSessionRoleState>,
): () => void {
  const root = ctx.root !== ctx ? ctx.root : undefined
  store.set(ctx, handle)
  if (root !== undefined) {
    store.set(root, handle)
  }
  return () => {
    if (store.get(ctx) === handle) {
      store.delete(ctx)
    }
    if (root !== undefined && store.get(root) === handle) {
      store.delete(root)
    }
  }
}

/**
 * Bind an active host `veRole` projection handle to a Cordis plugin context.
 *
 * @param ctx - Plugin context where `command-ve` is mounted.
 * @param handle - Registered `veRole` projection handle.
 * @returns Disposer detaching the handle if still bound to `ctx`.
 */
export function registerVeRoleProjectionHandle(
  ctx: Context,
  handle: ProjectionHandle<VeSessionRoleState>,
): () => void {
  return bindContextHandle(contextProjectionHandles, ctx, handle)
}

/**
 * Bind an isolated fallback `veRole` projection handle to a Cordis plugin context
 * for minimal hosts that do not mount `sessionProjections`.
 *
 * @param ctx - Plugin context where `command-ve` is mounted.
 * @param handle - Registered fallback `veRole` projection handle.
 * @returns Disposer detaching the fallback handle if still bound to `ctx`.
 */
export function registerFallbackVeRoleProjectionHandle(
  ctx: Context,
  handle: ProjectionHandle<VeSessionRoleState>,
): () => void {
  return bindContextHandle(fallbackProjectionHandles, ctx, handle)
}

/**
 * Read the fallback `WeakMap`-tracked VE role state for a session when neither
 * a host nor fallback projection handle is available.
 *
 * @param session - Target session object.
 * @returns Latest tracked role state or `{ role: null }`.
 */
export function getFallbackVeSessionRoleState(session: object): VeSessionRoleState {
  return fallbackRoleStates.get(session) ?? EMPTY_VE_SESSION_ROLE_STATE
}

/**
 * Fold a committed `session/event` into the module-level `WeakMap` fallback store.
 *
 * @param session - Target session object.
 * @param event - Committed session event.
 * @returns Resulting role state after applying `event`.
 */
export function recordFallbackVeSessionRoleEvent(
  session: object,
  event: SessionEvent,
): VeSessionRoleState {
  const previous = getFallbackVeSessionRoleState(session)
  const next = applyVeSessionRoleEvent(previous, event)
  if (!Object.is(next, previous)) {
    fallbackRoleStates.set(session, next)
  }
  return next
}

/**
 * Read the current VE role state for `session`, preferring the host
 * `sessionProjections` handle on `ctx`, then the isolated fallback projection
 * handle on `ctx`, and finally the module-level `WeakMap` fallback store.
 *
 * @param ctx - Active Cordis context (if available).
 * @param session - Target session.
 * @returns Current projected `VeSessionRoleState`.
 */
export function getVeSessionRoleState(
  ctx: Context | undefined,
  session: Session,
): VeSessionRoleState {
  if (ctx !== undefined) {
    const hostHandle = contextProjectionHandles.get(ctx)
    if (hostHandle !== undefined) {
      return hostHandle.stateOf(session)
    }
    const fallbackHandle = fallbackProjectionHandles.get(ctx)
    if (fallbackHandle !== undefined) {
      return fallbackHandle.stateOf(session)
    }
  }
  return getFallbackVeSessionRoleState(session)
}

/**
 * Persist a `ve/role-assigned` log event on `session` and synchronize the
 * module-level `WeakMap` fallback state.
 *
 * @param session - Target session to tag with a VE workflow role.
 * @param role - Role to assign (`foreman`, `audit-lead`, or `impl-lead`).
 * @param draftId - Optional associated draft identifier.
 * @param now - Optional timestamp override for deterministic tests.
 * @returns The newly assigned `VeSessionRoleState`.
 */
export function assignVeSessionRole(
  session: Session,
  role: VeSessionRole,
  draftId?: string,
  now: Date = new Date(),
): VeSessionRoleState {
  const assignedAt = now.toISOString()
  const payload = {
    role,
    ...(draftId !== undefined ? { draftId } : {}),
    assignedAt,
  }
  session.append('ve/role-assigned', payload)
  const nextState: VeSessionRoleState = payload
  fallbackRoleStates.set(session, nextState)
  return nextState
}

const VE_ROLE_SYSTEM_PROMPT_SECTIONS: Readonly<Record<VeSessionRole, string>> = {
  foreman: [
    '[VE Foreman Runtime Redlines]',
    '- Read-only scoping & drafting only: inspect repository code solely to define boundaries, write whitelists, and acceptance contracts.',
    '- Foreman is strictly read-only on production source, tests, and non-VE repository files across all turns.',
    '- NEVER modify production source or test code, and NEVER run tests or reproduction commands.',
    '- NEVER diagnose root causes on behalf of the Team Lead, prescribe code implementations or fix plans, or spawn/start Team Lead.',
    '- NEVER write directly to `.memory/prompt/`, global `~/.veh/ve/`, or `CONSTITUTION.md`, and NEVER run Git write operations.',
    '- NEVER overwrite existing `versions/vNNN.md` in place; increment to `versions/v(NNN+1).md` and run read-only `ve_check_draft` before replying.',
    '- Curate Layer 1 `.memory/ve/03-lessons.md` (archiving obsolete items to `ARCHIVE.md`), keep Layer 2 `.memory/ve/roles/foreman/lessons.md` within 4 KiB (archiving to `roles/foreman/ARCHIVE.md`), remind the user to run `/ve review` whenever `pending_global_backprop.jsonl` has unreviewed proposals, and NEVER edit other roles\' Layer 2 lessons.',
    '- At every handoff or closure, present copy-pasteable next executable commands in fenced code blocks with explicit session ownership (`[Current session]` / `[Separate new session]`), explicitly expanding both `/ve run audit <draft_id>` and `/ve run audit <draft_id> --read-only` (no optional bracket placeholders).',
  ].join('\n'),
  'audit-lead': [
    '[VE Audit Team Lead Runtime Redlines]',
    '- Audit only (anti-recursion): NEVER execute the audited task or implement fixes in production source or test files.',
    '- NEVER modify production source/tests, `.memory/prompt/`, global `~/.veh/ve/`, `CONSTITUTION.md`, or `.memory/ve/pending_global_backprop.jsonl`.',
    '- Write ONLY to whitelisted draft review outputs (`.memory/foreman/drafts/<draft_id>/reviews/`, plus mutable draft versions/state when not `--read-only`), Layer 2 `.memory/ve/roles/audit-lead/`, and Layer 1 `.memory/ve/03-lessons.md` (with pre-write backup to `.memory/ve/history/`).',
    '- Strictly enforce 2-reviewer swapped-focus blind review, cross-examination, original-2-reviewer re-review, and zero-prior-findings Fresh-Pair 0 P0/P1/P2 closure; NEVER overreach into other roles\' Layer 2 lessons.',
    '- Honor `--max-rounds N` as the absolute dual-review round cap (never run round `N+1`; `N=1` forbids Fresh-Pair, `N>=2` requires Fresh-Pair after any defect, `N>=3` stops immediately once Fresh-Pair reaches 0 P0/P1/P2). In default revisable mode, NEVER hand back `FIX_BEFORE_FREEZE` while `round < max_rounds` unless escalating `max_rounds_reached` (at `round === max_rounds`), `human_architecture_decision`, `basis_stale`, or `oscillation`.',
    '- NEVER overwrite immutable `versions/vNNN.md` or completed historical `reviews/*.json`; run read-only `ve_check_draft` after each draft update and before final closure.',
    '- Apply Layer 2 `.memory/ve/roles/audit-lead/lessons.md` on startup (read full file if truncated); before closure, append cross-role defect lessons to Layer 1 `.memory/ve/03-lessons.md` and keep Layer 2 `.memory/ve/roles/audit-lead/lessons.md` within 4 KiB (archiving older items to `roles/audit-lead/ARCHIVE.md`).',
    '- At every closure or escalation, output copy-pasteable next executable commands in fenced code blocks with explicit session ownership (no optional bracket placeholders).',
  ].join('\n'),
  'impl-lead': [
    '[VE Implementation Team Lead Runtime Redlines]',
    '- Permanently read-only on production source and test files (no authorization exception).',
    '- Only scoped Worker subagents may edit production source and test files within the frozen write whitelist.',
    '- Stage 3 whitelist diff audit and independent dual review are mandatory and non-waivable.',
    '- Never self-diagnose rework root causes; interrogate the original reviewers first before dispatching rework.',
    '- NEVER modify global `~/.veh/ve/`, `CONSTITUTION.md`, or run unauthorized Git write operations.',
    '- Before advancing past each workflow stage, update `manifest.json` (`stage_gates` and `dual_reviews` with swapped-focus or verified Fail-Closed small-scope evidence) and pass read-only `ve_check_artifacts(run_id, stage)`; NEVER fabricate small-scope exemptions or skip swapped-focus blind review.',
    '- NEVER overwrite frozen snapshots (`02_team_pre_pass.md`, `03_team_final_pass.md`, `05_fusion_c_pass.md`, `06_finalize.md`); post-finalize rework uses incremental `07_post_finalize_rework_r<k>.md` and chained `attempt_id`.',
    '- Apply Layer 2 `.memory/ve/roles/impl-lead/lessons.md` after Stage 0.0 Preflight (read full file if truncated); in Stage 6A and post-finalize rework, back up and append cross-role lessons to Layer 1 `.memory/ve/03-lessons.md`, update `03-lessons.stats.json`, keep Layer 2 `.memory/ve/roles/impl-lead/lessons.md` within 4 KiB (archiving to `roles/impl-lead/ARCHIVE.md`), and NEVER write new proposals to `.memory/ve/pending_global_backprop.jsonl` (keep `new_proposal_ids: []`).',
    '- At Stage 6B or post-finalize rework closure, output copy-pasteable next executable commands in fenced code blocks with explicit session ownership (including `/ve review` when candidate proposals exist).',
  ].join('\n'),
}

/**
 * Build the compact System Prompt runtime redline section for a bound VE role.
 *
 * @param role - Active VE session role (`foreman`, `audit-lead`, or `impl-lead`).
 * @returns Static role-specific System Prompt section text.
 */
export function buildVeRoleSystemPromptSection(role: VeSessionRole): string {
  return VE_ROLE_SYSTEM_PROMPT_SECTIONS[role]
}
