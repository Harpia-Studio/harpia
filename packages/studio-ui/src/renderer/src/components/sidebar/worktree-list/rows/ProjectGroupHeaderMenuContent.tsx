import React from 'react'
import {
  Layers,
  Pencil,
  RefreshCw,
  RotateCcw,
  Shapes,
  SlidersHorizontal,
  Trash2
} from 'lucide-react'
import { toast } from 'sonner'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '@/components/ui/dropdown-menu'
import { openProjectGroupSettings } from '@/components/settings/repository/open-project-group-settings'
import { getProjectGroupSettingsSectionId } from '@/components/settings/repository/repository-settings-targets'
import { useAppStore } from '@/store'
import { useTranslate } from '@/i18n/use-translate'
import type { ProjectGroup } from '../../../../../../shared/project/groups/project-group-types'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { getFolderProjectGroupRefreshHandler } from './project-group-folder-refresh'
import { useDeletedWorkspaces } from '../../workspace-actions/deletion/use-deleted-workspaces'
import { stopRepoHeaderMenuEvent } from './header-event-guards'

export function ProjectGroupHeaderMenuContent({
  groupId,
  hostId,
  label,
  projectGroup,
  onRefreshProjectGroup,
  onRename,
  onDelete
}: {
  groupId: string
  hostId?: ExecutionHostId
  label: string
  projectGroup: ProjectGroup | null
  onRefreshProjectGroup?: (projectGroup: ProjectGroup) => void
  onRename: (groupId: string, currentName: string, hostId?: ExecutionHostId) => void
  onDelete: (groupId: string, groupName: string, hostId?: ExecutionHostId) => void
}): React.JSX.Element {
  const t = useTranslate()
  const deletedCount = useDeletedWorkspaces().length
  const onRefresh = getFolderProjectGroupRefreshHandler(projectGroup, onRefreshProjectGroup)
  const settingsGroup =
    projectGroup && getProjectGroupSettingsSectionId(projectGroup) ? projectGroup : null
  const canUpgradeToMultiRepo = Boolean(
    projectGroup &&
    projectGroup.createdFrom === 'folder-scan' &&
    projectGroup.parentPath &&
    !projectGroup.parentGroupId &&
    !projectGroup.connectionId &&
    (!hostId || hostId === LOCAL_EXECUTION_HOST_ID)
  )
  const handleUpgrade = (): void => {
    void window.api.projectGroups
      .upgradeToMultiRepoProject({ groupId })
      .then(async (result) => {
        if (result.upgraded) {
          const appState = useAppStore.getState()
          await Promise.all([
            appState.fetchReposForAllHosts(),
            appState.fetchProjectGroupsForAllHosts(),
            appState.fetchFolderWorkspacesForAllHosts()
          ])
          toast.success(
            t(
              'settings.projectGroup.upgradedToMultiRepo',
              'Upgraded "{{name}}" to a Multi-Repo Project',
              { name: label }
            )
          )
        }
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error))
      })
  }
  return (
    <DropdownMenuContent
      align="end"
      side="bottom"
      sideOffset={6}
      // Why: Radix portals keep React bubbling through the project header; block menu events from arming row drag/collapse.
      onPointerDown={stopRepoHeaderMenuEvent}
      onMouseDown={stopRepoHeaderMenuEvent}
      onPointerUp={stopRepoHeaderMenuEvent}
      onMouseUp={stopRepoHeaderMenuEvent}
      onClick={stopRepoHeaderMenuEvent}
      onKeyDown={stopRepoHeaderMenuEvent}
    >
      {settingsGroup ? (
        <>
          <DropdownMenuItem onSelect={() => openProjectGroupSettings(settingsGroup)}>
            <SlidersHorizontal className="size-3.5" />
            {t('auto.components.sidebar.WorktreeList.projectGroupSettings', 'Group Settings')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => openProjectGroupSettings(settingsGroup, 'icon')}>
            <Shapes className="size-3.5" />
            {t('auto.components.sidebar.WorktreeList.changeProjectGroupIcon', 'Change Group Icon')}
          </DropdownMenuItem>
        </>
      ) : null}
      {canUpgradeToMultiRepo ? (
        <DropdownMenuItem onSelect={handleUpgrade}>
          <Layers className="size-3.5" />
          {t('settings.projectGroup.upgradeButton', 'Upgrade to Multi-Repo Project')}
        </DropdownMenuItem>
      ) : null}
      {onRefresh ? (
        <DropdownMenuItem onSelect={onRefresh}>
          <RefreshCw className="size-3.5" />
          {t('auto.components.sidebar.WorktreeList.refreshProjectGroup', 'Refresh projects')}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem onSelect={() => onRename(groupId, label, hostId)}>
        <Pencil className="size-3.5" />
        {t('auto.components.sidebar.WorktreeList.4d7b73658c', 'Rename group')}
      </DropdownMenuItem>
      <DropdownMenuItem
        onSelect={() => useAppStore.getState().openModal('recently-deleted-workspaces')}
      >
        <RotateCcw className="size-3.5" />
        <span className="flex flex-1 items-center justify-between gap-3">
          <span>
            {t('auto.components.sidebar.deletedWorkspaces.menuLabel', 'Recently Deleted')}
          </span>
          {deletedCount > 0 ? (
            <span className="font-mono text-2xs text-muted-foreground tabular-nums">
              {deletedCount}
            </span>
          ) : null}
        </span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" onSelect={() => onDelete(groupId, label, hostId)}>
        <Trash2 className="size-3.5" />
        {t('auto.components.sidebar.WorktreeList.902115cdbe', 'Delete group')}
      </DropdownMenuItem>
    </DropdownMenuContent>
  )
}
