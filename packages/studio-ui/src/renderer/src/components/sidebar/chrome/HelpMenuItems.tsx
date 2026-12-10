import React from 'react'
import {
  BookOpen,
  ExternalLink,
  Github,
  Keyboard,
  Loader2,
  MessageSquareText,
  RefreshCw,
  RotateCw,
  ScrollText
} from 'lucide-react'
import logo from '../../../../../../resources/logo.svg'
import { useAppStore } from '@/store/index'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { SetupGuideProgressRing } from '../../setup-guide/SetupGuideProgressRing'
import { useTranslate } from '@/i18n/use-translate'
import {
  getUpdateCheckClickOptions,
  getUpdateCheckHint
} from '@/app-shell/updates/update-check-click-options'
import { openHelpLink } from './help-link-open'
import type { HelpMenuDividers, SetupMilestones } from './help-menu-controller'

const DOCS_URL = 'https://getharpia.dev/docs'
const GITHUB_URL = 'https://github.com/Harpia-Studio/harpia'
const NO_UPDATE_CHECK_MODIFIERS = {
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false
}

function ExternalMenuItem({
  label,
  url,
  icon
}: {
  label: string
  url: string
  icon: React.ReactNode
}): React.JSX.Element {
  return (
    <DropdownMenuItem onSelect={() => openHelpLink(url)}>
      {icon}
      {label}
      <ExternalLink className="ml-auto size-3 text-muted-foreground" />
    </DropdownMenuItem>
  )
}

/** Help's Milestones row (opens the setup guide). `badge` shows done/total as text (the rail's account menu). */
export function MilestonesMenuItemContent({
  milestones,
  progress = 'ring'
}: {
  milestones: SetupMilestones
  progress?: 'ring' | 'badge'
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <DropdownMenuItem
      onSelect={() =>
        useAppStore.getState().openModal('setup-guide', { telemetrySource: 'help_menu' })
      }
    >
      <img
        src={logo}
        alt=""
        aria-hidden="true"
        className="size-4 object-contain"
      />
      {t('harpia.onboarding.menuLabel', 'Onboarding')}
      {progress === 'badge' ? (
        <span className="ml-auto rounded-full bg-muted px-1.5 text-[10px] leading-4 text-muted-foreground tabular-nums">
          {milestones.done}/{milestones.total}
        </span>
      ) : (
        <SetupGuideProgressRing
          done={milestones.done}
          total={milestones.total}
          sizeClassName="size-4"
          className="ml-auto"
        />
      )}
    </DropdownMenuItem>
  )
}

export function HelpMenuItems({
  milestones,
  dividers,
  isRestartingOrca,
  onRestartOrca,
  onOpenFeedback,
  onOpenChangelog
}: {
  milestones: SetupMilestones | null
  dividers: HelpMenuDividers
  isRestartingOrca: boolean
  onRestartOrca: () => void
  onOpenFeedback: () => void
  onOpenChangelog: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const openSettingsPage = useAppStore((s) => s.openSettingsPage)
  const openSettingsTarget = useAppStore((s) => s.openSettingsTarget)
  const updateStatus = useAppStore((s) => s.updateStatus)
  const updateCheckModifiersRef = React.useRef(NO_UPDATE_CHECK_MODIFIERS)
  const updateCheckHint = getUpdateCheckHint()

  const openShortcutsSettings = (): void => {
    openSettingsTarget({ pane: 'shortcuts', repoId: null })
    openSettingsPage()
  }

  const handleCheckForUpdatesPointerDown = (event: React.PointerEvent): void => {
    updateCheckModifiersRef.current = {
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey
    }
  }

  const handleCheckForUpdates = (): void => {
    const modifiers = updateCheckModifiersRef.current
    updateCheckModifiersRef.current = NO_UPDATE_CHECK_MODIFIERS
    void window.api.updater.check(getUpdateCheckClickOptions(modifiers))
  }

  // Dividers that only the standalone Help menu shows.
  const innerSeparator = dividers === 'default' ? <DropdownMenuSeparator /> : null

  return (
    <>
      <DropdownMenuItem onSelect={openShortcutsSettings}>
        <Keyboard className="size-3.5" />
        {t('auto.components.sidebar.SidebarSettingsHelpMenu.e565171a7c', 'Keyboard Shortcuts')}
      </DropdownMenuItem>
      {innerSeparator}
      <DropdownMenuItem onSelect={onOpenFeedback}>
        <MessageSquareText className="size-3.5" />
        {t('auto.components.sidebar.SidebarSettingsHelpMenu.4cf5b868d7', 'Send Feedback')}
      </DropdownMenuItem>
      {milestones ? <MilestonesMenuItemContent milestones={milestones} /> : null}
      <ExternalMenuItem
        label={t('auto.components.sidebar.SidebarSettingsHelpMenu.cdc87f897e', 'Docs')}
        url={DOCS_URL}
        icon={<BookOpen className="size-3.5" />}
      />
      <DropdownMenuItem onSelect={onOpenChangelog}>
        <ScrollText className="size-3.5" />
        {t('auto.components.sidebar.SidebarSettingsHelpMenu.5f83d86d92', 'Changelog')}
      </DropdownMenuItem>
      {innerSeparator}
      <ExternalMenuItem
        label={t('auto.components.sidebar.SidebarSettingsHelpMenu.5687ab246a', 'GitHub')}
        url={GITHUB_URL}
        icon={<Github className="size-3.5" />}
      />
      <DropdownMenuSeparator />
      <DropdownMenuItem
        disabled={updateStatus.state === 'checking' || updateStatus.state === 'downloading'}
        onPointerDown={handleCheckForUpdatesPointerDown}
        onSelect={handleCheckForUpdates}
        title={updateCheckHint}
      >
        {updateStatus.state === 'checking' ? (
          <Loader2 className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none" />
        ) : (
          <RefreshCw className="size-3.5" />
        )}
        {t('auto.components.sidebar.SidebarSettingsHelpMenu.29c56f30ee', 'Check for Updates')}
      </DropdownMenuItem>
      {innerSeparator}
      <DropdownMenuItem onSelect={onRestartOrca} disabled={isRestartingOrca}>
        <RotateCw className="size-3.5" />
        {t('auto.components.sidebar.SidebarSettingsHelpMenu.ad3d3ed7f1', 'Restart Harpia')}
      </DropdownMenuItem>
    </>
  )
}
