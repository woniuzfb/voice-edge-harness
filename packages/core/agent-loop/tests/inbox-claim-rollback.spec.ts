/**
 * Regression tests for uncommitted inbox claim rollback (Bug 3B, Strategy A).
 *
 * Verifies that:
 * - `preStep` aborts/errors restore non-user internal/system deliveries (such as
 *   `subagent-settled`) while preserving existing `user` message semantics;
 * - `prepareRequest` aborts/errors restore the full claimed batch in original
 *   queue order ahead of messages that arrived in-flight;
 * - `reject`, non-`keepInbox` cancels, and post-commit failures do not restore;
 * - every rollback produces replay-valid `agent/inbox/spliced` events under
 *   `inboxProjectionDefinition`.
 * @module dsh-agent-loop/tests/inbox-claim-rollback
 */
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent, type PreStepDecision } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import { inboxProjectionDefinition } from '../src/inbox.ts'
import { MockAdapter, textResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function makeUserMsg(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function makeSubagentSettledMsg(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'subagent-settled' } as never,
  })
}

function messageTexts(messages: readonly UserMessage[]): string[] {
  return messages.flatMap(message => message.content)
    .flatMap(block => (block.type === 'text' ? [block.text] : []))
}

function replayInboxProjection(agent: Agent) {
  let state = inboxProjectionDefinition.init()
  for (const event of agent.session.snapshotEvents()) {
    state = inboxProjectionDefinition.apply(state, event)
  }
  return state
}

describe('inbox claim rollback on preStep and prepareRequest failures', () => {
  it('BUG_REPRO: preStep abort with keepInbox restores subagent-settled without losing delivery', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('prestep-abort-settled'), { provider: 'mock', model: 'mock' })

    let enteredPreStep!: () => void
    const preStepReady = new Promise<void>((resolve) => { enteredPreStep = resolve })
    let releasePreStep!: () => void
    const preStepGate = new Promise<void>((resolve) => { releasePreStep = resolve })
    let interceptOnce = true

    ctx.on('agent/pre-step', async (_payload, next): Promise<PreStepDecision> => {
      if (interceptOnce) {
        interceptOnce = false
        enteredPreStep()
        await preStepGate
      }
      return next()
    })

    const settledTurn = makeSubagentSettledMsg('settled-turn-1')
    const settledStep = makeSubagentSettledMsg('settled-step-1')
    agent.inject(settledStep)
    agent.followup(settledTurn)
    await preStepReady

    // A newer message arrives while preStep is in-flight.
    const laterUser = makeUserMsg('later-user')
    agent.inbox.append('next-turn', laterUser)

    agent.cancel({ kind: 'user' }, { keepInbox: true })
    releasePreStep()
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(0)
    expect(messageTexts(agent.inbox.nextStep)).toEqual(['settled-step-1'])
    expect(messageTexts(agent.inbox.nextTurn)).toEqual(['settled-turn-1', 'later-user'])
    expect(replayInboxProjection(agent)).toEqual({
      'next-step': agent.inbox.nextStep,
      'next-turn': agent.inbox.nextTurn,
    })
  })

  it('BUG_REPRO: preStep error restores subagent-settled while keeping user message non-restored', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('prestep-throw-mixed'), { provider: 'mock', model: 'mock' })

    let threw = false
    ctx.on('agent/pre-step', async (_payload, next): Promise<PreStepDecision> => {
      if (!threw) {
        threw = true
        throw new Error('pre-step boom')
      }
      return next()
    })

    // Stage a subagent-settled message in next-step and a user message in next-turn.
    agent.inject(makeSubagentSettledMsg('settled-step'))
    agent.followup(makeUserMsg('user-turn'))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(0)
    // subagent-settled is restored; user message is NOT restored (preserves interception.spec.ts:537).
    expect(messageTexts(agent.inbox.nextStep)).toEqual(['settled-step'])
    expect(messageTexts(agent.inbox.nextTurn)).toEqual([])
    expect(replayInboxProjection(agent)).toEqual({
      'next-step': agent.inbox.nextStep,
      'next-turn': agent.inbox.nextTurn,
    })
  })

  it('BUG_REPRO: prepareRequest abort with keepInbox restores full batch ahead of newer messages', async () => {
    const adapter = new MockAdapter([textResponse('recovered')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('prepare-request-abort'), { provider: 'mock', model: 'mock' })

    let enteredPrepareRequest!: () => void
    const prepareRequestReady = new Promise<void>((resolve) => { enteredPrepareRequest = resolve })
    let releasePrepareRequest!: () => void
    const prepareRequestGate = new Promise<void>((resolve) => { releasePrepareRequest = resolve })
    let interceptOnce = true

    ctx.on('agent/request', async (_payload, next) => {
      if (interceptOnce) {
        interceptOnce = false
        enteredPrepareRequest()
        await prepareRequestGate
      }
      return next()
    })

    agent.inject(makeSubagentSettledMsg('settled-step'))
    agent.followup(makeUserMsg('original-turn'))
    await prepareRequestReady

    // Newer messages arrive during prepareRequest before abort.
    agent.inbox.append('next-step', makeUserMsg('later-step'))
    agent.inbox.append('next-turn', makeUserMsg('later-turn'))

    agent.cancel({ kind: 'user' }, { keepInbox: true })
    releasePrepareRequest()
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(0)
    // Both nextStep and nextTurn items are restored at index 0, ahead of newer arrivals.
    expect(messageTexts(agent.inbox.nextStep)).toEqual(['settled-step', 'later-step'])
    expect(messageTexts(agent.inbox.nextTurn)).toEqual(['original-turn', 'later-turn'])
    expect(replayInboxProjection(agent)).toEqual({
      'next-step': agent.inbox.nextStep,
      'next-turn': agent.inbox.nextTurn,
    })
  })

  it('BUG_REPRO: prepareRequest error restores full batch ahead of newer messages', async () => {
    const adapter = new MockAdapter([textResponse('recovered')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('prepare-request-throw'), { provider: 'mock', model: 'mock' })

    let threw = false
    ctx.on('agent/request', async (_payload, next) => {
      if (!threw) {
        threw = true
        agent.inbox.append('next-turn', makeUserMsg('arrived-during-prepare'))
        throw new Error('prepareRequest boom')
      }
      return next()
    })

    agent.inject(makeSubagentSettledMsg('settled-before-throw'))
    agent.followup(makeUserMsg('turn-before-throw'))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(0)
    expect(messageTexts(agent.inbox.nextStep)).toEqual(['settled-before-throw'])
    expect(messageTexts(agent.inbox.nextTurn)).toEqual(['turn-before-throw', 'arrived-during-prepare'])
    expect(replayInboxProjection(agent)).toEqual({
      'next-step': agent.inbox.nextStep,
      'next-turn': agent.inbox.nextTurn,
    })
  })

  it('PRESERVATION: pre-step reject decision does not restore claimed messages', async () => {
    const adapter = new MockAdapter([textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('prestep-reject-no-restore'), { provider: 'mock', model: 'mock' })

    ctx.on('agent/pre-step', (): Promise<PreStepDecision> => Promise.resolve({ kind: 'reject' }))

    agent.inject(makeSubagentSettledMsg('rejected-settled'))
    agent.followup(makeUserMsg('rejected-user'))
    await agent.whenIdle()

    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(replayInboxProjection(agent)).toEqual({ 'next-step': [], 'next-turn': [] })
  })

  it('PRESERVATION: cancel without keepInbox does not restore claimed messages in preStep or prepareRequest', async () => {
    const adapter = new MockAdapter([textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('cancel-clear-no-restore'), { provider: 'mock', model: 'mock' })

    let enteredPrepareRequest!: () => void
    const prepareRequestReady = new Promise<void>((resolve) => { enteredPrepareRequest = resolve })
    let releasePrepareRequest!: () => void
    const prepareRequestGate = new Promise<void>((resolve) => { releasePrepareRequest = resolve })

    ctx.on('agent/request', async (_payload, next) => {
      enteredPrepareRequest()
      await prepareRequestGate
      return next()
    })

    agent.inject(makeSubagentSettledMsg('cleared-settled'))
    agent.followup(makeUserMsg('cleared-user'))
    await prepareRequestReady

    // Default cancel (keepInbox omitted / false) clears inbox and must NOT restore.
    agent.cancel({ kind: 'user' })
    releasePrepareRequest()
    await agent.whenIdle()

    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(replayInboxProjection(agent)).toEqual({ 'next-step': [], 'next-turn': [] })
  })

  it('PRESERVATION: abort after user/message is committed to session log does not restore', async () => {
    const adapter = new MockAdapter(['hang'])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('post-commit-no-restore'), { provider: 'mock', model: 'mock' })

    agent.followup(makeSubagentSettledMsg('already-committed'))
    await new Promise(resolve => setTimeout(resolve, 30))

    // By now user/message has been appended to the session log and llm.stream is hanging.
    expect(agent.session.snapshotEvents().some(event => event.type === 'user/message')).toBe(true)

    agent.cancel({ kind: 'user' }, { keepInbox: true })
    await agent.whenIdle()

    expect(agent.inbox.nextTurn).toHaveLength(0)
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(replayInboxProjection(agent)).toEqual({ 'next-step': [], 'next-turn': [] })
  })
})
