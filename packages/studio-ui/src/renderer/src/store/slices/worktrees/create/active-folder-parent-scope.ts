import type { FolderWorkspace } from '../../../../../../shared/folder-workspaces/folder-workspace-types'
import type { ProjectGroup } from '../../../../../../shared/project/groups/project-group-types'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import { getFolderSourceRepos } from '../../../../../../shared/folder-workspaces/folder-workspace-source-repos'

/**
 * Whether a new worktree of `repoId` belongs under the active folder workspace: only a project of
 * that folder's group does. A project from elsewhere (its own header's "+") is not the folder's work.
 */
export function isProjectOfActiveFolder(
  folder: FolderWorkspace,
  repoId: string,
  repos: readonly Repo[],
  projectGroups: readonly ProjectGroup[]
): boolean {
  const repo = repos.find((candidate) => candidate.id === repoId)
  if (!repo) {
    return false
  }
  if (repo.projectGroupId === folder.projectGroupId) {
    return true
  }
  const group = projectGroups.find((candidate) => candidate.id === folder.projectGroupId) ?? null
  return getFolderSourceRepos(repos, projectGroups, group).includes(repo)
}
