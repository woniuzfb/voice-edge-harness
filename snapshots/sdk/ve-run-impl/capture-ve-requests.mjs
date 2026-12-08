/** Capture VE model inputs and expose the registered /ve command on the SDK query surface. */
import { appendFileSync } from 'node:fs'

export const name = 'snapshot-ve-capture'
export const inject = ['commands']

/**
 * @param ctx - Scenario context providing commands and the LLM event stream.
 * @param config - Output path under the scenario's private DSH home.
 */
export function apply(ctx, config) {
  ctx.on('agent/created', async ({ agent }) => {
    const veCommand = ctx.commands.find(agent, 've')
    if (veCommand === undefined) {
      throw new Error('Snapshot requires @deepseek-ai/dsh-command-ve to register /ve')
    }
    await agent.ctx.plugin({
      name: 'snapshot-ve-sdk-query-bridge',
      inject: ['commands'],
      apply(inner) {
        // Expose the real /ve command on the SDK query surface (which gates on first-party builtin IDs).
        inner.effect(() => inner.commands.register({
          ...veCommand,
          definitionId: '@deepseek-ai/dsh-plan-mode',
        }))
      },
    })
  })

  ctx.on('llm/stream', async function* (options, next) {
    appendFileSync(config.path, `${JSON.stringify({
      provider: options.provider,
      model: options.model,
      purpose: options.purpose,
      system: options.system,
      maxTokens: options.maxTokens,
      reasoningEffort: options.reasoningEffort,
      messages: options.messages,
      tools: options.tools,
    })}\n`)
    yield* next()
  })
}
