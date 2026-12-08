/** A group's multi-repo workspaces: each new folder workspace gets its own folder holding one
 * worktree per picked project, all on one branch. */
export type ProjectGroupRepoWorkspaces = {
  enabled: boolean
  /** `{parent}` is the group's folder, `{group}` its name on disk, `{name}` the workspace's slug. */
  folderTemplate: string
  branchPrefix: string
  /** Projects picked by default in the composer. */
  defaultRepoIds: string[]
}

export const DEFAULT_REPO_WORKSPACE_FOLDER_TEMPLATE = '{parent}/../{group}-ws-{name}'
export const DEFAULT_REPO_WORKSPACE_BRANCH_PREFIX = 'ws/'

export function defaultProjectGroupRepoWorkspaces(): ProjectGroupRepoWorkspaces {
  return {
    enabled: false,
    folderTemplate: DEFAULT_REPO_WORKSPACE_FOLDER_TEMPLATE,
    branchPrefix: DEFAULT_REPO_WORKSPACE_BRANCH_PREFIX,
    defaultRepoIds: []
  }
}

export function normalizeProjectGroupRepoWorkspaces(
  value: unknown
): ProjectGroupRepoWorkspaces | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }
  const enabled = 'enabled' in value ? value.enabled : undefined
  const folderTemplate = 'folderTemplate' in value ? value.folderTemplate : undefined
  const branchPrefix = 'branchPrefix' in value ? value.branchPrefix : undefined
  const defaultRepoIds = 'defaultRepoIds' in value ? value.defaultRepoIds : undefined
  const defaults = defaultProjectGroupRepoWorkspaces()
  return {
    enabled: enabled === true,
    folderTemplate:
      typeof folderTemplate === 'string' && folderTemplate.trim()
        ? folderTemplate.trim()
        : defaults.folderTemplate,
    branchPrefix: typeof branchPrefix === 'string' ? branchPrefix.trim() : defaults.branchPrefix,
    defaultRepoIds: Array.isArray(defaultRepoIds)
      ? [...new Set(defaultRepoIds.filter((id): id is string => typeof id === 'string'))]
      : []
  }
}

/** One project's worktree inside a multi-repo workspace, as hooks receive it. */
export type RepoWorkspaceMember = {
  repo: string
  path: string
  branch: string
  base: string
}

/** The one project a hook runs for after the workspace was created: the one added or removed. */
export type RepoWorkspaceMemberChange = { added: string } | { removed: string }

/** What a multi-repo workspace's hooks receive besides the usual workspace variables. */
export function repoWorkspaceHookEnv(
  folderPath: string,
  members: readonly RepoWorkspaceMember[],
  change?: RepoWorkspaceMemberChange
): Record<string, string> {
  return {
    ORCA_WORKSPACE_DIR: folderPath,
    ORCA_WORKSPACE_REPOS: JSON.stringify(members),
    ...(change && 'added' in change ? { ORCA_WORKSPACE_ADDED_REPO: change.added } : {}),
    ...(change && 'removed' in change ? { ORCA_WORKSPACE_REMOVED_REPO: change.removed } : {})
  }
}
