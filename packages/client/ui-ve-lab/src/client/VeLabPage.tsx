/**
 * Standalone VE Lab `main` panel.
 *
 * Composes an embedded native VEH conversation area (`<SessionProvider>` +
 * `'ve-lab.conversation'`) beside the VE Lab control and diagnostics rail.
 * Obeys `one handle, one scope`: reads the `chat` / `trajectory` view mode from
 * its root-scoped store and forwards `{ view }` down to the session-scoped
 * child slot.
 */
import type { ReactNode } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  VeLabConfigPatch,
  VeLabCreateSessionRequest,
  VeLabManualToolCallOverride,
  VeLabSnapshot,
} from './types.ts'
import type { VeLabStoreProps } from './ve-lab-store.ts'
import { VeLabPanel } from './VeLabPanel.tsx'
import css from './VeLabPanel.module.css'

/** Injected reactive snapshot hook and plain actions for {@link VeLabPage}. */
export interface VeLabPageInjected {
  readonly hooks: { readonly labState: HostObservable<VeLabSnapshot> }
  readonly onCreateSession: (request?: VeLabCreateSessionRequest) => Promise<void>
  readonly onSelectPerspective: (targetSessionId: SessionId) => void
  readonly onRefresh: () => Promise<void>
  readonly onUpdateConfig: (patch: VeLabConfigPatch) => Promise<void>
  readonly onEnqueueManualToolCall: (override: VeLabManualToolCallOverride) => Promise<void>
  readonly onResetSession: () => Promise<void>
}

/** Derived five-share props for {@link VeLabPage}. */
export type VeLabPageProps = PropsRuntime<'main'>
  & PropsRenderSlots<'ve-lab.conversation'>
  & VeLabStoreProps
  & PropsLocale<'ve.lab'>
  & InjectFace<VeLabPageInjected>

/**
 * Render the standalone VE Lab main workspace page.
 * @param props - derived `main` runtime seats, child slot renderer, store, locale, and actions.
 * @returns the two-pane VE Lab simulator page.
 */
export function VeLabPage({
  useStore,
  actions,
  useLabState,
  SessionProvider,
  renderSlot,
  onCreateSession,
  onSelectPerspective,
  onRefresh,
  onUpdateConfig,
  onEnqueueManualToolCall,
  onResetSession,
  t,
}: VeLabPageProps): ReactNode {
  const view = useStore(state => state.view)
  const snapshot = useLabState(value => value)

  return (
    <div className={css.page} data-ve-lab-page="">
      <div className={css.conversationColumn}>
        <header className={css.pageHeader}>
          <div className={css.pageTitleGroup}>
            <h2 className={css.pageTitle}>{t('panelTitle')}</h2>
            <span className={css.pageSubtitle}>{t('page.subtitle')}</span>
            {snapshot.state !== undefined && (
              <Tag tone="info">{`${snapshot.state.role} · ${snapshot.state.currentNodeId}`}</Tag>
            )}
          </div>
          <div className={css.viewSwitcher} role="group" aria-label={t('panelTitle')}>
            <Button
              variant={view === 'chat' ? 'primary' : 'outline'}
              size="sm"
              aria-pressed={view === 'chat'}
              onClick={() => { actions.setView('chat') }}
            >
              {t('page.viewChat')}
            </Button>
            <Button
              variant={view === 'trajectory' ? 'primary' : 'outline'}
              size="sm"
              aria-pressed={view === 'trajectory'}
              onClick={() => { actions.setView('trajectory') }}
            >
              {t('page.viewTrajectory')}
            </Button>
          </div>
        </header>

        <div className={css.conversationBody} data-ve-lab-conversation="">
          {snapshot.activeReference !== undefined
            ? (
              <SessionProvider session={snapshot.activeReference}>
                {renderSlot('ve-lab.conversation', { view })}
              </SessionProvider>
            )
            : snapshot.status === 'error'
              ? (
                <div className={css.centeredState} role="alert">
                  <span>{t('status.error')}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={snapshot.pendingAction}
                    onClick={() => { void onCreateSession() }}
                  >
                    {t('status.retry')}
                  </Button>
                </div>
              )
              : (
                <div className={css.centeredState} role="status">
                  <span>{t('status.loading')}</span>
                </div>
              )}
        </div>
      </div>

      <aside className={css.sideRail}>
        <VeLabPanel
          snapshot={snapshot}
          onCreateSession={onCreateSession}
          onSelectPerspective={onSelectPerspective}
          onRefresh={onRefresh}
          onUpdateConfig={onUpdateConfig}
          onEnqueueManualToolCall={onEnqueueManualToolCall}
          onResetSession={onResetSession}
          t={t}
        />
      </aside>
    </div>
  )
}
