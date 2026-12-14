import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const decoratorSyntax = /^\s*@[A-Za-z_$][\w$]*/m

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Worker arguments that keep process-wide Web Storage from shadowing jsdom storage.
 * Node lists the positive spelling in `allowedNodeEnvironmentFlags` for this negatable flag.
 */
export const vitestExecArgv = process.allowedNodeEnvironmentFlags.has('--webstorage') ? ['--no-webstorage'] : []

/**
 * Mirror `tsconfig.base.json` source-plane paths into Vite `resolve.alias` entries
 * for test suites outside project tsconfigs skipped by native `resolve.tsconfigPaths`.
 * @param rootDir - repository root containing `tsconfig.base.json`.
 * @returns regex alias entries ordered with exact matches first, then longest wildcard prefix.
 */
export function loadTsconfigBaseAliases(
  rootDir = dirname(fileURLToPath(import.meta.url)),
): Array<{ find: RegExp, replacement: string }> {
  const basePath = resolve(rootDir, 'tsconfig.base.json')
  const { config, error } = ts.parseConfigFileTextToJson(basePath, readFileSync(basePath, 'utf8'))
  if (error || !config?.compilerOptions?.paths) {
    throw new Error(`Failed to read compilerOptions.paths from ${basePath}`)
  }
  const paths = config.compilerOptions.paths as Record<string, string[]>
  const exact: Array<{ find: RegExp, replacement: string }> = []
  const wildcard: Array<{ prefixLength: number, find: RegExp, replacement: string }> = []
  for (const [pattern, targets] of Object.entries(paths)) {
    const target = targets[0]
    if (!target) continue
    const starIndex = pattern.indexOf('*')
    if (starIndex === -1) {
      exact.push({
        find: new RegExp(`^${escapeRegExp(pattern)}$`),
        replacement: resolve(rootDir, target),
      })
      continue
    }
    const targetStar = target.indexOf('*')
    if (targetStar === -1) continue
    const prefix = pattern.slice(0, starIndex)
    const suffix = pattern.slice(starIndex + 1)
    const targetPrefix = target.slice(0, targetStar)
    const targetSuffix = target.slice(targetStar + 1)
    const resolvedPrefix = resolve(rootDir, targetPrefix)
    const prefixWithSlash = targetPrefix.endsWith('/') && !resolvedPrefix.endsWith('/') ? `${resolvedPrefix}/` : resolvedPrefix
    wildcard.push({
      prefixLength: prefix.length,
      find: new RegExp(`^${escapeRegExp(prefix)}(.+)${escapeRegExp(suffix)}$`),
      replacement: `${prefixWithSlash}$1${targetSuffix}`,
    })
  }
  wildcard.sort((a, b) => b.prefixLength - a.prefixLength)
  return [...exact, ...wildcard.map(({ find, replacement }) => ({ find, replacement }))]
}

/**
 * Transform standard TypeScript decorators before Vite's default parser sees source files.
 * @returns a pre-transform Vite plugin shared by source-mode test configurations.
 */
export function standardDecoratorPlugin() {
  return {
    name: 'dsh-standard-decorators',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const file = id.split('?', 1)[0]!
      if (!/\.[cm]?tsx?$/.test(file) || !decoratorSyntax.test(code)) return
      const result = ts.transpileModule(code, {
        fileName: file,
        compilerOptions: {
          target: ts.ScriptTarget.ES2024,
          module: ts.ModuleKind.ESNext,
          jsx: file.endsWith('x') ? ts.JsxEmit.ReactJSX : undefined,
          sourceMap: true,
        },
      })
      return {
        code: result.outputText
          .replace(
            /^(\s*)(__esDecorate\()/gmu,
            '$1/* v8 ignore next -- compiler-synthetic decorator accessors have no source behavior */ $2',
          )
          .replace(/\n?\/\/# sourceMappingURL=.*$/u, '\n'),
        map: result.sourceMapText,
      }
    },
  }
}
