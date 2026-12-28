/**
 * Browser half of the built-in VE Lab UI plugin.
 *
 * Registers the `ve.lab` 8-locale dictionary, the left-sidebar `ve-lab` panel
 * entry (`sidebar.panellist`), the standalone `main` panel (`key: 've-lab'`),
 * and its session-scoped `'ve-lab.conversation'` child slot. Never registers
 * into ordinary session headers or right-sidebar tabs, and never polls
 * `_ve_lab/state` for ordinary sessions.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { de, en, es, fr, ja, NS, pt, ru, zh, type VeLabKey } from './locales.ts'
import type { VeLabViewMode } from './types.ts'
import { VeLabConversationHost } from './VeLabConversationHost.tsx'
import { VeLabNavIcon } from './VeLabNavIcon.tsx'
import { VeLabPage, type VeLabPageInjected } from './VeLabPage.tsx'
import { createVeLabSource } from './ve-lab-source.ts'
import { createVeLabStore } from './ve-lab-store.ts'

const VE_LAB_PANEL_ID = 've-lab' as MainPanelId

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Standalone VE Lab page, control rail, and navigation entry copy. */
    've.lab': VeLabKey
  }

  interface SlotMap {
    /** Session-scoped embedded conversation hosted inside the standalone VE Lab page. */
    've-lab.conversation': {
      kind: 'single'
      scope: 'session'
      owner: { readonly view: VeLabViewMode }
    }
  }
}

/** Required browser services for VE Lab localization, slots, and unlisted session retention. */
export const inject = ['slots', 'locale', 'sessions'] as const

/**
 * Register the standalone VE Lab sidebar entry, main panel, embedded conversation
 * child slot, and React-free lab data source.
 * @param ctx - browser Cordis context supplying slots, locale, and sessions services.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-ve-lab: dictionaries')
  const t = ctx.locale.bind(NS)

  const source = createVeLabSource(ctx.sessions)
  ctx.effect(() => () => { source.dispose() }, 'ui-ve-lab: data source')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: VE_LAB_PANEL_ID,
    order: 20,
    locale: NS,
    label: () => t('panelTitle'),
  }, VeLabNavIcon)), 'ui-ve-lab: sidebar panel entry')

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: VE_LAB_PANEL_ID,
    locale: NS,
    store: createVeLabStore(),
    children: {
      've-lab.conversation': { kind: 'single', scope: 'session' },
    },
    inject: (): VeLabPageInjected => ({
      hooks: { labState: source.observable },
      onCreateSession: request => source.createSession(request),
      onSelectPerspective: (targetSessionId) => { source.selectPerspective(targetSessionId) },
      onRefresh: () => source.refresh(),
      onUpdateConfig: patch => source.updateConfig(patch),
      onEnqueueManualToolCall: override => source.enqueueManualToolCall(override),
      onResetSession: () => source.resetSession(),
    }),
  }, VeLabPage)), 'ui-ve-lab: main panel')

  ctx.effect(() => ctx.slots.inject('ve-lab.conversation', () => ctx.slots.register({
    name: 've-lab.conversation',
  }, VeLabConversationHost)), 'ui-ve-lab: conversation host')
}
