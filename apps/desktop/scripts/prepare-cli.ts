/** Package terminal launch scripts that reuse the installed Electron runtime. */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDesktopProductName, resolveDesktopRuntimeDirName } from './desktop-build-plugin.mjs'

/**
 * Copy the platform launcher into the application's public command directory.
 * @param destination - Physical runtime/cli directory prepared for the application.
 * @param platform - Target Desktop operating system.
 * @param env - Packaging environment used to resolve product and runtime directory names.
 */
export function prepareDesktopCli(
  destination: string,
  platform: 'darwin' | 'win32',
  env: NodeJS.ProcessEnv = process.env,
): void {
  const name = platform === 'win32' ? 'dsh.cmd' : 'dsh'
  const command = join(destination, 'bin', name)
  mkdirSync(join(destination, 'bin'), { recursive: true })
  const template = readFileSync(join(import.meta.dirname, '..', 'cli', name), 'utf8')
  const productName = resolveDesktopProductName(env)
  const runtimeDirName = resolveDesktopRuntimeDirName(env)
  const rendered = platform === 'win32'
    ? template
      .replace('DeepSeek Harness.exe', `${productName}.exe`)
      .replace('\\app.asar\\dsh\\', `\\app.asar\\${runtimeDirName}\\`)
    : template
      .replace('/MacOS/DeepSeek Harness', `/MacOS/${productName}`)
      .replace('/app.asar/dsh/', `/app.asar/${runtimeDirName}/`)
  writeFileSync(command, rendered, 'utf8')
  if (platform === 'darwin') chmodSync(command, 0o755)
}
