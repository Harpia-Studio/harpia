import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { scheduleOverflowDeletedWorkspaceEviction } from '@/components/sidebar/workspace-actions/deletion/deleted-workspaces-actions'
import { errorMessage } from '../../../../../shared/errors/error-message'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import {
  DELETED_WORKSPACES_LIMIT_OPTIONS,
  resolveDeletedWorkspacesLimit
} from '../../../../../shared/workspace/deleted-workspaces'
import { SettingsRow } from '../form-controls/SettingsFormControls'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { getWorkspaceCleanupSettingsSearchParts } from './workspace-cleanup-settings-search'

type DeletedRetentionBridgeApi = {
  setDeletedRetention?: (args: { limit: number }) => Promise<unknown>
}

function getDeletedRetentionBridgeApi(): DeletedRetentionBridgeApi | null {
  const worktrees: unknown = typeof window !== 'undefined' ? window.api?.worktrees : undefined
  if (!worktrees || typeof worktrees !== 'object') {
    return null
  }
  return worktrees as DeletedRetentionBridgeApi
}

/** How many soft-deleted workspaces stay recoverable before FIFO eviction. */
export function WorkspaceCleanupDeletedSection({
  settings,
  updateSettings
}: {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => Promise<void> | void
}): React.JSX.Element {
  const t = useTranslate()
  const search = getWorkspaceCleanupSettingsSearchParts()
  const limit = resolveDeletedWorkspacesLimit(settings.deletedWorkspacesLimit)

  return (
    <SettingsGroup
      title={t('components.settings.workspaceCleanup.recentlyDeleted.title', 'Recently deleted')}
    >
      <SearchableSetting {...search.recentlyDeleted}>
        <SettingsRow
          label={search.recentlyDeleted.title}
          description={search.recentlyDeleted.description}
          control={
            <Select
              value={String(limit)}
              onValueChange={(value) => {
                const nextLimit = resolveDeletedWorkspacesLimit(Number(value))
                if (nextLimit === limit) {
                  return
                }
                const retentionApi = getDeletedRetentionBridgeApi()
                void Promise.resolve(updateSettings({ deletedWorkspacesLimit: nextLimit }))
                  .then(async () => {
                    if (retentionApi && typeof retentionApi.setDeletedRetention === 'function') {
                      await retentionApi.setDeletedRetention({ limit: nextLimit })
                    }
                    if (nextLimit < limit) {
                      void scheduleOverflowDeletedWorkspaceEviction()
                    }
                  })
                  .catch((error: unknown) => {
                    toast.error(
                      t(
                        'components.settings.workspaceCleanup.recentlyDeleted.saveFailed',
                        'Failed to save retention limit'
                      ),
                      { description: errorMessage(error) }
                    )
                  })
              }}
            >
              <SelectTrigger className="w-36" aria-label={search.recentlyDeleted.title}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DELETED_WORKSPACES_LIMIT_OPTIONS.map((option) => (
                  <SelectItem key={option} value={String(option)}>
                    {t(
                      'components.settings.workspaceCleanup.recentlyDeleted.option',
                      'Last {{count}}',
                      { count: option }
                    )}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      </SearchableSetting>
    </SettingsGroup>
  )
}
