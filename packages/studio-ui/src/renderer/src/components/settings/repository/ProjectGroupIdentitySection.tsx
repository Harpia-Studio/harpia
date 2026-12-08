import { useState } from 'react'
import { toast } from 'sonner'
import { useAppStore } from '@/store'
import { useTranslate } from '@/i18n/use-translate'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { projectGroupMarkRepo } from '@/components/repo/project-group-mark'
import type {
  ProjectGroup,
  ProjectGroupUpdate
} from '../../../../../shared/project/groups/project-group-types'
import { getRepoExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { RepositoryIconPicker } from './identity/RepositoryIconPicker'
import type { RepoAppearanceUpdate } from './identity/use-repository-icon-actions'
import {
  getProjectGroupIconSectionId,
  getProjectGroupSettingsSectionId
} from './repository-settings-targets'

/** The group's name, icon and color, edited with the same controls as a project's identity. */
export function ProjectGroupIdentitySection({
  group
}: {
  group: ProjectGroup
}): React.JSX.Element | null {
  const t = useTranslate()
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  const sectionId = getProjectGroupSettingsSectionId(group)
  if (!sectionId) {
    return null
  }
  const save = async (updates: ProjectGroupUpdate): Promise<void> => {
    const ok = await useAppStore
      .getState()
      .updateProjectGroup(group.id, updates, { hostId: getRepoExecutionHostId(group) })
      .catch(() => false)
    if (!ok) {
      toast.error(t('sessionHistory.settings.saveError', 'Could not save. Try again.'))
    }
  }
  const commitName = (): void => {
    const name = nameDraft?.trim()
    setNameDraft(null)
    if (name && name !== group.name) {
      void save({ name })
    }
  }
  const updateAppearance = (_markId: string, updates: RepoAppearanceUpdate): void => {
    void save({
      ...(updates.repoIcon !== undefined ? { icon: updates.repoIcon } : {}),
      ...(updates.badgeColor !== undefined ? { color: updates.badgeColor } : {})
    })
  }
  const nameId = `${sectionId}-name`
  return (
    <SettingsGroup
      title={t('settings.groupIdentity.title', 'Identity')}
      description={t(
        'settings.groupIdentity.description',
        'Group-specific display details for the sidebar and Settings.'
      )}
    >
      <div className="space-y-2 py-3">
        <Label htmlFor={nameId}>
          {t('auto.components.settings.RepositoryPane.07deadaa00', 'Display name')}
        </Label>
        <Input
          id={nameId}
          value={nameDraft ?? group.name}
          onChange={(event) => setNameDraft(event.target.value)}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.currentTarget.blur()
            }
          }}
          variant="name"
        />
      </div>
      <div id={getProjectGroupIconSectionId(sectionId)} className="space-y-2 py-3">
        <RepositoryIconPicker repo={projectGroupMarkRepo(group)} updateRepo={updateAppearance} />
      </div>
    </SettingsGroup>
  )
}
