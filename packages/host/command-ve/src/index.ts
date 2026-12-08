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
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import Schema from '@deepseek-ai/schemastery'
import { checkRepoArtifacts, formatRepoArtifactsReport } from './artifacts.ts'
import { resolveRepoRoot } from './broker.ts'
import { checkDraftGates } from './drafts.ts'
import { executeVeCommand, formatDraftGateCheckResult } from './handler.ts'
import { WORKFLOW_STAGE_IDS } from './schemas.ts'
import {
  buildVeRoleSystemPromptSection,
  getVeSessionRoleState,
  recordFallbackVeSessionRoleEvent,
  registerFallbackVeRoleProjectionHandle,
  registerVeRoleProjectionHandle,
  veRoleProjectionDefinition,
} from './session-role.ts'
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

interface MinimalToolsService {
  register(definition: MinimalToolDefinition): () => void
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

  // Optional Cordis service mount: keeps `inject = ['commands']` unchanged so
  // minimal hosts without `tools` compose cleanly without extra dependencies.
  ctx.inject(['tools'] as never, (inner: Context) => {
    const toolsService = inner.get('tools') as MinimalToolsService | undefined
    if (toolsService === undefined || typeof toolsService.register !== 'function') {
      return
    }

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
    })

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
          return [{ type: 'text', text: formatRepoArtifactsReport(value as RepoArtifactsCheckResult) }]
        },
      },
      isConcurrencySafe: () => true,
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
        return checkRepoArtifacts(repoRoot, options)
      },
    })

    inner.effect(() => () => {
      disposeDraft()
      disposeArtifacts()
    })
  })

  // Isolated private fallback projection so minimal hosts without `sessionProjections`
  // still fold restored and seeded-fork sessions accurately without deprecated Session APIs.
  const privateCtx = new Context()
  ctx.effect(() => () => privateCtx.fiber.dispose())
  const fallbackRegistry = new SessionProjectionRegistry(privateCtx)
  try {
    const fallbackHandle = await fallbackRegistry.register(veRoleProjectionDefinition)
    ctx.effect(() => registerFallbackVeRoleProjectionHandle(ctx, fallbackHandle))
  } catch (error) {
    if (isFiberLoadingOrActive(ctx.fiber.state)) {
      throw error
    }
  }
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
