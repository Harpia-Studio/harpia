import { SettingsHubShell } from '../redesign/SettingsHubShell'
import { SettingsShellSkeleton } from '../redesign/SettingsSkeletons'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import type { SettingsInteractionController } from './use-settings-interaction-controller'
import type { SettingsRenderContext } from './settings-render-context'

export function renderSettingsLoading(
  interactions: SettingsInteractionController,
  _t: Translate = translate
): React.JSX.Element {
  return <SettingsShellSkeleton rootRef={interactions.setSettingsRootNode} />
}

export function renderSettingsPage(
  context: SettingsRenderContext,
  _t: Translate = translate
): React.JSX.Element {
  return <SettingsHubShell context={context} />
}
