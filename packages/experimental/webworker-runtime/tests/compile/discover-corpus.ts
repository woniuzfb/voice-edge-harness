import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../../../../../', import.meta.url))

/** @returns Sorted subdirectory names, or none when the path is not a readable directory. */
function subdirectories(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** @returns Whether the path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Discover built bundles under `packages/<group>/<package>/lib/index.js` and
 * `vendor/<package>/lib/index.js`, skipping orphaned directories that lack a
 * `package.json`.
 * @param root - workspace root directory to scan.
 * @returns Built bundle paths in stable order.
 */
export function discover(root = repositoryRoot): string[] {
  const found: string[] = []
  for (const group of ['packages', 'vendor']) {
    const groupDirectory = join(root, group)
    for (const entry of subdirectories(groupDirectory)) {
      // `packages/<group>/<package>/lib/index.js`, `vendor/<package>/lib/index.js`.
      const packageDirectories = group === 'vendor'
        ? [join(groupDirectory, entry)]
        : subdirectories(join(groupDirectory, entry))
          .map(child => join(groupDirectory, entry, child))
      for (const packageDirectory of packageDirectories) {
        if (!isFile(join(packageDirectory, 'package.json'))) continue
        const bundle = join(packageDirectory, 'lib', 'index.js')
        if (isFile(bundle)) found.push(bundle)
      }
    }
  }
  return found
}
