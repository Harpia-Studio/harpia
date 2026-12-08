import type { ProjectGroup } from '../../../../../shared/project/groups/project-group-types'
import { projectGroupHookOwner } from '../../../../../shared/workspace-setup/hooks/workspace-hook-owner'
import type { SourceControlActionId } from '../../../../../shared/source-control/ai/recipes/source-control-ai-actions'

export function getRepositoryLocalCommandsSectionId(repoId: string): string {
  return `repo-${repoId}-local-commands`
}

export function getRepositoryIconSectionId(repoId: string): string {
  return `repo-${repoId}-icon`
}

// Search entries describe the representative repo; the pane may show another host's repo, so this id is not repo-scoped.
export const REPOSITORY_SOURCE_CONTROL_AI_CARD_ID = 'repo-source-control-ai-card'

export function getRepositorySourceControlAiSectionId(repoId: string): string {
  return `repo-${repoId}-source-control-ai`
}

export function getRepositorySourceControlAiCustomCommandSectionId(repoId: string): string {
  return `repo-${repoId}-source-control-ai-custom-command`
}

export function getRepositorySourceControlAiActionRecipeSectionId(
  repoId: string,
  actionId: SourceControlActionId
): string {
  return `repo-${repoId}-source-control-ai-${actionId}`
}

export function getProjectGroupOwnerSectionId(ownerId: string): string {
  return `group-${encodeURIComponent(ownerId)}`
}

/** A folder-backed group's Settings page; null for groups without a folder, which have none. */
export function getProjectGroupSettingsSectionId(group: ProjectGroup): string | null {
  const owner = projectGroupHookOwner(group)
  return owner ? getProjectGroupOwnerSectionId(owner.id) : null
}

// Why ':': encodeURIComponent escapes it, so no group page id can end in this suffix by accident.
const PROJECT_GROUP_ICON_SUFFIX = ':icon'

export function getProjectGroupIconSectionId(groupSectionId: string): string {
  return `${groupSectionId}${PROJECT_GROUP_ICON_SUFFIX}`
}

/** The group page that owns a group page or one of its subsections. */
export function getProjectGroupSettingsPaneId(sectionId: string): string {
  return sectionId.endsWith(PROJECT_GROUP_ICON_SUFFIX)
    ? sectionId.slice(0, -PROJECT_GROUP_ICON_SUFFIX.length)
    : sectionId
}
