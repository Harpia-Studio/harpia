import type { ProjectGroup } from './project-group-types'

/**
 * How a folder group's projects appear in the sidebar. `separate`: each project is its own entry.
 * `group-only`: the group is one entry; its projects are hidden and show only inside its workspaces.
 */
export type ProjectGroupMemberDisplay = 'separate' | 'group-only'

export const PROJECT_GROUP_MEMBER_DISPLAYS = ['separate', 'group-only'] as const

export function getProjectGroupMemberDisplay(
  group: Pick<ProjectGroup, 'memberDisplay'>
): ProjectGroupMemberDisplay {
  return group.memberDisplay ?? 'separate'
}
