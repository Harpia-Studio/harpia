import type { ComponentProps } from 'react'
import { useAppStore } from '@/store'
import {
  NativeChatComposerUtilityControls,
  useNativeChatPaneControls
} from '../../pane/actions/NativeChatPaneHeader'
import { NativeChatComposerWorkspace } from './NativeChatComposerWorkspace'

export function NativeChatComposerDetails(
  props: Omit<ComponentProps<typeof NativeChatComposerWorkspace>, 'trailingControls'>
): React.JSX.Element | null {
  const shown = useAppStore((state) => state.settings?.nativeChatComposerDetails === true)
  const paneControls = useNativeChatPaneControls()
  const trailingControls = paneControls ? <NativeChatComposerUtilityControls /> : null
  if (shown) {
    return <NativeChatComposerWorkspace {...props} trailingControls={trailingControls} />
  }
  if (!trailingControls) {
    return null
  }
  return (
    <div className="mt-1 flex h-7 shrink-0 items-center justify-end px-2">{trailingControls}</div>
  )
}
