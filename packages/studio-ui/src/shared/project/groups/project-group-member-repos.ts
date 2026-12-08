import { getFolderSourceRepos } from '../../folder-workspaces/folder-workspace-source-repos'
import { getHiddenMultiRepoProjectMemberRepos } from '../multi-repo-project'
import type { Project } from '../project-types'
import type { Repo } from '../../repository/repo-types'
import { getProjectGroupMemberDisplay } from './project-group-member-display'
import type { ProjectGroup } from './project-group-types'

/** The projects a group-only group keeps hidden: they belong to the group, not to Hidden projects. */
export function getGroupOnlyMemberRepos(
  repos: readonly Repo[],
  projectGroups: readonly ProjectGroup[]
): ReadonlySet<Repo> {
  const members = new Set<Repo>()
  for (const group of projectGroups) {
    if (getProjectGroupMemberDisplay(group) === 'group-only') {
      for (const repo of getFolderSourceRepos(repos, projectGroups, group)) {
        members.add(repo)
      }
    }
  }
  return members
}

/** A project joining a group-only group starts hidden, like the projects already in it. */
export function joinsGroupOnlyGroup(
  repo: Repo,
  repos: readonly Repo[],
  projectGroups: readonly ProjectGroup[]
): boolean {
  return getGroupOnlyMemberRepos([...repos, repo], projectGroups).has(repo)
}

/** Hidden projects the user hid themselves; group-only and multi-repo project members stay out of that list. */
export function getUserHiddenRepos(
  repos: readonly Repo[],
  projectGroups: readonly ProjectGroup[],
  projects: readonly Project[] = []
): Repo[] {
  const hidden = repos.filter((repo) => typeof repo.hiddenAt === 'number')
  if (hidden.length === 0) {
    return hidden
  }
  const groupOnly = getGroupOnlyMemberRepos(repos, projectGroups)
  const multiRepoMembers =
    projects.length > 0 ? getHiddenMultiRepoProjectMemberRepos(repos, projects) : null
  if (groupOnly.size === 0 && (!multiRepoMembers || multiRepoMembers.size === 0)) {
    return hidden
  }
  return hidden.filter((repo) => !groupOnly.has(repo) && !multiRepoMembers?.has(repo))
}
