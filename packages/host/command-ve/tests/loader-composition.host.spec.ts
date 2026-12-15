import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader, { type ModuleLoaderV2 } from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as CommandVePlugin from '../src/index.ts'
import { ensureRepoRoleLessons, ROLE_LESSON_ROLES, ROLE_LESSON_SEED_FILES } from '../src/seeds.ts'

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
    expect(Object.keys(CommandVePlugin).sort()).toEqual(['Config', 'apply', 'inject', 'name'])
    expect(CommandVePlugin.name).toBe('command-ve')
    expect(CommandVePlugin.inject).toEqual(['commands'])
    expect(ROLE_LESSON_ROLES).toEqual(['foreman', 'impl-lead', 'audit-lead'])
    expect(ROLE_LESSON_SEED_FILES).toHaveLength(6)
    expect(typeof ensureRepoRoleLessons).toBe('function')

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
    context.loader.internal = createStubLoader(modules)

    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await context.loader.await()

    context.provide('workingDirectory', { get: () => workspace } as never)
    const session = (context.get('sessions') as SessionStore)
      .create(SessionId('loader-command-ve'), { meta: { createdAt: 1 } })
    const agent: Agent = { session, status: 'idle', options: {} } as never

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

    // Invalid args reject cleanly (non-object, empty draft_id, non-string cwd)
    await expect(tool!.execute('not-an-object')).rejects.toThrow('draft_id')
    await expect(tool!.execute(null)).rejects.toThrow('draft_id')
    await expect(tool!.execute([])).rejects.toThrow('draft_id')
    await expect(tool!.execute({ draft_id: '' })).rejects.toThrow('draft_id')
    await expect(tool!.execute({ draft_id: 'd-1', cwd: 123 })).rejects.toThrow('cwd')

    // Also verify ve_check_artifacts is registered, concurrency-safe, read-only, and renders PASS/FAILED
    const artifactsTool = registeredTools.get('ve_check_artifacts')
    expect(artifactsTool).toBeDefined()
    expect(artifactsTool!.description).toContain('role-autonomous lessons')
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

    // Exercise resolveToolCwd fallback chain: get(session) -> current() -> defaultDirectory -> header.cwd -> process.cwd()
    const execWithSession = { agent: { session: { header: { cwd: workspace } } } }
    const fromSessionGet = await artifactsTool!.execute({}, execWithSession) as { repoRoot: string }
    expect(fromSessionGet.repoRoot).toBe(workspace)

    // Test remaining resolveToolCwd fallbacks and non-registerable tools service
    const altCtx = new Context()
    await altCtx.plugin(SessionStore)
    await altCtx.plugin(CommandRuntime)
    const altTools = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>()
    let wdImpl: {
      get?(session: unknown): string
      current?(): string
      defaultDirectory?: string
    } | undefined = { get: () => '', current: () => workspace }
    altCtx.provide('workingDirectory', {
      get: (s: unknown) => wdImpl?.get?.(s),
      current: () => wdImpl?.current?.(),
      get defaultDirectory() { return wdImpl?.defaultDirectory },
    } as never)
    altCtx.provide('tools', {
      register(def: { readonly name: string; execute(args: unknown, exec?: unknown): Promise<unknown> }) {
        altTools.set(def.name, def)
        return () => { altTools.delete(def.name) }
      },
    } as never)
    await altCtx.plugin(CommandVePlugin)
    const altArtifacts = altTools.get('ve_check_artifacts')!

    // wdService.get returns '' -> falls back to wdService.current()
    expect((await altArtifacts.execute({}, execWithSession) as { repoRoot: string }).repoRoot).toBe(workspace)
    // wdService.current() returns '' -> falls back to wdService.defaultDirectory
    wdImpl = { get: () => '', current: () => '', defaultDirectory: workspace }
    expect((await altArtifacts.execute({}, execWithSession) as { repoRoot: string }).repoRoot).toBe(workspace)
    // wdService.defaultDirectory is '' -> falls back to session.header.cwd
    wdImpl = { get: () => '', current: () => '', defaultDirectory: '' }
    expect((await altArtifacts.execute({}, execWithSession) as { repoRoot: string }).repoRoot).toBe(workspace)
    // session.header.cwd empty -> falls back to process.cwd()
    expect(typeof (await altArtifacts.execute({}, { agent: { session: { header: { cwd: '' } } } }) as { ok: boolean }).ok).toBe('boolean')
    await altCtx.fiber.dispose()

    // Non-registerable tools service exits cleanly without throwing
    const badToolsCtx = new Context()
    await badToolsCtx.plugin(SessionStore)
    await badToolsCtx.plugin(CommandRuntime)
    badToolsCtx.provide('tools', {} as never)
    await badToolsCtx.plugin(CommandVePlugin)
    await badToolsCtx.fiber.dispose()

    // Scoped run_id detects missing run directory and renders FAILED
    const missingRunRes = await artifactsTool!.execute({ run_id: 'nonexistent-run', cwd: workspace }) as {
      ok: boolean
      issues: { code: string }[]
    }
    expect(missingRunRes.ok).toBe(false)
    expect(missingRunRes.issues[0]?.code).toBe('run_dir_missing')
    expect(artifactsTool!.output.render({ run_id: 'nonexistent-run' }, missingRunRes)[0]?.text).toContain('FAILED')

    // Verify ve_check_artifacts exposes optional stage enum and forwards string stage to checkRepoArtifacts SSOT
    const artifactParamProps = (artifactsTool!.parameters.properties as Record<string, { enum?: string[] }>)
    expect(artifactParamProps.stage?.enum).toEqual([
      'stage_0',
      'stage_1_milestone_a',
      'stage_2_milestone_b',
      'stage_3_pre_pass',
      'stage_4_compare',
      'stage_5_rework',
      'stage_6_finalize',
    ])
    const badStageRes = await artifactsTool!.execute({ run_id: 'nonexistent-run', stage: 'invalid_stage', cwd: workspace }) as {
      ok: boolean
      stage?: string
      issues: { code: string }[]
    }
    expect(badStageRes.ok).toBe(false)
    expect(badStageRes.stage).toBeUndefined()
    expect(badStageRes.issues[0]?.code).toBe('stage_gate_invalid_request')

    // Invalid arg types reject cleanly
    await expect(artifactsTool!.execute('bad-arg')).rejects.toThrow('object argument')
    await expect(artifactsTool!.execute({ run_id: 123 })).rejects.toThrow('run_id')
    await expect(artifactsTool!.execute({ stage: 789 })).rejects.toThrow('stage')
    await expect(artifactsTool!.execute({ cwd: 456 })).rejects.toThrow('cwd')

    // Disposing plugin unregisters both ve_check_draft and ve_check_artifacts cleanly
    const veRuntime = context.registry.get(CommandVePlugin)
    await Promise.all([...(veRuntime?.fibers ?? [])].map(fiber => fiber.dispose()))
    expect(registeredTools.has('ve_check_draft')).toBe(false)
    expect(registeredTools.has('ve_check_artifacts')).toBe(false)
  })

  it('hides ve_check_draft and ve_check_artifacts on minimal preset and exposes them on standard preset', async () => {
    const registeredWhen = new Map<string, (ctx: { readonly agent?: { readonly session?: unknown } }) => boolean | Promise<boolean>>()

    context = new Context()
    await context.plugin(SessionStore)
    await context.plugin(CommandRuntime)
    context.provide('tools', {
      register(
        def: { readonly name: string },
        options?: { readonly when?: (ctx: { readonly agent?: { readonly session?: unknown } }) => boolean | Promise<boolean> },
      ) {
        if (options?.when !== undefined) {
          registeredWhen.set(def.name, options.when)
        }
        return () => {
          registeredWhen.delete(def.name)
        }
      },
    } as never)

    await context.plugin(CommandVePlugin)

    const draftWhen = registeredWhen.get('ve_check_draft')
    const artifactsWhen = registeredWhen.get('ve_check_artifacts')
    expect(draftWhen).toBeDefined()
    expect(artifactsWhen).toBeDefined()

    // Missing agent/session defaults to visible.
    expect(await draftWhen!({})).toBe(true)
    expect(await artifactsWhen!({})).toBe(true)

    // Standard preset session is visible.
    const standardSession = context.sessions.create(SessionId('ve-tool-standard'), { meta: { agentPreset: 'standard' } })
    expect(await draftWhen!({ agent: { session: standardSession } })).toBe(true)
    expect(await artifactsWhen!({ agent: { session: standardSession } })).toBe(true)

    // Minimal preset header hides both tools.
    const minimalSession = context.sessions.create(SessionId('ve-tool-minimal'), { meta: { agentPreset: 'minimal' } })
    expect(await draftWhen!({ agent: { session: minimalSession } })).toBe(false)
    expect(await artifactsWhen!({ agent: { session: minimalSession } })).toBe(false)

    // Switching from standard to minimal via agent-preset/selected hides both tools; switching back restores them.
    standardSession.append([['agent-preset/selected', { agentPreset: 'minimal' }]] as never)
    expect(await draftWhen!({ agent: { session: standardSession } })).toBe(false)
    expect(await artifactsWhen!({ agent: { session: standardSession } })).toBe(false)

    standardSession.append([['agent-preset/selected', { agentPreset: 'standard' }]] as never)
    expect(await draftWhen!({ agent: { session: standardSession } })).toBe(true)
    expect(await artifactsWhen!({ agent: { session: standardSession } })).toBe(true)

    // Optional agentPresets.presetForSession takes precedence when mounted.
    context.provide('agentPresets' as never, {
      presetForSession: (session: { id: SessionId }) => session.id === standardSession.id ? 'minimal' : 'standard',
    } as never)
    expect(await draftWhen!({ agent: { session: standardSession } })).toBe(false)
    expect(await artifactsWhen!({ agent: { session: standardSession } })).toBe(false)
    expect(await draftWhen!({ agent: { session: minimalSession } })).toBe(true)
    expect(await artifactsWhen!({ agent: { session: minimalSession } })).toBe(true)
  })

  it('folds seeded agent-preset/selected events without agentPresets, advances on live append, and never penetrates authoritative null', async () => {
    const registeredWhen = new Map<string, (ctx: { readonly agent?: { readonly session?: unknown } }) => boolean | Promise<boolean>>()

    context = new Context()
    await context.plugin(SessionStore)
    await context.plugin(CommandRuntime)
    context.provide('tools', {
      register(
        def: { readonly name: string },
        options?: { readonly when?: (ctx: { readonly agent?: { readonly session?: unknown } }) => boolean | Promise<boolean> },
      ) {
        if (options?.when !== undefined) {
          registeredWhen.set(def.name, options.when)
        }
        return () => {
          registeredWhen.delete(def.name)
        }
      },
    } as never)

    await context.plugin(CommandVePlugin)

    const draftWhen = registeredWhen.get('ve_check_draft')!
    const artifactsWhen = registeredWhen.get('ve_check_artifacts')!

    const makeSeed = (agentPreset: string): SessionEvent => ({
      type: 'agent-preset/selected',
      seq: SessionSeq(0),
      time: 1,
      data: { agentPreset },
    } as never)

    // 1) header:'standard' + seed:'minimal' (seed events never emit on 'session/event') -> hidden.
    const seededStdToMin = context.sessions.create(SessionId('ve-seeded-std-to-min'), {
      meta: { agentPreset: 'standard' },
      seed: [makeSeed('minimal')],
    })
    expect(await draftWhen({ agent: { session: seededStdToMin } })).toBe(false)
    expect(await artifactsWhen({ agent: { session: seededStdToMin } })).toBe(false)

    // 3) Live append after seeded restore incrementally advances projection back to standard -> visible.
    seededStdToMin.append([['agent-preset/selected', { agentPreset: 'standard' }]] as never)
    expect(await draftWhen({ agent: { session: seededStdToMin } })).toBe(true)
    expect(await artifactsWhen({ agent: { session: seededStdToMin } })).toBe(true)

    // 2) header:'minimal' + seed:'standard' -> visible.
    const seededMinToStd = context.sessions.create(SessionId('ve-seeded-min-to-std'), {
      meta: { agentPreset: 'minimal' },
      seed: [makeSeed('standard')],
    })
    expect(await draftWhen({ agent: { session: seededMinToStd } })).toBe(true)
    expect(await artifactsWhen({ agent: { session: seededMinToStd } })).toBe(true)

    // 4) Authoritative agentPresets.presetForSession returning null must NOT fall through to minimal header/seed.
    const seededAuthNull = context.sessions.create(SessionId('ve-seeded-auth-null'), {
      meta: { agentPreset: 'minimal' },
      seed: [makeSeed('minimal')],
    })
    context.provide('agentPresets' as never, {
      presetForSession: () => null,
    } as never)
    expect(await draftWhen({ agent: { session: seededAuthNull } })).toBe(true)
    expect(await artifactsWhen({ agent: { session: seededAuthNull } })).toBe(true)
  })
})
