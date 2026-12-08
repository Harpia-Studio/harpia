import type { ProjectGroup } from '../../../../shared/project/groups/project-group-types'
import type { Repo } from '../../../../shared/repository/repo-types'
import { DEFAULT_REPO_BADGE_COLOR } from '../../../../shared/repository/appearance/repo-badge-color'
import { normalizeExecutionHostId } from '../../../../shared/execution-host/execution-host'

/**
 * A project group drawn with the project mark components: its icon and color take the places of a
 * project's `repoIcon` and `badgeColor`, so groups and projects share one picker and one renderer.
 */
export function projectGroupMarkRepo(group: ProjectGroup): Repo {
  return {
    id: `project-group:${group.id}`,
    path: group.parentPath ?? '',
    displayName: group.name,
    badgeColor: group.color ?? DEFAULT_REPO_BADGE_COLOR,
    repoIcon: group.icon ?? null,
    addedAt: group.createdAt,
    kind: 'folder',
    connectionId: group.connectionId ?? null,
    executionHostId: normalizeExecutionHostId(group.executionHostId)
  }
}

/** Whether the group has its own mark; without one it keeps the folder glyph. */
export function hasProjectGroupMark(group: ProjectGroup): boolean {
  return group.icon != null
}
