/**
 * Dual-mode package root resolver for locating bundled `src/seeds/` and `src/schemas/`
 * assets identically from both source (`src/*.ts`) and built (`lib/index.js`) runtimes.
 *
 * @module @deepseek-ai/dsh-command-ve/asset-root
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const EXPECTED_PACKAGE_NAME = '@deepseek-ai/dsh-command-ve'

/**
 * Locate the root directory of `@deepseek-ai/dsh-command-ve` by walking upward
 * from the given module URL or filesystem path until a matching `package.json` is found.
 *
 * @param startUrl - Optional starting `file://` URL or filesystem path; defaults to `import.meta.url`.
 * @returns Absolute path to the package root directory.
 */
export function resolvePackageRoot(startUrl: string = import.meta.url): string {
  const startPath = startUrl.startsWith('file:') ? fileURLToPath(startUrl) : resolve(startUrl)
  let current = existsSync(startPath) && statSync(startPath).isDirectory()
    ? startPath
    : dirname(startPath)

  for (;;) {
    const manifestPath = join(current, 'package.json')
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown }
        if (parsed.name === EXPECTED_PACKAGE_NAME) {
          return current
        }
      } catch {
        // Ignore malformed unrelated package.json while walking upward.
      }
    }
    const parent = dirname(current)
    if (parent === current) {
      throw new Error(`Unable to locate package root for ${EXPECTED_PACKAGE_NAME} from ${startUrl}`)
    }
    current = parent
  }
}
