import type { Translate } from '@/i18n/use-translate'

export type HookEnvVar = { name: string; description: string }

export const MULTI_REPO_WORKSPACES_DOCS_URL = 'https://orca.dev/docs/model/multi-repo-workspaces'

/** What a group's setup and archive scripts receive in a multi-repo workspace. */
export function repoWorkspaceHookEnvVars(t: Translate): HookEnvVar[] {
  return [
    {
      name: '$ORCA_WORKSPACE_DIR',
      description: t(
        'settings.groupRepoWorkspaces.env.dir',
        'Multi-repo workspaces: the workspace folder. Unset for plain folder workspaces of the group.'
      )
    },
    {
      name: '$ORCA_WORKSPACE_REPOS',
      description: t(
        'settings.groupRepoWorkspaces.env.repos',
        'Multi-repo workspaces: JSON list of the projects, each with repo, path, branch and base.'
      )
    },
    {
      name: '$ORCA_WORKSPACE_ADDED_REPO',
      description: t(
        'settings.groupRepoWorkspaces.env.added',
        'Setup only: the project just added to the workspace. Unset when the workspace was just created.'
      )
    },
    {
      name: '$ORCA_WORKSPACE_REMOVED_REPO',
      description: t(
        'settings.groupRepoWorkspaces.env.removed',
        'Archive only: the project about to be removed. Unset when the whole workspace is deleted.'
      )
    }
  ]
}
