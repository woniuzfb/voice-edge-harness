/**
 * Session-scoped embedded conversation host for the standalone VE Lab page.
 *
 * Mounts inside `<SessionProvider>` rendered by `VeLabPage`, reads the active
 * view (`chat` | `trajectory`) from its owner prop (obeying `one handle, one
 * scope`), and delegates rendering to the shared `conversation.content` factory
 * with module-level stable view components.
 */
import type { ReactNode } from 'react'
import type { ConversationViewsProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import styles from './VeLabPanel.module.css'

/**
 * Fixed Chat view adapter for the embedded VE Lab conversation.
 * @param props - factory local slot props supplying `renderSlot`.
 * @returns the native Chat conversation session view.
 */
export function ChatOnlyView(props: ConversationViewsProps): ReactNode {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

/**
 * Fixed Trajectory view adapter for the embedded VE Lab conversation.
 * @param props - factory local slot props supplying `renderSlot`.
 * @returns the native Trajectory conversation session view.
 */
export function TrajectoryOnlyView(props: ConversationViewsProps): ReactNode {
  return <>{props.renderSlot('conversation.session', { view: 'trajectory' })}</>
}

const CHAT_FACTORY_OPTIONS = { slots: { views: ChatOnlyView } } as const
const TRAJECTORY_FACTORY_OPTIONS = { slots: { views: TrajectoryOnlyView } } as const

/** Derived five-share props for {@link VeLabConversationHost}. */
export type VeLabConversationHostProps =
  PropsRuntime<'ve-lab.conversation'> & PropsRenderFactories

/**
 * Render the native embedded VEH conversation for the active VE Lab session or subagent.
 * @param props - session-scoped runtime seats, `view` owner prop, and factory renderer.
 * @returns the embedded `conversation.content` factory instance.
 */
export function VeLabConversationHost({
  view,
  useSession,
  renderFactorySlot,
}: VeLabConversationHostProps): ReactNode {
  const openState = useSession(session => session.openState)
  const phase = openState === 'loading' ? 'settling' : 'active'

  return (
    <div className={styles.conversationHost} data-ve-lab-open-state={openState}>
      {renderFactorySlot(
        'conversation.content',
        { variant: 'embedded', phase, hero: false, hideModelSelector: true },
        view === 'chat' ? CHAT_FACTORY_OPTIONS : TRAJECTORY_FACTORY_OPTIONS,
      )}
    </div>
  )
}
