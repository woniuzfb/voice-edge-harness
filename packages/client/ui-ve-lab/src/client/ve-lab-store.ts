/**
 * Root-scoped UI viewing state for the standalone VE Lab main panel.
 *
 * Keeps only view presentation preferences (`chat` vs `trajectory`) so
 * business session data stays in the React-free `VeLabSource` object layer.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import type { VeLabViewMode } from './types.ts'

/** Persisted viewing preferences for the VE Lab main panel. */
export interface VeLabUiState {
  view: VeLabViewMode
}

const veLabActions = {
  setView: (state: VeLabUiState, view: VeLabViewMode) => {
    state.view = view
  },
}

/**
 * Create the root-scoped store handle registered on the VE Lab `main` entry.
 * @returns store handle managing the active embedded conversation view.
 */
export function createVeLabStore(): EngineStoreHandle<VeLabUiState, typeof veLabActions> {
  return defineStore({
    init: (): VeLabUiState => ({ view: 'chat' }),
    actions: veLabActions,
  })
}

/** Framework-bound store props injected into `VeLabPage`. */
export type VeLabStoreProps = PropsStore<ReturnType<typeof createVeLabStore>>
