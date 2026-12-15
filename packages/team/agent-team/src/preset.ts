/** Session preset resolution with an isolated fallback projection when agentPresets is absent. */

import { Context, type FiberState } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry, {
  type ProjectionDefinition,
  type ProjectionHandle,
} from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

/** Minimal structural shape for optional `@deepseek-ai/dsh-agent-preset-registry`. */
interface MinimalAgentPresetsService {
  presetForSession?(session: Session): string | null
}

function isMinimalAgentPresetsService(value: unknown): value is MinimalAgentPresetsService {
  return typeof value === 'object'
    && value !== null
    && (!('presetForSession' in value) || typeof value.presetForSession === 'function')
}

function readSelectedAgentPreset(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || !('agentPreset' in data)) return undefined
  return typeof data.agentPreset === 'string' ? data.agentPreset : undefined
}

const agentPresetSchema = z.union([z.string(), z.null()])

/** Pure host-only projection folding `header.agentPreset` and `agent-preset/selected` events. */
const agentPresetFallbackProjection: ProjectionDefinition<'agentTeam:agentPresetFallback', string | null> = {
  key: 'agentTeam:agentPresetFallback',
  stateVersion: 1,
  stateSchema: agentPresetSchema,
  init: header => header.agentPreset ?? null,
  apply: (state: string | null, event: SessionEvent): string | null => {
    const eventType: string = event.type
    if (eventType !== 'agent-preset/selected') return state
    return readSelectedAgentPreset(event.data) ?? state
  },
}

const FIBER_STATE_LOADING: FiberState.LOADING = 1
const FIBER_STATE_ACTIVE: FiberState.ACTIVE = 2

function isFiberLoadingOrActive(state: FiberState): boolean {
  return state === FIBER_STATE_LOADING || state === FIBER_STATE_ACTIVE
}

/**
 * Non-enumerable symbol stamped onto a `TeamService` instance so any Cordis
 * per-context Service proxy resolves to the same identity token in `teamPresetHandles`.
 */
const TEAM_SERVICE_TOKEN = Symbol('agentTeam:presetHandleToken')

/** Isolated fallback projection handles keyed by `TeamService` identity token to avoid cross-instance collisions. */
const teamPresetHandles = new WeakMap<object, ProjectionHandle<string | null>>()

/**
 * Create an isolated fallback `agentPreset` projection handle owned by `ctx`.
 * Disposes its private Cordis context automatically when `ctx` disposes.
 * @param ctx - Active Cordis plugin context.
 * @returns The registered fallback projection handle, or `undefined` if `ctx` disposed mid-init.
 */
export async function createFallbackPresetHandle(
  ctx: Context,
): Promise<ProjectionHandle<string | null> | undefined> {
  const privateCtx = new Context()
  ctx.effect(() => () => privateCtx.fiber.dispose())
  const registry = new SessionProjectionRegistry(privateCtx)
  try {
    return await registry.register(agentPresetFallbackProjection)
  } catch (error) {
    if (isFiberLoadingOrActive(ctx.fiber.state)) throw error
    return undefined
  }
}

/**
 * Bind a fallback `agentPreset` projection handle to a `TeamService` instance.
 * @param service - Owning `TeamService` instance.
 * @param handle - Isolated fallback projection handle.
 * @returns Disposer detaching the handle if still bound to `service`.
 */
export function registerTeamPresetHandle(
  service: object,
  handle: ProjectionHandle<string | null>,
): () => void {
  const token = {}
  Object.defineProperty(service, TEAM_SERVICE_TOKEN, {
    value: token,
    configurable: true,
    enumerable: false,
    writable: true,
  })
  teamPresetHandles.set(token, handle)
  return () => {
    if (teamPresetHandles.get(token) === handle) {
      teamPresetHandles.delete(token)
      if (Reflect.get(service, TEAM_SERVICE_TOKEN) === token) {
        Reflect.deleteProperty(service, TEAM_SERVICE_TOKEN)
      }
    }
  }
}

/**
 * Resolve the active preset id for a Session.
 *
 * Priority:
 * 1. Optional authoritative `agentPresets.presetForSession(session)` (`null` does not fall through).
 * 2. Current scope's `TeamService` isolated fallback projection handle (folds seed + live events).
 * 3. `session.header.agentPreset` when neither service nor fallback handle is available.
 *
 * @param ctx - Active Cordis context.
 * @param session - Target Session.
 * @returns The active preset id, or `undefined` when none is set.
 */
export function resolveSessionAgentPreset(ctx: Context, session: Session): string | undefined {
  const raw: unknown = ctx.get('agentPresets')
  if (isMinimalAgentPresetsService(raw) && typeof raw.presetForSession === 'function') {
    return raw.presetForSession(session) ?? undefined
  }
  const teamService: unknown = ctx.get('agentTeams')
  if (typeof teamService === 'object' && teamService !== null) {
    const token: unknown = Reflect.get(teamService, TEAM_SERVICE_TOKEN)
    if (typeof token === 'object' && token !== null) {
      const fallbackHandle = teamPresetHandles.get(token)
      if (fallbackHandle !== undefined) {
        return fallbackHandle.stateOf(session) ?? undefined
      }
    }
  }
  return session.header.agentPreset
}
