import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as CommandVePlugin from '../src/index.ts'

let root: string | undefined
let context: Context | undefined
let savedVehHome: string | undefined
let savedCeiling: string | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (savedVehHome === undefined) delete process.env.VEH_HOME
  else process.env.VEH_HOME = savedVehHome
  if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
  else process.env.GIT_CEILING_DIRECTORIES = savedCeiling
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('command-ve real Loader composition & HMR disposal', () => {
  it('verifies no default export, discovers and executes /ve status, and cleans registry on fiber dispose', async () => {
    expect('default' in CommandVePlugin).toBe(false)
    expect(CommandVePlugin.name).toBe('command-ve')
    expect(CommandVePlugin.inject).toEqual(['commands'])

    root = await mkdtemp(join(tmpdir(), 'dsh-command-ve-loader-'))
    const vehHome = join(root, 'veh')
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })

    savedVehHome = process.env.VEH_HOME
    savedCeiling = process.env.GIT_CEILING_DIRECTORIES
    process.env.VEH_HOME = vehHome
    process.env.GIT_CEILING_DIRECTORIES = root

    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-session'",
      "- name: '@deepseek-ai/dsh-commands'",
      '- id: command-ve',
      "  name: '@deepseek-ai/dsh-command-ve'",
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-session', SessionStore],
      ['@deepseek-ai/dsh-commands', CommandRuntime],
      ['@deepseek-ai/dsh-command-ve', CommandVePlugin],
    ])
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof context.loader.internal>

    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await context.loader.await()

    context.provide('workingDirectory', { get: () => workspace } as never)
    const session = (context.get('sessions') as SessionStore)
      .create(SessionId('loader-command-ve'), { meta: { createdAt: 1 } })
    const agent = { session, status: 'idle', options: {} } as unknown as Agent

    // 1. Discovery check
    expect(context.commands.list(agent)).toContainEqual({
      definitionId: '@deepseek-ai/dsh-command-ve:ve',
      name: 've',
      description: 'Manage durable foreman drafts, prompt audits, and cross-repo backpropagation',
      input: { hint: '<subcommand> ...', attachments: true },
    })

    // 2. Real execution + Session event persistence
    const execution = await context.commands.execute(agent, '/ve status', [], new AbortController().signal)
    expect(execution?.result.kind).toBe('success')
    expect(execution?.result.text).toContain('VE Status (read-only)')
    expect(execution?.result.text).toContain(vehHome)
    const events = session.snapshotEvents()
    expect(events.map(event => event.type)).toEqual(['command/run', 'command/done'])
    expect(events[0]?.type === 'command/run' ? events[0].data.args : undefined).toBe(' status')
    expect(session.deriveMessages()).toEqual([])

    // 3. HMR-safety: dispose the command-ve plugin fiber(s) and assert /ve is completely removed
    const veRuntime = context.registry.get(CommandVePlugin)
    expect(veRuntime !== undefined).toBe(true)
    await Promise.all([...(veRuntime?.fibers ?? [])].map(fiber => fiber.dispose()))
    expect(context.commands.list(agent).some(cmd => cmd.name === 've')).toBe(false)
  })
})
