import { useAppStore } from '@/store'
import type { ProjectGroup } from '../../../../../shared/project/groups/project-group-types'
import {
  getProjectGroupIconSectionId,
  getProjectGroupSettingsSectionId
} from './repository-settings-targets'

/** Opens the group's Settings page, at its icon when asked; groups without a folder have no page. */
export function openProjectGroupSettings(group: ProjectGroup, at: 'page' | 'icon' = 'page'): void {
  const sectionId = getProjectGroupSettingsSectionId(group)
  if (!sectionId) {
    return
  }
  const state = useAppStore.getState()
  state.openSettingsTarget({
    pane: 'project-group',
    repoId: null,
    sectionId: at === 'icon' ? getProjectGroupIconSectionId(sectionId) : sectionId
  })
  state.openSettingsPage()
}
