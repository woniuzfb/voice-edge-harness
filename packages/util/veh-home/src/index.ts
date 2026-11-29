/**
 * Shared VoiceEdge Harness (VEH) home directory resolver.
 *
 * @module @deepseek-ai/dsh-veh-home
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Resolve the VoiceEdge Harness (VEH) home directory.
 *
 * Strict isolation: only reads `env.VEH_HOME` and never falls back to `DSH_HOME`.
 * When unset or whitespace-only, defaults to `~/.veh` under the operating-system home.
 * Expands `~`, `~/...`, and `~\...` against the operating-system home, and resolves
 * any other non-empty path against the current working directory.
 *
 * @param env - Environment dictionary to read `VEH_HOME` from; defaults to `process.env`.
 * @returns Normalized absolute path to the VEH home directory.
 */
export function getVehHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.VEH_HOME
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    const trimmed = fromEnv.trim()
    if (trimmed === '~') return homedir()
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homedir(), trimmed.slice(2))
    return resolve(trimmed)
  }
  return join(homedir(), '.veh')
}
