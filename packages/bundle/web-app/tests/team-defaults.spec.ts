/** Web bundle default and explicit override for the Agent Teams composition row. */
import { fileURLToPath } from 'node:url'
import { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { describe, expect, it } from 'vitest'

function composeWebAgentTeamRow(extraPatches: Parameters<typeof applyEntryPatches>[1] = []) {
  const basePatches = loadOverlayPatches('base-team-defaults', fileURLToPath(new URL('../../base/cordis.patch.yml', import.meta.url)))
  const webPatches = loadOverlayPatches('web-team-defaults', fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)))
  const composed = applyEntryPatches(
    [],
    [...basePatches, ...webPatches, ...extraPatches],
    (message) => { throw new Error(message) },
  )
  const matches = composed.filter(row => row.id === 'agent-team')
  expect(matches).toHaveLength(1)
  return matches[0]!
}

describe('web-app agent-team defaults', () => {
  it('BUG_REPRO: enables Agent Teams by default in the web bundle while retaining maxTasks', () => {
    const row = composeWebAgentTeamRow()
    expect(row.name).toBe('@deepseek-ai/dsh-agent-team')
    expect(row.config).toEqual({
      maxTasks: 256,
      defaultEnabled: true,
    })
  })

  it('PRESERVATION: allows an explicit profile patch to disable defaultEnabled', () => {
    const row = composeWebAgentTeamRow([{
      id: 'agent-team',
      config: {
        maxTasks: 256,
        defaultEnabled: false,
      },
    }])
    expect(row.name).toBe('@deepseek-ai/dsh-agent-team')
    expect(row.config).toEqual({
      maxTasks: 256,
      defaultEnabled: false,
    })
  })
})
