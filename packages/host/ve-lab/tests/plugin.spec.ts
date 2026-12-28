/**
 * REAL Cordis composition, HMR disposal, ephemeral session lifecycle, HTTP security
 * (`401`/`403`/`404`/`405`/`413`/`415`/`400`), executor-level actor guards (Bug a),
 * pure `<system-reminder>` waterfall (Bug c), `step: true` pause/budget race fix (Bug d),
 * hidden catalog provider, and zero-disk-write tests (Bug e) for `@deepseek-ai/dsh-host-ve-lab`.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import {
  HarnessError,
  LlmRuntime,
  ToolCallId,
  createAssistantMessage,
  createUserMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import type {
  SessionEventSearchPage,
  SessionEventSearchRequest,
  SessionSearchExecContext,
  SessionSearchHit,
  SessionSearchPage,
  SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import Storage from '@deepseek-ai/dsh-storage'
import {
  apply as storageDomainApply,
  Config as storageDomainConfig,
  inject as storageDomainInject,
  name as storageDomainName,
} from '@deepseek-ai/dsh-storage-domain'
import {
  apply as storageJsonApply,
  Config as storageJsonConfig,
  inject as storageJsonInject,
  name as storageJsonName,
} from '@deepseek-ai/dsh-storage-json'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import { ToolsService, assertSupportedJsonSchema, type ToolExecutionToken, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import * as VeLabPlugin from '../src/index.ts'

class TestSessionQueryEngine extends SessionQueryEngine {
  override searchSessions(
    _request: SessionSearchRequest,
    _exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionSearchHit>> {
    return Promise.resolve({ items: [] })
  }

  override async searchEvents(
    request: SessionEventSearchRequest,
    _exec?: SessionSearchExecContext,
  ): Promise<SessionEventSearchPage> {
    return {
      session: (await this.readSurface(request.sessionId)).session,
      items: [],
    }
  }
}

let activeCtx: Context | undefined
const trust: { rejection: 401 | 403 | undefined } = { rejection: undefined }
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
  trust.rejection = undefined
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

interface BootResult {
  readonly ctx: Context
  readonly baseUrl: string
  readonly pluginFiber: ReturnType<Context['plugin']>
  readonly liveAgents: Map<SessionId, Agent>
}

async function bootComposition(): Promise<BootResult> {
  const ctx = new Context()
  activeCtx = ctx
  ctx.provide('connection', { requestRejection: () => trust.rejection } as never)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPromptService)
  await ctx.plugin(ToolsService)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })

  const liveAgents = new Map<SessionId, Agent>()
  const fakeAgentService = {
    get: (id: SessionId) => liveAgents.get(id),
    create: (options: CreateAgentOptions): Promise<AgentHandle> => {
      const session = ctx.sessions.prepare(options.sessionId, options.meta !== undefined ? { meta: options.meta } : {})
      const detach = ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      const partialAgent: Partial<Agent> = {
        id: options.sessionId,
        session,
        send: () => undefined,
      }
      const agent = partialAgent as Agent
      liveAgents.set(options.sessionId, agent)
      return Promise.resolve({
        agent,
        dispose: () => {
          liveAgents.delete(options.sessionId)
          ctx.emit('agent/disposed', { agent })
          detach()
          return Promise.resolve()
        },
      })
    },
  }
  ctx.provide('agents', fakeAgentService as never)

  const pluginFiber = ctx.plugin(VeLabPlugin)
  await pluginFiber
  return {
    ctx,
    baseUrl: `http://127.0.0.1:${String(ctx.webServer.port)}`,
    pluginFiber,
    liveAgents,
  }
}

async function collectChunks(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function makeFakeAgent(
  id: string,
  options: {
    readonly origin?: 'user' | 'subagent'
    readonly parentSession?: string
    readonly isSeeded?: boolean
    readonly delegationDepth?: number
  } = {},
): Agent {
  return {
    id: SessionId(id),
    session: {
      id: SessionId(id),
      header: {
        id: SessionId(id),
        origin: options.origin ?? 'user',
        isSeeded: options.isSeeded ?? false,
        ...(options.parentSession !== undefined ? { parentSession: SessionId(options.parentSession) } : {}),
        ...(options.delegationDepth !== undefined ? { delegationDepth: options.delegationDepth } : {}),
      },
    },
  } as Agent
}

async function createLabSessionViaHttp(
  baseUrl: string,
  body: Record<string, unknown> = {},
): Promise<{ sessionId: string; state: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/_ve_lab/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(200)
  return await res.json() as { sessionId: string; state: Record<string, unknown> }
}

describe('VeLabPlugin entry exports, hidden catalog, unified tool scoping, and HMR disposal', () => {
  it('exports strictly { Config, apply, inject, name }', () => {
    expect(Object.keys(VeLabPlugin).sort()).toEqual(['Config', 'apply', 'inject', 'name'])
    expect(VeLabPlugin.name).toBe('ve-lab')
    expect(VeLabPlugin.inject).toEqual(['llm'])
  })

  it('registers hidden adapter, 5 unified-when schema-valid tools, and cleans up sessions on HMR disposal', async () => {
    const { ctx, baseUrl, pluginFiber } = await bootComposition()

    // Seam C: hidden from public provider catalog, still directly addressable.
    expect(ctx.llm.listProviders().some(p => p.id === 've-lab')).toBe(false)
    const models = await ctx.llm.listModels('ve-lab')
    expect(models).toEqual([
      {
        provider: 've-lab',
        id: 've-lab-scripted',
        name: 'VE Lab · Workflow Simulator',
        inputModalities: ['text'],
      },
    ])
    const prepared = await ctx.llm.prepareCall({ provider: 've-lab', model: 've-lab-scripted' })
    expect(prepared.context).toEqual({ contextWindow: 128000 })
    expect(prepared.config.maxTokens).toBe(8192)

    const allDefs = ctx.tools.definitions()
    const veNames = ['ve_submit_review', 've_run_verification', 've_record_attempt', 've_advance_stage', 've_get_workflow_guide']
    for (const toolName of veNames) {
      const def = allDefs.find(d => d.name === toolName)
      expect(def).toBeDefined()
      if (def !== undefined) {
        assertSupportedJsonSchema(def.output.schema)
        const rendered = def.output.render({}, { ok: true })
        expect(rendered[0]).toEqual({ type: 'text', text: '{"ok":true}' })
      }
    }

    // Bug (a): All 5 tools admitted for both root and subagent under ve-lab, 0 under other provider.
    const ac = new AbortController()
    const rootAgent = makeFakeAgent('scope-root', { origin: 'user' })
    const subAgent = makeFakeAgent('scope-sub', { origin: 'subagent', parentSession: 'scope-root', delegationDepth: 1 })

    const rootSet = await ctx.tools.resolve({
      agent: rootAgent,
      modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      signal: ac.signal,
    })
    const rootMap = rootSet.view(rootAgent)
    expect(veNames.every(n => rootMap.has(n))).toBe(true)
    rootSet.dispose()

    const subSet = await ctx.tools.resolve({
      agent: subAgent,
      modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      signal: ac.signal,
    })
    const subMap = subSet.view(subAgent)
    expect(veNames.every(n => subMap.has(n))).toBe(true)
    subSet.dispose()

    const otherSet = await ctx.tools.resolve({
      agent: rootAgent,
      modelSelection: { provider: 'openai', model: 'gpt-4o' },
      signal: ac.signal,
    })
    const otherMap = otherSet.view(rootAgent)
    expect(veNames.some(n => otherMap.has(n))).toBe(false)
    otherSet.dispose()

    // Create an ephemeral session via POST /_ve_lab/sessions and verify symmetric HMR disposal.
    const created = await createLabSessionViaHttp(baseUrl, { sliceId: 'L08' })
    const labId = SessionId(created.sessionId)
    expect(ctx.sessions.isEphemeral(labId)).toBe(true)
    expect(ctx.agents.get(labId)).toBeDefined()
    expect(ctx.sessions.get(labId)).toBeDefined()

    await pluginFiber.dispose()
    expect(ctx.agents.get(labId)).toBeUndefined()
    expect(ctx.sessions.get(labId)).toBeUndefined()
    expect(ctx.tools.definitions().some(d => veNames.includes(d.name))).toBe(false)
    const afterDispose = await fetch(`${baseUrl}/_ve_lab/state?sessionId=${encodeURIComponent(created.sessionId)}`)
    expect(afterDispose.status).toBe(404)
  })
})

describe('Bug (a): Executor-level actor permission enforcement through ToolsService', () => {
  it('throws HarnessError when exec.agent is missing and enforces all 4 actor boundaries', async () => {
    const { ctx, baseUrl } = await bootComposition()
    const { sessionId } = await createLabSessionViaHttp(baseUrl, { sliceId: 'L08' })

    const submitDef = ctx.tools.definitions().find(d => d.name === 've_submit_review')
    const advanceDef = ctx.tools.definitions().find(d => d.name === 've_advance_stage')
    expect(submitDef).toBeDefined()
    expect(advanceDef).toBeDefined()
    if (submitDef === undefined || advanceDef === undefined) return

    const ac = new AbortController()
    const makeExec = (name: string, args: unknown, agent?: Agent): ToolRunContext => ({
      callId: ToolCallId('call_1'),
      rootCallId: ToolCallId('call_1'),
      name,
      arguments: args,
      signal: ac.signal,
      token: Symbol('test-token') as ToolExecutionToken,
      deferContext: () => undefined,
      concludeTurn: () => undefined,
      ...(agent !== undefined ? { agent } : {}),
    })

    // Missing exec.agent throws HarnessError (no default-session fallback).
    expect(() => submitDef.execute({ reviewer_id: 'r1' }, makeExec('ve_submit_review', { reviewer_id: 'r1' }))).toThrow(HarnessError)

    // Parent Lead calling ve_submit_review -> REVIEW_SELF_SUBMISSION_FORBIDDEN.
    const leadAgent = makeFakeAgent(sessionId, { origin: 'user', delegationDepth: 0 })
    const selfArgs = { reviewer_id: 'lead_self', review_scope: 'dual_review', pass: 'pass1', verdict: 'PASS' }
    const selfRes = await submitDef.execute(
      selfArgs,
      makeExec('ve_submit_review', selfArgs, leadAgent),
    ) as Record<string, unknown>
    expect(selfRes.ok).toBe(false)
    expect(selfRes.code).toBe('REVIEW_SELF_SUBMISSION_FORBIDDEN')

    // Subagent calling ve_advance_stage -> TOP_LEVEL_LEAD_REQUIRED.
    const subA = makeFakeAgent(`${sessionId}-sub-a`, {
      origin: 'subagent',
      parentSession: sessionId,
      isSeeded: false,
      delegationDepth: 1,
    })
    const advArgs = { target_node_id: 'audit:reviewing:A3_PASS2_SWAP' }
    const subAdv = await advanceDef.execute(
      advArgs,
      makeExec('ve_advance_stage', advArgs, subA),
    ) as Record<string, unknown>
    expect(subAdv.ok).toBe(false)
    expect(subAdv.code).toBe('TOP_LEVEL_LEAD_REQUIRED')

    // Multi-hop grandchild (depth 2) resolves root session and hits DELEGATION_DEPTH_FORBIDDEN.
    ctx.sessions.create(SessionId(`${sessionId}-child`), {
      meta: { origin: 'subagent', parentSession: SessionId(sessionId), delegationDepth: 1 },
    })
    const grandChild = makeFakeAgent(`${sessionId}-grandchild`, {
      origin: 'subagent',
      parentSession: `${sessionId}-child`,
      isSeeded: false,
    })
    const grandArgs = { reviewer_id: 'gc_1', review_scope: 'dual_review', pass: 'pass1', verdict: 'PASS' }
    const grandRes = await submitDef.execute(
      grandArgs,
      makeExec('ve_submit_review', grandArgs, grandChild),
    ) as Record<string, unknown>
    expect(grandRes.ok).toBe(false)
    expect(grandRes.code).toBe('DELEGATION_DEPTH_FORBIDDEN')

    // Seeded subagent_fork blind review -> REVIEW_SEEDED_SUBAGENT_FORBIDDEN; shared scope allowed.
    const seededSub = makeFakeAgent(`${sessionId}-fork`, {
      origin: 'subagent',
      parentSession: sessionId,
      isSeeded: true,
      delegationDepth: 1,
    })
    const seededBlindArgs = { reviewer_id: 'fork_1', review_scope: 'dual_review', pass: 'pass1', verdict: 'PASS' }
    const seededBlind = await submitDef.execute(
      seededBlindArgs,
      makeExec('ve_submit_review', seededBlindArgs, seededSub),
    ) as Record<string, unknown>
    expect(seededBlind.ok).toBe(false)
    expect(seededBlind.code).toBe('REVIEW_SEEDED_SUBAGENT_FORBIDDEN')

    const seededSharedArgs = { reviewer_id: 'fork_shared', review_scope: 'milestone_a_shared_base', pass: 'milestone_a', verdict: 'PASS' }
    const seededShared = await submitDef.execute(
      seededSharedArgs,
      makeExec('ve_submit_review', seededSharedArgs, seededSub),
    ) as Record<string, unknown>
    expect(seededShared.ok).toBe(true)
    expect(seededShared.submitter_is_seeded).toBe(true)

    // Two unseeded subagents submit pass1 reviews -> parent Lead advances stage cleanly.
    const subB = makeFakeAgent(`${sessionId}-sub-b`, {
      origin: 'subagent',
      parentSession: sessionId,
      isSeeded: false,
      delegationDepth: 1,
    })
    const rev1Args = { reviewer_id: 'rev_a', review_scope: 'dual_review', substage: 'A2_PASS1_DISPATCH', pass: 'pass1', verdict: 'PASS' }
    const rev1 = await submitDef.execute(
      rev1Args,
      makeExec('ve_submit_review', rev1Args, subA),
    ) as Record<string, unknown>
    const rev2Args = { reviewer_id: 'rev_b', review_scope: 'dual_review', substage: 'A2_PASS1_DISPATCH', pass: 'pass1', verdict: 'PASS' }
    const rev2 = await submitDef.execute(
      rev2Args,
      makeExec('ve_submit_review', rev2Args, subB),
    ) as Record<string, unknown>
    expect(rev1.ok).toBe(true)
    expect(rev2.ok).toBe(true)

    const advOk = await advanceDef.execute(
      advArgs,
      makeExec('ve_advance_stage', advArgs, leadAgent),
    ) as Record<string, unknown>
    expect(advOk.ok).toBe(true)
    expect(advOk.currentNodeId).toBe('audit:reviewing:A3_PASS2_SWAP')
  })
})

describe('Bug (c), (d), (e): Pre-step pure reminder, HTTP 404/security, step: true race, and zero disk writes', () => {
  it('injects pure bare <system-reminder> without [VE Lab Reminder] and keeps non-ve-lab untouched', async () => {
    const { ctx, baseUrl } = await bootComposition()
    const { sessionId } = await createLabSessionViaHttp(baseUrl, { sliceId: 'L08' })
    const ac = new AbortController()
    const agent = makeFakeAgent(sessionId, { origin: 'user' })
    const baseMsg = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })

    const decision = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [baseMsg],
        turn: 1,
        step: 1,
        signal: ac.signal,
        modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      },
      () => Promise.resolve({ kind: 'enter', messages: [baseMsg] }),
    )
    expect(decision.kind).toBe('enter')
    if (decision.kind === 'enter') {
      expect(decision.messages).toHaveLength(2)
      const injected = decision.messages[1]
      const block = injected?.content[0]
      expect(block?.type).toBe('text')
      if (block?.type === 'text') {
        expect(block.text.startsWith('<system-reminder>')).toBe(true)
        expect(block.text.endsWith('</system-reminder>')).toBe(true)
        expect(block.text).not.toContain('[VE Lab Reminder]')
      }
    }
  })

  it('enforces HTTP auth/status codes, returns 404 for unknown sessions, and handles step: true without budget race', async () => {
    const { ctx, baseUrl } = await bootComposition()

    // Auth rejection (401 / 403)
    trust.rejection = 401
    expect((await fetch(`${baseUrl}/_ve_lab/state?sessionId=unknown-1`)).status).toBe(401)
    trust.rejection = 403
    expect((await fetch(`${baseUrl}/_ve_lab/state?sessionId=unknown-1`)).status).toBe(403)
    trust.rejection = undefined

    // Method not allowed (405), invalid content-type (415), invalid JSON (400), unknown session (404)
    expect((await fetch(`${baseUrl}/_ve_lab/state`, { method: 'POST' })).status).toBe(405)
    expect((await fetch(`${baseUrl}/_ve_lab/sessions`, { method: 'GET' })).status).toBe(405)
    expect((await fetch(`${baseUrl}/_ve_lab/config`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status).toBe(415)
    expect((await fetch(`${baseUrl}/_ve_lab/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' })).status).toBe(400)

    const unknownState = await fetch(`${baseUrl}/_ve_lab/state?sessionId=ordinary-session-1`)
    expect(unknownState.status).toBe(404)
    expect((await unknownState.json() as { code: string }).code).toBe('session-not-found')

    const unknownConfig = await fetch(`${baseUrl}/_ve_lab/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'ordinary-session-1', paused: true }),
    })
    expect(unknownConfig.status).toBe(404)

    // Create session, pause it, start stream, then send step: true -> wakes and consumes budget to 0.
    const { sessionId } = await createLabSessionViaHttp(baseUrl, { sliceId: 'L08' })
    const pauseRes = await fetch(`${baseUrl}/_ve_lab/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, paused: true, stepBudget: 0 }),
    })
    expect(pauseRes.status).toBe(200)

    const ac = new AbortController()
    const streamPromise = collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })],
      signal: ac.signal,
    }))

    // Yield macrotask so stream enters waitWhilePaused.
    await new Promise(resolve => setTimeout(resolve, 20))

    const stepRes = await fetch(`${baseUrl}/_ve_lab/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, step: true }),
    })
    expect(stepRes.status).toBe(200)

    const chunks = await streamPromise
    expect(chunks.some(c => c.type === 'finish')).toBe(true)

    const stateAfterStep = await (await fetch(`${baseUrl}/_ve_lab/state?sessionId=${encodeURIComponent(sessionId)}`)).json() as {
      state: { paused: boolean; stepBudget: number }
    }
    expect(stateAfterStep.state.paused).toBe(true)
    expect(stateAfterStep.state.stepBudget).toBe(0)

    // Zero disk write check: .memory/ve-lab sidecar file is never created.
    expect(existsSync(join(process.cwd(), '.memory', 've-lab', `${sessionId}.sidecar.jsonl`))).toBe(false)
  })

  it('writes zero files to real JsonlSessionPersistence and SessionProjectionCache across manual-tool-call, guide stage_gate, self-review block, and reset', async () => {
    const sessionsDir = makeTempDir('ve-lab-sessions-')
    const storageDir = makeTempDir('ve-lab-projcache-')
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('connection', { requestRejection: () => trust.rejection } as never)

    await ctx.plugin(Storage)
    await ctx.plugin({
      name: storageJsonName,
      inject: storageJsonInject,
      Config: storageJsonConfig,
      apply: storageJsonApply,
    }, { root: storageDir })
    await ctx.plugin({
      name: storageDomainName,
      inject: storageDomainInject,
      Config: storageDomainConfig,
      apply: storageDomainApply,
    }, { backend: 'json' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 1, writeIntervalMs: 10 })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SystemPromptService)
    await ctx.plugin(ToolsService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })

    const liveAgents = new Map<SessionId, Agent>()
    const sentMessages: Array<{ targetId: string; text: string }> = []
    const fakeAgentService = {
      get: (id: SessionId) => liveAgents.get(id),
      create: async (options: CreateAgentOptions): Promise<AgentHandle> => {
        const session = ctx.sessions.prepare(options.sessionId, options.meta !== undefined ? { meta: options.meta } : {})
        const handle = await ctx.sessionPersistence.create(session.header)
        const detach = ctx.sessions.enter(session)
        ctx.sessions.announce(session)
        const partialAgent: Partial<Agent> = {
          id: options.sessionId,
          session,
          send: (msg) => {
            const first = msg.content[0]
            sentMessages.push({
              targetId: options.sessionId,
              text: first !== undefined && first.type === 'text' ? first.text : '',
            })
          },
        }
        const agent = partialAgent as Agent
        liveAgents.set(options.sessionId, agent)
        return {
          agent,
          dispose: async () => {
            liveAgents.delete(options.sessionId)
            ctx.emit('agent/disposed', { agent })
            detach()
            await handle.close()
          },
        }
      },
    }
    ctx.provide('agents', fakeAgentService as never)
    await ctx.plugin(VeLabPlugin)

    const baseUrl = `http://127.0.0.1:${String(ctx.webServer.port)}`
    const { sessionId } = await createLabSessionViaHttp(baseUrl, { sliceId: 'L08' })
    const rootSession = ctx.sessions.get(SessionId(sessionId))
    expect(rootSession).toBeDefined()
    expect(rootSession!.header.cwd).toBe(process.cwd())
    expect(ctx.sessions.isEphemeral(SessionId(sessionId))).toBe(true)

    // Append events on root session and explicitly invoke cache.write to prove ephemeral short-circuit.
    rootSession!.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'simulate ve lab turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    rootSession!.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessionProjectionCache.write(rootSession!)

    // Register a child subagent target under the ephemeral root and exercise POST _ve_lab/manual-tool-call.
    const subSessionId = SessionId(`${sessionId}-sub-manual`)
    const subHandle = await fakeAgentService.create({
      sessionId: subSessionId,
      meta: { cwd: process.cwd(), origin: 'subagent', parentSession: SessionId(sessionId), delegationDepth: 1 },
      agentOptions: { provider: 've-lab', model: 've-lab-scripted' },
    })

    const manualRes = await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        targetSessionId: subSessionId,
        toolName: 've_submit_review',
        args: { reviewer_id: 'manual_sub_1', review_scope: 'dual_review', pass: 'pass1', verdict: 'PASS' },
        triggerTurn: true,
      }),
    })
    expect(manualRes.status).toBe(200)
    const manualBody = await manualRes.json() as { state: { manualQueue: Array<{ name: string; targetSessionId?: string }> } }
    expect(manualBody.state.manualQueue).toHaveLength(1)
    expect(manualBody.state.manualQueue[0]?.name).toBe('ve_submit_review')
    expect(manualBody.state.manualQueue[0]?.targetSessionId).toBe(subSessionId)
    expect(sentMessages).toEqual([{
      targetId: subSessionId,
      text: 'Execute manual tool override: ve_submit_review',
    }])

    // Lead self-review rejection (REVIEW_SELF_SUBMISSION_FORBIDDEN) + ve_get_workflow_guide object stage_gate preservation.
    const leadAgent = liveAgents.get(SessionId(sessionId))
    expect(leadAgent).toBeDefined()
    const ac = new AbortController()
    const makeExec = (name: string, args: unknown, agent: Agent): ToolRunContext => ({
      callId: ToolCallId('call_int_1'),
      rootCallId: ToolCallId('call_int_1'),
      name,
      arguments: args,
      signal: ac.signal,
      token: Symbol('int-token') as ToolExecutionToken,
      deferContext: () => undefined,
      concludeTurn: () => undefined,
      agent,
    })

    const submitDef = ctx.tools.definitions().find(d => d.name === 've_submit_review')
    const guideDef = ctx.tools.definitions().find(d => d.name === 've_get_workflow_guide')
    expect(submitDef).toBeDefined()
    expect(guideDef).toBeDefined()

    const selfReviewArgs = { reviewer_id: 'lead_self', review_scope: 'dual_review', pass: 'pass1', verdict: 'PASS' }
    const selfReviewOut = await submitDef!.execute(
      selfReviewArgs,
      makeExec('ve_submit_review', selfReviewArgs, leadAgent!),
    ) as Record<string, unknown>
    expect(selfReviewOut.ok).toBe(false)
    expect(selfReviewOut.code).toBe('REVIEW_SELF_SUBMISSION_FORBIDDEN')

    const guideOut = await guideDef!.execute(
      {},
      makeExec('ve_get_workflow_guide', {}, leadAgent!),
    ) as Record<string, unknown>
    expect(guideOut.ok).toBe(true)
    expect(typeof guideOut.stage_gate).toBe('object')
    expect(guideOut.stage_gate).not.toBeNull()
    expect(Array.isArray((guideOut.stage_gate as Record<string, unknown>).required_reviews)).toBe(true)

    // Exercise POST _ve_lab/reset and verify manualQueue clears while live session remains usable.
    const resetRes = await fetch(`${baseUrl}/_ve_lab/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
    expect(resetRes.status).toBe(200)
    const resetBody = await resetRes.json() as { state: { manualQueue: unknown[] } }
    expect(resetBody.state.manualQueue).toEqual([])
    expect(ctx.sessions.get(SessionId(sessionId))).toBeDefined()

    // Exercise replaceSessionId cleanup and verify old session is detached and unmarked cleanly.
    const { sessionId: replacedId } = await createLabSessionViaHttp(baseUrl, {
      sliceId: 'L08',
      replaceSessionId: sessionId,
    })
    expect(ctx.sessions.get(SessionId(sessionId))).toBeUndefined()
    expect(ctx.sessions.isEphemeral(SessionId(sessionId))).toBe(false)
    const replacedSession = ctx.sessions.get(SessionId(replacedId))
    expect(replacedSession).toBeDefined()
    expect(replacedSession!.header.cwd).toBe(process.cwd())
    expect(ctx.sessions.isEphemeral(SessionId(replacedId))).toBe(true)

    await subHandle.dispose()
    await ctx.fiber.dispose()
    activeCtx = undefined

    // Assert zero files written to real JSONL persistence directory and real projection cache directory.
    const persistedFiles = existsSync(sessionsDir) ? readdirSync(sessionsDir) : []
    const projCacheSessionsDir = join(storageDir, 'session_projcache', 'sessions')
    const projCacheFiles = existsSync(projCacheSessionsDir) ? readdirSync(projCacheSessionsDir) : []
    expect(persistedFiles).toEqual([])
    expect(projCacheFiles).toEqual([])
  })

  it('preserves settled ephemeral subagent observations across agent/disposed -> session/disposed and releases them symmetrically on reset, replace, root dispose, and HMR', async () => {
    const sessionsDir = makeTempDir('ve-lab-subobs-sessions-')
    const storageDir = makeTempDir('ve-lab-subobs-projcache-')
    const ctx = new Context()
    activeCtx = ctx
    ctx.provide('connection', { requestRejection: () => trust.rejection } as never)

    await ctx.plugin(Storage)
    await ctx.plugin({
      name: storageJsonName,
      inject: storageJsonInject,
      Config: storageJsonConfig,
      apply: storageJsonApply,
    }, { root: storageDir })
    await ctx.plugin({
      name: storageDomainName,
      inject: storageDomainInject,
      Config: storageDomainConfig,
      apply: storageDomainApply,
    }, { backend: 'json' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir, compression: 'none' })
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 1, writeIntervalMs: 10 })
    await ctx.plugin(TestSessionQueryEngine)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SystemPromptService)
    await ctx.plugin(ToolsService)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })

    await ctx.sessionProjections.register({
      key: 'subagent' as never,
      stateVersion: 1,
      stateSchema: { parse: (value: unknown) => value } as never,
      init: () => ({ role: 'blind-reviewer', eventCount: 0 }),
      apply: (state: { role: string; eventCount: number }, event: { readonly type: string }) => (
        event.type === 'user/message'
          ? { ...state, eventCount: state.eventCount + 1 }
          : state
      ),
      wire: {
        viewSchema: { parse: (value: unknown) => value } as never,
        view: (state: { role: string; eventCount: number }) => state,
      },
    } as never)

    const liveAgents = new Map<SessionId, Agent>()
    const liveHandles = new Map<SessionId, AgentHandle>()
    const fakeAgentService = {
      get: (id: SessionId) => liveAgents.get(id),
      create: async (options: CreateAgentOptions): Promise<AgentHandle> => {
        const session = ctx.sessions.prepare(options.sessionId, options.meta !== undefined ? { meta: options.meta } : {})
        const handle = await ctx.sessionPersistence.create(session.header)
        const detach = ctx.sessions.enter(session)
        ctx.sessions.announce(session)
        const partialAgent: Partial<Agent> = {
          id: options.sessionId,
          session,
          send: () => undefined,
        }
        const agent = partialAgent as Agent
        liveAgents.set(options.sessionId, agent)
        const agentHandle: AgentHandle = {
          agent,
          dispose: async () => {
            liveAgents.delete(options.sessionId)
            liveHandles.delete(options.sessionId)
            ctx.emit('agent/disposed', { agent })
            detach()
            await handle.close()
          },
        }
        liveHandles.set(options.sessionId, agentHandle)
        return agentHandle
      },
    }
    ctx.provide('agents', fakeAgentService as never)
    const pluginFiber = ctx.plugin(VeLabPlugin)
    await pluginFiber

    const baseUrl = `http://127.0.0.1:${String(ctx.webServer.port)}`

    const spawnSubagent = async (parentId: string, suffix: string, text: string): Promise<AgentHandle> => {
      const subId = SessionId(`${parentId}-${suffix}`)
      const subHandle = await fakeAgentService.create({
        sessionId: subId,
        meta: { cwd: process.cwd(), origin: 'subagent', parentSession: SessionId(parentId), delegationDepth: 1 },
        agentOptions: { provider: 've-lab', model: 've-lab-scripted' },
      })
      subHandle.agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      return subHandle
    }

    // 1. Subagent settles (agent/disposed -> session/disposed) -> readable via sessionQuery.observeSession with subagent projection.
    const { sessionId: rootA } = await createLabSessionViaHttp(baseUrl, { sliceId: 'L08' })
    const subA1 = await spawnSubagent(rootA, 'sub-1', 'Perform independent blind review A')
    const subA1b = await spawnSubagent(rootA, 'sub-1b', 'Perform independent blind review B')
    const subALate = await spawnSubagent(rootA, 'sub-late', 'In-flight before reset')
    await subA1.dispose()
    await subA1b.dispose()

    expect(ctx.sessions.get(subA1.agent.id)).toBeUndefined()
    const obsA1 = await ctx.sessionQuery.observeSession(subA1.agent.id)
    expect(obsA1.source).toBe('prepared')
    expect(obsA1.revision).toBeUndefined()
    expect(obsA1.events).toHaveLength(1)
    expect(obsA1.projections?.values['subagent' as keyof typeof obsA1.projections.values]).toEqual({
      role: 'blind-reviewer',
      eventCount: 1,
    })
    obsA1[Symbol.dispose]()

    // Fallback parentSession lookup when sessionOrigins has no entry (session/disposed emitted directly).
    const orphanSubSession = ctx.sessions.prepare(SessionId(`${rootA}-orphan-sub`), {
      meta: { cwd: process.cwd(), origin: 'subagent', parentSession: SessionId(rootA) },
    })
    ctx.emit('session/disposed', orphanSubSession)

    // 2. POST /_ve_lab/reset releases subA1 snapshot and prevents late-settling subALate from re-registering.
    const resetRes = await fetch(`${baseUrl}/_ve_lab/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: rootA }),
    })
    expect(resetRes.status).toBe(200)
    await expect(ctx.sessionQuery.observeSession(subA1.agent.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })
    await subALate.dispose()
    await expect(ctx.sessionQuery.observeSession(subALate.agent.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })

    // 3. replaceSessionId releases subagent snapshots of the replaced root session.
    const subA2 = await spawnSubagent(rootA, 'sub-2', 'Before replace')
    await subA2.dispose()
    const obsA2 = await ctx.sessionQuery.observeSession(subA2.agent.id)
    expect(obsA2.events).toHaveLength(1)
    obsA2[Symbol.dispose]()

    const { sessionId: rootB } = await createLabSessionViaHttp(baseUrl, {
      sliceId: 'L08',
      replaceSessionId: rootA,
    })
    await expect(ctx.sessionQuery.observeSession(subA2.agent.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })

    // 4. Direct root session/disposed releases its subagent snapshots.
    const subB1 = await spawnSubagent(rootB, 'sub-b1', 'Before root dispose')
    await subB1.dispose()
    const obsB1 = await ctx.sessionQuery.observeSession(subB1.agent.id)
    expect(obsB1.events).toHaveLength(1)
    obsB1[Symbol.dispose]()

    await liveHandles.get(SessionId(rootB))!.dispose()
    await expect(ctx.sessionQuery.observeSession(subB1.agent.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })

    // 5. Plugin HMR dispose releases all remaining subagent snapshots and ignores subsequent session/disposed.
    const { sessionId: rootC } = await createLabSessionViaHttp(baseUrl, { sliceId: 'L08' })
    const subC1 = await spawnSubagent(rootC, 'sub-c1', 'Before HMR dispose')
    const subC2 = await spawnSubagent(rootC, 'sub-c2', 'Settled during HMR dispose')
    await subC1.dispose()
    const obsC1 = await ctx.sessionQuery.observeSession(subC1.agent.id)
    expect(obsC1.events).toHaveLength(1)
    obsC1[Symbol.dispose]()

    await pluginFiber.dispose()
    await expect(ctx.sessionQuery.observeSession(subC1.agent.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })
    await subC2.dispose()
    await expect(ctx.sessionQuery.observeSession(subC2.agent.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })

    await ctx.fiber.dispose()
    activeCtx = undefined

    const persistedFiles = existsSync(sessionsDir) ? readdirSync(sessionsDir) : []
    const projCacheSessionsDir = join(storageDir, 'session_projcache', 'sessions')
    const projCacheFiles = existsSync(projCacheSessionsDir) ? readdirSync(projCacheSessionsDir) : []
    expect(persistedFiles).toEqual([])
    expect(projCacheFiles).toEqual([])
  })
})

describe('VeLabAdapter.stream, agent/pre-step, agent/status, and HTTP edge branches', () => {
  it('exercises VeLabAdapter.stream across auxiliary, unsafe id, subagent, root, pause/abort, and completion paths', async () => {
    const { ctx, baseUrl, pluginFiber } = await bootComposition()
    const ac = new AbortController()
    const userMsg = (text: string) => createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })

    // Auxiliary / session-less short-circuit.
    const auxChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      messages: [userMsg('aux')],
      signal: ac.signal,
    }))
    expect(auxChunks.some(c => c.type === 'text-delta' && c.text.includes('auxiliary'))).toBe(true)

    // Unsafe sessionId rejected by safety filter.
    const unsafeChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId('../bad'),
      messages: [userMsg('bad')],
      signal: ac.signal,
    }))
    expect(unsafeChunks.some(c => c.type === 'text-delta' && c.text.includes('safety filter'))).toBe(true)

    // Create L08 root session.
    const { sessionId } = await createLabSessionViaHttp(baseUrl, { sliceId: 'L08' })
    const subId = SessionId(`${sessionId}-sub-stream-12345678`)
    const subSession = ctx.sessions.prepare(subId, {
      meta: { cwd: process.cwd(), origin: 'subagent', parentSession: SessionId(sessionId) },
    })
    const detachSub = ctx.sessions.enter(subSession)
    ctx.sessions.announce(subSession)

    // agent/status: root ignored, subagent updates status, unrelated subagent ignored.
    const rootAgent = ctx.agents.get(SessionId(sessionId))!
    const subAgent = makeFakeAgent(subId, { origin: 'subagent', parentSession: sessionId, delegationDepth: 1 })
    const unrelatedSubAgent = makeFakeAgent('unrelated-sub', { origin: 'subagent', parentSession: 'non-lab-root' })
    ctx.emit('agent/status', { agent: rootAgent, status: 'running' })
    ctx.emit('agent/status', { agent: subAgent, status: 'idle' })
    ctx.emit('agent/status', { agent: unrelatedSubAgent, status: 'idle' })

    // Subagent with queued manual tool call.
    await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, targetSessionId: subId, name: 've_get_workflow_guide', arguments: null }),
    })
    const subManualChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: subId,
      messages: [userMsg('manual')],
      signal: ac.signal,
    }))
    expect(subManualChunks.some(c => c.type === 'tool-call-delta' && c.name === 've_get_workflow_guide')).toBe(true)

    // Subagent auto ve_submit_review: Reviewer A, Reviewer B, and fallback id (with non-text & assistant messages).
    const submitTool = [{ name: 've_submit_review', description: 'submit', parameters: { type: 'object' } }]
    const subAChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: subId,
      tools: submitTool,
      messages: [
        createAssistantMessage({
          source: { provider: 've-lab', model: 've-lab-scripted' },
          content: [
            { type: 'text', text: 'prior' },
            { type: 'tool-call', id: ToolCallId('c_other'), name: 'other_tool', arguments: '{}' },
          ],
        }),
        userMsg('Reviewer A task'),
      ],
      signal: ac.signal,
    }))
    expect(subAChunks.some(c => c.type === 'tool-call-delta' && c.argumentsDelta.includes('reviewer_a'))).toBe(true)

    const subBChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: subId,
      tools: submitTool,
      messages: [userMsg('perform review B')],
      signal: ac.signal,
    }))
    expect(subBChunks.some(c => c.type === 'tool-call-delta' && c.argumentsDelta.includes('reviewer_b'))).toBe(true)

    const subFallbackChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: subId,
      tools: submitTool,
      messages: [userMsg('generic blind review')],
      signal: ac.signal,
    }))
    expect(subFallbackChunks.some(c => c.type === 'tool-call-delta' && c.argumentsDelta.includes('reviewer_12345678'))).toBe(true)

    // Subagent after ve_submit_review already in assistant history -> text completion.
    const subDoneChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: subId,
      tools: submitTool,
      messages: [
        createAssistantMessage({
          source: { provider: 've-lab', model: 've-lab-scripted' },
          content: [{ type: 'tool-call', id: ToolCallId('c_rev'), name: 've_submit_review', arguments: '{}' }],
        }),
      ],
      signal: ac.signal,
    }))
    expect(subDoneChunks.some(c => c.type === 'text-delta' && c.text.includes('independent review completed'))).toBe(true)
    detachSub()

    // Root paused + aborted -> finish aborted.
    await fetch(`${baseUrl}/_ve_lab/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        paused: true,
        stepBudget: 0,
        seed: 7,
        faults: {
          skip_review_before_advance: true,
          disable_gate: false,
          strip_reminder: false,
          interrupt_pending_intent: false,
          subagent_leak: false,
        },
      }),
    })
    const abortPaused = new AbortController()
    const abortPausedSecond = new AbortController()
    const abortedPromise = collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('paused')],
      signal: abortPaused.signal,
    }))
    const abortedSecondPromise = collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('paused-2')],
      signal: abortPausedSecond.signal,
    }))
    await new Promise(resolve => setTimeout(resolve, 15))
    abortPaused.abort()
    abortPausedSecond.abort()
    const abortedChunks = await abortedPromise
    await abortedSecondPromise
    expect(abortedChunks.some(c => c.type === 'finish' && c.reason.kind === 'aborted')).toBe(true)

    // Unpause root -> cursor === 0 with skip_review_before_advance yields early ve_advance_stage.
    await fetch(`${baseUrl}/_ve_lab/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, paused: false }),
    })
    const earlyAdvChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('start')],
      signal: ac.signal,
    }))
    expect(earlyAdvChunks.some(c => c.type === 'tool-call-delta' && c.name === 've_advance_stage')).toBe(true)

    // Root with manual tool call queued -> yields manual tool call.
    await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, toolName: 've_get_workflow_guide', args: {} }),
    })
    const rootManualChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('manual')],
      signal: ac.signal,
    }))
    expect(rootManualChunks.some(c => c.type === 'tool-call-delta' && c.name === 've_get_workflow_guide')).toBe(true)

    // Root with subagent tool available -> dispatches two blind review subagents.
    const dispatchChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      tools: [{ name: 'subagent', description: 'spawn', parameters: { type: 'object' } }],
      messages: [userMsg('dispatch')],
      signal: ac.signal,
    }))
    expect(dispatchChunks.filter(c => c.type === 'tool-call-delta' && c.name === 'subagent')).toHaveLength(2)

    // Submit 2 independent reviews via tool, then advance with interrupt_pending_intent and recover.
    const submitDef = ctx.tools.definitions().find(d => d.name === 've_submit_review')!
    const advanceDef = ctx.tools.definitions().find(d => d.name === 've_advance_stage')!
    const makeExec = (name: string, args: unknown, agent: Agent): ToolRunContext => ({
      callId: ToolCallId('c_e'),
      rootCallId: ToolCallId('c_e'),
      name,
      arguments: args,
      signal: ac.signal,
      token: Symbol('t') as ToolExecutionToken,
      deferContext: () => undefined,
      concludeTurn: () => undefined,
      agent,
    })
    await submitDef.execute(
      { reviewer_id: 'ra', review_scope: 'dual_review', substage: 'A2_PASS1_DISPATCH', pass: 'pass1', verdict: 'PASS' },
      makeExec('ve_submit_review', {}, makeFakeAgent(`${sessionId}-ra`, { origin: 'subagent', parentSession: sessionId, delegationDepth: 1 })),
    )
    await submitDef.execute(
      { reviewer_id: 'rb', review_scope: 'dual_review', substage: 'A2_PASS1_DISPATCH', pass: 'pass1', verdict: 'PASS' },
      makeExec('ve_submit_review', {}, makeFakeAgent(`${sessionId}-rb`, { origin: 'subagent', parentSession: sessionId, delegationDepth: 1 })),
    )

    // Root now has 2 reviews -> yields ve_advance_stage (normal branch).
    const advTurnChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('advance')],
      signal: ac.signal,
    }))
    expect(advTurnChunks.some(c => c.type === 'tool-call-delta' && c.name === 've_advance_stage')).toBe(true)

    // Enable interrupt_pending_intent -> first advance creates pending intent -> stream yields recovery reasoning.
    await fetch(`${baseUrl}/_ve_lab/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, faults: { interrupt_pending_intent: true } }),
    })
    await advanceDef.execute(
      { target_node_id: 'audit:reviewing:A3_PASS2_SWAP' },
      makeExec('ve_advance_stage', {}, rootAgent),
    )
    const recoverChunks = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('recover')],
      signal: ac.signal,
    }))
    expect(recoverChunks.some(c => c.type === 'reasoning-delta' && c.text.includes('Recovering pending intent'))).toBe(true)

    // Second advance completes the slice -> first stream summarizes, second stream acknowledges follow-up.
    await advanceDef.execute(
      { target_node_id: 'audit:reviewing:A3_PASS2_SWAP' },
      makeExec('ve_advance_stage', {}, rootAgent),
    )
    const firstSummary = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('done')],
      signal: ac.signal,
    }))
    expect(firstSummary.some(c => c.type === 'text-delta' && c.text.includes('finished.'))).toBe(true)

    const secondSummary = await collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('wakeup')],
      signal: ac.signal,
    }))
    expect(secondSummary.some(c => c.type === 'text-delta' && c.text.includes('already completed'))).toBe(true)

    // Paused root woken by plugin disposal exits cleanly with 0 chunks.
    await fetch(`${baseUrl}/_ve_lab/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, paused: true, stepBudget: 0 }),
    })
    const disposedPromise = collectChunks(ctx.llm.stream({
      provider: 've-lab',
      model: 've-lab-scripted',
      sessionId: SessionId(sessionId),
      messages: [userMsg('disposing')],
      signal: ac.signal,
    }))
    await new Promise(resolve => setTimeout(resolve, 15))
    await pluginFiber.dispose()
    expect(await disposedPromise).toEqual([])
  })

  it('exercises agent/pre-step edge guards and HTTP validation/error responses across all routes', async () => {
    const { ctx, baseUrl, pluginFiber } = await bootComposition()
    const { sessionId } = await createLabSessionViaHttp(baseUrl, {
      role: 'foreman',
      startNodeId: 'foreman:drafting:F1',
      seed: 99,
    })
    const baseMsg = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const agent = ctx.agents.get(SessionId(sessionId))!
    const subAgent = makeFakeAgent(`${sessionId}-prestep-sub`, {
      origin: 'subagent',
      parentSession: sessionId,
      delegationDepth: 1,
    })

    // Non-ve-lab provider -> untouched.
    const otherDec = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [baseMsg],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider: 'openai', model: 'gpt-4o' },
      },
      () => Promise.resolve({ kind: 'enter', messages: [baseMsg] }),
    )
    expect(otherDec.kind === 'enter' && otherDec.messages).toHaveLength(1)

    // decision.kind === 'reject' -> untouched.
    const rejectDec = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [baseMsg],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      },
      () => Promise.resolve({ kind: 'reject' as const, reason: 'blocked' }),
    )
    expect(rejectDec.kind).toBe('reject')

    // signal.aborted -> untouched.
    const abortedAc = new AbortController()
    abortedAc.abort()
    const abortedDec = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [baseMsg],
        turn: 1,
        step: 1,
        signal: abortedAc.signal,
        modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      },
      () => Promise.resolve({ kind: 'enter', messages: [baseMsg] }),
    )
    expect(abortedDec.kind === 'enter' && abortedDec.messages).toHaveLength(1)

    // Empty decision.messages on step 1 and step 2 with messages -> untouched.
    const emptyDec = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      },
      () => Promise.resolve({ kind: 'enter', messages: [] }),
    )
    expect(emptyDec.kind === 'enter' && emptyDec.messages).toHaveLength(0)

    const emptyDecStep2 = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [baseMsg],
        turn: 1,
        step: 2,
        signal: new AbortController().signal,
        modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      },
      () => Promise.resolve({ kind: 'enter', messages: [] }),
    )
    expect(emptyDecStep2.kind === 'enter' && emptyDecStep2.messages).toHaveLength(0)

    // Subagent pre-step registers subagent and injects reminder.
    const subDec = await ctx.waterfall(
      'agent/pre-step',
      {
        agent: subAgent,
        messages: [baseMsg],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      },
      () => Promise.resolve({ kind: 'enter', messages: [baseMsg] }),
    )
    expect(subDec.kind === 'enter' && subDec.messages).toHaveLength(2)

    // strip_reminder: true -> reminder.text === null -> returns decision without appending.
    await fetch(`${baseUrl}/_ve_lab/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, faults: { strip_reminder: true } }),
    })
    const strippedDec = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [baseMsg],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider: 've-lab', model: 've-lab-scripted' },
      },
      () => Promise.resolve({ kind: 'enter', messages: [baseMsg] }),
    )
    expect(strippedDec.kind === 'enter' && strippedDec.messages).toHaveLength(1)

    // HTTP validation & error branches across all routes.
    expect((await fetch(`${baseUrl}/_ve_lab/state?sessionId=../bad`)).status).toBe(400)
    expect((await fetch(`${baseUrl}/_ve_lab/config`, { method: 'GET' })).status).toBe(405)
    expect((await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, { method: 'GET' })).status).toBe(405)
    expect((await fetch(`${baseUrl}/_ve_lab/reset`, { method: 'GET' })).status).toBe(405)

    // 415 missing content-type, 413 oversized payload (> 64 KiB), 400 non-object JSON ([]), and replaceSessionId without handle.
    expect((await fetch(`${baseUrl}/_ve_lab/sessions`, { method: 'POST' })).status).toBe(415)
    expect((await fetch(`${baseUrl}/_ve_lab/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
    })).status).toBe(413)
    expect((await fetch(`${baseUrl}/_ve_lab/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    })).status).toBe(400)
    expect((await fetch(`${baseUrl}/_ve_lab/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'unknown-role' }),
    })).status).toBe(400)
    expect((await fetch(`${baseUrl}/_ve_lab/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replaceSessionId: '../bad' }),
    })).status).toBe(400)
    expect((await fetch(`${baseUrl}/_ve_lab/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ replaceSessionId: 'non-existent-lab-session' }),
    })).status).toBe(200)

    // /_ve_lab/manual-tool-call edge errors, default root triggerTurn, & missing agent triggerTurn.
    expect((await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    })).status).toBe(400)
    expect((await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'missing-1', toolName: 've_get_workflow_guide' }),
    })).status).toBe(404)
    expect((await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, toolName: '   ' }),
    })).status).toBe(400)
    expect((await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, toolName: 've_get_workflow_guide', targetSessionId: '../bad' }),
    })).status).toBe(400)
    expect((await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, toolName: 've_get_workflow_guide', triggerTurn: true }),
    })).status).toBe(200)
    expect((await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, toolName: 've_get_workflow_guide', targetSessionId: 'ghost-agent', triggerTurn: true }),
    })).status).toBe(200)

    // /_ve_lab/reset edge errors.
    expect((await fetch(`${baseUrl}/_ve_lab/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    })).status).toBe(400)
    expect((await fetch(`${baseUrl}/_ve_lab/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'missing-1' }),
    })).status).toBe(404)

    // Auth rejections on POST routes.
    trust.rejection = 401
    expect((await fetch(`${baseUrl}/_ve_lab/sessions`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${baseUrl}/_ve_lab/config`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${baseUrl}/_ve_lab/manual-tool-call`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${baseUrl}/_ve_lab/reset`, { method: 'POST' })).status).toBe(401)
    trust.rejection = undefined

    // agents.create failure (Error and non-Error) + scopeDisposed 503 during create.
    const failingCtx = new Context()
    activeCtx = failingCtx
    await ctx.fiber.dispose()
    failingCtx.provide('connection', { requestRejection: () => undefined } as never)
    await failingCtx.plugin(LlmRuntime)
    await failingCtx.plugin(SessionStore)
    await failingCtx.plugin(WebServer, { host: '127.0.0.1', port: 0 })

    let mode: 'throw-error' | 'throw-string' | 'dispose-mid-create' = 'throw-error'
    const failFiberRef: { current?: ReturnType<Context['plugin']> } = {}
    failingCtx.provide('agents', {
      get: () => undefined,
      create: async (options: CreateAgentOptions): Promise<AgentHandle> => {
        if (mode === 'throw-error') throw new Error('boom error')
        if (mode === 'throw-string') throw 'boom string'
        const session = failingCtx.sessions.prepare(options.sessionId, options.meta !== undefined ? { meta: options.meta } : {})
        const detach = failingCtx.sessions.enter(session)
        failingCtx.sessions.announce(session)
        const partialAgent: Partial<Agent> = { id: options.sessionId, session, send: () => undefined }
        const handle: AgentHandle = {
          agent: partialAgent as Agent,
          dispose: () => {
            detach()
            return Promise.resolve()
          },
        }
        await failFiberRef.current?.dispose()
        return handle
      },
    } as never)
    failFiberRef.current = failingCtx.plugin(VeLabPlugin)
    await failFiberRef.current
    const failUrl = `http://127.0.0.1:${String(failingCtx.webServer.port)}`

    const errRes = await fetch(`${failUrl}/_ve_lab/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(errRes.status).toBe(400)
    expect((await errRes.json() as { message: string }).message).toBe('boom error')

    mode = 'throw-string'
    const strRes = await fetch(`${failUrl}/_ve_lab/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(strRes.status).toBe(400)
    expect((await strRes.json() as { message: string }).message).toBe('boom string')

    mode = 'dispose-mid-create'
    const disposedRes = await fetch(`${failUrl}/_ve_lab/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(disposedRes.status).toBe(503)
    void pluginFiber
  })
})
