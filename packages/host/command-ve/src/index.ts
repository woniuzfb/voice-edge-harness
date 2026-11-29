/**
 * Human-facing `/ve` slash command plugin for durable foreman drafts, external
 * prompt audits, and cross-repository backpropagation workflows.
 *
 * @module @deepseek-ai/dsh-command-ve
 */

import type { Context } from '@deepseek-ai/cordis'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'
import Schema from '@deepseek-ai/schemastery'
import { executeVeCommand } from './handler.ts'

/** Cordis plugin name for `@deepseek-ai/dsh-command-ve`. */
export const name = 'command-ve'

/** Required Cordis service dependencies. */
export const inject = ['commands']

/** Plugin configuration schema (currently empty). */
export const Config = Schema.object({})

/**
 * Register the `/ve` slash command on the Host command plane.
 *
 * @param ctx - Active Cordis plugin context.
 */
export function apply(ctx: Context): void {
  ctx.commands.register({
    definitionId: CommandDefinitionId('@deepseek-ai/dsh-command-ve:ve'),
    name: 've',
    description: 'Manage durable foreman drafts, prompt audits, and cross-repo backpropagation',
    input: { hint: '<subcommand> ...', attachments: true },
    handler: invocation => executeVeCommand(ctx, invocation),
  })
}
