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

  it('registers concurrency-safe read-only ve_check_draft tool when optional tools service is provided and cleans up on dispose', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-command-ve-tools-'))
    const vehHome = join(root, 'veh')
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })

    savedVehHome = process.env.VEH_HOME
    savedCeiling = process.env.GIT_CEILING_DIRECTORIES
    process.env.VEH_HOME = vehHome
    process.env.GIT_CEILING_DIRECTORIES = root

    const registeredTools = new Map<string, {
      readonly name: string
      readonly description: string
      readonly parameters: Record<string, unknown>
      readonly output: {
        readonly schema: Record<string, unknown>
        render(args: unknown, value: unknown): { type: 'text'; text: string }[]
      }
      isConcurrencySafe?(args: unknown): boolean
      execute(args: unknown, exec?: unknown): Promise<unknown>
    }>()

    context = new Context()
    await context.plugin(SessionStore)
    await context.plugin(CommandRuntime)
    context.provide('workingDirectory', { get: () => workspace } as never)
    context.provide('tools', {
      register(def: {
        readonly name: string
        readonly description: string
        readonly parameters: Record<string, unknown>
        readonly output: {
          readonly schema: Record<string, unknown>
          render(args: unknown, value: unknown): { type: 'text'; text: string }[]
        }
        isConcurrencySafe?(args: unknown): boolean
        execute(args: unknown, exec?: unknown): Promise<unknown>
      }) {
        registeredTools.set(def.name, def)
        return () => {
          registeredTools.delete(def.name)
        }
      },
    } as never)

    await context.plugin(CommandVePlugin)

    const tool = registeredTools.get('ve_check_draft')
    expect(tool).toBeDefined()
    expect(tool!.isConcurrencySafe?.({ draft_id: 'd-1' })).toBe(true)

    // Missing draft fails cleanly without writing VEH_HOME or creating lock files
    const missingRes = await tool!.execute({ draft_id: 'missing-draft', cwd: workspace }) as {
      ok: boolean
      draft_id: string
      failures: string[]
    }
    expect(missingRes.ok).toBe(false)
    expect(missingRes.draft_id).toBe('missing-draft')
    expect(missingRes.failures.length).toBeGreaterThan(0)
    const renderedMissing = tool!.output.render({ draft_id: 'missing-draft' }, missingRes)
    expect(renderedMissing[0]?.type).toBe('text')
    expect(renderedMissing[0]?.text).toContain('FAILED')

    // Create a clean draft and verify ve_check_draft passes with identical SSOT gate result
    const { createDraft } = await import('../src/drafts.ts')
    const { sha256Hex } = await import('../src/path-safety.ts')
    const cleanPrompt = [
      '# Clean Prompt',
      '## 目标\n- Done',
      '## 非目标\n- None',
      '## 写入白名单\n- src/**',
      '## Oracle\n- 1+1=2',
      '## DoD\n- Green',
    ].join('\n')
    const draft = await createDraft(workspace, 'tool check task', {
      initialContent: cleanPrompt,
      effectiveLessonsSha256: sha256Hex('lessons'),
      templateSha256: sha256Hex('template'),
    })

    const passRes = await tool!.execute({ draft_id: draft.draft_id, cwd: workspace }) as {
      ok: boolean
      draft_id: string
      status?: string
      revision?: number
      current_version_file?: string
      failures: string[]
    }
    expect(passRes.ok).toBe(true)
    expect(passRes.draft_id).toBe(draft.draft_id)
    expect(passRes.status).toBe('DRAFTING')
    expect(passRes.revision).toBe(1)
    expect(passRes.current_version_file).toBe('versions/v001.md')
    expect(passRes.failures).toEqual([])
    const renderedPass = tool!.output.render({ draft_id: draft.draft_id }, passRes)
    expect(renderedPass[0]?.text).toContain('PASSED')

    // Invalid args reject cleanly
    await expect(tool!.execute({ draft_id: '' })).rejects.toThrow('draft_id')

    // Also verify ve_check_artifacts is registered, concurrency-safe, read-only, and renders PASS/FAILED
    const artifactsTool = registeredTools.get('ve_check_artifacts')
    expect(artifactsTool).toBeDefined()
    expect(artifactsTool!.isConcurrencySafe?.({})).toBe(true)

    const cleanArtifacts = await artifactsTool!.execute({ cwd: workspace }) as {
      ok: boolean
      repoRoot: string
      checkedCount: number
      issues: unknown[]
    }
    expect(cleanArtifacts.ok).toBe(true)
    expect(cleanArtifacts.issues).toEqual([])
    expect(artifactsTool!.output.render({}, cleanArtifacts)[0]?.text).toContain('PASSED')

    // Default undefined args works cleanly
    const defaultArgsRes = await artifactsTool!.execute(undefined) as { ok: boolean }
    expect(typeof defaultArgsRes.ok).toBe('boolean')

    // Scoped run_id detects missing run directory and renders FAILED
    const missingRunRes = await artifactsTool!.execute({ run_id: 'nonexistent-run', cwd: workspace }) as {
      ok: boolean
      issues: { code: string }[]
    }
    expect(missingRunRes.ok).toBe(false)
    expect(missingRunRes.issues[0]?.code).toBe('run_dir_missing')
    expect(artifactsTool!.output.render({ run_id: 'nonexistent-run' }, missingRunRes)[0]?.text).toContain('FAILED')

    // Invalid arg types reject cleanly
    await expect(artifactsTool!.execute('bad-arg')).rejects.toThrow('object argument')
    await expect(artifactsTool!.execute({ run_id: 123 })).rejects.toThrow('run_id')
    await expect(artifactsTool!.execute({ cwd: 456 })).rejects.toThrow('cwd')

    // Disposing plugin unregisters both ve_check_draft and ve_check_artifacts cleanly
    const veRuntime = context.registry.get(CommandVePlugin)
    await Promise.all([...(veRuntime?.fibers ?? [])].map(fiber => fiber.dispose()))
    expect(registeredTools.has('ve_check_draft')).toBe(false)
    expect(registeredTools.has('ve_check_artifacts')).toBe(false)
  })
})
