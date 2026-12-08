import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useShallow } from 'zustand/react/shallow'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import type { ProjectGroup } from '../../../../../../shared/project/groups/project-group-types'
import {
  defaultProjectGroupRepoWorkspaces,
  type ProjectGroupRepoWorkspaces
} from '../../../../../../shared/project/groups/project-group-repo-workspaces'
import { getFolderSourceRepos } from '../../../../../../shared/folder-workspaces/folder-workspace-source-repos'
import { getRepoExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { SettingsGroup } from '../../section-layout/SettingsGroup'
import { Button } from '@/components/ui/button'
import { openAppHttpLink } from '@/lib/browser/navigation/app-http-link-open'
import { MULTI_REPO_WORKSPACES_DOCS_URL } from './repo-workspace-hook-env-vars'

/** Multi-repo workspaces: each workspace gets its own folder with one worktree per picked project. */
export function ProjectGroupRepoWorkspacesSection({
  group
}: {
  group: ProjectGroup
}): React.JSX.Element | null {
  const t = useTranslate()
  const [repos, groups] = useAppStore(
    useShallow((state) => [state.repos, state.projectGroups] as const)
  )
  const saved = group.repoWorkspaces ?? defaultProjectGroupRepoWorkspaces()
  const [template, setTemplate] = useState(saved.folderTemplate)
  const [prefix, setPrefix] = useState(saved.branchPrefix)
  useEffect(() => {
    setTemplate(saved.folderTemplate)
    setPrefix(saved.branchPrefix)
  }, [saved.folderTemplate, saved.branchPrefix])
  if (!group.parentPath || group.connectionId) {
    return null
  }
  const groupRepos = getFolderSourceRepos(repos, groups, group)
  const save = async (next: ProjectGroupRepoWorkspaces): Promise<void> => {
    const ok = await useAppStore
      .getState()
      .updateProjectGroup(
        group.id,
        { repoWorkspaces: next },
        { hostId: getRepoExecutionHostId(group) }
      )
      .catch(() => false)
    if (!ok) {
      toast.error(t('sessionHistory.settings.saveError', 'Could not save. Try again.'))
    }
  }
  const saveText = (): void => {
    const folderTemplate = template.trim() || saved.folderTemplate
    const branchPrefix = prefix.trim()
    if (folderTemplate !== saved.folderTemplate || branchPrefix !== saved.branchPrefix) {
      void save({ ...saved, folderTemplate, branchPrefix })
    }
  }
  return (
    <SettingsGroup
      title={t('settings.groupRepoWorkspaces.title', 'Multi-repo workspaces')}
      description={t(
        'settings.groupRepoWorkspaces.description',
        'A new workspace gets its own folder with a worktree of each picked project, all on one branch. Deleting it removes the worktrees, branches and folder, and refuses while any checkout has work not in its base branch.'
      )}
    >
      <div className="space-y-4 py-3">
        <div className="flex items-start justify-between gap-4">
          <p className="text-sm">
            {t('settings.groupRepoWorkspaces.enable', 'Create multi-repo workspaces in this group')}
          </p>
          <Switch
            checked={saved.enabled}
            onCheckedChange={(enabled) => void save({ ...saved, enabled })}
            aria-label={t(
              'settings.groupRepoWorkspaces.enable',
              'Create multi-repo workspaces in this group'
            )}
          />
        </div>
        {saved.enabled ? (
          <>
            <p className="text-xs text-muted-foreground">
              {t(
                'settings.groupRepoWorkspaces.hooksNote',
                'Harpia makes the folder, worktrees and branch. Anything else your project needs (ports, databases, .env files) goes in the Setup and Archive scripts above: they run for each workspace, and for each project added or removed, with the variables listed there.'
              )}{' '}
              <Button
                variant="link-muted"
                size="inline"
                onClick={(event) => openAppHttpLink(MULTI_REPO_WORKSPACES_DOCS_URL, { event })}
              >
                {t('settings.groupRepoWorkspaces.readMore', 'Read more')}
              </Button>
            </p>
            <label className="block space-y-1">
              <span className="text-xs text-muted-foreground">
                {t(
                  'settings.groupRepoWorkspaces.folderTemplate',
                  'Folder ({parent}: group folder, {group}: its name, {name}: workspace name)'
                )}
              </span>
              <Input
                value={template}
                onChange={(event) => setTemplate(event.target.value)}
                onBlur={saveText}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-muted-foreground">
                {t('settings.groupRepoWorkspaces.branchPrefix', 'Branch prefix')}
              </span>
              <Input
                value={prefix}
                onChange={(event) => setPrefix(event.target.value)}
                onBlur={saveText}
              />
            </label>
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">
                {t('settings.groupRepoWorkspaces.defaultRepos', 'Picked by default')}
              </span>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {groupRepos.map((repo) => {
                  const id = `group-repo-workspace-default-${repo.id}`
                  const checked = saved.defaultRepoIds.includes(repo.id)
                  return (
                    <div key={repo.id} className="flex items-center gap-2">
                      <Checkbox
                        id={id}
                        checked={checked}
                        onCheckedChange={(next) =>
                          void save({
                            ...saved,
                            defaultRepoIds:
                              next === true
                                ? [...saved.defaultRepoIds, repo.id]
                                : saved.defaultRepoIds.filter((entry) => entry !== repo.id)
                          })
                        }
                      />
                      <label htmlFor={id} className="text-sm">
                        {repo.displayName}
                      </label>
                    </div>
                  )
                })}
              </div>
            </div>
          </>
        ) : null}
      </div>
    </SettingsGroup>
  )
}
