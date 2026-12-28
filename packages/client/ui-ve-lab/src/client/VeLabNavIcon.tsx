/** Decorative bare icon for the VE Lab sidebar panel entry. */
import type { ReactNode } from 'react'
import { IconSlidersTwoOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the VE Lab glyph at the size requested by the left sidebar panel list.
 * @param props - sidebar icon share carrying the requested edge size.
 * @returns decorative sliders icon.
 */
export function VeLabNavIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconSlidersTwoOutlineRegular size={size} />
}
