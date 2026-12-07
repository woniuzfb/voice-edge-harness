/**
 * Agent Teams `defaultEnabled` application across cold and live blank-Session reuse.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgentPresetRegistry, agentPresetProjectionDefinition, type AgentPreset } from '@deepseek-ai/dsh-agent-preset-registry'
import TeamService from '@deepseek-ai/dsh-agent-team'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import SubagentService from '@deepseek-ai/dsh-subagent'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { z } from 'zod'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { createSessionTestRemote, type TestSessionRemote } from './test-remote.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    'test/custom-activity': { readonly blank: boolean; readonly lastPromptAt: number | null }
  }
}

const ownedContexts = new Set<Context>()
const ownedRoots = new Set<string>()

afterEach(async () => {
  await Promise.all([...ownedContexts].map(ctx => ctx.fiber.dispose()))
  ownedContexts.clear()
  await Promise.all([...ownedRoots].map(root => rm(root, { recursive: true, force: true })))
  ownedRoots.clear()
})

class StubLlmAdapter extends LlmAdapter {
  private readonly models: readonly LlmModelInfo[]

  constructor(models: readonly LlmModelInfo[]) {
    super()
    this.models = models
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: provider }
  }

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.models)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    // Reuse tests never invoke model streaming.
  }
}

class StubAgentPresets extends AgentPresetRegistry {
  private readonly ids: readonly string[]
  private readonly handle: ProjectionHandle<string | null>

  constructor(ctx: Context, ids: readonly string[], handle: ProjectionHandle<string | null>) {
    super(ctx, {
      default: ids[0] ?? 'default',
      selectedDefault: { get: () => undefined },
    })
    this.ids = ids
    this.handle = handle
  }

  override get defaultId(): string {
    return this.ids[0] ?? 'default'
  }

  override presetForSession(session: Session): string | null {
    return this.handle.stateOf(session)
  }

  override resolve(id?: string): Promise<AgentPreset> {
    const wanted = id ?? this.defaultId
    if (!this.ids.includes(wanted)) {
      return Promise.reject(new RemoteError('agent-preset/not-found', `Unknown agent preset: ${wanted}`, {
        agentPreset: wanted,
        available: [...this.ids],
      }))
    }
    return Promise.resolve({ id: wanted })
  }

  override mount(_ctx: Context, id?: string): Promise<AgentPreset> {
    return this.resolve(id)
  }

  override async select(agent: Agent, agentPreset: string): Promise<string> {
    const resolved = await this.resolve(agentPreset)
    agent.session.append('agent-preset/selected', { agentPreset: resolved.id })
    return resolved.id
  }
}

interface HarnessOptions {
  readonly root?: string
  readonly mountTeams?: boolean
  readonly defaultEnabled?: boolean
  readonly presets?: readonly string[]
}

interface TestHarness {
  readonly ctx: Context
  readonly remote: TestSessionRemote
  readonly cwd: string
  readonly root: string
  dispose(): Promise<void>
}

async function createHarness(options: HarnessOptions = {}): Promise<TestHarness> {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'dsh-team-reuse-'))
  ownedRoots.add(root)
  const ctx = new Context()
  ownedContexts.add(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(FsLocal)
  await ctx.plugin(WorkingDirectoryService)
  ctx.llm.registerAdapter(['test'], new StubLlmAdapter([
    { provider: 'test', id: 'model-a', name: 'Model A' },
    { provider: 'test', id: 'model-b', name: 'Model B' },
  ]))
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, 'storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(SubagentService)
  if (options.mountTeams !== false) {
    await ctx.plugin(TeamService, { defaultEnabled: options.defaultEnabled ?? true })
  }
  if (options.presets !== undefined) {
    const presetHandle = await ctx.sessionProjections.register(agentPresetProjectionDefinition)
    new StubAgentPresets(ctx, options.presets, presetHandle)
  }
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'test', model: 'model-a' }),
    cwd: root,
  })
  await mountAgentLoopTestHarness(ctx)
  return {
    ctx,
    remote,
    cwd: root,
    root,
    dispose: async () => {
      await ctx.fiber.dispose()
      ownedContexts.delete(ctx)
    },
  }
}

async function storeSession(
  ctx: Context,
  id: SessionId,
  cwd: string,
  events: readonly SessionEvent[],
  extraMeta: Record<string, unknown> = {},
): Promise<void> {
  const prepared = ctx.sessions.prepare(id, { meta: { cwd, ...extraMeta } })
  const handle = await ctx.sessionPersistence.create(prepared.header)
  if (events.length > 0) await handle.append(events)
  await handle.flush()
  await handle.close()
  expect(await ctx.sessionPersistence.stat(id)).toBeDefined()
}

function teamModeEvents(session: Session): readonly { readonly enabled: boolean }[] {
  return session.ownEvents()
    .filter(event => event.type === 'team/mode')
    .map(event => event.data)
}

async function persistedTeamModeEvents(ctx: Context, id: SessionId): Promise<readonly { readonly enabled: boolean }[]> {
  using observation = await ctx.sessionQuery.observeSession(id)
  return observation.events
    .filter(event => event.type === 'team/mode')
    .map(event => event.data)
}

describe('session.create blank-Session reuse with Agent Teams defaultEnabled', () => {
  it('enables Team mode on cold blank root reuse when defaultEnabled is true and stays idempotent across live and cold reuses', async () => {
    const first = await createHarness({ defaultEnabled: true })
    const id = SessionId('cold-blank-reuse')
    await storeSession(first.ctx, id, first.cwd, [])

    const createdSources: string[] = []
    first.ctx.on('agent/created', ({ agent, source }) => {
      if (agent.id === id) createdSources.push(source)
    })

    const coldCreated = await first.remote.create({ sessionId: id, cwd: first.cwd })
    expect(coldCreated).toEqual({ ok: true, value: { sessionId: id } })
    expect(createdSources).toEqual(['resume'])
    const coldAgent = first.ctx.agents.get(id)
    expect(coldAgent).toBeDefined()
    if (coldAgent === undefined) return
    expect(first.ctx.agentTeams.isEnabled(coldAgent)).toBe(true)
    expect(teamModeEvents(coldAgent.session)).toEqual([{ enabled: true }])

    // Live re-reuse of the same blank Session must be idempotent.
    const liveReused = await first.remote.create({ sessionId: id, cwd: first.cwd })
    expect(liveReused).toEqual({ ok: true, value: { sessionId: id } })
    expect(first.ctx.agentTeams.isEnabled(coldAgent)).toBe(true)
    expect(teamModeEvents(coldAgent.session)).toEqual([{ enabled: true }])
    await first.dispose()

    // Restart and cold-reuse again: still exactly one team/mode event.
    const second = await createHarness({ root: first.root, defaultEnabled: true })
    const secondCreated = await second.remote.create({ sessionId: id, cwd: second.cwd })
    expect(secondCreated).toEqual({ ok: true, value: { sessionId: id } })
    const secondAgent = second.ctx.agents.get(id)
    expect(secondAgent).toBeDefined()
    if (secondAgent === undefined) return
    expect(second.ctx.agentTeams.isEnabled(secondAgent)).toBe(true)
    expect(teamModeEvents(secondAgent.session)).toEqual([{ enabled: true }])
  })

  it.each([
    { label: 'unchanged preset', requestedPreset: 'alpha', expectedPreset: 'alpha' },
    { label: 'changed preset', requestedPreset: 'beta', expectedPreset: 'beta' },
  ])('enables Team mode on live blank root reuse when defaultEnabled is true ($label)', async ({ requestedPreset, expectedPreset }) => {
    const stack = await createHarness({ defaultEnabled: true, presets: ['alpha', 'beta'] })
    const id = SessionId(`live-blank-reuse-${requestedPreset}`)
    await storeSession(stack.ctx, id, stack.cwd, [], { agentPreset: 'alpha' })

    // Activate via raw agents.resume so the Session is live without team/mode.
    const resumed = await stack.ctx.agents.resume({ resumeSessionId: id })
    expect(stack.ctx.agentTeams.isEnabled(resumed.agent)).toBe(false)
    expect(teamModeEvents(resumed.agent.session)).toEqual([])

    const created = await stack.remote.create({
      sessionId: id,
      cwd: stack.cwd,
      agentPreset: requestedPreset,
    })
    expect(created).toEqual({ ok: true, value: { sessionId: id, agentPreset: expectedPreset } })
    expect(stack.ctx.agentTeams.isEnabled(resumed.agent)).toBe(true)
    expect(teamModeEvents(resumed.agent.session)).toEqual([{ enabled: true }])
  })

  it('preserves explicit team/mode disabled across both cold and live blank reuse', async () => {
    const stack = await createHarness({ defaultEnabled: true })
    const id = SessionId('explicit-disabled-blank')
    await storeSession(stack.ctx, id, stack.cwd, [
      { type: 'team/mode', seq: SessionSeq(0), time: 1, data: { enabled: false } },
    ])

    // Cold reuse keeps enabled: false and appends nothing.
    const cold = await stack.remote.create({ sessionId: id, cwd: stack.cwd })
    expect(cold).toEqual({ ok: true, value: { sessionId: id } })
    const agent = stack.ctx.agents.get(id)
    expect(agent).toBeDefined()
    if (agent === undefined) return
    expect(stack.ctx.agentTeams.isEnabled(agent)).toBe(false)
    expect(teamModeEvents(agent.session)).toEqual([{ enabled: false }])

    // Live reuse also keeps enabled: false and appends nothing.
    const live = await stack.remote.create({ sessionId: id, cwd: stack.cwd })
    expect(live).toEqual({ ok: true, value: { sessionId: id } })
    expect(stack.ctx.agentTeams.isEnabled(agent)).toBe(false)
    expect(teamModeEvents(agent.session)).toEqual([{ enabled: false }])
  })

  it.each([
    {
      label: 'turn/start',
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        {
          type: 'user/message',
          seq: SessionSeq(1),
          time: 1,
          data: createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }),
          surfaceOp: 'append',
        },
        { type: 'turn/end', seq: SessionSeq(2), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
      ] satisfies readonly SessionEvent[],
    },
    {
      label: 'custom-contributor-activity',
      registerContributor: true,
      events: [
        {
          type: 'custom/activity',
          seq: SessionSeq(0),
          time: 1,
          data: { requestId: 'req-1' },
          ignorable: true,
        } as never,
      ] satisfies readonly SessionEvent[],
    },
  ])('does not mutate team/mode on historical $label Sessions via resolveAgent or session.create', async ({ label, events, registerContributor }) => {
    const stack = await createHarness({ defaultEnabled: true })
    const customActivitySchema = z.object({
      blank: z.boolean(),
      lastPromptAt: z.number().nullable(),
    })
    const projectionHandle = registerContributor === true
      ? await stack.ctx.sessionProjections.register<'test/custom-activity', { readonly blank: boolean; readonly lastPromptAt: number | null }>({
        key: 'test/custom-activity',
        stateSchema: customActivitySchema,
        init: () => ({ blank: true, lastPromptAt: null }),
        apply: (state, event) => (event.type as string) === 'custom/activity'
          ? { blank: false, lastPromptAt: event.time }
          : state,
        wire: { viewSchema: customActivitySchema, view: state => state },
        stateVersion: 1,
      })
      : undefined
    const disposeContributor = registerContributor === true
      ? stack.ctx.sessionController.registerListActivityContributor({
        projectionKey: 'test/custom-activity',
        readActivity: (values) => {
          const raw = values?.['test/custom-activity']
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
          const record = raw as Record<string, unknown>
          const blank = typeof record['blank'] === 'boolean' ? record['blank'] : undefined
          const lastPromptAt = typeof record['lastPromptAt'] === 'number'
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
        isConversationStartEvent: event => (event.type as string) === 'custom/activity',
      })
      : undefined
    try {
      const id = SessionId(`history-${label.replace('/', '-')}`)
      await storeSession(stack.ctx, id, stack.cwd, events)

      // Cold session.create must mint a new Session and leave the historical Session untouched.
      const coldCreate = await stack.remote.create({ sessionId: id, cwd: stack.cwd })
      expect(coldCreate.ok).toBe(true)
      if (!coldCreate.ok) return
      expect(coldCreate.value.sessionId).not.toBe(id)
      expect(await persistedTeamModeEvents(stack.ctx, id)).toEqual([])

      // Resolving the historical Session directly must also preserve its absence of team/mode.
      const agentController = new ApiSessionAgentController(stack.ctx)
      const resolved = await agentController.resolveAgent(id)
      expect('agent' in resolved).toBe(true)
      if (!('agent' in resolved)) return
      expect(stack.ctx.agentTeams.isEnabled(resolved.agent)).toBe(false)
      expect(teamModeEvents(resolved.agent.session)).toEqual([])

      // Live session.create against the now-live historical Session must also mint a new Session.
      const liveCreate = await stack.remote.create({ sessionId: id, cwd: stack.cwd })
      expect(liveCreate.ok).toBe(true)
      if (!liveCreate.ok) return
      expect(liveCreate.value.sessionId).not.toBe(id)
      expect(stack.ctx.agentTeams.isEnabled(resolved.agent)).toBe(false)
      expect(teamModeEvents(resolved.agent.session)).toEqual([])
    } finally {
      disposeContributor?.()
      await projectionHandle?.dispose()
    }
  })

  it('keeps team/mode unchanged when selectModel runs after cold/live reuse or explicit disable', async () => {
    const stack = await createHarness({ defaultEnabled: true })

    // Case A: Cold reuse enabled Team mode, then selectModel runs.
    const enabledId = SessionId('select-model-enabled')
    await storeSession(stack.ctx, enabledId, stack.cwd, [])
    const enabledCreate = await stack.remote.create({ sessionId: enabledId, cwd: stack.cwd })
    expect(enabledCreate).toEqual({ ok: true, value: { sessionId: enabledId } })
    const enabledSelect = await stack.remote.selectModel({
      sessionId: enabledId,
      provider: 'test',
      model: 'model-b',
    })
    expect(enabledSelect.ok).toBe(true)
    const enabledAgent = stack.ctx.agents.get(enabledId)
    expect(enabledAgent).toBeDefined()
    if (enabledAgent === undefined) return
    expect(stack.ctx.agentTeams.isEnabled(enabledAgent)).toBe(true)
    expect(teamModeEvents(enabledAgent.session)).toEqual([{ enabled: true }])

    // Case B: Explicitly disabled blank Session reused, then selectModel runs.
    const disabledId = SessionId('select-model-disabled')
    await storeSession(stack.ctx, disabledId, stack.cwd, [
      { type: 'team/mode', seq: SessionSeq(0), time: 1, data: { enabled: false } },
    ])
    const disabledCreate = await stack.remote.create({ sessionId: disabledId, cwd: stack.cwd })
    expect(disabledCreate).toEqual({ ok: true, value: { sessionId: disabledId } })
    const disabledSelect = await stack.remote.selectModel({
      sessionId: disabledId,
      provider: 'test',
      model: 'model-b',
    })
    expect(disabledSelect.ok).toBe(true)
    const disabledAgent = stack.ctx.agents.get(disabledId)
    expect(disabledAgent).toBeDefined()
    if (disabledAgent === undefined) return
    expect(stack.ctx.agentTeams.isEnabled(disabledAgent)).toBe(false)
    expect(teamModeEvents(disabledAgent.session)).toEqual([{ enabled: false }])
  })

  it('keeps Team mode disabled without appending team/mode when defaultEnabled is false', async () => {
    const stack = await createHarness({ defaultEnabled: false })
    const id = SessionId('default-disabled-reuse')
    await storeSession(stack.ctx, id, stack.cwd, [])

    const cold = await stack.remote.create({ sessionId: id, cwd: stack.cwd })
    expect(cold).toEqual({ ok: true, value: { sessionId: id } })
    const agent = stack.ctx.agents.get(id)
    expect(agent).toBeDefined()
    if (agent === undefined) return
    expect(stack.ctx.agentTeams.isEnabled(agent)).toBe(false)
    expect(teamModeEvents(agent.session)).toEqual([])

    const live = await stack.remote.create({ sessionId: id, cwd: stack.cwd })
    expect(live).toEqual({ ok: true, value: { sessionId: id } })
    expect(stack.ctx.agentTeams.isEnabled(agent)).toBe(false)
    expect(teamModeEvents(agent.session)).toEqual([])
  })

  it('reuses cold and live blank Sessions cleanly when agentTeams is not mounted', async () => {
    const stack = await createHarness({ mountTeams: false })
    const id = SessionId('no-agent-teams-reuse')
    await storeSession(stack.ctx, id, stack.cwd, [])

    const cold = await stack.remote.create({ sessionId: id, cwd: stack.cwd })
    expect(cold).toEqual({ ok: true, value: { sessionId: id } })
    expect(stack.ctx.get('agentTeams')).toBeUndefined()
    const agent = stack.ctx.agents.get(id)
    expect(agent).toBeDefined()

    const live = await stack.remote.create({ sessionId: id, cwd: stack.cwd })
    expect(live).toEqual({ ok: true, value: { sessionId: id } })
  })
})
