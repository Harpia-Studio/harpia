import type { AppChromeLayout } from './chrome/use-app-chrome-layout'
import type { FloatingWorkspacePanelState } from '../components/floating-terminal/workspace/use-floating-workspace-panel'
import { useGlobalKeybindings } from '../hooks/app-commands/use-global-keybindings'

export function AppGlobalKeybindingsHost({
  layout,
  floatingWorkspace
}: {
  layout: AppChromeLayout
  floatingWorkspace: FloatingWorkspacePanelState
}): null {
  useGlobalKeybindings({ layout, floatingWorkspace })
  return null
}
