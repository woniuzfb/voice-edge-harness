import { spawnSync } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultParallelism } from './parallelism.ts'

const oxlintCli = fileURLToPath(new URL('../node_modules/oxlint/bin/oxlint', import.meta.url))
const defaultOxlintConfig = fileURLToPath(new URL('../.oxlintrc.json', import.meta.url))
const MAX_CAPTURED_OUTPUT_BYTES = 64 * 1024 * 1024
const FIX_FLAGS = new Set(['--fix', '--fix-dangerously', '--fix-suggestions'])
const META_FLAGS = new Set(['--help', '-h', '--version', '-V', '--init'])

function optionArgs(args: readonly string[]): readonly string[] {
  const separator = args.indexOf('--')
  return separator === -1 ? args : args.slice(0, separator)
}

function isFixInvocation(args: readonly string[]): boolean {
  return optionArgs(args).some(arg => FIX_FLAGS.has(arg))
}

function isMetaFlag(args: readonly string[]): boolean {
  return optionArgs(args).some(arg => META_FLAGS.has(arg))
}

function hasConfigFlag(args: readonly string[]): boolean {
  return optionArgs(args).some(arg =>
    arg === '-c'
    || arg.startsWith('-c=')
    || arg === '--config'
    || arg.startsWith('--config='))
}

function hasOutputFormat(args: readonly string[]): boolean {
  return optionArgs(args).some(arg =>
    arg === '-f'
    || arg.startsWith('-f=')
    || arg === '--format'
    || arg.startsWith('--format='))
}

function hasThreadsFlag(args: readonly string[]): boolean {
  return optionArgs(args).some(arg => arg === '--threads' || arg.startsWith('--threads='))
}

/** Complete Oxlint child-process arguments and environment. */
export interface OxlintInvocation {
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
}

/**
 * Apply the repository root config default and worker bound to both Oxlint backends.
 * Prepends `--config <repo-root>/.oxlintrc.json` unless the caller already passed `-c`/`--config` or a meta flag.
 * `DSH_OXLINT_THREADS` selects the bound; without it, CI keeps Oxlint's own default and other runs use the
 * [local worker budget](./parallelism.ts). A caller's own `--threads` without `DSH_OXLINT_THREADS` passes through.
 * @param args - Oxlint CLI arguments requested by the caller.
 * @param env - Environment inherited by the Oxlint process.
 * @param cpus - CPU count Node reports for this process.
 * @returns the complete CLI arguments and child environment.
 */
export function resolveOxlintInvocation(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cpus: number = availableParallelism(),
): OxlintInvocation {
  const injectedArgs: string[] = []
  if (!hasConfigFlag(args) && !isMetaFlag(args)) {
    injectedArgs.push('--config', defaultOxlintConfig)
  }
  if (env.CI === 'true' && !hasOutputFormat(args)) {
    injectedArgs.push('--format=default')
  }
  const raw = env.DSH_OXLINT_THREADS
  const explicit = raw !== undefined && raw !== ''
  if (explicit) {
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== raw) {
      throw new Error(`run-oxlint: DSH_OXLINT_THREADS must be a positive integer, got ${JSON.stringify(raw)}.`)
    }
  }
  if (hasThreadsFlag(args)) {
    if (explicit) throw new Error('run-oxlint: use DSH_OXLINT_THREADS instead of passing --threads directly.')
    return { args: [...injectedArgs, ...args], env: { ...env } }
  }
  if (!explicit && env.CI === 'true') return { args: [...injectedArgs, ...args], env: { ...env } }
  const threads = explicit ? raw : String(defaultParallelism(env, cpus))
  injectedArgs.push(`--threads=${threads}`)
  return {
    args: [...injectedArgs, ...args],
    env: { ...env, GOMAXPROCS: threads },
  }
}

function completeFrom(result: { readonly signal: NodeJS.Signals | null; readonly status: number | null }): void {
  if (result.signal !== null) {
    process.kill(process.pid, result.signal)
    return
  }
  process.exitCode = result.status ?? 1
}

function main(): void {
  const invocation = resolveOxlintInvocation(process.argv.slice(2), process.env)
  if (!isFixInvocation(invocation.args)) {
    const result = spawnSync(process.execPath, [oxlintCli, ...invocation.args], {
      env: invocation.env,
      stdio: 'inherit',
    })
    if (result.error !== undefined) throw result.error
    completeFrom(result)
    return
  }

  const first = spawnSync(process.execPath, [oxlintCli, ...invocation.args], {
    encoding: 'utf8',
    env: invocation.env,
    maxBuffer: MAX_CAPTURED_OUTPUT_BYTES,
  })
  if (first.error !== undefined) throw first.error
  if (first.signal !== null) {
    completeFrom(first)
    return
  }
  if (first.status === 0) {
    process.stdout.write(first.stdout)
    process.stderr.write(first.stderr)
    process.exitCode = 0
    return
  }

  // Overlapping JS-plugin fixes can expose one more fixable diagnostic after the first pass.
  const second = spawnSync(process.execPath, [oxlintCli, ...invocation.args], {
    env: invocation.env,
    stdio: 'inherit',
  })
  if (second.error !== undefined) throw second.error
  completeFrom(second)
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) main()
