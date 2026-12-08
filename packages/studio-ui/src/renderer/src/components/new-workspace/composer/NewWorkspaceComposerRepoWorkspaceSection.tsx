import React from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import { useTranslate } from '@/i18n/use-translate'
import type { ProjectGroup } from '../../../../../shared/project/groups/project-group-types'
import type { Repo } from '../../../../../shared/repository/repo-types'
import { setRepoWorkspaceRepoPicked, useRepoWorkspaceSelection } from './repo-workspace-selection'

/** Picks the group's projects that get a worktree in the new workspace's own folder. */
export function NewWorkspaceComposerRepoWorkspaceSection({
  group,
  repos,
  disabled
}: {
  group: ProjectGroup
  repos: readonly Repo[]
  disabled?: boolean
}): React.JSX.Element | null {
  const t = useTranslate()
  const selected = useRepoWorkspaceSelection(group, repos)
  if (repos.length === 0) {
    return null
  }
  return (
    <div className="min-w-0 space-y-1" data-testid="composer-repo-workspace-section">
      <div className="text-xs font-medium text-muted-foreground">
        {t('newWorkspaceComposer.repoWorkspace.label', 'Projects')}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {repos.map((repo) => {
          const id = `composer-repo-workspace-${repo.id}`
          return (
            <div key={repo.id} className="flex items-center gap-2">
              <Checkbox
                id={id}
                checked={selected.includes(repo.id)}
                disabled={disabled}
                onCheckedChange={(next) =>
                  setRepoWorkspaceRepoPicked(group, repos, repo.id, next === true)
                }
              />
              <label htmlFor={id} className="truncate text-sm">
                {repo.displayName}
              </label>
            </div>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        {selected.length > 0
          ? t(
              'newWorkspaceComposer.repoWorkspace.hintSelected',
              'Each picked project gets a worktree on one shared branch, inside a new folder for this workspace.'
            )
          : t(
              'newWorkspaceComposer.repoWorkspace.hintNone',
              'No project picked: this creates a plain folder workspace in the group folder.'
            )}
      </p>
    </div>
  )
}
