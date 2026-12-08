import { useId } from 'react'
import { toast } from 'sonner'
import { useAppStore } from '@/store'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import type { ProjectGroup } from '../../../../../shared/project/groups/project-group-types'
import {
  getProjectGroupMemberDisplay,
  PROJECT_GROUP_MEMBER_DISPLAYS,
  type ProjectGroupMemberDisplay
} from '../../../../../shared/project/groups/project-group-member-display'
import { getRepoExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { SettingsRow } from '../form-controls/SettingsFormControls'

function displayLabel(display: ProjectGroupMemberDisplay, t: Translate): string {
  return display === 'group-only'
    ? t('settings.groupMemberDisplay.groupOnly', 'One project')
    : t('settings.groupMemberDisplay.separate', 'Separate projects')
}

function isMemberDisplay(value: string): value is ProjectGroupMemberDisplay {
  return PROJECT_GROUP_MEMBER_DISPLAYS.some((display) => display === value)
}

/** Whether a folder group's projects get their own sidebar entries or live only inside the group. */
export function ProjectGroupMemberDisplaySection({
  group
}: {
  group: ProjectGroup
}): React.JSX.Element | null {
  const t = useTranslate()
  const labelId = useId()
  if (!group.parentPath) {
    return null
  }
  const current = getProjectGroupMemberDisplay(group)
  const save = async (value: string): Promise<void> => {
    if (!isMemberDisplay(value) || value === current) {
      return
    }
    const ok = await useAppStore
      .getState()
      .updateProjectGroup(
        group.id,
        { memberDisplay: value },
        { hostId: getRepoExecutionHostId(group) }
      )
      .catch(() => false)
    if (!ok) {
      toast.error(t('sessionHistory.settings.saveError', 'Could not save. Try again.'))
    }
  }
  return (
    <SettingsGroup
      title={t('settings.groupMemberDisplay.title', 'Projects in the sidebar')}
      description={
        current === 'group-only'
          ? t(
              'settings.groupMemberDisplay.groupOnlyDescription',
              'This group is one entry in the sidebar. Its projects are hidden from the list, project pickers and Hidden projects, and show up only inside its workspaces. Switching back to separate projects shows all of them again.'
            )
          : t(
              'settings.groupMemberDisplay.separateDescription',
              'Each project in this folder is its own entry in the sidebar, next to the group.'
            )
      }
    >
      <SettingsRow
        label={t('settings.groupMemberDisplay.label', 'Show this group as')}
        labelId={labelId}
        className="flex-nowrap py-3"
        control={
          <Select value={current} onValueChange={(value) => void save(value)}>
            <SelectTrigger size="sm" aria-labelledby={labelId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PROJECT_GROUP_MEMBER_DISPLAYS.map((display) => (
                <SelectItem key={display} value={display}>
                  {displayLabel(display, t)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
    </SettingsGroup>
  )
}
