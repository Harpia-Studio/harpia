import { useShallow } from 'zustand/react/shallow'
import { useAppStore } from '@/store'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { RepoMark } from '@/components/repo/RepoMark'
import type { ProjectGroup } from '../../../../../shared/project/groups/project-group-types'
import { getFolderSourceRepos } from '../../../../../shared/folder-workspaces/folder-workspace-source-repos'
import { SettingsGroup } from '../section-layout/SettingsGroup'

/** The group's own projects, each with a way into its project Settings page. */
export function ProjectGroupMemberProjectsSection({
  group
}: {
  group: ProjectGroup
}): React.JSX.Element | null {
  const t = useTranslate()
  const members = useAppStore(
    useShallow((state) => getFolderSourceRepos(state.repos, state.projectGroups, group))
  )
  if (members.length === 0) {
    return null
  }
  const openProjectSettings = (repoId: string): void => {
    const state = useAppStore.getState()
    state.openSettingsTarget({ pane: 'repo', repoId })
    state.openSettingsPage()
  }
  return (
    <SettingsGroup
      title={t('settings.groupMemberProjects.title', 'Projects in this group')}
      description={t(
        'settings.groupMemberProjects.description',
        'Each project keeps its own settings, such as agent trust, browser profile and hosts.'
      )}
    >
      <ul className="divide-y divide-border">
        {members.map((repo) => (
          <li key={repo.id} className="flex items-center gap-2 py-2">
            <RepoMark repo={repo} size="md" />
            <span className="min-w-0 flex-1 truncate text-sm">{repo.displayName}</span>
            <Button variant="outline" size="xs" onClick={() => openProjectSettings(repo.id)}>
              {t('settings.groupMemberProjects.openSettings', 'Open settings')}
            </Button>
          </li>
        ))}
      </ul>
    </SettingsGroup>
  )
}
