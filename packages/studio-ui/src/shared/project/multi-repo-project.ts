import { isFolderRepo } from '../repository/repo-kind'
import type { Repo } from '../repository/repo-types'
import type { Project } from './project-types'

/** Whether a Project spans multiple repositories/folders (or a folder anchor with nested Git repos). */
export function isMultiRepoProject(
  project: Pick<Project, 'members'> | null | undefined,
  anchorRepo?: Pick<Repo, 'kind'> | null
): boolean {
  const members = project?.members
  if (!members || members.length === 0) {
    return false
  }
  if (members.length > 1) {
    return true
  }
  return Boolean(anchorRepo && isFolderRepo(anchorRepo)) && members.some((m) => m.kind === 'git')
}

/** Repo IDs of a multi-repo Project's non-anchor Git members. */
export function getMultiRepoProjectMemberRepoIds(
  project: Pick<Project, 'members' | 'sourceRepoIds'>,
  repos: readonly Pick<Repo, 'id' | 'kind'>[]
): string[] {
  const members = project.members
  if (!members || members.length === 0) {
    return []
  }
  const repoById = new Map(repos.map((repo) => [repo.id, repo]))
  const anchorRepoIds = new Set(project.sourceRepoIds ?? [])
  const anchorRepo = [...anchorRepoIds].map((id) => repoById.get(id)).find(Boolean)
  if (!isMultiRepoProject(project, anchorRepo)) {
    return []
  }
  const memberRepoIds: string[] = []
  for (const member of members) {
    if (member.kind !== 'git' || !member.repoId || anchorRepoIds.has(member.repoId)) {
      continue
    }
    memberRepoIds.push(member.repoId)
  }
  return memberRepoIds
}

/** Auto-registered member repos kept hidden by their owning Multi-Repo Project, not by user Hide. */
export function getHiddenMultiRepoProjectMemberRepos(
  repos: readonly Repo[],
  projects: readonly Project[]
): ReadonlySet<Repo> {
  if (projects.length === 0 || repos.length === 0) {
    return new Set()
  }
  const repoById = new Map(repos.map((repo) => [repo.id, repo]))
  const hiddenMembers = new Set<Repo>()
  for (const project of projects) {
    for (const repoId of getMultiRepoProjectMemberRepoIds(project, repos)) {
      const repo = repoById.get(repoId)
      if (repo && typeof repo.hiddenAt === 'number') {
        hiddenMembers.add(repo)
      }
    }
  }
  return hiddenMembers
}
