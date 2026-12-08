import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { ProjectGroup } from '../../../../../shared/project/groups/project-group-types'
import type { Repo } from '../../../../../shared/repository/repo-types'

/** Projects picked per group in the composer; a group without an entry uses its defaults. */
type RepoWorkspaceSelectionState = Readonly<Record<string, readonly string[]>>

const selectionStore = createStore<RepoWorkspaceSelectionState>(() => ({}))

/** Repo workspaces need a group on this computer with the setting on. */
export function repoWorkspacesEnabled(group: ProjectGroup | null | undefined): boolean {
  return Boolean(group?.repoWorkspaces?.enabled && group.parentPath && !group.connectionId)
}

function resolveSelection(
  picked: readonly string[] | undefined,
  group: ProjectGroup,
  repos: readonly Repo[]
): string[] {
  const available = new Set(repos.map((repo) => repo.id))
  const ids = picked ?? group.repoWorkspaces?.defaultRepoIds ?? []
  return ids.filter((id) => available.has(id))
}

export function useRepoWorkspaceSelection(group: ProjectGroup, repos: readonly Repo[]): string[] {
  const picked = useStore(selectionStore, (state) => state[group.id])
  return resolveSelection(picked, group, repos)
}

export function setRepoWorkspaceRepoPicked(
  group: ProjectGroup,
  repos: readonly Repo[],
  repoId: string,
  picked: boolean
): void {
  const current = resolveSelection(selectionStore.getState()[group.id], group, repos)
  const next = picked ? [...new Set([...current, repoId])] : current.filter((id) => id !== repoId)
  selectionStore.setState({ [group.id]: next })
}

/** The projects a submit creates worktrees for; empty means a plain folder workspace. */
export function readRepoWorkspaceSelection(group: ProjectGroup, repos: readonly Repo[]): string[] {
  if (!repoWorkspacesEnabled(group)) {
    return []
  }
  return resolveSelection(selectionStore.getState()[group.id], group, repos)
}

/** After a create, the next composer starts from the group's defaults again. */
export function resetRepoWorkspaceSelection(groupId: string): void {
  const { [groupId]: _dropped, ...rest } = selectionStore.getState()
  selectionStore.setState(rest, true)
}
