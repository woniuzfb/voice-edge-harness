/**
 * Human-facing `/ve` slash command plugin for durable foreman drafts, external
 * prompt audits, and cross-repository backpropagation workflows.
 *
 * @module @deepseek-ai/dsh-command-ve
 */

import { Context, type FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry, {
  type ProjectionDefinition,
  type ProjectionHandle,
} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { checkRepoArtifacts, formatRepoArtifactsReport } from './artifacts.ts'
import { resolveRepoRoot } from './broker.ts'
import { checkDraftGates } from './drafts.ts'
import { executeVeCommand, formatDraftGateCheckResult } from './handler.ts'
import { installImplReworkReminder } from './impl-rework-reminder.ts'
import { WORKFLOW_STAGE_IDS } from './schemas.ts'
import { promoteAgreedRoleLessons } from './seeds.ts'
import {
  buildVeRoleSystemPromptSection,
  getVeSessionRoleState,
  recordFallbackVeSessionRoleEvent,
  registerFallbackVeRoleProjectionHandle,
  registerVeRoleProjectionHandle,
  veRoleProjectionDefinition,
} from './session-role.ts'
import { installSubagentFailureReminder } from './subagent-failure-reminder.ts'
import type { DraftGateCheckResult, RepoArtifactsCheckResult, WorkflowStageId } from './types.ts'

/** Cordis plugin name for `@deepseek-ai/dsh-command-ve`. */
export const name = 'command-ve'

/** Required Cordis service dependencies. */
export const inject = ['commands']

/** Plugin configuration schema (currently empty). */
export const Config = Schema.object({})

/** Minimal structural shape for optional `@deepseek-ai/dsh-tools` registration. */
interface MinimalToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): { type: 'text'; text: string }[]
  }
  isConcurrencySafe?(args: unknown): boolean
  execute(args: unknown, exec?: unknown): Promise<unknown>
}

interface MinimalToolsRegisterOptions {
  readonly when?: (context: { readonly agent?: { readonly session?: Session } }) => boolean | Promise<boolean>
}

interface MinimalToolsService {
  register(definition: MinimalToolDefinition, options?: MinimalToolsRegisterOptions): () => void
}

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

const agentPresetFallbackProjection: ProjectionDefinition<'commandVe:agentPresetFallback', string | null> = {
  key: 'commandVe:agentPresetFallback',
  stateVersion: 1,
  stateSchema: z.union([z.string(), z.null()]),
  init: header => header.agentPreset ?? null,
  apply: (state: string | null, event: SessionEvent): string | null => {
    const eventType: string = event.type
    if (eventType !== 'agent-preset/selected') return state
    return readSelectedAgentPreset(event.data) ?? state
  },
}

/** Resolve the active preset id for a Session from authoritative agentPresets, fallback projection, or header. */
function resolveCurrentPreset(
  ctx: Context,
  session: Session,
  fallbackHandle: ProjectionHandle<string | null> | undefined,
): string | undefined {
  const raw: unknown = ctx.get('agentPresets')
  if (isMinimalAgentPresetsService(raw) && typeof raw.presetForSession === 'function') {
    return raw.presetForSession(session) ?? undefined
  }
  if (fallbackHandle !== undefined) {
    return fallbackHandle.stateOf(session) ?? undefined
  }
  return session.header.agentPreset
}

interface MinimalWorkingDirectoryService {
  get?(session: unknown): string
  current?(): string
  readonly defaultDirectory?: string
}

/** Resolve the working directory for `ve_check_draft` without mutating state. */
function resolveToolCwd(
  inner: Context,
  explicitCwd: string | undefined,
  exec: unknown,
): string {
  if (explicitCwd !== undefined && explicitCwd.length > 0) {
    return explicitCwd
  }

  const execRecord = typeof exec === 'object' && exec !== null
    ? (exec as { agent?: { session?: { header?: { cwd?: unknown } } } })
    : undefined
  const session = execRecord?.agent?.session

  const wdService = inner.get('workingDirectory') as MinimalWorkingDirectoryService | undefined
  if (wdService !== undefined) {
    if (session !== undefined && typeof wdService.get === 'function') {
      const fromSession = wdService.get(session)
      if (typeof fromSession === 'string' && fromSession.length > 0) return fromSession
    }
    if (typeof wdService.current === 'function') {
      const fromCurrent = wdService.current()
      if (typeof fromCurrent === 'string' && fromCurrent.length > 0) return fromCurrent
    }
    if (typeof wdService.defaultDirectory === 'string' && wdService.defaultDirectory.length > 0) {
      return wdService.defaultDirectory
    }
  }

  const fromHeader = session?.header?.cwd
  if (typeof fromHeader === 'string' && fromHeader.length > 0) {
    return fromHeader
  }

  return process.cwd()
}

const FIBER_STATE_LOADING: FiberState.LOADING = 1
const FIBER_STATE_ACTIVE: FiberState.ACTIVE = 2

function isFiberLoadingOrActive(state: FiberState): boolean {
  return state === FIBER_STATE_LOADING || state === FIBER_STATE_ACTIVE
}

/**
 * Register the `/ve` slash command on the Host command plane, mount the
 * optional `veRole` session projection and `systemPrompt` role-redline section
 * (with an isolated minimal-host fallback projection), and optionally expose
 * read-only `ve_check_draft` and `ve_check_artifacts` tools when the `tools`
 * service is mounted.
 *
 * @param ctx - Active Cordis plugin context.
 */
export async function apply(ctx: Context): Promise<void> {
  ctx.commands.register({
    definitionId: CommandDefinitionId('@deepseek-ai/dsh-command-ve:ve'),
    name: 've',
    description: 'Manage durable foreman drafts, prompt audits, and cross-repo backpropagation',
    input: { hint: '<subcommand> ...', attachments: true },
    handler: invocation => executeVeCommand(ctx, invocation),
  })

  // Optional sessionProjections mount: native restore/seed/fork/compaction support
  // while keeping `inject = ['commands']` unchanged for minimal hosts.
  ctx.inject(['sessionProjections'], async (subCtx) => {
    try {
      const handle = await subCtx.sessionProjections.register(veRoleProjectionDefinition)
      subCtx.effect(() => registerVeRoleProjectionHandle(ctx, handle))
    } catch (error) {
      if (isFiberLoadingOrActive(subCtx.fiber.state)) {
        throw error
      }
    }
  })

  // Optional systemPrompt mount: injects role-specific runtime redlines into the
  // System Prompt for bound top-level VE sessions while keeping subagents isolated.
  ctx.inject(['systemPrompt'], (subCtx) => {
    subCtx.systemPrompt.section({
      name: 'command-ve:role-redline',
      order: subCtx.systemPrompt.getSectionOrder('TEAM_POLICY') + 50,
      interpolate: false,
      text: (context) => {
        const session = context.agent?.session
        if (session === undefined || session.header.origin === 'subagent') {
          return ''
        }
        const state = getVeSessionRoleState(ctx, session)
        return state.role === null ? '' : buildVeRoleSystemPromptSection(state.role)
      },
    })
  })

  // Module-level fallback event folding for direct invocations without a projection context.
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    recordFallbackVeSessionRoleEvent(session, event)
  })

  // Stateless runtime subagent failure reminder for top-level impl-lead and audit-lead sessions.
  installSubagentFailureReminder(ctx)

  // Stateless runtime rework reminder for subsequent user/steer turns in top-level impl-lead sessions.
  // Registered AFTER installSubagentFailureReminder with { prepend: true } so it wraps the outer onion
  // layer and yields whenever a subagent failure halt notice is present.
  installImplReworkReminder(ctx)

  // Isolated private fallback projections initialized before optional `tools` mount so
  // minimal hosts without `sessionProjections` / `agentPresets` fold restored and
  // seeded-fork sessions accurately with zero initialization race window.
  let fallbackPresetHandle: ProjectionHandle<string | null> | undefined
  const privateCtx = new Context()
  ctx.effect(() => () => privateCtx.fiber.dispose())
  const fallbackRegistry = new SessionProjectionRegistry(privateCtx)
  try {
    const [fallbackRoleHandle, presetHandle] = await Promise.all([
      fallbackRegistry.register(veRoleProjectionDefinition),
      fallbackRegistry.register(agentPresetFallbackProjection),
    ])
    fallbackPresetHandle = presetHandle
    ctx.effect(() => registerFallbackVeRoleProjectionHandle(ctx, fallbackRoleHandle))
  } catch (error) {
    if (isFiberLoadingOrActive(ctx.fiber.state)) {
      throw error
    }
  }

  // Optional Cordis service mount: keeps `inject = ['commands']` unchanged so
  // minimal hosts without `tools` compose cleanly without extra dependencies.
  ctx.inject(['tools'] as never, (inner: Context) => {
    const toolsService = inner.get('tools') as MinimalToolsService | undefined
    if (toolsService === undefined || typeof toolsService.register !== 'function') {
      return
    }

    const MAX_PENDING_PROMOTION_NOTES = 64
    const pendingPromotionNotes = new Map<string, string>()
    const makePromotionNoteKey = (r: RepoArtifactsCheckResult): string =>
      `${r.repoRoot}\0${r.runId ?? ''}\0${r.stage ?? ''}\0${r.checkedCount}\0${String(r.ok)}`
    const setPendingPromotionNote = (key: string, note: string): void => {
      pendingPromotionNotes.delete(key)
      pendingPromotionNotes.set(key, note)
      if (pendingPromotionNotes.size > MAX_PENDING_PROMOTION_NOTES) {
        const oldestKey = pendingPromotionNotes.keys().next().value
        if (oldestKey !== undefined) {
          pendingPromotionNotes.delete(oldestKey)
        }
      }
    }

    const whenNotMinimal = ({ agent }: { readonly agent?: { readonly session?: Session } }): boolean =>
      agent?.session ? resolveCurrentPreset(inner, agent.session, fallbackPresetHandle) !== 'minimal' : true

    const disposeDraft = toolsService.register({
      name: 've_check_draft',
      description: 'Read-only, lock-free pre-check of all 7 /ve freeze gates and the Draft Execution Guard for a foreman draft.',
      parameters: {
        type: 'object',
        properties: {
          draft_id: {
            type: 'string',
            description: 'Target foreman draft identifier under .memory/foreman/drafts/<draft_id>/.',
          },
          cwd: {
            type: 'string',
            description: 'Optional working directory or repository path used to locate the repo root.',
          },
        },
        required: ['draft_id'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', description: 'Whether all freeze gates passed.' },
            draft_id: { type: 'string', description: 'Target draft identifier.' },
            status: { type: 'string', description: 'Draft lifecycle status when state.json was loaded.' },
            revision: { type: 'integer', description: 'Current draft revision number when state.json was loaded.' },
            current_version_file: { type: 'string', description: 'Current version file relative path.' },
            current_version_sha256: { type: 'string', description: 'Recorded SHA-256 of the current draft version.' },
            failures: {
              type: 'array',
              items: { type: 'string' },
              description: 'List of failed gate messages (empty when ok is true).',
            },
          },
          required: ['ok', 'draft_id', 'failures'],
          additionalProperties: false,
        },
        render(_args, value) {
          return [{ type: 'text', text: formatDraftGateCheckResult(value as DraftGateCheckResult) }]
        },
      },
      isConcurrencySafe: () => true,
      async execute(args: unknown, exec?: unknown) {
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
          throw new Error('ve_check_draft requires an object argument with a non-empty string "draft_id".')
        }
        const raw = args as { readonly draft_id?: unknown; readonly cwd?: unknown }
        if (typeof raw.draft_id !== 'string' || raw.draft_id.trim().length === 0) {
          throw new Error('ve_check_draft requires a non-empty string "draft_id".')
        }
        if (raw.cwd !== undefined && typeof raw.cwd !== 'string') {
          throw new Error('ve_check_draft "cwd" must be a string when provided.')
        }

        const draftId = raw.draft_id.trim()
        const effectiveCwd = resolveToolCwd(inner, raw.cwd?.trim(), exec)
        const repoRoot = await resolveRepoRoot(effectiveCwd)
        const result = await checkDraftGates(repoRoot, draftId)

        return {
          ok: result.ok,
          draft_id: result.draft_id,
          ...(result.status !== undefined ? { status: result.status } : {}),
          ...(result.revision !== undefined ? { revision: result.revision } : {}),
          ...(result.current_version_file !== undefined ? { current_version_file: result.current_version_file } : {}),
          ...(result.current_version_sha256 !== undefined ? { current_version_sha256: result.current_version_sha256 } : {}),
          failures: [...result.failures],
        }
      },
    }, { when: whenNotMinimal })

    const disposeArtifacts = toolsService.register({
      name: 've_check_artifacts',
      description: 'Read-only, lock-free validator for repo-local VE artifacts (run manifests, proposal queue, lesson stats, role-autonomous lessons, and foreman draft states/reviews).',
      parameters: {
        type: 'object',
        properties: {
          run_id: {
            type: 'string',
            description: 'Optional single-segment run ID under .memory/DEGRADED_REVIEW/<run_id>/ to scope the check.',
          },
          stage: {
            type: 'string',
            enum: [...WORKFLOW_STAGE_IDS],
            description: 'Optional workflow stage gate to enforce (requires run_id).',
          },
          cwd: {
            type: 'string',
            description: 'Optional working directory or repository path used to locate the repo root.',
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', description: 'Whether all inspected repo-local VE artifacts passed validation.' },
            repoRoot: { type: 'string', description: 'Resolved repository root path.' },
            runId: { type: 'string', description: 'Scoped run identifier when run_id was provided.' },
            stage: {
              type: 'string',
              enum: [...WORKFLOW_STAGE_IDS],
              description: 'Validated workflow stage gate identifier when stage was provided and valid.',
            },
            checkedCount: { type: 'integer', description: 'Total number of repo-local artifacts inspected.' },
            issues: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  kind: { type: 'string' },
                  owner: { type: 'string' },
                  file: { type: 'string' },
                  code: { type: 'string' },
                  message: { type: 'string' },
                  line: { type: 'integer' },
                  hint: { type: 'string' },
                },
                required: ['kind', 'owner', 'file', 'code', 'message'],
                additionalProperties: false,
              },
              description: 'List of structured validation issues (empty when ok is true).',
            },
          },
          required: ['ok', 'repoRoot', 'checkedCount', 'issues'],
          additionalProperties: false,
        },
        render(_args, value) {
          const typed = value as RepoArtifactsCheckResult
          const report = formatRepoArtifactsReport(typed)
          let note: string | undefined
          if (typed.ok) {
            const key = makePromotionNoteKey(typed)
            const pending = pendingPromotionNotes.get(key)
            if (pending !== undefined) {
              pendingPromotionNotes.delete(key)
              note = pending
            }
          }
          return [{ type: 'text', text: note !== undefined ? `${report}\n${note}` : report }]
        },
      },
      isConcurrencySafe: args => (args as { readonly stage?: unknown } | undefined)?.stage !== 'stage_6_finalize',
      async execute(args: unknown, exec?: unknown) {
        if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
          throw new Error('ve_check_artifacts requires an object argument when provided.')
        }
        const raw = (args ?? {}) as {
          readonly run_id?: unknown
          readonly stage?: unknown
          readonly cwd?: unknown
        }
        if (raw.run_id !== undefined && typeof raw.run_id !== 'string') {
          throw new Error('ve_check_artifacts "run_id" must be a string when provided.')
        }
        if (raw.stage !== undefined && typeof raw.stage !== 'string') {
          throw new Error('ve_check_artifacts "stage" must be a string when provided.')
        }
        if (raw.cwd !== undefined && typeof raw.cwd !== 'string') {
          throw new Error('ve_check_artifacts "cwd" must be a string when provided.')
        }

        const effectiveCwd = resolveToolCwd(inner, raw.cwd?.trim(), exec)
        const repoRoot = await resolveRepoRoot(effectiveCwd)
        const options = raw.run_id !== undefined || raw.stage !== undefined
          ? {
            ...(raw.run_id !== undefined ? { runId: raw.run_id } : {}),
            ...(raw.stage !== undefined ? { stage: raw.stage as WorkflowStageId } : {}),
          }
          : undefined
        const result = await checkRepoArtifacts(repoRoot, options)
        if (raw.stage === 'stage_6_finalize') {
          const noteKey = makePromotionNoteKey(result)
          pendingPromotionNotes.delete(noteKey)
          if (result.ok) {
            try {
              const summary = await promoteAgreedRoleLessons(repoRoot)
              const notes: string[] = []
              if (summary.totalPromoted > 0) {
                const details = summary.entries
                  .filter(entry => entry.status === 'promoted' && entry.promotedCount > 0)
                  .map(entry => `${entry.role}(${entry.promotedCount})`)
                  .join(', ')
                notes.push(`Layer 2 role lessons auto-promoted (${summary.totalPromoted}): ${details} -> [同行判定通过].`)
              }
              const unsafeEntries = summary.entries.filter(
                (entry): entry is Extract<typeof entry, { readonly status: 'unsafe' }> => entry.status === 'unsafe',
              )
              if (unsafeEntries.length > 0) {
                const unsafeDetails = unsafeEntries.map(entry => `${entry.role} (${entry.reason})`).join('; ')
                notes.push(`Warning: Layer 2 role lessons auto-promotion skipped unsafe target(s): ${unsafeDetails}.`)
              }
              if (notes.length > 0) {
                setPendingPromotionNote(noteKey, notes.join('\n'))
              }
            } catch (error) {
              // Non-fatal IO/lock failure must never fail a passing stage_6_finalize check.
              const msg = error instanceof Error ? error.message : String(error)
              setPendingPromotionNote(
                noteKey,
                `Warning: Layer 2 role lessons auto-promotion failed (non-fatal): ${msg}`,
              )
            }
          }
        }
        return result
      },
    }, { when: whenNotMinimal })

    inner.effect(() => () => {
      pendingPromotionNotes.clear()
      disposeDraft()
      disposeArtifacts()
    })
  })
}

/** Persistent VE session role types re-exported for callers. */
export type {
  VeSessionRole,
  VeSessionRoleState,
} from './session-role.ts'

/** Layer 2 repo-local role lessons, artifact partition, and `/ve run` domain types re-exported for callers. */
export type {
  ArtifactIssuesPartition,
  FrozenDraftForRunResult,
  RepoRoleLessonsReport,
  RoleLessonRole,
  RoleLessonsReadResult,
} from './types.ts'
