/**
 * REAL-composition coverage: webserver + session + agent + tools + voice-edge
 * booted through the vendored Loader, with a stub agent factory standing in
 * for the agent-loop provider. Assertions observe the HTTP surface and the
 * durable session log the bridge writes.
 */

import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader, { type ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import SessionStore, { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionEvent, SessionSeedEventState } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, AgentSetup } from '@deepseek-ai/dsh-agent'
import { HarnessError, MessageId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { ListActivityContributor, SearchScopeContributor } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type { SessionEventExtractorDescriptor } from '@deepseek-ai/dsh-session-query'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type {
  SessionArchiveState,
  SessionDeleteRecoveryToken,
  SessionDeleteState,
} from '@deepseek-ai/dsh-workspace'
import * as VoiceEdge from '../src/index.ts'

const TOKEN = 'test-secret'
let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Session id derivation, mirrored from the plugin for lookups. */
function sessionIdFor(conversationKey: string): SessionId {
  return SessionId(`voice-edge-${createHash('sha256').update(conversationKey).digest('hex')}`)
}

/** Build a typed stub ModuleLoaderV2 serving only the test composition modules. */
function createStubLoader(modules: Map<string, unknown>): ModuleLoaderV2 {
  const loadCache: ModuleLoaderV2['loadCache'] = Object.assign(new Map(), {
    get: () => undefined,
    set() { return loadCache },
    has: () => false,
  })
  return {
    version: 'v2',
    loadCache,
    import(specifier: string) {
      if (!modules.has(specifier)) return Promise.reject(new Error(`unexpected Loader import: ${specifier}`))
      return Promise.resolve(modules.get(specifier))
    },
    register() {},
    getOrCreateModuleJob() {
      return Promise.reject(new Error('stub loader: getOrCreateModuleJob not implemented'))
    },
    resolveSync() {
      throw new Error('stub loader: resolveSync not implemented')
    },
    load() {
      return Promise.reject(new Error('stub loader: load not implemented'))
    },
  }
}

interface BootOptions {
  roster?: boolean
  preset?: string
  persist?: string
  path?: string
  token?: string
  autoApprove?: boolean
  maxBodyBytes?: number
  toolTimeoutMs?: number
  maxConversations?: number
}

/**
 * Boot the composition and install a stub agent factory plus one global echo
 * tool. The factory builds a store-entered session and a minimal Agent, the
 * same shape the agent-loop factory publishes, including the unpublished
 * `setup(agentCtx)` contract this spec exercises through the preset path.
 *
 * `options.roster` composes a stub `agentPresets` roster whose mount installs
 * one scoped tool on the joining agent, standing in for a preset composition;
 * `options.preset` additionally names one in the plugin config.
 * `options.persist` composes the JSONL persistence backend rooted at that
 * directory (reusing a directory across two boots simulates a restart).
 */
async function boot(options: BootOptions = {}): Promise<Context> {
  root = options.persist ?? await mkdtemp(join(tmpdir(), 'dsh-voice-edge-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-session'",
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    ...options.persist === undefined ? [] : [
      "- name: '@deepseek-ai/dsh-session-persistence-jsonl'",
      '  config:',
      `    root: ${options.persist}`,
    ],
    "- name: '@deepseek-ai/dsh-voice-edge'",
    '  config:',
    `    token: ${JSON.stringify(options.token ?? TOKEN)}`,
    ...options.path === undefined ? [] : [`    path: ${JSON.stringify(options.path)}`],
    ...options.preset === undefined ? [] : [`    preset: ${JSON.stringify(options.preset)}`],
    ...options.autoApprove === undefined ? [] : [`    autoApprove: ${String(options.autoApprove)}`],
    ...options.maxBodyBytes === undefined ? [] : [`    maxBodyBytes: ${String(options.maxBodyBytes)}`],
    ...options.toolTimeoutMs === undefined ? [] : [`    toolTimeoutMs: ${String(options.toolTimeoutMs)}`],
    ...options.maxConversations === undefined ? [] : [`    maxConversations: ${String(options.maxConversations)}`],
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-host-webserver', WebServer],
    ['@deepseek-ai/dsh-session-persistence-jsonl', JsonlPersistence],
    ['@deepseek-ai/dsh-voice-edge', VoiceEdge],
  ])
  ctx.loader.internal = createStubLoader(modules)
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()

  if (options.roster === true) {
    ctx.provide('agentPresets', {
      defaultId: 'standard',
      resolve: (id?: string) => {
        if (id !== undefined && id !== 'standard' && id !== 'voice') {
          return Promise.reject(new Error(`unknown preset ${id}`))
        }
        return Promise.resolve({ id: id ?? 'standard' })
      },
      mount: (agentCtx: Context, id?: string) => {
        // A real preset composition is a Loader plugin declaring its own
        // injects; a scoped plugin on the joining agent is the stub's stand-in.
        agentCtx.plugin({
          inject: ['tools'],
          apply(scoped: Context) {
            scoped.tools.register(defineTool({
              name: 've_preset_tool',
              description: 'Tool only the preset composition provides.',
              parameters: {},
              output: {
                schema: { type: 'object', additionalProperties: false, properties: {} },
                render: () => [],
              },
              execute: () => Promise.resolve({}),
            }))
          },
        })
        return Promise.resolve({ id: id ?? 'standard' })
      },
    } as never)
  }

  /** Build one minimal Agent on a live session, run setup, register, and return the handle. */
  async function publishAgent(
    session: Session,
    detachSession: () => void,
    setup: AgentSetup | undefined,
    writeHandle?: SessionHandle,
  ): Promise<AgentHandle> {
    const scope = ctx.plugin(() => {})
    const agent: Agent = {
      id: session.id,
      options: {},
      session,
      model: {} as never,
      inbox: { nextTurn: [], nextStep: [] } as never,
      status: 'idle',
      ctx: scope.ctx,
      followup: () => {},
      steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
      inject: () => {},
      send: () => {},
      cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    // The unpublished-setup contract the real factory runs: setup composes
    // the scoped world before registration, so its throw rolls creation back.
    await setup?.(agent.ctx, agent)
    const unregister = ctx.agents.register(agent)
    return {
      agent,
      // Mirror the real handle contract: disposal removes the agent AND its
      // session, emitting session/disposed for bridge-side cleanup listeners.
      dispose: async () => {
        await unregister()
        detachSession()
        await writeHandle?.close()
      },
    }
  }

  /** Enter one prepared session into the store, returning its detach closure. */
  function enterSession(session: Session): () => void {
    const detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    return detach
  }

  ctx.agents.setFactory({
    async createAgent(_ownerCtx, options) {
      // The stub binds to the composition root (the real agent-loop factory
      // carries its own dependency origin); ownerCtx only scopes ownership.
      const session = ctx.sessions.prepare(options.sessionId, {
        meta: {
          cwd: options.meta?.cwd ?? process.cwd(),
          ...options.meta?.agentPreset === undefined ? {} : { agentPreset: options.meta.agentPreset },
        },
      })
      const persistence = ctx.get('sessionPersistence')
      const writeHandle = persistence !== undefined ? await persistence.create(session.header) : undefined
      return publishAgent(session, enterSession(session), options.setup, writeHandle)
    },
    async resume(_ownerCtx, options) {
      // The real factory reconstructs through persistence.open(); the stub
      // replays the loaded log as a creation seed — same published shape.
      const persistence = ctx.get('sessionPersistence')
      if (persistence === undefined) throw new Error('stub factory resume requires a persistence backend')
      const writeHandle = await persistence.open(options.resumeSessionId, 'write')
      let loadedEvents: readonly SessionEvent[]
      let eventState: SessionSeedEventState
      const header = writeHandle.header
      try {
        const result = await writeHandle.read()
        loadedEvents = result.events
        eventState = result.eventState
      } catch (error) {
        await writeHandle.close()
        throw error
      }
      const session = ctx.sessions.prepare(options.resumeSessionId, {
        seed: [...loadedEvents],
        eventState,
        meta: structuredClone(header),
        inheritedEventCount: writeHandle.inheritedEventCount,
      })
      const suffix = session.snapshotEvents(SessionLogOffset(loadedEvents.length))
      if (suffix.length > 0) await writeHandle.append(suffix)
      return publishAgent(session, enterSession(session), options.setup, writeHandle)
    },
  })

  ctx.tools.register(defineTool({
    name: 've_echo',
    description: 'Echo the input text back.',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to echo.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: `echo: ${value.text}` }],
    },
    execute(args) {
      return Promise.resolve({ text: args.text })
    },
  }))
  return ctx
}

/** POST one JSON body to the bridge, returning status and parsed payload. */
async function post(
  ctx: Context,
  sub: string,
  body: unknown,
  token: string | null = TOKEN,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${String(ctx.webServer.port)}/api/voice-edge${sub}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...token === null ? {} : { authorization: `Bearer ${token}` },
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, payload: await response.json() as Record<string, unknown> }
}

/** Find the mirrored session for a conversation key. */
function sessionOf(ctx: Context, conversationKey: string): Session {
  const session = ctx.sessions.get(sessionIdFor(conversationKey))
  if (session === undefined) throw new Error(`no session for ${conversationKey}`)
  return session
}

describe('voice-edge bridge over a real Loader composition', () => {
  it('rejects requests without the bearer token', async () => {
    const ctx = await boot()
    const denied = await post(ctx, '/session/bind', { conversation_key: 'k1' }, null)
    expect(denied.status).toBe(401)
    expect((denied.payload['error'] as { type: string }).type).toBe('unauthorized')
  }, 30_000)

  it('bind returns tool schemas and records no mirror content; the session carries the placeholder title', async () => {
    const ctx = await boot()
    const bound = await post(ctx, '/session/bind', {
      conversation_key: 'conv-1',
      boot_key: 'conv-1',
      model: 'LLM:m365-claude-opus',
    })
    expect(bound.status).toBe(200)
    expect(bound.payload['synced']).toBe(true)
    expect(bound.payload['conversation_key']).toBe('conv-1')
    expect(String(bound.payload['harness_session_id'])).toMatch(/^voice-edge-/)
    const tools = bound.payload['tools'] as { name: string }[]
    expect(tools.map(tool => tool.name)).toContain('ve_echo')
    // Bind is content-free: only the placeholder title stands until the
    // client delivers a mirror event.
    const events = sessionOf(ctx, 'conv-1').snapshotEvents()
    expect(events).toHaveLength(1)
    const title = events.filter(event => event.type === 'session/title')
    expect(title[0]?.data.title).toBe('voice-edge')
    expect(title[0]?.data.source).toEqual({ kind: 'user' })

    const mirrored = await post(ctx, '/event', {
      conversation_key: 'conv-1',
      type: 'voice-edge/sync',
      request_id: 'req-1',
      model: 'LLM:m365-claude-opus',
      boot_key: 'conv-1',
      messages: [{ role: 'user', text: 'hello, this is the final prompt' }],
    })
    expect(mirrored.status).toBe(200)
    const syncEvent = sessionOf(ctx, 'conv-1').snapshotEvents().find(event => event.type === 'voice-edge/sync')
    expect(syncEvent?.data.model).toBe('LLM:m365-claude-opus')
    expect(syncEvent?.data.messageCount).toBe(1)
    expect(syncEvent?.data.messages[0]?.text).toBe('hello, this is the final prompt')
    expect(syncEvent?.data.bootKey).toBe('conv-1')
  }, 30_000)

  it('rejects event types the plugin owns or does not know', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-types', model: 'm' })
    const owned = await post(ctx, '/event', {
      conversation_key: 'conv-types',
      type: 'voice-edge/tool-call',
      call_id: 'c9',
      name: 've_echo',
    })
    expect(owned.status).toBe(400)
    expect((owned.payload['error'] as { type: string }).type).toBe('unsupported_event')
    const unknown = await post(ctx, '/event', { conversation_key: 'conv-types', type: 'voice-edge/nope' })
    expect(unknown.status).toBe(400)
  }, 30_000)

  it('maps a later full key onto the boot-key session (no duplicate session)', async () => {
    const ctx = await boot()
    const first = await post(ctx, '/session/bind', { boot_key: 'boot-1', model: 'm' })
    const second = await post(ctx, '/session/bind', { boot_key: 'boot-1', full_key: 'full-1', model: 'm' })
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(second.payload['harness_session_id']).toBe(first.payload['harness_session_id'])
    expect(second.payload['conversation_key']).toBe(first.payload['conversation_key'])
  }, 30_000)

  it('mirrors model events into the bound session only', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-2', model: 'm' })
    const mirrored = await post(ctx, '/event', {
      conversation_key: 'conv-2',
      type: 'voice-edge/model-event',
      sequence: 1,
      kind: 'step',
      text: 'assistant text',
      tool_calls: [{ id: 'c1', name: 've_echo', arguments: '{"text":"hi"}' }],
      finish_reason: 'tool_calls',
    })
    expect(mirrored.status).toBe(200)
    const event = sessionOf(ctx, 'conv-2').snapshotEvents().find(e => e.type === 'voice-edge/model-event')
    expect(event?.data.kind).toBe('step')
    expect(event?.data.text).toBe('assistant text')
    expect(event?.data.toolCalls).toHaveLength(1)

    const unknown = await post(ctx, '/event', { conversation_key: 'nope', type: 'voice-edge/model-event', kind: 'step' })
    expect(unknown.status).toBe(409)
  }, 30_000)

  it('executes a Harness tool as the conversation agent and logs the pair', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-3', model: 'm' })
    const executed = await post(ctx, '/tool/execute', {
      conversation_key: 'conv-3',
      call_id: 'call-1',
      name: 've_echo',
      arguments: { text: 'hello harness' },
    })
    expect(executed.status).toBe(200)
    const result = executed.payload['tool_result'] as { isError: boolean; text: string }
    expect(result.isError).toBe(false)
    expect(result.text).toBe('echo: hello harness')

    const events = sessionOf(ctx, 'conv-3').snapshotEvents()
    const call = events.find(event => event.type === 'voice-edge/tool-call')
    const outcome = events.find(event => event.type === 'voice-edge/tool-result')
    expect(call?.data.callId).toBe('call-1')
    expect(outcome?.data.isError).toBe(false)
    expect(outcome?.data.text).toBe('echo: hello harness')
  }, 30_000)

  it('a finish event appends the marker and flushes', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-4', model: 'm' })
    const finished = await post(ctx, '/event', {
      conversation_key: 'conv-4',
      type: 'voice-edge/finish',
      sequence: 7,
      status: 'completed',
    })
    expect(finished.status).toBe(200)
    expect(finished.payload['synced']).toBe(true)
    // No persistence backend in this composition: the checkpoint ran, but no
    // durability listener participated.
    expect(finished.payload['flushed']).toBe(false)
    const event = sessionOf(ctx, 'conv-4').snapshotEvents().find(e => e.type === 'voice-edge/finish')
    expect(event?.data.sequence).toBe(7)
    expect(event?.data.status).toBe('completed')
  }, 30_000)

  it('joins every conversation agent to the configured preset when a roster is composed', async () => {
    const ctx = await boot({ roster: true, preset: 'voice' })
    const bound = await post(ctx, '/session/bind', { conversation_key: 'conv-5', model: 'm' })
    expect(bound.status).toBe(200)
    const tools = bound.payload['tools'] as { name: string }[]
    // The preset composition's tool joins the global layer's tool: the agent
    // sees both, so a preset roster no longer blanks the bridge's tool catalog.
    expect(tools.map(tool => tool.name)).toContain('ve_echo')
    expect(tools.map(tool => tool.name)).toContain('ve_preset_tool')
    expect(sessionOf(ctx, 'conv-5').header.agentPreset).toBe('voice')
  }, 30_000)

  it('joins the roster default when no preset is configured', async () => {
    const ctx = await boot({ roster: true })
    await post(ctx, '/session/bind', { conversation_key: 'conv-6', model: 'm' })
    expect(sessionOf(ctx, 'conv-6').header.agentPreset).toBe('standard')
  }, 30_000)

  it('answers 503 when the configured preset is unknown to the roster', async () => {
    const ctx = await boot({ roster: true, preset: 'missing' })
    const failed = await post(ctx, '/session/bind', { conversation_key: 'conv-7', model: 'm' })
    expect(failed.status).toBe(503)
    expect((failed.payload['error'] as { type: string }).type).toBe('agent_unavailable')
  }, 30_000)

  it('adopts the persisted turn-1 session after a restart instead of splitting or losing the turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-voice-edge-restart-'))
    // Turn 1 binds by boot key alone (no assistant reply exists yet).
    let ctx = await boot({ persist: dir })
    const first = await post(ctx, '/session/bind', { conversation_key: 'boot-K', boot_key: 'boot-K', model: 'm' })
    expect(first.status).toBe(200)
    await post(ctx, '/event', {
      conversation_key: 'boot-K',
      type: 'voice-edge/sync',
      request_id: 'req-boot',
      model: 'm',
      messages: [{ role: 'user', text: 'hello' }],
    })
    await post(ctx, '/event', { conversation_key: 'boot-K', type: 'voice-edge/finish' })
    await ctx.fiber.dispose()

    // "Restart": same durable root, empty in-memory alias tables. Turn 2
    // arrives claiming the strong full key while still presenting the boot key.
    ctx = await boot({ persist: dir })
    const second = await post(ctx, '/session/bind', {
      conversation_key: 'full-K',
      boot_key: 'boot-K',
      full_key: 'full-K',
      model: 'm',
    })
    expect(second.status).toBe(200)
    // The turn-1 session was resumed, not re-created: one conversation, one id.
    expect(second.payload['harness_session_id']).toBe(first.payload['harness_session_id'])
    expect(ctx.sessions.list().filter(s => s.id.startsWith('voice-edge-'))).toHaveLength(1)

    // Turn-2 events land on the adopted session and the finish flushes
    // durably — the pre-fix behavior here was a fresh same-id session whose
    // materialization the backend rejects, failing the whole turn with 500.
    await post(ctx, '/event', {
      conversation_key: 'full-K',
      type: 'voice-edge/sync',
      request_id: 'req-full',
      model: 'm',
      messages: [{ role: 'user', text: 'second turn' }],
    })
    await post(ctx, '/event', {
      conversation_key: 'full-K',
      type: 'voice-edge/model-event',
      sequence: 1,
      kind: 'step',
      text: 'second turn reply',
    })
    const finish = await post(ctx, '/event', { conversation_key: 'full-K', type: 'voice-edge/finish' })
    expect(finish.status).toBe(200)
    expect(finish.payload['flushed']).toBe(true)
    const adopted = ctx.sessions.get(SessionId(String(second.payload['harness_session_id'])))
    expect(adopted?.snapshotEvents().filter(event => event.type === 'voice-edge/sync')).toHaveLength(2)
  }, 60_000)

  it('re-attaches a live agent another host entry resumed on the mirrored session (no 503)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-voice-edge-weblive-'))
    // Turn 1 binds by boot key and flushes durably.
    let ctx = await boot({ persist: dir })
    const first = await post(ctx, '/session/bind', { conversation_key: 'boot-L', boot_key: 'boot-L', model: 'm' })
    expect(first.status).toBe(200)
    await post(ctx, '/event', { conversation_key: 'boot-L', type: 'voice-edge/finish' })
    await ctx.fiber.dispose()

    // Harness "restart", then the Web client (apiproxy ensureAgent) resumes
    // the persisted mirrored session as an agent BEFORE voice_edge.py speaks:
    // the session is live with an agent while the bridge's tables are empty.
    ctx = await boot({ persist: dir })
    await ctx.agents.resume({ resumeSessionId: SessionId(String(first.payload['harness_session_id'])) })

    // Turn 2 claims the full key: the live agent on the boot-key session is
    // the binding — pre-fix this resume collided with the live session (503
    // agent_unavailable).
    const second = await post(ctx, '/session/bind', {
      conversation_key: 'full-L',
      boot_key: 'boot-L',
      full_key: 'full-L',
      model: 'm',
    })
    expect(second.status).toBe(200)
    expect(second.payload['harness_session_id']).toBe(first.payload['harness_session_id'])
    const mirrored = await post(ctx, '/event', {
      conversation_key: 'full-L',
      type: 'voice-edge/sync',
      messages: [{ role: 'user', text: 'web client was here' }],
    })
    expect(mirrored.status).toBe(200)
  }, 60_000)

  it('a durable delete drops the bound conversation; the next bind recreates fresh', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-voice-edge-delete-'))
    const ctx = await boot({ persist: dir })
    const bound = await post(ctx, '/session/bind', { conversation_key: 'boot-D', boot_key: 'boot-D', model: 'm' })
    expect(bound.status).toBe(200)
    await post(ctx, '/event', {
      conversation_key: 'boot-D',
      type: 'voice-edge/sync',
      request_id: 'r1',
      model: 'm',
      messages: [{ role: 'user', text: 'before delete' }],
    })
    await post(ctx, '/event', { conversation_key: 'boot-D', type: 'voice-edge/finish' })
    const sessionId = SessionId(String(bound.payload['harness_session_id']))
    expect(ctx.agents.get(sessionId)).toBeDefined()
    expect(ctx.sessions.get(sessionId)).toBeDefined()

    // The product path workspace.deleteSession runs: the registry's structural
    // dispose (agent and session leave the registries, session/disposed fires),
    // then the durable log delete the workspace registry performs on the
    // now-dead session. Between the two, the registry's session-known probe
    // lists persistence — the point where the coordinator's retirement drain
    // ("retry the delete once it settles") settles, so the delete sees the
    // session as dead rather than still-live.
    expect(await ctx.agents.dispose(sessionId)).toBe(true)
    await ctx.sessionPersistence.list()
    await ctx.sessionPersistence.delete?.(sessionId)
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
    expect(ctx.agents.get(sessionId)).toBeUndefined()

    // The session/disposed listener dropped the bridge's conversation record:
    // the same key rebinds onto a fresh session — no stale agent reference, no
    // adoption of the deleted log, no pre-delete mirror content.
    const rebound = await post(ctx, '/session/bind', { conversation_key: 'boot-D', boot_key: 'boot-D', model: 'm' })
    expect(rebound.status).toBe(200)
    expect(rebound.payload['harness_session_id']).toBe(String(sessionId))
    const events = ctx.sessions.get(sessionId)?.snapshotEvents() ?? []
    expect(events.filter(event => event.type === 'voice-edge/sync')).toHaveLength(0)
    expect(events.filter(event => event.type === 'session/title')).toHaveLength(1)
  }, 60_000)

  /** Continue's generateTitle instruction: fixed opener, conversation content, fixed tail. */
  const TITLE_PROMPT = [
    'Given the following chat history, please reply with a title for the chat that is 3-4 words in length,',
    'all words used should be directly related to the content of the chat,',
    'no additional text or explanation, you don\'t need ending punctuation.',
  ].join(' ')

  it('folds a Continue generate-title turn into session/title instead of mirror bubbles', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-title', model: 'm' })
    // One ordinary turn so the session has mirrored content.
    await post(ctx, '/event', {
      conversation_key: 'conv-title',
      type: 'voice-edge/sync',
      messages: [{ role: 'user', text: 'help me fix a bug' }],
    })
    await post(ctx, '/event', {
      conversation_key: 'conv-title',
      type: 'voice-edge/model-event',
      sequence: 1,
      kind: 'step',
      text: 'sure, looking',
    })
    await post(ctx, '/event', { conversation_key: 'conv-title', type: 'voice-edge/finish' })

    // The generate-title turn: instruction arrives as a fresh user turn, the
    // model replies with the title text, the turn finishes.
    const turn = await post(ctx, '/event', {
      conversation_key: 'conv-title',
      type: 'voice-edge/sync',
      messages: [{ role: 'user', text: TITLE_PROMPT }],
    })
    expect(turn.status).toBe(200)
    await post(ctx, '/event', {
      conversation_key: 'conv-title',
      type: 'voice-edge/model-event',
      sequence: 2,
      kind: 'step',
      text: 'Bug Fixing Help',
    })
    await post(ctx, '/event', { conversation_key: 'conv-title', type: 'voice-edge/finish' })

    const events = sessionOf(ctx, 'conv-title').snapshotEvents()
    // The title turn mirrored nothing: still exactly the ordinary turn's events.
    expect(events.filter(event => event.type === 'voice-edge/sync')).toHaveLength(1)
    expect(events.filter(event => event.type === 'voice-edge/model-event')).toHaveLength(1)
    expect(events.filter(event => event.type === 'voice-edge/finish')).toHaveLength(2)
    // The reply became the title, replacing the placeholder.
    const titles = events.filter(event => event.type === 'session/title')
    expect(titles).toHaveLength(2)
    expect(titles.at(-1)?.data.title).toBe('Bug Fixing Help')
    expect(titles.at(-1)?.data.source).toEqual({ kind: 'user' })
  }, 30_000)

  it('a standing title skips detection: the generate-title turn mirrors as ordinary content', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-pin', model: 'm' })
    // A user rename pins a title before any generation arrives.
    sessionOf(ctx, 'conv-pin').append('session/title', {
      title: 'User Named This',
      messageSeqs: [],
      source: { kind: 'user' },
    })
    await post(ctx, '/event', {
      conversation_key: 'conv-pin',
      type: 'voice-edge/sync',
      messages: [{ role: 'user', text: TITLE_PROMPT }],
    })
    await post(ctx, '/event', {
      conversation_key: 'conv-pin',
      type: 'voice-edge/model-event',
      sequence: 1,
      kind: 'step',
      text: 'Ignored Generation',
    })
    await post(ctx, '/event', { conversation_key: 'conv-pin', type: 'voice-edge/finish' })
    const session = sessionOf(ctx, 'conv-pin')
    const titles = session.snapshotEvents().filter(event => event.type === 'session/title')
    expect(titles.at(-1)?.data.title).toBe('User Named This')
    // With a standing title the turn is not folded: it mirrors normally.
    expect(session.snapshotEvents().filter(event => event.type === 'voice-edge/sync')).toHaveLength(1)
    expect(session.snapshotEvents().filter(event => event.type === 'voice-edge/model-event')).toHaveLength(1)
  }, 30_000)

  it('keeps an earlier generated title across a second generate-title turn', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-regen', model: 'm' })
    for (const reply of ['First Title', 'Second Title']) {
      await post(ctx, '/event', {
        conversation_key: 'conv-regen',
        type: 'voice-edge/sync',
        messages: [{ role: 'user', text: TITLE_PROMPT }],
      })
      await post(ctx, '/event', {
        conversation_key: 'conv-regen',
        type: 'voice-edge/model-event',
        sequence: 1,
        kind: 'step',
        text: reply,
      })
      await post(ctx, '/event', { conversation_key: 'conv-regen', type: 'voice-edge/finish' })
    }
    const session = sessionOf(ctx, 'conv-regen')
    const titles = session.snapshotEvents().filter(event => event.type === 'session/title')
    expect(titles.at(-1)?.data.title).toBe('First Title')
    // The first turn folded (placeholder replaced); once the title stood the
    // second turn mirrored as ordinary content.
    expect(session.snapshotEvents().filter(event => event.type === 'voice-edge/sync')).toHaveLength(1)
  }, 30_000)

  it('BUG_REPRO(VE-P0-05): deduplicates concurrent /session/bind across same key and boot_key/full_key', async () => {
    const ctx = await boot()
    let createCalls = 0
    const origCreate = ctx.agents.create.bind(ctx.agents)
    ctx.agents.create = async (options) => {
      createCalls += 1
      await new Promise(resolve => setTimeout(resolve, 40))
      return origCreate(options)
    }

    const [a, b, c] = await Promise.all([
      post(ctx, '/session/bind', { boot_key: 'sf-boot', model: 'm' }),
      post(ctx, '/session/bind', { boot_key: 'sf-boot', full_key: 'sf-full', model: 'm' }),
      post(ctx, '/session/bind', { conversation_key: 'sf-boot', boot_key: 'sf-boot', model: 'm' }),
    ])
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(c.status).toBe(200)
    expect(createCalls).toBe(1)
    expect(b.payload['harness_session_id']).toBe(a.payload['harness_session_id'])
    expect(c.payload['harness_session_id']).toBe(a.payload['harness_session_id'])
  }, 30_000)

  it('BUG_REPRO(ARCH-P1-01): disposes orphan handle and returns 409 when agent is removed mid-bind', async () => {
    const ctx = await boot()
    let handleDisposed = false
    const origCreate = ctx.agents.create.bind(ctx.agents)
    ctx.agents.create = async (options) => {
      const handle = await origCreate(options)
      // Simulate the agent being removed from the registry before bind commits.
      await ctx.agents.dispose(handle.agent.id)
      return {
        agent: handle.agent,
        dispose: async () => {
          handleDisposed = true
          await handle.dispose()
        },
      }
    }

    const res = await post(ctx, '/session/bind', { conversation_key: 'mid-bind-gone', model: 'm' })
    expect(res.status).toBe(409)
    expect((res.payload['error'] as { type: string }).type).toBe('unknown_conversation')
    expect(handleDisposed).toBe(true)
  }, 30_000)

  it('BUG_REPRO(VE-P0-06): rejects invalid sequence values and falls back missing sync request_id/model to unknown', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-seq', model: 'm' })

    const syncRes = await post(ctx, '/event', {
      conversation_key: 'conv-seq',
      type: 'voice-edge/sync',
      messages: [{ role: 'user', text: 'hello' }],
    })
    expect(syncRes.status).toBe(200)
    const syncEvent = sessionOf(ctx, 'conv-seq').snapshotEvents().find(e => e.type === 'voice-edge/sync')
    expect(syncEvent?.data.requestId).toBe('unknown')
    expect(syncEvent?.data.model).toBe('unknown')

    for (const badSeq of [-1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
      const bad = await post(ctx, '/event', {
        conversation_key: 'conv-seq',
        type: 'voice-edge/model-event',
        sequence: badSeq,
        kind: 'step',
        text: 'bad',
      })
      expect(bad.status).toBe(400)
      expect((bad.payload['error'] as { type: string }).type).toBe('invalid_sequence')
    }

    // Sequence remains clean and monotonic after rejected requests.
    const ok = await post(ctx, '/event', {
      conversation_key: 'conv-seq',
      type: 'voice-edge/model-event',
      kind: 'step',
      text: 'good',
    })
    expect(ok.status).toBe(200)
    expect(ok.payload['sequence']).toBe(2)
  }, 30_000)

  it('BUG_REPRO(VE-P1-01): autoApprove approves bridge-owned agents only, not adopted live agents', async () => {
    const ctx = await boot({ autoApprove: true })
    // 1. Owned agent created by bridge.
    const ownedRes = await post(ctx, '/session/bind', { conversation_key: 'owned-approval', model: 'm' })
    expect(ownedRes.status).toBe(200)
    const ownedAgent = ctx.agents.get(SessionId(String(ownedRes.payload['harness_session_id'])))
    expect(ownedAgent).toBeDefined()

    // 2. Pre-existing live agent adopted by bridge (handle === undefined).
    const adoptedSessionId = sessionIdFor('adopted-approval')
    const externalHandle = await ctx.agents.create({ sessionId: adoptedSessionId })
    const adoptedRes = await post(ctx, '/session/bind', { conversation_key: 'adopted-approval', model: 'm' })
    expect(adoptedRes.status).toBe(200)

    expect(await ctx.waterfall(
      'approval/request',
      {
        agent: ownedAgent!,
        toolName: 've_echo',
      },
      () => Promise.resolve<ApprovalOutcome>('unavailable'),
    )).toBe('allowed-once')

    expect(await ctx.waterfall(
      'approval/request',
      {
        agent: externalHandle.agent,
        toolName: 've_echo',
      },
      () => Promise.resolve<ApprovalOutcome>('unavailable'),
    )).toBe('unavailable')
  }, 30_000)

  it('BUG_REPRO(VE-P1-02): appends paired error voice-edge/tool-result when tool execution throws or returns empty', async () => {
    const ctx = await boot()
    await post(ctx, '/session/bind', { conversation_key: 'conv-tool-err', model: 'm' })

    const origExecute = ctx.tools.execute.bind(ctx.tools)
    ctx.tools.execute = () => Promise.reject(new Error('boom-executor'))

    const failed = await post(ctx, '/tool/execute', {
      conversation_key: 'conv-tool-err',
      call_id: 'call-err-1',
      name: 've_echo',
      arguments: { text: 'x' },
    })
    expect(failed.status).toBe(500)

    ctx.tools.execute = () => Promise.resolve({ results: [], additionalContexts: [], concluded: false })
    const empty = await post(ctx, '/tool/execute', {
      conversation_key: 'conv-tool-err',
      call_id: 'call-err-2',
      name: 've_echo',
      arguments: { text: 'y' },
    })
    expect(empty.status).toBe(500)
    ctx.tools.execute = origExecute

    const events = sessionOf(ctx, 'conv-tool-err').snapshotEvents()
    const results = events.filter(e => e.type === 'voice-edge/tool-result')
    expect(results).toHaveLength(2)
    expect(results[0]?.data.callId).toBe('call-err-1')
    expect(results[0]?.data.isError).toBe(true)
    expect(results[0]?.data.text).toContain('boom-executor')
    expect(results[1]?.data.callId).toBe('call-err-2')
    expect(results[1]?.data.isError).toBe(true)
    expect(results[1]?.data.text).toContain('no result')
  }, 30_000)

  it('BUG_REPRO(VE-P1-03): teardown isolates handle.dispose() errors so all remaining conversations still dispose', async () => {
    const ctx = await boot()
    let disposeCount = 0
    const origCreate = ctx.agents.create.bind(ctx.agents)
    let first = true
    ctx.agents.create = async (options) => {
      const handle = await origCreate(options)
      const isFirst = first
      first = false
      return {
        agent: handle.agent,
        dispose: async () => {
          disposeCount += 1
          await handle.dispose()
          if (isFirst) throw new Error('simulated dispose failure')
        },
      }
    }

    await post(ctx, '/session/bind', { conversation_key: 'td-1', model: 'm' })
    await post(ctx, '/session/bind', { conversation_key: 'td-2', model: 'm' })
    await ctx.fiber.dispose()
    context = undefined
    expect(disposeCount).toBe(2)
  }, 30_000)

  it('BUG_REPRO(VE-P1-04 & VE-P1-07 & VE-P2-01): validates config before installing global side effects', () => {
    const fetchBefore = globalThis.fetch
    const dummyCtx = new Context()
    const makeConfig = (overrides: Partial<VoiceEdge.Config>): VoiceEdge.Config => ({
      path: overrides.path ?? '/api/voice-edge',
      token: overrides.token ?? 'valid-token',
      autoApprove: overrides.autoApprove ?? true,
      maxBodyBytes: overrides.maxBodyBytes ?? 1024,
      toolTimeoutMs: overrides.toolTimeoutMs ?? 1000,
      maxConversations: overrides.maxConversations ?? 4,
    })
    const invalidConfigs: VoiceEdge.Config[] = [
      makeConfig({ token: '   ' }),
      makeConfig({ token: ' padded ' }),
      makeConfig({ path: '/' }),
      makeConfig({ path: 'api/voice-edge' }),
      makeConfig({ maxBodyBytes: 0 }),
      makeConfig({ toolTimeoutMs: 0 }),
      makeConfig({ maxConversations: 0 }),
    ]
    for (const cfg of invalidConfigs) {
      expect(() => { VoiceEdge.apply(dummyCtx, cfg) }).toThrow()
      expect(globalThis.fetch).toBe(fetchBefore)
    }
  })

  it('BUG_REPRO(VE-P1-04): evict protects active tool executions and newly bound conversation', async () => {
    const ctx = await boot({ maxConversations: 1 })
    let releaseTool!: () => void
    let toolStarted!: () => void
    const startedPromise = new Promise<void>((resolve) => { toolStarted = resolve })
    const gatePromise = new Promise<void>((resolve) => { releaseTool = resolve })

    ctx.tools.register(defineTool({
      name: 've_hold',
      description: 'Hold until released.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [{ type: 'text', text: 'held' }],
      },
      async execute() {
        toolStarted()
        await gatePromise
        return {}
      },
    }))

    await post(ctx, '/session/bind', { conversation_key: 'active-conv', model: 'm' })
    const inFlight = post(ctx, '/tool/execute', {
      conversation_key: 'active-conv',
      call_id: 'hold-1',
      name: 've_hold',
      arguments: {},
    })
    await startedPromise

    // Binding a second conversation while maxConversations=1 must NOT evict active-conv or itself.
    const second = await post(ctx, '/session/bind', { conversation_key: 'new-conv', model: 'm' })
    expect(second.status).toBe(200)

    releaseTool()
    const toolRes = await inFlight
    expect(toolRes.status).toBe(200)

    // Now that active-conv is idle, binding a third conversation evicts active-conv (oldest).
    const third = await post(ctx, '/session/bind', { conversation_key: 'third-conv', model: 'm' })
    expect(third.status).toBe(200)
    const stale = await post(ctx, '/event', {
      conversation_key: 'active-conv',
      type: 'voice-edge/sync',
      messages: [{ role: 'user', text: 'after evict' }],
    })
    expect(stale.status).toBe(409)
  }, 30_000)

  it('BUG_REPRO(VE-P1-05 & ARCH-P1-02): session/disposed aborts in-flight tool, skips tool-result append, and fails queued finish with 409', async () => {
    const ctx = await boot()
    let toolStarted!: () => void
    let observedAbort = false
    const startedPromise = new Promise<void>((resolve) => { toolStarted = resolve })

    ctx.tools.register(defineTool({
      name: 've_wait_abort',
      description: 'Waits for abort signal.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [{ type: 'text', text: 'done' }],
      },
      execute(_args, toolCtx) {
        toolStarted()
        return new Promise((_resolve, reject) => {
          toolCtx.signal.addEventListener('abort', () => {
            observedAbort = true
            reject(new Error('aborted'))
          }, { once: true })
        })
      },
    }))

    const bound = await post(ctx, '/session/bind', { conversation_key: 'conv-dispose-race', model: 'm' })
    const sid = SessionId(String(bound.payload['harness_session_id']))
    const session = ctx.sessions.get(sid)!

    const toolPromise = post(ctx, '/tool/execute', {
      conversation_key: 'conv-dispose-race',
      call_id: 'call-race-1',
      name: 've_wait_abort',
      arguments: {},
    })
    await startedPromise

    // Queue a finish event behind the in-flight tool chain, then dispose the session.
    const finishPromise = post(ctx, '/event', {
      conversation_key: 'conv-dispose-race',
      type: 'voice-edge/finish',
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    await ctx.agents.dispose(sid)

    const [toolRes, finishRes] = await Promise.all([toolPromise, finishPromise])
    expect(observedAbort).toBe(true)
    expect(toolRes.status).toBe(409)
    expect(finishRes.status).toBe(409)
    expect(session.snapshotEvents().filter(e => e.type === 'voice-edge/tool-result')).toHaveLength(0)
  }, 30_000)

  it('BUG_REPRO(VE-P1-06): alias collision does not overwrite another active conversation', async () => {
    const ctx = await boot()
    const first = await post(ctx, '/session/bind', { conversation_key: 'conv-A', boot_key: 'shared-boot', model: 'm' })
    expect(first.status).toBe(200)
    // Bind a distinct conversation whose full_key collides with conv-A's canonical key.
    const second = await post(ctx, '/session/bind', { conversation_key: 'conv-B', model: 'm' })
    expect(second.status).toBe(200)
    // Re-bind conv-B while also presenting conv-A as boot_key: lookup hits conv-B first,
    // and alias registration must NOT overwrite conv-A.
    const rebindB = await post(ctx, '/session/bind', {
      conversation_key: 'conv-B',
      boot_key: 'conv-A',
      model: 'm',
    })
    expect(rebindB.status).toBe(200)
    expect(rebindB.payload['harness_session_id']).toBe(second.payload['harness_session_id'])

    // conv-A must still route to its own session, not conv-B.
    const checkA = await post(ctx, '/session/bind', { conversation_key: 'conv-A', model: 'm' })
    expect(checkA.status).toBe(200)
    expect(checkA.payload['harness_session_id']).toBe(first.payload['harness_session_id'])
  }, 30_000)

  it('BUG_REPRO(VE-P1-07 & ARCH-P1-03): oversized request body returns 413 with connection: close', async () => {
    const ctx = await boot({ maxBodyBytes: 128 })
    const response = await fetch(`http://127.0.0.1:${String(ctx.webServer.port)}/api/voice-edge/session/bind`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ conversation_key: 'k-big', padding: 'x'.repeat(512) }),
    })
    expect(response.status).toBe(413)
    expect(response.headers.get('connection')?.toLowerCase()).toBe('close')
    const payload = await response.json() as { error: { type: string } }
    expect(payload.error.type).toBe('body_too_large')
  }, 30_000)

  it('BUG_REPRO(VE-P1-08): aborts tool signal on timeout and on client disconnect', async () => {
    const ctx = await boot({ toolTimeoutMs: 120 })
    let timeoutAborted = false
    let disconnectAborted = false
    let disconnectStarted!: () => void
    const disconnectStartedPromise = new Promise<void>((resolve) => { disconnectStarted = resolve })

    ctx.tools.register(defineTool({
      name: 've_slow_timeout',
      description: 'Never resolves unless aborted.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [{ type: 'text', text: 'never' }],
      },
      execute(_args, toolCtx) {
        return new Promise((_resolve, reject) => {
          toolCtx.signal.addEventListener('abort', () => {
            timeoutAborted = true
            reject(new Error('tool timed out'))
          }, { once: true })
        })
      },
    }))

    ctx.tools.register(defineTool({
      name: 've_slow_disconnect',
      description: 'Waits for client disconnect.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [{ type: 'text', text: 'never' }],
      },
      execute(_args, toolCtx) {
        disconnectStarted()
        return new Promise((_resolve, reject) => {
          toolCtx.signal.addEventListener('abort', () => {
            disconnectAborted = true
            reject(new Error('client gone'))
          }, { once: true })
        })
      },
    }))

    await post(ctx, '/session/bind', { conversation_key: 'conv-abort', model: 'm' })
    const timedOut = await post(ctx, '/tool/execute', {
      conversation_key: 'conv-abort',
      call_id: 'call-timeout',
      name: 've_slow_timeout',
      arguments: {},
    })
    expect(timedOut.status).toBe(200)
    expect(timeoutAborted).toBe(true)
    expect((timedOut.payload['tool_result'] as { isError: boolean }).isError).toBe(true)

    // Client disconnect test on a second conversation with longer timeout.
    await ctx.fiber.dispose()
    const ctx2 = await boot({ toolTimeoutMs: 10_000 })
    ctx2.tools.register(defineTool({
      name: 've_slow_disconnect',
      description: 'Waits for client disconnect.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [{ type: 'text', text: 'never' }],
      },
      execute(_args, toolCtx) {
        disconnectStarted()
        return new Promise((_resolve, reject) => {
          toolCtx.signal.addEventListener('abort', () => {
            disconnectAborted = true
            reject(new Error('client gone'))
          }, { once: true })
        })
      },
    }))
    await post(ctx2, '/session/bind', { conversation_key: 'conv-disc', model: 'm' })
    const clientAbort = new AbortController()
    const reqPromise = fetch(`http://127.0.0.1:${String(ctx2.webServer.port)}/api/voice-edge/tool/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        conversation_key: 'conv-disc',
        call_id: 'call-disc',
        name: 've_slow_disconnect',
        arguments: {},
      }),
      signal: clientAbort.signal,
    }).catch(() => undefined)
    await disconnectStartedPromise
    clientAbort.abort()
    await reqPromise
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(disconnectAborted).toBe(true)
  }, 30_000)

  it('PRESERVATION(VE-P2-02 & VE-P2-03 & VE-P2-04): health methods, Allow headers, early tool validation, and full_key probe', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-voice-edge-p2-'))
    let ctx = await boot({ persist: dir })
    const baseUrl = `http://127.0.0.1:${String(ctx.webServer.port)}/api/voice-edge`
    const authHeaders = { authorization: `Bearer ${TOKEN}` }

    const healthGet = await fetch(baseUrl, { method: 'GET', headers: authHeaders })
    expect(healthGet.status).toBe(200)
    expect(await healthGet.json()).toEqual({ ok: true, plugin: 'voice-edge' })

    const healthHead = await fetch(baseUrl, { method: 'HEAD', headers: authHeaders })
    expect(healthHead.status).toBe(200)
    expect(await healthHead.text()).toBe('')

    const healthPost = await fetch(baseUrl, { method: 'POST', headers: authHeaders })
    expect(healthPost.status).toBe(405)
    expect(healthPost.headers.get('allow')).toBe('GET, HEAD')

    const bindGet = await fetch(`${baseUrl}/session/bind`, { method: 'GET', headers: authHeaders })
    expect(bindGet.status).toBe(405)
    expect(bindGet.headers.get('allow')).toBe('POST')

    // VE-P2-03: missing call_id/name fails 400 immediately without blocking on convo.chain.
    let releaseBlocker!: () => void
    let blockerStarted!: () => void
    const blockerStartedPromise = new Promise<void>((resolve) => { blockerStarted = resolve })
    const blockerGate = new Promise<void>((resolve) => { releaseBlocker = resolve })
    ctx.tools.register(defineTool({
      name: 've_blocker',
      description: 'Blocks until released.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [{ type: 'text', text: 'unblocked' }],
      },
      async execute() {
        blockerStarted()
        await blockerGate
        return {}
      },
    }))
    await post(ctx, '/session/bind', { conversation_key: 'full-probe-key', model: 'm' })
    const blockingTool = post(ctx, '/tool/execute', {
      conversation_key: 'full-probe-key',
      call_id: 'blk-1',
      name: 've_blocker',
      arguments: {},
    })
    await blockerStartedPromise

    const missingCall = await post(ctx, '/tool/execute', {
      conversation_key: 'full-probe-key',
      name: 've_echo',
    })
    expect(missingCall.status).toBe(400)
    expect((missingCall.payload['error'] as { type: string }).type).toBe('missing_call')

    releaseBlocker()
    await blockingTool
    await post(ctx, '/event', { conversation_key: 'full-probe-key', type: 'voice-edge/finish' })
    const origSid = sessionIdFor('full-probe-key')
    await ctx.fiber.dispose()

    // VE-P2-04: after restart, bind claiming a new conversation_key with full_key='full-probe-key'
    // still probes full_key and resumes the existing persisted session.
    ctx = await boot({ persist: dir })
    const resumed = await post(ctx, '/session/bind', {
      conversation_key: 'new-claimed-key',
      full_key: 'full-probe-key',
      boot_key: 'other-boot-key',
      model: 'm',
    })
    expect(resumed.status).toBe(200)
    expect(resumed.payload['harness_session_id']).toBe(String(origSid))
  }, 60_000)

  it('exposes read-only ctx.voiceEdge and enforces archiving/archived/delete-tombstone 409 admission', async () => {
    const ctx = await boot()
    const key = 'archive-tombstone-key'
    const sid = sessionIdFor(key)
    const otherKey = 'secondary-candidate-key'
    const otherSid = sessionIdFor(otherKey)

    expect(ctx.voiceEdge.isMirrorSession(sid)).toBe(true)
    expect(ctx.voiceEdge.isMirrorSession(SessionId('standard-session-1'))).toBe(false)
    expect(ctx.voiceEdge.hasActiveTools(sid)).toBe(false)
    expect(ctx.voiceEdge.getSessionState(sid)).toEqual({
      bound: false,
      activeTools: 0,
      hasPendingBind: false,
    })

    const archiveStates = new Map<SessionId, SessionArchiveState>()
    const deleteStates = new Map<SessionId, SessionDeleteState>()
    const activeTokens = new Map<SessionId, SessionDeleteRecoveryToken>()
    let recoverCalls = 0
    let failRecovery = false

    ctx.provide('workspaceRegistry', {
      get archivedSessionIds() {
        return [...archiveStates.entries()]
          .filter(([, state]) => state === 'archived')
          .map(([id]) => id)
      },
      getSessionArchiveState: (id: SessionId) => archiveStates.get(id),
      getSessionDeleteState: (id: SessionId) => deleteStates.get(id),
      isValidRecoveryToken: (id: SessionId, token: unknown) => token !== undefined && activeTokens.get(id) === token,
      recoverFailedDelete: async <T>(
        id: SessionId,
        recoverFn: (token: SessionDeleteRecoveryToken) => Promise<T>,
      ): Promise<T> => {
        recoverCalls += 1
        if (failRecovery) throw new Error('simulated recovery failure')
        const token: SessionDeleteRecoveryToken = { sessionId: id }
        deleteStates.set(id, 'recovering')
        activeTokens.set(id, token)
        try {
          const value = await recoverFn(token)
          deleteStates.delete(id)
          return value
        } catch (error) {
          deleteStates.set(id, 'delete-failed')
          throw error
        } finally {
          if (activeTokens.get(id) === token) activeTokens.delete(id)
        }
      },
    } as never)

    const bound = await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })
    expect(bound.status).toBe(200)
    expect(ctx.voiceEdge.getSessionState(sid)).toEqual({
      bound: true,
      activeTools: 0,
      hasPendingBind: false,
    })

    // Archiving TOCTOU window: all HTTP write endpoints return 409 session_archiving.
    archiveStates.set(sid, 'archiving')
    const archivingEvent = await post(ctx, '/event', {
      conversation_key: key,
      type: 'voice-edge/sync',
      request_id: 'r1',
      model: 'm',
      messages: [{ role: 'user', text: 'hello' }],
    })
    expect(archivingEvent.status).toBe(409)
    expect(archivingEvent.payload).toMatchObject({
      synced: false,
      error: { type: 'session_archiving' },
    })

    const archivingTool = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'c1',
      name: 've_echo',
      arguments: { value: 'hi' },
    })
    expect(archivingTool.status).toBe(409)
    expect(archivingTool.payload).toMatchObject({
      synced: false,
      error: { type: 'session_archiving' },
    })

    // Secondary candidate (boot_key) in archiving state also blocks /session/bind.
    const archivingBind = await post(ctx, '/session/bind', {
      conversation_key: otherKey,
      boot_key: key,
      model: 'm',
    })
    expect(archivingBind.status).toBe(409)
    expect(archivingBind.payload).toMatchObject({
      synced: false,
      error: { type: 'session_archiving' },
    })

    // Committed archived state -> 409 session_archived.
    archiveStates.set(sid, 'archived')
    const archivedEvent = await post(ctx, '/event', {
      conversation_key: key,
      type: 'voice-edge/model-event',
      text: 'reply',
    })
    expect(archivedEvent.status).toBe(409)
    expect(archivedEvent.payload).toMatchObject({
      synced: false,
      error: { type: 'session_archived' },
    })
    archiveStates.delete(sid)

    // Delete tombstones: deleting & cleanup-pending -> 409 session_deleting.
    for (const state of ['deleting', 'cleanup-pending'] as const) {
      deleteStates.set(sid, state)
      const resBind = await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })
      expect(resBind.status).toBe(409)
      expect(resBind.payload).toMatchObject({ synced: false, error: { type: 'session_deleting' } })
      const resEvt = await post(ctx, '/event', { conversation_key: key, type: 'voice-edge/model-event', text: 'x' })
      expect(resEvt.status).toBe(409)
      expect(resEvt.payload).toMatchObject({ synced: false, error: { type: 'session_deleting' } })
      const resTool = await post(ctx, '/tool/execute', {
        conversation_key: key,
        call_id: `del-${state}`,
        name: 've_echo',
        arguments: { value: 'x' },
      })
      expect(resTool.status).toBe(409)
      expect(resTool.payload).toMatchObject({ synced: false, error: { type: 'session_deleting' } })
    }

    // recovering -> 409 session_recovery_required on all endpoints.
    deleteStates.set(sid, 'recovering')
    const recBind = await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })
    expect(recBind.status).toBe(409)
    expect(recBind.payload).toMatchObject({ synced: false, error: { type: 'session_recovery_required' } })

    // delete-failed -> 409 session_recovery_required on /event and /tool/execute,
    // controlled recovery on /session/bind (503 on failure, 200 on success).
    deleteStates.set(sid, 'delete-failed')
    const dfEvent = await post(ctx, '/event', { conversation_key: key, type: 'voice-edge/model-event', text: 'x' })
    expect(dfEvent.status).toBe(409)
    expect(dfEvent.payload).toMatchObject({ synced: false, error: { type: 'session_recovery_required' } })
    const dfTool = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'df-1',
      name: 've_echo',
      arguments: { value: 'x' },
    })
    expect(dfTool.status).toBe(409)
    expect(dfTool.payload).toMatchObject({ synced: false, error: { type: 'session_recovery_required' } })

    failRecovery = true
    const failedRecBind = await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })
    expect(failedRecBind.status).toBe(503)
    expect(deleteStates.get(sid)).toBe('delete-failed')

    failRecovery = false
    const okRecBind = await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })
    expect(okRecBind.status).toBe(200)
    expect(recoverCalls).toBe(2)
    expect(deleteStates.has(sid)).toBe(false)
    expect(ctx.voiceEdge.getSessionState(sid).bound).toBe(true)
    expect(ctx.voiceEdge.getSessionState(otherSid).bound).toBe(false)
  })

  it('re-checks archive/delete admission in createConversation before appending default session/title', async () => {
    const ctx = await boot()
    const key = 'pre-title-check-key'
    const sid = sessionIdFor(key)
    const archiveStates = new Map<SessionId, SessionArchiveState>()

    ctx.provide('workspaceRegistry', {
      archivedSessionIds: [],
      getSessionArchiveState: (id: SessionId) => archiveStates.get(id),
      getSessionDeleteState: () => undefined,
    } as never)

    const appendedTypes: string[] = []
    let disposedCount = 0
    const origCreate = ctx.agents.create.bind(ctx.agents)
    ctx.agents.create = async (options: Parameters<typeof ctx.agents.create>[0]) => {
      const handle = await origCreate(options)
      const session = handle.agent.session
      const origAppend = session.append.bind(session)
      session.append = ((type: Parameters<typeof session.append>[0], data: Parameters<typeof session.append>[1]) => {
        appendedTypes.push(type)
        return origAppend(type, data)
      }) as typeof session.append
      const origDispose = handle.dispose.bind(handle)
      handle.dispose = async () => {
        disposedCount += 1
        await origDispose()
      }
      // Transition to 'archiving' right after create resolves and BEFORE default title append.
      archiveStates.set(sid, 'archiving')
      return handle
    }

    const res = await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })
    expect(res.status).toBe(409)
    expect(res.payload).toMatchObject({
      synced: false,
      error: { type: 'session_archiving' },
    })
    expect(appendedTypes).not.toContain('session/title')
    expect(disposedCount).toBe(1)
    expect(ctx.agents.get(sid)).toBeUndefined()
    expect(ctx.voiceEdge.getSessionState(sid).bound).toBe(false)
  })

  it('indexes all candidateSessionIds on shared pendingBinds and drains/stops cleanly on workspace lifecycle events', async () => {
    const ctx = await boot()
    const bootKey = 'pending-boot-key'
    const fullKey = 'pending-full-key'
    const bootSid = sessionIdFor(bootKey)
    const fullSid = sessionIdFor(fullKey)

    let releaseCreate!: () => void
    let createEntered!: () => void
    const createEnteredPromise = new Promise<void>((resolve) => { createEntered = resolve })
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve })
    const origCreate = ctx.agents.create.bind(ctx.agents)
    ctx.agents.create = async (options: Parameters<typeof ctx.agents.create>[0]) => {
      createEntered()
      await createGate
      return origCreate(options)
    }

    // Request 1 starts binding bootKey and pauses inside agents.create.
    const req1 = post(ctx, '/session/bind', { boot_key: bootKey, model: 'm' })
    await createEnteredPromise
    expect(ctx.voiceEdge.getSessionState(bootSid).hasPendingBind).toBe(true)

    // Request 2 shares the pending bind and must index fullSid into pendingBinds as well.
    const req2 = post(ctx, '/session/bind', { full_key: fullKey, boot_key: bootKey, model: 'm' })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(ctx.voiceEdge.getSessionState(fullSid).hasPendingBind).toBe(true)

    // workspace/session-activity reports active while pending bind is in flight.
    const pendingActivity = await ctx.waterfall('workspace/session-activity', { sessionId: fullSid }, async () => [])
    expect(pendingActivity).toEqual([{ kind: 'voice-edge' }])

    // Delete-drain targeting bootSid waits for the shared pending bind, then detaches & disposes it.
    const drainController = new AbortController()
    const drainPromise = ctx.parallel('workspace/session-delete-drain', {
      sessionId: bootSid,
      signal: drainController.signal,
    })
    releaseCreate()
    await drainPromise
    const [res1, res2] = await Promise.all([req1, req2])
    expect(res1.status).toBe(409)
    expect(res2.status).toBe(409)
    expect(ctx.voiceEdge.getSessionState(bootSid)).toEqual({
      bound: false,
      activeTools: 0,
      hasPendingBind: false,
    })
    expect(ctx.voiceEdge.getSessionState(fullSid).hasPendingBind).toBe(false)
    expect(ctx.agents.get(bootSid)).toBeUndefined()

    // Restore original create and verify workspace/session-activity + workspace/session-stop + delete-drain on active tools.
    ctx.agents.create = origCreate
    let toolStarted!: () => void
    let toolAborted = false
    const toolStartedPromise = new Promise<void>((resolve) => { toolStarted = resolve })
    ctx.tools.register(defineTool({
      name: 've_slow_stop',
      description: 'Waits for abort.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [{ type: 'text', text: 'done' }],
      },
      execute(_input, toolCtx) {
        toolStarted()
        return new Promise((_resolve, reject) => {
          toolCtx.signal.addEventListener('abort', () => {
            toolAborted = true
            reject(new Error('aborted'))
          }, { once: true })
        })
      },
    }))

    const stopKey = 'stop-active-key'
    const stopSid = sessionIdFor(stopKey)
    expect((await post(ctx, '/session/bind', { conversation_key: stopKey, model: 'm' })).status).toBe(200)
    const activeToolReq = post(ctx, '/tool/execute', {
      conversation_key: stopKey,
      call_id: 'stop-1',
      name: 've_slow_stop',
      arguments: {},
    })
    await toolStartedPromise
    expect(ctx.voiceEdge.hasActiveTools(stopSid)).toBe(true)
    const activeReport = await ctx.waterfall('workspace/session-activity', { sessionId: stopSid }, async () => [])
    expect(activeReport).toEqual([{ kind: 'voice-edge' }])

    // Forced archive (workspace/session-stop) synchronously detaches and aborts the running tool.
    await ctx.parallel('workspace/session-stop', { sessionId: stopSid })
    expect(ctx.voiceEdge.getSessionState(stopSid).bound).toBe(false)
    const stoppedRes = await activeToolReq
    expect(stoppedRes.status).toBe(409)
    expect(toolAborted).toBe(true)
  })

  it('registers voiceEdgeActivity projection, SessionController contributors, and SessionQuery extractors regardless of boot order', async () => {
    // Case A: voice-edge boots BEFORE sessionController and sessionQuery are provided.
    const ctx = await boot()
    const key = 'order-test-key'
    const sid = sessionIdFor(key)
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)

    const session = ctx.sessions.get(sid)
    expect(session).toBeDefined()
    if (session === undefined) return

    // Initially blank before any voice-edge/sync event.
    const initialSnap = ctx.sessionProjections.snapshot(session, ['voiceEdgeActivity'])
    expect(initialSnap.values['voiceEdgeActivity']).toEqual({ blank: true, lastPromptAt: null })

    // Append a sync and a model-event through HTTP.
    expect((await post(ctx, '/event', {
      conversation_key: key,
      type: 'voice-edge/sync',
      request_id: 'req-order-1',
      model: 'm',
      messages: [{ role: 'user', text: 'search needle alpha' }],
    })).status).toBe(200)
    expect((await post(ctx, '/event', {
      conversation_key: key,
      type: 'voice-edge/model-event',
      text: 'assistant needle beta',
    })).status).toBe(200)

    const afterSnap = ctx.sessionProjections.snapshot(session, ['voiceEdgeActivity'])
    const activityState = afterSnap.values['voiceEdgeActivity'] as { blank: boolean; lastPromptAt: number | null }
    expect(activityState.blank).toBe(false)
    expect(typeof activityState.lastPromptAt).toBe('number')

    // Late-provided sessionController and sessionQuery receive registrations automatically.
    const searchContributors: SearchScopeContributor[] = []
    const activityContributors: ListActivityContributor[] = []
    const extractors = new Map<string, SessionEventExtractorDescriptor>()

    ctx.provide('sessionController', {
      registerSearchScopeContributor(contributor: SearchScopeContributor) {
        searchContributors.push(contributor)
        return () => {
          const idx = searchContributors.indexOf(contributor)
          if (idx >= 0) searchContributors.splice(idx, 1)
        }
      },
      registerListActivityContributor(contributor: ListActivityContributor) {
        activityContributors.push(contributor)
        return () => {
          const idx = activityContributors.indexOf(contributor)
          if (idx >= 0) activityContributors.splice(idx, 1)
        }
      },
    } as never)

    ctx.provide('sessionQuery', {
      registerEventExtractor(eventType: string, descriptor: SessionEventExtractorDescriptor) {
        extractors.set(eventType, descriptor)
        return () => {
          if (extractors.get(eventType) === descriptor) extractors.delete(eventType)
        }
      },
    } as never)

    // Wait a microtask for Cordis ctx.inject callbacks to settle.
    await Promise.resolve()

    expect(searchContributors).toHaveLength(1)
    expect(searchContributors[0]?.eventTypes).toEqual(['voice-edge/sync', 'voice-edge/model-event'])
    expect(searchContributors[0]?.surfaces).toEqual(['log-only'])
    expect(searchContributors[0]?.sourceKind).toBe('voice-edge')
    expect(searchContributors[0]?.matchesSession?.(session.header)).toBe(true)

    expect(activityContributors).toHaveLength(1)
    expect(activityContributors[0]?.projectionKey).toBe('voiceEdgeActivity')
    expect(activityContributors[0]?.readActivity?.(afterSnap.values as Record<string, unknown>, session.header)).toEqual({
      blank: false,
      lastPromptAt: activityState.lastPromptAt,
    })

    // Verify extractors produce searchable text for both event types.
    const syncDescriptor = extractors.get('voice-edge/sync')
    const modelDescriptor = extractors.get('voice-edge/model-event')
    expect(syncDescriptor?.version).toBe('1')
    expect(modelDescriptor?.version).toBe('1')
    const events = session.snapshotEvents()
    const syncEvent = events.find(event => event.type === 'voice-edge/sync')
    const modelEvent = events.find(event => event.type === 'voice-edge/model-event')
    expect(syncEvent).toBeDefined()
    expect(modelEvent).toBeDefined()
    if (syncEvent !== undefined && modelEvent !== undefined) {
      expect(syncDescriptor?.extract(syncEvent)).toBe('search needle alpha')
      expect(modelDescriptor?.extract(modelEvent)).toBe('assistant needle beta')
      expect(activityContributors[0]?.isConversationStartEvent?.(syncEvent)).toBe(true)
      expect(activityContributors[0]?.activityTimeOf?.(syncEvent)).toBe(syncEvent.time)
      expect(activityContributors[0]?.isConversationStartEvent?.(modelEvent)).toBe(false)
      expect(activityContributors[0]?.activityTimeOf?.(modelEvent)).toBeUndefined()
    }

    // Disposing the context cleans up all contributors and extractors.
    await ctx.fiber.dispose()
    expect(searchContributors).toHaveLength(0)
    expect(activityContributors).toHaveLength(0)
    expect(extractors.size).toBe(0)

    // Case B: sessionController and sessionQuery exist BEFORE voice-edge boots.
    const ctxB = new Context()
    context = ctxB
    const searchContributorsB: SearchScopeContributor[] = []
    const activityContributorsB: ListActivityContributor[] = []
    const extractorsB = new Map<string, SessionEventExtractorDescriptor>()

    ctxB.provide('sessionController', {
      registerSearchScopeContributor(contributor: SearchScopeContributor) {
        searchContributorsB.push(contributor)
        return () => {
          const idx = searchContributorsB.indexOf(contributor)
          if (idx >= 0) searchContributorsB.splice(idx, 1)
        }
      },
      registerListActivityContributor(contributor: ListActivityContributor) {
        activityContributorsB.push(contributor)
        return () => {
          const idx = activityContributorsB.indexOf(contributor)
          if (idx >= 0) activityContributorsB.splice(idx, 1)
        }
      },
    } as never)
    ctxB.provide('sessionQuery', {
      registerEventExtractor(eventType: string, descriptor: SessionEventExtractorDescriptor) {
        extractorsB.set(eventType, descriptor)
        return () => {
          if (extractorsB.get(eventType) === descriptor) extractorsB.delete(eventType)
        }
      },
    } as never)
    await ctxB.plugin(SessionStore)
    await ctxB.plugin(SessionProjectionRegistry)
    await ctxB.plugin(AgentRegistry)
    await ctxB.plugin(SystemPrompt)
    await ctxB.plugin(ToolRuntime)
    ctxB.provide('webServer', { register: () => () => {} } as never)
    await ctxB.plugin(VoiceEdge, {
      token: TOKEN,
      path: '/voice-edge',
      autoApprove: false,
      maxBodyBytes: 1_048_576,
      toolTimeoutMs: 60_000,
      maxConversations: 32,
    })
    await Promise.resolve()

    expect(searchContributorsB).toHaveLength(1)
    expect(activityContributorsB).toHaveLength(1)
    expect(extractorsB.has('voice-edge/sync')).toBe(true)
    expect(extractorsB.has('voice-edge/model-event')).toBe(true)
    expect(ctxB.sessionProjections.summaryKeys()).toContain('voiceEdgeActivity')
  })
})

/** Build a minimal UserMessage carrying a custom source kind for inbox tests. */
function makeInboxMessage(id: string, kind: 'user' | 'subagent-settled'): UserMessage {
  return {
    id: MessageId(id),
    role: 'user',
    content: [{ type: 'text', text: `msg:${id}` }],
    source: kind === 'user' ? { kind: 'user' } : ({ kind: 'subagent-settled' } as never),
  }
}

/** Register a faithful stub of `wait_agent` observing only `nextStep` and `exec.signal`. */
function registerStubWaitAgent(
  ctx: Context,
  hooks?: {
    onStart?: (timeoutMs: number) => void
  },
): void {
  ctx.tools.register(defineTool({
    name: 'wait_agent',
    description: 'Stub wait_agent mirroring tool-subagent-control semantics.',
    parameters: {
      timeout_ms: {
        type: 'integer',
        description: 'Wait duration in milliseconds, from 10000 through 3600000.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { timedOut: { type: 'boolean', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      const timeoutMs = args.timeout_ms ?? 30_000
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 3_600_000) {
        return Promise.reject(
          new HarnessError('timeout_ms must be an integer from 10000 through 3600000', 'WAIT_INVALID_TIMEOUT'),
        )
      }
      const agent = exec.agent
      if (agent === undefined) {
        return Promise.reject(new HarnessError('wait_agent requires a calling agent', 'WAIT_UNAVAILABLE'))
      }
      hooks?.onStart?.(timeoutMs)
      return new Promise((resolve, reject) => {
        const finish = (settle: () => void): void => {
          clearTimeout(timer)
          offInbox()
          exec.signal.removeEventListener('abort', onAbort)
          settle()
        }
        const checkNextStep = (): void => {
          if (agent.inbox.nextStep.length > 0) {
            finish(() => { resolve({ timedOut: false }) })
          }
        }
        const onAbort = (): void => {
          const reason: unknown = exec.signal.reason
          finish(() => { reject(reason instanceof Error ? reason : new Error('aborted')) })
        }
        const offInbox = ctx.on('agent/inbox/inserted', ({ agent: recipient }) => {
          if (recipient === agent) checkNextStep()
        })
        exec.signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => { finish(() => { resolve({ timedOut: true }) }) }, timeoutMs)
        if (exec.signal.aborted) onAbort()
        else checkNextStep()
      })
    },
  }))
}

describe('wait_agent bridged nextTurn settlement wake', () => {
  it('BUG_REPRO: short-circuits on pre-existing nextTurn subagent-settled and deduplicates to prevent spinning', async () => {
    const ctx = await boot()
    const observedTimeouts: number[] = []
    let secondWaitStarted!: () => void
    const secondWaitReady = new Promise<void>((resolve) => { secondWaitStarted = resolve })
    registerStubWaitAgent(ctx, {
      onStart: (timeoutMs) => {
        observedTimeouts.push(timeoutMs)
        secondWaitStarted()
      },
    })

    const key = 'conv-wait-sync-dedup'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    const firstMsg = makeInboxMessage('settle-1', 'subagent-settled')
    ;(agent.inbox.nextTurn as UserMessage[]).push(firstMsg)

    // First wait_agent short-circuits synchronously without invoking ctx.tools.execute.
    const t0 = Date.now()
    const first = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-1',
      name: 'wait_agent',
      arguments: { timeout_ms: 120_000 },
    })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(first.status).toBe(200)
    expect(first.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
    expect(observedTimeouts).toEqual([])
    // Inbox is never consumed by the bridge.
    expect(agent.inbox.nextTurn).toHaveLength(1)

    // Session log records a strict tool-call / tool-result pair.
    const events = sessionOf(ctx, key).snapshotEvents()
    const toolCalls = events.filter(event => event.type === 'voice-edge/tool-call')
    const toolResults = events.filter(event => event.type === 'voice-edge/tool-result')
    expect(toolCalls).toHaveLength(1)
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]?.data).toMatchObject({
      callId: 'call-wait-1',
      name: 'wait_agent',
      isError: false,
      text: '{"timedOut":false}',
    })

    // Second wait_agent does NOT spin on the already-reported settle-1; it enters
    // the real wait with native 120_000 ms timeout and wakes when settle-2 arrives.
    const secondPromise = post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-2',
      name: 'wait_agent',
      arguments: { timeout_ms: 120_000 },
    })
    await secondWaitReady
    expect(observedTimeouts).toEqual([120_000])

    const secondMsg = makeInboxMessage('settle-2', 'subagent-settled')
    ;(agent.inbox.nextTurn as UserMessage[]).push(secondMsg)
    ctx.emit('agent/inbox/inserted', { agent, message: secondMsg })

    const second = await secondPromise
    expect(second.status).toBe(200)
    expect(second.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
  }, 30_000)

  it('BUG_REPRO: wakes in-flight wait_agent within milliseconds on nextTurn subagent-settled and overrides TOOL_ABORTED', async () => {
    const ctx = await boot()
    let waitStarted!: () => void
    const waitReady = new Promise<void>((resolve) => { waitStarted = resolve })
    registerStubWaitAgent(ctx, { onStart: () => { waitStarted() } })

    const key = 'conv-wait-inflight'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    const startedAt = Date.now()
    const pending = post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-inflight',
      name: 'wait_agent',
      arguments: { timeout_ms: 120_000 },
    })
    await waitReady

    await new Promise(resolve => setTimeout(resolve, 25))
    const msg = makeInboxMessage('settle-live-1', 'subagent-settled')
    ;(agent.inbox.nextTurn as UserMessage[]).push(msg)
    ctx.emit('agent/inbox/inserted', { agent, message: msg })

    const result = await pending
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(result.status).toBe(200)
    expect(result.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })

    const toolResults = sessionOf(ctx, key).snapshotEvents().filter(event => event.type === 'voice-edge/tool-result')
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]?.data).toMatchObject({
      callId: 'call-wait-inflight',
      name: 'wait_agent',
      isError: false,
      text: '{"timedOut":false}',
    })
  }, 30_000)

  it('PRESERVATION: preserves ToolNotFoundError when wait_agent is not registered', async () => {
    const ctx = await boot()
    const key = 'conv-wait-unregistered'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    ;(agent.inbox.nextTurn as UserMessage[]).push(makeInboxMessage('settle-unreg', 'subagent-settled'))

    const response = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-unreg',
      name: 'wait_agent',
      arguments: { timeout_ms: 30_000 },
    })
    expect(response.status).toBe(200)
    const toolResult = response.payload['tool_result'] as { isError: boolean; text: string }
    expect(toolResult.isError).toBe(true)
    expect(toolResult.text).toMatch(/wait_agent|not found|unknown/i)
  }, 30_000)

  it('PRESERVATION: preserves WAIT_INVALID_TIMEOUT for invalid timeout_ms without consuming settlement cursor', async () => {
    const ctx = await boot()
    registerStubWaitAgent(ctx)
    const key = 'conv-wait-invalid-timeout'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    ;(agent.inbox.nextTurn as UserMessage[]).push(makeInboxMessage('settle-invalid-guard', 'subagent-settled'))

    for (const [idx, badArgs] of [
      { timeout_ms: 9_999 },
      { timeout_ms: 3_600_001 },
      { timeout_ms: 10_000.5 },
      '{"timeout_ms":"bad"}',
      'not-json',
    ].entries()) {
      const response = await post(ctx, '/tool/execute', {
        conversation_key: key,
        call_id: `call-bad-${String(idx)}`,
        name: 'wait_agent',
        arguments: badArgs,
      })
      expect(response.status).toBe(200)
      const toolResult = response.payload['tool_result'] as { isError: boolean; text: string }
      expect(toolResult.isError).toBe(true)
      if (typeof badArgs === 'object' && typeof badArgs.timeout_ms === 'number' && Number.isInteger(badArgs.timeout_ms)) {
        expect(toolResult.text).toContain('10000')
      }
    }

    // Settlement message was not consumed by invalid calls; a valid call wakes immediately.
    const valid = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-valid-after-bad',
      name: 'wait_agent',
      arguments: { timeout_ms: 30_000 },
    })
    expect(valid.status).toBe(200)
    expect(valid.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
  }, 30_000)

  it('BUG_REPRO: does not short-circuit or consume settlement cursor for whitespace-only string arguments', async () => {
    const ctx = await boot()
    registerStubWaitAgent(ctx)
    const key = 'conv-wait-whitespace-args'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    ;(agent.inbox.nextTurn as UserMessage[]).push(makeInboxMessage('settle-whitespace-guard', 'subagent-settled'))

    const bad = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-whitespace',
      name: 'wait_agent',
      arguments: '   ',
    })
    expect(bad.status).toBe(200)
    const badResult = bad.payload['tool_result'] as { isError: boolean; text: string }
    expect(badResult.isError).toBe(true)
    expect(badResult.text).not.toBe('{"timedOut":false}')

    // Whitespace-only invalid arguments must not consume reportedNextTurnIds;
    // a subsequent valid wait_agent still short-circuits immediately.
    const valid = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-valid-after-whitespace',
      name: 'wait_agent',
      arguments: { timeout_ms: 30_000 },
    })
    expect(valid.status).toBe(200)
    expect(valid.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
  }, 30_000)

  it('PRESERVATION: supports both string and object rawArgs forms for wait_agent', async () => {
    const ctx = await boot()
    registerStubWaitAgent(ctx)
    const key = 'conv-wait-rawargs-forms'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    const cases: readonly { id: string; args: unknown }[] = [
      { id: 'form-1', args: '' },
      { id: 'form-2', args: '{"timeout_ms":60000}' },
      { id: 'form-3', args: {} },
      { id: 'form-4', args: { timeout_ms: 3_600_000 } },
    ]
    for (const item of cases) {
      ;(agent.inbox.nextTurn as UserMessage[]).push(makeInboxMessage(item.id, 'subagent-settled'))
      const response = await post(ctx, '/tool/execute', {
        conversation_key: key,
        call_id: `call-${item.id}`,
        name: 'wait_agent',
        arguments: item.args,
      })
      expect(response.status).toBe(200)
      expect(response.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
    }
  }, 30_000)

  it('PRESERVATION: ignores non-subagent-settled nextTurn messages and preserves native nextStep wake', async () => {
    const ctx = await boot()
    let waitStarted!: () => void
    const waitReady = new Promise<void>((resolve) => { waitStarted = resolve })
    registerStubWaitAgent(ctx, { onStart: () => { waitStarted() } })

    const key = 'conv-wait-non-settlement'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    // Pre-existing non-settlement message in nextTurn must NOT short-circuit.
    ;(agent.inbox.nextTurn as UserMessage[]).push(makeInboxMessage('user-nextturn-1', 'user'))

    let resolved = false
    const pending = post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-non-settle',
      name: 'wait_agent',
      arguments: { timeout_ms: 60_000 },
    }).then((result) => {
      resolved = true
      return result
    })
    await waitReady

    // Live non-settlement message in nextTurn must NOT wake the bridge.
    const liveUserMsg = makeInboxMessage('user-nextturn-2', 'user')
    ;(agent.inbox.nextTurn as UserMessage[]).push(liveUserMsg)
    ctx.emit('agent/inbox/inserted', { agent, message: liveUserMsg })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(resolved).toBe(false)

    // Native nextStep arrival wakes wait_agent normally.
    const stepMsg = makeInboxMessage('steer-step-1', 'user')
    ;(agent.inbox.nextStep as UserMessage[]).push(stepMsg)
    ctx.emit('agent/inbox/inserted', { agent, message: stepMsg })

    const response = await pending
    expect(response.status).toBe(200)
    expect(response.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
  }, 30_000)

  it('PRESERVATION: client disconnect before wait_agent starts does not consume reportedNextTurnIds', async () => {
    const ctx = await boot()
    let blockerStarted!: () => void
    const blockerReady = new Promise<void>((resolve) => { blockerStarted = resolve })
    let releaseBlocker!: () => void
    const blockerGate = new Promise<void>((resolve) => { releaseBlocker = resolve })

    ctx.tools.register(defineTool({
      name: 've_blocker',
      description: 'Blocks convo.chain until released.',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [{ type: 'text', text: 'unblocked' }],
      },
      async execute() {
        blockerStarted()
        await blockerGate
        return {}
      },
    }))

    let waitExecuteCount = 0
    registerStubWaitAgent(ctx, {
      onStart: () => { waitExecuteCount += 1 },
    })

    const key = 'conv-wait-disconnect-race'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    // 1. Hold convo.chain with ve_blocker.
    const blockerReq = post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-blocker',
      name: 've_blocker',
      arguments: {},
    })
    await blockerReady

    // 2. Queue a wait_agent request behind ve_blocker, then disconnect its HTTP client.
    const disconnectController = new AbortController()
    const disconnectedReq = fetch(`http://127.0.0.1:${String(ctx.webServer.port)}/api/voice-edge/tool/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        conversation_key: key,
        call_id: 'call-wait-disconnected',
        name: 'wait_agent',
        arguments: { timeout_ms: 60_000 },
      }),
      signal: disconnectController.signal,
    }).catch(() => undefined)

    // Give the server time to parse the request and enqueue it on convo.chain.
    await new Promise(resolve => setTimeout(resolve, 40))
    disconnectController.abort()
    await disconnectedReq
    await new Promise(resolve => setTimeout(resolve, 40))

    // 3. Deliver a subagent-settled message BEFORE releasing ve_blocker.
    ;(agent.inbox.nextTurn as UserMessage[]).push(makeInboxMessage('settle-after-disconnect', 'subagent-settled'))

    // 4. Release ve_blocker so the disconnected wait_agent runs its aborted entry path.
    releaseBlocker()
    expect((await blockerReq).status).toBe(200)

    // 5. A subsequent live wait_agent must still observe settle-after-disconnect immediately.
    const beforeFollowupCount = waitExecuteCount
    const followup = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-followup',
      name: 'wait_agent',
      arguments: { timeout_ms: 60_000 },
    })
    expect(followup.status).toBe(200)
    expect(followup.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
    expect(waitExecuteCount).toBe(beforeFollowupCount)
  }, 30_000)

  it('BUG_REPRO: in-flight disconnect after settlement wake before response write does not advance reportedNextTurnIds', async () => {
    const ctx = await boot()
    let waitExecuteCount = 0
    let waitStarted!: () => void
    const waitReady = new Promise<void>((resolve) => { waitStarted = resolve })
    let abortObserved!: () => void
    const abortObservedReady = new Promise<void>((resolve) => { abortObserved = resolve })
    let releaseUnwind!: () => void
    const unwindGate = new Promise<void>((resolve) => { releaseUnwind = resolve })

    ctx.tools.register(defineTool({
      name: 'wait_agent',
      description: 'Controlled wait_agent that pauses unwinding after abort so disconnect can race response write.',
      parameters: {
        timeout_ms: { type: 'integer', description: 'Wait duration in milliseconds.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { timedOut: { type: 'boolean', required: true } },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(_args, exec) {
        waitExecuteCount += 1
        waitStarted()
        return new Promise((_resolve, reject) => {
          exec.signal.addEventListener('abort', () => {
            abortObserved()
            void unwindGate.then(() => {
              reject(new Error('aborted'))
            })
          }, { once: true })
        })
      },
    }))

    const key = 'conv-wait-inflight-disconnect-race'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    const disconnectController = new AbortController()
    const disconnectedReq = fetch(`http://127.0.0.1:${String(ctx.webServer.port)}/api/voice-edge/tool/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        conversation_key: key,
        call_id: 'call-wait-inflight-drop',
        name: 'wait_agent',
        arguments: { timeout_ms: 120_000 },
      }),
      signal: disconnectController.signal,
    }).catch(() => undefined)
    await waitReady

    // Deliver settlement while wait_agent is in-flight -> WAKE_ON_SETTLEMENT aborts exec.signal.
    const msg = makeInboxMessage('settle-inflight-drop', 'subagent-settled')
    ;(agent.inbox.nextTurn as UserMessage[]).push(msg)
    ctx.emit('agent/inbox/inserted', { agent, message: msg })
    await abortObservedReady

    // Client disconnects BEFORE wait_agent finishes unwinding and writes HTTP 200.
    disconnectController.abort()
    await disconnectedReq
    await new Promise(resolve => setTimeout(resolve, 40))

    // Let executeTool finish and attempt send(res, 200, ...); res is destroyed so cursor must NOT advance.
    releaseUnwind()
    await new Promise(resolve => setTimeout(resolve, 40))

    // Next live wait_agent must short-circuit within milliseconds without calling wait_agent.execute again.
    const beforeFollowupCount = waitExecuteCount
    const t0 = Date.now()
    const followup = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-after-drop',
      name: 'wait_agent',
      arguments: { timeout_ms: 120_000 },
    })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(followup.status).toBe(200)
    expect(followup.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
    expect(waitExecuteCount).toBe(beforeFollowupCount)
  }, 30_000)

  it('PRESERVATION: settlement arriving after wake before response write is not swallowed by commit', async () => {
    const ctx = await boot()
    let waitExecuteCount = 0
    let firstStarted!: () => void
    const firstReady = new Promise<void>((resolve) => { firstStarted = resolve })
    let abortObserved!: () => void
    const abortObservedReady = new Promise<void>((resolve) => { abortObserved = resolve })
    let releaseUnwind!: () => void
    const unwindGate = new Promise<void>((resolve) => { releaseUnwind = resolve })

    ctx.tools.register(defineTool({
      name: 'wait_agent',
      description: 'Controlled wait_agent for testing post-wake settlement arrival.',
      parameters: {
        timeout_ms: { type: 'integer', description: 'Wait duration in milliseconds.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { timedOut: { type: 'boolean', required: true } },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute(_args, exec) {
        waitExecuteCount += 1
        if (waitExecuteCount === 1) firstStarted()
        return new Promise((_resolve, reject) => {
          exec.signal.addEventListener('abort', () => {
            if (waitExecuteCount === 1) {
              abortObserved()
              void unwindGate.then(() => { reject(new Error('aborted')) })
            } else {
              reject(new Error('aborted'))
            }
          }, { once: true })
        })
      },
    }))

    const key = 'conv-wait-settlement-2-preserved'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    const firstReq = post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-first',
      name: 'wait_agent',
      arguments: { timeout_ms: 120_000 },
    })
    await firstReady

    // settlement-1 wakes the first wait_agent.
    const settle1 = makeInboxMessage('settle-1', 'subagent-settled')
    ;(agent.inbox.nextTurn as UserMessage[]).push(settle1)
    ctx.emit('agent/inbox/inserted', { agent, message: settle1 })
    await abortObservedReady

    // settlement-2 arrives AFTER wake fired but BEFORE HTTP 200 is written and committed.
    const settle2 = makeInboxMessage('settle-2', 'subagent-settled')
    ;(agent.inbox.nextTurn as UserMessage[]).push(settle2)
    ctx.emit('agent/inbox/inserted', { agent, message: settle2 })

    releaseUnwind()
    const first = await firstReq
    expect(first.status).toBe(200)
    expect(first.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })

    // Second wait_agent must short-circuit immediately on settlement-2 (not swallowed).
    const beforeSecondCount = waitExecuteCount
    const second = await post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-second',
      name: 'wait_agent',
      arguments: { timeout_ms: 120_000 },
    })
    expect(second.status).toBe(200)
    expect(second.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
    expect(waitExecuteCount).toBe(beforeSecondCount)
  }, 30_000)

  it('PRESERVATION: consecutive queued wait_agent calls do not double-wake on the same settlement', async () => {
    const ctx = await boot()
    let waitExecuteCount = 0
    let secondWaitStarted!: () => void
    const secondWaitReady = new Promise<void>((resolve) => { secondWaitStarted = resolve })
    registerStubWaitAgent(ctx, {
      onStart: () => {
        waitExecuteCount += 1
        secondWaitStarted()
      },
    })

    const key = 'conv-wait-consecutive-queued'
    expect((await post(ctx, '/session/bind', { conversation_key: key, model: 'm' })).status).toBe(200)
    const agent = ctx.agents.get(sessionIdFor(key))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    ;(agent.inbox.nextTurn as UserMessage[]).push(makeInboxMessage('settle-queued-1', 'subagent-settled'))

    // Fire two wait_agent requests back-to-back so the second queues behind the first on convo.chain.
    const firstReq = post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-q1',
      name: 'wait_agent',
      arguments: { timeout_ms: 120_000 },
    })
    const secondReq = post(ctx, '/tool/execute', {
      conversation_key: key,
      call_id: 'call-wait-q2',
      name: 'wait_agent',
      arguments: { timeout_ms: 120_000 },
    })

    const first = await firstReq
    expect(first.status).toBe(200)
    expect(first.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })

    // Second queued wait_agent must NOT double-wake on settle-queued-1; it must enter wait_agent.execute.
    await secondWaitReady
    expect(waitExecuteCount).toBe(1)

    const settle2 = makeInboxMessage('settle-queued-2', 'subagent-settled')
    ;(agent.inbox.nextTurn as UserMessage[]).push(settle2)
    ctx.emit('agent/inbox/inserted', { agent, message: settle2 })

    const second = await secondReq
    expect(second.status).toBe(200)
    expect(second.payload['tool_result']).toEqual({ isError: false, text: '{"timedOut":false}' })
  }, 30_000)
})
