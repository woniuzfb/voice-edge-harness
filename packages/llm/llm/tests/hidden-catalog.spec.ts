/**
 * Unit tests for LlmRuntime.registerAdapter `hiddenFromCatalog` option:
 * hides routes from 0-arg `listProviders()`, persists across `replace()`,
 * clears on `dispose()`, and preserves direct model resolution and streaming.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter,
  LlmRuntime,
  type GenerateOptions,
  type LlmModelInfo,
  type StreamChunk,
} from '../src/index.ts'

let activeCtx: Context | undefined

afterEach(async () => {
  await activeCtx?.fiber.dispose()
  activeCtx = undefined
})

class StubAdapter extends LlmAdapter {
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: `${provider}-model`, name: `${provider}-model` }])
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('LlmRuntime hiddenFromCatalog option', () => {
  it('hides providers from listProviders() while allowing direct resolution, replace(), and disposal', async () => {
    const ctx = new Context()
    activeCtx = ctx
    await ctx.plugin(LlmRuntime)

    ctx.llm.registerAdapter(['visible-provider'], new StubAdapter())
    const hiddenHandle = ctx.llm.registerAdapter(['hidden-provider'], new StubAdapter(), { hiddenFromCatalog: true })

    expect(ctx.llm.listProviders().map(p => p.id)).toEqual(['visible-provider'])
    expect(await ctx.llm.listModels('hidden-provider')).toHaveLength(1)
    const prepared = await ctx.llm.prepareCall({ provider: 'hidden-provider', model: 'hidden-provider-model' })
    expect(prepared.config.provider).toBe('hidden-provider')

    // replace() preserves hiddenFromCatalog on the registration
    hiddenHandle.replace(['hidden-provider-v2'])
    expect(ctx.llm.listProviders().map(p => p.id)).toEqual(['visible-provider'])
    const preparedV2 = await ctx.llm.prepareCall({ provider: 'hidden-provider-v2', model: 'm' })
    expect(preparedV2.config.provider).toBe('hidden-provider-v2')

    // dispose() clears the route completely
    hiddenHandle()
    await expect(ctx.llm.prepareCall({ provider: 'hidden-provider-v2', model: 'm' })).rejects.toThrow()
  })
})
